import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { networkInterfaces, tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { addressAllowed } from '../server/plugins/http.ts'

// Both HTTP services below are controlled fixtures, not commercial inference
// or public research. The requests still traverse the production HTTP, plugin,
// Workboard, subbot, evidence and Model Hub accounting paths.
async function fixture(t, decision, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-hub-evidence-'))
  const calls = [], pages = []
  const origin = 'http://93.184.215.14', source = origin + '/model-report'
  const lanHost = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal && addressAllowed(entry.address, 'lan'))?.address
  assert.ok(lanHost, 'controlled search fixture needs an available private LAN address')
  const publishedAt = options.dated === false ? undefined : new Date(Date.now() - 86400000).toISOString()
  const version = options.version ?? 'work-research-v1'
  const quote = version + ' completed the controlled structured benchmark.'
  const fixtureHttp = createServer((req, res) => {
    const url = new URL(req.url, origin)
    pages.push(url.pathname)
    if (url.pathname === '/robots.txt') return res.writeHead(404).end()
    if (url.pathname === '/search') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      results: [{ url: source, title: version + ' controlled report', content: quote, publishedDate: publishedAt }]
    }))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><head><title>' + version + ' report</title>' +
      (publishedAt ? '<meta property="article:published_time" content="' + publishedAt + '">' : '') + '</head><body><article><h1>Controlled model report</h1><p>' +
      (quote + ' This controlled result is limited to the stated benchmark and is not a channel identity test. ').repeat(12) + '</p></article></body></html>')
  }).listen(0, lanHost)
  await once(fixtureHttp, 'listening')
  const proxy = createServer()
  const sockets = new Set()
  proxy.on('connect', (_req, socket, head) => {
    const target = connect(fixtureHttp.address().port, lanHost)
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket); target.destroy() })
    target.once('error', () => socket.destroy())
    target.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      socket.pipe(target).pipe(socket)
    })
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const upstream = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const input = JSON.parse(Buffer.concat(chunks).toString())
      calls.push(input)
      const out = await decision(input, { calls, source, quote, publishedAt })
      const message = out.native ? { content: null, tool_calls: [{ id: 'probe-call', type: 'function', function: {
        name: out.tool, arguments: JSON.stringify(out.arguments)
      } }] } : { content: out.plain ?? JSON.stringify(out) }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: input.model,
        choices: [{ message, finish_reason: out.native ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 70, completion_tokens: 30, total_tokens: 100 } }))
    } catch (error) { res.writeHead(500).end(String(error)) }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  let app, clockOffset = 0
  const open = async () => { app = startServer({ port: 0, dataDir: dir, clock: () => Date.now() + clockOffset }); await once(app.server, 'listening') }
  const close = async () => { const p = app.close(); app.server.closeAllConnections(); await p }
  t.after(async () => {
    await close()
    for (const socket of sockets) socket.destroy()
    proxy.closeAllConnections(); fixtureHttp.closeAllConnections(); upstream.closeAllConnections()
    await Promise.all([new Promise(r => proxy.close(r)), new Promise(r => fixtureHttp.close(r)), new Promise(r => upstream.close(r))])
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await open()
  const api = async (path, body, status = 200) => {
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  const main = await api('/threads/main')
  const save = async model => {
    const value = await api('/chat/models', { action: 'save', name: model, model, structured: true, tools: true,
      sharePersonal: true, shareProject: true, baseUrl: 'http://127.0.0.1:' + upstream.address().port + '/v1', apiKey: 'fixture-key-' + model })
    return value.models.find(m => m.model === model).id
  }
  const mainModel = await save('main-fixture')
  await api('/chat/models', { action: 'select', id: mainModel })
  const modelId = await save('work-research-v1')
  const catalog = await api('/chat/plugins/catalog')
  await api('/chat/plugins/catalog', { action: 'stage', ids: ['workboard', 'model-hub'],
    expectedDigests: Object.fromEntries(catalog.packages.map(p => [p.id, p.digest])) })
  for (const id of ['workboard', 'model-hub']) {
    const review = await api('/chat/plugins', { action: 'review', id })
    await api('/chat/plugins', { action: 'activate', id, digest: review.digest })
  }
  const web = (await api('/chat/plugins')).plugins.find(p => p.id === 'web')
  await api('/chat/plugins', { action: 'configure', id: 'web', config: {
    provider: 'searxng', endpoint: 'http://' + lanHost + ':' + fixtureHttp.address().port + '/search', privateLan: true,
    proxy: 'environment', proxyUrl: 'http://127.0.0.1:' + proxy.address().port
  } })
  await api('/chat/plugins', { action: 'activate', id: 'web', digest: web.current.digest, allowNetwork: true })
  const worker = await api('/subbots', { displayName: 'Evidence worker', modelMode: 'explicit', modelId,
    permissions: { allowedPlugins: options.web === false ? [] : ['web'], allowedTools: ['utility_calculate'] } })
  const hub = (body, status) => api('/model-hub', body, status)
  const channel = await hub({ action: 'channel', details: { name: 'Controlled research entitlement', state: 'available', limit: 30, unit: 'calls' } })
  const route = await hub({ action: 'route', channelId: channel.id, details: { name: 'Research work route', instanceId: worker.id,
    modelRef: modelId, modelVersion: 'work-research-v1', enabled: true,
    ...(options.research ? { research: { capabilities: options.capabilities ?? ['structured'], maxCalls: 8 } } : {}) } })
  const until = async predicate => {
    let last
    for (let i = 0; i < 160; i++) { await app.tickAutomation(); last = await predicate(); if (last) return last; await delay(35) }
    const receipts = app.db.prepare("SELECT text,data FROM messages WHERE kind='tool' ORDER BY rowid DESC LIMIT 12").all()
    assert.fail('Production workflow did not reach expected state; calls=' + JSON.stringify(calls).slice(-3000) + '; receipts=' + JSON.stringify(receipts).slice(-6000))
  }
  return { api, hub, main, modelId, worker, route, channel, calls, pages, source, quote, publishedAt, until,
    get db() { return app.db }, async tick(ms = 0) { clockOffset += ms; await app.tickAutomation() },
    async reopen() { await close(); await open() } }
}

function evidenceDecision(input, data, changes = {}) {
  const results = JSON.parse(input.messages.find(m => m.role === 'user').content).toolResults ?? []
  if (!results.some(r => r.tool === 'web__search')) return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'work-research-v1 official benchmark' }) }
  if (!results.some(r => r.tool === 'web__read')) return { action: 'tool', tool: 'web__read', arguments: JSON.stringify({ url: data.source, maxChars: 3000 }) }
  if (!results.some(r => r.tool === 'model_hub_record_evidence')) return { action: 'tool', tool: 'model_hub_record_evidence', arguments: JSON.stringify({
    capability: 'structured', kind: 'official', url: data.source, quote: data.quote, publishedAt: data.publishedAt,
    conditions: 'Controlled fixture only', conclusion: 'The source is not proof of channel identity.', result: 'pass', ...changes
  }) }
  return { action: 'reply', text: 'Returned the actual source evidence for host verification.' }
}

