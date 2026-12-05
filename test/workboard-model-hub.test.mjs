import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'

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
  async function api(path, body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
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
      await api('/chat/plugins', { action: 'activate', id, digest: review.digest })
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
  const create = async title => {
    const item = await f.work({ action: 'create', details: { title, objective: title, criteria: [criterion], steps: [
      { id: 'calc', title: '计算', acceptance: criterion }, { id: 'check', title: '核对', acceptance: criterion, dependsOn: ['calc'] }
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
  assert.equal(done.progress.verified, 2)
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
