import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ToolContext, DeclarativeTool } from '../../contracts/plugin.ts'
import { hasSecretPath } from '../chat/files.ts'
import { fail } from '../db/index.ts'
import { declarativeTool } from './api-tool.ts'
import type { ControlledContext, ControlledTool } from './controlled-backend.ts'
import { validateSchema } from './registry.ts'

const root = { type: 'integer', minimum: 0, maximum: 9 }
const path = { type: 'string', minLength: 1, maxLength: 220 }
const properties = (values: object, required: string[] = []) => ({ type: 'object', additionalProperties: false, properties: values, required })
const text = (maximum = 1000) => ({ type: 'string', maxLength: maximum })
const object = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const load = (ctx: ControlledContext, relative: string) => import(pathToFileURL(join(ctx.packageRoot, relative)).href)
const assert = (ctx: ControlledContext) => { ctx.signal.throwIfAborted(); ctx.assertAuthorized() }
const tool = (name: string, description: string, parameters: object, execute: ControlledTool['execute'], extra: Partial<ControlledTool> = {}): ControlledTool =>
  ({ name, description, parameters, risk: 'read', async execute(ctx, args) {
    try { return await execute(ctx, args) } catch (error) {
      if (ctx.signal.aborted || object(error) && typeof error.status === 'number') throw error
      const code = object(error) && typeof error.code === 'string' && /^[A-Z_]{2,60}$/.test(error.code) ? error.code :
        error instanceof Error ? /^[A-Z_]{2,60}(?=:|$)/.exec(error.message)?.[0] : undefined
      const detail: Record<string, string> = {
        DEPENDENCY_MISSING: '所需 CLI 或 Python 模块未安装；按插件依赖锁文件由所有者安装，不会自动下载',
        TIMEOUT: '后端执行超时，已请求终止并核对回收', GIT_TIMEOUT: 'Git 读取超时，已终止对应进程',
        AUTHORIZATION_DENIED: '后端拒绝此目录、配方、仓库配置或未审查操作',
        CANCELLED: '操作取消，已回收本次资源', RESULT_LIMIT: '结果超过限制，请缩小输入或分页读取',
        MEDIA_COMMAND_FAILED: 'FFmpeg/ffprobe 操作失败；检查输入格式与操作参数',
        GIT_FAILED: 'Git 读取失败，请核对目标为已授权普通仓库以及操作条件'
      }
      fail(`${code ?? 'BACKEND_FAILED'}: ${code && detail[code] || '受控后端失败；请核对依赖、输入格式及当前授权，独立工作可继续'}`, 409)
    }
  }, ...extra })

function invocation(ctx: ControlledContext): ToolContext {
  const c = ctx.core
  return {
    actor: c.actor, executorId: c.principal?.executorId, threadId: c.thread.id, messageId: c.current.id,
    projectId: c.thread.projectId, taskId: c.coordination?.taskId ?? c.thread.taskId, runId: c.coordination?.runId,
    signal: ctx.signal, maxResultBytes: 7500, requestText: c.current.text,
    authorizedDestinations: [...(c.webDestinations ?? [])]
  }
}

async function configuredGet(ctx: ControlledContext, declaration: unknown, payload: Record<string, unknown>) {
  if (!object(declaration) || declaration.method !== 'GET') fail('仅可调用所有者配置并审查的固定 GET；草稿不会自动获得网络权限', 403)
  const definition = declarativeTool(declaration as DeclarativeTool)
  if (!validateSchema(definition.parameters)(payload)) fail('查询参数不符合已审查连接的 Schema')
  assert(ctx)
  return definition.execute(payload, invocation(ctx))
}

async function existingWriteDirectory(ctx: ControlledContext, index: number, relative: string) {
  const { effectiveRoots } = await import('../chat/tools/shared.ts')
  const target = ctx.path(index, relative, 'write', true)
  const readable = effectiveRoots(ctx.core, 'read').some((_root, readIndex) => {
    const base = ctx.root(readIndex, 'read')
    const within = relativePath(base, target)
    if (within === null) return false
    return ctx.path(readIndex, within, 'read', true) === target
  })
  if (!readable) fail('读取或修改现有备份库还需要当前主体对该目录的 readRoots 授权；write-only 不允许外传库内容', 403)
  return target
}

