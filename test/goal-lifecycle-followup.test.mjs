import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openDatabase } from '../server/db/index.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { saveChatPolicy } from '../server/chat/tools.ts'
import { createGoal, getGoal, goalWorker, pauseGoal, resumeGoal, updateGoal } from '../server/goals/index.ts'
import { createThread } from '../server/tasks/index.ts'

const clock = () => Date.parse('2026-11-30T10:00:00Z')

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-goal-followup-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const origin = createThread(db, dir, { instanceId: 'main', title: '目标来源' })
  const goal = createGoal(db, dir, { title: '回归目标', originThreadId: origin.id, ...options }, { nowMs: clock() })
  return { db, dir, goal, worker: goalWorker(db, dir, { clock }) }
}

function markStarted(db, turn) {
  db.prepare("UPDATE goal_iterations SET status='running', startedAt=? WHERE id=?").run(new Date(clock()).toISOString(), turn.iterationId)
  db.prepare("UPDATE chat_jobs SET status='working' WHERE id=?").run(turn.chatJobId)
}

function settle(db, worker, goal, turn, options = {}) {
  db.prepare("UPDATE chat_jobs SET status='done' WHERE id=?").run(turn.chatJobId)
  worker.applyGoalTurnOutcome(goal.id, turn.iterationId, goal.revision, {
    action: 'schedule_next', summary: '已尝试本轮工作', delayMs: 0, modelCallsUsed: 1, toolStepsUsed: 0, ...options
  })
  return getGoal(db, goal.id)
}

test('相同时钟反复暂停未领取目标并自动恢复，排队轮次保留历史但不占用预算', t => {
  const { db, goal, worker } = fixture(t)
  for (let n = 1; n <= 3; n++) {
    worker.tick()
    const detail = getGoal(db, goal.id)
    assert.equal(detail.iterations[0].iterationNumber, n)
    assert.equal(detail.iterations[0].status, 'queued')
    assert.equal(worker.wakeGoal(goal.id, `duplicate:${n}`, 'manual'), null)
    const paused = pauseGoal(db, goal.id, detail.revision)
    assert.equal(paused.iterations[0].status, 'cancelled')
    assert.ok(paused.iterations[0].finishedAt)
    assert.match(paused.iterations[0].error, /暂停/)
    assert.equal(db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(detail.iterations[0].chatJobId).status, 'cancelled')
    resumeGoal(db, goal.id, paused.revision, clock())
  }
  worker.tick()
  worker.tick()
  const ready = getGoal(db, goal.id)
  assert.equal(ready.iterations.length, 4)
  assert.equal(ready.iterations[0].status, 'queued')
  assert.equal(ready.iterationCount, 0)
  assert.equal(ready.budgetUsed.iterations, 0)
  const turn = { iterationId: ready.iterations[0].id, chatJobId: ready.iterations[0].chatJobId }
  markStarted(db, turn)
  assert.equal(settle(db, worker, ready, turn).iterationCount, 1)
})

test('恢复会收尾旧版取消 job 的排队孤儿，但正在执行的旧轮次须明确结算', t => {
  const { db, dir, goal, worker } = fixture(t)
  const orphan = worker.wakeGoal(goal.id, 'legacy:queued', 'manual')
  db.prepare("UPDATE chat_jobs SET status='cancelled' WHERE id=?").run(orphan.chatJobId)
  db.prepare("UPDATE goals SET status='paused', revision=revision+1 WHERE id=?").run(goal.id)
  assert.equal(goalWorker(db, dir, { clock }).wakeGoal(goal.id, 'paused', 'manual'), null)
  assert.equal(getGoal(db, goal.id).iterations[0].status, 'cancelled')

  const resumed = resumeGoal(db, goal.id, undefined, clock())
  const turn = worker.wakeGoal(goal.id, 'running-before-update', 'manual')
  markStarted(db, turn)
  const updated = updateGoal(db, goal.id, { appendInstruction: '采用用户新指令' }, { nowMs: clock() })
  assert.equal(updated.status, 'ready')
  assert.equal(goalWorker(db, dir, { clock }).wakeGoal(goal.id, 'still-running', 'manual'), null)
  const late = settle(db, worker, resumed, turn, { action: 'propose_complete', summary: '旧结果' })
  assert.equal(late.status, 'ready')
  assert.equal(late.revision, updated.revision)
  assert.equal(late.iterations[0].status, 'cancelled')
  assert.equal(late.budgetUsed.modelCalls, 1)
  const duplicate = settle(db, worker, resumed, turn, { action: 'propose_complete', summary: '重复旧结果' })
  assert.equal(duplicate.budgetUsed.modelCalls, 1)
  assert.ok(worker.wakeGoal(goal.id, 'new-configuration', 'manual'))
})

