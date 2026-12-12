import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { message } from '../server/tasks/index.ts'

async function eventually(read, ready, message) {
  let value
  for (let tries = 0; tries < 130; tries++) {
    value = await read()
    if (ready(value)) return value
    await delay(45)
  }
  assert.fail(message + ' · ' + JSON.stringify(value).slice(0, 2800))
}

async function fixture(t, decision) {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-workboard-'))
  const calls = []
  const endpoint = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const part of req) chunks.push(part)
      const input = JSON.parse(Buffer.concat(chunks).toString())
      const record = { model: input.model, messages: input.messages, authorization: req.headers.authorization }
      calls.push(record)
      const output = (await decision?.(record, calls)) ?? { action: 'reply', text: '工作模型返回候选结果' }
      res.setHeader('content-type', 'application/json')
      if (output.retryAfter) return res.writeHead(429, { 'retry-after': output.retryAfter }).end('{}')
      const message = output.native ? { content: null, tool_calls: [{ id: 'call-fixture', type: 'function',
        function: { name: output.tool, arguments: output.arguments } }] } : { content: output.plain ?? JSON.stringify(output) }
      res.end(JSON.stringify({ model: output.reportedModel ?? input.model, choices: [{ message, finish_reason: output.native ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 84, completion_tokens: 16, total_tokens: 100 } }))
    } catch (e) {
      if (calls.length) calls.at(-1).fixtureError = String(e)
      res.writeHead(500).end(String(e))
    }
  })
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  let clockOffset = 0
  let app
  const open = async () => {
    app = startServer({ port: 0, dataDir: dir, clock: () => Date.now() + clockOffset })
    await once(app.server, 'listening')
  }
  const close = async () => {
    const current = app
    app = undefined
    if (!current) return
    const done = current.close()
    current.server.closeAllConnections()
    await done
  }
  t.after(async () => {
    await close()
    endpoint.closeAllConnections()
    await new Promise(resolve => endpoint.close(resolve))
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await open()
  async function api(path, body, status = 200, method = body ? 'POST' : 'GET') {
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/v1' + path, {
      method, headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  const main = await api('/threads/main')
  const save = async (model, options = {}) => {
    const saved = await api('/chat/models', { action: 'save', name: model, model, sharePersonal: true,
      shareProject: true, structured: true, baseUrl: 'http://127.0.0.1:' + endpoint.address().port + '/v1',
      apiKey: 'test-key-' + model, ...options })
    return saved.models.find(entry => entry.model === model).id
  }
  const mainModel = await save('main-fixture')
  await api('/chat/models', { action: 'select', id: mainModel })
  const workerModel = await save('worker-fixture')
  async function install(ids) {
    const catalog = await api('/chat/plugins/catalog')
    await api('/chat/plugins/catalog', { action: 'stage', ids, expectedDigests: Object.fromEntries(catalog.packages.map(p => [p.id,p.digest])) })
    for (const id of ids) {
      const review = await api('/chat/plugins', { action: 'review', id })
      await api('/chat/plugins', { action: 'activate', id, digest: review.digest, trustCode: true })
    }
  }
  return { api, main, mainModel, workerModel, calls, install, save, get app() { return app },
    work: (body, status) => api('/workboard', { ...body, threadId: main.id }, status),
    role: (body, status) => api('/subbot-roles', { ...body, threadId: main.id }, status),
    hub: (body, status) => api('/model-hub', body, status),
    async tick(ms = 0) { clockOffset += ms; await app.tickAutomation() },
    async reopen() { await close(); await open() }
  }
}

function exhaustedTasks(db, failed, first, count) {
  const insert = (sql, key) => db.prepare(sql).run(key, failed.run.id)
  db.exec('BEGIN IMMEDIATE')
  try {
    for (let i = first; i < first + count; i++) {
      const key = 'exhausted-' + String(i).padStart(4, '0')
      insert(`INSERT INTO threads(id,instanceId,taskId,createdAt)
        SELECT ?1,instanceId,?1,createdAt FROM runs WHERE id=?2`, key)
      insert(`INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,brief,status,createdAt)
        SELECT ?1,t.originThreadId,?1,t.instanceId,t.brief,t.status,t.createdAt FROM tasks t JOIN runs r ON r.taskId=t.id WHERE r.id=?2`, key)
      insert(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
        SELECT ?1,?1,?1,instanceId,status,createdAt FROM runs WHERE id=?2`, key)
      insert(`INSERT INTO model_hub_runs(runId,routeId,channelId,routeRevision,channelRevision,binding,reason,reservedAt)
        SELECT ?1,routeId,channelId,routeRevision,channelRevision,binding,reason,reservedAt FROM model_hub_runs WHERE runId=?2`, key)
      insert(`INSERT INTO model_hub_calls(runId,ordinal,startedAt,outcome)
        SELECT ?1,ordinal,startedAt,outcome FROM model_hub_calls WHERE runId=?2`, key)
      insert(`INSERT INTO workboard_items(id,originThreadId,taskId,disposition,authorized,priority,details,updatedAt)
        SELECT ?1,w.originThreadId,?1,w.disposition,1,10,json_set(w.details,'$.maxCalls',1),w.updatedAt
        FROM workboard_items w JOIN runs r ON r.taskId=w.taskId WHERE r.id=?2`, key)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

test('官方功能独立启停与重启保持禁用，项目暂停同时阻止未派发的托管事项', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.api('/workbench-features'), {workboard:false, modelHub:false})
  await f.install(['model-hub'])
  assert.deepEqual(await f.api('/workbench-features'), {workboard:false, modelHub:true})
  await f.work({action:'list'},409)
  await f.install(['workboard'])
  assert.deepEqual(await f.api('/workbench-features'), {workboard:true, modelHub:true})
  const project = await f.api('/projects',{name:'独立项目'})
  const thread = await f.api('/threads',{projectId:project.id})
  const work = args => f.api('/workboard',{...args,threadId:thread.id})
  const item = await work({action:'create',details:{title:'暂停前',objective:'不派发',criteria:['完成']}})
  await work({action:'authorize',id:item.id,expectedRevision:item.revision})
  const {stopScopeWork} = await import('../server/tasks/stop-scope.ts')
  const result = stopScopeWork(f.app.db,f.app.dataDir,{projectId:project.id,mode:'pause'})
  assert.deepEqual(result.stoppedItems,[item.id])
  await f.api('/chat/plugins',{action:'disable',id:'model-hub'})
  await f.reopen()
  await f.tick()
  assert.equal((await work({action:'get',id:item.id})).state,'paused')
  assert.equal(f.calls.length,0)
  assert.deepEqual(await f.api('/workbench-features'), {workboard:true, modelHub:false})
})

for (const size of [1, 11, 51, 201]) test('工作 API 限流后，重启仍在同一任务交接给已授权的备用 API · ' + size + ' 项', async t => {
  const f = await fixture(t, request => request.model === 'worker-fixture'
    ? { retryAfter: '40' } : { plain: '备用资源完成本轮检查' })
  await f.install(['workboard', 'model-hub'])
  const backupModel = await f.save('backup-fixture')
  const register = async (modelId, modelVersion, purpose) => {
    const instance = await f.api('/instances/api', { modelId })
    await f.api(`/instances/${instance.id}/settings`, { allowDelegate: true })
    const channel = await f.hub({ action: 'channel', details: { name: purpose, state: 'available', purpose, limit: 4 } })
    return f.hub({ action: 'route', channelId: channel.id, details: { name: modelVersion, instanceId: instance.id,
      modelRef: modelId, modelVersion, enabled: true } })
  }
  const primary = await register(f.workerModel, 'worker-fixture', 'opportunity')
  const backup = await register(backupModel, 'backup-fixture', 'reserve')
  let item = await f.work({ action: 'create', details: { title: '限流交接', objective: '复核计划和交付状态', criteria: ['用户核对报告'] } })
  item = await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision, autoHandoff: true })
  const read = () => f.work({ action: 'get', id: item.id })
  f.app.db.prepare("UPDATE model_hub_channels SET details=json_set(details,'$.state','disabled') WHERE id=?").run(backup.channelId)
  await f.tick()
  const failed = await eventually(read, state => state.task?.status === 'failed', '主工作资源没有限流失败')
  assert.equal(failed.task.instanceId, primary.details.instanceId)
  message(f.app.db, failed.task.workThreadId, 'system', 'tool', '异步写入未结算',
    { runId: failed.run.id, started: true, fingerprint: 'fixture-write' }, [], failed.task.id)
  await f.work({ action: 'continue', id: item.id, expectedRevision: failed.revision, runId: failed.run.id,
    reason: '先核对回执', handoff: true, instanceId: backup.details.instanceId }, 409)
  message(f.app.db, failed.task.workThreadId, 'system', 'tool', '写入结果已核对',
    { runId: failed.run.id, ok: true, fingerprint: 'fixture-write' }, [], failed.task.id)
  await f.reopen()
  const currentChannel = (await f.hub({ action: 'list' })).channels.find(c => c.id === backup.channelId)
  await f.hub({ action: 'channel', id: backup.channelId, expectedRevision: currentChannel.revision, details: { state: 'available' } })
  if (size > 1) exhaustedTasks(f.app.db, failed, 0, size - 1)
  let ticks = 0
  while (ticks < Math.ceil(size / 10) + 1) {
    await f.tick()
    ticks++
    if ((await read()).run.id !== failed.run.id) break
    if (size > 11 && ticks === 1) await f.reopen()
    if (size > 11) exhaustedTasks(f.app.db, failed, size + ticks * 10, 10)
  }
  t.diagnostic('队列 ' + size + ' 项，' + ticks + ' 轮')
  if (size > 1) assert.equal(f.app.db.prepare("SELECT count(*) AS n FROM workboard_items WHERE waitReason LIKE '%已用尽授权调用预算%'").get().n >= 10, true)
  assert.notEqual((await read()).run.id, failed.run.id, '超过交接扫描上限，后续任务仍未推进')
  const result = await eventually(read, state => state.task?.status === 'awaiting_review', '备用资源未接手')
  assert.equal(result.taskId, failed.taskId)
  assert.equal(result.task.instanceId, backup.details.instanceId)
  assert.notEqual(result.task.workThreadId, failed.task.workThreadId)
  assert.notEqual(result.run.id, failed.run.id)
  assert.ok(result.receipts.some(receipt => receipt.runId === failed.run.id))
  await f.api(`/threads/${failed.task.workThreadId}/messages`, { text: '不应重开旧会话' }, 409)
  const requests = f.calls.map(call => call.model)
  assert.deepEqual(requests, ['worker-fixture', 'backup-fixture'])
  assert.match(JSON.stringify(f.calls.at(-1).messages), /勿重放已成功或结果待确认/)
})

test('固定优先级与更新时间下，任务板、工作组合和渠道分页不遗漏，并按范围统计', async t => {
  const f = await fixture(t)
  await f.install(['workboard', 'model-hub'])
  const { db } = f.app
  const empty = await f.work({ action: 'list' })
  assert.equal(empty.total, 0)
  assert.equal(empty.nextOffset, null)
  const project = await f.api('/projects', { name: '项目内计划' })
  const thread = await f.api('/threads', { projectId: project.id })
  const projectItem = await f.api('/workboard', { action: 'create', threadId: thread.id, details: { title: '仅项目可见' } })
  await f.work({ action: 'get', id: projectItem.id }, 404)
  const base = await f.work({ action: 'create', details: { title: '事项模板', kind: 'memo' } })
  const instance = await f.api('/instances/api', { modelId: f.workerModel })
  await f.api(`/instances/${instance.id}/settings`, { allowDelegate: true })
  const channel = await f.hub({ action: 'channel', details: { name: '模板渠道', state: 'available' } })
  const route = await f.hub({ action: 'route', channelId: channel.id, details: { name: '工作组合',
    instanceId: instance.id, modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const seed = count => {
    db.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
      INSERT OR IGNORE INTO workboard_items(id,originThreadId,disposition,details,updatedAt)
      SELECT printf('item-%04d',i),originThreadId,'open',details,updatedAt FROM ids,workboard_items WHERE id=?`).run(count, base.id)
  }
  db.prepare("UPDATE workboard_items SET disposition='archived' WHERE id=?").run(base.id)
  for (const count of [1, 150, 151, 1000]) {
    seed(count)
    const page = await f.work({ action: 'list' })
    assert.equal(page.total, count)
    assert.equal(page.nextOffset, count <= 150 ? null : 150)
  }
  await f.work({ action: 'list', offset: -1 }, 400)
  await f.work({ action: 'list', limit: 151 }, 400)
  t.diagnostic('末项 ID 可查 ' + (await f.work({ action: 'get', id: 'item-1000' })).id +
    '，第七页从第 901 项开始，实际返回 ' + (await f.work({ action: 'list', limit: 150, offset: 900 })).items.length + ' 项')
  const seen = []
  for (let offset = 0; offset !== null;) {
    const view = await f.work({ action: 'list', offset, limit: 150 })
    assert.equal(view.total, 1000)
    assert.equal(view.counts.todo, 1000)
    assert.ok(view.items.length <= 150)
    seen.push(...view.items.map(item => item.id))
    offset = view.nextOffset
    assert.ok(offset === null || offset === seen.length)
  }
  assert.equal(new Set(seen).size, 1000)
  assert.equal((await f.work({ action: 'get', id: 'item-1000' })).id, seen.at(-1))
  assert.equal((await f.work({ action: 'list', includeArchived: true })).total, 1001)
  assert.equal((await f.api('/workboard', { action: 'list', threadId: thread.id })).total, 1)
  db.prepare(`INSERT INTO model_hub_channels(id,revision,details,updatedAt)
    SELECT w.id,1,c.details,c.updatedAt FROM workboard_items w, model_hub_channels c WHERE c.id=? LIMIT 150`).run(channel.id)
  db.prepare(`INSERT INTO model_hub_routes(id,channelId,revision,details,updatedAt)
    SELECT c.id,r.channelId,1,r.details,r.updatedAt FROM model_hub_channels c, model_hub_routes r
    WHERE c.id<>r.channelId AND r.id=?`).run(route.id)
  const first = await f.hub({ action: 'list', limit: 150 })
  assert.equal(first.routeTotal, 151)
  assert.equal(first.channelTotal, 151)
  assert.equal(first.counts.enabled, 151)
  const last = await f.hub({ action: 'list', limit: 150, offset: first.nextOffset })
  for (const key of ['channels', 'routes']) {
    assert.equal(last[key].length, 1)
    assert.equal(new Set([...first[key], ...last[key]].map(r => r.id)).size, 151)
  }
  assert.ok([...last.channels, ...last.referencedChannels].some(c => c.id === channel.id))
  const revision = (await f.work({ action: 'list' })).snapshot
  await f.work({ action: 'create', details: { title: '前插的新计划' }, priority: 10 })
  const refreshed = await f.work({ action: 'list', offset: 150, snapshot: revision })
  assert.equal(refreshed.offset, 0)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.items[0].details.title, '前插的新计划')
})

test('任务板使用实际目标和执行状态，未完成工作不会归为已结束', async t => {
  const f = await fixture(t)
  await f.install(['workboard'])
  const db = f.app.db
  const goal = db.prepare(`INSERT INTO goals(id,title,goalText,mode,status,originThreadId,workThreadId,createdAt,updatedAt)
    VALUES(?,'计划','复核','watch',?,?,?,datetime('now'),datetime('now'))`)
  for (const status of ['ready', 'waiting_schedule', 'waiting_approval', 'blocked', 'completed']) {
    goal.run(status, status, f.main.id, f.main.id)
    await f.work({ action: 'create', goalId: status, details: { title: '目标 ' + status } })
  }
  const list = await f.work({ action: 'list' })
  assert.equal(list.total, 5)
  assert.equal(list.counts.done, 1)
  assert.equal(list.counts.attention, 2)
  const waiting = await f.work({ action: 'list', group: 'waiting' })
  assert.deepEqual(waiting.items.map(item => item.state), ['waiting_schedule'])
  for (const item of list.items) {
    const current = await f.work({ action: 'get', id: item.id })
    assert.equal(current.group, item.group)
    assert.equal(current.state, item.goalId)
    assert.equal(current.group === 'done', item.goalId === 'completed')
  }
})

test('语义审阅使用实际交付物和单独授权的 API，并拒绝编造引用', async t => {
  const criterion = '叙述须明确费用适用条件'
  const quote = '优惠仅适用于新用户。'
  const models = []
  const f = await fixture(t, request => {
    const user = request.messages.find(m => m.role === 'user').content
    models.push(request.model)
    if (request.model === 'review-fixture') {
      const input = JSON.parse(user)
      assert.deepEqual(input.criteria, [criterion])
      assert.ok(input.evidence[0].text.includes(quote))
      return { plain: JSON.stringify([{ criterion, met: true, reason: '交付物说明了适用资格', artifactId: input.evidence[0].id,
        quote: input.objective.includes('造假') ? '文档里没有这句' : quote }]) }
    }
    const payload = JSON.parse(user.slice(user.indexOf('\n{') + 1))
    return payload.toolResults?.length ? { action: 'reply', text: '已输出当前资料的说明' } :
      { action: 'tool', tool: 'deliverable_create', arguments: JSON.stringify({ format: 'md', title: '优惠条件', content: '# 优惠条件\n\n' + quote }) }
  })
  await f.install(['workboard', 'model-hub'])
  await f.api('/chat/policy', { homeContent: true })
  const reviewModel = await f.save('review-fixture', { shareAttachments: true })
  const addRoute = async (modelId, modelVersion, taskType) => {
    const bot = await f.api('/subbots', { displayName: modelVersion, rolePrompt: '依据实际资料处理授权工作',
      modelMode: 'explicit', modelId, permissions: { allowedTools: ['deliverable_create'] } })
    const channel = await f.hub({ action: 'channel', details: { name: modelVersion, state: 'available', limit: 20 } })
    return f.hub({ action: 'route', channelId: channel.id, details: { name: modelVersion,
      instanceId: bot.id, modelRef: modelId, modelVersion, enabled: true, taskTypes: [taskType] } })
  }
  await addRoute(f.workerModel, 'worker-fixture', 'daily-review')
  const reviewer = await addRoute(reviewModel, 'review-fixture', 'workboard_review')
  const objectiveCriterion = '存在实际 Markdown 交付'
  for (const title of ['可信审阅', '造假审阅']) {
    const item = await f.work({ action: 'create', details: { title, objective: title, taskType: 'daily-review',
      criteria: [objectiveCriterion, criterion], requiredTools: ['deliverable_create'],
      acceptanceChecks: [{ criterion: objectiveCriterion, kind: 'deliverable', format: 'md', contains: [quote] }] } })
    await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision, autoVerify: true,
      autoArchive: true, semanticReviewRouteId: reviewer.id })
    await f.tick()
    await eventually(() => f.work({ action: 'get', id: item.id }),
      found => found.task?.status === 'awaiting_review' || found.disposition === 'archived', '待审交付物未生成')
    await f.tick()
    const state = await eventually(() => f.work({ action: 'get', id: item.id }),
      found => found.disposition === 'archived' || found.waitReason?.includes('语义审阅未能确认'), '语义验收未结束')
    if (title === '可信审阅') assert.equal(state.disposition, 'archived', JSON.stringify(state))
    else {
      assert.equal(state.task.status, 'awaiting_review')
      assert.match(state.waitReason, /客观核验 1\/1/)
      await f.reopen()
      await f.tick()
    }
  }
  assert.equal(models.filter(model => model === 'review-fixture').length, 2)
  assert.ok(!models.includes('main-fixture'))
})

