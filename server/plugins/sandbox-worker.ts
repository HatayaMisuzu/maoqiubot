import { pathToFileURL } from 'node:url'
import type {
  PluginConditionChecker,
  PluginContext,
  PluginEmbeddingProvider,
  PluginEmittedEvent,
  PluginEvent,
  PluginEventAdapter,
  PluginModule,
  PluginProvider,
  PluginRetriever,
  PluginSummarizer,
  ToolDefinition
} from '../../contracts/plugin.ts'

// Immediately scrub launcher bootstrap variable before any third-party plugin code runs.
delete process.env.ELECTRON_RUN_AS_NODE

type Registration =
  | {
      kind: 'tool'
      key: string
      name: string
      description: string
      parameters: object
      risk: 'read' | 'confirm'
      network?: 'network.public' | 'network.api'
      hasExecute: boolean
    }
  | { kind: 'provider'; key: string; id: string; name: string; hasGenerate: boolean }
  | { kind: 'skill'; key: string; path: string }
  | { kind: 'event'; key: string; eventType: PluginEvent['type'] }
  | { kind: 'summarizer'; key: string; id: string; name: string; hasSummarize: boolean }
  | { kind: 'embedding'; key: string; id: string; name: string; model: string; version?: string; hasEmbed: boolean }
  | { kind: 'retriever'; key: string; id: string; name: string; hasRetrieve: boolean }
  | { kind: 'checker'; key: string; id: string; name: string; description?: string; hasCheck: boolean }
  | { kind: 'adapter'; key: string; id: string; name: string; eventTypes: string[]; hasStart: boolean }

type HostMessage =
  | { type: 'activate'; callId: number; entryPath: string; config: Record<string, unknown>; dataDir: string }
  | { type: 'startAdapters'; callId: number }
  | {
      type: 'invoke'
      callId: number
      kind: 'tool' | 'provider' | 'summarizer' | 'embedding' | 'retriever' | 'checker' | 'test'
      key: string
      payload: any
    }
  | { type: 'event'; key: string; event: PluginEvent }
  | { type: 'abort'; callId: number }
  | { type: 'deactivate'; callId: number }

const tools = new Map<string, ToolDefinition>()
const providers = new Map<string, PluginProvider>()
const summarizers = new Map<string, PluginSummarizer>()
const embeddings = new Map<string, PluginEmbeddingProvider>()
const retrievers = new Map<string, PluginRetriever>()
const checkers = new Map<string, PluginConditionChecker>()
const adapters = new Map<string, PluginEventAdapter>()
const eventHandlers = new Map<string, (event: PluginEvent) => void | Promise<void>>()
const controllers = new Map<number, AbortController>()

let pluginMod: PluginModule | undefined
let seq = 0

function send(message: Record<string, unknown>) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(message)
  }
}

function serializeError(error: unknown) {
  if (error instanceof Error) {
    const ext = error as Error & { status?: number; code?: string }
    return {
      message: error.message || '插件执行失败',
      ...(typeof ext.status === 'number' ? { status: ext.status } : {}),
      ...(typeof ext.code === 'string' ? { code: ext.code } : {})
    }
  }
  return { message: String(error || '插件执行失败') }
}

function replyOk(callId: number, result?: unknown) {
  send({ type: 'response', callId, ok: true, result })
}

function replyErr(callId: number, error: unknown) {
  send({ type: 'response', callId, ok: false, error: serializeError(error) })
}

function makeDispose(kind: string, key: string, cleanup: () => void) {
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    cleanup()
    send({ type: 'dispose', kind, key })
  }
}

