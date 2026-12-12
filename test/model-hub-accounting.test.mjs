import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'

async function until(read, ready, label) {
  let value
  for (let i = 0; i < 180; i++) {
    value = await read()
    if (ready(value)) return value
    await delay(35)
  }
  assert.fail(label + ': ' + JSON.stringify(value))
}

// HTTP fixtures exercise the real provider, resource actions and runtime. They
// measure host accounting only, not commercial subscription or native telemetry.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-hub-accounting-'))
  const requests = []
  let respond = async request => JSON.stringify(request.messages).includes('WORKBENCH_OK')
    ? { plain: 'WORKBENCH_OK' } : { action: 'reply', text: '工作结果' }
  const endpoint = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const request = JSON.parse(Buffer.concat(chunks).toString())
      requests.push(request)
      const answer = await respond(request, requests.length)
      if (answer.unsupported) return res.writeHead(400).end(JSON.stringify({error:{message:'Unsupported parameter: max_completion_tokens'}}))
      if (answer.retryAfter) return res.writeHead(429, { 'retry-after': answer.retryAfter }).end('{}')
      const message = answer.native ? { content: null, tool_calls: [{ id: 'accounting-' + requests.length,
        type: 'function', function: { name: answer.tool, arguments: answer.arguments } }] }
        : { content: answer.plain ?? JSON.stringify(answer) }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message, finish_reason: answer.native ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 75, completion_tokens: 25, total_tokens: 100 } }))
    } catch (error) { res.writeHead(500).end(String(error)) }
  })
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  let app
  const open = async () => {
    app = startServer({ port: 0, dataDir: dir })
    await once(app.server, 'listening')
  }
  const close = async () => {
    if (!app) return
    const previous = app
    app = undefined
    const done = previous.close()
    previous.server.closeAllConnections()
    await done
  }
  t.after(async () => {
    await close()
    endpoint.closeAllConnections()
    await new Promise(resolve => endpoint.close(resolve))
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await open()
  const api = async (path, body, expected = 200) => {
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  const catalog = await api('/chat/plugins/catalog')
  await api('/chat/plugins/catalog', { action: 'stage', ids: ['workboard', 'model-hub'],
    expectedDigests: Object.fromEntries(catalog.packages.map(p => [p.id, p.digest])) })
  for (const id of ['workboard', 'model-hub']) {
    const review = await api('/chat/plugins', { action: 'review', id })
    await api('/chat/plugins', { action: 'activate', id, digest: review.digest })
  }
  const save = async model => {
    const saved = await api('/chat/models', { action: 'save', name: model, model, tools: true,
      sharePersonal: true, shareProject: true, baseUrl: 'http://127.0.0.1:' + endpoint.address().port + '/v1',
      contextWindow: 1024, outputTokens: 64, apiKey: 'controlled-' + model })
    return saved.models.find(entry => entry.model === model).id
  }
  const mainModel = await save('accounting-main')
  await api('/chat/models', { action: 'select', id: mainModel })
  const workerModel = await save('accounting-worker')
  const main = await api('/threads/main')
  const hub = (body, status) => api('/model-hub', body, status)
  const worker = async name => api('/subbots', { displayName: name, rolePrompt: '执行已授权任务并返回真实结果',
    modelMode: 'explicit', modelId: workerModel, permissions: { allowedTools: ['utility_calculate'] } })
  const first = await worker('共享工作 A'), second = await worker('共享工作 B')
  const channels = [], routes = []
  const setup = async details => {
    channels.push(await hub({ action: 'channel', details: { name: '权益入口 A', source: 'source-a', state: 'available',
      quotaOwner: 'explicit-shared-account', ...details } }))
    channels.push(await hub({ action: 'channel', details: { name: '权益入口 B', source: 'source-b', state: 'available',
      quotaOwner: 'explicit-shared-account' } }))
    for (const [index, bot] of [first, second].entries()) routes.push(await hub({ action: 'route', channelId: channels[index].id,
      details: { name: '工作入口 ' + index, instanceId: bot.id, modelRef: workerModel,
        modelVersion: 'accounting-worker', enabled: true } }))
    return { channels, routes }
  }
  const probe = async (index, status = 200) => {
    const route = (await hub({ action: 'list' })).routes.find(route => route.id === routes[index].id)
    return hub({ action: 'probe', id: route.id, expectedRevision: route.revision }, status)
  }
  return { api, hub, setup, probe, channels, routes, requests, first, second, main, mainModel, workerModel,
    get app() { return app }, answer(fn) { respond = fn },
    work: (body, status) => api('/workboard', { ...body, threadId: main.id }, status),
    async reopen() { await close(); await open() }
  }
}

test('字段拒绝和兼容重发分别预留并结算，用尽额度后禁止再次发送', async t => {
  const f = await fixture(t)
  await f.setup({unit:'calls',limit:2,concurrency:1})
  f.answer(async req => 'max_completion_tokens' in req ? {unsupported:true} : {plain:'WORKBENCH_OK'})
  assert.equal((await f.probe(0)).ok,true)
  assert.equal(f.requests.length,2)
  const rows=f.app.db.prepare('SELECT ordinal,outcome,totalTokens FROM model_hub_background_calls ORDER BY ordinal').all()
  assert.deepEqual(rows.map(r=>Object.values(r)),[[1,'failed_or_uncertain',null],[2,'responded',100]])
  await f.reopen()
  await f.probe(0,409)
  assert.equal(f.requests.length,2)
})

test('显式共享权益的多个渠道原子共用并发和调用额度，重启后不清零或重放', async t => {
  const f = await fixture(t)
  await f.setup({ unit: 'calls', limit: 2, concurrency: 1 })
  let release
  const held = new Promise(resolve => { release = resolve })
  t.after(() => release())
  f.answer(async () => { await held; return { plain: 'WORKBENCH_OK' } })
  const first = f.probe(0)
  await until(async () => f.requests.length, n => n === 1, '第一个请求未进入上游')
  const busy = await f.probe(1, 409)
  assert.match(busy.error, /并发/)
  assert.equal(f.requests.length, 1)
  release()
  assert.equal((await first).ok, true)
  f.answer(async () => ({ plain: 'WORKBENCH_OK' }))
  assert.equal((await f.probe(1)).ok, true)
  const exhausted = await f.probe(0, 409)
  assert.match(exhausted.error, /额度/)
  let list = await f.hub({ action: 'list' })
  for (const channel of list.channels) {
    assert.equal(channel.details.limit, 2)
    assert.equal(channel.details.concurrency, 1)
    assert.equal(channel.observed.calls, 2)
    assert.equal(channel.observed.tokens, 200)
    assert.deepEqual(new Set(channel.observed.quotaChannels), new Set(f.channels.map(c => c.id)))
  }
  await f.reopen()
  await f.app.tickAutomation()
  await delay(600)
  list = await f.hub({ action: 'list' })
  assert.equal(list.channels[0].observed.calls, 2)
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests.filter(request => request.model === 'accounting-main').length, 0)
  assert.equal((await f.hub({ action: 'choose' })).selected, null)
})

test('共享权益的 RPM 和 TPM 限制跨渠道生效，修改策略保持独立元数据与未知值', async t => {
  const f = await fixture(t)
  await f.setup({ rpm: 1, tpm: 1124 })
  await f.probe(0)
  assert.match((await f.probe(1, 429)).error, /RPM/)
  let list = await f.hub({ action: 'list' })
  const first = list.channels.find(c => c.id === f.channels[0].id)
  await f.hub({ action: 'channel', id: first.id, expectedRevision: first.revision,
    details: { rpm: null, tpm: 1123, notes: 'only-a' } })
  assert.match((await f.probe(1, 429)).error, /TPM/)
  list = await f.hub({ action: 'list' })
  const second = list.channels.find(c => c.id === f.channels[1].id)
  assert.equal(second.details.rpm, null)
  assert.equal(second.details.tpm, 1123)
  assert.equal(second.details.source, 'source-b')
  assert.equal(second.details.notes, '')
  // A metadata-only save must not reintroduce the previous RPM value after a
  // peer explicitly cleared that unknown/unlimited policy field.
  await f.hub({ action: 'channel', id: second.id, expectedRevision: second.revision, details: { notes: 'only-b' } })
  list = await f.hub({ action: 'list' })
  assert.ok(list.channels.every(channel => channel.details.rpm === null))
  assert.equal(f.requests.length, 1)
})

test('一次上游 429 会保守计量并向同权益全部渠道持久传播退避，不隐藏重试', async t => {
  const f = await fixture(t)
  await f.setup({ unit: 'calls', limit: 4 })
  f.answer(async () => ({ retryAfter: '120' }))
  const failed = await f.probe(0)
  assert.equal(failed.ok, false)
  assert.equal(f.requests.length, 1)
  assert.match((await f.probe(1, 429)).error, /限流/)
  let list = await f.hub({ action: 'list' })
  assert.ok(list.channels.every(channel => channel.retryUntil > Date.now() + 100000))
  assert.ok(list.channels.every(channel => channel.observed.calls === 1))
  assert.ok(list.channels.every(channel => channel.observed.tokensKnown === false))
  await f.reopen()
  list = await f.hub({ action: 'list' })
  assert.ok(list.channels.every(channel => channel.retryUntil > Date.now()))
  assert.match((await f.probe(1, 429)).error, /限流/)
  assert.equal(f.requests.length, 1)
})

test('会话限制统计真实工作模型请求而非用户消息或工具步骤，达到边界后重启不重放', async t => {
  const f = await fixture(t)
  await f.setup({ unit: 'calls', limit: 10, sessionCalls: 2 })
  f.answer(async (_request, count) => ({ native: true, tool: 'utility_calculate',
    arguments: JSON.stringify({ expression: count + '+1' }) }))
  const draft = await f.work({ action: 'create', details: { title: '会话额度边界', objective: '依次计算并保存工具回执',
    criteria: ['返回已核实的结果'], routeId: f.routes[0].id, maxCalls: 6 } })
  const dispatched = await f.work({ action: 'dispatch', id: draft.id, expectedRevision: draft.revision })
  const stopped = await until(() => f.work({ action: 'get', id: draft.id }),
    item => ['failed', 'blocked'].includes(item.run?.status), '模型达到会话边界后未停止')
  const runId = dispatched.result.runId
  const rows = f.app.db.prepare('SELECT ordinal,outcome,totalTokens FROM model_hub_calls WHERE runId=? ORDER BY ordinal').all(runId)
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.outcome === 'responded' && row.totalTokens === 100))
  const receipts = f.app.db.prepare("SELECT data FROM messages WHERE threadId=? AND kind='tool' AND json_extract(data,'$.ok')=1")
    .all(stopped.task.workThreadId)
  assert.equal(receipts.length, 2, '两次工具执行不能被错误地当成额外模型回复')
  assert.equal(f.requests.length, 2)
  await f.reopen()
  await f.app.tickAutomation()
  await delay(650)
  assert.equal(f.requests.length, 2)
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_calls WHERE runId=?').get(runId).n, 2)
  assert.equal((await f.work({ action: 'get', id: draft.id })).task.id, stopped.task.id)
  assert.equal(f.requests.filter(request => request.model === 'accounting-main').length, 0)
})

