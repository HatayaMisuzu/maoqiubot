import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createOfficeHub, requestDigest, findCalendarConflicts } from '../src/office.js'
import { createHttpOfficeAdapter } from '../src/http-bridge.js'

async function localBridge(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return `http://127.0.0.1:${server.address().port}/bridge`
}

function approval(accountId, operation, payload, id = 'approval-1') {
  return { id, accountId, operation, digest: requestDigest(accountId, operation, payload), expiresAt: Date.now() + 60_000 }
}

test('real loopback bridge keeps account routes isolated and blocks writes by default', async t => {
  const routes = []
  const baseUrl = await localBridge(t, (req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      routes.push({ url: req.url, body: JSON.parse(body), auth: req.headers.authorization, cookie: req.headers.cookie })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ accountRoute: req.url, results: [] }))
    })
  })
  const hub = createOfficeHub()
  t.after(() => hub.close())
  for (const id of ['personal', 'work']) hub.registerAccount({
    id, adapter: createHttpOfficeAdapter({ baseUrl, accountId: id, authorize: url => url.hostname === '127.0.0.1' })
  })
  const result = await hub.execute({ accountId: 'work', operation: 'mail.search', payload: { folder: 'INBOX', since: '2026-12-01' } })
  assert.equal(result.accountRoute, '/bridge/accounts/work/operation')
  assert.equal(routes.length, 1)
  assert.equal(routes[0].auth, undefined)
  assert.equal(routes[0].cookie, undefined)
  await assert.rejects(hub.execute({ accountId: 'work', operation: 'mail.send', payload: {} }), /not authorized/)
  await assert.rejects(hub.execute({ accountId: 'missing', operation: 'mail.search', payload: {} }), /account is not authorized/)
  assert.equal(routes.length, 1)
})

test('writes require exact fresh single-use authorization and a real receipt', async t => {
  let writes = 0
  const baseUrl = await localBridge(t, (req, res) => {
    req.resume()
    req.on('end', () => {
      writes++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ accepted: true, receiptId: `local-${writes}` }))
    })
  })
  const hub = createOfficeHub()
  t.after(() => hub.close())
  hub.registerAccount({ id: 'mail', allowedOperations: ['mail.send'], adapter: createHttpOfficeAdapter({ baseUrl, accountId: 'mail', authorize: () => true }) })
  const payload = { to: ['recipient@example.invalid'], subject: 'test', text: 'local bridge only' }
  await assert.rejects(hub.execute({ accountId: 'mail', operation: 'mail.send', payload }), /write authorization/)
  const permission = approval('mail', 'mail.send', payload)
  await assert.rejects(hub.execute({ accountId: 'mail', operation: 'mail.send', payload: { ...payload, text: 'changed' }, authorization: permission }), /write authorization/)
  const receipt = await hub.execute({ accountId: 'mail', operation: 'mail.send', payload, authorization: permission })
  assert.deepEqual(receipt, { accepted: true, receiptId: 'local-1' })
  await assert.rejects(hub.execute({ accountId: 'mail', operation: 'mail.send', payload, authorization: permission }), /write authorization/)
  assert.equal(writes, 1)
})

test('account revocation cancels in-flight network work and denies future operations', async t => {
  let requestSeen
  let requestAborted
  const seen = new Promise(resolve => { requestSeen = resolve })
  const aborted = new Promise(resolve => { requestAborted = resolve })
  const baseUrl = await localBridge(t, req => { requestSeen(); req.on('aborted', requestAborted) })
  const hub = createOfficeHub()
  t.after(() => hub.close())
  const revoke = hub.registerAccount({ id: 'work', adapter: createHttpOfficeAdapter({ baseUrl, accountId: 'work', authorize: () => true }) })
  const pending = hub.execute({ accountId: 'work', operation: 'calendar.query', payload: {} })
  const result = assert.rejects(pending, /revoked/)
  await seen
  await revoke()
  await result
  await aborted
  await assert.rejects(hub.execute({ accountId: 'work', operation: 'calendar.query', payload: {} }), /not authorized/)
})

test('adapter error text is redacted and bridge credentials are rejected', async t => {
  const hub = createOfficeHub()
  t.after(() => hub.close())
  hub.registerAccount({ id: 'mail', adapter: { execute: async () => { throw new Error('token=PRIVATE_TEST_SECRET') } } })
  await assert.rejects(hub.execute({ accountId: 'mail', operation: 'mail.read', payload: {} }), error => {
    assert.equal(error.message, 'account adapter operation failed')
    assert.equal(String(error).includes('PRIVATE_TEST_SECRET'), false)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.throws(() => createHttpOfficeAdapter({ baseUrl: 'https://user:secret@example.org', accountId: 'mail', authorize: () => true }), /invalid/)
})

test('hub close attempts every adapter and does not expose close errors', async () => {
  const closed = []
  const hub = createOfficeHub()
  hub.registerAccount({ id: 'first', adapter: { execute: async () => ({}), close: async () => {
    closed.push('first')
    throw new Error('token=PRIVATE_CLOSE_SECRET')
  } } })
  hub.registerAccount({ id: 'second', adapter: { execute: async () => ({}), close: async () => { closed.push('second') } } })
  await assert.rejects(hub.close(), error => {
    assert.equal(error.message, 'one or more account adapters failed to close')
    assert.equal(error.cause, undefined)
    assert.equal(String(error).includes('PRIVATE_CLOSE_SECRET'), false)
    return true
  })
  assert.deepEqual(closed.sort(), ['first', 'second'])
  assert.deepEqual(hub.accountIds(), [])
  await assert.rejects(hub.execute({ accountId: 'second', operation: 'mail.read' }), /closed/)
})

test('calendar conflict checker respects adjacency, timezone offsets, and invalid intervals', () => {
  const events = [
    { id: 'overlap', start: '2026-12-04T10:00:00-05:00', end: '2026-12-04T11:00:00-05:00' },
    { id: 'adjacent', start: '2026-12-04T16:30:00Z', end: '2026-12-04T17:00:00Z' }
  ]
  const conflicts = findCalendarConflicts(events, { start: '2026-12-04T15:30:00Z', end: '2026-12-04T16:30:00Z' })
  assert.deepEqual(conflicts.map(event => event.id), ['overlap'])
  assert.throws(() => findCalendarConflicts([], {
    start: '2026-99-99T99:99:99Z', end: '2026-12-04T00:00:00Z'
  }), /valid ISO timestamps/)
  assert.throws(() => findCalendarConflicts([], {
    start: '2026-02-30T10:00:00Z', end: '2026-03-01T10:00:00Z'
  }), /valid ISO timestamps/)
  assert.throws(() => findCalendarConflicts([], {
    start: '2026-12-04T15:30:00', end: '2026-12-04T16:30:00Z'
  }), /explicit timezone/)
  assert.throws(() => findCalendarConflicts([{
    start: '2026-12-04T10:00:00', end: '2026-12-04T11:00:00'
  }], {
    start: '2026-12-04T15:30:00Z', end: '2026-12-04T16:30:00Z'
  }), /explicit timezone/)
})