async function authorizeResearch(f) {
  const route = (await f.hub({ action: 'list' })).routes.find(r => r.id === f.route.id)
  return f.hub({ action: 'research', id: route.id, expectedRevision: route.revision,
    originThreadId: f.main.id, details: { capabilities: ['structured'], maxCalls: 8 } })
}

test('Registration can authorize research in the same operation; the host creates and deduplicates ordinary research work', async t => {
  const f = await fixture(t, evidenceDecision, { research: true })
  assert.equal(f.route.details.research.enabled, true)
  assert.equal(f.route.details.research.originThreadId, f.main.id)
  assert.deepEqual(f.route.details.research.instances, [f.worker.id])
  await f.until(() => f.db.prepare("SELECT id FROM workboard_items WHERE disposition='archived'").get())
  assert.equal(f.calls.length, 4)
  assert.ok(f.calls.every(c => c.model === 'work-research-v1'))
  const route = (await f.hub({ action: 'list' })).routes[0]
  assert.ok(route.details.evidence.some(e => e.receiptId && e.researchRunId && e.publishedAt))
  await f.reopen()
  for (let i = 0; i < 8; i++) await f.tick()
  assert.equal(f.db.prepare('SELECT count(*) n FROM workboard_items').get().n, 1)
  assert.equal(f.calls.length, 4)
})

