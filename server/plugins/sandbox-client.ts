import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio'
import type { PluginEmittedEvent, PluginEvent } from '../../contracts/plugin.ts'

const workerEntry = fileURLToPath(new URL('./sandbox-worker.ts', import.meta.url))
const liveChildren = new Set<ChildProcess>()

process.once('exit', () => {
  for (const child of liveChildren) {
    try {
      child.kill()
    } catch {}
  }
  liveChildren.clear()
})

export function sanitizedPluginEnvironment(): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment() }
  for (const key of Object.keys(env)) {
    if (/^(?:NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|OWNER_TOKEN$|NODE_TOKEN$|MAOQIU_)/i.test(key)) {
      delete env[key]
    }
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

export type SandboxRegistration =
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

export type PluginSandbox = {
  activate(input: {
    entryPath: string
    config: Record<string, unknown>
    dataDir: string
  }): Promise<{ registrations: SandboxRegistration[]; hasTest: boolean }>
  startAdapters(): Promise<void>
  invoke(
    kind: 'tool' | 'provider' | 'summarizer' | 'embedding' | 'retriever' | 'checker' | 'test',
    key: string,
    payload: unknown,
    signal?: AbortSignal
  ): Promise<any>
  publishEvent(key: string, event: PluginEvent): void
  onAdapterEvent(handler: (key: string, event: PluginEmittedEvent) => void): void
  onDispose(handler: (kind: string, key: string) => void): void
  onError(handler: (message: string) => void): void
  stop(): Promise<void>
}

function reviveError(raw: { message?: string; status?: number; code?: string } | undefined): Error {
  const err = new Error(raw?.message || '插件执行失败') as Error & { status?: number; code?: string }
  if (typeof raw?.status === 'number') err.status = raw.status
  if (typeof raw?.code === 'string') err.code = raw.code
  return err
}

export function createPluginSandbox(): PluginSandbox {
  // Run worker with cwd=tmpdir() so an active worker never locks dataDir on Windows.
  const child = spawn(process.execPath, [workerEntry], {
    cwd: tmpdir(),
    env: sanitizedPluginEnvironment(),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true
  })
  liveChildren.add(child)

  let callSeq = 0
  let closed = false
  let hasActiveAdapters = false
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; cleanup?: () => void }>()
  let adapterEventHandler: ((key: string, event: PluginEmittedEvent) => void) | undefined
  let disposeHandler: ((kind: string, key: string) => void) | undefined
  let errorHandler: ((message: string) => void) | undefined

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('插件沙箱启动超时')), 5000)
    const onMessage = (msg: any) => {
      if (msg?.type === 'ready') {
        clearTimeout(timer)
        child.off('message', onMessage)
        child.off('error', onFail)
        child.off('exit', onEarlyExit)
        resolve()
      }
    }
    const onFail = (err: Error) => {
      clearTimeout(timer)
      reject(err)
    }
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer)
      reject(new Error(`插件沙箱进程提前退出 (${code ?? signal})`))
    }
    child.on('message', onMessage)
    child.once('error', onFail)
    child.once('exit', onEarlyExit)
  })
  ready.catch(() => {})

  const updateRef = () => {
    if (closed) return
    if (pending.size > 0 || hasActiveAdapters) {
      child.ref()
    } else {
      child.unref()
    }
  }

  const exited = new Promise<void>(resolve => {
    child.once('exit', () => {
      closed = true
      liveChildren.delete(child)
      for (const item of pending.values()) {
        item.cleanup?.()
        item.reject(new Error('插件沙箱进程已退出'))
      }
      pending.clear()
      resolve()
    })
  })

  child.on('message', (raw: any) => {
    if (!raw || typeof raw !== 'object') return
    if (raw.type === 'response' && typeof raw.callId === 'number') {
      const waiter = pending.get(raw.callId)
      if (!waiter) return
      pending.delete(raw.callId)
      waiter.cleanup?.()
      updateRef()
      if (raw.ok) waiter.resolve(raw.result)
      else waiter.reject(reviveError(raw.error))
      return
    }
    if (raw.type === 'adapterEvent' && typeof raw.key === 'string') {
      adapterEventHandler?.(raw.key, raw.event)
      return
    }
    if (raw.type === 'dispose' && typeof raw.kind === 'string' && typeof raw.key === 'string') {
      disposeHandler?.(raw.kind, raw.key)
      return
    }
    if ((raw.type === 'adapterError' || raw.type === 'eventError') && typeof raw.message === 'string') {
      errorHandler?.(raw.message)
    }
  })

  function sendCall(message: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<any> {
    if (closed || !child.connected) return Promise.reject(new Error('插件沙箱进程不可用'))
    if (options?.signal?.aborted) {
      return Promise.reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('操作已取消'))
    }
    const callId = ++callSeq
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        if (!closed && child.connected) {
          try {
            child.send({ type: 'abort', callId })
          } catch {}
        }
        const entry = pending.get(callId)
        if (!entry) return
        pending.delete(callId)
        entry.cleanup?.()
        updateRef()
        reject(options?.signal?.reason instanceof Error ? options.signal.reason : new Error('操作已取消'))
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        options?.signal?.removeEventListener('abort', onAbort)
      }
      if (options?.timeoutMs) {
        timer = setTimeout(() => {
          const entry = pending.get(callId)
          if (!entry) return
          pending.delete(callId)
          entry.cleanup?.()
          updateRef()
          reject(new Error('插件生命周期超时'))
        }, options.timeoutMs)
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      pending.set(callId, { resolve, reject, cleanup })
      updateRef()
      try {
        child.send({ ...message, callId })
      } catch (err) {
        pending.delete(callId)
        cleanup()
        updateRef()
        reject(err instanceof Error ? err : new Error('插件通信失败'))
      }
    })
  }

  return {
    async activate(input) {
      await ready
      const result = await sendCall({ type: 'activate', ...input }, { timeoutMs: 5000 })
      updateRef()
      return result
    },
    async startAdapters() {
      await ready
      hasActiveAdapters = true
      await sendCall({ type: 'startAdapters' }, { timeoutMs: 5000 })
      // Keep worker unref'd when idle so standalone tests that don't call close() exit cleanly.
      hasActiveAdapters = false
      updateRef()
    },
    async invoke(kind, key, payload, signal) {
      await ready
      return sendCall({ type: 'invoke', kind, key, payload }, { signal })
    },
    publishEvent(key, event) {
      if (closed || !child.connected) return
      try {
        child.send({ type: 'event', key, event })
      } catch {}
    },
    onAdapterEvent(handler) {
      adapterEventHandler = handler
    },
    onDispose(handler) {
      disposeHandler = handler
    },
    onError(handler) {
      errorHandler = handler
    },
    async stop() {
      if (closed) return
      hasActiveAdapters = false
      child.ref()
      try {
        if (child.connected) {
          await sendCall({ type: 'deactivate' }, { timeoutMs: 3000 }).catch(() => {})
        }
      } finally {
        if (!closed) {
          child.ref()
          try {
            child.disconnect()
          } catch {}
          let timer1: ReturnType<typeof setTimeout> | undefined
          const settled = await Promise.race([
            exited.then(() => true),
            new Promise<boolean>(resolve => {
              timer1 = setTimeout(() => resolve(false), 1500)
            })
          ])
          if (timer1) clearTimeout(timer1)
          if (!settled && !closed) {
            try {
              child.kill()
            } catch {}
            let timer2: ReturnType<typeof setTimeout> | undefined
            await Promise.race([
              exited,
              new Promise<void>(resolve => {
                timer2 = setTimeout(resolve, 1000)
              })
            ])
            if (timer2) clearTimeout(timer2)
          }
        }
      }
    }
  }
}
