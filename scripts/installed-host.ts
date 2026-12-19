import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { Console } from 'node:console'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { once } from 'node:events'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { agentHome } from '../contracts/agent-runtime.ts'
import { fail } from '../server/db/index.ts'
import { requireIndependentWindowsSecrets } from '../server/db/secret-protection.ts'
import { startServer } from '../server/index.ts'

const root = resolve(import.meta.dirname, '..')
const requireFromApp = createRequire(import.meta.url)
const { addInstalledCodexToPath, connectorSettings, settingsView, saveInstance, createWorktree, validateWorktreeRequest, worktreeSource, normalizeStablePath } =
  requireFromApp('../desktop/connector-settings.cjs')
const { codexProviderSettings, localConnectorBusy, maintainConnector } = requireFromApp('../desktop/connector-maintenance.cjs')
const { recoverCodexSwitch } = requireFromApp('../desktop/codex-switch-recovery.cjs')
const { discoverHermes, probeHermes } = requireFromApp('../desktop/hermes-discovery.cjs')
const { discoverAntigravity, probeAntigravity } = requireFromApp('../desktop/antigravity-discovery.cjs')
const { validateIpcPayload } = requireFromApp('../desktop/ipc-schemas.cjs')
const { sourceRevision } = requireFromApp('../desktop/installed-client.cjs')
const { createAgentManager } = requireFromApp('../desktop/agent-manager.cjs')
const { installedNotifier } = requireFromApp('../desktop/windows-notifications.cjs')
const { createConnectorLog } = requireFromApp('../desktop/connector-log.cjs')

async function openLocalPath(targetPath: string): Promise<string> {
  if (process.platform !== 'win32') return '当前独立宿主仅支持 Windows 桌面打开路径'
  return await new Promise<string>(done => {
    execFile('explorer.exe', [targetPath], { windowsHide: true, timeout: 8000 }, error => {
      // explorer.exe commonly returns exit code 1 on Windows even when opening succeeds.
      done(error && (error as NodeJS.ErrnoException).code === 'ENOENT' ? '无法调用 Windows 资源管理器' : '')
    })
  })
}

