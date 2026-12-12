import assert from 'node:assert/strict'
import { getEventListeners, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { automationWorker, createSchedule, resumeSchedule, updateSchedule } from '../server/automation/index.ts'
import { compatibleProvider } from '../server/chat/compatible.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { uncertainTurnError, waitForTurnOperation } from '../server/chat/turn-operation.ts'
import { openDatabase } from '../server/db/index.ts'
import { createGoal, goalWorker, pauseGoal } from '../server/goals/index.ts'
import { createThread } from '../server/tasks/index.ts'

function fixture(t, generate) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-system-timeout-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const thread = createThread(db, dir, { instanceId: 'main', title: 'system turn origin' })
  const goals = goalWorker(db, dir)
  const automations = automationWorker(db, dir)
  const worker = systemTurnWorker(db, dir, {
    providerOverride: { name: 'timeout fixture', generate },
    onGoalOutcome: goals.applyGoalTurnOutcome
  })
  function schedule(name) {
    const item = createSchedule(db, dir, {
      name, instruction: name, originThreadId: thread.id, actionKind: 'agent_turn',
      triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 60_000).toISOString() },
      budgetConfig: { maxDurationMs: 5000 }
    })
    const queued = automations.runNow(item.id)
    const occ = db.prepare('SELECT id,chatJobId FROM automation_occurrences WHERE id=?').get(queued.occurrenceId)
    return { subjectId: item.id, recordId: occ.id, jobId: occ.chatJobId }
  }
  function goal(title) {
    const item = createGoal(db, dir, { title, goalText: title, originThreadId: thread.id,
      startImmediately: false, budgetConfig: { maxDurationMsPerIteration: 5000 } })
    db.prepare("UPDATE goals SET status='ready' WHERE id=?").run(item.id)
    const queued = goals.wakeGoal(item.id, 'timeout-fixture', 'manual')
    return { subjectId: item.id, recordId: queued.iterationId, jobId: queued.chatJobId }
  }
  return { db, dir, worker, automations, schedule, goal }
}

for (const kind of ['schedule', 'goal']) {
  test(`后台 ${kind} 同轮等价计算复用回执，保留原工具调用 ID`, async t => {
    let calls = 0
    const exchanges = []
    const f = fixture(t, async (_prompt, _attachments, options) => {
      exchanges.push(...(options.exchanges ?? []))
      if (++calls > 2) return { action: kind === 'goal' ? 'wait' : 'reply', text: '结果已核对' }
      const args = calls === 1 ? '{"expression":"1+1"}' : '{ "expression": "1+1" }'
      return { action: 'tool', tool: 'utility_calculate', arguments: args,
        nativeCall: { id: 'calc-' + calls, name: 'utility_calculate', arguments: args } }
    })
    f[kind]('精确计算')
    await f.worker.tick()
    const receipts = f.db.prepare("SELECT id FROM messages WHERE kind='tool' AND json_extract(data,'$.ok')=1").all()
    assert.equal(calls, 3)
    assert.equal(receipts.length, 1)
    const replay = exchanges.find(x => x.call.id === 'calc-2')
    assert.equal(replay?.result.originalReceiptId, receipts[0].id)
    assert.equal(replay.result.executed, false)
  })

  test(`后台 ${kind} 单轮时限中止实际模型调用，下一任务仍执行`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const started = Promise.withResolvers()
    let calls = 0
    let rejectCall
    const f = fixture(t, async (_prompt, _attachments, { signal }) => {
      if (++calls > 1) return { action: 'reply', text: '后续任务成功' }
      return new Promise((_, reject) => {
        rejectCall = reject
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        started.resolve(signal)
      })
    })
    const timed = f[kind]('需要超时的任务')
    const next = f.schedule('后续任务')
    const tick = f.worker.tick()
    const signal = await started.promise
    try {
      t.mock.timers.tick(5000)
      assert.equal(signal.aborted, true, '预算到期必须主动中止模型等待')
    } finally {
      rejectCall(new Error('fixture cleanup'))
      await tick
    }
    const recordTable = kind === 'goal' ? 'goal_iterations' : 'automation_occurrences'
    const subjectTable = kind === 'goal' ? 'goals' : 'automation_schedules'
    const timedRecord = f.db.prepare(`SELECT status,error,finishedAt FROM ${recordTable} WHERE id=?`).get(timed.recordId)
    assert.equal(timedRecord.status, 'failed')
    assert.match(timedRecord.error, /时长上限/)
    assert.ok(timedRecord.finishedAt)
    const used = JSON.parse(f.db.prepare(`SELECT budgetUsed FROM ${subjectTable} WHERE id=?`).get(timed.subjectId).budgetUsed)
    assert.equal(used.modelCalls, 1)
    assert.equal(used.unknownUsageCalls, 1)
    assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(timed.jobId).status, 'failed')
    await f.worker.tick()
    assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(next.jobId).status, 'done')
    assert.equal(calls, 2)
  })
}

