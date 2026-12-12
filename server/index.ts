import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, extname, sep } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { openDatabase, transaction, one, fail, now, owner, required } from './db/index.ts'
import { pruneDatabaseTables } from './db/maintenance.ts'
import { registerDesktopSecretProtector } from './db/secret-protection.ts'
import { access, hash, same, secret } from './api/auth.ts'
import {
  clearLocalLoginTicketFile,
  createRuntimeDiagnostics,
  redactSensitiveText,
  writeLocalLoginTicketFile,
  type RuntimeErrorCategory
} from './runtime-diagnostics.ts'
import { route } from './api/routes.ts'
import { handleAgentModelsRoute } from './api/agent-models-routes.ts'
import { probeModelHub, recoverInterruptedHubBackgroundCalls, refreshHubEvidence } from './workbench/model-hub.ts'
import { nativeHubResource } from './workbench/native-resource.ts'
import { advanceHubResearch } from './workbench/evidence-research.ts'
import { attachNodes } from './api/nodes.ts'
import { mainWorker } from './chat/index.ts'
import type { ChatProvider } from './chat/provider.ts'
import { migratePlaintextChatModelKeys, recordModelProbeResult, selectedModel } from './chat/model-settings.ts'
import { discoverModels, probeCapability, probeModel } from './chat/compatible.ts'
import { checkQueuedInput, getThread, homeRead, nativeSessionCatalogTarget, onTaskLifecycleEvent } from './tasks/index.ts'
import { stopScopeWork, type StopScopeInput } from './tasks/stop-scope.ts'
import { isLocal } from './api/local.ts'
import { pluginHost } from './plugins/host.ts'
import { advanceSemanticReview, advanceWorkboard } from './workbench/workboard.ts'
import { workboardWorker } from './workbench/worker.ts'
import { managePluginCatalog, pluginCatalog } from './plugins/catalog.ts'
import { documentSetup } from './plugins/document-setup.ts'
import { coordinationWorker } from './chat/coordination.ts'
import { apiBotWorker } from './tasks/api-bots.ts'
import { agentMonitor } from './tasks/agent-monitor.ts'
import type { DshMonitorDatabase } from './tasks/dsh-monitor.ts'
import { dueReminders } from './chat/daily.ts'
import { expireApprovals } from './chat/approval.ts'
import type { DesktopBridge } from './chat/tools.ts'
import { chatPolicy } from './chat/policy.ts'
import { compactionWorker, handleCompactCommand } from './context/compaction.ts'
import { indexMissingEmbeddings, rebuildHistoryIndex } from './context/index-store.ts'
import { runRetrievalPipeline } from './context/retrieval.ts'
import { runDreamingPass } from './context/dreaming.ts'
import { contextSettings } from './context/settings.ts'
import { automationWorker } from './automation/index.ts'
import { goalWorker } from './goals/index.ts'
import { systemTurnWorker } from './chat/system-turn.ts'
import { subbotWorker } from './chat/subbot-runtime.ts'
import { archiveCompletedEphemeralSubbots, isInternalBotInstance } from './subbots/index.ts'
import { dispatchPendingBotMessages } from './subbots/delivery.ts'
import { readDeliverableBinary } from './deliverables/index.ts'
import { convertDocument, readDocument } from './deliverables/documents.ts'
import { applyOptimizationProposal } from './self-improve/index.ts'
import { adoptExperienceToSkill, revertExperienceSkill } from './self-improve/experience.ts'
import {
  migratePlaintextCredentials,
  processPendingAppliesForInstance,
  recoverInterruptedAgentApply,
  type AgentModelRuntimeHooks
} from './agent-models/index.ts'
import { runAgentInferenceProbe } from './agent-models/inference-probe.ts'

const webRoot = fileURLToPath(new URL('../web-demo/', import.meta.url))
const favicon = fileURLToPath(new URL('../desktop/icon.ico', import.meta.url))
const markdownModule = fileURLToPath(import.meta.resolve('markdown-it/browser'))
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  const iterator = req.iterator({ destroyOnReturn: false })
  while (true) {
    const next = await iterator.next()
    if (next.done) break
    const chunk = next.value as Buffer
    size += chunk.length
    if (size > 24 * 1024 * 1024) {
      req.pause()
      ;(req as IncomingMessage & { bodyTooLarge?: boolean }).bodyTooLarge = true
      fail('请求超过 24 MiB', 413)
    }
    chunks.push(chunk)
  }
  if (!size) return {}
  if (!req.headers['content-type']?.startsWith('application/json')) fail('请发送 application/json', 415)
  try {
    const b = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw Error()
    return b
  } catch {
    fail('JSON 请求体无效')
  }
}
function json(res: ServerResponse, status: number, value: any) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}
function requireLocalOwner(principal: { owner: boolean }, req: IncomingMessage, message: string) {
  if (!principal.owner || !isLocal(req)) fail(message, 403)
}
function requestAbortSignal(res: ServerResponse) {
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  return controller.signal
}
const stable = (v: any): any =>
  Array.isArray(v)
    ? v.map(stable)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(k => [k, stable(v[k])])
        )
      : v
const staticAssetCache = new Map<string, { mtimeMs: number; size: number; etag: string; buf: Buffer }>()
const staticCsp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
function readStaticAsset(file: string) {
  const { mtimeMs, size } = statSync(file)
  const cached = staticAssetCache.get(file)
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached
  const buf = readFileSync(file)
  const etag = `"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`
  const entry = { mtimeMs, size, etag, buf }
  staticAssetCache.delete(file)
  if (staticAssetCache.size >= 64) staticAssetCache.delete(staticAssetCache.keys().next().value!)
  staticAssetCache.set(file, entry)
  return entry
}
const activeHostLocks = new Set<string>()
function isHostPidAlive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}
export function readHostLock(dataDir: string): { pid: number; host: string; port: number; startedAt: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(resolve(dataDir), 'host.lock'), 'utf8'))
    if (parsed && typeof parsed.pid === 'number' && isHostPidAlive(parsed.pid)) return parsed
  } catch {}
  return null
}
function acquireHostLock(dataDir: string, host: string, port: number) {
  const key = resolve(dataDir)
  mkdirSync(key, { recursive: true })
  if (activeHostLocks.has(key)) {
    fail(`数据目录 ${key} 已有运行中的工作台宿主，禁止启动第二个调度器（请直接连接原宿主或先退出原进程）`, 409)
  }
  const lockPath = join(key, 'host.lock')
  const payload = () => JSON.stringify({ pid: process.pid, host, port, startedAt: new Date().toISOString() })
  try {
    writeFileSync(lockPath, payload(), { flag: 'wx', mode: 0o600 })
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e
    const live = readHostLock(key)
    if (live) {
      fail(`数据目录 ${key} 已由运行中的宿主占用（PID ${live.pid}，http://${live.host}:${live.port}），禁止启动第二个调度器`, 409)
    }
    try {
      unlinkSync(lockPath)
    } catch {}
    try {
      writeFileSync(lockPath, payload(), { flag: 'wx', mode: 0o600 })
    } catch {
      fail(`数据目录 ${key} 宿主锁被占用`, 409)
    }
  }
  activeHostLocks.add(key)
  return {
    updatePort(actualPort: number) {
      try {
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host, port: actualPort, startedAt: new Date().toISOString() }), {
          mode: 0o600
        })
      } catch {}
    },
    release() {
      activeHostLocks.delete(key)
      try {
        const cur = JSON.parse(readFileSync(lockPath, 'utf8'))
        if (cur?.pid === process.pid) unlinkSync(lockPath)
      } catch {}
    }
  }
}

