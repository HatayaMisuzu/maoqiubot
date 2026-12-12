import type { DatabaseSync } from 'node:sqlite'
import { inTransaction } from '../db/primitives.ts'
import { accumulateUsage, normalizeUsage, type NormalizedUsage } from '../context/budget.ts'
import { classifyToolError, isEmptyToolResult, recordToolProgress, type ExecutionProgressState } from './execution-guard.ts'
import type { toolCall } from './tools.ts'

const abortGraceMs = 200

/** Bound a non-cooperative operation while allowing a short drain for cancellation and usage. */
export function waitForTurnOperation<T>(signal: AbortSignal, operation: () => T | Promise<T>, mayHaveSideEffects = false): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      clearTimeout(grace)
      signal.removeEventListener('abort', interrupted)
    }
    const interrupted = () => {
      grace = setTimeout(() => {
        cleanup()
        if (!mayHaveSideEffects) reject(signal.reason)
        else reject(Object.assign(new Error(`${signal.reason?.message ?? '当前轮次已中止'}；外部操作尚未确认结束，请核对实际状态`), { uncertain: true }))
      }, abortGraceMs)
    }
    signal.addEventListener('abort', interrupted, { once: true })
    try {
      Promise.resolve(operation()).then(value => {
        cleanup()
        resolve(value)
      }, error => {
        cleanup()
        reject(signal.aborted ? signal.reason : error)
      })
    } catch (error) {
      cleanup()
      reject(signal.aborted ? signal.reason : error)
    }
  })
}

export function uncertainTurnError(error: unknown) {
  return error instanceof Error && 'uncertain' in error && error.uncertain === true
}

export function turnUsage(output: unknown, protocol: Parameters<typeof normalizeUsage>[1], previous: NormalizedUsage | null = null) {
  const usage = normalizeUsage((output as { usage?: unknown } | null)?.usage, protocol)
  return {
    reported: usage.reported ? usage : null,
    total: usage.reported ? accumulateUsage(previous, usage) : previous,
    unknown: !usage.reported || usage.inputTokens == null || usage.outputTokens == null || usage.totalTokens == null
  }
}

// Only call after live authorization, receipt lookup and any approval. A synchronous
// tool and its receipt commit together. Never hold SQLite open across a wait.
export async function executeTurnTool(options: {
  db: DatabaseSync
  signal: AbortSignal
  progress: ExecutionProgressState
  tool: string
  args: Record<string, unknown>
  call: ReturnType<typeof toolCall>
  check: () => void
  begin: () => void
  save: (result: any) => void
  wait?: (invoke: () => unknown) => Promise<unknown>
}) {
  const { db, signal, progress, tool, args, call, check, begin, save } = options
  check()
  if (!call.retrySafe) progress.writeRevision++
  const invoke = () => {
    progress.actualExecutions++
    return call.execute()
  }
  let result: unknown
  if (call.async) {
    inTransaction(db, begin)
    result = await (options.wait ? options.wait(invoke) : waitForTurnOperation(signal, invoke, !call.retrySafe))
    // Approved plugin switches can change their own authorization revision.
    // Preserve their committed receipt before the caller refreshes its scope.
    if (tool !== 'plugin_activate' && tool !== 'plugin_switch') check()
    signal.throwIfAborted()
    inTransaction(db, () => save(result))
  } else {
    result = inTransaction(db, () => {
      begin()
      const value = invoke()
      save(value)
      return value
    })
  }
  const emptyResult = isEmptyToolResult(tool, result)
  progress.blockedDependencies = progress.blockedDependencies.filter(item => item.tool !== tool)
  progress.consecutiveSameError = 0
  progress.lastErrorKey = undefined
  if (recordToolProgress(progress, tool, args, result, { readOnly: call.retrySafe })) {
    progress.stage = 'executing'
    progress.repeatedErrorCounts = {}
    progress.consecutiveEmptyOrReplay = 0
  } else if (emptyResult) {
    progress.consecutiveEmptyOrReplay++
  }
  return { result, emptyResult }
}

export function toolFailure(progress: ExecutionProgressState, tool: string, cause: unknown, error: string,
  executed: boolean, stateRevision?: string, at = Date.now()) {
  const classified = classifyToolError(tool, cause)
  progress.stepsWithoutProgress++
  const key = JSON.stringify([tool, classified.category, error.slice(0, 100)])
  progress.repeatedErrorCounts[key] = (progress.repeatedErrorCounts[key] ?? 0) + 1
  progress.consecutiveSameError = progress.lastErrorKey === key ? progress.consecutiveSameError + 1 : 1
  progress.lastErrorKey = key
  if (classified.category === 'unavailable_or_unconfigured' || classified.category === 'permission_denied') {
    progress.consecutiveEmptyOrReplay++
    progress.blockedDependencies = [...progress.blockedDependencies.filter(item => item.tool !== tool), {
      capability: classified.capability ?? tool, tool, reason: error, nextAction: classified.hint, category: classified.category,
      at: new Date(at).toISOString(), stateRevision, artifactsAtFailure: progress.artifactProgressCount
    }].slice(-20)
  }
  return { tool, ok: false as const, executed, replayed: false, error, errorCategory: classified.category,
    retryable: classified.retryable, hint: classified.hint }
}
