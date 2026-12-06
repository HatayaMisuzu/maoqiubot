import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Core } from '../chat/tools.ts'
import { allowedRoot, authorizedFilePath, hasSecretPath } from '../chat/files.ts'
import { markVerifiedToolResult, type VerifiedToolEvidence } from '../chat/progress-evidence.ts'
import { fail } from '../db/primitives.ts'
import { fingerprint } from './files.ts'
import { packFiles } from './pack-files.ts'
import { sanitizedPluginEnvironment } from './sandbox-client.ts'
import { nodePackBackendTools } from './pack-node-backends.ts'
import { pythonPackBackendTools } from './pack-python-backends.ts'

const backendChildren = new Set<ReturnType<typeof spawn>>()
process.once('exit', () => {
  for (const child of backendChildren) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => {})
      killer.unref()
    } else { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
  }
})

export type ControlledContext = {
  core: Core
  packageRoot: string
  config: Readonly<Record<string, unknown>>
  signal: AbortSignal
  assertAuthorized(): void
  root(index: number, kind: 'read' | 'write'): string
  path(index: number, path: string, kind: 'read' | 'write', directory?: boolean): string
  stage(index: number, path: string): string
  publish(index: number, path: string): Record<string, unknown>
  run(executable: string, args: string[], options: { cwd: string; timeoutMs?: number; input?: string }): Promise<{ stdout: string; stderr: string }>
}
export type ControlledTool = {
  name: string
  description: string
  parameters: object
  risk: 'read' | 'confirm'
  file?: 'read' | 'write'
  routine?: boolean
  network?: 'network.public' | 'network.api'
  execute(context: ControlledContext, args: any): Promise<unknown>
}

const packsRoot = fileURLToPath(new URL('../../plugins/packs/', import.meta.url))
const ids = [
  ['batch1', 'data-lab'], ['batch1', 'document-studio'], ['batch1', 'file-workbench'],
  ['batch1', 'local-workbench'], ['batch1', 'repo-workbench'], ['batch1', 'web-research'],
  ['batch2', 'extension-hub'], ['batch2', 'media-lab'], ['batch2', 'personal-office'],
  ['batch2', 'service-connect'], ['batch2', 'storage-recovery'], ['batch2', 'watch-notify']
]

/** Only release-reviewed bytes may run inside the host. Ordinary JS remains in its worker. */
export function assertControlledBackend(id: string, installedRoot: string) {
  const pack = ids.find(([, name]) => name === id)
  if (!pack) fail('此插件没有受控后端适配；请更新宿主或关闭 controlledBackend', 409)
  const canonical = join(packsRoot, ...pack)
  const files = treeForExecution(installedRoot)
  if ([...files.keys()].some(name => /(?:^|\/)__pycache__(?:\/|$)|\.(?:pyc|pyo)$/i.test(name)))
    fail('受控后端不能包含未审查的 Python 执行缓存，请重新安装干净发行包', 403)
  if (fingerprint(packFiles(canonical)) !== fingerprint(packFiles(installedRoot)))
    fail('受控后端只接受与当前发行版审查内容完全一致的插件，请从默认库重新安装；自定义代码仍使用普通隔离 Worker', 403)
}

// Import separately from packFiles: publication exclusions must never hide executable caches.
import { tree as treeForExecution } from './files.ts'

export function controlledBackendTools(id: string): ControlledTool[] {
  return [...pythonPackBackendTools(id), ...nodePackBackendTools(id)]
}

function noLinkedAncestors(path: string) {
  const base = parse(path).root
  if (!isAbsolute(path) || /^\\\\/.test(path)) fail('只接受本机已授权普通目录', 403)
  let cursor = base
  for (const part of relative(base, path).split(sep).filter(Boolean)) {
    cursor = join(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) fail('受控后端目录不能经过符号链接或 junction', 403)
  }
  return realpathSync(path)
}

async function terminateTree(child: ReturnType<typeof spawn>) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.once('error', () => { child.kill(); resolve() })
      killer.once('close', () => resolve())
    })
  } else {
    // Reviewed Python adapters translate TERM into their existing cancellation Event,
    // allowing converters in their own process group to be reaped before escalation.
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
    await new Promise(resolve => setTimeout(resolve, 1500))
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
  }
}