function relativePath(base: string, target: string) {
  const rel = relative(base, target)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) ? null : rel.split(sep).join('/')
}

function backendStatus(id: string): ControlledTool {
  return tool('backend_status', '查询本插件真实接入方式、外部依赖及尚未配置的边界，不会自动下载依赖。', properties({}), async ctx => {
    assert(ctx)
    if (id === 'web-research') return { mode: 'host-web-and-source-archive', ...ctx.core.plugins?.webDiagnostics(),
      tools: ['web__search', 'web__read', 'web_research__query_plan', 'web_research__source_table', 'web_research__archive_sources'] }
    if (id === 'personal-office') return {
      mode: 'reviewed-account-get-and-local-drafts', accounts: Array.isArray(ctx.config.httpOperations)
        ? [...new Set(ctx.config.httpOperations.filter(object).map(row => row.accountId))] : [],
      queryReady: Array.isArray(ctx.config.httpOperations) && ctx.config.httpOperations.length > 0,
      draftReady: true, sendReady: false, oauthImplemented: false, imapImplemented: false,
      nextAction: '以本机所有者配置 httpOperations 的账户、只读操作和固定声明式 GET；真实发送不可用。'
    }
    if (id === 'storage-recovery') return {
      mode: 'local-cli-only', rcloneConfigured: typeof ctx.config.rclonePath === 'string' && existsSync(ctx.config.rclonePath),
      resticConfigured: typeof ctx.config.resticPath === 'string' && existsSync(ctx.config.resticPath),
      credentialReferenceConfigured: typeof ctx.config.passwordEnv === 'string', cloudReady: false,
      metadataRestoration: 'OS-dependent; content recovery is verified separately',
      nextAction: '安装已审查的 rclone/restic 并配置绝对 CLI 路径；restic 只接受 MAOQIU_PLUGIN_KEY_* 密钥引用。'
    }
    if (id === 'media-lab') return { mode: 'ffmpeg-ffprobe', probeReady: 'dependency-check-on-call',
      transforms: ['transcode', 'clip', 'resize', 'crop', 'rotate', 'frame', 'concat'],
      ocrReady: false, asrReady: false, nextAction: 'FFmpeg/ffprobe 需在 PATH；OCR/ASR 不自动安装或下载模型。' }
    if (id === 'local-workbench') return { mode: 'server-machine', platform: process.platform,
      processReady: true, desktopBridgeAvailable: Boolean(ctx.core.desktop), interactiveDesktopReady: 'probe-on-call',
      guiConfigured: process.platform === 'win32' && object(ctx.config.uia) && (await import('../chat/tools/shared.ts')).chatPolicy(ctx.core.dir).desktop === true,
      guiReady: 'dependency-desktop-and-process-identity-checked-on-call',
      nextAction: 'UIA仅前台、宿主desktop授权、所有者固定PID/启动身份/action；操作的是工作台服务器的交互桌面。' }
    if (id === 'service-connect') return { mode: 'reviewed-declarative-get', connections: Array.isArray(ctx.config.connections)
      ? ctx.config.connections.filter(object).map(row => ({ id: row.id, method: row.httpTool?.method })) : [],
      nextAction: 'OpenAPI 转换仅生成草稿；所有者审查并配置 connections 后才可真实读取。' }
    if (id === 'extension-hub') return { mode: 'existing-registry-github-read-tools',
      tools: ['extension_hub__candidate_check', 'extension_hub__mcp_registry_search', 'extension_hub__github_repository_search'],
      installPath: 'plugin_scaffold/plugin_validate/plugin_review/plugin_activate；所有者现有审查与摘要授权', autoExecuteCandidates: false }
    if (id === 'watch-notify') return { mode: 'host-events-and-bounded-file-watch',
      forwardedTypes: ctx.config.forwardedTypes ?? [], permanentFileWatch: false, externalNotifications: false,
      nextAction: '宿主事件复用现有事件适配器和计划；单文件等待按调用取消，不建立隐藏常驻监听。' }
    return { mode: 'reviewed-local-git', operations: ['status', 'diff', 'log', 'branches', 'remotes'], pushEnabled: false }
  })
}

