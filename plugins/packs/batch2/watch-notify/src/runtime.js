import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const MAX_STATE_BYTES = 512 * 1024
const MAX_OUTBOX = 256
const MAX_SEEN = 512

function validState(value) {
  return value && value.version === 1 && Array.isArray(value.seen) && value.seen.length <= MAX_SEEN &&
    value.seen.every(key => typeof key === 'string' && key.length <= 262) &&
    Array.isArray(value.outbox) && value.outbox.length <= MAX_OUTBOX &&
    value.outbox.every(event => event && typeof event.sourceId === 'string' && event.sourceId.length > 0 && event.sourceId.length <= 100 &&
      typeof event.eventId === 'string' && event.eventId.length > 0 && event.eventId.length <= 160 &&
      typeof event.summary === 'string' && event.summary.length > 0 && event.summary.length <= 500 &&
      typeof event.observedAt === 'string' && event.observedAt.length <= 40 &&
      Array.isArray(event.recipients) && event.recipients.length > 0 && event.recipients.length <= 256 &&
      event.recipients.every(id => typeof id === 'string' && id.length > 0 && id.length <= 100) &&
      new Set(event.recipients).size === event.recipients.length &&
      event.receipts && typeof event.receipts === 'object' && !Array.isArray(event.receipts) &&
      Object.keys(event.receipts).length === event.recipients.length && event.recipients.every(id => {
        const receipt = event.receipts[id]
        return receipt && typeof receipt === 'object' && Number.isInteger(receipt.attempts) && receipt.attempts >= 0 && receipt.attempts <= 10 &&
          (receipt.done === undefined || typeof receipt.done === 'boolean') &&
          (receipt.failed === undefined || typeof receipt.failed === 'boolean') &&
          (receipt.retryAt === undefined || (Number.isFinite(receipt.retryAt) && receipt.retryAt >= 0))
      }))
}

function readState(path) {
  if (!existsSync(path)) return { version: 1, seen: [], outbox: [] }
  const contents = readFileSync(path)
  if (contents.byteLength > MAX_STATE_BYTES) throw new Error('watch state exceeds 512 KiB')
  const parsed = JSON.parse(contents.toString('utf8'))
  if (!validState(parsed)) throw new Error('watch state format is invalid')
  return parsed
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = join(dirname(path), `.${randomUUID()}.tmp`)
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
  renameSync(temp, path)
}

/**
 * A demand driven event runtime. Sources run only while at least one matching
 * subscription exists. Event payloads and notification receipts are persisted;
 * credentials, destinations, source configuration and file contents are not.
 * @param {{statePath:string, debounceMs?:number, retryDelaysMs?:number[], maxAttempts?:number, clock?:()=>number}} options
 */
