import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { startServer } from '../server/index.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { createThread, message } from '../server/tasks/index.ts'
import { homeApi } from '../server/home/index.ts'
import { createGoal, goalWorker } from '../server/goals/index.ts'
import { automationWorker, createSchedule, getSchedule, listOccurrences, updateSchedule } from '../server/automation/index.ts'
import { advanceScheduleTimes, computeInitialNextRun, nextCronTime, zonedParts } from '../server/automation/schedule-time.ts'

async function eventually(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(20)
  }
  throw Error('等待测试条件超时')
}

async function createFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-auto-'))
  let fakeNow = options.initialNow ?? Date.parse('2026-06-01T08:00:00+08:00')
  let app
  const notifications = []
  const start = async () => {
    app = startServer({
      port: 0,
      dataDir: dir,
      chat: options.chat ?? true,
      chatProvider: options.chatProvider,
      clock: () => fakeNow,
      desktop: {
        status: () => ({}),
        restart: async () => ({}),
        save: () => ({}),
        openPath: async () => '',
        notify: body => notifications.push(body)
      }
    })
    await once(app.server, 'listening')
    return app
  }
  await start()
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = () => `http://127.0.0.1:${app.server.address().port}/api/v1`
  async function api(path, body, opts = {}) {
    const res = await fetch(base() + path, {
      method: opts.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: {
        Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, opts.status ?? 200, data.error)
    return data
  }
  return {
    get app() { return app },
    dir,
    notifications,
    get now() { return fakeNow },
    setNow(ms) { fakeNow = ms },
    advance(ms) { fakeNow += ms },
    base,
    api,
    async reopen() {
      await app.close()
      app = null
      return start()
    }
  }
}

test('Cron、IANA 时区与夏令时 DST 跳跃/折叠语义及错过策略准确可控', () => {
  // 1. Asia/Shanghai daily 09:00
  const afterSh = Date.parse('2026-06-01T08:30:00+08:00')
  const nextSh = nextCronTime('0 9 * * *', 'Asia/Shanghai', afterSh)
  assert.equal(new Date(nextSh.utcMs).toISOString(), '2026-06-01T01:00:00.000Z')
  assert.equal(nextSh.dstAdjusted, 'none')

  // 2. America/New_York DST spring-forward gap: 2026-03-08 02:00 jumps to 03:00 EDT (-04:00)
  // Asking for 02:30 local on 2026-03-08 must advance cleanly to 03:00 EDT (07:00Z), not crash or loop
  const beforeGap = Date.parse('2026-03-08T01:30:00-05:00')
  const gapRes = nextCronTime('30 2 * * *', 'America/New_York', beforeGap)
  assert.equal(gapRes.dstAdjusted, 'spring_forward_gap')
  const gapWall = zonedParts(gapRes.utcMs, 'America/New_York')
  assert.deepEqual({ year: gapWall.year, month: gapWall.month, day: gapWall.day, hour: gapWall.hour, minute: gapWall.minute },
    { year: 2026, month: 3, day: 8, hour: 3, minute: 0 })

  // 3. America/New_York DST fall-back fold: 2026-11-01 01:30 happens twice (EDT -04:00 and EST -05:00)
  // Must fire ONCE on the FIRST occurrence (05:30Z), and calling again after 05:30Z moves to next day!
  const beforeFold = Date.parse('2026-11-01T00:30:00-04:00')
  const fold1 = nextCronTime('30 1 * * *', 'America/New_York', beforeFold)
  assert.equal(fold1.dstAdjusted, 'fall_back_first')
  assert.equal(new Date(fold1.utcMs).toISOString(), '2026-11-01T05:30:00.000Z')
  const fold2 = nextCronTime('30 1 * * *', 'America/New_York', fold1.utcMs)
  const fold2Wall = zonedParts(fold2.utcMs, 'America/New_York')
  assert.equal(fold2Wall.day, 2) // Next day, NOT double-fired on Nov 1!

  // 4. Reject invalid cron, past once, too-short interval
  assert.throws(() => computeInitialNextRun('cron', { cron: '99 * * * *' }, 'Asia/Shanghai', afterSh))
  assert.throws(() => computeInitialNextRun('once', { runAt: '2020-01-01T00:00:00Z' }, 'Asia/Shanghai', afterSh))
  assert.throws(() => computeInitialNextRun('interval', { intervalMs: 500 }, 'Asia/Shanghai', afterSh))

  // 5. Misfire policies: skip / coalesce / bounded catch_up
  const baseStart = Date.parse('2026-06-01T00:00:00Z')
  const later = baseStart + 10 * 60_000 // 10 minutes later for a 1-minute interval
  const skipped = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, timezone: 'UTC',
    currentNextRunAt: new Date(baseStart).toISOString(), nowMs: later, misfirePolicy: 'skip', maxCatchUp: 3
  })
  assert.equal(skipped.plannedTimes.length, 0)
  assert.ok(Date.parse(skipped.nextRunAt) > later)

  const coalesced = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, timezone: 'UTC',
    currentNextRunAt: new Date(baseStart).toISOString(), nowMs: later, misfirePolicy: 'coalesce', maxCatchUp: 3
  })
  assert.equal(coalesced.plannedTimes.length, 1)

  const caughtUp = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, timezone: 'UTC',
    currentNextRunAt: new Date(baseStart).toISOString(), nowMs: later, misfirePolicy: 'catch_up', maxCatchUp: 2
  })
  assert.equal(caughtUp.plannedTimes.length, 2) // strictly capped by maxCatchUp!
})

