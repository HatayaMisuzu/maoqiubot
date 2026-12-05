import assert from 'node:assert/strict'
import { createServer } from 'node:http'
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
      const output = decision?.(record, calls) ?? { action: 'reply', text: '工作模型返回候选结果' }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 84, completion_tokens: 16, total_tokens: 100 } }))
    } catch (e) { res.writeHead(500).end(String(e)) }
  })
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  let clock = Date.now()
  let app
  const open = async () => {
    app = startServer({ port: 0, dataDir: dir, clock: () => clock })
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
  const save = async model => {
    const saved = await api('/chat/models', { action: 'save', name: model, model, sharePersonal: true,
      shareProject: true, structured: true, baseUrl: 'http://127.0.0.1:' + endpoint.address().port + '/v1',
      apiKey: 'test-key-' + model })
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
  return { api, main, mainModel, workerModel, calls, install, get app() { return app },
    work: (body, status) => api('/workboard', { ...body, threadId: main.id }, status),
    role: (body, status) => api('/subbot-roles', { ...body, threadId: main.id }, status),
    hub: (body, status) => api('/model-hub', body, status),
    async tick(ms = 0) { clock += ms; await app.tickAutomation() },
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