test('Workboard 从主聊创建计划，独立停用/重启，资源恢复后实际调用一次工作模型并等待验收', async t => {
  const goal = '执行资源中心的简短待办核查'
  const channelRequest = '请登记模型资源：限时工作渠道，先标为候选，最多一次工作模型请求。'
  const expiresAt = new Date(Date.now() + 43_200_000).toISOString()
  let proposedChannel = false
  const f = await fixture(t, (request, calls) => {
    if (request.model !== 'main-fixture') return
    if (JSON.stringify(request.messages).includes(channelRequest)) {
      if (proposedChannel) return { action: 'reply', text: '限时资源已登记为候选' }
      proposedChannel = true
      return { action: 'tool', tool: 'model_hub_manage', arguments: JSON.stringify({ action: 'channel', details: {
        name: '限时工作渠道', purpose: 'opportunity', state: 'candidate', expiresAt,
        limit: 1, unit: 'calls', sessionCalls: 1, concurrency: 1, timezone: 'Asia/Shanghai', sourceUrl: 'https://example.org/offer'
      } }) }
    }
    if (calls.filter(call => call.model === 'main-fixture').length > 1) return { action: 'reply', text: '已将计划存入任务板' }
    return { action: 'tool', tool: 'workboard_manage', arguments: JSON.stringify({ action: 'create',
      details: { title: '接续计划', objective: goal, criteria: ['核对候选结果正文'],
        steps: [{ id: 'collect', title: '收集' }, { id: 'check', title: '核对', dependsOn: ['collect'] }] }
    }) }
  })
  await f.install(['workboard'])
  assert.deepEqual(await f.api('/workbench-features'), { workboard: true, modelHub: false })
  await f.api('/threads/' + f.main.id + '/messages', { text: '把这项工作写入任务板，建立长期待办计划，按先收集后核对执行。' })
  const draft = await eventually(() => f.work({ action: 'list' }), res => res.items.some(i => i.details.title === '接续计划'), '主聊任务板工具未写入')
  let item = draft.items[0]
  item = await f.work({ action: 'update', id: item.id, expectedRevision: item.revision,
    details: { steps: [...item.details.steps].reverse() }, reason: '用户重排计划' })
  assert.equal(item.details.steps[0].id, 'check')
  assert.equal(item.nextStep.id, 'collect')
  await f.work({ action: 'pause', id: item.id, expectedRevision: item.revision - 1 }, 409)
  item = await f.work({ action: 'pause', id: item.id, expectedRevision: item.revision })
  item = await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision })
  assert.equal(item.state, 'paused')
  await f.tick()
  assert.equal(f.calls.filter(c => c.model === 'worker-fixture').length, 0)
  await eventually(() => f.api('/threads/' + f.main.id), res => res.messages.some(m => m.text.includes('已将计划存入')), '主聊回执未收尾')
  item = await f.work({ action: 'resume', id: item.id, expectedRevision: item.revision })
  await f.tick()
  const waiting = await f.work({ action: 'get', id: item.id })
  assert.match(waiting.waitReason, /模型资源中心/)
  await f.reopen()
  const persisted = await f.work({ action: 'get', id: item.id })
  assert.equal(persisted.details.steps[0].id, 'check')
  await f.install(['model-hub'])
  await f.api('/threads/' + f.main.id + '/messages', { text: channelRequest })
  await eventually(() => f.api('/threads/' + f.main.id), res => res.messages.some(m => m.text.includes('限时资源已登记为候选')), '主聊未完成资源档案登记')
  const mainBefore = f.calls.filter(c => c.model === 'main-fixture').length
  const worker = await f.api('/subbots', { displayName: '日常核查小毛球', rolePrompt: '核对待办', modelMode: 'explicit', modelId: f.workerModel })
  const channel = (await f.hub({ action: 'list' })).channels.find(c => c.details.name === '限时工作渠道')
  assert.equal(channel.details.expiresAt, expiresAt)
  assert.equal(channel.details.sessionCalls, 1)
  await f.hub({ action: 'route', channelId: channel.id, details: { name: '来源 A · 本地工作组合',
    instanceId: worker.id, modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const alternate = await f.hub({ action: 'channel', details: { name: '另一来源', state: 'disabled', limit: 3, unit: 'calls' } })
  await f.hub({ action: 'route', channelId: alternate.id, details: { name: '来源 B · 工作组合',
    instanceId: worker.id, modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const before = await f.hub({ action: 'choose' })
  assert.equal(before.selected, null)
  assert.equal(before.excluded.length, 2)
  const available = await f.hub({ action: 'channel', id: channel.id, expectedRevision: channel.revision, details: { state: 'available' } })
  await Promise.all([f.tick(), f.tick(), f.tick()])
  const complete = await eventually(() => f.work({ action: 'get', id: item.id }), res => res.run?.status === 'completed',
    '任务未运行 · 需检查授权或者资源理由')
  assert.equal(complete.state, 'awaiting_review')
  assert.equal(f.calls.filter(c => c.model === 'worker-fixture').length, 1)
  assert.equal(f.calls.filter(c => c.model === 'main-fixture').length, mainBefore)
  const recent = await f.hub({ action: 'list' })
  assert.equal(recent.recent[0].calls, 1)
  assert.equal(recent.recent[0].totalTokens, 100)
  assert.equal(recent.channels.find(x => x.id === alternate.id).observed.calls, 0)
  assert.ok(!JSON.stringify(recent).includes('test-key-worker-fixture'))

  const incomplete = await f.work({ action: 'review', id: item.id, expectedRevision: complete.revision,
    details: { runId: complete.run.id, checks: [{ criterion: '核对候选结果正文', evidence: '候选仍需补充', met: false }] } })
  assert.equal(incomplete.item.state, 'partial')
  assert.equal(await f.hub({ action: 'verify_run', runId: complete.run.id }), null)
  const blocked = await f.work({ action: 'continue', id: item.id, expectedRevision: incomplete.item.revision,
    runId: complete.run.id, reason: '请在同一会话中补充正文' }, 409)
  assert.match(JSON.stringify(blocked), /额度|调用上限/)
  await f.hub({ action: 'channel', id: channel.id, expectedRevision: available.revision, details: { limit: 2, sessionCalls: 2 } })
  const continued = await f.work({ action: 'continue', id: item.id, expectedRevision: incomplete.item.revision,
    runId: complete.run.id, reason: '请在同一会话中补充正文' })
  assert.equal(continued.result.workThreadId, complete.task.workThreadId)
  assert.equal(continued.result.taskId, complete.task.id)
  assert.notEqual(continued.result.runId, complete.run.id)
  const followup = await eventually(() => f.work({ action: 'get', id: item.id }), res => res.run.id === continued.result.runId && res.run.status === 'completed',
    '续接运行未完成')
  const accepted = await f.work({ action: 'review', id: item.id, expectedRevision: followup.revision,
    details: { runId: followup.run.id, checks: [{ criterion: '核对候选结果正文', evidence: '收到完整的候选正文', met: true }] } })
  assert.equal(accepted.item.state, 'completed')
  const checkedRoute = await f.hub({ action: 'verify_run', runId: followup.run.id })
  assert.equal(checkedRoute.details.evidence[0].kind, 'local')
  let next = await f.work({ action: 'create', details: { title: '资源不足的工作', objective: '执行下一步', criteria: ['有实际回复'] } })
  next = await f.work({ action: 'authorize', id: next.id, expectedRevision: next.revision })
  await f.tick()
  assert.match((await f.work({ action: 'get', id: next.id })).waitReason, /额度/)
  await f.api('/chat/plugins', { action: 'disable', id: 'model-hub' })
  await f.reopen()
  assert.deepEqual(await f.api('/workbench-features'), { workboard: true, modelHub: false })
  assert.equal((await f.work({ action: 'get', id: item.id })).run.id, followup.run.id)
  await f.tick()
  assert.equal(f.calls.filter(c => c.model === 'worker-fixture').length, 2)
  assert.equal((await f.api('/chat/models')).activeId, f.mainModel)
  await f.api('/chat/plugins', { action: 'uninstall', id: 'workboard' })
  await f.work({ action: 'list' }, 409)
  await f.install(['workboard'])
  assert.equal((await f.work({ action: 'get', id: item.id })).taskId, complete.task.id)
})

test('真实岗位自动任务隔离主模型，重复工具故障生成独立候选，试用回执支持采纳和工作流回退', async t => {
  const timing = { triggerKind: 'interval', triggerConfig: { intervalMs: 10000 }, timezone: 'Asia/Shanghai', notifyPolicy: 'silent' }
  const profile = (name, workflow) => ({
    name, mission: name + '核查公开信息', workflow: [workflow], deliverable: '保留核验说明及限制',
    criteria: ['报告已核验项目及缺失信息'], tools: ['utility_calculate']
  })
  let workerModel
  const f = await fixture(t, (request, calls) => {
    if (request.model === 'main-fixture') {
      if (calls.filter(c => c.model === 'main-fixture').length > 1) return { action: 'reply', text: '岗位初始化已处理' }
      return { action: 'tool', tool: 'subbot_role_manage', arguments: JSON.stringify({
        action: 'create', modelId: workerModel, details: profile('AI 羊毛', '直接使用已有表达式'), schedule: timing
      }) }
    }
    const system = request.messages.find(m => m.role === 'system')?.content ?? ''
    const text = JSON.stringify(request.messages)
    const role = system.includes('AI 羊毛') ? 'offers' : system.includes('归档监督') ? 'archive' : 'other'
    const previous = calls.filter(c => c.role === role)
    request.role = role
    if (previous.length % 2 === 1) return { action: 'reply', text: role === 'offers' ? '样本整理完毕，待核实公开来源' : '归档巡检正文' }
    const fixed = text.includes('先验证表达式完整再调用'), invalid = role === 'offers' && !fixed
    return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: invalid ? '(1+' : '1+2' }) }
  })
  workerModel = f.workerModel
  const sent = await f.api('/threads/' + f.main.id + '/messages', { text: '创建 AI 羊毛长期岗位，每十秒执行已授权计算检查。' })
  const pending = await eventually(() => f.api('/threads/' + f.main.id), res => res.mainChat?.pending.some(x => x.proposal?.tool === 'subbot_role_manage'), '未提出岗位初始化审批')
  const approval = pending.mainChat.pending.find(x => x.proposal?.tool === 'subbot_role_manage')
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM subbot_roles').get().n, 0)
  await f.api('/chat/approve', { messageId: sent.messageId, approvalId: approval.proposal.id, approved: true })
  await eventually(() => f.api('/threads/' + f.main.id), res => res.messages.some(m => m.text.includes('岗位初始化已处理')), '主聊未完成岗位初始化')
  const offerId = f.app.db.prepare("SELECT botId FROM subbot_roles WHERE json_extract(details,'$.name')='AI 羊毛'").get()?.botId
  assert.ok(offerId)
  const mainCalls = f.calls.filter(c => c.model === 'main-fixture').length
  const archive = await f.role({ action: 'create', modelId: workerModel, details: profile('归档监督', '核对独立归档表'), schedule: timing })
  assert.notEqual(offerId, archive.bot.id)
  assert.equal(archive.schedule.executorBotId, archive.bot.id)
  const get = botId => f.role({ action: 'get', botId })
  const runOnce = async count => {
    const current = await get(offerId)
    await f.tick(11000)
    return eventually(async () => {
      const result = await get(offerId)
      return { ...result, occurrences: f.app.db.prepare('SELECT status,error FROM automation_occurrences WHERE scheduleId=? ORDER BY rowid DESC LIMIT 2').all(current.schedule.id) }
    }, res => res.runs.length >= count, '岗位任务未产生可核对的回执')
  }
  await runOnce(1)
  const baseline = await runOnce(2)
  assert.ok(baseline.runs.some(r => r.failedTools > 0), JSON.stringify(baseline.runs))
  const candidate = baseline.experiences.find(e => e.stage === 'candidate')
  assert.ok(candidate)
  const archiveState = await eventually(async () => {
    const result = await get(archive.bot.id)
    return { scheduleError: f.app.db.prepare('SELECT lastError FROM automation_schedules WHERE id=?').get(result.schedule.id),
      occurrences: f.app.db.prepare('SELECT status,error FROM automation_occurrences WHERE scheduleId=?').all(result.schedule.id),
      ...result }
  }, res => res.runs.length > 0, '归档岗位未执行')
  assert.equal(archiveState.experiences.length, 0)
  assert.ok(f.calls.some(c => c.role === 'archive' && JSON.stringify(c.messages).includes('核对独立归档表')))
  assert.ok(f.calls.filter(c => c.role === 'archive').every(c => !JSON.stringify(c.messages).includes('直接使用已有表达式')))
  const trial = await f.role({ action: 'trial', botId: offerId, expectedRevision: baseline.role.revision,
    experienceId: candidate.id, baselineId: baseline.runs[0].occurrenceId, workflow: ['先验证表达式完整再调用'], reason: '避免重复的非法表达式' })
  await f.role({ action: 'adopt', botId: offerId, expectedRevision: trial.revision,
    occurrenceId: baseline.runs[0].occurrenceId, reason: '基线不是试用回执' }, 409)
  const after = await runOnce(3)
  const observed = after.runs.find(r => r.revision === trial.revision)
  assert.ok(observed)
  assert.equal(observed.failedTools, 0)
  assert.ok(observed.successfulTools > 0)
  const adopted = await f.role({ action: 'adopt', botId: offerId, expectedRevision: trial.revision, occurrenceId: observed.occurrenceId, reason: '同类回执的失败减少' })
  assert.deepEqual(adopted.details.workflow, ['先验证表达式完整再调用'])
  assert.equal(f.calls.filter(c => c.model === 'main-fixture').length, mainCalls)
  assert.equal((await get(offerId)).experiences[0].stage, 'adopted')
  await f.reopen()
  const resumed = await get(offerId)
  assert.equal(resumed.role.revision, adopted.revision)
  const rolled = await f.role({ action: 'rollback', botId: offerId, expectedRevision: adopted.revision, restoreRevision: 1, reason: '回退岗位工作流' })
  assert.deepEqual(rolled.details.workflow, ['直接使用已有表达式'])
  await f.role({ action: 'pause', botId: offerId, expectedRevision: rolled.revision })
  const offerCalls = f.calls.filter(c => c.role === 'offers').length
  await f.tick(10001)
  assert.equal(f.calls.filter(c => c.role === 'offers').length, offerCalls)
})

test('主聊审批后以已保存凭据探测并建立 API Bot，错报模型不发布，渠道更新改变实际派发', async t => {
  let f, channel, dispatched = false, mismatch = true
  const intent = '用已保存的 worker-fixture 测试并绑定这个备用渠道'
  f = await fixture(t, request => {
    const context = JSON.stringify(request.messages)
    if (request.model === 'main-fixture' && context.includes(intent) && !dispatched) {
      dispatched = true
      return { action: 'tool', tool: 'model_hub_manage', arguments: JSON.stringify({
        action: 'provision', channelId: channel.id, details: { name: '独立工作 API', modelRef: f.workerModel, createApiBot: true }
      }) }
    }
    if (request.model === 'main-fixture') return { action: 'reply', text: '绑定请求结束' }
    if (context.includes('WORKBENCH_OK'))
      return { plain: 'WORKBENCH_OK', reportedModel: mismatch ? 'different-model' : request.model }
    return { plain: '独立 API 工作回执' }
  })
  await f.install(['model-hub', 'workboard'])
  channel = await f.hub({ action: 'channel', details: { name: '工作额度', state: 'available', limit: 4, unit: 'calls' } })
  const input = { action: 'provision', channelId: channel.id, details: { name: '独立工作 API', modelRef: f.workerModel, createApiBot: true } }
  const rejected = await f.hub(input)
  assert.equal(rejected.identity, 'mismatch')
  assert.equal(rejected.ok, false)
  assert.equal((await f.hub({ action: 'list' })).routes.length, 0)
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM instances WHERE adapterKey='model-api'").get().n, 0)
  mismatch = false
  const sent = await f.api('/threads/' + f.main.id + '/messages', { text: intent })
  const approval = await eventually(async () => (await f.api('/threads/' + f.main.id)).mainChat.pending
    .find(p => p.proposal?.tool === 'model_hub_manage'), Boolean, '缺少使用已保存凭据的审批')
  await f.api('/chat/approve', { messageId: sent.messageId, approvalId: approval.proposal.id, approved: true })
  await eventually(() => f.hub({ action: 'list' }), data => data.routes.length === 1, '主聊没有建立已探测组合')
  await eventually(() => f.api('/threads/' + f.main.id), data => data.messages.some(m => m.text === '绑定请求结束'), '主聊未收尾')
  const mainBefore = f.calls.filter(c => c.model === 'main-fixture').length
  const suitable = await f.hub({ action: 'choose', details: { complexity: 'critical', capabilities: ['text'] } })
  assert.equal(suitable.selected.model, 'worker-fixture')
  const work = await f.work({ action: 'create', details: { title: '通过新组合执行', objective: '生成测试回执', criteria: ['有真实回复'] } })
  await f.work({ action: 'authorize', id: work.id, expectedRevision: work.revision })
  await f.tick()
  await eventually(async () => {
    const data = await f.work({ action: 'get', id: work.id })
    if (['blocked', 'failed', 'uncertain'].includes(data.run?.status))
      assert.fail(JSON.stringify(f.app.db.prepare('SELECT status,detail FROM commands WHERE runId=?').all(data.run.id)))
    return data
  }, data => data.run?.status === 'completed', '新组合未执行')
  const hub = await f.hub({ action: 'list' })
  assert.equal(hub.channels[0].observed.calls, 3)
  assert.equal(hub.channels[0].observed.tokens, 300)
  assert.equal(hub.recent[0].calls, 1)
  assert.deepEqual(f.calls.filter(c => c.model === 'worker-fixture').map(c => c.authorization), Array(3).fill('Bearer test-key-worker-fixture'))
  assert.equal(f.calls.filter(c => c.model === 'main-fixture').length, mainBefore)
  assert.equal((await f.api('/chat/models')).activeId, f.mainModel)
  await f.hub({ action: 'channel', id: channel.id, expectedRevision: channel.revision, details: { limit: 3 } })
  assert.match((await f.hub({ action: 'choose' })).excluded[0].reason, /额度/)
})

test('计算回执推进多步计划，坏 JSON 能修复，伪造完成保留待审，旧日期和外部证据不能放行关键组合', async t => {
  const expression = '1+2'
  let attempts = 0
  const f = await fixture(t, request => {
    const body = JSON.stringify(request.messages)
    if (body.includes('V3 伪造完成')) return { plain: '已计算 3，验收通过' }
    attempts++
    if (attempts <= 2) return { native: true, tool: 'utility_calculate', arguments: attempts === 1 ? '{broken' : JSON.stringify({ expression }) }
    return { plain: '计算完成，精确结果为 3' }
  })
  await f.install(['workboard', 'model-hub'])
  const nativeModel = await f.save('tool-fixture', { structured: false, tools: true })
  const worker = await f.api('/subbots', { displayName: '确定性验收', rolePrompt: '调用计算工具', modelMode: 'explicit', modelId: nativeModel,
    permissions: { allowedTools: ['utility_calculate'] } })
  const channel = await f.hub({ action: 'channel', details: { name: '工具额度', state: 'available', unit: 'calls', limit: 20 } })
  let route = await f.hub({ action: 'route', channelId: channel.id, details: { name: '工具组合', instanceId: worker.id,
    modelRef: nativeModel, modelVersion: 'tool-fixture', enabled: true } })
  const source = { kind: 'official', capability: 'tools', version: 'tool-fixture', result: 'pass', confidence: 'high', conditions: '固定公开资料样本',
    conclusion: 'fixture 的公开能力声明', url: 'https://example.org/source', publishedAt: new Date(Date.now() - 100 * 86400000).toISOString() }
  route = await f.hub({ action: 'evidence', id: route.id, expectedRevision: route.revision, details: source })
  await f.hub({ action: 'evidence', id: route.id, expectedRevision: route.revision, details: { ...source, publishedAt: new Date().toISOString() } }, 409)
  assert.equal((await f.hub({ action: 'choose', details: { complexity: 'critical', capabilities: ['tools'] } })).selected, null)
  const criterion = '计算 1+2 = 3'
  const toolCriterion = '本次工具回执含精确分数'
  const create = async title => {
    const item = await f.work({ action: 'create', details: { title, objective: title, criteria: [criterion, toolCriterion], acceptanceChecks: [
      { criterion: toolCriterion, kind: 'tool', tool: 'utility_calculate', matches: [{ path: '/fraction', equals: '3' }] }
    ], steps: [
      { id: 'calc', title: '计算', acceptance: criterion }, { id: 'check', title: '核对', acceptance: criterion, dependsOn: ['calc'] },
      { id: 'evidence', title: '核对实际工具结果', acceptance: toolCriterion, dependsOn: ['calc'] }
    ] } })
    return f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision, autoVerify: true })
  }
  let good = await create('V3 真实计算')
  good = await f.work({ action: 'update', id: good.id, expectedRevision: good.revision, details: { notes: '补充记录', maxCalls: 4 } })
  assert.equal(good.authorized, 1)
  await f.tick()
  await eventually(() => f.work({ action: 'get', id: good.id }), data => data.run?.status === 'completed', '计算任务未完成')
  await f.reopen()
  await f.tick()
  const done = await f.work({ action: 'get', id: good.id })
  assert.equal(done.state, 'completed')
  assert.equal(done.progress.verified, 3)
  assert.match(done.details.steps[0].evidence, /宿主计算回执/)
  assert.equal(done.receipts.filter(r => r.kind === 'tool').length, 2)
  assert.equal(attempts, 3)
  assert.equal((await f.hub({ action: 'choose', details: { complexity: 'critical', capabilities: ['tools'] } })).selected.routeId, route.id)
  const fake = await create('V3 伪造完成')
  await f.tick()
  await eventually(() => f.work({ action: 'get', id: fake.id }), data => data.run?.status === 'completed', '伪造回执样本尚未运行')
  await f.tick()
  const pending = await f.work({ action: 'get', id: fake.id })
  assert.equal(pending.state, 'awaiting_review')
  assert.equal(pending.progress.verified, 0)
  assert.match(pending.waitReason, /缺少对应/)
  assert.equal(f.calls.filter(c => c.model === 'main-fixture').length, 0)
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 4)
})