const localTools = () => [
  tool('process_check', '在授权目录启动宿主固定 Node 诊断进程，查询运行态并精确停止；不会执行模型提供的命令。',
    properties({ root, observeMs: { type: 'integer', minimum: 10, maximum: 2000 } }, ['root']), async (ctx, args) => {
      const { ProcessManager } = await load(ctx, 'src/process-manager.mjs')
      const cwd = ctx.root(args.root, 'read')
      const manager = new ProcessManager({ roots: [cwd], recipes: { runtime: {
        executable: process.execPath, cwd, args: ['-e', "process.stdout.write('maoqiu-runtime-ready\\n');setInterval(()=>{},1000)"]
      } } })
      try {
        assert(ctx)
        const started = await manager.start('runtime', { signal: ctx.signal, timeoutMs: 10000 })
        const running = manager.status(started.id)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(done, args.observeMs ?? 100)
          const abort = () => { clearTimeout(timer); reject(ctx.signal.reason) }
          function done() { ctx.signal.removeEventListener('abort', abort); resolve() }
          ctx.signal.addEventListener('abort', abort, { once: true })
          if (ctx.signal.aborted) abort()
        })
        const stopped = await manager.cancel(started.id)
        return { machine: 'workbench-server', started, running, stopped, output: manager.tail(started.id).output }
      } finally { await manager.close() }
    }, { file: 'read' }),
  tool('run_recipe', '执行所有者配置的固定进程配方并回收进程；模型只能选择配方 ID，不能指定命令、参数或目录。',
    properties({ root, recipeId: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,39}$' } }, ['root', 'recipeId']), async (ctx, args) => {
      if (ctx.core.actor !== 'user') fail('进程配方仅支持前台所有者批准执行', 403)
      const recipes = ctx.config.processRecipes
      if (!object(recipes) || !Object.hasOwn(recipes, args.recipeId)) fail('未配置该配方；请由所有者审查固定命令及影响范围', 409)
      const recipe = recipes[args.recipeId]
      if (!object(recipe) || !isAbsolute(recipe.executable) || !Array.isArray(recipe.args) || recipe.args.some((a: unknown) => typeof a !== 'string')) fail('固定进程配方配置无效')
      const cwd = ctx.path(args.root, recipe.cwd ?? '', 'read', true)
      const { ProcessManager } = await load(ctx, 'src/process-manager.mjs')
      const manager = new ProcessManager({ roots: [ctx.root(args.root, 'read')], recipes: { selected: { executable: recipe.executable, args: recipe.args, cwd } } })
      try {
        assert(ctx)
        const started = await manager.start('selected', { signal: ctx.signal, timeoutMs: 30000 })
        const final = await manager.wait(started.id)
        return { machine: 'workbench-server', ...final, output: manager.tail(started.id).output }
      } finally { await manager.close() }
    }, { file: 'read', risk: 'confirm' }),
  tool('uia_operation', '操作工作台服务器的 Windows 测试/授权窗口；仅前台所有者固定 PID、进程启动身份和动作，拒绝密码控件与跨进程窗口。',
    properties({ action: { enum: ['windows', 'tree', 'focus', 'close', 'click', 'type_text'] },
      handle: { type: 'integer', minimum: 1 }, index: { type: 'integer', minimum: 0, maximum: 199 }, text: text(4096) }, ['action']), async (ctx, args) => {
      if (ctx.core.actor !== 'user' || process.platform !== 'win32') fail('PLATFORM_UNAVAILABLE: UIA仅前台所有者在Windows工作台服务器执行', 403)
      const { chatPolicy } = await import('../chat/tools/shared.ts')
      if (!chatPolicy(ctx.core.dir).desktop) fail('AUTHORIZATION_DENIED: 尚未启用工作台desktop授权', 403)
      const configuration = ctx.config.uia
      if (!object(configuration) || !Array.isArray(configuration.targets) || !configuration.targets.length ||
        !Array.isArray(configuration.actions) || !configuration.actions.includes(args.action)) fail('AUTHORIZATION_DENIED: 所有者未配置本次UIA动作和窗口进程身份', 403)
      const targets = configuration.targets
      const python = configuration.pythonPath
      if (typeof python !== 'string' || !isAbsolute(python) || !existsSync(python)) fail('DEPENDENCY_MISSING: 请安装requirements-windows.lock并配置UIA虚拟环境pythonPath', 409)
      assert(ctx)
      const response = await ctx.run(python, ['-I', '-X', 'utf8', '-B', join(ctx.packageRoot, 'src/windows-uia.py')], {
        cwd: ctx.packageRoot, timeoutMs: 15000,
        input: JSON.stringify({ action: args.action, handle: args.handle, index: args.index, text: args.text,
          grants: { pids: targets.map(target => target.pid), processTimes: Object.fromEntries(targets.map(target => [target.pid, target.creationTime])), actions: configuration.actions } })
      })
      const receipt = JSON.parse(response.stdout)
      if (!receipt.ok) fail('UIA_FAILED: 本次UIA操作未完成', 409)
      return { machine: 'workbench-server', ...receipt.data }
    }, { risk: 'confirm' })
]

