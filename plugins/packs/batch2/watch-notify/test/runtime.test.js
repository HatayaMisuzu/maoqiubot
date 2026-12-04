import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:http'
import { watchFileSource } from '../src/file-source.js'
import { createWatchRuntime } from '../src/runtime.js'
import { webhookNotifier } from '../src/webhook.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'watch-notify-'))
}

async function until(check, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await delay(10)
  }
  assert.fail('condition did not become true before timeout')
}

test('file changes are demand driven, debounced, and stopped when the subscription is revoked', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'authorized')
  mkdirSync(root)
  const file = join(root, 'notes.txt')
  writeFileSync(file, 'baseline')
  const rawSource = watchFileSource(file, { root })
  let starts = 0
  const source = { identity: rawSource.identity, start(...args) { starts++; return rawSource.start(...args) } }
  const runtime = createWatchRuntime({ statePath: join(dir, 'state', 'watch.json'), debounceMs: 80 })
  const deliveries = []
  t.after(() => runtime.close())

  assert.equal(runtime.status().activeSources, 0)
  assert.equal(starts, 0)
  const unsubscribe = await runtime.subscribe({
    id: 'local-file', sourceId: 'notes', source,
    notify: async event => deliveries.push(event)
  })
  assert.equal(starts, 1)
  assert.equal(runtime.status().activeSources, 1)

  writeFileSync(file, 'first update')
  await delay(15)
  writeFileSync(file, 'second update')
  await until(() => deliveries.length === 1)
  await delay(160)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].summary, 'A watched file changed.')
  assert.equal(JSON.stringify(deliveries[0]).includes(file), false)

  await unsubscribe()
  assert.equal(runtime.status().activeSources, 0)
  writeFileSync(file, 'after revoke')
  await delay(180)
  assert.equal(deliveries.length, 1)
  await runtime.close()
})

test('webhook receipt survives restart, retries after backoff, and sends no credentials', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'authorized')
  mkdirSync(root)
  const file = join(root, 'watched.txt')
  writeFileSync(file, 'baseline')
  const received = []
  let requests = 0
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      requests++
      received.push({ body, authorization: req.headers.authorization, cookie: req.headers.cookie })
      res.writeHead(requests === 1 ? 503 : 204)
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const endpoint = `http://127.0.0.1:${server.address().port}/events`
  const notify = webhookNotifier(endpoint, {
    authorize: url => url.hostname === '127.0.0.1' && url.pathname === '/events',
    timeoutMs: 2000
  })
  const statePath = join(dir, 'state', 'watch.json')
  const source1 = watchFileSource(file, { root })
  const first = createWatchRuntime({ statePath, debounceMs: 20, retryDelaysMs: [1000], maxAttempts: 3 })
  await first.subscribe({ id: 'webhook', sourceId: 'file', source: source1, notify })
  writeFileSync(file, 'updated')
  await until(() => requests === 1)
  await delay(60)
  assert.equal(requests, 1, 'retry should respect its backoff')
  await first.close()

  const persisted = readFileSync(statePath, 'utf8')
  assert.equal(persisted.includes(endpoint), false)
  assert.equal(persisted.includes('Authorization'), false)
  assert.equal(received[0].authorization, undefined)
  assert.equal(received[0].cookie, undefined)
  assert.equal(received[0].body.includes('secret'), false)

  const second = createWatchRuntime({ statePath, debounceMs: 20, retryDelaysMs: [1000], maxAttempts: 3 })
  t.after(() => second.close())
  await second.subscribe({ id: 'webhook', sourceId: 'file', source: watchFileSource(file, { root }), notify })
  await until(() => requests === 2)
  await until(() => second.status().pendingNotifications === 0)
  assert.equal(received[1].authorization, undefined)
  assert.equal(received[1].cookie, undefined)
  assert.equal(second.status().failedNotifications, 0)
  await second.close()
})

test('authorization and webhook URL validation reject unapproved destinations and embedded credentials', () => {
  assert.throws(() => webhookNotifier('https://user:pass@example.org/hook', { authorize: () => true }), /credentials/)
  assert.throws(() => webhookNotifier('https://example.org/hook', { authorize: () => false }), /not authorized/)
  assert.throws(() => webhookNotifier('http://example.org/hook', { authorize: () => true }), /HTTPS/)
})

test('watch source rejects symlink escapes from the explicitly authorized root', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'authorized')
  const outside = join(dir, 'private')
  mkdirSync(root)
  mkdirSync(outside)
  writeFileSync(join(outside, 'private.txt'), 'private')
  const link = join(root, 'linked')
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => watchFileSource(join(link, 'private.txt'), { root }), /outside the authorized root/)
})

test('restored outbox state rejects malformed receipt scopes before starting', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'state.json')
  writeFileSync(statePath, JSON.stringify({
    version: 1, seen: [],
    outbox: [{ sourceId: 'file', eventId: 'event', summary: 'changed', observedAt: new Date().toISOString(),
      recipients: ['authorized'], receipts: { unauthorized: { attempts: 0 } } }]
  }))
  assert.throws(() => createWatchRuntime({ statePath }), /format is invalid/)
})