test('自动任务调度：单次/周期/条件边沿/事件触发、去重、重启恢复、预算暂停、独立会话执行与主聊并行', async t => {
  const seenEvents = []
  const modelServer = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const userMsg = input.messages.at(-1)?.content ?? ''
    const ctx = JSON.parse(userMsg)
    seenEvents.push(ctx.currentEvent)
    if (ctx.currentEvent?.actor === 'system') {
      // Verify automation_turn cannot call automation_manage to create recursive schedules!
      const hasAutoManage = (ctx.availableTools ?? []).some(t => t.name === 'automation_manage')
      assert.equal(hasAutoManage, false)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ action: 'reply', text: `自动巡检完成(${ctx.currentEvent.scheduleName})` }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 }
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: '普通主聊正常响应' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 }
    }))
  })
  modelServer.listen(0, '127.0.0.1')
  await once(modelServer, 'listening')
  t.after(() => new Promise(r => { modelServer.closeAllConnections(); modelServer.close(r) }))
  const endpoint = `http://127.0.0.1:${modelServer.address().port}/v1`

  const f = await createFixture(t, { chat: true })
  const { api } = f
  const saved = await api('/chat/models', {
    action: 'save', name: '自动任务测试模型', baseUrl: endpoint, model: 'fixture/auto',
    apiKey: 'auto-key', sharePersonal: true, shareProject: true, shareAttachments: true
  })
  await api('/chat/models', { action: 'select', id: saved.models.at(-1).id })
  const main = await api('/threads/main')

  // 1. Legacy daily_items reminder still works and appears in unified /automations without double-firing
  const legacyDue = new Date(Date.now() + 60_000).toISOString()
  const legacyRem = await api('/chat/daily', { threadId: main.id, action: 'create', kind: 'reminder', body: '旧版喝水提醒', dueAt: legacyDue })
  const unified = await api('/automations')
  assert.ok(unified.legacyReminders.some(r => r.id === legacyRem.id))

  // 2. Programmatic once reminder (does NOT invoke LLM)
  const callsBeforeRem = seenEvents.length
  const onceRunAt = new Date(f.now + 60_000).toISOString()
  const remSched = await api('/automations/schedules', {
    name: '程序直发提醒',
    originThreadId: main.id,
    actionKind: 'reminder',
    instruction: '站起来活动 2 分钟',
    triggerKind: 'once',
    triggerConfig: { runAt: onceRunAt },
    notifyPolicy: 'always'
  })
  f.advance(61_000)
  await f.app.tickAutomation()
  await f.app.tickAutomation() // Duplicate tick must not double fire
  const remOccs = (await api(`/automations/schedules/${remSched.id}/occurrences`)).items
  assert.equal(remOccs.length, 1)
  assert.equal(remOccs[0].status, 'completed')
  assert.equal(seenEvents.length, callsBeforeRem) // Zero LLM calls!
  assert.ok(f.notifications.some(n => n.includes('站起来活动')))

  // 3. Real agent_turn interval schedule with budget cap (maxRunsTotal = 2), isolated thread & parallel main chat
  const agentSched = await api('/automations/schedules', {
    name: '定时项目巡检',
    originThreadId: main.id,
    actionKind: 'agent_turn',
    instruction: '汇报当前巡检状态',
    triggerKind: 'interval',
    triggerConfig: { intervalMs: 60_000, intervalMode: 'fixed' },
    notifyPolicy: 'always',
    budgetConfig: { maxRunsTotal: 2, maxModelCallsTotal: 10 }
  })
  assert.notEqual(agentSched.workThreadId, main.id) // Isolated thread!

  // Trigger run #1 via fake clock AND send a normal main chat message concurrently
  f.advance(61_000)
  await f.app.tickAutomation()
  const chatSent = await api(`/threads/${main.id}/messages`, { text: '主聊顺便问一句你好' })
  const chatReply = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === chatSent.messageId && m.role === 'assistant'))
  assert.equal(chatReply.text, '普通主聊正常响应')

  const occ1 = await eventually(async () => (await api(`/automations/schedules/${agentSched.id}/occurrences`)).items.find(o => o.status === 'completed'))
  assert.match(occ1.resultSummary, /自动巡检完成/)
  assert.ok(seenEvents.some(e => e?.actor === 'system' && e?.kind === 'automation_turn' && e?.scheduleId === agentSched.id))
  // Verify system event message in isolated work thread has actor='system', NOT fake user
  const workMsgs = (await api(`/threads/${agentSched.workThreadId}`)).messages
  assert.ok(workMsgs.some(m => m.kind === 'automation_trigger' && m.data.communication.sender.kind === 'system'))

  // Restart server and verify schedule persists & hits budget cap on run #2 -> budget_paused!
  await f.reopen()
  f.advance(61_000)
  await f.app.tickAutomation()
  await eventually(async () => (await api(`/automations/schedules/${agentSched.id}`)).state === 'budget_paused')
  const pausedSched = await api(`/automations/schedules/${agentSched.id}`)
  assert.equal(pausedSched.budgetUsed.runs, 2)
  assert.equal(pausedSched.budgetUsed.totalTokens, 440)
  // Cannot resume while budget is still exhausted
  await api(`/automations/schedules/${agentSched.id}/resume`, { expectedRevision: pausedSched.revision }, { status: 409 })

  // 4. Condition trigger with edge detection (false -> true fires once; stays true without digest change does not refire)
  const watchDir = mkdtempSync(join(tmpdir(), 'maoqiu-cond-'))
  t.after(() => rmSync(watchDir, { recursive: true, force: true }))
  const watchFile = join(watchDir, 'status.txt')
  writeFileSync(watchFile, 'state=idle')
  await api('/chat/policy', { readRoots: [watchDir] })

  const condSched = await api('/automations/schedules', {
    name: '文件告警监听',
    originThreadId: main.id,
    actionKind: 'deterministic',
    instruction: '检测到状态变为 READY',
    triggerKind: 'condition',
    triggerConfig: { checkerId: 'file_changed', args: { root: 0, path: 'status.txt', contains: 'READY' }, intervalMs: 30_000, edgeTriggered: true },
    notifyPolicy: 'always'
  })
  f.advance(31_000)
  await f.app.tickAutomation()
  assert.equal((await api(`/automations/schedules/${condSched.id}/occurrences`)).items.length, 0)

  // Flip to READY -> triggers once
  writeFileSync(watchFile, 'state=READY')
  f.advance(31_000)
  await f.app.tickAutomation()
  assert.equal((await api(`/automations/schedules/${condSched.id}/occurrences`)).items.length, 1)

  // Stays READY unchanged -> does NOT refire!
  f.advance(31_000)
  await f.app.tickAutomation()
  assert.equal((await api(`/automations/schedules/${condSched.id}/occurrences`)).items.length, 1)

  // Pause prevents future triggers; manual run_now works; cancel stops cleanly
  const paused = await api(`/automations/schedules/${condSched.id}/pause`, { expectedRevision: condSched.revision })
  assert.equal(paused.state, 'paused')
  writeFileSync(watchFile, 'state=READY-v2')
  f.advance(31_000)
  await f.app.tickAutomation()
  assert.equal((await api(`/automations/schedules/${condSched.id}/occurrences`)).items.length, 1)
  await api(`/automations/schedules/${condSched.id}/run`, {})
  assert.equal((await api(`/automations/schedules/${condSched.id}/occurrences`)).items.length, 2)
  await api(`/automations/schedules/${condSched.id}/cancel`, { expectedRevision: paused.revision })
  assert.equal((await api(`/automations/schedules/${condSched.id}`)).state, 'cancelled')

  // 5. Event trigger fired by trusted host task/run completion
  const proj = await api('/projects', { name: '事件触发项目' })
  const ws = new WebSocket(f.base().replace('http:', 'ws:') + '/node', { headers: { Authorization: 'Bearer ' + f.app.auth.cfg.nodes.local } })
  t.after(() => ws.terminate())
  const frames = []
  ws.on('message', m => frames.push(JSON.parse(m)))
  await once(ws, 'open')
  ws.send(JSON.stringify({ type: 'hello', nodeId: 'local', instances: [{ id: 'ev-bot', name: 'EventBot', workspaceRef: watchDir, adapterKey: 'test', availableActions: ['run', 'cancel'] }] }))
  await eventually(async () => (await api('/instances')).find(i => i.id === 'ev-bot' && i.online))
  await api(`/projects/${proj.id}/workspaces`, { instanceId: 'ev-bot', workspaceRef: watchDir })

  const projThread = await api('/threads', { projectId: proj.id, title: '事件话题' })
  const evSched = await api('/automations/schedules', {
    name: '运行完成自动通知',
    originThreadId: projThread.id,
    projectId: proj.id,
    actionKind: 'deterministic',
    instruction: '工作 Bot 运行已结束',
    triggerKind: 'event',
    triggerConfig: { eventTypes: ['run.completed'] },
    notifyPolicy: 'always'
  })
  const task = await api('/tasks', { originThreadId: projThread.id, instanceId: 'ev-bot', goal: '完成一项构建' })
  const cmd = await eventually(() => frames.find(fr => fr.command?.runId === task.runId)?.command)
  ws.send(JSON.stringify({ type: 'event', event: { key: 'ev-done-1', seq: 1, kind: 'completed', data: { text: '构建成功' }, commandId: cmd.id, runId: cmd.runId, instanceId: cmd.instanceId } }))
  await eventually(async () => (await api(`/automations/schedules/${evSched.id}/occurrences`)).items.length === 1)
  assert.equal((await api(`/automations/schedules/${evSched.id}/occurrences`)).items[0].status, 'completed')
})

function dbScheduleFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-schedule-edit-'))
  const db = openDatabase(dir)
  const originThreadId = db.prepare("SELECT id FROM threads WHERE kind='main'").get().id
  let nowMs = Date.parse('2026-11-30T00:00:00Z')
  const worker = automationWorker(db, dir, { clock: () => nowMs, ...options })
  t.after(() => {
    worker.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const base = {
    name: '编辑计划回归', originThreadId, actionKind: 'reminder', timezone: 'UTC',
    triggerKind: 'once', triggerConfig: { runAt: '2026-11-30T00:01:00Z' }
  }
  return {
    db, dir, worker, originThreadId,
    project: name => homeApi(db, { method: 'POST', path: '/projects', body: { name }, dataDir: dir, principal: owner, query: new URLSearchParams() }),
    advance(ms) { nowMs += ms },
    create: input => createSchedule(db, dir, { ...base, ...input }, { nowMs }),
    update: (id, input) => updateSchedule(db, id, input, { nowMs, dir }),
    read: id => getSchedule(db, id),
    history: id => listOccurrences(db, id).items
  }
}

test('编辑计划执行方式会改变实际行为并建立所需工作话题', async t => {
  let providerCalls = 0
  const f = await createFixture(t, {
    initialNow: Date.parse('2026-11-30T00:00:00.000Z'),
    chatProvider: {
      name: 'schedule action switch fixture',
      async generate() {
        providerCalls++
        return { action: 'reply', text: 'agent-turn ran' }
      }
    }
  })
  const origin = await f.api('/threads/main')
  const agentToReminder = await f.api('/automations/schedules', {
    name: 'agent 改提醒', originThreadId: origin.id, actionKind: 'agent_turn',
    instruction: '改成不调用模型的提醒', triggerKind: 'once',
    triggerConfig: { runAt: new Date(f.now + 60_000).toISOString() }, notifyPolicy: 'silent'
  })
  assert.ok(agentToReminder.workThreadId)
  const savedReminder = await f.api(`/automations/schedules/${agentToReminder.id}`, {
    expectedRevision: agentToReminder.revision, actionKind: 'reminder'
  }, { method: 'PATCH' })
  assert.equal(savedReminder.actionKind, 'reminder')
  assert.equal(savedReminder.workThreadId, null)
  f.advance(61_000)
  await f.app.tickAutomation()
  assert.equal(providerCalls, 0)
  assert.equal((await f.api(`/automations/schedules/${agentToReminder.id}/occurrences`)).items[0].status, 'completed')

  const reminderToAgent = await f.api('/automations/schedules', {
    name: '提醒改 agent', originThreadId: origin.id, actionKind: 'reminder',
    instruction: '切换后应真实执行模型轮次', triggerKind: 'once',
    triggerConfig: { runAt: new Date(f.now + 60_000).toISOString() }, notifyPolicy: 'silent'
  })
  assert.equal(reminderToAgent.workThreadId, null)
  const savedAgent = await f.api(`/automations/schedules/${reminderToAgent.id}`, {
    expectedRevision: reminderToAgent.revision, actionKind: 'agent_turn'
  }, { method: 'PATCH' })
  assert.equal(savedAgent.actionKind, 'agent_turn')
  assert.ok(savedAgent.workThreadId)
  assert.notEqual(savedAgent.workThreadId, origin.id)
  f.advance(61_000)
  await f.app.tickAutomation()
  await eventually(() => providerCalls === 1)
  assert.equal((await f.api(`/automations/schedules/${reminderToAgent.id}/occurrences`)).items[0].status, 'completed')
})

test('计划编辑校验非法配置、更新排队上限、重算触发时间并保持项目与目标唤醒隔离', async t => {
  const f = dbScheduleFixture(t)
  const schedule = f.create()
  const threadCount = () => f.db.prepare('SELECT count(*) AS count FROM threads').get().count
  const threadsBefore = threadCount()
  const invalid = [
    { misfirePolicy: 'invalid' }, { overlapPolicy: 'invalid' }, { notifyPolicy: 'invalid' },
    { maxQueued: 1.5 }, { maxQueued: 6 }, { maxCatchUp: 0 },
    { timezone: 'Mars/Olympus' }, { triggerKind: 'calendar' },
    { triggerKind: 'interval', triggerConfig: { runAt: '2026-11-30T01:00:00Z', intervalMs: 20_000 } },
    { triggerKind: 'interval', triggerConfig: { intervalMs: 20_000, intervalMode: 'invalid' } },
    { triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'], eventFilter: [] } },
    { actionConfig: [] }, { budgetConfig: [] }, { budgetConfig: { maxModelCallsPerRun: true } },
    { budgetConfig: { unsupported: 1 } },
    { triggerKind: 'once', triggerConfig: { runAt: 'malformed' } },
    { triggerKind: 'once', triggerConfig: { runAt: '2027-02-30T00:00:00Z' } },
    { triggerKind: 'cron', triggerConfig: { cron: '0, 9 * * *' } }
  ]
  for (const input of invalid) {
    const provided = { actionKind: 'agent_turn', ...input }
    assert.throws(() => f.create(provided), e => e.status === 400, JSON.stringify(input))
    assert.throws(() => f.update(schedule.id, provided), e => e.status === 400, JSON.stringify(input))
  }
  assert.deepEqual(f.read(schedule.id), schedule)
  assert.equal(threadCount(), threadsBefore)

  // Queue limit update cancels stale queued occurrences and applies new cap
  const queued = f.create({
    actionKind: 'agent_turn', triggerKind: 'event', triggerConfig: { eventTypes: ['fixture.ready'] },
    overlapPolicy: 'queue', maxQueued: 2
  })
  const emit = eventId => f.worker.onHostEvent({ eventId, type: 'fixture.ready', source: 'host', projectId: null })
  emit('a'); emit('b'); emit('c')
  assert.equal(f.history(queued.id).length, 2)
  const revised = f.update(queued.id, { maxQueued: 3, expectedRevision: queued.revision })
  for (const entry of f.history(queued.id)) {
    assert.equal(entry.status, 'cancelled')
    assert.ok(entry.finishedAt)
    assert.match(entry.error, /计划已修改/)
    assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(entry.chatJobId).status, 'cancelled')
  }
  emit('d'); emit('e'); emit('f'); emit('g')
  const pending = f.history(queued.id).filter(item => item.status === 'queued')
  assert.equal(pending.length, 3)
  assert.ok(pending.every(item => JSON.parse(f.db.prepare('SELECT payload FROM chat_jobs WHERE id=?').get(item.chatJobId).payload).scheduleRevision === revised.revision))

  // Trigger transitions, after_complete interval, and completed schedule immutability
  assert.throws(() => f.update(schedule.id, { triggerKind: 'event' }), { status: 400 })
  assert.equal(f.update(schedule.id, { triggerKind: 'interval', triggerConfig: { intervalMs: 20_000 } }).nextRunAt, '2026-11-30T00:00:20.000Z')
  assert.equal(f.update(schedule.id, { triggerKind: 'cron', triggerConfig: { cron: '0 9 * * *' }, timezone: 'Asia/Shanghai' }).nextRunAt, '2026-11-30T01:00:00.000Z')
  const switchedEvent = f.update(schedule.id, { triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'] } })
  assert.equal(switchedEvent.nextRunAt, null)
  assert.equal(switchedEvent.timezone, 'Asia/Shanghai')

  const afterComplete = f.create({ triggerKind: 'interval', triggerConfig: { intervalMs: 20_000, intervalMode: 'after_complete', startAt: '2026-11-29T23:59:00Z' } })
  await f.worker.tick()
  assert.equal(f.read(afterComplete.id).nextRunAt, '2026-11-30T00:00:20.000Z')
  f.advance(20_000)
  await f.worker.tick()
  assert.equal(f.read(afterComplete.id).nextRunAt, '2026-11-30T00:00:40.000Z')
  assert.equal(f.history(afterComplete.id).length, 2)

  const onceDone = f.create({ triggerConfig: { runAt: '2026-11-30T00:01:00Z' } })
  f.advance(45_000)
  await f.worker.tick()
  assert.equal(f.read(onceDone.id).state, 'completed')
  assert.equal(f.update(onceDone.id, { name: '已完成计划的新名称' }).state, 'completed')
  const replaced = f.update(onceDone.id, { triggerKind: 'interval', triggerConfig: { intervalMs: 20_000 } })
  assert.equal(replaced.state, 'completed')
  assert.equal(replaced.nextRunAt, null)
  f.advance(30_000)
  await f.worker.tick()
  assert.equal(f.history(onceDone.id).length, 1)

  // Project/workThread & goal_wake boundaries
  const project = f.project('计划编辑隔离')
  const work = createThread(f.db, f.dir, { instanceId: 'main', title: '项目工作话题', projectId: project.id })
  const personal = f.create({ actionKind: 'agent_turn', triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'] } })
  assert.throws(() => f.update(personal.id, { workThreadId: work.id }), { status: 403 })
  assert.throws(() => f.update(personal.id, { actionKind: 'goal_wake', actionConfig: { goalId: 'elsewhere' } }), { status: 403 })
  assert.throws(() => f.create({ actionKind: 'goal_wake', actionConfig: { goalId: 'elsewhere' } }), { status: 403 })
  const scoped = f.create({ projectId: project.id, actionKind: 'agent_turn', triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'] } })
  assert.equal(f.update(scoped.id, { workThreadId: work.id }).workThreadId, work.id)
  f.worker.onHostEvent({ eventId: 'scope', source: 'host', type: 'run.completed', projectId: project.id })
  assert.equal(f.history(personal.id).length, 0)
  assert.equal(f.history(scoped.id).length, 1)
})

test('已修改计划拒绝迟到条件匹配、目标唤醒只记真实接受、记忆整理超时可安全中止', { timeout: 4000 }, async t => {
  // 1. Stale condition checker match after edit
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const condFix = dbScheduleFixture(t, { plugins: { conditionChecker: () => ({ async check() { started.resolve(); return result.promise } }) } })
  const condSched = condFix.create({ triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:fixture', intervalMs: 10_000 } })
  condFix.advance(10_000)
  const condTick = condFix.worker.tick()
  await started.promise
  const updatedCond = condFix.update(condSched.id, { triggerKind: 'cron', triggerConfig: { cron: '0 9 * * *' } })
  result.resolve({ matched: true, digest: 'old', summary: '原条件已匹配' })
  await condTick
  assert.equal(condFix.history(condSched.id).length, 0)
  assert.deepEqual(condFix.read(condSched.id), updatedCond)

  // 2. Goal wake schedule records only accepted wakes and locks goal link
  let goals
  const wakeFix = dbScheduleFixture(t, { onGoalWake: (id, key, event) => Boolean(goals.wakeGoal(id, key, 'schedule', event)) })
  goals = goalWorker(wakeFix.db, wakeFix.dir)
  const goal = createGoal(wakeFix.db, wakeFix.dir, {
    originThreadId: wakeFix.originThreadId, title: '监控', goalText: '跟踪运行', mode: 'watch',
    watchTrigger: { triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'] } }
  })
  const wakeSched = wakeFix.read(goal.scheduleId)
  const edit = wakeFix.update(wakeSched.id, { name: '新名称' })
  assert.equal(edit.workThreadId, goal.workThreadId)
  assert.equal(edit.actionConfig.goalId, goal.id)
  assert.throws(() => wakeFix.update(wakeSched.id, { actionKind: 'reminder' }), { status: 403 })
  assert.throws(() => wakeFix.update(wakeSched.id, { actionConfig: { goalId: 'other' } }), { status: 403 })
  wakeFix.worker.onHostEvent({ eventId: 'accepted', source: 'host', type: 'run.completed', projectId: null })
  wakeFix.worker.onHostEvent({ eventId: 'waiting', source: 'host', type: 'run.completed', projectId: null })
  assert.deepEqual(wakeFix.history(wakeSched.id).map(item => item.status), ['skipped', 'completed'])
  assert.equal(wakeFix.read(wakeSched.id).budgetUsed.runs, 1)
  assert.equal(wakeFix.db.prepare('SELECT count(*) AS n FROM goal_iterations WHERE goalId=?').get(goal.id).n, 1)

  // 3. Dreaming schedule timeout aborts cleanly without late candidate write or blocking next schedule
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dreamStarted = Promise.withResolvers()
  const late = Promise.withResolvers()
  const dreamFix = dbScheduleFixture(t, { providerOverride: { name: '整理超时夹具', generate(_prompt, _attachments, options) {
    dreamStarted.resolve(options.signal)
    return late.promise
  } } })
  const quote = '长期偏好使用简短的报告正文'
  const sourceId = message(dreamFix.db, dreamFix.originThreadId, 'user', 'message', quote)
  const dreaming = dreamFix.create({ actionKind: 'dreaming', triggerKind: 'interval', triggerConfig: { intervalMs: 10_000 }, budgetConfig: { maxDurationMs: 5000 } })
  dreamFix.advance(10_000)
  const dreamTick = dreamFix.worker.tick()
  const signal = await dreamStarted.promise
  t.mock.timers.tick(5000)
  assert.equal(signal.aborted, true)
  t.mock.timers.tick(200)
  await dreamTick
  assert.equal(dreamFix.history(dreaming.id)[0].status, 'uncertain')
  assert.match(dreamFix.history(dreaming.id)[0].error, /时长上限/)
  assert.equal(dreamFix.read(dreaming.id).state, 'paused')
  assert.equal(dreamFix.read(dreaming.id).budgetUsed.modelCalls, 1)

  const reminder = dreamFix.create()
  dreamFix.advance(60_000)
  await dreamFix.worker.tick()
  assert.equal(dreamFix.history(reminder.id)[0].status, 'completed')
  late.resolve({ candidates: [{ body: quote, evidenceQuote: quote, sourceMessageIds: [sourceId] }] })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(dreamFix.db.prepare('SELECT count(*) AS n FROM memory_candidates').get().n, 0)
})