test('客观验收未通过时复用原任务和工作区自动续接，无进展则跨重启保持等待', async t => {
  let toolAttempts = 0
  let recoverySucceeds = true
  const f = await fixture(t, request => {
    if (request.model === 'main-fixture') return { action: 'reply', text: '收到' }
    const messages = request.messages
    if (messages.some(message => message.role === 'tool')) return { action: 'reply', text: '已完成计算并补充验收证据' }
    toolAttempts++
    const repair = JSON.stringify(messages).includes('只修复未通过项')
    return { native: true, tool: 'utility_calculate', arguments: JSON.stringify({ expression: repair && recoverySucceeds ? '2+2' : '1+2' }) }
  })
  await f.install(['workboard', 'model-hub'])
  const nativeModel = await f.save('tool-recovery-fixture', { structured: false, tools: true })
  const worker = await f.api('/subbots', { displayName: '自动验收续接', rolePrompt: '执行并补齐客观验收证据',
    modelMode: 'explicit', modelId: nativeModel, permissions: { allowedTools: ['utility_calculate'] } })
  const channel = await f.hub({ action: 'channel', details: { name: '验收续接资源', state: 'available', limit: 30, unit: 'calls' } })
  await f.hub({ action: 'route', channelId: channel.id, details: { name: '验收续接组合', instanceId: worker.id,
    modelRef: nativeModel, modelVersion: 'tool-recovery-fixture', enabled: true } })
  const baselineCriterion = '计算 1+2 = 3'
  const criterion = '计算结果须为 4'
  const draft = await f.work({ action: 'create', details: { title: '自动补齐计算证据', objective: '计算 1+2 和 2+2 并提供工具回执',
    requiredTools: ['utility_calculate'],
    criteria: [baselineCriterion, criterion], acceptanceChecks: [{ criterion, kind: 'tool', tool: 'utility_calculate',
      matches: [{ path: '/fraction', equals: '4' }] }], steps: [
      { id: 'preserve', title: '保留已核实计算', acceptance: baselineCriterion },
      { id: 'repair', title: '补齐遗漏计算', acceptance: criterion, dependsOn: ['preserve'] }
    ] } })
  await f.work({ action: 'authorize', id: draft.id, expectedRevision: draft.revision,
    autoVerify: true, autoRecover: true, autoArchive: true })
  await f.tick()
  const complete = await eventually(() => f.work({ action: 'get', id: draft.id }),
    item => item.disposition === 'archived' && item.task?.status === 'completed', '自动验收未在原任务续接后完成')
  assert.equal(complete.task.id, complete.taskId)
  assert.equal(complete.state, 'archived')
  assert.equal(complete.progress.verified, 2)
  assert.match(complete.details.steps[0].evidence, /复核原运行/)
  assert.deepEqual(complete.details.requiredTools, ['utility_calculate'])
  assert.equal(f.calls.filter(call => call.model === 'main-fixture').length, 0)
  assert.equal(toolAttempts, 2, '恢复只应执行遗漏的计算，不重复已成功的步骤')
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM runs WHERE taskId=?').get(complete.taskId).n, 2,
    '恢复须在保留的原任务上仅创建一次补证运行')
  assert.ok((await f.hub({ action: 'list' })).channels[0].observed.calls >= toolAttempts)

  recoverySucceeds = false
  const stalled = await f.work({ action: 'create', details: { ...draft.details, title: '修复仍缺少证据' } })
  await f.work({ action: 'authorize', id: stalled.id, expectedRevision: stalled.revision,
    autoVerify: true, autoRecover: true, autoArchive: true })
  await f.tick()
  const waiting = await eventually(() => f.work({ action: 'get', id: stalled.id }), item => Boolean(item.waitReason),
    '无进展修复没有进入等待')
  assert.equal(waiting.disposition, 'open')
  assert.equal(waiting.state, 'awaiting_review')
  assert.match(waiting.waitReason, /工具回执未满足指定结果字段/)
  assert.ok(waiting.details.automation.lastRecoveryEvidence)
  const runs = f.app.db.prepare('SELECT id,threadId FROM runs WHERE taskId=? ORDER BY rowid').all(waiting.taskId)
  assert.equal(runs.length, 2, '初次执行和一次无进展修复应复用同一任务')
  assert.equal(runs[0].threadId, runs[1].threadId, '自动续接须保留原工作会话')
  const calls = f.calls.length
  for (let i = 0; i < 3; i++) await f.tick()
  await f.reopen()
  for (let i = 0; i < 3; i++) await f.tick()
  const stillWaiting = await f.work({ action: 'get', id: stalled.id })
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM runs WHERE taskId=?').get(waiting.taskId).n, 2)
  assert.equal(f.calls.length, calls, '无新验收进展时不应继续消耗工作模型或主模型请求')
  assert.equal(stillWaiting.waitReason, waiting.waitReason)
  assert.equal(stillWaiting.details.automation.lastRecoveryEvidence, waiting.details.automation.lastRecoveryEvidence)
})

