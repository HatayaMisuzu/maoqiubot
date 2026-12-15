import type { DatabaseSync } from 'node:sqlite'
import type { ManagedStage } from '../../contracts/node.ts'
import { managedReport } from '../../contracts/managed-report.ts'
import { changed, fail, inTransaction, must, now, one, required } from '../db/primitives.ts'
import { pauseGoal } from '../goals/index.ts'
import { managementBinding } from '../goals/management.ts'
import { assertProjectActive } from '../home/lifecycle.ts'
import { botAudience, getTask, getThread, latestRun, message } from './thread-store.ts'

export function checkedStage(db: DatabaseSync, raw: ManagedStage, projectId: string | null, threadId: string,
  binding?: 'adopt' | { taskId: string; runId: string; instanceId: string }) {
  const goalId = required(raw.goalId, '托管目标')
  const { revision, stage } = raw
  const endpoint = required(raw.endpoint, '本阶段终点')
  if (!Number.isSafeInteger(stage) || stage < 0 || !Number.isSafeInteger(revision) || endpoint.length > 6000)
    fail('托管阶段、版本或终点无效')
  const goal = one(db, 'SELECT id,revision,management,originThreadId,workThreadId,status FROM goals WHERE id=? AND projectId IS ?', goalId, projectId)
  if (!goal || (binding === 'adopt' ? goal.originThreadId : goal.workThreadId) !== threadId) fail('托管目标与派发来源不匹配', 403)
  if (goal.revision !== revision || !['ready','running','waiting_dependency','waiting_approval'].includes(goal.status))
    fail('托管目标已更新、暂停或结束，请先核对当前要求', 409)
  if (binding !== 'adopt') {
    const management = goal.management && JSON.parse(goal.management)
    if (!management || management.released || management.stage !== stage ||
        managementBinding({ ...goal, management }).endpoint !== endpoint) fail('阶段与当前托管约定不匹配', 409)
    if (binding && !management.assignments.some((assignment: any) =>
      assignment.stage === stage && assignment.taskId === binding.taskId &&
      assignment.runId === binding.runId && assignment.instanceId === binding.instanceId))
      fail('原任务不属于当前阶段分工', 409)
  }
  return { goalId, revision, stage, endpoint }
}

function stopCoordination(db: DatabaseSync, taskId: string) {
  db.prepare(`UPDATE chat_jobs SET status='cancelled' WHERE kind='coordination'
    AND status IN ('queued','working') AND messageId IN (SELECT id FROM messages WHERE taskId=?)`).run(taskId)
}

// Take ownership of an existing run without touching its prompt or replaying the command.
export function adoptManagedTask(db: DatabaseSync, taskId: string, input: ManagedStage) {
  return inTransaction(db, () => {
    const task = getTask(db, taskId)
    assertProjectActive(db, task.projectId)
    const managed = checkedStage(db, input, task.projectId, task.originThreadId, 'adopt')
    const work = getThread(db, task.workThreadId)
    const run = latestRun(db, work.id)
    if (work.source !== 'delegated' || work.taskId !== task.id || work.state !== 'active' || work.projectId !== task.projectId ||
        run?.taskId !== task.id || !['queued','running','waiting_input'].includes(run.status) ||
        (task.brief.goalId && task.brief.goalId !== managed.goalId) ||
        one(db, "SELECT 1 FROM commands WHERE taskId=? AND status IN ('waiting','uncertain','held')", task.id))
      fail('只能接管同一来源、已核对且仍在执行的普通委派', 409)
    stopCoordination(db, task.id)
    db.prepare("UPDATE tasks SET brief=json_set(brief,'$.goalId',?,'$.managed',json(?),'$.adoptedRunId',?) WHERE id=?")
      .run(managed.goalId, JSON.stringify(managed), run.id, task.id)
    changed(db, 'coordination', { taskId, runId: run.id, goalId: managed.goalId, action: 'adopted' })
    return { taskId, runId: run.id, workThreadId: work.id, status: run.status }
  })
}

export function releaseManagedTask(db: DatabaseSync, taskId: string, goalId: string, manual = false) {
  return inTransaction(db, () => {
    const task = getTask(db, taskId)
    const goal = must(db, 'SELECT * FROM goals WHERE id=? AND projectId IS ?', goalId, task.projectId)
    if (task.brief.goalId !== goal.id || ![goal.workThreadId, goal.originThreadId].includes(task.originThreadId))
      fail('任务不属于此目标', 403)
    const run = latestRun(db, task.workThreadId)
    if (run?.taskId !== task.id) fail('工作会话已改绑，请核对运行', 409)
    if (!['completed','failed','cancelled','paused'].includes(goal.status))
      pauseGoal(db, goalId, goal.revision, manual ? '用户已直接接管工作会话' : '已交回普通委派，等待用户决定')
    stopCoordination(db, task.id)
    const { goalId: previousGoalId, managed, ...rest } = task.brief
    const brief = { ...rest, previousManagement: { goalId: previousGoalId, managed, releasedAt: now(), manual },
      coordination: { mode: 'notify', targets: [], paused: manual, revision: (rest.coordination?.revision ?? 0) + 1 } }
    db.prepare('UPDATE tasks SET brief=?,originThreadId=? WHERE id=?').run(JSON.stringify(brief), goal.originThreadId, task.id)
    db.prepare("INSERT OR IGNORE INTO task_threads(taskId,threadId,relation,createdAt) VALUES(?,?,'origin',?)")
      .run(task.id, goal.originThreadId, now())
    // An unsent assignment may still run as an ordinary delegation. A command already sent must remain immutable.
    db.prepare(`UPDATE commands SET payload=json_remove(payload,'$.communication.managed') WHERE runId=?
      AND kind='run' AND status='queued' AND json_extract(payload,'$.communication.managed.goalId')=?`).run(run.id, goal.id)
    changed(db, 'coordination', { taskId, runId: run.id, goalId, action: 'released' })
    return { taskId, runId: run.id, workThreadId: task.workThreadId, status: run.status }
  })
}

// A report can never change run state, authorize an operation or supersede a terminal receipt.
export function collectReports(db: DatabaseSync, run: any, managed: ManagedStage, text: string) {
  const remaining: string[] = []
  let found = false
  for (const line of text.split('\n')) {
    const report = managedReport(line)
    if (!report) { remaining.push(line); continue }
    found = true
    if (one(db, `SELECT 1 FROM messages WHERE threadId=? AND taskId=? AND kind='communication'
        AND json_extract(data,'$.runId')=? AND json_extract(data,'$.type')=? AND text=?
        AND json_extract(data,'$.current') IS ?`, run.threadId, run.taskId, run.id, report.type, report.summary, report.current ?? null)) continue
    message(db, run.threadId, 'assistant', 'communication', report.summary,
      { ...report, runId: run.id, goalId: managed.goalId, stage: managed.stage, revision: managed.revision, original: line },
      [], run.taskId, { sender: { kind: 'work_bot', id: run.instanceId }, recipient: botAudience('main'), type: report.type, visibility: 'bot_internal' })
  }
  return found ? remaining.join('\n').trim() : text
}