test('Authorized capability research searches, reads, records exact dated evidence and automatically archives without using main', async t => {
  const f = await fixture(t, (input, data) => {
    const payload = JSON.parse(input.messages.find(m => m.role === 'user').content)
    const results = payload.toolResults ?? []
    if (!results.some(r => r.tool === 'web__search')) return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'work-research-v1 official benchmark' }) }
    if (!results.some(r => r.tool === 'web__read')) return { action: 'tool', tool: 'web__read', arguments: JSON.stringify({ url: data.source, maxChars: 3000 }) }
    if (!results.some(r => r.tool === 'model_hub_record_evidence' && r.ok)) return { action: 'tool', tool: 'model_hub_record_evidence', arguments: JSON.stringify({
      capability: 'structured', kind: 'official', url: data.source, quote: data.quote, publishedAt: data.publishedAt,
      conditions: 'Controlled fixture benchmark only', conclusion: 'Public evidence; this does not prove the channel binding.', result: 'pass'
    }) }
    return { action: 'reply', text: 'Archived the actual dated source ' + data.source }
  })
  await f.hub({ action: 'research', id: f.route.id, expectedRevision: f.route.revision,
    originThreadId: f.main.id, details: { capabilities: ['structured'], maxCalls: 8 } })
  const completed = await f.until(async () => f.db.prepare("SELECT * FROM workboard_items WHERE disposition='archived'").get())
  const view = await f.hub({ action: 'list' })
  const evidence = view.routes[0].details.evidence.find(e => e.capability === 'structured' && e.kind === 'official')
  assert.equal(evidence.publishedAt, f.publishedAt)
  assert.ok(evidence.receiptId && evidence.researchRunId)
  assert.equal(f.db.prepare('SELECT status FROM tasks WHERE id=?').get(completed.taskId).status, 'completed')
  assert.ok(f.pages.includes('/search') && f.pages.includes('/model-report'))
  assert.equal(f.calls.length, 4)
  assert.ok(f.calls.every(c => c.model === 'work-research-v1'))
  assert.equal(view.channels[0].observed.calls, 4)
  assert.equal(view.verification[0].pending.includes('structured'), true, 'a public source cannot manufacture a local capability pass')
  await f.reopen()
  await f.until(async () => (await f.hub({ action: 'list' })).routes[0].details.research.itemId)
  assert.equal(f.db.prepare('SELECT count(*) n FROM workboard_items').get().n, 1)
  assert.equal(f.calls.length, 4, 'research deduplicates after restart')
})