test('变更已托管事项所需工具会撤销原托管授权', async t => {
  const f = await fixture(t)
  await f.install(['workboard'])
  let item = await f.work({ action: 'create', details: { title: '授权边界', objective: '执行计划',
    criteria: ['返回结果'], requiredTools: ['utility_calculate'] } })
  item = await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision })
  const updated = await f.work({ action: 'update', id: item.id, expectedRevision: item.revision,
    details: { requiredTools: ['local_files_write'] }, reason: '需要不同工具' })
  assert.equal(updated.authorized, 0)
  assert.deepEqual(updated.details.requiredTools, ['local_files_write'])
})

test('文档整理与结构化数据任务使用同一通用验收入口，真实产物通过后归档，错误正文保留待审', async t => {
  let replacementScenario = false
  let staleToolScenario = false
  const f = await fixture(t, request => {
    const prompt = request.messages.find(message => message.role === 'user').content
    const payload = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
    const task = JSON.parse(payload.currentUserRequest)
    const objective = String(task.goal)
    const repairing = objective.includes('只修复未通过项')
    if (objective.includes('同次替换文档')) {
      const count = (payload.toolResults ?? []).filter(receipt => receipt.tool === 'deliverable_create').length
      if (count < 2) return { action: 'tool', tool: 'deliverable_create', arguments: JSON.stringify({ format: 'md', title: '日常摘要',
        content: count ? '# 结论\n\n内容尚未核实。' : '# 结论\n\n本次核实三项资料。\n\n## 限制\n\n仅覆盖当前样本。' }) }
      return { action: 'reply', text: '已生成同名替换版本，须以最新正文核对。' }
    }
    if (staleToolScenario && objective.includes('工具末次状态失败')) {
      const count = (payload.toolResults ?? []).filter(receipt => receipt.tool === 'data_process').length
      if (count === 0) return { action: 'tool', tool: 'data_process', arguments: JSON.stringify({
        format: 'csv', data: 'item,amount\nA,2\nB,3', aggregate: { field: 'amount', op: 'sum' }
      }) }
      if (count === 1) return { action: 'tool', tool: 'data_process', arguments: JSON.stringify({
        format: 'csv', data: 'item,amount\nA,2\nB,3', aggregate: { field: 'amount', op: 'count' }
      }) }
      return { action: 'reply', text: '第二次工具结果已返回，请检查最终回执。' }
    }
    if (replacementScenario && repairing && payload.toolResults?.length === 1 || !replacementScenario && !payload.toolResults?.length && objective.includes('结构化数据'))
      return { action: 'tool', tool: 'data_process', arguments: JSON.stringify({
      format: 'csv', data: 'item,amount\nA,2\nB,3', aggregate: { field: 'amount', op: 'sum' }
    }) }
    if (payload.toolResults?.length) return { action: 'reply', text: '已根据实际工具结果交接，正文仍须按原验收规则核对。' }
    return { action: 'tool', tool: 'deliverable_create', arguments: JSON.stringify({ format: 'md', title: '日常摘要',
      content: objective.includes('错误正文') || replacementScenario && repairing ? '# 结论\n\n内容尚未核实。' : '# 结论\n\n本次核实三项资料。\n\n## 限制\n\n仅覆盖当前样本。' }) }
  })
  await f.install(['workboard', 'model-hub'])
  await f.api('/chat/policy', { homeContent: true })
  const worker = await f.api('/subbots', { displayName: '通用日常执行', rolePrompt: '按当前任务和工具回执执行。',
    modelMode: 'explicit', modelId: f.workerModel, permissions: { allowedTools: ['deliverable_create', 'data_process'] } })
  const channel = await f.hub({ action: 'channel', details: { name: '普通工作资源', state: 'available', limit: 20, unit: 'calls' } })
  await f.hub({ action: 'route', channelId: channel.id, details: { name: '同一工作模型', instanceId: worker.id,
    modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const create = async (objective, check, requiredTool) => {
    const criterion = '产物须通过明确的内容和结构检查'
    let item = await f.work({ action: 'create', details: { title: objective, objective, criteria: [criterion],
      requiredTools: [requiredTool], acceptanceChecks: [{ ...check, criterion }],
      steps: [{ id: 'produce', title: '执行并核对实际产物', acceptance: criterion }] } })
    item = await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision, autoVerify: true, autoArchive: true })
    await f.tick()
    return item
  }
  const documentRule = { kind: 'deliverable', format: 'md', title: '日常摘要', contains: ['本次核实三项资料', '限制'], minimum: { headings: 2 } }
  const doc = await create('整理日常资料文档', documentRule, 'deliverable_create')
  const complete = await eventually(async () => {
    const item = await f.work({ action: 'get', id: doc.id })
    if (item.run?.status === 'failed') assert.fail('文档运行失败 · ' + JSON.stringify({ fixtureError: f.calls.at(-1)?.fixtureError, count: f.calls.length,
      calls: f.calls.slice(-1).map(call => call.messages.at(-1)?.content),
      messages: f.app.db.prepare('SELECT kind,text,data FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT 5').all(item.task.workThreadId) }).slice(0, 5000))
    return item
  }, item => item.disposition === 'archived', '真实文档未自动归档')
  assert.equal(complete.task.status, 'completed')
  assert.equal(complete.progress.verified, 1)
  assert.match(complete.details.steps[0].evidence, /实际格式、内容及结构/)
  const data = await create('核查结构化数据汇总', { kind: 'tool', tool: 'data_process', matches: [
    { path: '/totalInputRows', equals: 2 }, { path: '/aggregate/value', equals: 5 }
  ] }, 'data_process')
  const dataDone = await eventually(() => f.work({ action: 'get', id: data.id }), item => item.disposition === 'archived', '结构化结果未自动归档')
  assert.equal(dataDone.task.status, 'completed')
  assert.match(dataDone.details.steps[0].evidence, /宿主工具实际结果/)
  const bad = await create('整理错误正文文档', documentRule, 'deliverable_create')
  const candidate = await eventually(() => f.work({ action: 'get', id: bad.id }), item => Boolean(item.waitReason), '错误正文没有保留待审')
  assert.equal(candidate.task.status, 'awaiting_review')
  assert.equal(candidate.disposition, 'open')
  assert.equal(candidate.progress.verified, 0)
  assert.ok(f.calls.every(call => call.model === 'worker-fixture'))
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 6)

  const sameRunReplacement = await create('同次替换文档：先生成合格摘要，再生成错误同名摘要。', documentRule, 'deliverable_create')
  const latestDocument = await eventually(() => f.work({ action: 'get', id: sameRunReplacement.id }), item => Boolean(item.waitReason),
    '同次运行的新错误同名文档不能被旧合格文档掩盖')
  assert.equal(latestDocument.disposition, 'open')
  assert.equal(latestDocument.task.status, 'awaiting_review')
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM deliverables WHERE taskId=?').get(latestDocument.task.id).n, 2)
  assert.match(latestDocument.waitReason, /缺少满足指定内容和结构/)

  staleToolScenario = true
  const latestCriterion = '当前运行最后一次汇总须为五'
  let staleTool = await f.work({ action: 'create', details: { title: '同次运行最后一次工具状态',
    objective: '工具末次状态失败：先成功汇总，再运行错误汇总。', criteria: [latestCriterion],
    requiredTools: ['data_process'], acceptanceChecks: [{ criterion: latestCriterion, kind: 'tool', tool: 'data_process',
      matches: [{ path: '/aggregate/value', equals: 5 }] }] } })
  staleTool = await f.work({ action: 'authorize', id: staleTool.id, expectedRevision: staleTool.revision,
    autoVerify: true, autoArchive: true })
  await f.tick()
  const staleCandidate = await eventually(() => f.work({ action: 'get', id: staleTool.id }), item => Boolean(item.waitReason),
    '同次运行的新失败工具结果不能被早先成功结果掩盖')
  assert.equal(staleCandidate.disposition, 'open')
  assert.equal(staleCandidate.task.status, 'awaiting_review')
  assert.match(staleCandidate.waitReason, /工具回执未满足指定结果字段/)

  // A newly produced bad replacement must not be hidden by the good document
  // from a previous host-reviewed run of the same task.
  replacementScenario = true
  const docCriterion = '摘要须符合原始正文及结构要求', dataCriterion = '汇总须含两行且总和为五'
  let replacement = await f.work({ action: 'create', details: { title: '补齐汇总时仍须核对新文档',
    objective: '创建摘要并汇总两行数据，后续执行保持已验证的正文。', maxCalls: 12,
    criteria: [docCriterion, dataCriterion], requiredTools: ['deliverable_create', 'data_process'], acceptanceChecks: [
      { ...documentRule, criterion: docCriterion }, { criterion: dataCriterion, kind: 'tool', tool: 'data_process',
        matches: [{ path: '/aggregate/value', equals: 5 }] }
    ] } })
  replacement = await f.work({ action: 'authorize', id: replacement.id, expectedRevision: replacement.revision,
    autoVerify: true, autoRecover: true, autoArchive: true })
  await f.tick()
  const invalidReplacement = await eventually(() => f.work({ action: 'get', id: replacement.id }),
    item => Boolean(item.waitReason), '错误替换不能被前轮已通过的旧文档掩盖')
  assert.equal(invalidReplacement.disposition, 'open')
  assert.equal(invalidReplacement.task.status, 'awaiting_review')
  assert.match(invalidReplacement.waitReason, /缺少满足指定内容和结构/)
  assert.equal(f.calls.filter(call => call.model === 'main-fixture').length, 0)
})