for (const kind of ['schedule', 'goal']) {
  test(`后台 ${kind} 拒绝超时后才返回的模型动作，并释放其它任务`, { timeout: 4000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    let calls = 0
    const f = fixture(t, async (_prompt, _attachments, { signal }) => {
      if (++calls > 1) return { action: 'reply', text: '后续任务成功' }
      started.resolve(signal)
      return late.promise
    })
    const timed = f[kind]('无视中止信号的任务')
    const next = f.schedule('其它后台任务')
    const tick = f.worker.tick()
    const signal = await started.promise
    t.mock.timers.tick(5000)
    assert.equal(signal.aborted, true)
    t.mock.timers.tick(200)
    await tick
    await f.worker.tick()
    assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(next.jobId).status, 'done')
    const row = kind === 'goal'
      ? f.db.prepare('SELECT status,error FROM goal_iterations WHERE id=?').get(timed.recordId)
      : f.db.prepare('SELECT status,error FROM automation_occurrences WHERE id=?').get(timed.recordId)
    assert.equal(row.status, kind === 'goal' ? 'failed' : 'uncertain')
    assert.match(row.error, /外部操作尚未确认结束/)
    // The same schedule may not stack another provider call while the old one lingers.
    if (kind === 'schedule') {
      assert.equal(f.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(timed.subjectId).state, 'paused')
      resumeSchedule(f.db, timed.subjectId)
      const replay = f.automations.runNow(timed.subjectId)
      await f.worker.tick()
      const refused = f.db.prepare('SELECT status,error FROM automation_occurrences WHERE id=?').get(replay.occurrenceId)
      assert.equal(refused.status, 'uncertain')
      assert.match(refused.error, /先前中止的后台操作尚未确认结束/)
      assert.equal(calls, 2)
    }
    const before = f.db.prepare('SELECT count(*) AS total FROM messages').get().total
    late.resolve({
      action: 'tool', tool: 'utility_clock', arguments: '{}',
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(f.db.prepare('SELECT count(*) AS total FROM messages').get().total, before, '迟到回复不能产生工具或消息')
    assert.equal(calls, 2)
    assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(timed.jobId).status, 'failed')
  })
}

