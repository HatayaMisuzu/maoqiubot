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
