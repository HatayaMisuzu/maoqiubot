const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { dirname, isAbsolute, join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { installedReleases, releasePath, verifyDependencies, validRelease } = require('./release-layout.cjs')
const { disableSupervisor, isPaused, setPaused, supervise, supervisorStatus } = require('./supervisor.cjs')

async function startDetached(file, args, env, cwd, logFile, windowsHide = true) {
  const log = logFile ? openSync(logFile, 'w') : undefined
  try {
    const child = spawn(file, args, { cwd, env, detached: true, windowsHide,
      stdio: ['ignore', log ?? 'ignore', log ?? 'ignore'] })
    await once(child, 'spawn')
    child.unref()
    return child
  } finally {
    if (log !== undefined) closeSync(log)
  }
}

async function main() {
  const [root, action = 'open', ...rest] = process.argv.slice(2)
  if (action === 'migrate-credentials' ? rest.length !== 1 || !isAbsolute(rest[0]) :
      action === 'update' ? rest.length !== 1 || !validRelease(rest[0]) :
      action === 'notifications' ? rest.length !== 1 || !['enable', 'disable', 'status', 'test'].includes(rest[0]) :
      rest.length || !['open', 'background', 'supervise', 'disable-supervision', 'recover', 'status', 'diagnostics', 'candidates', 'stop', 'close-ui', 'backup', 'backup-daily'].includes(action)) {
    throw Error('用法：MaoQiu.exe [open|background|supervise|status|diagnostics|candidates|stop|close-ui|backup|backup-daily|update <候选版本>|migrate-credentials <旧 Electron 配置绝对路径>|notifications <enable|disable|status|test>]')
  }
  const selection = join(root, 'current')
  const release = readFileSync(selection, 'utf8').trim()
  if (!validRelease(release)) throw Error('安装目录中的业务版本无效')
  const appRoot = releasePath(root, release)
  if (!appRoot) throw Error('找不到当前业务版本')
  const { installedHostLock, installedHostRequest, sourceRevision } = require(join(appRoot, 'desktop', 'installed-client.cjs'))
  const dataDir = join(root, 'data')
  const electron = join(root, 'runtime', 'electron', 'electron.exe')
  const env = { ...process.env, MAOQIU_INSTALL_ROOT: root, MAOQIU_DATA: dataDir, MAOQIU_RELEASE: release,
    MAOQIU_WORKSPACE: join(root, 'workspace'), MAOQIU_DESKTOP_PROFILE: join(root, 'desktop-profile') }
  for (const key of ['OWNER_TOKEN', 'NODE_TOKEN', 'MAOQIU_ATTACH_URL', 'MAOQIU_MANAGED_ATTACH',
    'MAOQIU_CONNECTOR_CONFIG', 'MAOQIU_NODE_URL', 'MAOQIU_START_PAUSED', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key]

  if (action === 'backup' || action === 'backup-daily') {
    const script = join(appRoot, 'scripts', 'installed-backup.ts')
    if (!existsSync(script)) throw Error('当前业务版本未包含独立安装的备份入口')
    const child = spawnSync(process.execPath, [script, action], { cwd: appRoot, env, stdio: 'inherit', windowsHide: true })
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
    return
  }
  if (action === 'supervise') return supervise(root, () => installedHostLock(dataDir), processAlive)
  if (action === 'disable-supervision') {
    disableSupervisor(root)
    return
  }
  if (action === 'recover' && isPaused(root)) {
    console.log(JSON.stringify({ started: false }))
    return
  }

  async function launchUI(close = false) {
    const args = close ? [appRoot, '--maoqiu-close-ui'] : [appRoot]
    return startDetached(electron, args,
      { ...env, MAOQIU_MANAGED_ATTACH: '1' }, appRoot, undefined, close)
  }

  async function runtime(dir, lock) {
    const status = await installedHostRequest(dir, lock)
    if (status.pid !== lock.pid || !validRelease(status.release)) {
      throw Error('数据目录中的宿主身份不匹配')
    }
    return status
  }

  async function readyLock(dir, host) {
    const deadline = Date.now() + 15000
    for (;;) {
      const lock = installedHostLock(dir)
      if (lock?.port) return lock
      if (Date.now() >= deadline || (host && host.exitCode !== null)) throw Error('独立宿主未能启动，请检查日志')
      await delay(100)
    }
  }

  async function waitForExit(pid) {
    const deadline = Date.now() + 10000
    while (processAlive(pid)) {
      if (Date.now() >= deadline) return false
      await delay(100)
    }
    return true
  }

  async function stopHost(dir, lock, action = 'stop') {
    await runtime(dir, lock)
    await installedHostRequest(dir, lock, action)
    if (!await waitForExit(lock.pid)) throw Error('独立宿主仍在关闭，请稍后查看状态')
  }

  async function checkHost(dir, expectedRelease, child) {
    const lock = await readyLock(dir, child)
    const deadline = Date.now() + 12000
    const expectedSource = sourceRevision(releasePath(root, expectedRelease))
    for (;;) {
      const status = await runtime(dir, lock)
      if ((child && lock.pid !== child.pid) || status.release !== expectedRelease ||
          expectedSource?.commit !== status.source?.commit || expectedSource?.dirty !== status.source?.dirty) {
        throw Error('候选版本身份不匹配')
      }
      if (status.connector) break
      if (Date.now() >= deadline) throw Error('候选版本的本机连接器未就绪')
      await delay(100)
    }
    const page = await fetch(`http://127.0.0.1:${lock.port}/`, { signal: AbortSignal.timeout(4000) })
    if (!page.ok || !(await page.text()).includes('id="shell"')) throw Error('候选版本无法提供前端')
    databaseVersion(join(dir, 'workbench.sqlite'), true)
    return lock
  }

  function select(nextRelease) {
    const next = join(root, `current-${randomUUID()}.tmp`)
    writeFileSync(next, nextRelease + '\n', { flag: 'wx' })
    try {
      renameSync(next, selection)
    } finally {
      rmSync(next, { force: true })
    }
  }

  function startHost(version, paused = false) {
    const cwd = releasePath(root, version)
    if (!cwd) throw Error('找不到要启动的业务版本')
    verifyDependencies(dirname(cwd))
    return startDetached(process.execPath, [join(cwd, 'scripts', 'installed-host.ts')], {
      ...env, MAOQIU_RELEASE: version, ...(paused ? { MAOQIU_START_PAUSED: '1' } : {})
    }, cwd, join(root, 'host-startup.log'))
  }

  async function activate(dir, lock) {
    const deadline = Date.now() + 3000
    let lastError
    for (;;) {
      try {
        await installedHostRequest(dir, lock, 'activate')
        return
      } catch (error) {
        lastError = error
        const status = await runtime(dir, lock).catch(() => null)
        if (status?.handingOff === false) return
        if (!status?.awaitingActivation || Date.now() >= deadline) throw lastError
        await delay(200)
      }
    }
  }

  if (action === 'notifications') {
    const notifications = join(appRoot, 'desktop', 'windows-notifications.cjs')
    const mode = rest[0]
    if (mode === 'enable' || mode === 'disable') {
      const profile = mkdtempSync(join(root, 'notification-profile-'))
      try {
        execFileSync(electron, [notifications, mode === 'enable' ? '--enable' : '--disable'], {
          env: { ...env, MAOQIU_NOTIFICATION_SHORTCUT: root, MAOQIU_NOTIFICATION_PROFILE: profile },
          timeout: 12000, windowsHide: true, stdio: 'ignore'
        })
      } catch {
        throw Error('无法更改毛球的开始菜单通知快捷方式')
      } finally {
        if (existsSync(profile) && dirname(realpathSync(profile)) === realpathSync(root)) rmSync(profile, { recursive: true })
      }
    }
    const { windowsNotification } = require(notifications)
    const setting = await windowsNotification(root, mode === 'test' ? '毛球后台通知测试' : '')
    console.log(JSON.stringify({ setting, ...(mode === 'test' ? { submitted: setting === 'Enabled' } : {}) }))
    return
  }
  let lock = installedHostLock(dataDir)
  if (action === 'close-ui') {
    await launchUI(true)
    return
  }
  if (action === 'status') {
    console.log(JSON.stringify({
      selectedRelease: release, selectedSource: sourceRevision(appRoot), running: Boolean(lock?.port),
      ...(lock?.port ? { startedAt: lock.startedAt, ...await runtime(dataDir, lock) } : {}),
      supervision: supervisorStatus(root, processAlive)
    }))
    return
  }
  if (action === 'diagnostics') {
    if (!lock?.port) throw Error('独立宿主尚未就绪，请先查看状态')
    const active = await runtime(dataDir, lock)
    const diagnostics = await installedHostRequest(dataDir, lock, 'diagnostics')
    console.log(JSON.stringify({ ...active, supervision: supervisorStatus(root, processAlive), ...diagnostics }))
    return
  }
  if (action === 'candidates') {
    const candidates = installedReleases(root).filter(entry => entry.release !== release)
      .map(entry => ({ release: entry.release, source: sourceRevision(entry.path) }))
    console.log(JSON.stringify({ selectedRelease: release, candidates }))
    return
  }
  if (action === 'stop') {
    if (lock && !lock.port) throw Error('独立宿主尚未就绪，请稍后重试')
    const wasPaused = isPaused(root)
    setPaused(root, true)
    try {
      if (lock) await stopHost(dataDir, lock)
    } catch (error) {
      if (!wasPaused && error.status === 409) setPaused(root, false)
      throw error
    }
    return
  }
  if (action === 'migrate-credentials') {
    if (lock) throw Error('迁移凭据前须停止独立宿主')
    const sourceFile = join(rest[0], 'Local State')
    if (!existsSync(sourceFile)) throw Error('旧 Electron 配置目录缺少 Local State')
    const profile = mkdtempSync(join(root, 'credential-profile-'))
    try {
      copyFileSync(sourceFile, join(profile, 'Local State'))
      execFileSync(electron, [join(appRoot, 'desktop', 'launcher', 'migrate-credentials.cjs')], {
        env: { ...env, MAOQIU_MIGRATE_PROFILE: profile }, timeout: 25000, windowsHide: true, stdio: 'ignore'
      })
      console.log(JSON.stringify(JSON.parse(readFileSync(join(profile, 'result.json'), 'utf8'))))
    } catch {
      throw Error('无法迁移预览凭据，请确认旧 Electron 配置对应当前 Windows 账户及数据副本')
    } finally {
      if (existsSync(profile) && dirname(realpathSync(profile)) === realpathSync(root)) rmSync(profile, { recursive: true })
    }
    return
  }
  if (action === 'update') {
    if (lock && !lock.port) throw Error('候选更新前须等待当前独立宿主就绪')
    const candidate = rest[0]
    if (candidate === release) throw Error('候选版本已是当前版本')
    const candidateRoot = releasePath(root, candidate)
    if (!candidateRoot) throw Error('候选版本尚未准备')
    verifyDependencies(dirname(candidateRoot))
    const script = join(candidateRoot, 'scripts', 'installed-host.ts')
    const probe = mkdtempSync(join(root, 'update-probe-'))
    const probeData = join(probe, 'data')
    mkdirSync(probeData)
    writeFileSync(join(probeData, 'desktop-connector.json'), JSON.stringify({ instances: [], nodeId: 'local', stateDir: join(probeData, 'node-local') }))
    let trial
    try {
      trial = await startDetached(process.execPath, [script], {
        ...env, MAOQIU_DATA: probeData, MAOQIU_WORKSPACE: join(probe, 'workspace'),
        MAOQIU_RELEASE: candidate, MAOQIU_START_PAUSED: '1'
      }, candidateRoot, join(probe, 'host-startup.log'))
      const probeLock = await checkHost(probeData, candidate, trial)
      if (!(await runtime(probeData, probeLock)).awaitingActivation) throw Error('候选宿主未进入待激活状态')
      await stopHost(probeData, probeLock)
      const existingDB = join(dataDir, 'workbench.sqlite')
      if (existsSync(existingDB) && databaseVersion(existingDB) !== databaseVersion(join(probeData, 'workbench.sqlite'))) {
        throw Error('数据库版本不同，预览更新需要独立迁移方案')
      }
    } catch (error) {
      if (trial && processAlive(trial.pid)) {
        const probeLock = installedHostLock(probeData)
        if (probeLock?.port && probeLock.pid === trial.pid) await stopHost(probeData, probeLock).catch(() => {})
        if (processAlive(trial.pid)) trial.kill()
        if (!await waitForExit(trial.pid)) throw Error(`${error.message}。候选进程仍在退出，检查目录：${probe}`)
      }
      const log = join(probe, 'host.log')
      if (existsSync(log)) copyFileSync(log, join(root, 'update-check.log'))
      throw error
    } finally {
      if ((!trial || !processAlive(trial.pid)) && dirname(realpathSync(probe)) === realpathSync(root)) {
        try {
          rmSync(probe, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
        } catch {
          console.error('候选检查目录暂未清理：' + probe)
        }
      }
    }
    const candidateSource = sourceRevision(candidateRoot)
    const updatingFile = join(root, 'updating.json')
    writeFileSync(updatingFile, JSON.stringify({ pid: process.pid, release, candidate, startedAt: new Date().toISOString() }) + '\n')
    try {
      if (lock) {
        if ((await runtime(dataDir, lock)).release !== release) throw Error('已运行独立宿主与当前安装版本不一致')
        await stopHost(dataDir, lock, 'update')
      }
      if (installedHostLock(dataDir)) throw Error('更新期间数据目录被其他宿主占用')
      let newHost
      let selectedNext = false
      try {
        if (lock) {
          await launchUI(true)
          newHost = await startHost(candidate, true)
          lock = await checkHost(dataDir, candidate, newHost)
          if (!(await runtime(dataDir, lock)).awaitingActivation) throw Error('候选宿主未进入待激活状态')
        }
        select(candidate)
        selectedNext = true
        if (lock) await activate(dataDir, lock)
      } catch (error) {
        if (!lock) throw error
        if (newHost && processAlive(newHost.pid)) {
          const active = installedHostLock(dataDir)
          if (active?.port && active.pid === newHost.pid) {
            const state = await runtime(dataDir, active).catch(() => null)
            if (state && !state.awaitingActivation) throw error
            await stopHost(dataDir, active).catch(() => {})
          }
          if (processAlive(newHost.pid)) {
            try { newHost.kill() } catch {}
            if (!await waitForExit(newHost.pid)) throw error
          }
        }
        if (installedHostLock(dataDir)) throw error
        if (selectedNext) select(release)
        const previousHost = await startHost(release)
        await checkHost(dataDir, release, previousHost)
        throw Error(`${error.message}。已恢复版本 ${release}`)
      }
    } finally {
      rmSync(updatingFile, { force: true })
    }
    console.log(JSON.stringify({
      selectedRelease: candidate, previousRelease: release, source: candidateSource,
      ...(candidateSource?.dirty ? { warning: '候选版本包含未提交的工作区改动，请注意核对来源提交' } : {})
    }))
    return
  }

  if (lock?.port) {
    const status = await runtime(dataDir, lock)
    // The launcher may have exited before it recorded a validated update.
    if (status.awaitingActivation && status.release !== release) {
      await stopHost(dataDir, lock)
      lock = null
    }
  }
  const host = !lock && await startHost(release)
  lock = await readyLock(dataDir, host).catch(() => { throw Error('独立宿主启动失败。请检查安装目录中的 host.log 和 host-startup.log。') })
  const status = await runtime(dataDir, lock)
  if (status.release !== release) throw Error('已运行独立宿主的版本与安装选择不一致，请先停止宿主')
  if (status.awaitingActivation) {
    await checkHost(dataDir, release, host)
    await activate(dataDir, lock)
  }
  if (action === 'recover') {
    console.log(JSON.stringify({ started: Boolean(host) }))
    return
  }
  setPaused(root, false)
  if (action === 'open') await launchUI()
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function databaseVersion(file, check = false) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (check && db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw Error('SQLite 快速检查失败')
    return db.prepare('PRAGMA user_version').get().user_version
  } finally {
    db.close()
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