test('同权益存在不可观测原生消耗时不能把可见零调用当作可用余额继续派发', async t => {
  const f = await fixture(t)
  await f.setup({ unit: 'runs', limit: 4 })
  const draft = await f.work({ action: 'create', details: { title: '原生回执缺失注入', objective: '保存受控工作运行',
    criteria: ['有真实响应'], routeId: f.routes[0].id } })
  const dispatched = await f.work({ action: 'dispatch', id: draft.id, expectedRevision: draft.revision })
  await until(() => f.work({ action: 'get', id: draft.id }), item => item.run?.status === 'completed', '受控工作未完成')
  // Inject an adapter with no per-request or usage telemetry into the same
  // already-bound run. This is an accounting fault fixture, not a native E2E.
  f.app.db.prepare("UPDATE instances SET adapterKey='codex' WHERE id=?").run(f.first.id)
  f.app.db.prepare('DELETE FROM bot_usage_receipts WHERE runId=?').run(dispatched.result.runId)
  let list = await f.hub({ action: 'list' })
  let channel = list.channels.find(c => c.id === f.channels[1].id)
  assert.equal(channel.observed.callsKnown, false)
  assert.equal(channel.observed.tokensKnown, false)
  await f.hub({ action: 'channel', id: channel.id, expectedRevision: channel.revision,
    details: { unit: 'calls', limit: 8 } })
  let choice = await f.hub({ action: 'choose', details: { routeId: f.routes[1].id } })
  assert.equal(choice.selected, null)
  assert.match(choice.excluded[0].reason, /无法准确观测/)
  list = await f.hub({ action: 'list' })
  channel = list.channels.find(c => c.id === f.channels[1].id)
  await f.hub({ action: 'channel', id: channel.id, expectedRevision: channel.revision,
    details: { unit: 'tokens', limit: 10000 } })
  choice = await f.hub({ action: 'choose', details: { routeId: f.routes[1].id } })
  assert.equal(choice.selected, null)
  assert.match(choice.excluded[0].reason, /无法准确观测/)
  assert.equal(f.requests.length, 1)
})