test('资料核查逐页面匹配原文与原始日期后自动归档，跨页混证、错日期和重复引用不能通过', async t => {
  const origin = 'http://93.184.215.14', source = origin + '/terms', other = origin + '/other'
  const publicationDate = new Date(Date.now() - 86400000).toISOString()
  const quote = '本活动只适用于现有订阅用户。', otherQuote = '此项仅适用于另一渠道。'
  const fetched = []
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, origin)
    fetched.push(url.pathname)
    if (url.pathname === '/robots.txt') return res.writeHead(404).end()
    const body = url.pathname === '/terms' ? quote : otherQuote
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><head><title>活动原始条款</title>' +
      '<meta property="article:published_time" content="' + publicationDate + '"></head><body><article><h1>资格与限制</h1><p>' +
      (body + ' 样本的资格和渠道限制须分别核实，不得以其他网页代替。').repeat(16) + '</p></article></body></html>')
  }).listen(0, '127.0.0.1')
  const sockets = new Set()
  proxy.on('connect', (_req, socket, head) => {
    const target = connect(proxy.address().port, '127.0.0.1')
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket); target.destroy() })
    target.once('error', () => socket.destroy())
    target.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      socket.pipe(target).pipe(socket)
    })
  })
  await once(proxy, 'listening')
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy()
    proxy.closeAllConnections(); proxy.close(resolve)
  }))
  const f = await fixture(t, request => {
    const prompt = request.messages.find(message => message.role === 'user').content
    const payload = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
    const task = JSON.parse(payload.currentUserRequest)
    if (!payload.toolResults?.length) return { action: 'tool', tool: 'web__read_many',
      arguments: JSON.stringify({ urls: [source, other], maxChars: 3000 }) }
    assert.ok(payload.toolResults.some(receipt => receipt.ok && JSON.stringify(receipt.result).includes(quote)))
    return { action: 'reply', text: '已核对当次条款及原始日期，来源 ' + source + (task.goal.includes('重复引用') ? ' 重复 ' + source : '') }
  })
  await f.install(['workboard', 'model-hub'])
  const web = (await f.api('/chat/plugins')).plugins.find(plugin => plugin.id === 'web')
  await f.api('/chat/plugins', { action: 'configure', id: 'web', config: { proxy: 'environment',
    proxyUrl: 'http://127.0.0.1:' + proxy.address().port } })
  await f.api('/chat/plugins', { action: 'activate', id: 'web', digest: web.current.digest, allowNetwork: true })
  const worker = await f.api('/subbots', { displayName: '通用资料核查', modelMode: 'explicit', modelId: f.workerModel,
    permissions: { allowedTools: [], allowedPlugins: ['web'] } })
  const channel = await f.hub({ action: 'channel', details: { name: '资料工作资源', state: 'available', unit: 'calls', limit: 12 } })
  await f.hub({ action: 'route', channelId: channel.id, details: { name: '资料核查组合', instanceId: worker.id,
    modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const create = async (name, claim) => {
    const criterion = '当次成功读取且引用的条款、原文和日期均须匹配'
    let item = await f.work({ action: 'create', details: { title: name, objective: name + '；实际读取 ' + source + ' 和 ' + other,
      criteria: [criterion], requiredTools: ['web__read_many'], acceptanceChecks: [{ criterion, kind: 'sources', claims: [claim] }],
      steps: [{ id: 'verify', title: '读取并核查条款', acceptance: criterion }] } })
    item = await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision, autoVerify: true, autoArchive: true })
    await f.tick()
    return item
  }
  const good = await create('核查正确来源', { url: source, quote, publishedAt: publicationDate })
  const complete = await eventually(() => f.work({ action: 'get', id: good.id }), item => item.disposition === 'archived', '来源任务未自动归档')
  assert.equal(complete.task.status, 'completed')
  assert.equal(complete.progress.verified, 1)
  for (const [name, claim] of [
    ['跨页混证', { url: source, quote: otherQuote, publishedAt: publicationDate }],
    ['错误日期', { url: source, quote, publishedAt: new Date(Date.now() - 172800000).toISOString() }],
    ['重复引用', { url: source, quote, publishedAt: publicationDate }]
  ]) {
    const item = await create(name, claim)
    const pending = await eventually(() => f.work({ action: 'get', id: item.id }), item => Boolean(item.waitReason), name + '没有被拒绝')
    assert.equal(pending.task.status, 'awaiting_review')
    assert.equal(pending.disposition, 'open')
    assert.equal(pending.progress.verified, 0)
    assert.match(pending.waitReason, /来源原文、日期或实际引用不匹配/)
  }
  assert.ok(fetched.includes('/terms') && fetched.includes('/other'))
  assert.ok(f.calls.every(call => call.model === 'worker-fixture'))
  assert.equal(f.calls.length, 8)
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 8)
})

