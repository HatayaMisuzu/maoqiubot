import { createHash } from 'node:crypto'

const operations = Object.freeze({
  'mail.search': { write: false },
  'mail.read': { write: false },
  'mail.draft': { write: false },
  'mail.classify': { write: true },
  'mail.send': { write: true },
  'mail.delete': { write: true },
  'calendar.query': { write: false },
  'calendar.create': { write: true },
  'calendar.update': { write: true },
  'calendar.delete': { write: true },
  'tasks.query': { write: false },
  'tasks.update': { write: true },
  'contacts.query': { write: false },
  'contacts.update': { write: true },
  'notes.query': { write: false },
  'notes.update': { write: true }
})

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
}

function payloadCopy(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('payload must be an object')
  const encoded = JSON.stringify(payload)
  if (Buffer.byteLength(encoded) > 128 * 1024) throw new Error('payload exceeds 128 KiB')
  return JSON.parse(encoded)
}

export function requestDigest(accountId, operation, payload) {
  return createHash('sha256').update(stable({ accountId, operation, payload })).digest('hex')
}

/**
 * A standalone account boundary. It is not a MaoQiu credential service.
 * The caller must supply already authenticated, trusted account adapters.
 */
export function createOfficeHub() {
  const accounts = new Map()
  const usedApprovals = new Map()
  let closed = false

  function registerAccount({ id, adapter, allowedOperations = ['mail.search', 'mail.read', 'mail.draft', 'calendar.query', 'tasks.query', 'contacts.query', 'notes.query'] }) {
    if (closed) throw new Error('office hub is closed')
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new TypeError('account id is invalid')
    if (accounts.has(id)) throw new Error('account is already registered')
    if (!adapter || typeof adapter.execute !== 'function') throw new TypeError('account adapter.execute is required')
    if (!Array.isArray(allowedOperations) || allowedOperations.some(operation => !operations[operation])) throw new TypeError('unknown allowed operation')
    const account = { adapter, allowed: new Set(allowedOperations), controller: new AbortController(), inFlight: new Set(), active: true }
    accounts.set(id, account)
    return async () => {
      if (!account.active) return
      account.active = false
      accounts.delete(id)
      account.controller.abort(new Error('account authorization revoked'))
      await Promise.allSettled(account.inFlight)
      try {
        await adapter.close?.()
      } catch {
        throw new Error('account adapter close failed')
      }
    }
  }

  async function execute({ accountId, operation, payload = {}, authorization, signal }) {
    if (closed) throw new Error('office hub is closed')
    const account = accounts.get(accountId)
    if (!account?.active) throw new Error('account is not authorized')
    if (!operations[operation] || !account.allowed.has(operation)) throw new Error('operation is not authorized for this account')
    if (signal?.aborted) throw signal.reason ?? new Error('operation cancelled')
    const copied = payloadCopy(payload)
    const digest = requestDigest(accountId, operation, copied)
    if (operations[operation].write) {
      const now = Date.now()
      for (const [id, expiresAt] of usedApprovals) if (expiresAt <= now) usedApprovals.delete(id)
      if (!authorization || authorization.accountId !== accountId || authorization.operation !== operation ||
        authorization.digest !== digest || typeof authorization.id !== 'string' || !authorization.id ||
        authorization.id.length > 160 || !/^[a-f0-9]{64}$/.test(authorization.digest) ||
        !Number.isFinite(authorization.expiresAt) || authorization.expiresAt <= now || authorization.expiresAt > now + 5 * 60_000 ||
        usedApprovals.has(authorization.id)) throw new Error('a matching, fresh, single-use write authorization is required')
      usedApprovals.set(authorization.id, authorization.expiresAt)
    }
    const controller = new AbortController()
    const cancelled = () => controller.abort(signal?.reason ?? new Error('operation cancelled'))
    const revoked = () => controller.abort(new Error('account authorization revoked'))
    signal?.addEventListener('abort', cancelled, { once: true })
    account.controller.signal.addEventListener('abort', revoked, { once: true })
    const task = (async () => {
      if (controller.signal.aborted || !account.active) throw new Error('account authorization revoked')
      try {
        const result = await account.adapter.execute({ operation, payload: copied, signal: controller.signal })
        if (controller.signal.aborted || !account.active) throw new Error('operation cancelled or account authorization revoked')
        const encoded = JSON.stringify(result)
        if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > 256 * 1024) throw new Error('account result exceeds 256 KiB or is invalid')
        return JSON.parse(encoded)
      } catch (error) {
        if (controller.signal.aborted || !account.active) throw new Error('operation cancelled or account authorization revoked')
        // Third party exception strings may contain credentials or private URLs.
        throw new Error('account adapter operation failed', { cause: undefined })
      }
    })()
    account.inFlight.add(task)
    try { return await task } finally {
      account.inFlight.delete(task)
      signal?.removeEventListener('abort', cancelled)
      account.controller.signal.removeEventListener('abort', revoked)
    }
  }

  async function close() {
    if (closed) return
    closed = true
    const pending = []
    for (const account of accounts.values()) {
      account.active = false
      account.controller.abort(new Error('office hub closed'))
      pending.push(...account.inFlight)
    }
    await Promise.allSettled(pending)
    const results = await Promise.allSettled([...accounts.values()].map(account =>
      Promise.resolve().then(() => account.adapter.close?.())))
    accounts.clear()
    usedApprovals.clear()
    if (results.some(result => result.status === 'rejected'))
      throw new Error('one or more account adapters failed to close')
  }

  return Object.freeze({ registerAccount, execute, close, accountIds: () => [...accounts.keys()] })
}

function zonedTimestamp(value) {
  if (typeof value !== 'string') return false
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(value)
  if (!parts) return false
  const y = Number(parts[1])
  const m = Number(parts[2])
  const d = Number(parts[3])
  const calendar = new Date(0)
  calendar.setUTCFullYear(y, m, 0)
  return m >= 1 && m <= 12 && d >= 1 && d <= calendar.getUTCDate() &&
    Number(parts[4]) <= 23 && Number(parts[5]) <= 59 && Number(parts[6]) <= 59 &&
    (parts[9] === undefined || Number(parts[9]) <= 23 && Number(parts[10]) <= 59)
}

/** Query-only conflict check: explicit-zone timestamps and half-open intervals. */
export function findCalendarConflicts(events, proposed) {
  if (!zonedTimestamp(proposed?.start) || !zonedTimestamp(proposed?.end))
    throw new Error('proposed event timestamps must be valid ISO timestamps with an explicit timezone')
  const start = Date.parse(proposed.start)
  const end = Date.parse(proposed.end)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('proposed event interval is invalid')
  return events.filter(event => {
    if (!zonedTimestamp(event?.start) || !zonedTimestamp(event?.end))
      throw new Error('calendar event timestamps must be valid ISO timestamps with an explicit timezone')
    const otherStart = Date.parse(event.start)
    const otherEnd = Date.parse(event.end)
    if (!Number.isFinite(otherStart) || !Number.isFinite(otherEnd) || otherEnd <= otherStart) throw new Error('calendar event interval is invalid')
    return otherStart < end && otherEnd > start
  })
}