test('修改正在运行的计划主动中止旧 revision，保留实际使用量和新配置', { timeout: 4000 }, async t => {
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const f = fixture(t, async (_prompt, _attachments, { signal }) => {
    started.resolve(signal)
    return late.promise
  })
  const item = f.schedule('旧计划内容')
  const tick = f.worker.tick()
  const signal = await started.promise
  const edited = updateSchedule(f.db, item.subjectId, { instruction: '新计划内容' }, { dir: f.dir })
  f.worker.revalidate()
  assert.equal(signal.aborted, true)
  late.resolve({
    action: 'tool', tool: 'utility_clock', arguments: '{}',
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
  })
  await tick
  const row = f.db.prepare('SELECT instruction,revision,nextRunAt,lastError,budgetUsed FROM automation_schedules WHERE id=?').get(item.subjectId)
  assert.equal(row.revision, edited.revision)
  assert.equal(row.instruction, '新计划内容')
  assert.equal(row.nextRunAt, edited.nextRunAt)
  assert.equal(row.lastError, edited.lastError)
  assert.equal(JSON.parse(row.budgetUsed).totalTokens, 13)
  assert.equal(f.db.prepare('SELECT status FROM automation_occurrences WHERE id=?').get(item.recordId).status, 'cancelled')
  assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(item.jobId).status, 'cancelled')
  assert.equal(f.db.prepare("SELECT count(*) AS total FROM messages WHERE kind='tool'").get().total, 0)
})

test('暂停和关闭主动中止后台调用，已完成轮次的超时定时器被清理', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const began = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
  let count = 0
  const f = fixture(t, async (_prompt, _attachments, { signal }) => {
    const call = count++
    began[call].resolve(signal)
    if (call === 0) return { action: 'reply', text: '普通成功' }
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  f.schedule('正常结束')
  await f.worker.tick()
  const completedSignal = await began[0].promise
  t.mock.timers.tick(6000)
  assert.equal(completedSignal.aborted, false)
  assert.equal(getEventListeners(completedSignal, 'abort').length, 0)

  const item = f.goal('需要暂停')
  const first = f.worker.tick()
  const firstSignal = await began[1].promise
  pauseGoal(f.db, item.subjectId)
  f.worker.revalidate()
  assert.equal(firstSignal.aborted, true)
  await first
  assert.equal(f.db.prepare('SELECT status FROM goals WHERE id=?').get(item.subjectId).status, 'paused')
  assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(item.jobId).status, 'cancelled')

  const closing = f.schedule('工作台关闭')
  const second = f.worker.tick()
  const secondSignal = await began[2].promise
  const stop = f.worker.close()
  assert.equal(secondSignal.aborted, true)
  await stop
  await second
  assert.match(f.db.prepare('SELECT error FROM automation_occurrences WHERE id=?').get(closing.recordId).error, /工作台正在关闭/)
  f.schedule('关闭期间的排队任务')
  await f.worker.tick()
  assert.equal(count, 3)
})

test('异步工具等待超时清理监听并接收迟到拒绝，不泄漏未处理拒绝', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tool = Promise.withResolvers()
  const controller = new AbortController()
  const signal = controller.signal
  const waiting = waitForTurnOperation(signal, () => tool.promise, true)
  const checked = assert.rejects(waiting, error => uncertainTurnError(error) && /工具超时/.test(error.message))
  controller.abort(new Error('工具超时'))
  t.mock.timers.tick(200)
  await checked
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  tool.reject(new Error('迟到的工具拒绝'))
  await Promise.resolve()
})

test('兼容 HTTP 模型请求在后台时限到达后关闭实际响应流', { timeout: 5000 }, async t => {
  const requested = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const http = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"waiting"}}]}\n\n')
    res.once('close', disconnected.resolve)
    requested.resolve()
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => new Promise(done => { http.closeAllConnections(); http.close(done) }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const provider = compatibleProvider({ model: {
    id: 'fixture-http', name: 'fixture HTTP', protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${http.address().port}`, model: 'fixture', chatPath: '/chat',
    outputTokens: 128, timeoutMs: 30_000, stream: true,
    shareProject: true, sharePersonal: true, shareAttachments: true
  } })
  const f = fixture(t, provider.generate)
  const schedule = f.schedule('HTTP 调用的后台任务')
  const tick = f.worker.tick()
  await requested.promise
  t.mock.timers.tick(5000)
  await disconnected.promise
  await tick
  const saved = f.db.prepare('SELECT status,error FROM automation_occurrences WHERE id=?').get(schedule.recordId)
  assert.equal(saved.status, 'failed')
  assert.match(saved.error, /时长上限/)
})
