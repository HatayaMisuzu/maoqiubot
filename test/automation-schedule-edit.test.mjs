import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openDatabase, owner } from '../server/db/index.ts'
import { createThread, message } from '../server/tasks/index.ts'
import { automationWorker, createSchedule, getSchedule, listOccurrences, updateSchedule } from '../server/automation/index.ts'
import { homeApi } from '../server/home/index.ts'
import { createGoal, goalWorker } from '../server/goals/index.ts'

function fixture(t, options = {}) {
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

test('编辑排队上限会立即终结旧排队项，新上限对之后的实际入队生效', t => {
  const f = fixture(t)
  const schedule = f.create({
    actionKind: 'agent_turn', triggerKind: 'event', triggerConfig: { eventTypes: ['fixture.ready'] },
    overlapPolicy: 'queue', maxQueued: 2
  })
  assert.equal(f.read(schedule.id).maxQueued, 2)
  const emit = eventId => f.worker.onHostEvent({ eventId, type: 'fixture.ready', source: 'host', projectId: null })
  emit('a')
  emit('b')
  emit('c')
  const before = f.history(schedule.id)
  assert.equal(before.length, 2)

  const revised = f.update(schedule.id, { maxQueued: 3, expectedRevision: schedule.revision })
  assert.equal(revised.maxQueued, 3)
  const prior = f.history(schedule.id)
  assert.equal(prior.length, 2)
  for (const entry of prior) {
    assert.equal(entry.status, 'cancelled')
    assert.ok(entry.finishedAt)
    assert.match(entry.error, /计划已修改/)
    assert.equal(f.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(entry.chatJobId).status, 'cancelled')
  }
  emit('d')
  emit('e')
  emit('f')
  emit('g')
  const pending = f.history(schedule.id).filter(item => item.status === 'queued')
  assert.equal(pending.length, 3)
  assert.ok(pending.every(item => {
    const job = f.db.prepare('SELECT payload FROM chat_jobs WHERE id=?').get(item.chatJobId)
    return JSON.parse(job.payload).scheduleRevision === revised.revision
  }))
})

test('创建和编辑统一拒绝非法值，失败的执行方式修改不留下多余话题', t => {
  const f = fixture(t)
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
    const checkError = error => error.status === 400
    assert.throws(() => f.create(provided), checkError, JSON.stringify(input))
    assert.throws(() => f.update(schedule.id, provided), checkError, JSON.stringify(input))
  }
  assert.deepEqual(f.read(schedule.id), schedule)
  assert.equal(threadCount(), threadsBefore)
})