test('已纳入 Model Hub 的工作模型不能通过直接小毛球会话或 API Bot 派发绕过额度', async t => {
  const f = await fixture(t)
  await f.setup({ unit: 'calls', limit: 2 })
  const apiBot = await f.api('/instances/api', { modelId: f.workerModel })
  await f.api('/instances/' + apiBot.id + '/settings', { allowDelegate: true })
  await f.hub({ action: 'route', channelId: f.channels[0].id, details: { name: '直接 API 入口',
    instanceId: apiBot.id, modelRef: f.workerModel, modelVersion: 'accounting-worker', enabled: true } })
  const countBefore = f.requests.length

  const directSubbot = await f.api('/threads', { instanceId: f.first.id, firstMessage: { text: '直接会话请求' } })
  await until(() => f.app.db.prepare("SELECT text FROM messages WHERE threadId=? AND kind='error' ORDER BY rowid DESC LIMIT 1")
    .get(directSubbot.thread.id)?.text, value => /已纳入资源中心|已纳入/.test(String(value)), '直接小毛球请求未被资源路由检查拦截')

  const directApi = await f.api('/threads', { instanceId: apiBot.id, firstMessage: { text: '直接 API Bot 请求' } })
  await until(() => f.app.db.prepare("SELECT detail FROM commands WHERE threadId=? AND kind='run' ORDER BY rowid DESC LIMIT 1")
    .get(directApi.thread.id)?.detail, value => /已纳入资源中心|已纳入/.test(String(value)), '直接 API Bot 派发未被资源路由检查拦截')
  for (const bot of [f.first, apiBot]) {
    const task = await f.api('/tasks', { originThreadId: f.main.id, instanceId: bot.id,
      goal: '通过旧派发接口执行', doneWhen: ['返回真实结果'], coordination: 'off' })
    await until(() => f.api('/tasks/' + task.taskId),
      view => view.task?.status === 'blocked', '直接派发不能绕过对应工作模型的托管额度')
  }
  assert.equal(f.requests.length, countBefore, '未托管的会话和直接派发都必须在实际上游请求前被拦截')
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_calls').get().n, 0)
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 0)
})