const repoTools = () => [tool('repository_read', '读取授权临时或项目仓库的真实状态、diff、历史和分支；不执行 hook、不读取认证配置、不推送。',
  properties({ root, path: { type: 'string', maxLength: 220 }, operation: { enum: ['status', 'diff', 'log', 'branches', 'remotes'] }, staged: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['root', 'operation']), async (ctx, args) => {
    const directory = args.path ? ctx.path(args.root, args.path, 'read', true) : ctx.root(args.root, 'read')
    const { GitWorkbench } = await load(ctx, 'src/git-backend.mjs')
    const backend = new GitWorkbench({ root: ctx.root(args.root, 'read'), repositories: [directory] })
    try {
      assert(ctx)
      let paths: string[] | undefined
      if (args.operation === 'diff') {
        paths = await backend.changedPaths(directory, { signal: ctx.signal, staged: args.staged ?? false })
        if (paths!.length > 1000) fail('仓库变更超过 1000 个文件，请缩小读取范围', 413)
        if (paths!.some(entry => hasSecretPath(entry))) fail('diff 涉及受保护文件，已拒绝读取内容', 403)
        assert(ctx)
      }
      const result = await backend[args.operation](directory, { signal: ctx.signal, limit: args.limit ?? 20, staged: args.staged ?? false, paths })
      return { operation: args.operation, ...result }
    } finally { await backend.close() }
  }, { file: 'read' })]

const researchTools = () => [tool('archive_sources', '将本轮宿主真实获取的 Web 来源去重并保存为新 JSON 附件；来源 ID 必须来自当前线程 Web 回执。',
  properties({ root, output: path, sourceIds: { type: 'array', minItems: 1, maxItems: 12, uniqueItems: true, items: text(160) } }, ['root', 'output', 'sourceIds']), async (ctx, args) => {
    const sources = args.sourceIds.map((id: string) => {
      const item = ctx.core.webSources?.get(id)
      if (!item) fail('来源 ID 不在本轮真实 Web 回执中：' + id, 403)
      return { url: item.url, title: item.title, retrievedAt: item.retrievedAt }
    })
    const { sourceTable } = await load(ctx, 'src/research.mjs')
    const data = sourceTable({ sources }, ctx.signal)
    if (!args.output.endsWith('.json')) fail('来源归档需要 .json 文件名')
    const destination = ctx.stage(args.root, args.output)
    assert(ctx)
    writeFileSync(destination, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 })
    return { data, artifact: ctx.publish(args.root, args.output) }
  }, { file: 'write', risk: 'confirm', routine: true })]

