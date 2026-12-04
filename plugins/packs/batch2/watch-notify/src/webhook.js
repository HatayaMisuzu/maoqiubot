function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

/**
 * Build a notification callback for one explicitly authorized endpoint.
 * No credentials or arbitrary headers are accepted. Redirects are never followed.
 * @param {string} endpoint
 * @param {{authorize:(url:URL)=>boolean, timeoutMs?:number, fetchImpl?:typeof fetch}} options
 */
export function webhookNotifier(endpoint, { authorize, timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const target = new URL(endpoint)
  if (target.username || target.password || target.hash) throw new Error('webhook URL must not contain credentials or a fragment')
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && isLoopback(target.hostname))) {
    throw new Error('webhook must use HTTPS; HTTP is allowed only for loopback testing')
  }
  const targetUrl = target.href
  if (typeof authorize !== 'function' || !authorize(new URL(targetUrl))) throw new Error('webhook endpoint is not authorized')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new RangeError('timeoutMs must be 100..30000')

  return async function notify(event, { signal } = {}) {
    if (!authorize(new URL(targetUrl))) throw new Error('webhook endpoint authorization has been revoked')
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason ?? new Error('notification cancelled'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const timer = setTimeout(() => controller.abort(new Error('webhook timed out')), timeoutMs)
    try {
      const response = await fetchImpl(targetUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          eventId: String(event.eventId).slice(0, 160),
          sourceId: String(event.sourceId).slice(0, 80),
          summary: String(event.summary).slice(0, 500),
          observedAt: String(event.observedAt).slice(0, 40)
        })
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`webhook returned HTTP ${response.status}`)
      return { acknowledged: true, status: response.status }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }
}