export function startServer(
  opts: {
    dataDir?: string
    port?: number
    host?: string
    chat?: boolean
    chatProvider?: ChatProvider
    desktop?: DesktopBridge
    installedHost?: {
      release: string
      source: { commit: string; dirty: boolean } | null
      startPaused?: boolean
      prepareStop: (updating: boolean) => Promise<() => void>
      connectorRequest?: (channel: unknown, value: unknown, directory: unknown) => Promise<unknown>
      worktreeSource?: DesktopBridge['worktreeSource']
      notify?: DesktopBridge['notify']
      connectorRecovery?: () => { attempts: number; retryAt?: string; lastError?: string }
    }
    clock?: () => number
    installProcessMonitor?: boolean
    onFatalError?: (info: { category: RuntimeErrorCategory; worker: string; error: unknown }) => void
    faultHooks?: Partial<Record<string, () => void | Promise<void>>>
  } = {}
) {
  const dataDir = resolve(opts.dataDir ?? process.env.MAOQIU_DATA ?? 'data')
  const port = opts.port ?? Number(process.env.PORT ?? 4317),
    host = opts.host ?? process.env.HOST ?? '127.0.0.1'
  const hostLock = acquireHostLock(dataDir, host, port)
  let db: ReturnType<typeof openDatabase>
  try {
    db = openDatabase(dataDir)
  } catch (e) {
    hostLock.release()
    throw e
  }
  const releaseSecretProtector = opts.desktop && !opts.installedHost ? registerDesktopSecretProtector(dataDir, opts.desktop) : undefined
  const notify = opts.desktop?.notify ?? opts.installedHost?.notify
  recoverInterruptedHubBackgroundCalls(db)
  let closing = false
  let waitingForActivation = opts.installedHost?.startPaused === true
  let handingOff = false
  const admissionPaused = () => handingOff || waitingForActivation
  let workInProgress = 0
  async function trackWork<T>(work: () => Promise<T>): Promise<T> {
    workInProgress++
    try {
      return await work()
    } finally {
      workInProgress--
    }
  }
  const diagnostics = createRuntimeDiagnostics(dataDir, {
    installProcessMonitor: opts.installProcessMonitor === true,
    onFatal: info => {
      opts.onFatalError?.(info)
    }
  })
  const runSync = (worker: string, fn: () => unknown, skipBackoff = false) => {
    if (admissionPaused() && worker !== 'nodes.flush' && worker !== 'broadcast') return
    diagnostics.runIsolatedSync(
      worker,
      () => {
        opts.faultHooks?.[worker]?.()
        return fn()
      },
      { closing, dbOpen: db.isOpen, skipBackoff }
    )
  }
  const runAsync = (worker: string, fn: () => Promise<unknown> | unknown, skipBackoff = false) => {
    if (admissionPaused()) return
    diagnostics.runIsolatedAsync(
      worker,
      () =>
        trackWork(async () => {
          if (opts.faultHooks?.[worker]) await opts.faultHooks[worker]!()
          return await fn()
        }),
      { closing, dbOpen: db.isOpen, skipBackoff }
    )
  }
  const auth = access(dataDir)
  const clock = opts.clock ?? (() => Date.now())
  const plugins = pluginHost(dataDir)
  const apiBots = apiBotWorker(db, dataDir, plugins)
  const coordination = coordinationWorker(db, dataDir, plugins, opts.chatProvider)
  const compaction = compactionWorker(db, dataDir, opts.chatProvider, plugins)
  let systemTurns: ReturnType<typeof systemTurnWorker>
  const triggerSystemTurns = () => {
    if (!closing && opts.chat !== false && systemTurns) runAsync('systemTurns', () => systemTurns.tick(), true)
  }
  const goals = goalWorker(db, dataDir, {
    clock,
    notify,
    plugins,
    providerOverride: opts.chatProvider,
    onSystemJobQueued: triggerSystemTurns
  })
  const automation = automationWorker(db, dataDir, {
    clock,
    notify,
    plugins,
    providerOverride: opts.chatProvider,
    onGoalWake: (goalId, triggerKey, payload) => goals.handleScheduleWake(goalId, triggerKey, payload),
    canDispatch: () => !admissionPaused(),
    onSystemJobQueued: triggerSystemTurns
  })
  const unsubscribeTaskEvents = onTaskLifecycleEvent(db, event => {
    automation.onHostEvent({
      eventId: event.eventKey,
      type: event.type,
      source: 'host',
      projectId: event.projectId,
      taskId: event.taskId,
      runId: event.runId,
      threadId: event.threadId,
      summary: event.summary,
      data: { kind: event.kind, status: event.status }
    })
    goals.onTaskRunEvent({
      taskId: event.taskId,
      runId: event.runId,
      eventKey: event.eventKey,
      kind: event.kind,
      status: event.status,
      summary: event.summary
    })
    if (event.runId && ['completed', 'failed', 'cancelled', 'blocked'].includes(String(event.status))) {
      const runRow = one(db, 'SELECT instanceId FROM runs WHERE id=?', event.runId)
      if (runRow?.instanceId) {
        void trackWork(() => processPendingAppliesForInstance(db, dataDir, String(runRow.instanceId), agentModelHooks))
          .then(res => {
            if (res.triggered) broadcast()
          })
          .catch(() => {})
      }
    }
    goals.onHostLifecycleEvent(event)
  })
  let ticket = secret(),
    ticketExpires = Date.now() + 5 * 60000
  const sessions = new Set<string>()
  const rotateLoginTicket = (optsRotate?: { revoke?: boolean; ttlMs?: number; writeFile?: boolean }) => {
    if (optsRotate?.revoke) {
      ticket = secret()
      ticketExpires = 0
      clearLocalLoginTicketFile(dataDir)
      return { active: false, expiresAt: null }
    }
    const ttlMs = Math.max(30_000, Math.min(15 * 60_000, optsRotate?.ttlMs ?? 5 * 60_000))
    ticket = secret()
    ticketExpires = Date.now() + ttlMs
    const addr = server?.address?.() as any
    const hostLabel = addr && typeof addr !== 'string' ? (addr.address.includes(':') ? '[' + addr.address + ']' : addr.address) : host
    const actualPort = addr && typeof addr !== 'string' ? addr.port : port
    const ticketFile = optsRotate?.writeFile
      ? writeLocalLoginTicketFile(dataDir, {
          url: `http://${hostLabel}:${actualPort}/login?ticket=${ticket}`,
          expiresAt: ticketExpires,
          pid: process.pid
        })
      : null
    return { active: true, expiresAt: new Date(ticketExpires).toISOString(), ticketFile }
  }
  const streams = new Map<ServerResponse, number>()
  const agentModelHooks: AgentModelRuntimeHooks = {
    reloadInstance: (instanceId: string, opts?: { allowScopeChange?: boolean }) => nodes.reloadInstance(instanceId, opts),
    pauseInstanceDispatch: (instanceIds: string[], paused: boolean) => nodes.pauseInstanceDispatch(instanceIds, paused),
    syncDesktopInstanceMode: opts.desktop?.syncInstanceMode,
    legacyRoots: opts.desktop?.legacyAgentManagerRoots,
    runInferenceProbe: input =>
      runAgentInferenceProbe(db, dataDir, input, {
        flushNodes: () => nodes.flush(),
        broadcast
      })
  }
  const toolServices = {
    desktop: opts.desktop,
    agentModelHooks,
    listSessions: (inst: any, cursor: string | null, projectId: string | null) => nodes.listSessions(inst, cursor, projectId),
    readUsage: (instanceId: string) => nodes.readUsage(instanceId),
    readNativeHistory: (thread: any, before?: string) => nodes.readHistory(thread, before),
    compactThread: async (threadId: string, signal?: AbortSignal) => {
      const out = await handleCompactCommand({ db, dir: dataDir, threadId, providerOverride: opts.chatProvider, plugins, signal })
      broadcast()
      return out
    },
    rebuildContextIndex: async (threadId: string, embeddings: boolean, signal?: AbortSignal) => {
      const idx = rebuildHistoryIndex(db, { threadId, signal })
      const emb = embeddings
        ? await indexMissingEmbeddings(db, dataDir, { threadId, plugins, signal })
        : { enabled: Boolean(contextSettings(dataDir).embeddingModelId), indexed: 0, skippedSensitive: 0 }
      broadcast()
      return { ...idx, embeddings: emb }
    },
    runDreaming: async (o: { threadId?: string; projectId?: string | null; signal?: AbortSignal }) => {
      const out = await runDreamingPass({
        db,
        dir: dataDir,
        projectId: o.projectId ?? null,
        threadId: o.threadId,
        providerOverride: opts.chatProvider,
        plugins,
        force: true,
        signal: o.signal
      })
      broadcast()
      return out
    },
    testModel: async (modelId: string, signal?: AbortSignal) => {
      const config = selectedModel(dataDir, modelId)
      if (!config) fail('本机 Codex 通过主聊发送消息测试，不支持独立连接探测', 409)
      const res = await probeModel(config, signal)
      if (res.evidence) recordModelProbeResult(dataDir, config.model.id, res.evidence)
      return res
    },
    discoverModelIds: async (modelId: string, signal?: AbortSignal) => {
      const config = selectedModel(dataDir, modelId)
      if (!config) fail('本机 Codex 模型目录由官方客户端管理', 409)
      return await discoverModels(config, signal)
    },
    probeModelCapability: async (modelId: string, capability: string, signal?: AbortSignal) => {
      const config = selectedModel(dataDir, modelId)
      if (!config) fail('本机 Codex 不支持独立能力探测', 409)
      const res = await probeCapability(config, capability, signal)
      if (res.evidence) recordModelProbeResult(dataDir, config.model.id, res.evidence)
      return res
    },
    stopScopeWork: (input: StopScopeInput) => {
      const receipt = stopScopeWork(db, dataDir, input, {
        abortChatJob: jid => chat.abort(jid),
        abortSubbotJob: jid => subbots.abort(jid),
        abortSystemTurnJob: jid => systemTurns.abort(jid),
        abortSubbotRun: rid => subbots.abortRun(rid)
      })
      broadcast()
      return receipt
    }
  }
  const sendChatDelta = (threadId: string, messageId: string, text: string) => {
    const data = JSON.stringify({ kind: 'chat_delta', threadId, messageId, text })
    for (const res of streams.keys()) if (!res.writableNeedDrain && !res.writableEnded) res.write('data: ' + data + '\n\n')
  }
  const subbots = subbotWorker(db, dataDir, {
    providerOverride: opts.chatProvider,
    preview: sendChatDelta,
    plugins,
    services: toolServices,
    onActivity: () => broadcast()
  })
  const onWakeSubbot = (subbotId: string, msg: any) => {
    return opts.chat !== false && subbots.wakeSubbotByMessage(subbotId, msg)
  }
  const chat = mainWorker(db, dataDir, opts.chatProvider, sendChatDelta, plugins, toolServices, onWakeSubbot)
  systemTurns = systemTurnWorker(db, dataDir, {
    providerOverride: opts.chatProvider,
    plugins,
    services: toolServices,
    clock,
    notify,
    canDispatch: () => !admissionPaused(),
    onWakeSubbot,
    onGoalOutcome: (goalId, iterationId, expectedRevision, outcome) => {
      goals.applyGoalTurnOutcome(goalId, iterationId, expectedRevision, outcome)
      broadcast()
    }
  })
  const server = createServer(async (req, res) => {
    let admitted = false
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      const url = new URL(req.url ?? '/', 'http://localhost'),
        method = req.method ?? 'GET'
      const host = req.headers.host ?? ''
      if (req.headers.origin) {
        if (req.headers.origin === 'null') fail('来源不匹配', 403)
        let origin: URL
        try {
          origin = new URL(req.headers.origin)
        } catch {
          fail('来源无效', 400)
        }
        if (
          !['http:', 'https:'].includes(origin.protocol) ||
          origin.origin !== req.headers.origin ||
          origin.host.toLowerCase() !== host.toLowerCase()
        )
          fail('来源不匹配', 403)
      }
      if (url.pathname === '/login' && method === 'GET') {
        if (!isLocal(req)) fail('工作台登录链接限本机使用', 403)
        const providedTicket = url.searchParams.get('ticket')
        if (ticketExpires <= Date.now() || typeof providedTicket !== 'string' || !providedTicket || !same(providedTicket, ticket))
          fail('登录链接已使用或已过期', 403)
        ticketExpires = 0
        clearLocalLoginTicketFile(dataDir)
        const sid = secret()
        sessions.add(sid)
        res.writeHead(303, {
          Location: '/',
          'Cache-Control': 'no-store',
          'Set-Cookie': 'maoqiu=' + sid + '; HttpOnly; SameSite=Strict; Path=/'
        })
        res.end()
        return
      }
      if (!url.pathname.startsWith('/api/v1/')) {
        if (method !== 'GET') fail('接口不存在', 404)
        let decodedPath: string
        try {
          decodedPath = decodeURIComponent(url.pathname.slice(1))
        } catch {
          fail('请求路径编码无效', 400)
        }
        const rel = decodedPath || 'index.html'
        const localAsset = rel === 'vendor/markdown-it.mjs' ? markdownModule : rel === 'favicon.ico' ? favicon : null
        const file = localAsset ?? resolve(webRoot, rel)
        const contentType = file === markdownModule ? 'text/javascript; charset=utf-8' : mime[extname(file)]
        if ((!localAsset && !file.startsWith(resolve(webRoot) + sep)) || !contentType) fail('页面不存在', 404)
        let asset: { etag: string; buf: Buffer }
        try {
          asset = readStaticAsset(file)
        } catch {
          staticAssetCache.delete(file)
          fail('页面不存在', 404)
        }
        const assetHeaders = {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
          ETag: asset.etag,
          'Content-Security-Policy': staticCsp
        }
        if (req.headers['if-none-match'] === asset.etag) {
          res.writeHead(304, assetHeaders)
          res.end()
          return
        }
        res.writeHead(200, assetHeaders)
        res.end(asset.buf)
        return
      }
      const path = url.pathname.slice('/api/v1'.length),
        token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
      const cookie = req.headers.cookie?.match(/(?:^|;\s*)maoqiu=([\w-]+)/)?.[1]
      const principal = auth.principal(db, token) ?? (!token && cookie && sessions.has(cookie) ? owner : undefined)
      if (!principal) {
        const nodeId = auth.node(token),
          m = path.match(/^\/attachments\/([^/]+)$/)
        if (method === 'GET' && nodeId && m) {
          const c = one(
            db,
            `SELECT c.*,t.projectId FROM commands c
            JOIN instances i ON i.id=c.instanceId
            JOIN threads t ON t.id=c.threadId
            JOIN runs r ON r.id=c.runId
            WHERE c.id=? AND i.nodeId=? AND c.kind IN ('run','steer') AND c.status IN ('sent','received')
              AND r.status IN ('queued','running','waiting_input','cancelling')`,
            url.searchParams.get('commandId'),
            nodeId
          )
          if (!c || !JSON.parse(c.payload).attachmentIds?.includes(m[1])) fail('附件未随此命令授权', 403)
          checkQueuedInput(db, dataDir, c, JSON.parse(c.payload))
          return json(res, 200, homeRead(db, dataDir, path, c.projectId))
        }
        fail('请使用工作台访问令牌登录', 401)
      }
      if (path === '/events' && method === 'GET') {
        if (!principal.owner) fail('此授权不含工作台事件', 403)
        const cursor = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0)
        if (!Number.isSafeInteger(cursor) || cursor < 0) fail('游标无效')
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        })
        res.write(': connected\n\n')
        streams.set(res, cursor)
        res.on('close', () => streams.delete(res))
        broadcast()
        return
      }
      if (path === '/diagnostics/runtime' && method === 'GET') {
        if (!principal.owner) fail('运行时诊断仅限所有者查看', 403)
        return json(res, 200, diagnostics.snapshot())
      }
      if (opts.installedHost && path === '/runtime/installed') {
        requireLocalOwner(principal, req, '独立宿主管理限本机所有者')
        if (!token) fail('独立宿主管理需要本机访问令牌', 401)
        if (method === 'GET')
          return json(res, 200, {
            pid: process.pid,
            release: opts.installedHost.release,
            source: opts.installedHost.source,
            handingOff: admissionPaused(),
            awaitingActivation: waitingForActivation && !handingOff,
            connector: nodes.localConnectorConnected(),
            connectorRecovery: opts.installedHost.connectorRecovery?.()
          })
        if (method === 'POST') {
          const input = await body(req)
          if (input.action === 'login') {
            if (admissionPaused()) fail('独立宿主正在交接，请稍后打开界面', 503)
            rotateLoginTicket()
            return json(res, 200, { ticket })
          }
          if (input.action === 'connector-settings' && opts.installedHost.connectorRequest) {
            if (admissionPaused()) fail('独立宿主正在交接，请稍后更改连接器设置', 503)
            const connectorRequest = opts.installedHost.connectorRequest
            return json(res, 200, await trackWork(() => connectorRequest(input.channel, input.value, input.directory)))
          }
          if (input.action === 'diagnostics') {
            const status = diagnostics.snapshot()
            return json(res, 200, {
              startedAt: status.startedAt,
              nodeVersion: status.nodeVersion,
              uptimeMs: status.uptimeMs,
              workers: status.workers.map(({ name, consecutiveErrors, lastOkAt, lastErrorAt, lastCategory, backoffUntil }) => ({
                name,
                consecutiveErrors,
                lastOkAt,
                lastErrorAt,
                lastCategory,
                backoffUntil
              })),
              recentErrors: status.recentErrors.map(({ at, worker, category }) => ({ at, worker, category })),
              runs: db
                .prepare(
                  "SELECT status, count(*) AS count FROM runs WHERE status IN ('queued','waiting_input','failed','uncertain','blocked') GROUP BY status"
                )
                .all(),
              automations: db
                .prepare(
                  "SELECT status, count(*) AS count FROM automation_occurrences WHERE status IN ('queued','failed','uncertain','budget_paused','awaiting_approval') GROUP BY status"
                )
                .all(),
              goals: db
                .prepare(
                  "SELECT status, count(*) AS count FROM goals WHERE status IN ('waiting_dependency','waiting_schedule','waiting_approval','failed','blocked') GROUP BY status"
                )
                .all()
            })
          }
          if (input.action === 'activate' && waitingForActivation && !handingOff) {
            if (!nodes.localConnectorConnected()) fail('独立宿主的连接器尚未就绪', 409)
            waitingForActivation = false
            setHandoff(false)
            return json(res, 200, { active: true })
          }
          if (input.action === 'stop' || input.action === 'update') {
            const stop = await opts.installedHost.prepareStop(input.action === 'update')
            if (res.destroyed) return stop()
            res.once('close', stop)
            json(res, 202, { stopping: true })
            return
          }
        }
        fail('独立宿主管理操作无效', 400)
      }
      const allowHandoffCommunication =
        handingOff &&
        !waitingForActivation &&
        principal.communicationOnly === true &&
        method === 'POST' &&
        /^\/runs\/[^/]+\/communication$/.test(path)
      if (admissionPaused() && !allowHandoffCommunication) fail('独立宿主正在交接，请稍后重试', 503)
      admitted = true
      workInProgress++
      if (path === '/auth/rotate-ticket' && method === 'POST') {
        requireLocalOwner(principal, req, '登录票据管理限本机所有者')
        const bAuth = await body(req)
        return json(
          res,
          200,
          rotateLoginTicket({
            revoke: bAuth.revoke === true,
            writeFile: bAuth.writeFile === true,
            ttlMs: typeof bAuth.ttlMs === 'number' ? bAuth.ttlMs : undefined
          })
        )
      }
      const b = method === 'GET' ? {} : await body(req)
      if (
        path === '/model-hub' &&
        method === 'POST' &&
        ['probe', 'provision', 'discover_native', 'provision_native', 'configure_native'].includes(b.action)
      ) {
        requireLocalOwner(principal, req, '模型资源探测限本机所有者')
        const projectId = b.projectId == null ? null : required(b.projectId, '项目')
        if (projectId) mustProject(projectId)
        await plugins.ready
        const signal = requestAbortSignal(res)
        const result = ['discover_native', 'provision_native', 'configure_native'].includes(b.action)
          ? await nativeHubResource(db, dataDir, plugins, projectId, b, undefined, signal, agentModelHooks)
          : await probeModelHub(db, dataDir, plugins, projectId, b, undefined, signal, clock())
        broadcast()
        return json(res, 200, result)
      }
      if (path === '/chat/plugins/catalog' && ['GET', 'POST'].includes(method)) {
        requireLocalOwner(principal, req, '默认插件库管理限本机所有者')
        await plugins.ready
        const signal = requestAbortSignal(res)
        return json(res, 200, method === 'GET' ? pluginCatalog(plugins) : await managePluginCatalog(plugins, b, signal))
      }
      if (path === '/chat/plugins/dependencies' && ['GET', 'POST'].includes(method)) {
        requireLocalOwner(principal, req, '本机依赖管理限本机所有者')
        const signal = requestAbortSignal(res)
        return json(res, 200, await documentSetup(dataDir, method === 'POST' ? b : undefined, signal))
      }
      if (path === '/chat/plugins' && ['GET', 'POST'].includes(method)) {
        requireLocalOwner(principal, req, '插件管理限本机所有者')
        if (b.projectId) mustProject(b.projectId)
        await plugins.ready
        const signal = requestAbortSignal(res)
        const result = method === 'GET' ? plugins.list() : await plugins.manage(b, signal, true)
        chat.revalidate()
        subbots.revalidate()
        coordination.revalidate()
        automation.revalidatePluginDependencies()
        return json(res, 200, result)
      }
      if (method === 'POST' && (path === '/deliverables/convert' || path === '/documents/read')) {
        requireLocalOwner(principal, req, '文档操作限本机所有者')
        if (b.requestId != null && (typeof b.requestId !== 'string' || !b.requestId.length || b.requestId.length > 256))
          fail('requestId 无效')
        const projectId = b.projectId ?? null
        if (projectId !== null) mustProject(projectId)
        const signal = requestAbortSignal(res)
        const access = {
          projectId,
          botId: 'main',
          readRoots: chatPolicy(dataDir).readRoots,
          attachmentIds: b.attachmentId ? [b.attachmentId] : [],
          signal,
          request: b.requestId
            ? { principalId: principal.id, requestId: b.requestId, signature: hash(JSON.stringify([method, path, stable(b)])) }
            : undefined
        }
        const result = await (path === '/documents/read' ? readDocument(db, dataDir, b, access) : convertDocument(db, dataDir, b, access))
        if (path === '/deliverables/convert') broadcast()
        return json(res, 200, result)
      }
      const deliverableDownloadMatch = path.match(/^\/deliverables\/([\w-]{1,128})\/download$/)
      if (method === 'GET' && deliverableDownloadMatch) {
        requireLocalOwner(principal, req, '交付物下载限本机所有者')
        const {
          item: d,
          bytes,
          mime: contentType
        } = readDeliverableBinary(
          db,
          dataDir,
          deliverableDownloadMatch[1],
          url.searchParams.has('version') ? Number(url.searchParams.get('version')) : undefined
        )
        const filename = d.filename || d.title + '.' + d.format
        res.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': bytes.length,
          'Cache-Control': 'no-store',
          'Content-Disposition':
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(filename.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
        })
        res.end(bytes)
        return
      }
      const contextCompactMatch = path.match(/^\/threads\/([\w-]{1,128})\/context\/compact$/)
      const contextRebuildMatch = path.match(/^\/threads\/([\w-]{1,128})\/context\/rebuild$/)
      const contextRetrieveMatch = path.match(/^\/threads\/([\w-]{1,128})\/context\/retrieve$/)
      const threadMsgMatch = path.match(/^\/threads\/([\w-]{1,128})\/messages$/)
      const scheduleRunMatch = path.match(/^\/automations\/schedules\/([\w-]{1,128})\/run$/)
      const goalWakeMatch = path.match(/^\/goals\/([\w-]{1,128})\/wake$/)
      const goalEventMatch = path.match(/^\/goals\/([\w-]{1,128})\/events$/)
      if (method === 'POST' && contextCompactMatch) {
        requireLocalOwner(principal, req, '上下文压缩限本机所有者')
        await plugins.ready
        const signal = requestAbortSignal(res)
        const out = await handleCompactCommand({
          db,
          dir: dataDir,
          threadId: contextCompactMatch[1],
          providerOverride: opts.chatProvider,
          plugins,
          signal
        })
        broadcast()
        return json(res, 200, out)
      }
      if (method === 'POST' && contextRebuildMatch) {
        requireLocalOwner(principal, req, '上下文索引重建限本机所有者')
        await plugins.ready
        const signal = requestAbortSignal(res)
        const idx = rebuildHistoryIndex(db, { threadId: b.all === true ? undefined : contextRebuildMatch[1], signal })
        const emb =
          b.embeddings === true
            ? await indexMissingEmbeddings(db, dataDir, { threadId: b.all === true ? undefined : contextRebuildMatch[1], plugins, signal })
            : { enabled: Boolean(contextSettings(dataDir).embeddingModelId), indexed: 0, skippedSensitive: 0 }
        broadcast()
        return json(res, 200, { ...idx, embeddings: emb })
      }
      if (method === 'POST' && contextRetrieveMatch) {
        requireLocalOwner(principal, req, '上下文历史检索限本机所有者')
        await plugins.ready
        const thread = getThread(db, contextRetrieveMatch[1])
        if (!isInternalBotInstance(db, String(thread.instanceId))) fail('仅毛球与小毛球会话支持历史检索', 409)
        const signal = requestAbortSignal(res)
        const out = await runRetrievalPipeline({
          db,
          dir: dataDir,
          thread,
          query: String(b.query ?? ''),
          topicHint: typeof b.topicHint === 'string' ? b.topicHint : undefined,
          includePersonalInProject: b.includePersonalInProject === true,
          limit: typeof b.limit === 'number' ? b.limit : undefined,
          force: true,
          plugins,
          nowMs: clock(),
          signal
        })
        return json(res, 200, out)
      }
      const optimizationApplyMatch = path.match(/^\/workbench\/optimizations\/([\w-]{1,128})\/apply$/)
      if (method === 'POST' && optimizationApplyMatch) {
        requireLocalOwner(principal, req, '工作台自优化操作限本机所有者')
        await plugins.ready
        const signal = requestAbortSignal(res)
        const applied = transaction(db, () => applyOptimizationProposal(db, dataDir, optimizationApplyMatch[1], { plugins }))
        let asyncResult: unknown = undefined
        if (applied.asyncAction?.kind === 'compact_thread') {
          const targetId =
            applied.asyncAction.threadId || one(db, "SELECT id FROM threads WHERE instanceId='main' AND kind='main' LIMIT 1")?.id
          if (targetId)
            asyncResult = await handleCompactCommand({
              db,
              dir: dataDir,
              threadId: String(targetId),
              providerOverride: opts.chatProvider,
              plugins,
              signal
            })
        } else if (applied.asyncAction?.kind === 'dream_run') {
          asyncResult = await runDreamingPass({
            db,
            dir: dataDir,
            threadId: applied.asyncAction.threadId,
            providerOverride: opts.chatProvider,
            plugins,
            force: true,
            signal
          })
        }
        systemTurns.revalidate()
        chat.revalidate()
        subbots.revalidate()
        coordination.revalidate()
        broadcast()
        return json(res, 200, { ...applied, ...(asyncResult !== undefined ? { result: asyncResult } : {}) })
      }
      if (method === 'POST' && path === '/context/dreaming/run') {
        requireLocalOwner(principal, req, '后台记忆整理限本机所有者')
        await plugins.ready
        const signal = requestAbortSignal(res)
        const out = await runDreamingPass({
          db,
          dir: dataDir,
          projectId: b.projectId ?? null,
          threadId: typeof b.threadId === 'string' ? b.threadId : undefined,
          providerOverride: opts.chatProvider,
          plugins,
          force: true,
          signal
        })
        broadcast()
        return json(res, 200, out)
      }
      if (method === 'POST' && scheduleRunMatch) {
        requireLocalOwner(principal, req, '手动触发自动任务限本机所有者')
        const out = automation.runNow(scheduleRunMatch[1])
        broadcast()
        triggerSystemTurns()
        return json(res, 200, out)
      }
      if (method === 'POST' && goalWakeMatch) {
        requireLocalOwner(principal, req, '手动唤醒目标限本机所有者')
        const woke = goals.wakeGoal(goalWakeMatch[1], `manual:${Date.now()}:${secret().slice(0, 8)}`, 'manual', { manual: true })
        if (!woke) fail('目标当前状态无法唤醒（可能已完成、已暂停、正在运行或已达预算上限）', 409)
        broadcast()
        triggerSystemTurns()
        return json(res, 200, woke)
      }
      if (method === 'POST' && goalEventMatch) {
        requireLocalOwner(principal, req, '提交目标事件限本机所有者')
        const source = typeof b.source === 'string' && b.source.trim() ? b.source.trim().slice(0, 60) : 'external'
        const eventType = typeof b.eventType === 'string' && b.eventType.trim() ? b.eventType.trim().slice(0, 80) : fail('缺少 eventType')
        const eventId = typeof b.eventId === 'string' && b.eventId.trim() ? b.eventId.trim().slice(0, 160) : fail('缺少 eventId')
        const enq = goals.enqueueGoalEvent(goalEventMatch[1], {
          source,
          eventType,
          eventId,
          coalesceKey: typeof b.coalesceKey === 'string' ? b.coalesceKey.trim().slice(0, 120) : undefined,
          replaceable: b.replaceable === true,
          payload: b.payload && typeof b.payload === 'object' && !Array.isArray(b.payload) ? b.payload : {}
        })
        if (!enq) fail('目标不存在或已暂停/结束，未接收事件', 409)
        broadcast()
        triggerSystemTurns()
        return json(res, 200, enq)
      }
      if (method === 'POST' && threadMsgMatch && typeof b.text === 'string' && /^\/compact(?:\s|$)/i.test(b.text.trim())) {
        const targetThread = one(db, 'SELECT * FROM threads WHERE id=?', threadMsgMatch[1])
        if (targetThread && isInternalBotInstance(db, String(targetThread.instanceId))) {
          requireLocalOwner(principal, req, '上下文压缩命令限本机所有者')
          if (['deleted', 'purged'].includes(String(targetThread.state))) fail('会话已移出工作台；可在最近删除查看可恢复的会话', 410)
          await plugins.ready
          const signal = requestAbortSignal(res)
          const out = await handleCompactCommand({
            db,
            dir: dataDir,
            threadId: targetThread.id,
            providerOverride: opts.chatProvider,
            plugins,
            signal
          })
          broadcast()
          return json(res, 200, { messageId: out.receiptMessageId, status: 'compacted', command: '/compact', compaction: out })
        }
      }
      const sessionCatalog = path.match(/^\/instances\/([\w-]{1,128})\/sessions$/)
      const nativeUsage = path.match(/^\/instances\/([\w-]{1,128})\/usage$/)
      const nativeHistory = path.match(/^\/threads\/([\w-]{1,128})\/native$/)
      if (method === 'GET' && nativeUsage) {
        requireLocalOwner(principal, req, '原生额度限本机所有者读取')
        return json(res, 200, await nodes.readUsage(nativeUsage[1]))
      }
      if (method === 'GET' && path === '/agent-monitor') {
        requireLocalOwner(principal, req, '工作 Bot 监控限本机所有者读取')
        const daysParam = url.searchParams.get('days')
        const days = daysParam == null ? undefined : Number(daysParam)
        return json(res, 200, agentMonitor(db, dataDir, { days: Number.isFinite(days) ? days : undefined }, []))
      }
      if (path.startsWith('/agent-models/')) {
        requireLocalOwner(principal, req, '外接 Agent 模型与供应商管理限本机所有者')
        return json(
          res,
          200,
          await handleAgentModelsRoute({
            db,
            dataDir,
            method,
            path,
            query: url.searchParams,
            body: b,
            hooks: agentModelHooks,
            broadcast
          })
        )
      }
      if (method === 'GET' && nativeHistory) {
        requireLocalOwner(principal, req, '原生消息限本机所有者读取')
        const thread = one(db, "SELECT * FROM threads WHERE id=? AND state IN ('active','archived')", nativeHistory[1])
        if (!thread) fail('会话不可读', 404)
        return json(res, 200, await nodes.readHistory(thread, url.searchParams.get('before') ?? undefined))
      }
      if (method === 'GET' && sessionCatalog) {
        requireLocalOwner(principal, req, '原生会话目录限本机所有者')
        const cursor = url.searchParams.get('cursor')
        if (cursor && cursor.length > 2000) fail('原生会话游标无效')
        const projectId = url.searchParams.get('projectId') || null
        const inst = nativeSessionCatalogTarget(db, sessionCatalog[1], projectId)
        return json(res, 200, await nodes.listSessions(inst, cursor, projectId))
      }
      if (method === 'POST' && /^\/workbench\/experiences\/[^/]+\/(?:adopt-skill|revert-skill)$/.test(path)) {
        requireLocalOwner(principal, req, '经验技能合并与回退限本机所有者')
        const parts = path.split('/')
        const expId = parts[3],
          op = parts[4]
        const signal = requestAbortSignal(res)
        const out =
          op === 'adopt-skill'
            ? await adoptExperienceToSkill(db, plugins, expId, {
                targetSkillId: typeof b.targetSkillId === 'string' ? b.targetSkillId : undefined,
                skillName: typeof b.skillName === 'string' ? b.skillName : undefined,
                pluginId: typeof b.pluginId === 'string' ? b.pluginId : undefined,
                signal
              })
            : await revertExperienceSkill(db, plugins, expId, {
                reason: typeof b.reason === 'string' ? b.reason : undefined,
                signal
              })
        return json(res, 200, out)
      }
      if (method === 'POST' && ['/chat/models/test', '/chat/models/discover', '/chat/models/capability'].includes(path)) {
        requireLocalOwner(principal, req, '模型测试限本机所有者')
        const config = selectedModel(dataDir, typeof b.id === 'string' ? b.id : undefined)
        if (!config) fail('本机 Codex 通过主聊发送消息测试，模型目录由官方客户端管理', 409)
        const signal = requestAbortSignal(res)
        const result = await (path.endsWith('/discover')
          ? discoverModels(config, signal)
          : path.endsWith('/capability')
            ? probeCapability(config, b.capability, signal)
            : probeModel(config, signal))
        if (!path.endsWith('/discover') && result && typeof result === 'object' && 'evidence' in result && result.evidence) {
          recordModelProbeResult(dataDir, config.model.id, result.evidence)
        }
        return json(res, 200, result)
      }
      if (
        ['POST', 'PATCH', 'DELETE'].includes(method) &&
        b.requestId != null &&
        (typeof b.requestId !== 'string' || !b.requestId.length || b.requestId.length > 256)
      )
        fail('requestId 无效')
      const result = transaction(db, () => {
        if (method !== 'GET' && token && !principal.owner && !auth.principal(db, token)) fail('项目资料授权已失效', 401)
        const querySignature = Array.from(url.searchParams.entries())
          .map(([key, value], index) => ({ key, value, index }))
          .sort((a, b) => a.key.localeCompare(b.key) || a.index - b.index)
          .map(({ key, value }) => [key, value])
        const signature = b.requestId
          ? hash(
              url.searchParams.toString()
                ? JSON.stringify([method, path, stable(b), querySignature])
                : JSON.stringify([method, path, stable(b)])
            )
          : null
        if (signature) {
          const previous = one(db, 'SELECT * FROM requests WHERE principal=? AND requestId=?', principal.id, b.requestId)
          if (previous) {
            if (previous.signature !== signature) fail('相同 requestId 的内容不同', 409)
            const cached = JSON.parse(previous.result)
            if (cached?._sensitiveResult === 'grant-token') fail('此请求的授权令牌仅在首次签发时显示，请使用新的 requestId 重新签发', 409)
            return cached
          }
        }
        let desktopStatus: unknown = null
        if (path === '/workbench/config' && opts.desktop) {
          try {
            desktopStatus = opts.desktop.status()
          } catch {}
        }
        const value = route(db, {
          method,
          path,
          query: url.searchParams,
          body: b,
          principal,
          dataDir,
          localRequest: isLocal(req),
          plugins,
          nowMs: clock(),
          desktopStatus,
          onWakeSubbot,
          stopScopedWork: toolServices.stopScopeWork
        })
        if (signature) {
          const cached = path === '/grants' && method === 'POST' ? { _sensitiveResult: 'grant-token' } : value
          db.prepare('INSERT INTO requests(principal,requestId,signature,result,createdAt) VALUES(?,?,?,?,?)').run(
            principal.id,
            b.requestId,
            signature,
            JSON.stringify(cached),
            now()
          )
        }
        return value
      })
      if (method === 'GET' && /^\/attachments\/[^/]+$/.test(path)) {
        if (url.searchParams.get('download') === '1' && typeof result.data === 'string') {
          const bytes = Buffer.from(result.data, 'base64')
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': bytes.length,
            'Cache-Control': 'no-store',
            'Content-Disposition':
              "attachment; filename*=UTF-8''" +
              encodeURIComponent(result.name.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
          })
          res.end(bytes)
          return
        }
      }
      json(res, 200, result)
      if (method !== 'GET') {
        if (path === '/chat/cancel') {
          chat.abort(result.jobId)
          subbots.abort(result.jobId)
          systemTurns.abort(result.jobId)
        }
        const subbotMutMatch = path.match(/^\/subbots\/([\w-]{1,128})(?:\/lifecycle)?$/)
        if (subbotMutMatch) {
          subbots.abortSubbot(subbotMutMatch[1], '小毛球状态或权限已变更，已立即中止进行中的执行')
          systemTurns.abortExecutor(subbotMutMatch[1], '小毛球状态或权限已变更，已立即中止后台轮次')
        }
        if (Array.isArray(result?.cancelledJobs)) {
          for (const jid of result.cancelledJobs) {
            const n = Number(jid)
            chat.abort(n)
            subbots.abort(n)
            systemTurns.abort(n)
          }
        }
        if (path === '/work/stop' && Array.isArray(result?.cancelledTasks)) {
          for (const tid of result.cancelledTasks) {
            const r = one(db, 'SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1', tid)
            if (r?.id) subbots.abortRun(String(r.id))
          }
        }
        runSync('systemTurns.revalidate', () => systemTurns.revalidate(), true)
        runSync('chat.revalidate', () => chat.revalidate(), true)
        runSync('subbots.revalidate', () => subbots.revalidate(), true)
        runSync('coordination.revalidate', () => coordination.revalidate(), true)
        if (b.action === 'inspect' && /^\/runs\/[^/]+\/recovery$/.test(path))
          runSync('nodes.inspect', () => nodes.inspect(result.runId), true)
        else runSync('nodes.flush', () => nodes.flush(), true)
        runSync('apiBots.tick', () => apiBots.tick(), true)
        runSync('dispatchPendingBotMessages', () => dispatchPendingBotMessages(db, dataDir, onWakeSubbot, opts.chat !== false), true)
        runSync('broadcast', () => broadcast(), true)
        if (opts.chat !== false) {
          runAsync('chat.tick', () => chat.tick(), true)
          runAsync('subbots.tick', () => subbots.tick(), true)
          runAsync('coordination.tick', () => coordination.tick(), true)
          runSync('goals.tick', () => goals.tick(), true)
          runAsync('systemTurns.tick', () => systemTurns.tick(), true)
        }
      }
    } catch (e: any) {
      if (!e.status) console.error(redactSensitiveText(e instanceof Error ? e.stack || e.message : String(e)))
      if ((req as IncomingMessage & { bodyTooLarge?: boolean }).bodyTooLarge) res.once('finish', () => req.destroy())
      if (!res.headersSent) json(res, e.status ?? 500, { error: e.status ? e.message : '服务端处理失败', current: e.current })
      else res.end()
    } finally {
      if (admitted) workInProgress--
    }
  })
  const nodes = attachNodes(server, db, auth.node, dataDir, opts.desktop?.worktreeSource ?? opts.installedHost?.worktreeSource, plugins)
  if (admissionPaused()) nodes.pauseNewRuns(true)
  function setHandoff(paused: boolean) {
    handingOff = paused
    nodes.pauseNewRuns(admissionPaused())
  }
  void trackWork(() => recoverInterruptedAgentApply(db, dataDir, agentModelHooks)).catch(() => {})
  try {
    if (lstatSync(join(dataDir, 'agent-model-keys.json'), { throwIfNoEntry: false })) migratePlaintextCredentials(dataDir)
  } catch {}
  try {
    migratePlaintextChatModelKeys(dataDir)
  } catch {}
  if (!opts.desktop && lstatSync(join(dataDir, 'desktop-connector.json.codex-switch.json'), { throwIfNoEntry: false })) {
    nodes.expectLocalGeneration(null)
    console.warn('本机连接器已暂停：Codex 供应商切换尚待恢复。请用同一数据目录启动桌面工作台。')
  }
  function mustProject(projectId: unknown) {
    if (typeof projectId !== 'string' || !one(db, 'SELECT 1 FROM projects WHERE id=?', projectId)) fail('项目不存在', 404)
  }
  function broadcast() {
    if (closing || !db.isOpen) return
    for (const [res, after] of [...streams]) {
      if (res.writableEnded || res.destroyed) {
        streams.delete(res)
        continue
      }
      if (res.writableNeedDrain) continue
      try {
        const events = db.prepare('SELECT * FROM events WHERE cursor>? ORDER BY cursor LIMIT 200').all(after)
        for (const e of events) {
          const value = { ...JSON.parse(String(e.body)), kind: e.kind, cursor: e.cursor }
          const ok = res.write('id: ' + e.cursor + '\ndata: ' + JSON.stringify(value) + '\n\n')
          streams.set(res, Number(e.cursor))
          if (!ok) break
        }
      } catch {
        streams.delete(res)
        try {
          res.end()
        } catch {}
      }
    }
  }
  let dreamingRunning = false
  async function runPeriodicDreaming() {
    if (dreamingRunning || closing || !db.isOpen || opts.chat === false) return
    dreamingRunning = true
    try {
      const cfg = contextSettings(dataDir)
      if (!cfg.dreamingEnabled) return
      const last = one(db, "SELECT lastRunAt FROM dreaming_state WHERE scopeKey='personal'")?.lastRunAt
      const nowMs = clock()
      if (last && nowMs - Date.parse(String(last)) < cfg.dreamingIntervalMinutes * 60_000) return
      await runDreamingPass({ db, dir: dataDir, projectId: null, providerOverride: opts.chatProvider, plugins })
    } finally {
      dreamingRunning = false
    }
  }
  const checkBoard = workboardWorker(db, at => advanceWorkboard(db, dataDir, plugins, at))
  function advanceBoard(manual = false) {
    if (!closing && db.isOpen && !admissionPaused() && opts.chat !== false && plugins.hasFeature('workboard')) checkBoard(clock(), manual)
  }
  async function tickAutomation() {
    if (closing || admissionPaused() || !db.isOpen) return
    dueReminders(db, notify)
    await automation.tick()
    if (closing || admissionPaused() || !db.isOpen) return
    goals.tick()
    advanceBoard(true)
    dispatchPendingBotMessages(db, dataDir, onWakeSubbot, opts.chat !== false)
    if (opts.chat !== false) {
      await compaction.tick()
      await systemTurns.tick()
      await subbots.tick()
      await coordination.tick()
      archiveCompletedEphemeralSubbots(db, dataDir, plugins)
      await tickHubEvidence()
      await advanceSemanticReview(db, dataDir, plugins, clock(), evidenceSignal.signal)
    }
    broadcast()
  }
  const evidenceSignal = new AbortController()
  let refreshingEvidence = false
  async function tickHubEvidence() {
    if (refreshingEvidence || closing || !db.isOpen) return
    refreshingEvidence = true
    try {
      advanceHubResearch(db, dataDir, plugins, clock())
      await refreshHubEvidence(db, dataDir, plugins, clock(), evidenceSignal.signal)
    } finally {
      refreshingEvidence = false
    }
  }
  // Worker cadence uses elapsed time so business-clock advances only affect due work.
  let lastControlTick = -Infinity
  let lastBackgroundTick = performance.now()
  let nextDbMaintenance = lastBackgroundTick + 30_000
  const interval = setInterval(() => {
    if (closing || !db.isOpen) return
    const elapsed = performance.now()
    runSync('nodes.flush', () => nodes.flush())
    runSync('apiBots.tick', () => apiBots.tick())
    // Run the control plane roughly every four hot ticks, allowing timer jitter.
    if (elapsed - lastControlTick >= 1950) {
      lastControlTick = elapsed
      runSync('chat.revalidate', () => chat.revalidate())
      runSync('subbots.revalidate', () => subbots.revalidate())
      runSync('coordination.revalidate', () => coordination.revalidate())
      runSync('expireApprovals', () => expireApprovals(db))
      runSync('dueReminders', () => dueReminders(db, notify))
      runAsync('automation.tick', () => automation.tick())
      runSync('goals.tick', () => goals.tick())
      if (opts.chat !== false) {
        runAsync('compaction.tick', () => compaction.tick())
      }
    }
    if (opts.chat !== false) runSync('workboard.tick', advanceBoard)
    runSync('dispatchPendingBotMessages', () => dispatchPendingBotMessages(db, dataDir, onWakeSubbot, opts.chat !== false))
    runSync('broadcast', () => broadcast())
    if (opts.chat !== false) {
      runAsync('chat.tick', () => chat.tick())
      runAsync('subbots.tick', () => subbots.tick())
      runAsync('coordination.tick', () => coordination.tick())
      runAsync('systemTurns.tick', () => systemTurns.tick())
      if (elapsed - lastBackgroundTick >= 25_000) {
        lastBackgroundTick = elapsed
        runSync('archiveCompletedEphemeralSubbots', () => archiveCompletedEphemeralSubbots(db, dataDir, plugins))
        runAsync('workboard.review', () => advanceSemanticReview(db, dataDir, plugins, clock(), evidenceSignal.signal))
        runAsync('runPeriodicDreaming', () => runPeriodicDreaming())
        runAsync('modelHub.evidence', () => tickHubEvidence())
      }
    }
    if (elapsed >= nextDbMaintenance) {
      nextDbMaintenance = elapsed + 10 * 60_000
      runSync('db.maintenance', () => pruneDatabaseTables(db))
    }
  }, 500)
  const heartbeat = setInterval(() => {
    if (closing) return
    for (const r of [...streams.keys()]) {
      if (r.writableEnded || r.destroyed) {
        streams.delete(r)
        continue
      }
      if (r.writableNeedDrain) continue
      try {
        r.write(': heartbeat\n\n')
      } catch {
        streams.delete(r)
        try {
          r.end()
        } catch {}
      }
    }
  }, 15000)
  server.on('close', () => {
    closing = true
    clearInterval(interval)
    clearInterval(heartbeat)
    clearLocalLoginTicketFile(dataDir)
    releaseSecretProtector?.()
    hostLock.release()
  })
  server.once('listening', () => {
    const addr = server.address()
    if (addr && typeof addr !== 'string') hostLock.updatePort(addr.port)
  })
  server.listen(port, host)
  return {
    server,
    db,
    auth,
    get ticket() {
      return ticket
    },
    dataDir,
    tickAutomation,
    diagnostics,
    rotateLoginTicket,
    pauseLocalDispatch: nodes.pauseLocalDispatch,
    localQueriesPending: nodes.localQueriesPending,
    setHandoff,
    canHandoff() {
      if (workInProgress || nodes.localQueriesPending() || apiBots.busy() || subbots.busy() || systemTurns.busy() || automation.busy())
        return false
      return !one(
        db,
        `SELECT 1 FROM runs r WHERE r.status IN ('running','waiting_input','cancelling')
        OR EXISTS(SELECT 1 FROM commands c WHERE c.runId=r.id AND c.status IN ('sent','received')
          AND r.status IN ('queued','uncertain')) LIMIT 1`
      )
    },
    expectLocalGeneration: nodes.expectLocalGeneration,
    localConnectorStatus: nodes.localConnectorStatus,
    reloadInstance: nodes.reloadInstance,
    agentMonitor: (options?: { days?: number }, dshDatabases?: DshMonitorDatabase[]) => agentMonitor(db, dataDir, options, dshDatabases),
    agentQuota: (instanceId: string) => {
      if (
        typeof instanceId !== 'string' ||
        !one(db, "SELECT 1 FROM instances WHERE id=? AND nodeId='local' AND adapterKey='codex'", instanceId)
      )
        fail('仅支持已登记的本机 Codex 实例', 404)
      return nodes.readUsage(instanceId)
    },
    async close() {
      if (closing) return
      closing = true
      clearInterval(interval)
      clearInterval(heartbeat)
      unsubscribeTaskEvents()
      evidenceSignal.abort()
      compaction.abort()
      nodes.close()
      apiBots.close()
      chat.abort()
      coordination.abort()
      const closingAutomation = automation.close()
      const closingSystemTurns = systemTurns.close()
      const closingSubbots = subbots.close()
      const closingPlugins = plugins.close()
      for (const r of [...streams.keys()]) {
        try {
          r.end()
        } catch {}
      }
      streams.clear()
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      await new Promise<void>(done => server.close(() => done()))
      await Promise.all([closingAutomation, closingSystemTurns, closingSubbots, closingPlugins])
      clearLocalLoginTicketFile(dataDir)
      diagnostics.close()
      if (db.isOpen) db.close()
      hostLock.release()
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const app = startServer({ installProcessMonitor: true })
  app.server.once('listening', () => {
    const a = app.server.address() as any
    const hostLabel = a.address.includes(':') ? '[' + a.address + ']' : a.address
    const baseUrl = `http://${hostLabel}:${a.port}`
    const ticketFile = writeLocalLoginTicketFile(app.dataDir, {
      url: `${baseUrl}/login?ticket=${app.ticket}`,
      expiresAt: Date.now() + 5 * 60_000,
      pid: process.pid
    })
    console.log(`小毛球工作台已就绪 ${baseUrl}`)
    console.log(`一次性本机登录链接已写入受限文件（0600，不输出到日志）：${ticketFile}`)
    console.log('数据目录 ' + app.dataDir)
  })
  const handleSignal = (sig: NodeJS.Signals) => {
    app.diagnostics.recordExit('signal', { signal: sig })
    void app.close().finally(() => process.exit(0))
  }
  process.once('SIGTERM', () => handleSignal('SIGTERM'))
  process.once('SIGINT', () => handleSignal('SIGINT'))
}