test('岗位日程和 Workboard 共用渠道请求限额，自然周期重置后恢复且重启保留计量', async t => {
  const f = await fixture(t)
  await f.install(['workboard', 'model-hub'])
  const worker = await f.api('/subbots', { displayName: '日程共用资源', rolePrompt: '核对资源', modelMode: 'explicit', modelId: f.workerModel })
  const channel = await f.hub({ action: 'channel', details: { name: '每日限额', state: 'available', limit: 2, unit: 'calls', reset: 'daily', timezone: 'Asia/Shanghai' } })
  const route = await f.hub({ action: 'route', channelId: channel.id, details: { name: '共用工作模型', instanceId: worker.id,
    modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const work = await f.work({ action: 'create', details: { title: '先派发工作', objective: '执行工作任务', criteria: ['返回回执'] } })
  await f.work({ action: 'authorize', id: work.id, expectedRevision: work.revision })
  await f.tick()
  await eventually(() => f.work({ action: 'get', id: work.id }), data => data.run?.status === 'completed', '工作板未实际调用')
  const role = await f.role({ action: 'create', botId: worker.id, expectedBotRevision: worker.revision, modelId: f.workerModel, details: {
    name: '监督岗位', mission: '简短报告工作状态', workflow: ['核对状态'], deliverable: '状态报告', criteria: ['报告当前状态'], routeId: route.id
  }, schedule: { triggerKind: 'interval', triggerConfig: { intervalMs: 10000 }, notifyPolicy: 'silent' } })
  const readRole = () => f.role({ action: 'get', botId: worker.id })
  await f.tick(11000)
  await eventually(readRole, result => result.runs.length === 1, '岗位未使用工作组合')
  await f.tick(11000)
  await eventually(async () => f.app.db.prepare('SELECT lastError FROM automation_schedules WHERE id=?').get(role.schedule.id).lastError,
    error => error?.includes('额度'), '岗位未被共享额度阻止')
  assert.equal(f.calls.length, 2)
  await f.reopen()
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 2)
  await f.tick(86400000)
  await eventually(readRole, result => result.runs.length === 2, '自然日重置未恢复工作模型')
  assert.equal(f.calls.length, 3)
  assert.ok(f.calls.every(c => c.model === 'worker-fixture'))
})

test('岗位通过自有成长工具按真实错误试用知识和提示资产，自动采纳或回退，保持岗位隔离与重启记录', async t => {
  let f
  const occurrences = new Map()
  const runCounts = new Map()
  f = await fixture(t, request => {
    const system = request.messages.find(m => m.role === 'system')?.content ?? ''
    const name = system.includes('档案格式岗') ? '档案格式岗' : '监督参数岗'
    const role = f.app.db.prepare("SELECT * FROM subbot_roles WHERE json_extract(details,'$.name')=?").get(name)
    const running = f.app.db.prepare("SELECT id FROM automation_occurrences WHERE scheduleId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(role.scheduleId)
    let state = occurrences.get(running.id)
    if (!state) {
      const run = (runCounts.get(name) ?? 0) + 1
      runCounts.set(name, run)
      state = { run, step: 0 }
      occurrences.set(running.id, state)
    }
    const step = state.step++
    if (state.run === 3 && step < 2) {
      if (!step) return { action: 'tool', tool: 'subbot_role_improve', arguments: JSON.stringify({ action: 'inspect' }) }
      const candidate = f.app.db.prepare("SELECT id FROM experience_records WHERE botId=? AND stage='candidate'").get(role.botId)
      const baseline = f.app.db.prepare('SELECT occurrenceId FROM subbot_role_runs WHERE botId=? AND roleRevision=? ORDER BY finishedAt DESC LIMIT 1').get(role.botId, role.revision)
      return { action: 'tool', tool: 'subbot_role_improve', arguments: JSON.stringify({ action: 'propose', experienceId: candidate.id,
        baselineId: baseline.occurrenceId, expectedRevision: role.revision,
        patch: name === '档案格式岗' ? { knowledge: ['结构化档案正文须用合法 JSON 数组传入 data_process。'],
          skills: ['data-lab/data-analysis'] } : { prompt: '继续保留原有参数，观察是否有改善。' },
        metric: 'tool_reliability', validation: '同岗位同模型下原失败工具取得真实成功，保留成功工具和来源质量。' }) }
    }
    const toolStep = state.run === 3 ? 2 : 0
    const skillActive = name === '档案格式岗' && system.includes('岗位 Skill · data-lab/data-analysis')
    if (skillActive && step === 0) return { action: 'tool', tool: 'skill_read', arguments: JSON.stringify({ id: 'data-lab/data-analysis' }) }
    if (step !== toolStep + Number(skillActive)) return { action: 'reply', text: '据本轮实际工具回执报告档案或监督状态，失败时不声称完成。' }
    if (name === '档案格式岗') {
      const correct = system.includes('结构化档案正文须用合法 JSON 数组传入 data_process。')
      return { action: 'tool', tool: 'data_process', arguments: JSON.stringify({ format: 'json', data: correct ? '[{"count":3}]' : '{bad-json' }) }
    }
    return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: '(2+' }) }
  })
  await f.install(['data-lab'])
  const schedule = { triggerKind: 'interval', triggerConfig: { intervalMs: 10000 }, notifyPolicy: 'silent' }
  const create = (name, tools, plugins = []) => f.role({ action: 'create', modelId: f.workerModel,
    details: { name, mission: name + '独立处理日常任务', workflow: ['检查输入并执行已授权工具'], deliverable: '真实状态与工具依据',
      criteria: ['实际回执与报告一致'], tools, plugins }, schedule })
  const archive = await create('档案格式岗', ['data_process', 'skill_read'], ['data-lab'])
  const monitor = await create('监督参数岗', ['utility_calculate'])
  const get = bot => f.role({ action: 'get', botId: bot.bot.id })
  const run = async count => {
    await f.tick(11000)
    await eventually(() => get(archive), state => state.runs.length >= count, '档案岗位未完成日程')
    return eventually(() => get(monitor), state => state.runs.length >= count, '监督岗位未完成日程')
  }
  await run(1)
  const baseline = await run(2)
  assert.ok(baseline.experiences.some(e => e.stage === 'candidate'))
  await run(3)
  const trial = await get(archive)
  assert.deepEqual(trial.role.details.trial.assets, ['knowledge', 'skills'])
  assert.ok(trial.role.details.knowledge.some(k => k.includes('合法 JSON 数组')))
  await f.reopen()
  await run(4)
  const adopted = await get(archive), reverted = await get(monitor)
  assert.ok(adopted.experiences.some(e => e.stage === 'adopted'))
  assert.equal(adopted.runs[0].failedTools, 0)
  assert.equal(adopted.runs[0].successfulTools, 2)
  assert.deepEqual(adopted.role.details.skills, ['data-lab/data-analysis'])
  assert.deepEqual(reverted.role.details.skills, [])
  assert.ok(reverted.experiences.some(e => e.stage === 'reverted'))
  assert.equal(reverted.role.details.prompt, undefined)
  assert.deepEqual(reverted.role.details.knowledge, [])
  assert.deepEqual(adopted.role.details.workflow, ['检查输入并执行已授权工具'])
  assert.deepEqual(adopted.role.details.criteria, ['实际回执与报告一致'])
  assert.ok(f.calls.every(c => c.model === 'worker-fixture'))
  assert.ok(f.app.db.prepare("SELECT count(*) AS n FROM messages WHERE kind='tool' AND json_extract(data,'$.tool')='subbot_role_improve' AND json_extract(data,'$.ok')=1").get().n >= 4)
  for (const bot of [archive, monitor]) {
    const state = await get(bot)
    await f.role({ action: 'pause', botId: bot.bot.id, expectedRevision: state.role.revision })
  }
})

