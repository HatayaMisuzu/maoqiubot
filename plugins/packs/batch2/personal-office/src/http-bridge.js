/**
 * Adapter for an already authenticated, fixed-origin office bridge.
 * No URL, headers, credentials, or operation endpoint are selected by model data.
 * A future host integration must supply destination authorization and OAuth.
 */
export function createHttpOfficeAdapter({ baseUrl, accountId, authorize, fetchImpl = fetch, timeoutMs = 10_000 }) {
  const base = new URL(baseUrl)
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('bridge URL is invalid')
  if (base.protocol === 'http:' && base.hostname !== '127.0.0.1' && base.hostname !== 'localhost' && base.hostname !== '[::1]') throw new Error('bridge must use HTTPS')
  if (typeof authorize !== 'function' || !authorize(base)) throw new Error('bridge origin is not authorized')
  if (typeof accountId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(accountId)) throw new Error('account id is invalid')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('bridge timeout is invalid')
  const endpoint = new URL(`${base.pathname.replace(/\/$/, '')}/accounts/${encodeURIComponent(accountId)}/operation`, base.origin)
  return Object.freeze({
    async execute({ operation, payload, signal }) {
      if (!authorize(new URL(endpoint))) throw new Error('bridge destination authorization has been revoked')
      const controller = new AbortController()
      const abort = () => controller.abort(signal?.reason ?? new Error('operation cancelled'))
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      const timer = setTimeout(() => controller.abort(new Error('office bridge timed out')), timeoutMs)
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST', redirect: 'manual', signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operation, payload })
        })
        if (!response.ok) {
          await response.body?.cancel()
          throw new Error(`office bridge returned HTTP ${response.status}`)
        }
        const reader = response.body?.getReader()
        if (!reader) throw new Error('office bridge returned an empty body')
        const chunks = []
        let bytes = 0
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > 256 * 1024) { await reader.cancel(); throw new Error('office bridge response exceeds 256 KiB') }
          chunks.push(value)
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
    }
  })
}