const mediaTools = () => [
  tool('probe', '用真实 ffprobe 读取授权媒体文件的格式、尺寸、流和时长。', properties({ root, input: path }, ['root', 'input']), async (ctx, args) => {
    ctx.path(args.root, args.input, 'read')
    const { createMediaBackend } = await load(ctx, 'src/backend.mjs')
    const folder = ctx.root(args.root, 'read')
    assert(ctx)
    return createMediaBackend({ inputRoot: folder, outputRoot: folder }).probe(args.input, { signal: ctx.signal })
  }, { file: 'read' }),
  tool('transform', '用已审查 FFmpeg 操作转换、裁剪、缩放、旋转或抽帧，生成新文件并登记可读取附件；不接受命令或滤镜代码。',
    properties({ inputRoot: root, outputRoot: root, input: path, output: path,
      operation: { enum: ['transcode', 'clip', 'resize', 'crop', 'rotate', 'frame', 'concat'] },
      format: { enum: ['wav', 'flac', 'mp3', 'mp4', 'webm', 'png', 'jpg', 'webp'] },
      width: { type: 'integer', minimum: 1, maximum: 8192 }, height: { type: 'integer', minimum: 1, maximum: 8192 },
      x: { type: 'integer', minimum: 0, maximum: 8191 }, y: { type: 'integer', minimum: 0, maximum: 8191 },
      degrees: { enum: [90, 180, 270] }, fit: { enum: ['contain', 'cover'] },
      startSeconds: { type: 'number', minimum: 0, maximum: 604800 }, durationSeconds: { type: 'number', exclusiveMinimum: 0, maximum: 604800 },
      atSeconds: { type: 'number', minimum: 0, maximum: 604800 }, inputs: { type: 'array', minItems: 1, maxItems: 16, items: path }
    }, ['inputRoot', 'outputRoot', 'input', 'output', 'operation']), async (ctx, args) => {
      ctx.path(args.inputRoot, args.input, 'read')
      for (const input of args.inputs ?? []) ctx.path(args.inputRoot, input, 'read')
      const output = ctx.stage(args.outputRoot, args.output)
      const staging = mkdtempSync(join(ctx.root(args.outputRoot, 'write'), '.media-stage-'))
      const { createMediaBackend } = await load(ctx, 'src/backend.mjs')
      const backend = createMediaBackend({ inputRoot: ctx.root(args.inputRoot, 'read'), outputRoot: staging })
      const operation = { resize: 'resizeImage', crop: 'cropImage', rotate: 'rotateImage', frame: 'extractFrame', concat: 'concatAudio' }[args.operation as string] ?? args.operation
      try {
        assert(ctx)
        const receipt = await backend[operation](args.operation === 'concat' ? args.inputs : args.input, basename(output), { ...args, signal: ctx.signal, timeoutMs: 120000 })
        assert(ctx)
        linkSync(join(staging, basename(output)), output)
        rmSync(join(staging, basename(output)))
        return { ...receipt, output: args.output, artifact: ctx.publish(args.outputRoot, args.output) }
      } finally { rmSync(staging, { recursive: true, force: true }) }
    }, { file: 'write', risk: 'confirm', routine: true })
]