for (const registrationScope of ['personal', 'project']) test(
  registrationScope === 'personal' ? '个人范围托管的 API 模型不能从项目直聊或旧派发入口绕过共享额度' :
    '项目 A 托管的 API 模型不能从项目 B 直聊或旧派发入口绕过共享额度', async t => {
    const f = await fixture(t)
    const a = await f.api('/projects', { name: '托管资源项目 A' })
    const b = await f.api('/projects', { name: '直接调用项目 B' })
    const denied = await f.api('/projects', { name: '未授权项目' })
    const worker = await f.api('/subbots', { displayName: '跨范围工作执行者', personalScope: true,
      projectIds: [a.id, b.id], modelMode: 'explicit', modelId: f.workerModel,
      permissions: { allowedTools: ['utility_calculate'] } })
    const apiBot = await f.api('/instances/api', { modelId: f.workerModel })
    await f.api('/instances/' + apiBot.id + '/settings', { allowDelegate: true, allowedProjects: [a.id, b.id] })
    await f.api('/projects/' + b.id + '/workspaces', { instanceId: apiBot.id })
    const channel = await f.hub({ action: 'channel', details: { name: '跨范围共享权益', state: 'available',
      unit: 'calls', limit: 1 } })
    await f.hub({ action: 'route', projectId: registrationScope === 'personal' ? null : a.id,
      channelId: channel.id, details: { name: '已托管的保存模型', instanceId: worker.id,
        modelRef: f.workerModel, modelVersion: 'accounting-worker', enabled: true } })
    assert.equal((await f.hub({ action: 'list', projectId: b.id })).routes.length, 0)

    // Both executors and this saved model are authorized for B. The resource
    // guard, rather than a missing project permission, must stop inference.
    const directSubbot = await f.api('/threads', { instanceId: worker.id, projectId: b.id,
      firstMessage: { text: '从项目 B 直接使用同一工作模型' } })
    await until(() => f.app.db.prepare("SELECT text FROM messages WHERE threadId=? AND kind='error' ORDER BY rowid DESC LIMIT 1")
      .get(directSubbot.thread.id)?.text, value => /已纳入资源中心/.test(String(value)), '跨范围直接小毛球调用未被托管检查拦截')
    const directApi = await f.api('/threads', { instanceId: apiBot.id, projectId: b.id,
      firstMessage: { text: '从项目 B 直接使用同一 API 模型' } })
    await until(() => f.app.db.prepare("SELECT detail FROM commands WHERE threadId=? AND kind='run' ORDER BY rowid DESC LIMIT 1")
      .get(directApi.thread.id)?.detail, value => /已纳入资源中心/.test(String(value)), '跨范围直接 API Bot 调用未被托管检查拦截')

    const origin = await f.api('/threads', { projectId: b.id, title: '项目 B 派发来源' })
    for (const bot of [worker, apiBot]) {
      const task = await f.api('/tasks', { originThreadId: origin.id, instanceId: bot.id, projectId: b.id,
        goal: '从项目 B 的旧派发接口使用同一保存模型', doneWhen: ['返回真实结果'], coordination: 'off' })
      await until(() => f.api('/tasks/' + task.taskId), view => view.task?.status === 'blocked', '跨范围旧派发未被托管检查拦截')
      await f.api('/threads', { instanceId: bot.id, projectId: denied.id }, 403)
    }
    assert.equal(f.requests.length, 0, '跨范围直聊与旧派发都必须在任何上游请求之前停止')
    assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_calls').get().n, 0)
    assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_background_calls').get().n, 0)
    assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 0)
  })
