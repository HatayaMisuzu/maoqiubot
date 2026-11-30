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
        else reject(Object.assign(new Error(`${signal.reason?.message ?? '后台轮次已中止'}；外部操作尚未确认结束，请核对实际状态`), { uncertain: true }))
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
