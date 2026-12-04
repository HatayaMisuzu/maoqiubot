import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio'
import type { PluginEmittedEvent, PluginEvent } from '../../contracts/plugin.ts'

const workerEntry = fileURLToPath(new URL('./sandbox-worker.ts', import.meta.url))
const liveChildren = new Set<ChildProcess>()

const DEFAULT_INVOKE_TIMEOUT_MS = 120_000
const DEFAULT_ABORT_GRACE_MS = 3_000

function killProcessTree(child: ChildProcess) {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill()
    } catch {}
    return
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.unref()
      killer.on('error', () => {
        try {
          child.kill()
        } catch {}
      })
    } catch {
      try {
        child.kill()
      } catch {}
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

process.once('exit', () => {
  for (const child of liveChildren) {
    killProcessTree(child)
  }
  liveChildren.clear()
})

export function sanitizedPluginEnvironment(): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment() }
  for (const key of Object.keys(env)) {
    if (
      /^(?:NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|OWNER_TOKEN$|NODE_TOKEN$|MAOQIU_)/i.test(key) ||
      /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|AUTH_HEADER|COOKIE)/i.test(key)
    ) {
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

export type SandboxExitInfo = {
  code: number | null
  signal: NodeJS.Signals | null
  reason: string
  expected: boolean
}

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
    signal?: AbortSignal,
    options?: { timeoutMs?: number; abortGraceMs?: number }
  ): Promise<any>
  publishEvent(key: string, event: PluginEvent): void
  onAdapterEvent(handler: (key: string, event: PluginEmittedEvent) => void): void
  onDispose(handler: (kind: string, key: string) => void): void
  onError(handler: (message: string) => void): void
  onExit(handler: (info: SandboxExitInfo) => void): void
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
    detached: process.platform !== 'win32',
    windowsHide: true
  })
  liveChildren.add(child)

  let callSeq = 0
  let closed = false
  let stopping = false
  let hasActiveAdapters = false
  let terminationReason = '插件工作进程已退出'
  let terminationCode = 'PLUGIN_WORKER_EXITED'
  let exitNotified = false
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; cleanup?: () => void }>()
  const abortGraceTimers = new Map<number, ReturnType<typeof setTimeout>>()
  let adapterEventHandler: ((key: string, event: PluginEmittedEvent) => void) | undefined
  let disposeHandler: ((kind: string, key: string) => void) | undefined
  let errorHandler: ((message: string) => void) | undefined
  let exitHandler: ((info: SandboxExitInfo) => void) | undefined

  const clearAbortGrace = (callId?: number) => {
    if (callId !== undefined) {
      const timer = abortGraceTimers.get(callId)
      if (timer) {
        clearTimeout(timer)
        abortGraceTimers.delete(callId)
      }
      return
    }
    for (const timer of abortGraceTimers.values()) clearTimeout(timer)
    abortGraceTimers.clear()
  }

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('插件工作进程启动超时')), 5000)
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
      reject(new Error(`插件工作进程提前退出 (${code ?? signal})`))
    }
    child.on('message', onMessage)
    child.once('error', onFail)
    child.once('exit', onEarlyExit)
  })
  ready.catch(() => {})

  const updateRef = () => {
    if (closed) return
    if (pending.size > 0 || hasActiveAdapters || abortGraceTimers.size > 0) {
      child.ref()
    } else {
      child.unref()
    }
  }

  const failAllPending = (message: string, code: string) => {
    for (const item of pending.values()) {
      item.cleanup?.()
      item.reject(Object.assign(new Error(message), { code }))
    }
    pending.clear()
  }

  const notifyExitOnce = (code: number | null, signal: NodeJS.Signals | null, reason: string) => {
    if (exitNotified) return
    exitNotified = true
    exitHandler?.({ code, signal, reason, expected: stopping })
  }

  const forceKillHungWorker = (reason: string) => {
    if (closed) return
    terminationReason = reason
    terminationCode = 'PLUGIN_WORKER_TERMINATED_COLLATERAL'
    failAllPending(`${reason}，受影响的并发调用状态未明，请核对副作用后重试`, terminationCode)
    clearAbortGrace()
    killProcessTree(child)
  }

  const exited = new Promise<void>(resolve => {
    child.once('exit', (code, signal) => {
      closed = true
      liveChildren.delete(child)
      clearAbortGrace()
      const reason = terminationReason !== '插件工作进程已退出' ? terminationReason : `插件工作进程已退出 (${code ?? signal ?? 'unknown'})`
      failAllPending(reason, terminationCode)
      notifyExitOnce(code, signal, reason)
      resolve()
    })
  })

  child.once('disconnect', () => {
    if (closed) return
    if (!stopping) {
      terminationReason = '插件工作进程 IPC 连接中断'
      terminationCode = 'PLUGIN_IPC_DISCONNECTED'
      failAllPending(terminationReason, terminationCode)
      clearAbortGrace()
      killProcessTree(child)
    }
  })

  child.on('error', err => {
    if (closed) return
    terminationReason = `插件工作进程通信错误：${err.message}`
    terminationCode = 'PLUGIN_IPC_ERROR'
    if (!stopping) errorHandler?.(terminationReason)
    failAllPending(terminationReason, terminationCode)
  })

  child.on('message', (raw: any) => {
    if (closed || stopping || !raw || typeof raw !== 'object') return
    if (raw.type === 'abortedAck' && typeof raw.callId === 'number') {
      clearAbortGrace(raw.callId)
      updateRef()
      return
    }
    if (raw.type === 'response' && typeof raw.callId === 'number') {
      clearAbortGrace(raw.callId)
      const waiter = pending.get(raw.callId)
      if (!waiter) {
        updateRef()
        return
      }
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
    if ((raw.type === 'adapterError' || raw.type === 'eventError' || raw.type === 'workerError') && typeof raw.message === 'string') {
      errorHandler?.(raw.message)
    }
  })

  function armAbortGrace(callId: number, graceMs: number, reason: string) {
    clearAbortGrace(callId)
    const timer = setTimeout(
      () => {
        abortGraceTimers.delete(callId)
        if (!closed && !stopping) {
          forceKillHungWorker(reason)
        }
      },
      Math.max(200, graceMs)
    )
    abortGraceTimers.set(callId, timer)
    updateRef()
  }

  function sendCall(
    message: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal; abortGraceMs?: number; enforceAbortGrace?: boolean }
  ): Promise<any> {
    if (closed || stopping || !child.connected) {
      return Promise.reject(Object.assign(new Error('插件工作进程不可用'), { code: 'PLUGIN_WORKER_UNAVAILABLE' }))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('操作已取消'))
    }
    const callId = ++callSeq
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const triggerCancel = (err: Error, hungReason: string) => {
        if (!closed && child.connected) {
          try {
            child.send({ type: 'abort', callId })
          } catch {}
        }
        const entry = pending.get(callId)
        if (!entry) return
        pending.delete(callId)
        entry.cleanup?.()
        if (options?.enforceAbortGrace) {
          armAbortGrace(callId, options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS, hungReason)
        }
        updateRef()
        reject(err)
      }
      const onAbort = () => {
        const err =
          options?.signal?.reason instanceof Error
            ? options.signal.reason
            : Object.assign(new Error('操作已取消'), { code: 'PLUGIN_ABORTED' })
        triggerCancel(err, '插件调用忽略取消信号并挂死，已强制回收工作进程')
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        options?.signal?.removeEventListener('abort', onAbort)
      }
      if (options?.timeoutMs) {
        timer = setTimeout(() => {
          const err = Object.assign(new Error(options.enforceAbortGrace ? '插件调用超时' : '插件生命周期超时'), {
            status: 504,
            code: 'PLUGIN_TIMEOUT'
          })
          triggerCancel(err, '插件调用超时且未在宽限期内退出，已强制回收工作进程')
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
    async invoke(kind, key, payload, signal, options) {
      await ready
      return sendCall(
        { type: 'invoke', kind, key, payload },
        {
          signal,
          timeoutMs: options?.timeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS,
          abortGraceMs: options?.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
          enforceAbortGrace: true
        }
      )
    },
    publishEvent(key, event) {
      if (closed || stopping || !child.connected) return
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
    onExit(handler) {
      exitHandler = handler
    },
    async stop() {
      if (closed) return
      stopping = true
      hasActiveAdapters = false
      clearAbortGrace()
      child.ref()
      try {
        if (child.connected) {
          // Send deactivate directly (bypassing stopping guard on sendCall)
          await new Promise<void>(resolve => {
            const callId = ++callSeq
            const timer = setTimeout(() => {
              pending.delete(callId)
              resolve()
            }, 2000)
            pending.set(callId, {
              resolve: () => {
                clearTimeout(timer)
                resolve()
              },
              reject: () => {
                clearTimeout(timer)
                resolve()
              }
            })
            try {
              child.send({ type: 'deactivate', callId })
            } catch {
              clearTimeout(timer)
              pending.delete(callId)
              resolve()
            }
          })
        }
      } finally {
        failAllPending('插件已停用', 'PLUGIN_STOPPED')
        if (!closed) {
          child.ref()
          try {
            child.disconnect()
          } catch {}
          let timer1: ReturnType<typeof setTimeout> | undefined
          const settled = await Promise.race([
            exited.then(() => true),
            new Promise<boolean>(resolve => {
              timer1 = setTimeout(() => resolve(false), 1200)
            })
          ])
          if (timer1) clearTimeout(timer1)
          if (!settled && !closed) {
            killProcessTree(child)
            let timer2: ReturnType<typeof setTimeout> | undefined
            await Promise.race([
              exited,
              new Promise<void>(resolve => {
                timer2 = setTimeout(resolve, 1200)
              })
            ])
            if (timer2) clearTimeout(timer2)
          }
        }
      }
    }
  }
}