test('关联单次计划过期时恢复目标失败并保持目标与计划暂停', t => {
  const { db, goal } = fixture(t, {
    mode: 'watch', watchTrigger: { triggerKind: 'once', triggerConfig: { runAt: new Date(clock() + 60_000).toISOString() } }
  })
  const paused = pauseGoal(db, goal.id, goal.revision)
  assert.equal(paused.schedule.state, 'paused')
  assert.throws(() => resumeGoal(db, goal.id, paused.revision, clock() + 61_000), /原定时间已过/)
  const unchanged = getGoal(db, goal.id)
  assert.equal(unchanged.status, 'paused')
  assert.equal(unchanged.revision, paused.revision)
  assert.equal(unchanged.schedule.state, 'paused')
  assert.equal(resumeGoal(db, goal.id, paused.revision, clock()).schedule.state, 'active')
})

test('外部工作 Bot 运行期间保持等待，暂停恢复时继续等待同一运行，实际完成只唤醒一次', t => {
  const { db, dir, goal, worker } = fixture(t, { maxNoProgress: 2 })
  const turn = worker.wakeGoal(goal.id, 'delegate-once', 'manual')
  markStarted(db, turn)
  const child = createThread(db, dir, { instanceId: 'main', title: '工作 Bot 话题' })
  const taskId = 'linked-task', runId = 'expected-run'
  db.prepare(`INSERT INTO tasks(id,originThreadId,workThreadId,brief,status) VALUES(?,?,?,?,'running')`)
    .run(taskId, goal.workThreadId, child.id, JSON.stringify({ goalId: goal.id, goalIterationId: turn.iterationId, goalRevision: goal.revision }))
  db.prepare(`INSERT INTO runs(id,threadId,taskId,status) VALUES(?,?,?,'running'),(?,?,?,'completed')`)
    .run(runId, child.id, taskId, 'other-run', child.id, taskId)
  const waiting = settle(db, worker, goal, turn, { action: 'delegate', taskId, runId, phase: '调查中' })
  assert.equal(waiting.status, 'waiting_dependency')
  worker.onTaskRunEvent({ taskId, runId: 'other-run', eventKey: 'unrelated', kind: 'completed' })
  for (let n = 0; n < 5; n++) worker.tick()
  assert.equal(worker.wakeGoal(goal.id, 'interrupt', 'manual'), null)
  assert.equal(getGoal(db, goal.id).noProgressStreak, 0)

  const paused = pauseGoal(db, goal.id)
  assert.equal(resumeGoal(db, goal.id, paused.revision, clock()).status, 'waiting_dependency')
  db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId)
  const done = { taskId, runId, eventKey: 'done', kind: 'completed' }
  worker.onTaskRunEvent(done)
  worker.onTaskRunEvent(done)
  worker.tick()
  const next = getGoal(db, goal.id)
  assert.equal(next.iterations.length, 2)
  assert.equal(next.iterations[0].triggerKind, 'dependency_event')
  assert.equal(next.iterations[0].status, 'queued')
})

test('重复自报进展和更换阶段名称只允许有限探索，最终暂停', t => {
  const { db, goal, worker } = fixture(t, { maxNoProgress: 2 })
  const results = Array.from({ length: 3 }, (_, n) => {
    const turn = worker.wakeGoal(goal.id, `explore:${n}`, 'manual')
    assert.ok(turn)
    markStarted(db, turn)
    return settle(db, worker, goal, turn, { phase: `探索 ${n}`, progressed: true })
  })
  assert.deepEqual(results.map(result => result.noProgressStreak), [0, 1, 2])
  assert.equal(results[2].status, 'paused')
  assert.match(results[2].pauseReason, /连续 2 轮/)
})

test('重复读取历史成果不会刷新进展，文件真实变化会重置无进展计数', async t => {
  const { db, dir, goal, worker } = fixture(t, { maxNoProgress: 2 })
  const workspace = mkdtempSync(join(tmpdir(), 'maoqiu-goal-progress-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const output = join(workspace, 'result.txt')
  writeFileSync(output, 'measured value: 41')
  saveChatPolicy(dir, { readRoots: [workspace] })
  let previousReceipt
  const system = systemTurnWorker(db, dir, {
    clock,
    providerOverride: {
      name: 'file-progress-fixture',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        if (!ctx.toolResults?.length) return { action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"result.txt"}' }
        return { action: 'schedule_next', text: '我自报有进展', progressed: true, delayMs: 0,
          evidence: previousReceipt ? [{ ...previousReceipt, summary: '用新文字描述同一份成果' }] : [] }
      }
    },
    onGoalOutcome: (...args) => worker.applyGoalTurnOutcome(...args)
  })
  const streaks = []
  for (let index = 0; index < 5; index++) {
    if (index === 2) writeFileSync(output, 'measured value: 54')
    if (index === 4) db.prepare("UPDATE goals SET evidenceRefs='[]' WHERE id=?").run(goal.id)
    assert.ok(worker.wakeGoal(goal.id, `file-progress:${index}`, 'manual'))
    await system.tick()
    const current = getGoal(db, goal.id)
    assert.equal(current.evidenceRefs.length, 1)
    previousReceipt ??= current.evidenceRefs[0]
    streaks.push(current.noProgressStreak)
  }
  assert.deepEqual(streaks, [0, 1, 0, 1, 2])
  const final = getGoal(db, goal.id)
  assert.equal(final.status, 'paused')
  assert.deepEqual(final.iterations.toReversed().map(iteration => iteration.progressed), [1, 0, 1, 0, 0])
})