async function run() {
  const { MAOQIU_DATA: dataDir, MAOQIU_WORKSPACE: workspace, MAOQIU_RELEASE: release } = process.env
  if (!dataDir || !workspace || !release) throw Error('缺少独立宿主的安装配置')
  const installRoot = process.env.MAOQIU_INSTALL_ROOT ? resolve(process.env.MAOQIU_INSTALL_ROOT) : resolve(dataDir, '..')
  const log = createConnectorLog(dataDir, { file: join(installRoot, 'host.log') })
  const output = new Writable({ write(chunk: Buffer, _encoding, next) {
    log.write(chunk.toString('utf8'))
    next()
  } })
  globalThis.console = new Console(output, output)
  requireIndependentWindowsSecrets(dataDir)
  mkdirSync(workspace, { recursive: true })
  const paths = { root, workspace, dataDir }
  const managedFile = join(dataDir, 'desktop-connector.json')
  const settings = () => connectorSettings(paths)
  if (!existsSync(settings().file)) throw Error('找不到独立宿主的连接器配置')
  addInstalledCodexToPath()
  const agentManager = createAgentManager({ userData: process.env.MAOQIU_DESKTOP_PROFILE ?? join(installRoot, 'desktop-profile') })
  const notify = installedNotifier(installRoot)

  let connector: ChildProcess | undefined
  let generation: string | undefined
  let lastError: string | undefined
  let recoveryError: string | undefined
  let maintaining = false
  let stopping = false
  let expectedExit: ChildProcess | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAt: string | undefined
  let restarts = 0
  const recoveryDelays = [1000, 3000, 10000]
  const desktopBridge = {
    status: () => {
      const result = view()
      return {
        connectorRunning: result.connectorRunning,
        lastError: result.lastError,
        instances: result.instances.map((item: any) => ({
          id: item.id, name: item.name, adapterKey: item.adapterKey,
          workspaceRef: item.workspaceRef, profileId: item.profileId, detectedCommand: item.detectedCommand
        }))
      }
    },
    save: (value: unknown) => {
      if (stopping || maintaining) fail('连接器操作正在进行，请稍后再试', 409)
      if (recoveryError) fail(recoveryError, 409)
      return saveInstance(settings(), app.db, validateIpcPayload('connector:save', value))
    },
    legacyAgentManagerRoots: () => agentManager.legacyRoots?.() ?? [],
    syncInstanceMode: async ({ instanceId, adapterKey, codexProviderMode }: {
      instanceId: string; adapterKey: 'codex' | 'dsh' | 'hermes' | 'antigravity'; codexProviderMode?: 'official' | 'native'
    }) => {
      if (adapterKey !== 'codex' || !codexProviderMode || !['official', 'native'].includes(codexProviderMode)) return { ok: true }
      const current = settings()
      if (!current.editable) return { ok: false, error: '当前使用只读独立连接器 JSON，无法自动修改 codexProviderMode' }
      const raw = JSON.parse(readFileSync(current.file, 'utf8'))
      if (!Array.isArray(raw.instances)) return { ok: false, error: '连接器配置无效' }
      let found = false
      let previousMode: 'official' | 'native' = 'official'
      raw.instances = raw.instances.map((item: any) => {
        if (item.id !== instanceId) return item
        found = true
        previousMode = item.codexProviderMode === 'native' ? 'native' : 'official'
        const next = { ...item }
        if (codexProviderMode === 'native') next.codexProviderMode = 'native'
        else delete next.codexProviderMode
        return next
      })
      if (!found) return { ok: false, error: '找不到目标本机 Codex 实例' }
      const tmp = current.file + '.tmp'
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, current.file)
      return { ok: true, previousMode }
    },
    worktreeSource: (instance: { id: string; workspaceRef: string; adapterKey: string }) => worktreeSource(settings(), instance),
    restart: async () => {
      await connectorRequest('connector:restart', undefined, undefined)
      return { connectorRunning: Boolean(connector) }
    },
    openPath: openLocalPath,
    notify
  }
  const app = startServer({ host: '127.0.0.1', port: 0, dataDir, installProcessMonitor: true,
    desktop: desktopBridge,
    installedHost: { release, source: sourceRevision(root), startPaused: process.env.MAOQIU_START_PAUSED === '1',
      prepareStop, connectorRequest, worktreeSource: desktopBridge.worktreeSource,
      connectorRecovery: () => ({ attempts: restarts, retryAt, lastError: lastError && !connector ? '本机连接器待恢复' : undefined }),
      notify } })
  app.pauseLocalDispatch(true)
  await once(app.server, 'listening')
  const address = app.server.address()
  if (!address || typeof address === 'string') throw Error('独立宿主未获得本机端口')

  const port = address.port
  const { OWNER_TOKEN: _ownerToken, ...connectorEnv } = process.env
  function clearRecoveryTimer() {
    clearTimeout(retryTimer)
    retryTimer = undefined
    retryAt = undefined
  }
  function retryConnector() {
    if (stopping || connector || retryTimer || recoveryError) return
    if (restarts >= recoveryDelays.length) {
      lastError = '连接器多次启动失败。请检查配置后在执行实例设置中测试连接。'
      return
    }
    const wait = recoveryDelays[restarts]
    retryAt = new Date(Date.now() + wait).toISOString()
    retryTimer = setTimeout(() => {
      clearRecoveryTimer()
      if (stopping || connector) return
      if (!maintaining) {
        restarts++
        resumeSafely()
      }
      if (!connector) retryConnector()
    }, wait)
  }
  function resumeConnector() {
    if (stopping || connector) return
    try {
      recoverCodexSwitch(managedFile, app.db)
      recoveryError = undefined
    } catch (error) {
      recoveryError = '连接器已暂停。' + (error as Error).message
      throw Error(recoveryError)
    }
    const config = settings()
    settingsView(config)
    generation = randomUUID()
    app.expectLocalGeneration(generation)
    const scopes = app.db.prepare("SELECT id,runtimeScopeId FROM instances WHERE nodeId='local' AND runtimeScopeId IS NOT NULL").all()
    const child = spawn(process.execPath, [join(root, 'connector', 'index.ts'), config.file], {
      cwd: workspace, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...connectorEnv, NODE_TOKEN: app.auth.cfg.nodes.local,
        MAOQIU_NODE_URL: `ws://127.0.0.1:${port}/api/v1/node`,
        MAOQIU_CONNECTOR_GENERATION: generation,
        MAOQIU_EXPECTED_AGENT_SCOPES: JSON.stringify(Object.fromEntries(scopes.map(row => [row.id, row.runtimeScopeId]))) }
    })
    connector = child
    clearRecoveryTimer()
    lastError = undefined
    const startedAt = performance.now()
    child.on('error', () => {
      if (connector !== child) return
      lastError = '无法启动本机连接器'
      app.pauseLocalDispatch(true)
    })
    child.once('close', (code, signal) => {
      if (connector !== child) return
      connector = undefined
      app.pauseLocalDispatch(true)
      if (expectedExit === child) {
        expectedExit = undefined
        return
      }
      lastError ||= `本机连接器已退出（${signal ?? code ?? '未知原因'}）`
      if (performance.now() - startedAt >= 60_000) restarts = 0
      retryConnector()
    })
    child.once('spawn', () => {
      if (connector === child && !stopping) app.pauseLocalDispatch(false)
    })
  }
  function resolveInstanceHomes(instanceId: string, instanceList: Array<{ id: string; adapterKey: string; configurationHome?: string }>) {
    const variables = { codex: 'CODEX_HOME', dsh: 'DSH_HOME', hermes: 'HERMES_HOME', antigravity: 'ANTIGRAVITY_HOME' } as const
    const instances = instanceList.filter(instance => instance.configurationHome)
    const selected = instances.find(instance => instance.id === instanceId)
    if (!selected) throw Error('找不到指定的本机 Agent 实例')
    const env: Record<string, string> = {}
    for (const [adapter, key] of Object.entries(variables)) {
      const homes = new Set(instances.filter(instance => instance.adapterKey === adapter).map(instance => instance.configurationHome!))
      const home = homes.size === 1 ? [...homes][0] :
        selected.adapterKey === adapter ? selected.configurationHome! : agentHome(adapter as 'codex' | 'dsh' | 'hermes' | 'antigravity', undefined, workspace)
      env[key] = normalizeStablePath(home)
    }
    return env
  }
  function view() {
    const common = { connectorGeneration: generation, connectorRegistration: app.localConnectorStatus(generation) }
    try {
      if (recoveryError) throw Error(recoveryError)
      const base = settingsView(settings())
      const instances = base.instances.map((instance: { id: string; adapterKey: string; configurationHome?: string }) => {
        if (instance.adapterKey !== 'codex') return instance
        let codexManagerProviders: unknown[] = []
        try {
          codexManagerProviders = agentManager.codexProviders(resolveInstanceHomes(instance.id, base.instances))
        } catch {}
        return { ...instance, codexManagerProviders, codexIdentityChanged: codexProvider.identityChanged(instance.id, common.connectorRegistration) }
      })
      return { ...base, ...common, instances, connectorRunning: Boolean(connector), lastError }
    } catch {
      return { ...settings(), ...common, instances: [], connectorRunning: false,
        lastError: recoveryError ?? '无法读取连接器配置，请核对路径和 JSON 内容。' }
    }
  }
  function connectorCheckpoint(child: ChildProcess) {
    const request = 'handoff-check:' + randomUUID()
    return new Promise<boolean>(resolve => {
      const reply = (message: unknown) => {
        if (message && typeof message === 'object' && 'handoff' in message && message.handoff === request)
          finish('ready' in message && message.ready === true)
      }
      const timer = setTimeout(() => finish(false), 500)
      function finish(ready: boolean) {
        clearTimeout(timer)
        child.off('message', reply)
        resolve(ready)
      }
      child.on('message', reply)
      child.send(request, error => { if (error) finish(false) })
    })
  }
  function releaseCheckpoint(child = connector) {
    if (child?.connected) child.send('handoff-resume', () => {})
  }
  async function quitConnector(child: ChildProcess, signal?: AbortSignal) {
    const exited = once(child, 'close', { signal })
    expectedExit = child
    child.send('quit', error => { if (error && child.connected) child.disconnect() })
    await exited
  }
  function assertIdle(restart: boolean) {
    if ((!restart || connector) && (app.localQueriesPending() || localConnectorBusy(app.db, settings(), restart)))
      fail('本机 Agent 仍有运行或待核对操作，请等待结束或先核对回执', 409)
  }
  const lifecycle = {
    pause: app.pauseLocalDispatch,
    assertIdle,
    async stop() {
      const child = connector
      if (!child) return
      const ready = child.connected && await connectorCheckpoint(child)
      if (connector !== child) return
      if (!ready) {
        releaseCheckpoint(child)
        throw Object.assign(Error('本机连接器仍有活动或持久回执未确认，请稍后再试'), {
          status: 409, connectorStillServing: true
        })
      }
      try { assertIdle(true) }
      catch (error) {
        releaseCheckpoint(child)
        if (error instanceof Error) Object.assign(error, { connectorStillServing: true })
        throw error
      }
      await quitConnector(child, AbortSignal.timeout(8000))
    },
    running: () => Boolean(connector),
    resume: resumeConnector,
    resumeAfterExit() {
      lastError = '旧连接器未确认退出，已暂停本机派发。'
      connector?.once('close', () => setImmediate(() => {
        if (stopping || connector || maintaining) return
        resumeSafely()
      }))
    }
  }
  const codexProvider = codexProviderSettings({ db: app.db, settings, lifecycle, view,
    onStartError: (error: Error) => { lastError = error.message } })
  function resumeSafely() {
    try { resumeConnector() }
    catch {
      lastError = recoveryError ?? '无法启动本机连接器，请检查配置。'
    }
  }
  resumeSafely()

  async function connectorRequest(channel: unknown, value: unknown, directory: unknown) {
    if (typeof channel !== 'string') fail('连接器设置操作无效')
    try {
      const input = validateIpcPayload(channel, value)
      if (channel === 'connector:settings') return view()
      if (stopping || maintaining) fail('连接器操作正在进行，请稍后再试', 409)
      if (recoveryError && channel !== 'connector:restart') fail(recoveryError, 409)
      switch (channel) {
        case 'connector:save': return saveInstance(settings(), app.db, input)
        case 'connector:hermes-discover': return discoverHermes(settings())
        case 'connector:antigravity-discover': return discoverAntigravity(settings())
        case 'agent-manager:monitor': return app.agentMonitor(input, agentManager.dshMonitorSources(view().instances))
        case 'agent-manager:quota': return await app.agentQuota(input)
        case 'connector:worktree':
          if (directory === undefined) {
            validateWorktreeRequest(settings(), app.db, input.sourceId, input.instanceId)
            return { valid: true }
          }
          if (typeof directory !== 'string' || !isAbsolute(directory) || /[\r\n\0]/.test(directory))
            fail('请选择有效的工作树父目录')
          maintaining = true
          try {
            return await createWorktree(settings(), app.db, input.sourceId, input.instanceId, directory)
          } finally {
            maintaining = false
          }
        case 'connector:codex-provider':
        case 'connector:hermes-probe':
        case 'connector:antigravity-probe':
        case 'connector:restart':
          maintaining = true
          try {
            if (channel === 'connector:codex-provider') return await codexProvider.apply(input)
            if (channel === 'connector:hermes-probe') return await probeHermes(settings(), input)
            if (channel === 'connector:antigravity-probe') return await probeAntigravity(settings(), input)
            const { startError } = await maintainConnector(lifecycle, { restart: true })
            if (startError) lastError = startError.message
            else restarts = 0
            return view()
          } finally {
            maintaining = false
          }
        default: fail('连接器设置操作无效')
      }
    } catch (error) {
      if (error instanceof Error && 'status' in error) throw error
      fail(error instanceof Error ? error.message : '连接器设置操作失败')
    }
  }
  async function shutdown() {
    clearRecoveryTimer()
    const child = connector
    if (child) {
      try {
        await quitConnector(child, AbortSignal.timeout(8000))
      } catch {
        if (connector === child) {
          try { child.kill() } catch {}
          await Promise.race([once(child, 'close').catch(() => {}), delay(2000)])
        }
      }
    }
    await app.close()
  }
  async function prepareStop(updating: boolean) {
    if (stopping) fail('独立宿主正在停止', 409)
    if (maintaining) fail('连接器操作正在进行，请稍后再试', 409)
    stopping = true
    app.setHandoff(true)
    const deadline = performance.now() + 15_000
    let prepared = false
    try {
      while (performance.now() < deadline) {
        if (app.canHandoff()) {
          const child = connector
          if (!child) {
            if (!updating) {
              prepared = true
              break
            }
            if (!retryTimer || recoveryError) {
              fail('更新已延后：本机连接器未运行，无法核对持久回执', 409)
            }
          }
          if (child?.connected) {
            const previous = app.pauseLocalDispatch(true)
            try {
              prepared = await connectorCheckpoint(child) && connector === child && app.canHandoff()
            } finally {
              if (!prepared) {
                releaseCheckpoint(child)
                if (connector === child) app.pauseLocalDispatch(previous)
              }
            }
            if (prepared) break
          }
        }
        await delay(100)
      }
      if (!prepared) fail('交接已延后：仍有活动任务或连接器回执尚未确认，请稍后重试', 409)
      return () => void shutdown().then(() => process.exit(0), () => process.exit(1))
    } finally {
      if (!prepared) {
        releaseCheckpoint()
        stopping = false
        app.setHandoff(false)
        if (!connector && lastError) retryConnector()
      }
    }
  }
}

void run().catch(error => {
  if (error instanceof Error && error.message.startsWith('独立宿主')) console.error(error.message)
  else console.error('独立宿主启动失败，请检查安装目录、数据目录和诊断日志。')
  process.exit(1)
})