test('Research accepts independent capability outputs from the same tool without hiding a later failure for one subject', async t => {
  const f = await fixture(t, (input, data) => {
    const results = JSON.parse(input.messages.find(m => m.role === 'user').content).toolResults ?? []
    const recorded = results.filter(r => r.tool === 'model_hub_record_evidence')
    if (results.some(r => r.tool === 'web__read') && recorded.length < 2)
      return { action: 'tool', tool: 'model_hub_record_evidence', arguments: JSON.stringify({
        capability: recorded.length ? 'tools' : 'text', kind: 'official', url: data.source, quote: data.quote,
        conditions: 'Controlled multi-capability source; no local binding claim', conclusion: 'Fixture source only', result: 'unknown'
      }) }
    return recorded.length >= 2 ? { action: 'reply', text: '已记录两项独立能力来源。' } : evidenceDecision(input, data)
  }, { research: true, capabilities: ['text', 'tools'] })
  const completed = await f.until(() => f.db.prepare("SELECT * FROM workboard_items WHERE disposition='archived'").get())
  assert.equal(f.calls.length, 5)
  assert.ok(f.calls.every(call => call.model === 'work-research-v1'))
  const route = (await f.hub({ action: 'list' })).routes[0]
  assert.deepEqual([...new Set(route.details.evidence.map(e => e.capability))].sort(), ['text', 'tools'])
  const { evaluateWorkAcceptance, workEvidenceBlocker } = await import('../server/workbench/acceptance.ts')
  const { unpack } = await import('../server/db/index.ts')
  const { getTask } = await import('../server/tasks/index.ts')
  const task = getTask(f.db, completed.taskId)
  const run = f.db.prepare('SELECT * FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(task.id)
  const details = typeof completed.details === 'string' ? JSON.parse(completed.details) : completed.details
  const evaluate = () => evaluateWorkAcceptance(f.db, '', task, unpack(run, ['data']), details.criteria, details.acceptanceChecks)
  assert.ok(evaluate().every(check => check.met))
  const insert = (id, ok, result) => f.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,refs,data,taskId,createdAt) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(id, task.workThreadId, 'system', 'tool', 'Controlled replacement receipt', '[]',
      JSON.stringify({ tool: 'model_hub_record_evidence', runId: run.id, ok, result }), task.id, Date.now())
  insert('rejected-text', true, { routeId: route.id, capability: 'text', accepted: false })
  assert.deepEqual(evaluate().map(check => check.met), [false, true], 'new text failure cannot use old text success; tools stays independent')
  insert('unidentified-error', false, undefined)
  assert.deepEqual(evaluate().map(check => check.met), [false, false], 'an unidentifiable tool error conservatively blocks old outputs')
  for (const capability of ['text', 'tools']) insert('restored-' + capability, true, { routeId: route.id, capability, accepted: true })
  assert.ok(evaluate().every(check => check.met))
  insert('unidentified-truncation', true, { truncated: true })
  assert.deepEqual(evaluate().map(check => check.met), [false, false], 'a truncated or incomplete identity cannot revive older successful outputs')
  const writeReceipt = (id, ok) => f.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,refs,data,taskId,createdAt) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(id, task.workThreadId, 'system', 'tool', 'Controlled write receipt', '[]',
      JSON.stringify({ tool: 'file_write', runId: run.id, ok, fingerprint: 'same-write' }), task.id, Date.now())
  writeReceipt('old-write-success', true)
  writeReceipt('new-write-failure', false)
  assert.match(workEvidenceBlocker(f.db, task, run.id), /未恢复的写入/)
  writeReceipt('later-write-recovery', true)
  assert.equal(workEvidenceBlocker(f.db, task, run.id), null)
})

test('Structured and two-request tool probes use the shared quota and account for every actual upstream request', async t => {
  const f = await fixture(t, input => {
    const system = input.messages.find(m => m.role === 'system')?.content ?? ''
    if (system.includes('Connectivity verification')) return { plain: '{"value":"WORKBENCH_OK"}' }
    if (input.messages.some(m => m.role === 'tool')) return { plain: 'OK' }
    return { native: true, tool: 'probe_echo', arguments: { value: 'OK' } }
  })
  let route = f.route
  for (const capability of ['structured', 'tools']) {
    const result = await f.hub({ action: 'probe', id: route.id, expectedRevision: route.revision, details: { capability } })
    assert.equal(result.ok, true)
    route = result.route
  }
  const view = await f.hub({ action: 'list' })
  assert.equal(f.calls.length, 3)
  assert.equal(view.channels[0].observed.calls, 3)
  assert.equal(view.channels[0].observed.tokens, 300)
  assert.ok(['structured', 'tools'].every(cap => route.details.evidence.some(e => e.capability === cap && e.result === 'pass')))
  assert.ok(f.calls.every(c => c.model === 'work-research-v1'))
})

test('Research rejects invented quotes, cross-version bodies and asserted dates that disagree with the read receipt', async t => {
  for (const scenario of ['quote', 'version', 'date']) await t.test(scenario, async t => {
    const f = await fixture(t, (input, data) => evidenceDecision(input, data,
      scenario === 'quote' ? { quote: 'Invented source claim that was never read.' } :
        scenario === 'date' ? { publishedAt: new Date(Date.parse(data.publishedAt) - 86400000).toISOString() } : {}),
    { version: scenario === 'version' ? 'work-research-v2' : undefined })
    await authorizeResearch(f)
    await f.until(() => f.db.prepare("SELECT id FROM tasks WHERE status='awaiting_review'").get())
    const view = await f.hub({ action: 'list' })
    assert.equal(view.routes[0].details.evidence.length, 0)
    const record = f.db.prepare("SELECT data FROM messages WHERE json_extract(data,'$.tool')='model_hub_record_evidence'").get()
    assert.equal(JSON.parse(record.data).ok, false)
    assert.ok(f.pages.includes('/model-report'), 'rejection follows a real controlled read')
    assert.ok(f.calls.every(c => c.model === 'work-research-v1'))
  })
})

