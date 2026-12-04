import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const entryUrl = new URL('../src/host-events.js', import.meta.url).href

function directory() {
  return mkdtempSync(join(tmpdir(), 'watch-host-events-'))
}

test('host relay defaults idle, deduplicates metadata and unregisters cleanly', async t => {
  const dir = directory()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const plugin = await import(`${entryUrl}?case=${Date.now()}`)
  const listeners = new Map()
  const registered = new Map()
  let adapter
  const context = {
    config: {}, dataDir: dir,
    registerConditionChecker(value) { registered.set('checker', value); return () => registered.delete('checker') },
    registerEventAdapter(value) { adapter = value; registered.set('adapter', value); return () => registered.delete('adapter') },
    on(type, callback) { listeners.set(type, callback); return () => listeners.delete(type) }
  }
  plugin.activate(context)
  assert.deepEqual([...listeners.keys()], [])
  assert.throws(() => plugin.activate(context), /already active/)
  adapter.start(() => assert.fail('no event should be emitted while unsubscribed'))
  plugin.deactivate()
  assert.deepEqual([...registered.keys()], [])

  context.config.forwardedTypes = ['task.delivery']
  plugin.activate(context)
  adapter = registered.get('adapter')
  const emitted = []
  adapter.start(event => emitted.push(event))
  const event = { type: 'task.delivery', threadId: 'thread-1', messageId: 'message-1', projectId: 'project-1', ok: true }
  listeners.get('task.delivery')(event)
  const first = await registered.get('checker').check({ args: { type: 'task.delivery' }, projectId: 'project-1', threadId: 'thread-1' })
  assert.equal(first.matched, true)
  assert.equal(first.evidence.eventId.length, 64)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].projectId, 'project-1')
  listeners.get('task.delivery')(event)
  assert.equal(emitted.length, 1)
  plugin.deactivate()
  assert.deepEqual([...registered.keys()], [])
  assert.deepEqual([...listeners.keys()], [])

  const reloaded = await import(`${entryUrl}?case=${Date.now() + 1}`)
  reloaded.activate(context)
  adapter = registered.get('adapter')
  adapter.start(event => emitted.push(event))
  listeners.get('task.delivery')(event)
  assert.equal(emitted.length, 1)
  reloaded.deactivate()
})

test('partial host registration failure releases previously registered contributions', async t => {
  const dir = directory()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const plugin = await import(`${entryUrl}?case=${Date.now()}`)
  let checkerActive = false
  const context = {
    config: {}, dataDir: dir,
    registerConditionChecker() { checkerActive = true; return () => { checkerActive = false } },
    registerEventAdapter() { throw new Error('host rejected adapter') },
    on() { throw new Error('must not register listeners') }
  }
  assert.throws(() => plugin.activate(context), /host rejected adapter/)
  assert.equal(checkerActive, false)
  plugin.deactivate()
})