async function handleActivate(msg: Extract<HostMessage, { type: 'activate' }>) {
  const registrations: Registration[] = []
  let accepting = true
  const assertAccepting = () => {
    if (!accepting) throw Object.assign(new Error('插件注册重复名称或已退出激活阶段'), { status: 400 })
  }
  const nextKey = (prefix: string) => `${prefix}:${++seq}`

  const context: PluginContext = {
    config: Object.freeze(structuredClone(msg.config)),
    dataDir: msg.dataDir,
    registerTool(tool: ToolDefinition) {
      assertAccepting()
      const key = nextKey('tool')
      tools.set(key, tool)
      registrations.push({
        kind: 'tool',
        key,
        name: tool?.name,
        description: tool?.description,
        parameters: tool?.parameters,
        risk: tool?.risk,
        network: tool?.network,
        hasExecute: typeof tool?.execute === 'function'
      })
      return makeDispose('tool', key, () => tools.delete(key))
    },
    registerProvider(provider: PluginProvider) {
      assertAccepting()
      const key = nextKey('provider')
      providers.set(key, provider)
      registrations.push({
        kind: 'provider',
        key,
        id: provider?.id,
        name: provider?.name,
        hasGenerate: typeof provider?.generate === 'function'
      })
      return makeDispose('provider', key, () => providers.delete(key))
    },
    registerSkill(skill) {
      assertAccepting()
      const key = nextKey('skill')
      registrations.push({ kind: 'skill', key, path: skill?.path })
      return makeDispose('skill', key, () => {})
    },
    on(type, handler) {
      assertAccepting()
      const key = nextKey('event')
      eventHandlers.set(key, handler)
      registrations.push({ kind: 'event', key, eventType: type })
      return makeDispose('event', key, () => eventHandlers.delete(key))
    },
    registerSummarizer(summarizer: PluginSummarizer) {
      assertAccepting()
      const key = nextKey('summarizer')
      summarizers.set(key, summarizer)
      registrations.push({
        kind: 'summarizer',
        key,
        id: summarizer?.id,
        name: summarizer?.name,
        hasSummarize: typeof summarizer?.summarize === 'function'
      })
      return makeDispose('summarizer', key, () => summarizers.delete(key))
    },
    registerEmbeddingProvider(provider: PluginEmbeddingProvider) {
      assertAccepting()
      const key = nextKey('embedding')
      embeddings.set(key, provider)
      registrations.push({
        kind: 'embedding',
        key,
        id: provider?.id,
        name: provider?.name,
        model: provider?.model,
        version: provider?.version,
        hasEmbed: typeof provider?.embed === 'function'
      })
      return makeDispose('embedding', key, () => embeddings.delete(key))
    },
    registerRetriever(retriever: PluginRetriever) {
      assertAccepting()
      const key = nextKey('retriever')
      retrievers.set(key, retriever)
      registrations.push({
        kind: 'retriever',
        key,
        id: retriever?.id,
        name: retriever?.name,
        hasRetrieve: typeof retriever?.retrieve === 'function'
      })
      return makeDispose('retriever', key, () => retrievers.delete(key))
    },
    registerConditionChecker(checker: PluginConditionChecker) {
      assertAccepting()
      const key = nextKey('checker')
      checkers.set(key, checker)
      registrations.push({
        kind: 'checker',
        key,
        id: checker?.id,
        name: checker?.name,
        description: checker?.description,
        hasCheck: typeof checker?.check === 'function'
      })
      return makeDispose('checker', key, () => checkers.delete(key))
    },
    registerEventAdapter(adapter: PluginEventAdapter) {
      assertAccepting()
      const key = nextKey('adapter')
      adapters.set(key, adapter)
      registrations.push({
        kind: 'adapter',
        key,
        id: adapter?.id,
        name: adapter?.name,
        eventTypes: Array.isArray(adapter?.eventTypes) ? adapter.eventTypes : [],
        hasStart: typeof adapter?.start === 'function'
      })
      return makeDispose('adapter', key, () => {
        const current = adapters.get(key)
        adapters.delete(key)
        if (typeof current?.stop === 'function') {
          void Promise.resolve()
            .then(() => current.stop!())
            .catch(() => {})
        }
      })
    }
  }

  try {
    const mod = (await import(pathToFileURL(msg.entryPath).href)) as PluginModule
    if (typeof mod.activate !== 'function') {
      throw Object.assign(new Error('插件代码缺少 activate()'), { status: 400 })
    }
    pluginMod = mod
    await mod.activate(context)
    replyOk(msg.callId, { registrations, hasTest: typeof mod.test === 'function' })
  } finally {
    accepting = false
  }
}

async function handleStartAdapters(msg: Extract<HostMessage, { type: 'startAdapters' }>) {
  for (const [key, adapter] of adapters) {
    if (typeof adapter.start !== 'function') continue
    const emit = (event: PluginEmittedEvent) => {
      send({ type: 'adapterEvent', key, event })
    }
    void Promise.resolve()
      .then(() => adapter.start!(emit))
      .catch(() => send({ type: 'adapterError', key, message: '插件事件适配器启动失败' }))
  }
  replyOk(msg.callId, { started: true })
}

let deactivating = false