test('concurrent subscriptions share startup, and failed startup leaves no active subscription', async () => {
  const dir = tempDir()
  try {
    let starts = 0
    let releaseStart
    const source = {
      identity: 'shared-source',
      start: () => { starts++; return new Promise(resolve => { releaseStart = () => resolve(() => {}) }) }
    }
    const runtime = createWatchRuntime({ statePath: join(dir, 'shared.json') })
    const firstPromise = runtime.subscribe({ id: 'one', sourceId: 'shared', source, notify: async () => {} })
    const secondPromise = runtime.subscribe({ id: 'two', sourceId: 'shared', source, notify: async () => {} })
    await until(() => typeof releaseStart === 'function')
    assert.equal(starts, 1)
    releaseStart()
    const [stopFirst, stopSecond] = await Promise.all([firstPromise, secondPromise])
    assert.equal(runtime.status().activeSubscriptions, 2)
    await stopFirst()
    await stopSecond()
    await runtime.close()

    let attempts = 0
    const failing = { identity: 'failing', start: async () => { attempts++; throw new Error('start failed') } }
    const failedRuntime = createWatchRuntime({ statePath: join(dir, 'failed.json') })
    await assert.rejects(failedRuntime.subscribe({ id: 'bad', sourceId: 'bad', source: failing, notify: async () => {} }), /start failed/)
    assert.deepEqual(failedRuntime.status().activeSources, 0)
    assert.deepEqual(failedRuntime.status().activeSubscriptions, 0)
    await failedRuntime.close()
    assert.equal(attempts, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('revoked webhook grants are checked again before each send', async () => {
  let allowed = true
  const notify = webhookNotifier('https://example.org/hook', { authorize: () => allowed })
  allowed = false
  await assert.rejects(notify({ eventId: 'event', sourceId: 'file', summary: 'changed', observedAt: new Date().toISOString() }), /revoked/)
})

test('authorization callbacks cannot mutate the configured webhook destination', async t => {
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    req.resume()
    req.on('end', () => { res.writeHead(204); res.end() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const endpoint = `http://127.0.0.1:${server.address().port}/events`
  const notifier = webhookNotifier(endpoint, { authorize: url => { url.pathname = '/other-target'; return true } })
  await notifier({ eventId: 'event', sourceId: 'file', summary: 'changed', observedAt: new Date().toISOString() })
  assert.deepEqual(requests, ['/events'])
})

test('failed receipts remain visible and explicit retry recovers through a real HTTP receipt', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'authorized')
  mkdirSync(root)
  const file = join(root, 'watched.txt')
  writeFileSync(file, 'baseline')
  let healthy = false
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => { res.writeHead(healthy ? 204 : 503); res.end() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const statePath = join(dir, 'state.json')
  const runtime = createWatchRuntime({ statePath, debounceMs: 10, maxAttempts: 1 })
  t.after(() => runtime.close())
  await runtime.subscribe({ id: 'receipt', sourceId: 'file', source: watchFileSource(file, { root }),
    notify: webhookNotifier(`http://127.0.0.1:${server.address().port}/events`, { authorize: () => true }) })
  writeFileSync(file, 'trigger')
  await until(() => runtime.status().failedNotifications === 1)
  assert.equal(runtime.status().pendingNotifications, 1)
  const eventId = JSON.parse(readFileSync(statePath, 'utf8')).outbox[0].eventId
  healthy = true
  assert.equal(runtime.retry(eventId), true)
  await until(() => runtime.status().pendingNotifications === 0)
  await runtime.close()
})

test('an unresponsive real webhook request is cancelled when its subscription is revoked', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'authorized')
  mkdirSync(root)
  const file = join(root, 'watched.txt')
  writeFileSync(file, 'baseline')
  let requestSeen
  let requestAborted
  const seen = new Promise(resolve => { requestSeen = resolve })
  const aborted = new Promise(resolve => { requestAborted = resolve })
  const server = createServer(req => {
    requestSeen()
    req.on('aborted', requestAborted)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const notifier = webhookNotifier(`http://127.0.0.1:${server.address().port}/pending`, {
    authorize: url => url.hostname === '127.0.0.1', timeoutMs: 5000
  })
  const runtime = createWatchRuntime({ statePath: join(dir, 'state', 'watch.json'), debounceMs: 10 })
  t.after(() => runtime.close())
  const unsubscribe = await runtime.subscribe({
    id: 'cancel-me', sourceId: 'file', source: watchFileSource(file, { root }), notify: notifier
  })
  writeFileSync(file, 'trigger')
  await seen
  await unsubscribe()
  await aborted
  assert.equal(runtime.status().activeSources, 0)
  await runtime.close()
})