/** A fixed adapter chooses executable/argv; these values are never accepted as a tool's arguments. */
export async function runControlledProcess(executable: string, args: string[], options: {
  cwd: string; timeoutMs?: number; input?: string; signal: AbortSignal
}): Promise<{ stdout: string; stderr: string }> {
  options.signal.throwIfAborted()
  if (!args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) fail('后端参数无效')
  const timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) fail('后端超时范围无效')
  const child = spawn(executable, args, {
    cwd: options.cwd, env: { ...sanitizedPluginEnvironment(), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
    shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
  })
  backendChildren.add(child)
  let reason: 'cancelled' | 'timeout' | 'output-limit' | undefined
  let stdout = '', stderr = '', bytes = 0
  const limit = 1024 * 1024
  const abort = () => { reason ??= 'cancelled'; void terminateTree(child) }
  options.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => { reason ??= 'timeout'; void terminateTree(child) }, timeoutMs)
  const capture = (stream: 'stdout' | 'stderr', data: string) => {
    bytes += Buffer.byteLength(data)
    if (bytes > limit) { reason ??= 'output-limit'; void terminateTree(child); return }
    if (stream === 'stdout') stdout += data; else stderr += data
  }
  child.stdout!.setEncoding('utf8')
  child.stderr!.setEncoding('utf8')
  child.stdout!.on('data', data => capture('stdout', data))
  child.stderr!.on('data', data => capture('stderr', data))
  child.stdin!.on('error', () => {})
  const finished = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let spawnError: NodeJS.ErrnoException | undefined
    child.once('error', error => { spawnError = error })
    child.once('close', code => {
      backendChildren.delete(child)
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
      if (reason) {
        const errorCode = { cancelled: 'BACKEND_CANCELLED', timeout: 'BACKEND_TIMEOUT', 'output-limit': 'BACKEND_OUTPUT_LIMIT' }[reason]
        reject(Object.assign(new Error(`${errorCode}: 后端已终止并等待进程退出`), { code: errorCode, status: 409 }))
      } else if (spawnError) {
        reject(Object.assign(new Error(spawnError.code === 'ENOENT'
          ? `DEPENDENCY_MISSING: 未安装 ${basename(executable)}；请按插件锁文件手动安装，不会自动下载`
          : 'BACKEND_START_FAILED: 后端无法启动'), { code: spawnError.code === 'ENOENT' ? 'DEPENDENCY_MISSING' : 'BACKEND_START_FAILED', status: 409 }))
      } else if (code !== 0) {
        // Adapters use structured errors. Never forward arbitrary stderr or local environment values.
        let detail = 'BACKEND_FAILED: 后端执行失败，请核对依赖、格式和受控输入'
        try {
          const result = JSON.parse(stdout)
          const error = result.error
          if (error && /^[A-Z_]{2,60}$/.test(error.code)) detail = `${error.code}: ${String(error.message).slice(0, 600)}`
          if (Array.isArray(result.receipts) && result.receipts.length) {
            const partial = result.receipts.map((item: any) => Object.fromEntries(['op', 'source', 'target', 'sha256', 'copied', 'sourceRemoved']
              .filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]])))
            detail += `；已完成项回执（总计${partial.length}，最多展示前10项；其余请重新清单核对）：${JSON.stringify(partial.slice(0, 10)).slice(0, 6000)}`
          }
        } catch {}
        reject(Object.assign(new Error(detail), { code: detail.split(':')[0], status: 409 }))
      } else resolve({ stdout, stderr })
    })
  })
  if (options.signal.aborted) abort()
  child.stdin!.end(options.input ?? '')
  return finished
}

const mime: Record<string, string> = {
  '.json': 'application/json', '.csv': 'text/csv', '.md': 'text/markdown', '.txt': 'text/plain',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.wav': 'audio/wav', '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.zip': 'application/zip'
}