async function handleInvoke(msg: Extract<HostMessage, { type: 'invoke' }>) {
  if (deactivating) {
    throw Object.assign(new Error('插件正在停用，拒绝新调用'), { status: 409, code: 'PLUGIN_DEACTIVATING' })
  }
  const ctrl = new AbortController()
  controllers.set(msg.callId, ctrl)
  try {
    let result: unknown
    switch (msg.kind) {
      case 'tool': {
        const tool = tools.get(msg.key)
        if (!tool) throw Object.assign(new Error('插件工具未注册'), { status: 404 })
        result = await tool.execute(msg.payload.args, { ...msg.payload.ctx, signal: ctrl.signal })
        break
      }
      case 'provider': {
        const provider = providers.get(msg.key)
        if (!provider) throw Object.assign(new Error('插件模型提供方未注册'), { status: 404 })
        result = await provider.generate({ ...msg.payload, signal: ctrl.signal })
        break
      }
      case 'summarizer': {
        const summarizer = summarizers.get(msg.key)
        if (!summarizer) throw Object.assign(new Error('插件摘要器未注册'), { status: 404 })
        result = await summarizer.summarize({ ...msg.payload, signal: ctrl.signal })
        break
      }
      case 'embedding': {
        const provider = embeddings.get(msg.key)
        if (!provider) throw Object.assign(new Error('插件 Embedding 提供方未注册'), { status: 404 })
        result = await provider.embed({ ...msg.payload, signal: ctrl.signal })
        break
      }
      case 'retriever': {
        const retriever = retrievers.get(msg.key)
        if (!retriever) throw Object.assign(new Error('插件检索扩展未注册'), { status: 404 })
        result = await retriever.retrieve({ ...msg.payload, signal: ctrl.signal })
        break
      }
      case 'checker': {
        const checker = checkers.get(msg.key)
        if (!checker) throw Object.assign(new Error('插件条件检查器未注册'), { status: 404 })
        result = await checker.check({ ...msg.payload, signal: ctrl.signal })
        break
      }
      case 'test': {
        if (typeof pluginMod?.test !== 'function') throw Object.assign(new Error('此插件没有可用的连接测试'), { status: 409 })
        result = await pluginMod.test(Object.freeze(structuredClone(msg.payload.config)), msg.payload.input, ctrl.signal)
        break
      }
    }
    if (!ctrl.signal.aborted && !deactivating) replyOk(msg.callId, result)
  } finally {
    const wasAborted = ctrl.signal.aborted
    controllers.delete(msg.callId)
    if (wasAborted && !deactivating) send({ type: 'abortedAck', callId: msg.callId })
  }
}

async function handleDeactivate(msg: Extract<HostMessage, { type: 'deactivate' }>) {
  deactivating = true
  for (const ctrl of controllers.values()) ctrl.abort()
  controllers.clear()
  for (const adapter of adapters.values()) {
    if (typeof adapter.stop === 'function') {
      try {
        await adapter.stop()
      } catch {}
    }
  }
  adapters.clear()
  try {
    if (typeof pluginMod?.deactivate === 'function') await pluginMod.deactivate()
    replyOk(msg.callId, { stopped: true })
  } catch (error) {
    replyErr(msg.callId, error)
  } finally {
    if (process.connected) process.disconnect()
  }
}

process.on('message', (raw: unknown) => {
  const msg = raw as HostMessage
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'abort') {
    controllers.get(msg.callId)?.abort()
    return
  }
  if (msg.type === 'event') {
    if (deactivating) return
    const handler = eventHandlers.get(msg.key)
    if (handler) {
      void Promise.resolve()
        .then(() => handler(Object.freeze({ ...msg.event })))
        .catch(() => send({ type: 'eventError', key: msg.key, message: '插件事件处理失败' }))
    }
    return
  }
  const run = async () => {
    if (msg.type === 'activate') await handleActivate(msg)
    else if (msg.type === 'startAdapters') await handleStartAdapters(msg)
    else if (msg.type === 'invoke') await handleInvoke(msg)
    else if (msg.type === 'deactivate') await handleDeactivate(msg)
  }
  void run().catch(error => {
    if ('callId' in msg && typeof msg.callId === 'number') replyErr(msg.callId, error)
  })
})

process.on('uncaughtException', err => {
  send({ type: 'workerError', message: `插件未捕获异常：${err instanceof Error ? err.message : String(err)}` })
  process.exit(1)
})

process.on('unhandledRejection', err => {
  send({ type: 'workerError', message: `插件未处理拒绝：${err instanceof Error ? err.message : String(err)}` })
})

process.on('disconnect', () => {
  process.exit(0)
})

send({ type: 'ready' })