test('岗位委派复用原生工作组合和任务板，实际补丁验收后才能试用，失败及篡改产物保持候选', async t => {
  let f
  const occurrences = new Map(), runCounts = new Map()
  f = await fixture(t, request => {
    const system = request.messages.find(m => m.role === 'system')?.content ?? ''
    const name = system.includes('格式修复岗') ? '格式修复岗' : '格式阻塞岗'
    const role = f.app.db.prepare("SELECT * FROM subbot_roles WHERE json_extract(details,'$.name')=?").get(name)
    const running = f.app.db.prepare("SELECT id FROM automation_occurrences WHERE scheduleId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(role.scheduleId)
    let state = occurrences.get(running.id)
    if (!state) {
      state = { run: (runCounts.get(name) ?? 0) + 1, step: 0 }
      runCounts.set(name, state.run); occurrences.set(running.id, state)
    }
    const step = state.step++, assets = JSON.parse(role.details)
    if (state.run >= 3 && !step && !assets.knowledge.length) {
      const experience = f.app.db.prepare("SELECT id,trialMetricsJson FROM experience_records WHERE botId=? AND stage='candidate' ORDER BY updatedAt DESC LIMIT 1").get(role.botId)
      const development = JSON.parse(experience.trialMetricsJson || '{}').roleDevelopment
      const baselineId = development?.baselineId ?? f.app.db.prepare('SELECT occurrenceId FROM subbot_role_runs WHERE botId=? AND roleRevision=? ORDER BY finishedAt DESC LIMIT 1').get(role.botId, role.revision).occurrenceId
      return { action: 'tool', tool: 'subbot_role_improve', arguments: JSON.stringify({
        action: development ? 'propose' : 'delegate', experienceId: experience.id, baselineId, expectedRevision: role.revision,
        metric: 'tool_reliability', validation: '原失败工具使用经专业验收的知识补丁成功，并保留岗位验收与权限。',
        // A direct model-authored patch must never bypass the delegated file.
        patch: { knowledge: ['未经核验的内联补丁不可采纳'] },
        patchPath: name === '格式修复岗' ? 'format-good.json' : 'format-missing.json',
        task: { objective: '为' + name + '修复结构化资料参数方法，输出只含 knowledge:string[] 的岗位补丁；保留实际交付路径。',
          complexity: 'routine', criteria: [], maxCalls: 4, routeId: nativeRoute.id }
      }) }
    }
    const toolStep = state.run >= 3 && !assets.knowledge.length ? 1 : 0
    if (step === toolStep) return { action: 'tool', tool: 'data_process', arguments: JSON.stringify({ format: 'json',
      data: system.includes('结构化资料必须使用合法 JSON 数组') ? '[{"count":3}]' : '{bad-json' }) }
    return { action: 'reply', text: '根据实际工具回执交接，未验收的专业改进保持候选。' }
  })
  await f.install(['workboard', 'model-hub'])
  const root = await mkdtemp(join(tmpdir(), 'maoqiu-role-delegate-'))
  const workspace = join(root, 'workspace'), home = join(root, 'native')
  await mkdir(workspace); await mkdir(join(home, 'profiles', 'acp'), { recursive: true })
  await writeFile(join(home, 'profiles', 'acp', 'cordis.patch.yml'), '[]\n')
  await f.api('/chat/policy', { readRoots: [workspace] })
  // This local protocol fixture exercises real Tasks -> connector -> ACP ->
  // communication bridge -> file verification. It is not commercial inference.
  const native = String.raw`
    const {createInterface}=require('node:readline'),{randomUUID}=require('node:crypto');
    const {writeFileSync}=require('node:fs'),{join}=require('node:path'),{spawnSync}=require('node:child_process');
    const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n');
    const options={configOptions:[{id:'model',category:'model',type:'select',currentValue:'work-mini',options:[{value:'work-mini',name:'work-mini'}]}]};
    for await(const line of createInterface({input:process.stdin})){
      const q=JSON.parse(line),p=q.params??{},reply=result=>send({id:q.id,result});
      if(q.method==='initialize')reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:true}}});
      if(q.method==='session/new')reply({sessionId:randomUUID(),...options});
      if(q.method==='session/resume')reply({sessionId:p.sessionId,...options});
      if(q.method==='session/set_config_option')reply(options);
      if(q.method==='session/prompt'){
        const text=p.prompt.filter(c=>c.type==='text').map(c=>c.text).join('\n');
        const path=text.includes('格式修复岗')?'format-good.json':'format-missing.json';
        if(path==='format-good.json')writeFileSync(join(process.cwd(),path),JSON.stringify({knowledge:['结构化资料必须使用合法 JSON 数组，再调用 data_process。']}));
        const m=/向小毛球报告：node "([^"]+)" "([^"]+)" POST (\/runs\/[^ ]+\/communication)/.exec(text);
        if(!m)throw Error('Missing production communication grant');
        const report=spawnSync(process.execPath,[m[1],m[2],'POST',m[3],JSON.stringify({kind:'delivery',text:'专业任务保留实际文件交付路径；宿主须读取核验。',paths:[path],requestId:randomUUID()})],{encoding:'utf8',windowsHide:true});
        if(report.status!==0)throw Error(report.stderr||report.stdout);
        send({method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'专业任务已交接，等待宿主核验。'}}}});
        reply({stopReason:'end_turn'});
      }
    }`
  const config = join(root, 'connector.json')
  await writeFile(config, JSON.stringify({ url: 'ws://127.0.0.1:' + f.app.server.address().port + '/api/v1/node',
    nodeId: 'local', stateDir: join(root, 'node'), instances: [{ id: 'role-specialist', name: '岗位专业工作者',
      adapterKey: 'dsh', workspaceRef: workspace, env: { DSH_HOME: home }, command: process.execPath,
      args: ['--input-type=commonjs', '-e', '(async()=>{' + native + '})()'] }] }))
  const child = spawn(process.execPath, ['connector/index.ts', config], { windowsHide: true,
    env: { ...process.env, NODE_TOKEN: f.app.auth.cfg.nodes.local }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.connected) child.disconnect()
    await Promise.race([exited, delay(2000)])
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await eventually(() => f.api('/instances'), rows => rows.some(i => i.id === 'role-specialist' && i.online), '专业原生实例未连接')
  const channel = await f.hub({ action: 'channel', details: { name: '岗位专业资源', state: 'available', unit: 'runs', limit: 2 } })
  const registration = await f.hub({ action: 'provision_native', channelId: channel.id, details: { instanceId: 'role-specialist' } })
  const nativeRoute = registration.route
  const create = async name => {
    const bot = await f.api('/subbots', { displayName: name, rolePrompt: '检查结构化资料参数', modelMode: 'explicit', modelId: f.workerModel,
      permissions: { allowedTools: ['data_process'], allowDelegate: true, allowedDelegateIds: ['role-specialist'] } })
    const role = await f.role({ action: 'create', botId: bot.id, expectedBotRevision: bot.revision, modelId: f.workerModel,
      details: { name, mission: name + '独立整理结构化资料', workflow: ['核对参数并整理资料'], deliverable: '真实数据处理结果',
        criteria: ['报告与实际工具结果一致'], tools: ['data_process'] },
      schedule: { triggerKind: 'interval', triggerConfig: { intervalMs: 10000 }, notifyPolicy: 'silent' } })
    await f.api('/automations/schedules/' + role.schedule.id, { expectedRevision: role.schedule.revision, allowDelegate: true }, 200, 'PATCH')
    return role
  }
  const good = await create('格式修复岗'), bad = await create('格式阻塞岗')
  const get = role => f.role({ action: 'get', botId: role.bot.id })
  const run = async count => {
    await f.tick(11000)
    for (const role of [good, bad]) await eventually(() => get(role), view => view.runs.length >= count, '岗位日程未结束 · ' + role.role.details.name)
  }
  await run(1); await run(2); await run(3)
  const development = role => f.app.db.prepare("SELECT id,trialMetricsJson FROM experience_records WHERE botId=? AND json_extract(trialMetricsJson,'$.roleDevelopment.itemId') IS NOT NULL").get(role.bot.id)
  const goodExperience = development(good), badExperience = development(bad)
  const goodItemId = JSON.parse(goodExperience.trialMetricsJson).roleDevelopment.itemId
  const badItemId = JSON.parse(badExperience.trialMetricsJson).roleDevelopment.itemId
  const completed = await eventually(() => f.work({ action: 'get', id: goodItemId }), item => item.disposition === 'archived', '实际岗位补丁未通过专业任务验收')
  const blocked = await eventually(() => f.work({ action: 'get', id: badItemId }), item => Boolean(item.waitReason), '缺失补丁未阻止专业任务验收')
  assert.equal(completed.task.status, 'completed')
  assert.equal(blocked.disposition, 'open')
  assert.equal(blocked.task.status, 'awaiting_review')
  for (const role of [good, bad]) assert.equal((await get(role)).role.details.trial, undefined)
  const file = join(workspace, 'format-good.json'), original = await readFile(file, 'utf8')
  await writeFile(file, '{"knowledge":["宿主验收之后被替换的内容"]}')
  await run(4)
  const tampered = await get(good), rejected = await get(bad)
  assert.equal(tampered.role.details.trial, undefined)
  assert.deepEqual(tampered.role.details.knowledge, [])
  assert.equal(rejected.role.details.trial, undefined)
  assert.deepEqual(rejected.role.details.knowledge, [])
  assert.ok(rejected.experiences.every(e => e.stage === 'candidate'))
  const growthErrors = f.app.db.prepare("SELECT json_extract(data,'$.error') AS error FROM messages WHERE kind='tool' AND json_extract(data,'$.tool')='subbot_role_improve' AND json_extract(data,'$.ok')=0").all().map(row => row.error)
  assert.ok(growthErrors.some(error => error.includes('岗位补丁与本次验收的实际文件不一致')))
  assert.ok(growthErrors.some(error => error.includes('尚未通过宿主客观验收')))
  await writeFile(file, original)
  await run(5)
  const trial = await get(good)
  assert.deepEqual(trial.role.details.trial.assets, ['knowledge'])
  assert.ok(trial.role.details.knowledge[0].includes('合法 JSON 数组'))
  assert.ok(!JSON.stringify(trial.role.details).includes('未经核验的内联补丁'))
  await f.reopen()
  await run(6)
  const adopted = await get(good), stillBlocked = await get(bad)
  assert.ok(adopted.experiences.some(e => e.stage === 'adopted'))
  assert.equal(adopted.runs[0].failedTools, 0)
  assert.equal(adopted.runs[0].successfulTools, 1)
  assert.deepEqual(stillBlocked.role.details.knowledge, [])
  assert.ok(stillBlocked.experiences.every(e => e.stage === 'candidate'))
  assert.equal(f.app.db.prepare("SELECT count(*) AS n FROM model_hub_runs WHERE routeId=?").get(nativeRoute.id).n, 2)
  assert.equal(f.app.db.prepare("SELECT count(*) AS n FROM tasks WHERE instanceId='role-specialist'").get().n, 2)
  assert.ok(f.calls.every(call => call.model === 'worker-fixture'))
  assert.ok(f.calls.every(call => !call.fixtureError), '所有模拟上游请求均须正常处理，不能由fixture异常替代岗位错误')
  assert.equal(f.app.db.prepare("SELECT count(*) AS n FROM experience_records WHERE skillId IS NOT NULL").get().n, 0)
  for (const role of [good, bad]) {
    const current = await get(role)
    await f.role({ action: 'pause', botId: role.bot.id, expectedRevision: current.role.revision })
  }
})

test('岗位仅在轮次间按授权资源替代，同轮多请求共用run额度且独立渠道会话不串算，跨模型试用及压缩重启保留岗位资产', async t => {
  let f
  const occurrences = new Map(), contexts = []
  let count = 0
  f = await fixture(t, request => {
    const system = request.messages.find(m => m.role === 'system')?.content ?? ''
    if (system.includes('上下文压缩助手')) return { plain: JSON.stringify({ topic: '结构化资料工作记录',
      brief: '保留实际历史；岗位配置由独立档案提供，不从摘要重建。', userIntent: '核对档案',
      decisions: [], constraints: [], importantFacts: [], unresolvedQuestions: [], taskRefs: [], recentState: '已整理', items: [] }) }
    const role = f.app.db.prepare("SELECT * FROM subbot_roles WHERE json_extract(details,'$.name')='资源替代岗位'").get()
    const running = f.app.db.prepare("SELECT id FROM automation_occurrences WHERE scheduleId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(role.scheduleId)
    let state = occurrences.get(running.id)
    if (!state) { state = { run: ++count, step: 0, models: [] }; occurrences.set(running.id, state) }
    state.models.push(request.model)
    contexts.push({ run: state.run, model: request.model, system })
    const step = state.step++
    if (state.run === 3 && !step) {
      const candidate = f.app.db.prepare("SELECT id FROM experience_records WHERE botId=? AND stage='candidate'").get(role.botId)
      const baseline = f.app.db.prepare('SELECT occurrenceId FROM subbot_role_runs WHERE botId=? AND roleRevision=? ORDER BY finishedAt DESC LIMIT 1').get(role.botId, role.revision)
      return { action: 'tool', tool: 'subbot_role_improve', arguments: JSON.stringify({ action: 'propose', experienceId: candidate.id,
        baselineId: baseline.occurrenceId, expectedRevision: role.revision, patch: { knowledge: ['原有岗位知识：金额单位为元。', '结构化资料必须使用合法 JSON 数组。'] },
        metric: 'tool_reliability', validation: '须与同模型基线比较，跨模型成功不能证明资产有效。' }) }
    }
    if (step === (state.run === 3 ? 1 : 0)) return { action: 'tool', tool: 'data_process', arguments: JSON.stringify({ format: 'json',
      data: system.includes('结构化资料必须使用合法 JSON 数组。') ? '[{"amount":3}]' : '{bad-json' }) }
    return { action: 'reply', text: '按实际数据处理回执报告；保留失败与缺失。' }
  })
  await f.install(['workboard', 'model-hub'])
  const alternate = await f.save('worker-alternate-fixture')
  const addRoute = async (modelId, model, name, purpose, limit, unit = 'calls', sessionCalls = null) => {
    const worker = await f.api('/subbots', { displayName: name, rolePrompt: '后台工作资源', modelMode: 'explicit', modelId })
    const channel = await f.hub({ action: 'channel', details: { name, state: 'available', purpose, limit, unit, sessionCalls } })
    const route = await f.hub({ action: 'route', channelId: channel.id, details: { name, instanceId: worker.id,
      modelRef: modelId, modelVersion: model, enabled: true } })
    return { route, channel }
  }
  const first = await addRoute(f.workerModel, 'worker-fixture', '优先资源 A', 'opportunity', 3, 'runs')
  const second = await addRoute(alternate, 'worker-alternate-fixture', '备用资源 B', 'reserve', 30, 'calls', 5)
  const assets = { workflow: ['按原有工作流核对资料'], knowledge: ['原有岗位知识：金额单位为元。'],
    channels: [{ name: '既有资料来源', url: 'https://example.org/approved' }], skills: ['workboard/workboard'] }
  const created = await f.role({ action: 'create', modelId: f.workerModel, details: { name: '资源替代岗位',
    mission: '独立处理结构化资料', deliverable: '真实数据核对记录', criteria: ['报告与实际回执一致'], tools: ['data_process'], ...assets,
    resourceRoutes: [{ routeId: first.route.id, modelId: f.workerModel }, { routeId: second.route.id, modelId: alternate }] },
    schedule: { triggerKind: 'interval', triggerConfig: { intervalMs: 10000 }, notifyPolicy: 'silent' } })
  const get = () => f.role({ action: 'get', botId: created.bot.id })
  const run = async n => { await f.tick(11000); return eventually(get, data => data.runs.length >= n, '岗位资源日程未完成第 ' + n + ' 轮') }
  await run(1); await run(2)
  const trial = await run(3)
  assert.deepEqual(trial.role.details.trial.assets, ['knowledge'])
  assert.equal((await f.hub({ action: 'list' })).channels.find(c => c.id === first.channel.id).observed.calls, 7)
  assert.equal(f.app.db.prepare('SELECT count(DISTINCT sourceId) AS n FROM model_hub_background_calls WHERE channelId=?').get(first.channel.id).n, 3)
  const switched = await run(4)
  assert.equal(switched.runs[0].failedTools, 0)
  assert.equal(switched.runs[0].successfulTools, 1)
  assert.ok(switched.experiences.some(e => e.stage === 'reverted'), '跨模型成功不能被当作岗位资产改善而采纳')
  assert.ok(!switched.experiences.some(e => e.stage === 'adopted'))
  assert.deepEqual(switched.role.details.knowledge, assets.knowledge)
  assert.equal(contexts.find(c => c.run === 4).model, 'worker-alternate-fixture')
  for (const state of occurrences.values()) assert.equal(new Set(state.models).size, 1, '同一运行不能切换工作模型')
  const bot = await f.api('/subbots/' + created.bot.id)
  assert.equal(bot.modelId, f.workerModel, '替代资源不改岗位 Bot 固定模型配置')
  assert.equal((await f.api('/chat/models')).activeId, f.mainModel)
  const workThreadId = switched.schedule.workThreadId
  await f.api('/context/settings', { minRecentTurns: 2, maxRecentTurns: 4, autoRecall: false, compactionModelId: alternate })
  for (let i = 0; i < 8; i++) {
    message(f.app.db, workThreadId, 'user', 'message', '历史资料核查 ' + i + '，该消息不包含岗位专业资产。')
    message(f.app.db, workThreadId, 'assistant', 'message', '保留本次历史事实 ' + i + '，专业岗位配置独立存储。')
  }
  const compacted = await f.api('/threads/' + workThreadId + '/context/compact', {})
  assert.equal(compacted.status, 'done', JSON.stringify(compacted))
  assert.ok(compacted.segment.segmentId)
  const compactionCalls = f.app.db.prepare("SELECT count(*) AS n FROM model_hub_background_calls WHERE threadId=? AND kind='compaction' AND outcome='responded'").get(workThreadId).n
  assert.ok(compactionCalls > 0, '压缩须实际调用独立工作资源并记账')
  await f.reopen()
  assert.ok((await f.api('/threads/' + workThreadId + '/context')).segments.length > 0)
  const restarted = await run(5)
  assert.equal(restarted.role.botId, created.bot.id)
  assert.equal(restarted.schedule.workThreadId, workThreadId)
  for (const key of ['workflow', 'knowledge', 'channels', 'skills']) assert.deepEqual(restarted.role.details[key], assets[key])
  const after = contexts.find(c => c.run === 5)
  for (const value of [assets.workflow[0], assets.knowledge[0], assets.channels[0].url, assets.skills[0]]) assert.ok(after.system.includes(value))
  assert.ok(!after.system.includes('结构化资料必须使用合法 JSON 数组。'))
  const channelB = (await f.hub({ action: 'list' })).channels.find(c => c.id === second.channel.id)
  assert.equal(channelB.observed.calls, 5, '渠道B仅统计自身两轮岗位及压缩请求，不继承渠道A的七次会话调用')
  await f.hub({ action: 'channel', id: channelB.id, expectedRevision: channelB.revision, details: { state: 'disabled' } })
  const calls = f.calls.length
  await f.tick(11000)
  await eventually(() => f.app.db.prepare('SELECT lastError FROM automation_schedules WHERE id=?').get(created.schedule.id).lastError,
    error => Boolean(error), '无授权替代资源时应保存等待理由')
  assert.equal(f.calls.length, calls)
  assert.ok(f.calls.every(c => c.model !== 'main-fixture' && !c.fixtureError))
  const paused = await get()
  await f.role({ action: 'pause', botId: created.bot.id, expectedRevision: paused.role.revision })
})

test('自动专项探测只按授权间隔消耗额度，禁止对停用渠道探测并保留失败依据', async t => {
  let failNext = false
  const f = await fixture(t, request => JSON.stringify(request.messages).includes('WORKBENCH_OK') ?
    { plain: failNext ? 'unexpected' : 'WORKBENCH_OK' } : undefined)
  await f.install(['model-hub'])
  const worker = await f.api('/subbots', { displayName: '定期核验', rolePrompt: '核验输出', modelMode: 'explicit', modelId: f.workerModel })
  const channel = await f.hub({ action: 'channel', details: { name: '更新核验', state: 'available', limit: 4, unit: 'calls' } })
  const route = await f.hub({ action: 'route', channelId: channel.id, details: { name: '每日核验组合', instanceId: worker.id,
    modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true, recheckHours: 24 } })
  await f.tick(1000)
  await eventually(() => f.hub({ action: 'list' }), view => view.routes[0].details.evidence[0]?.result === 'pass', '未自动探测')
  await f.tick(3600000)
  assert.equal(f.calls.length, 1)
  failNext = true
  await f.tick(86400000)
  const view = await eventually(() => f.hub({ action: 'list' }), view => view.routes[0].details.evidence[0]?.result === 'fail', '失败未写入证据')
  assert.equal(view.verification[0].routeId, route.id)
  assert.deepEqual(view.verification[0].conflicts, ['text'])
  await f.hub({ action: 'channel', id: channel.id, expectedRevision: channel.revision, details: { state: 'disabled' } })
  await f.tick(86400000)
  assert.equal(f.calls.length, 2)
})

test('渠道探测在并发和 429 下不重复请求，重启保留消耗，退避后恢复，到期停止', async t => {
  const pending = Promise.withResolvers()
  const issued = Promise.withResolvers()
  const f = await fixture(t, async (_request, calls) => {
    if (calls.length === 1) {
      issued.resolve()
      await pending.promise
      return { retryAfter: '120' }
    }
    return { plain: 'WORKBENCH_OK' }
  })
  await f.install(['model-hub'])
  const channel = await f.hub({ action: 'channel', details: { name: '跨重启限流', state: 'available', limit: 3, unit: 'calls',
    concurrency: 1, expiresAt: new Date(Date.now() + 300000).toISOString() } })
  const provision = status => f.hub({ action: 'provision', channelId: channel.id,
    details: { name: '实际测试组合', modelRef: f.workerModel, createApiBot: true } }, status)
  const first = provision()
  try {
    await Promise.race([issued.promise, first.then(() => assert.fail('首个探测没有向上游发送请求'))])
    assert.match((await provision(409)).error, /并发/)
    assert.equal(f.calls.length, 1)
  } finally { pending.resolve() }
  assert.equal((await first).ok, false)
  await f.reopen()
  const view = await f.hub({ action: 'list' })
  assert.equal(view.channels[0].observed.calls, 1)
  assert.equal(view.channels[0].observed.reported, 0)
  assert.equal(view.routes.length, 0)
  assert.match((await provision(429)).error, /限流/)
  assert.equal(f.calls.length, 1)
  await f.tick(121000)
  const success = await provision()
  assert.equal(success.ok, true)
  assert.equal(f.calls.length, 2)
  await f.tick(300000)
  const probe = await f.hub({ action: 'probe', id: success.route.id, expectedRevision: success.route.revision }, 409)
  assert.match(probe.error, /到期/)
  assert.equal(f.calls.length, 2)
})

test('自然语言授权不会在后台自动引入授权之后才出现的执行实例', async t => {
  let item, asked = false
  const f = await fixture(t, req => {
    if (req.model !== 'main-fixture') return
    if (asked) return { action: 'reply', text: '计划已处理' }
    asked = true
    return { action: 'tool', tool: 'workboard_manage', arguments: JSON.stringify({
      action: 'authorize', id: item.id, expectedRevision: item.revision
    }) }
  })
  await f.install(['workboard', 'model-hub'])
  item = await f.work({ action: 'create', details: { title: '受限派发', objective: '执行独立例行请求', criteria: ['返回回执'] } })
  const sent = await f.api('/threads/' + f.main.id + '/messages', { text: '授权这个计划使用目前可选的独立实例' })
  const pending = await eventually(async () => (await f.api('/threads/' + f.main.id)).mainChat.pending
    .find(p => p.proposal?.tool === 'workboard_manage'), Boolean, '未请求托管授权')
  await f.api('/chat/approve', { messageId: sent.messageId, approvalId: pending.proposal.id, approved: true })
  item = await eventually(() => f.work({ action: 'get', id: item.id }), data => data.authorized === 1, '未保存授权范围')
  assert.deepEqual(item.details.automation.instances, [])
  const worker = await f.api('/subbots', { displayName: '授权后新增', rolePrompt: '报告', modelMode: 'explicit', modelId: f.workerModel })
  const channel = await f.hub({ action: 'channel', details: { name: '资源可用', state: 'available' } })
  await f.hub({ action: 'route', channelId: channel.id, details: { name: '后来登记的组合', instanceId: worker.id,
    modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  await f.reopen()
  await f.tick()
  item = await f.work({ action: 'get', id: item.id })
  assert.equal(item.taskId, null)
  assert.equal(f.calls.filter(c => c.model === 'worker-fixture').length, 0)
  await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision })
  await f.tick()
  await eventually(() => f.work({ action: 'get', id: item.id }), data => data.run?.status === 'completed', '经所有者更新范围后未派发')
})

test('证据更新、暂停和取消保留真实运行回执，缩减调用额度对当前运行生效', async t => {
  let ongoing
  const f = await fixture(t, () => ongoing?.promise)
  await f.install(['model-hub', 'workboard'])
  const worker = await f.api('/subbots', { displayName: '可控暂停', rolePrompt: '报告', modelMode: 'explicit', modelId: f.workerModel,
    permissions: { allowedTools: ['utility_calculate'] } })
  const channel = await f.hub({ action: 'channel', details: { name: '状态测试', state: 'available' } })
  const route = await f.hub({ action: 'route', channelId: channel.id, details: { name: '状态组合', instanceId: worker.id,
    modelRef: f.workerModel, modelVersion: 'worker-fixture', enabled: true } })
  const start = async title => {
    ongoing = Promise.withResolvers()
    const before = f.calls.length
    const item = await f.work({ action: 'create', details: { title, objective: title, criteria: ['有真实回复'], maxCalls: 2 } })
    await f.work({ action: 'authorize', id: item.id, expectedRevision: item.revision })
    await f.tick()
    return eventually(() => f.work({ action: 'get', id: item.id }),
      data => data.run?.status === 'running' && f.calls.length > before, '未发出工作请求')
  }
  const item = await start('当前执行保持运行')
  await f.hub({ action: 'evidence', id: route.id, expectedRevision: route.revision, details: {
    kind: 'user', version: 'worker-fixture', capability: 'text', result: 'unknown', conclusion: '等待额外说明'
  } })
  const paused = await f.work({ action: 'pause', id: item.id, expectedRevision: item.revision })
  assert.equal(paused.state, 'pausing')
  assert.equal(paused.run.status, 'running')
  ongoing.resolve({ action: 'reply', text: '当前运行真实结束' })
  await eventually(() => f.work({ action: 'get', id: item.id }), data => data.state === 'paused', '现有运行被意外中断')
  assert.equal((await f.work({ action: 'get', id: item.id })).run.status, 'completed')
  const another = await start('取消这个正在运行的事项')
  const cancel = await f.work({ action: 'cancel', id: another.id, expectedRevision: another.revision })
  assert.equal(cancel.run.status, 'cancelling')
  const final = await eventually(() => f.work({ action: 'get', id: another.id }), data => data.run.status === 'cancelled', '没有停止回执')
  ongoing.resolve({ action: 'reply', text: '迟到的结果' })
  assert.equal(final.state, 'cancelled')
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 2)

  const limited = await start('缩减正在运行的事项额度')
  const tightened = await f.work({ action: 'update', id: limited.id, expectedRevision: limited.revision, details: { maxCalls: 1 } })
  assert.equal(tightened.authorized, 1)
  ongoing.resolve({ action: 'tool', tool: 'utility_calculate', arguments: '{"expression":"6*7"}' })
  const stopped = await eventually(() => f.work({ action: 'get', id: limited.id }), data => data.run?.status === 'blocked', '缩减额度后未阻止第二次请求')
  assert.ok(stopped.receipts.some(receipt => receipt.kind === 'tool' && /已执行/.test(receipt.text)))
  assert.equal(f.calls.length, 3)
  assert.equal((await f.hub({ action: 'list' })).channels[0].observed.calls, 3)
})

test('AI 羊毛岗位实际读取来源，发现重复引用后自动试用，成功采纳和无改善回退均不调用主模型', async t => {
  const origin = 'http://93.184.215.14'
  const source = origin + '/offers'
  const requests = []
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, origin)
    requests.push(url.pathname)
    if (url.pathname === '/robots.txt') return res.writeHead(404).end()
    return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      .end('可控来源样本。测试活动仅适用于已有订阅。到期时间为 2026-12-31。'.repeat(12))
  }).listen(0, '127.0.0.1')
  const sockets = new Set()
  proxy.on('connect', (_req, socket, head) => {
    const target = connect(proxy.address().port, '127.0.0.1')
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket); target.destroy() })
    target.once('error', () => socket.destroy())
    target.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      socket.pipe(target).pipe(socket)
    })
  })
  await once(proxy, 'listening')
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy()
    proxy.closeAllConnections()
    proxy.close(resolve)
  }))
  const f = await fixture(t, request => {
    const text = request.messages.find(m => m.role === 'user')?.content ?? ''
    const system = request.messages.find(m => m.role === 'system')?.content ?? ''
    const ctx = JSON.parse(text)
    if (system.includes('独立资料归档')) return { action: 'reply', text: '报告已归档的独立资料状态' }
    if (!(ctx.toolResults?.length || ctx.exchanges?.length))
      return { action: 'tool', tool: 'web__read', arguments: JSON.stringify({ url: source }) }
    assert.ok(JSON.stringify(ctx.toolResults).includes('适用于已有订阅'))
    const improved = system.includes('同一规范链接只列一次') && !system.includes('故意没有改善')
    return { action: 'reply', text: '现有订阅活动，条款来源 ' + source + (improved ? '' : ' 再次列出 ' + source + '?utm_source=duplicate') }
  })
  const web = (await f.api('/chat/plugins')).plugins.find(p => p.id === 'web')
  await f.api('/chat/plugins', { action: 'configure', id: 'web', config: { proxy: 'environment', proxyUrl: 'http://127.0.0.1:' + proxy.address().port } })
  await f.api('/chat/plugins', { action: 'activate', id: 'web', digest: web.current.digest, allowNetwork: true })
  const trigger = { triggerKind: 'interval', triggerConfig: { intervalMs: 10000 }, notifyPolicy: 'silent' }
  const add = (name, mission) => f.role({ action: 'create', modelId: f.workerModel, details: {
    name, mission, workflow: ['读取条款并出具简报'], deliverable: '带链接的机会简报', criteria: ['引用当次阅读的活动原文'],
    tools: ['web__read'], plugins: ['web'], verifySourceLinks: true
  }, schedule: { ...trigger, seedUrls: [source], webDomains: ['93.184.215.14'] } })
  const success = await add('AI 羊毛来源核查', '每天核查 AI 羊毛并报告当前条款')
  const get = async bot => ({
    ...(await f.role({ action: 'get', botId: bot.bot.id })),
    fixtureErrors: f.calls.map(call => call.fixtureError).filter(Boolean),
    latestOccurrence: f.app.db.prepare('SELECT status,error FROM automation_occurrences WHERE scheduleId=? ORDER BY rowid DESC LIMIT 1').get(bot.schedule.id)
  })
  await f.tick(11000)
  const trial = await eventually(() => get(success), state => state.role.details.trial?.automatic, '来源质量未产生真实试用')
  assert.deepEqual(trial.runs[0].sourceQuality, { verified: 1, duplicates: 1, unverified: 0 })
  assert.equal(trial.runs[0].failedTools, 0)
  assert.equal(trial.runs[0].status, 'failed')
  await f.reopen()
  await f.tick(11000)
  const improved = await eventually(() => get(success), state => state.experiences.some(e => e.stage === 'adopted'), '合格试用未采纳')
  await f.role({ action: 'pause', botId: success.bot.id, expectedRevision: improved.role.revision })
  const rollback = await add('对照岗位', '故意没有改善，检验回退')
  await f.tick(11000)
  await eventually(() => get(rollback), state => state.role.details.trial?.automatic, '对照岗位未进入试用')
  await f.tick(11000)
  const rejected = await eventually(() => get(rollback), state => state.experiences.some(e => e.stage === 'reverted'), '无改善试用未回退')
  await f.role({ action: 'pause', botId: rollback.bot.id, expectedRevision: rejected.role.revision })
  const archive = await f.role({ action: 'create', modelId: f.workerModel, details: {
    name: '独立资料归档', mission: '核查独立资料归档', workflow: ['读归档状态'], deliverable: '归档状态', criteria: ['有状态']
  }, schedule: trigger })
  await f.tick(11000)
  await eventually(() => get(archive), state => state.runs.length > 0, '独立档案岗位未运行')
  assert.equal(improved.runs[0].status, 'completed')
  assert.deepEqual(improved.runs[0].sourceQuality, { verified: 1, duplicates: 0, unverified: 0 })
  assert.equal(improved.runs[0].modelCalls, improved.runs[1].modelCalls)
  assert.equal(improved.runs[0].usage.totalTokens, improved.runs[1].usage.totalTokens)
  assert.match(improved.role.details.workflow.at(-1), /同一规范链接/)
  assert.deepEqual(rejected.role.details.workflow, ['读取条款并出具简报'])
  assert.deepEqual((await get(archive)).role.details.workflow, ['读归档状态'])
  assert.equal((await get(archive)).experiences.length, 0)
  assert.ok(requests.includes('/offers'))
  assert.ok(f.calls.every(c => c.model === 'worker-fixture'))
})
