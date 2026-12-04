import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const types = ['tool.finished', 'task.communication', 'task.delivery']
let disposers = []
let stopRelay
let active = false

// This adapter forwards only metadata already supplied by the SDK. It does not
// create watchers, inspect files, make network requests, or start a scheduler.
export function activate(ctx) {
  if (active) throw new Error('watch-notify is already active')
  if (!ctx.registerEventAdapter || !ctx.registerConditionChecker) throw new Error('This host does not expose SDK v1 event/checker extensions.')
  const selected = ctx.config.forwardedTypes ?? []
  if (!Array.isArray(selected) || selected.some(type => !types.includes(type))) throw new Error('Invalid forwardedTypes configuration.')
  mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 })
  const statePath = join(ctx.dataDir, 'host-events.json')
  let records = []
  if (existsSync(statePath)) {
    const bytes = readFileSync(statePath)
    if (bytes.length > 256 * 1024) throw new Error('Host event checkpoint exceeds its limit.')
    records = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(records) || records.length > 128 || records.some(record => !record || !types.includes(record.type) ||
      typeof record.eventId !== 'string' || typeof record.threadId !== 'string' ||
      (record.projectId !== null && typeof record.projectId !== 'string'))) throw new Error('Invalid host event checkpoint.')
  }
  const selectedSet = new Set(selected)
  let emit
  let stopped = false
  const pendingDisposers = []
  const stop = () => { emit = undefined; stopped = true }
  const persist = () => {
    writeFileSync(`${statePath}.tmp`, JSON.stringify(records), { mode: 0o600 })
    renameSync(`${statePath}.tmp`, statePath)
  }
  try {
    pendingDisposers.push(ctx.registerConditionChecker({
      id: 'host_event', name: 'Host metadata event',
      description: 'Check selected SDK event metadata in the current thread and project; performs no polling.',
      async check({ args, projectId, threadId, signal }) {
        signal?.throwIfAborted()
        if (!types.includes(args.type)) throw new Error('args.type must name a supported SDK event.')
        const record = [...records].reverse().find(record => selectedSet.has(record.type) && record.type === args.type &&
          record.projectId === projectId && record.threadId === threadId)
        if (!record || record.eventId === args.afterEventId) return { matched: false, summary: 'No new selected host event in this scope.' }
        return { matched: true, summary: `Observed ${record.type} metadata.`, digest: record.eventId,
          evidence: { type: record.type, eventId: record.eventId, observedAt: record.observedAt } }
      }
    }))
    pendingDisposers.push(ctx.registerEventAdapter({
      id: 'host_events', name: 'Selected SDK metadata events', eventTypes: ['watch.host_event'],
      start(callback) { if (!stopped) emit = callback },
      stop() { emit = undefined; stopped = true }
    }))
    for (const type of selectedSet) pendingDisposers.push(ctx.on(type, event => {
      if (stopped) return
      const eventId = createHash('sha256').update(JSON.stringify([event.type, event.threadId, event.messageId, event.projectId, event.name, event.ok])).digest('hex')
      if (records.some(record => record.eventId === eventId)) return
      const record = { type: event.type, eventId, threadId: event.threadId, projectId: event.projectId, observedAt: new Date().toISOString() }
      records.push(record)
      records = records.slice(-128)
      persist()
      emit?.({ type: 'watch.host_event', eventId, projectId: event.projectId,
        summary: `Observed ${event.type} metadata.`, data: { sourceType: event.type, threadId: event.threadId } })
    }))
  } catch (error) {
    stop()
    for (const dispose of pendingDisposers.reverse()) {
      try { dispose() } catch {}
    }
    throw error
  }
  disposers = pendingDisposers
  stopRelay = stop
  active = true
}

export function deactivate() {
  stopRelay?.()
  stopRelay = undefined
  active = false
  const errors = []
  for (const dispose of disposers.splice(0).reverse()) {
    try { dispose() } catch (error) { errors.push(error) }
  }
  if (errors.length) throw new AggregateError(errors, 'watch-notify cleanup failed')
}

export async function test(config, _input, signal) {
  signal.throwIfAborted()
  return { forwardedTypes: config.forwardedTypes ?? [], mode: 'metadata-only', polling: false }
}