const officeTools = () => [
  tool('account_query', '通过所有者已审查的账户固定 GET 读取邮件、日历、任务或联系人；未配置账户及真实发送均拒绝。',
    properties({ accountId: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' }, operation: { enum: ['mail.search', 'mail.read', 'calendar.query', 'tasks.query', 'contacts.query', 'notes.query'] }, payload: { type: 'object' } }, ['accountId', 'operation']), async (ctx, args) => {
      const rows = ctx.config.httpOperations
      const row = Array.isArray(rows) ? rows.find(row => object(row) && row.accountId === args.accountId && row.operation === args.operation) : undefined
      if (!object(row)) fail('该账户和只读操作未获配置授权；OAuth/IMAP 尚未实现', 403)
      return { accountId: args.accountId, operation: args.operation, result: await configuredGet(ctx, row.httpTool, args.payload ?? {}) }
    }, { network: 'network.api' }),
  tool('draft_mail', '生成本地邮件草稿，可保存为附件；不会连接账户、发送邮件或改变云端内容。',
    properties({ to: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' } }, subject: text(400), body: text(10000) }, ['to', 'subject', 'body']), async (ctx, args) => {
      assert(ctx)
      return { kind: 'local-mail-draft', sent: false, accountMutation: false, to: args.to, subject: args.subject, body: args.body }
    }),
  tool('calendar_conflicts', '核对输入的日历与计划是否时间冲突；要求显式时区，不联网或创建事件。',
    properties({ events: { type: 'array', maxItems: 100, items: { type: 'object' } }, proposed: { type: 'object' } }, ['events', 'proposed']), async (ctx, args) => {
      const { findCalendarConflicts } = await load(ctx, 'src/office.js')
      assert(ctx)
      return { conflicts: findCalendarConflicts(args.events, args.proposed), created: false }
    })
]

const serviceTools = () => [tool('connection_read', '调用所有者审查并配置的固定 GET 连接；OpenAPI 草稿、其他方法及未授权连接不能执行。',
  properties({ connectionId: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,63}$' }, parameters: { type: 'object' } }, ['connectionId']), async (ctx, args) => {
    const connections = ctx.config.connections
    const row = Array.isArray(connections) ? connections.find(row => object(row) && row.id === args.connectionId) : undefined
    if (!object(row)) fail('该连接尚未经过所有者审查配置；请先审查 OpenAPI 转换草稿', 403)
    return { connectionId: args.connectionId, result: await configuredGet(ctx, row.httpTool, args.parameters ?? {}) }
  }, { network: 'network.api' })]

const storageTools = () => [
  tool('inventory', '列出授权目录真实文件的字节数和 SHA-256；排除凭据、数据库、链接和浏览器数据。',
    properties({ root, path: { type: 'string', maxLength: 220 } }, ['root']), async (ctx, args) => {
      const directory = args.path ? ctx.path(args.root, args.path, 'read', true) : ctx.root(args.root, 'read')
      const { inventory } = await load(ctx, 'lib/storage.mjs')
      assert(ctx)
      const result = await inventory(directory)
      if (result.length > 1000 || Buffer.byteLength(JSON.stringify(result)) > 256000) fail('文件清单超过限制，请选择更小的子目录', 413)
      return { manifest: result, files: result.length }
    }, { file: 'read' }),
  tool('local_backup', '通过所有者配置的 rclone/restic 对授权本地目录复制、增量快照或内容恢复；不执行云同步或删除。',
    properties({ operation: { enum: ['copy', 'init', 'backup', 'snapshots', 'check', 'restore_contents'] }, sourceRoot: root, source: path,
      destinationRoot: root, destination: path, repositoryRoot: root, repository: path,
      receipt: { type: 'object' }, dryRun: { type: 'boolean' } }, ['operation']), async (ctx, args) => {
      const cli = args.operation === 'copy' ? ctx.config.rclonePath : ctx.config.resticPath
      if (typeof cli !== 'string' || !isAbsolute(cli) || !existsSync(cli)) fail(`DEPENDENCY_MISSING: 请安装并由所有者配置 ${args.operation === 'copy' ? 'rclonePath' : 'resticPath'} 的已审查绝对 CLI 路径`, 409)
      const { LocalStorageBackend } = await load(ctx, 'lib/storage.mjs')
      const staging = mkdtempSync(join(tmpdir(), 'maoqiu-storage-operation-'))
      const source = args.source === undefined ? undefined : ctx.path(args.sourceRoot, args.source, 'read', true)
      const destination = args.destination === undefined ? undefined : ctx.path(args.destinationRoot, args.destination, 'write')
      const repository = args.repository === undefined ? undefined : args.operation === 'init'
        ? ctx.path(args.repositoryRoot, args.repository, 'write') : await existingWriteDirectory(ctx, args.repositoryRoot, args.repository)
      const passwordEnv = ctx.config.passwordEnv
      const backend = new LocalStorageBackend({ rclone: ctx.config.rclonePath, restic: ctx.config.resticPath, workDir: staging,
        sourceRoots: source ? [source] : [], destinationRoots: destination ? [ctx.root(args.destinationRoot, 'write')] : [],
        repositoryRoots: repository ? [ctx.root(args.repositoryRoot, 'write')] : [],
        authorize: () => { assert(ctx); return true }, passwordProvider: () => {
          if (typeof passwordEnv !== 'string' || !/^MAOQIU_PLUGIN_KEY_[A-Z0-9_]{1,80}$/.test(passwordEnv)) fail('restic 需要所有者配置的 MAOQIU_PLUGIN_KEY_* 密钥引用', 409)
          const value = process.env[passwordEnv]
          if (!value) fail('restic 密钥引用尚未配置', 409)
          return value
        }
      })
      try {
        assert(ctx)
        if (args.operation === 'copy' && source && destination) return await backend.copy(source, destination, { dryRun: args.dryRun !== false, signal: ctx.signal })
        if (args.operation === 'init' && repository) return await backend.initRepository(repository, { signal: ctx.signal })
        if (args.operation === 'backup' && source && repository) return await backend.backup(source, repository, { signal: ctx.signal })
        if (args.operation === 'snapshots' && repository) return { snapshots: await backend.snapshots(repository, { signal: ctx.signal }) }
        if (args.operation === 'check' && repository) return await backend.check(repository, { signal: ctx.signal })
        if (args.operation === 'restore_contents' && repository && source && destination) {
          if (!object(args.receipt) || args.receipt.sourceRoot !== source) fail('备份回执来源与当前授权目录不一致', 403)
          return await backend.restoreContents(repository, args.receipt, destination, { signal: ctx.signal })
        }
        fail('该操作缺少必要的授权 source/destination/repository 及对应根目录参数')
      } finally { rmSync(staging, { recursive: true, force: true }) }
    }, { file: 'write', risk: 'confirm' })
]

const watchTools = () => [tool('wait_file_change', '短期等待单个授权文件的真实变化并返回去重内容摘要；完成、超时或取消后关闭监听。',
  properties({ root, path, timeoutMs: { type: 'integer', minimum: 100, maximum: 30000 } }, ['root', 'path']), async (ctx, args) => {
    const file = ctx.path(args.root, args.path, 'read')
    const { watchFileSource } = await load(ctx, 'src/file-source.js')
    const source = watchFileSource(file, { root: ctx.root(args.root, 'read') })
    assert(ctx)
    if (statSync(file).size > 16 * 1024 * 1024) fail('单文件监听摘要限制为 16 MiB', 413)
    const before = createHash('sha256').update(readFileSync(file)).digest('hex')
    let stop: (() => void) | undefined
    try {
      return await new Promise((resolve, reject) => {
        const abort = () => finish(undefined, ctx.signal.reason ?? Error('CANCELLED'))
        const timer = setTimeout(() => finish({ changed: false, reason: 'timeout', digest: before }), args.timeoutMs ?? 10000)
        function finish(result: unknown, error?: unknown) {
          clearTimeout(timer); stop?.(); ctx.signal.removeEventListener('abort', abort)
          if (error) reject(error); else resolve(result)
        }
        ctx.signal.addEventListener('abort', abort, { once: true })
        stop = source.start(() => {
          try {
            assert(ctx)
            ctx.path(args.root, args.path, 'read')
            if (statSync(file).size > 16 * 1024 * 1024) fail('变化后的文件超过 16 MiB 摘要限制', 413)
            const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
            if (digest !== before) finish({ changed: true, digest, previousDigest: before, identity: source.identity })
          } catch (error) { finish(undefined, error) }
        }, ctx.signal)
        if (ctx.signal.aborted) abort()
      })
    } finally { stop?.() }
  }, { file: 'read' })]

export function nodePackBackendTools(id: string): ControlledTool[] {
  const factory: Record<string, () => ControlledTool[]> = {
    'local-workbench': localTools, 'repo-workbench': repoTools, 'web-research': researchTools,
    'media-lab': mediaTools, 'personal-office': officeTools, 'service-connect': serviceTools,
    'storage-recovery': storageTools, 'watch-notify': watchTools, 'extension-hub': () => []
  }
  return Object.hasOwn(factory, id) ? [backendStatus(id), ...factory[id]()] : []
}