export function createWatchRuntime({ statePath, debounceMs = 150, retryDelaysMs = [500, 2000, 10000], maxAttempts = 5, clock = Date.now }) {
  if (typeof statePath !== 'string' || !statePath) throw new TypeError('statePath is required')
  if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 5000) throw new RangeError('debounceMs must be 0..5000')
  if (!Array.isArray(retryDelaysMs) || retryDelaysMs.some(n => !Number.isInteger(n) || n < 0 || n > 3_600_000)) {
    throw new TypeError('retryDelaysMs must contain bounded integer delays')
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new RangeError('maxAttempts must be 1..10')

  const state = readState(statePath)
  const sources = new Map()
  const subscribers = new Map()
  const debounceTimers = new Map()
  let closed = false
  let drainTimer
  let draining
  let lastError = null

  const persist = () => saveState(statePath, state)
  const seenKey = (sourceId, eventId) => `${sourceId}\0${eventId}`
  const hasSeen = (sourceId, eventId) => state.seen.includes(seenKey(sourceId, eventId))

  function scheduleDrain() {
    if (closed || drainTimer || draining) return
    let earliest = Infinity
    for (const event of state.outbox) {
      for (const id of event.recipients) {
        const receipt = event.receipts[id]
        if (receipt?.done || receipt?.failed || !subscribers.has(id)) continue
        earliest = Math.min(earliest, receipt?.retryAt ?? clock())
      }
    }
    if (!Number.isFinite(earliest)) return
    drainTimer = setTimeout(() => {
      drainTimer = undefined
      void drainOutbox().catch(error => { lastError = `OUTBOX_STATE_FAILED: ${error.message}` })
    }, Math.max(0, earliest - clock()))
  }

  async function drainOutbox() {
    if (closed || draining) return
    draining = (async () => {
      let changed = false
      for (const event of [...state.outbox]) {
        for (const id of event.recipients) {
          const receipt = event.receipts[id] ?? (event.receipts[id] = { attempts: 0 })
          const subscriber = subscribers.get(id)
          if (!subscriber || receipt.done || receipt.failed || (receipt.retryAt ?? 0) > clock()) continue
          try {
            await subscriber.notify(Object.freeze({
              eventId: event.eventId, sourceId: event.sourceId, summary: event.summary, observedAt: event.observedAt
            }), { signal: subscriber.signal })
            receipt.done = true
            delete receipt.retryAt
            changed = true
          } catch {
            receipt.attempts += 1
            if (receipt.attempts >= maxAttempts) receipt.failed = true
            else {
              const index = Math.min(receipt.attempts - 1, retryDelaysMs.length - 1)
              receipt.retryAt = clock() + (retryDelaysMs[index] ?? 0)
            }
            changed = true
          }
          if (changed) {
            try { persist(); lastError = null }
            catch (error) { lastError = `OUTBOX_STATE_FAILED: ${error.message}` }
          }
        }
      }
      const previousLength = state.outbox.length
      state.outbox = state.outbox.filter(event => event.recipients.some(id => !event.receipts[id]?.done))
      if (state.outbox.length !== previousLength) {
        try { persist(); lastError = null }
        catch (error) { lastError = `OUTBOX_STATE_FAILED: ${error.message}` }
      }
    })()
    try { await draining } finally { draining = undefined; scheduleDrain() }
  }

  function flush(sourceId, event) {
    debounceTimers.delete(sourceId)
    if (closed || hasSeen(sourceId, event.eventId)) return
    const active = sources.get(sourceId)
    const recipients = active ? [...active.subscribers] : []
    if (recipients.length && state.outbox.length >= MAX_OUTBOX) {
      lastError = 'OUTBOX_FULL: delivery state requires operator attention before more events can be retained'
      return
    }
    state.seen.push(seenKey(sourceId, event.eventId))
    if (state.seen.length > MAX_SEEN) state.seen.splice(0, state.seen.length - MAX_SEEN)
    if (recipients.length) {
      state.outbox.push({
        sourceId, eventId: event.eventId, summary: event.summary, observedAt: new Date(clock()).toISOString(),
        recipients, receipts: Object.fromEntries(recipients.map(id => [id, { attempts: 0 }]))
      })
    }
    try { persist(); lastError = null }
    catch (error) {
      state.seen.pop()
      if (recipients.length) state.outbox.pop()
      lastError = `STATE_WRITE_FAILED: ${error.message}`
      return
    }
    void drainOutbox().catch(error => { lastError = `OUTBOX_STATE_FAILED: ${error.message}` })
  }

  function accept(sourceId, event) {
    if (closed || !event || typeof event.eventId !== 'string' || !event.eventId || event.eventId.length > 160 ||
      typeof event.summary !== 'string' || !event.summary.trim()) return
    const current = debounceTimers.get(sourceId)
    if (current?.event.eventId === event.eventId || hasSeen(sourceId, event.eventId)) return
    if (current) clearTimeout(current.timer)
    const safeEvent = { eventId: event.eventId, summary: event.summary.slice(0, 500) }
    const timer = setTimeout(() => flush(sourceId, safeEvent), debounceMs)
    debounceTimers.set(sourceId, { event: safeEvent, timer })
  }

  async function subscribe({ id, sourceId, source, notify }) {
    if (closed) throw new Error('watch runtime is closed')
    if (typeof id !== 'string' || !id || id.length > 100 || typeof sourceId !== 'string' || !sourceId || sourceId.length > 100) {
      throw new TypeError('subscription id and sourceId are required')
    }
    if (!source || typeof source.identity !== 'string' || !source.identity || source.identity.length > 200 ||
      typeof source.start !== 'function' || typeof notify !== 'function') throw new TypeError('source.identity, source.start and notify are required')
    if (subscribers.has(id)) throw new Error('subscription id is already active')
    let active = sources.get(sourceId)
    if (active && active.identity !== source.identity) throw new Error('sourceId is already bound to a different source')
    const controller = new AbortController()
    const subscription = { id, sourceId, notify, controller, signal: controller.signal }
    subscribers.set(id, subscription)
    if (!active) {
      active = { identity: source.identity, source, subscribers: new Set(), controller: new AbortController(), stop: undefined }
      active.stopSource = () => {
        if (!active.stop || active.stopPromise) return active.stopPromise
        active.stopPromise = Promise.resolve().then(() => active.stop())
        return active.stopPromise
      }
      sources.set(sourceId, active)
      active.starting = (async () => {
        try {
          const stop = await source.start(event => accept(sourceId, event), active.controller.signal)
          if (typeof stop === 'function') active.stop = stop
          if (active.controller.signal.aborted) await active.stopSource()
        } catch (error) {
          if (sources.get(sourceId) === active) sources.delete(sourceId)
          active.controller.abort(error)
          for (const subscriberId of active.subscribers) {
            const failedSubscriber = subscribers.get(subscriberId)
            failedSubscriber?.controller.abort(error)
            subscribers.delete(subscriberId)
          }
          throw error
        }
      })()
    }
    active.subscribers.add(id)
    try {
      await active.starting
    } catch (error) {
      throw error
    }
    void drainOutbox().catch(error => { lastError = `OUTBOX_STATE_FAILED: ${error.message}` })
    let done = false
    return async () => {
      if (done) return
      done = true
      subscribers.delete(id)
      subscription.controller.abort(new Error('subscription stopped'))
      const current = sources.get(sourceId)
      current?.subscribers.delete(id)
      if (current && current.subscribers.size === 0) {
        sources.delete(sourceId)
        current.controller.abort(new Error('last subscription stopped'))
        await current.stopSource?.()
      }
    }
  }

  async function close() {
    if (closed) return
    closed = true
    if (drainTimer) clearTimeout(drainTimer)
    for (const { timer } of debounceTimers.values()) clearTimeout(timer)
    debounceTimers.clear()
    for (const subscriber of subscribers.values()) subscriber.controller.abort(new Error('runtime closed'))
    const activeSources = [...sources.values()]
    for (const active of activeSources) active.controller.abort(new Error('runtime closed'))
    await Promise.allSettled(activeSources.map(active => active.starting))
    const stopResults = await Promise.allSettled(activeSources.map(active => active.stopSource?.()))
    sources.clear()
    subscribers.clear()
    await draining
    const stopFailure = stopResults.find(result => result.status === 'rejected')
    if (stopFailure) throw stopFailure.reason
  }

  function retry(eventId) {
    let found = false
    const previousReceipts = state.outbox.map(event => Object.fromEntries(
      Object.entries(event.receipts).map(([id, receipt]) => [id, { ...receipt }])
    ))
    for (const event of state.outbox) if (event.eventId === eventId) {
      for (const id of event.recipients) {
        const receipt = event.receipts[id]
        if (receipt?.failed) { receipt.failed = false; receipt.attempts = 0; delete receipt.retryAt; found = true }
      }
    }
    if (found) {
      try { persist(); lastError = null }
      catch (error) {
        state.outbox.forEach((event, index) => { event.receipts = previousReceipts[index] })
        lastError = `STATE_WRITE_FAILED: ${error.message}`
        return false
      }
      void drainOutbox().catch(error => { lastError = `OUTBOX_STATE_FAILED: ${error.message}` })
    }
    return found
  }

  function status() {
    return Object.freeze({
      activeSources: sources.size,
      activeSubscriptions: subscribers.size,
      pendingNotifications: state.outbox.length,
      failedNotifications: state.outbox.reduce((total, event) => total + event.recipients.filter(id => event.receipts[id]?.failed).length, 0),
      lastError
    })
  }

  return Object.freeze({ subscribe, close, retry, status })
}