test('A matching source receipt from another run cannot authorize research evidence', async t => {
  let f, injected = false
  f = await fixture(t, (input, data) => {
    const payload = JSON.parse(input.messages.find(m => m.role === 'user').content)
    if (!injected) {
      injected = true
      const run = f.db.prepare('SELECT id,threadId,taskId FROM runs ORDER BY rowid DESC LIMIT 1').get()
      f.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,refs,data,taskId,createdAt) VALUES(?,?,?,?,?,?,?,?,?)")
        .run('prior-run-read', run.threadId, 'system', 'tool', 'Prior run source fixture', '[]', JSON.stringify({ tool: 'web__read', ok: true,
          runId: 'another-run', result: { url: data.source, body: data.quote, title: 'work-research-v1', publicationDate: data.publishedAt } }), run.taskId, Date.now())
    }
    if (!(payload.toolResults ?? []).length) return { action: 'tool', tool: 'model_hub_record_evidence', arguments: JSON.stringify({
      capability: 'structured', kind: 'official', url: data.source, quote: data.quote,
      conditions: 'Not read by this run', conclusion: 'Must fail' }) }
    return { action: 'reply', text: 'This run did not obtain the source.' }
  })
  await authorizeResearch(f)
  await f.until(() => f.db.prepare("SELECT id FROM tasks WHERE status='awaiting_review'").get())
  assert.equal((await f.hub({ action: 'list' })).routes[0].details.evidence.length, 0)
  assert.equal(f.pages.length, 0)
  assert.equal(f.calls.length, 2)
})

test('Undated sources remain unknown and archived research does not loop across restart', async t => {
  const f = await fixture(t, evidenceDecision, { dated: false })
  await authorizeResearch(f)
  await f.until(() => f.db.prepare("SELECT id FROM workboard_items WHERE disposition='archived'").get())
  const evidence = (await f.hub({ action: 'list' })).routes[0].details.evidence[0]
  assert.equal(evidence.publishedAt, null)
  assert.equal(evidence.kind, 'official')
  await f.reopen()
  for (let i = 0; i < 12; i++) await f.tick()
  assert.equal(f.db.prepare('SELECT count(*) n FROM workboard_items').get().n, 1)
  assert.equal(f.calls.length, 4)
})

test('Newly expired evidence triggers a new task, while missing web resources persistently wait without main calls', async t => {
  await t.test('expiry', async t => {
    const f = await fixture(t, evidenceDecision)
    await authorizeResearch(f)
    await f.until(() => f.db.prepare("SELECT id FROM workboard_items WHERE disposition='archived'").get())
    const route = (await f.hub({ action: 'list' })).routes[0]
    await f.hub({ action: 'evidence', id: route.id, expectedRevision: route.revision, details: {
      ...route.details.evidence[0], expiresAt: new Date(Date.now() + 3600000).toISOString()
    } })
    await f.tick(3600001)
    await f.until(() => f.db.prepare("SELECT count(*) n FROM workboard_items WHERE disposition='archived'").get().n === 2)
    assert.equal(f.calls.length, 8)
    for (let i = 0; i < 10; i++) await f.tick()
    assert.equal(f.db.prepare('SELECT count(*) n FROM workboard_items').get().n, 2)
  })
  await t.test('no resource', async t => {
    const f = await fixture(t, () => assert.fail('No model may be used without the required web permission'), { web: false })
    await authorizeResearch(f)
    await f.until(() => f.db.prepare('SELECT id FROM workboard_items WHERE taskId IS NULL').get())
    await f.reopen()
    for (let i = 0; i < 12; i++) await f.tick()
    assert.equal(f.db.prepare('SELECT count(*) n FROM workboard_items').get().n, 1)
    assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n, 0)
    assert.equal(f.calls.length, 0)
    const items = await f.api('/workboard', { action: 'list', threadId: f.main.id })
    assert.match(items.items[0].waitReason, /工具授权|工具/)
  })
})