test('切换触发需要新配置，合法配置重算计划时间且保留已完成状态', async t => {
  const f = fixture(t)
  const original = f.create()
  assert.throws(() => f.update(original.id, { triggerKind: 'event' }), { status: 400 })
  assert.deepEqual(f.read(original.id), original)
  const interval = f.update(original.id, { triggerKind: 'interval', triggerConfig: { intervalMs: 20_000 } })
  assert.equal(interval.nextRunAt, '2026-11-30T00:00:20.000Z')
  const cron = f.update(original.id, { triggerKind: 'cron', triggerConfig: { cron: '0 9 * * *' }, timezone: 'Asia/Shanghai' })
  assert.equal(cron.nextRunAt, '2026-11-30T01:00:00.000Z')
  const event = f.update(original.id, { triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'] } })
  assert.equal(event.nextRunAt, null)
  assert.equal(event.timezone, 'Asia/Shanghai')

  const once = f.create()
  f.advance(61_000)
  await f.worker.tick()
  assert.equal(f.read(once.id).state, 'completed')
  assert.equal(f.update(once.id, { name: '已完成计划的新名称' }).state, 'completed')
  const replacedTrigger = f.update(once.id, { triggerKind: 'interval', triggerConfig: { intervalMs: 20_000 } })
  assert.equal(replacedTrigger.state, 'completed')
  assert.equal(replacedTrigger.nextRunAt, null)
  f.advance(30_000)
  await f.worker.tick()
  assert.equal(f.history(once.id).length, 1)
})

test('已修改计划不会采用旧检查器后来返回的匹配，也不会覆盖新触发时间', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const f = fixture(t, { plugins: {
    conditionChecker() {
      return { async check() { started.resolve(); return result.promise } }
    }
  } })
  const schedule = f.create({ triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:fixture', intervalMs: 10_000 } })
  f.advance(10_000)
  const tick = f.worker.tick()
  await started.promise
  const updated = f.update(schedule.id, { triggerKind: 'cron', triggerConfig: { cron: '0 9 * * *' } })
  result.resolve({ matched: true, digest: 'old', summary: '原条件已匹配' })
  await tick
  assert.equal(f.history(schedule.id).length, 0)
  assert.deepEqual(f.read(schedule.id), updated)
})

test('指定工作话题和宿主事件保留项目范围，普通计划不能建立目标唤醒关联', t => {
  const f = fixture(t)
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

test('仅写入真实接受的目标唤醒，保留有效链接并阻止更换关联目标', t => {
  let goals
  const f = fixture(t, { onGoalWake: (id, key, event) => Boolean(goals.wakeGoal(id, key, 'schedule', event)) })
  goals = goalWorker(f.db, f.dir)
  const goal = createGoal(f.db, f.dir, {
    originThreadId: f.originThreadId, title: '监控', goalText: '跟踪运行', mode: 'watch',
    watchTrigger: { triggerKind: 'event', triggerConfig: { eventTypes: ['run.completed'] } }
  })
  const schedule = f.read(goal.scheduleId)
  const edit = f.update(schedule.id, { name: '新名称' })
  assert.equal(edit.workThreadId, goal.workThreadId)
  assert.equal(edit.actionConfig.goalId, goal.id)
  assert.throws(() => f.update(schedule.id, { actionKind: 'reminder' }), { status: 403 })
  assert.throws(() => f.update(schedule.id, { actionConfig: { goalId: 'other' } }), { status: 403 })
  f.worker.onHostEvent({ eventId: 'accepted', source: 'host', type: 'run.completed', projectId: null })
  f.worker.onHostEvent({ eventId: 'waiting', source: 'host', type: 'run.completed', projectId: null })
  assert.deepEqual(f.history(schedule.id).map(item => item.status), ['skipped', 'completed'])
  assert.equal(f.read(schedule.id).budgetUsed.runs, 1)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM goal_iterations WHERE goalId=?').get(goal.id).n, 1)
})

test('程序提醒的完成后间隔重复调度，首次起始时间不会在重算时复用', async t => {
  const f = fixture(t)
  const schedule = f.create({ triggerKind: 'interval', triggerConfig: {
    intervalMs: 20_000, intervalMode: 'after_complete', startAt: '2026-11-29T23:59:00Z'
  } })
  await f.worker.tick()
  assert.equal(f.read(schedule.id).nextRunAt, '2026-11-30T00:00:20.000Z')
  f.advance(20_000)
  await f.worker.tick()
  assert.equal(f.read(schedule.id).nextRunAt, '2026-11-30T00:00:40.000Z')
  assert.equal(f.history(schedule.id).length, 2)
})

test('计划运行的记忆整理可中止且迟到结果不创建候选或阻塞下一计划', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const f = fixture(t, { providerOverride: { name: '整理超时夹具', generate(_prompt, _attachments, options) {
    started.resolve(options.signal)
    return late.promise
  } } })
  const quote = '长期偏好使用简短的报告正文'
  const sourceId = message(f.db, f.originThreadId, 'user', 'message', quote)
  const dreaming = f.create({ actionKind: 'dreaming', triggerKind: 'interval', triggerConfig: { intervalMs: 10_000 }, budgetConfig: { maxDurationMs: 5000 } })
  f.advance(10_000)
  const tick = f.worker.tick()
  const signal = await started.promise
  t.mock.timers.tick(5000)
  assert.equal(signal.aborted, true)
  t.mock.timers.tick(200)
  await tick
  assert.equal(f.history(dreaming.id)[0].status, 'uncertain')
  assert.match(f.history(dreaming.id)[0].error, /时长上限/)
  assert.equal(f.read(dreaming.id).state, 'paused')
  assert.equal(f.read(dreaming.id).budgetUsed.modelCalls, 1)

  const reminder = f.create()
  f.advance(60_000)
  await f.worker.tick()
  assert.equal(f.history(reminder.id)[0].status, 'completed')
  late.resolve({ candidates: [{ body: quote, evidenceQuote: quote, sourceMessageIds: [sourceId] }] })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM memory_candidates').get().n, 0)
})