export async function invokeControlledBackend(tool: ControlledTool, options: {
  core: Core; packageRoot: string; config: Readonly<Record<string, unknown>>; pluginId: string;
  signal: AbortSignal; assertAuthorized(): void
}, args: Record<string, unknown>) {
  // The plugin host is also imported directly by non-chat clients. Resolve chat
  // access helpers only when invoking a backend, after module initialization.
  const { canShareDocuments, effectiveRoots, home } = await import('../chat/tools/shared.ts')
  const { core } = options
  const authorizationAbort = new AbortController()
  const signal = AbortSignal.any([options.signal, authorizationAbort.signal])
  const evidence: VerifiedToolEvidence[] = []
  const stages = new Map<string, string>()
  const usedRoots = new Map<string, string>()
  const assertAuthorized = () => {
    signal.throwIfAborted()
    options.assertAuthorized()
    for (const [key, grant] of usedRoots) {
      const [kind, index] = key.split(':')
      if (effectiveRoots(core, kind as 'read' | 'write')[Number(index)] !== grant) fail('调用期间目录授权已撤销或变更', 403)
    }
    const principal = core.principal
    if (principal?.executorKind === 'subbot') {
      const bot = core.db.prepare('SELECT lifecycleState,revision FROM subbots WHERE id=?').get(principal.executorId)
      if (!bot || bot.lifecycleState !== 'active' || Number(bot.revision) !== principal.subbotRevision) fail('调用期间小毛球授权或状态已改变', 403)
    }
    const background = principal?.backgroundAuth
    if (background) {
      const current = background.sourceKind === 'goal'
        ? core.db.prepare('SELECT status AS state,revision FROM goals WHERE id=?').get(background.sourceId)
        : core.db.prepare('SELECT state,revision FROM automation_schedules WHERE id=?').get(background.sourceId)
      if (!current || Number(current.revision) !== background.sourceRevision || !['active', 'running'].includes(String(current.state)))
        fail('调用期间后台来源已停止、暂停或修改授权', 403)
    }
  }
  const root = (index: number, kind: 'read' | 'write') => {
    assertAuthorized()
    if (!Number.isSafeInteger(index) || index < 0) fail('目录索引无效')
    const grant = effectiveRoots(core, kind)[index]
    if (!grant) fail(`缺少当前主体的 ${kind}Roots 授权`, 403)
    usedRoots.set(`${kind}:${index}`, grant)
    noLinkedAncestors(grant)
    return allowedRoot(grant, core.dir)
  }
  const path = (index: number, input: string, kind: 'read' | 'write', directory = false) => {
    if (typeof input !== 'string' || input.includes('\\') || (input !== '' && input.split('/').some(s => !s || s === '.' || s === '..')))
      fail('使用授权根内的 POSIX 相对路径', 403)
    const base = root(index, kind)
    const target = authorizedFilePath(base, input, kind === 'write' ? 'write' : 'existing')
    if (hasSecretPath(target)) fail('不能访问凭据或受保护资料', 403)
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (kind === 'write') {
      if (directory) {
        if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) fail('写入目录须是已授权普通目录', 403)
      } else {
        if (stat) fail('输出已存在；原件不会被覆盖，请另选文件名', 409)
      }
    } else if (!stat || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail('输入不是已授权普通文件或目录，或文件存在硬链接', 403)
    return target
  }
  const stage = (index: number, input: string) => {
    const target = path(index, input, 'write')
    if (stages.has(target)) return stages.get(target)!
    const temporary = join(dirname(target), `.maoqiu-output-${randomUUID()}${extname(target)}`)
    stages.set(target, temporary)
    return temporary
  }
  const publish = (index: number, input: string) => {
    const base = root(index, 'write')
    const target = authorizedFilePath(base, input, 'write')
    const temporary = stages.get(target)
    if (!temporary) fail('只登记本次调用私有暂存的新产物；不可借写权限读取已有文件', 403)
    authorizedFilePath(base, relative(base, temporary))
    const stat = lstatSync(temporary)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) fail('产物须为不超过 16 MiB 的普通无硬链接文件', 413)
    const bytes = readFileSync(temporary)
    assertAuthorized()
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    // Exclusive link is atomic and refuses a file created concurrently after path validation.
    linkSync(temporary, target)
    let attachment: any
    try {
      attachment = home(core, 'POST', '/attachments', {
        name: basename(target), contentType: mime[extname(target).toLowerCase()] ?? 'application/octet-stream', data: bytes.toString('base64'),
        projectIds: core.thread.projectId ? [core.thread.projectId] : []
      })
    } catch (error) { rmSync(target); throw error }
    rmSync(temporary)
    stages.delete(target)
    evidence.push({ kind: 'artifact', identity: `${core.thread.projectId ?? 'personal'}:${target}`, digest: sha256 })
    return { path: input, bytes: bytes.length, sha256, attachmentId: attachment.id, downloadPath: `/api/v1/attachments/${attachment.id}?download=1` }
  }
  assertAuthorized()
  if (tool.file && !canShareDocuments(core)) fail('当前模型或主体没有分享文件/附件内容的授权', 403)
  const permissionWatch = setInterval(() => {
    try { assertAuthorized() } catch (error) { authorizationAbort.abort(error) }
  }, 200)
  permissionWatch.unref()
  try {
    const result = await tool.execute({ core, packageRoot: options.packageRoot, config: options.config, signal,
      assertAuthorized, root, path, stage, publish,
      run: (executable, argv, opts) => {
        assertAuthorized()
        return runControlledProcess(executable, argv, { ...opts, signal })
      }
    }, args)
    assertAuthorized()
    if (evidence.length && result && typeof result === 'object') markVerifiedToolResult(result, evidence)
    return result
  } catch (error) {
    throw authorizationAbort.signal.aborted ? authorizationAbort.signal.reason : error
  } finally {
    clearInterval(permissionWatch)
    // Clean only private random staging names; never delete a merely planned user destination.
    for (const output of stages.values()) {
      try {
        const stat = lstatSync(output, { throwIfNoEntry: false })
        if (stat?.isFile() && !stat.isSymbolicLink()) rmSync(output)
      } catch {}
    }
  }
}
