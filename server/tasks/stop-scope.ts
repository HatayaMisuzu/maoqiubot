import { stopBoardItems } from '../workbench/workboard-edits.ts'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, inTransaction, now, one } from '../db/primitives.ts'
import { cancelSchedule, pauseSchedule } from '../automation/index.ts'
import { pauseGoal, stopGoal } from '../goals/index.ts'
import { onTaskStatusChangedForDependencies } from '../subbots/teams.ts'
import { control } from './index.ts'

export type StopScopeInput = {
  projectId?: string | null
  goalId?: string | null
  taskId?: string | null
  runId?: string | null
  scheduleId?: string | null
  mode?: 'stop' | 'pause'
  reason?: string
  excludeChatJobId?: number | null
  excludeMessageId?: string | null
}

export type StopScopeAbortHooks = {
  abortChatJob?: (jobId: number) => boolean
  abortSubbotJob?: (jobId: number) => boolean
  abortSystemTurnJob?: (jobId: number) => boolean
  abortSubbotRun?: (runId: string) => boolean
}

export type StopScopeReceipt = {
  mode: 'stop' | 'pause'
  scope: { projectId: string | null; goalId: string | null; taskId: string | null; scheduleId: string | null; runId: string | null }
  stoppedItems: string[]
  stoppedGoals: string[]
  stoppedSchedules: string[]
  cancelledTasks: string[]
  cancelledJobs: number[]
  invalidatedApprovals: string[]
  stillInFlightExternal: Array<{ taskId: string; runId: string; instanceId: string; status: string; reason: string }>
  pending: Array<{ kind: string; id: string; reason: string }>
  verifiedClear: boolean
  preservedData: true
  checkedAt: string
}

const activeJobs = "'queued','working','awaiting_approval','budget_paused'"
const activeRuns = "'queued','running','waiting_input','cancelling','uncertain'"
const finishedGoals = "'completed','cancelled','failed'"
const liveOccurrences = "'queued','running','awaiting_approval','uncertain'"

export function stopScopeWork(
  db: DatabaseSync,
  dir: string,
  input: StopScopeInput,
  hooks: StopScopeAbortHooks = {}
): StopScopeReceipt {
  const mode = input.mode === 'pause' ? 'pause' : 'stop'
  function scopedId(value: unknown) {
    if (value == null) return null
    if (typeof value !== 'string' || !value.trim()) fail('工作范围 ID 必须是非空字符串', 400)
    return value.trim()
  }
  const goalId = scopedId(input.goalId)
  const taskId = scopedId(input.taskId)
  const scheduleId = scopedId(input.scheduleId)
  const runId = scopedId(input.runId)
  const suppliedProject = scopedId(input.projectId)
  if ([goalId, taskId || runId, scheduleId].filter(Boolean).length > 1) {
    fail('请只指定一个目标、计划或任务范围，项目 ID 仅用于核对归属', 400)
  }
  const run = runId ? one(db, 'SELECT taskId FROM runs WHERE id=?', runId) : null
  if (runId && (!run?.taskId || taskId && taskId !== run.taskId)) fail('运行不存在或与指定任务不匹配', 404)
  const selectedTask = taskId ?? (run?.taskId ? String(run.taskId) : null)
  const scopeId = goalId ?? selectedTask ?? scheduleId
  const scopeTable = goalId ? 'goals' : selectedTask ? 'tasks' : 'automation_schedules'
  const root = scopeId ? one(db, `SELECT projectId FROM ${scopeTable} WHERE id=?`, scopeId) : null
  if (scopeId && !root) fail('指定工作范围不存在', 404)
  if (root && suppliedProject && root.projectId !== suppliedProject) fail('指定对象不属于该项目', 403)
  const projectId = root ? root.projectId as string | null : suppliedProject
  if (!root && (!projectId || !one(db, 'SELECT 1 FROM projects WHERE id=?', projectId))) {
    fail('请指定存在的项目、目标、计划、任务或运行', projectId ? 404 : 400)
  }
  const projectWide = !scopeId
  const goalIds = new Set<string>()
  const scheduleIds = new Set<string>()
  const taskIds = new Set<string>()
  const cancelledJobs = new Set<number>()
  const reason = (typeof input.reason === 'string' && input.reason.trim().slice(0, 400)) || (mode === 'pause' ? '用户已暂停此范围' : '用户已停止此范围')
  const receipt: StopScopeReceipt = {
    mode, scope: { projectId, goalId, taskId: selectedTask, scheduleId, runId },
    stoppedItems: [], stoppedGoals: [], stoppedSchedules: [], cancelledTasks: [], cancelledJobs: [],
    invalidatedApprovals: [], stillInFlightExternal: [], pending: [], verifiedClear: false,
    preservedData: true, checkedAt: now()
  }

  if (projectWide) {
    for (const row of db.prepare('SELECT id FROM goals WHERE projectId IS ?').all(projectId)) goalIds.add(String(row.id))
    for (const row of db.prepare('SELECT id FROM automation_schedules WHERE projectId IS ?').all(projectId)) scheduleIds.add(String(row.id))
    for (const row of db.prepare('SELECT id FROM tasks WHERE projectId IS ?').all(projectId)) taskIds.add(String(row.id))
  }
  if (goalId) {
    goalIds.add(goalId)
    for (const parent of goalIds) {
      for (const row of db.prepare('SELECT id FROM goals WHERE parentGoalId=? AND projectId IS ?').all(parent, projectId)) {
        goalIds.add(String(row.id))
      }
      for (const row of db.prepare(`SELECT id FROM automation_schedules WHERE projectId IS ? AND (
        (actionKind='goal_wake' AND json_extract(actionConfig,'$.goalId')=?) OR json_extract(authScope,'$.deferUntilGoalAccepted')=?)`).all(projectId, parent, parent)) {
        scheduleIds.add(String(row.id))
      }
      for (const row of db.prepare("SELECT id FROM tasks WHERE projectId IS ? AND json_extract(brief,'$.goalId')=?").all(projectId, parent)) {
        taskIds.add(String(row.id))
      }
    }
  }
  if (scheduleId) scheduleIds.add(scheduleId)
  for (const sid of scheduleIds) {
    for (const row of db.prepare(`SELECT t.id FROM tasks t WHERE t.projectId IS ? AND (
      EXISTS (SELECT 1 FROM automation_occurrences o WHERE o.scheduleId=? AND o.taskId=t.id)
      OR EXISTS (SELECT 1 FROM chat_jobs j WHERE j.kind='automation_turn'
        AND j.threadId=t.originThreadId AND j.messageId=json_extract(t.brief,'$.routing.sourceMessageId')
        AND json_extract(j.payload,'$.scheduleId')=?))`).all(projectId, sid, sid)) {
      taskIds.add(String(row.id))
    }
  }
  if (selectedTask) taskIds.add(selectedTask)
  if (!runId) {
    for (const parent of taskIds) {
      for (const row of db.prepare("SELECT id FROM tasks WHERE projectId IS ? AND json_extract(brief,'$.coordination.parentTaskId')=?").all(projectId, parent)) {
        taskIds.add(String(row.id))
      }
    }
  }

  const jobsInScope = (status = activeJobs) => db.prepare(`
    SELECT j.*, COALESCE(m.taskId,b.taskId) AS taskId, b.runId AS deliveryRunId,
      COALESCE(b.projectId,t.projectId) AS threadProjectId
    FROM chat_jobs j JOIN threads t ON t.id=j.threadId LEFT JOIN messages m ON m.id=j.messageId
    LEFT JOIN bot_messages b ON b.id=j.messageId AND j.kind='bot_delivery'
    WHERE j.status IN (${status})
      AND (? IS NULL OR j.id<>?) AND (? IS NULL OR j.messageId<>?)
  `).all(input.excludeChatJobId ?? null, input.excludeChatJobId ?? null, input.excludeMessageId ?? null, input.excludeMessageId ?? null)
    .filter(job => {
      let payload: any
      try { payload = JSON.parse(String(job.payload ?? '{}')) } catch { payload = {} }
      if (runId) return job.threadProjectId === projectId && (payload.runId === runId || job.deliveryRunId === runId)
      if (goalIds.has(payload.goalId) || scheduleIds.has(payload.scheduleId)) return job.threadProjectId === projectId
      if (taskIds.has(String(job.taskId ?? payload.taskId ?? ''))) return job.threadProjectId === projectId
      if (!projectWide) return false
      if (job.threadProjectId === projectId) return true
      return job.threadProjectId === null && job.kind === 'user_turn' && !!one(db, `
        SELECT 1 FROM tasks WHERE projectId IS ? AND originThreadId=? AND json_extract(brief,'$.routing.sourceMessageId')=?
        UNION ALL SELECT 1 FROM automation_schedules WHERE projectId IS ? AND originThreadId=? AND sourceMessageId=?
        UNION ALL SELECT 1 FROM goals WHERE projectId IS ? AND originThreadId=? AND sourceMessageId=?
        UNION ALL SELECT 1 FROM messages WHERE threadId=? AND kind='tool' AND json_extract(data,'$.replyTo')=?
          AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.ok')=1
      `, projectId, job.threadId, job.messageId, projectId, job.threadId, job.messageId,
      projectId, job.threadId, job.messageId, job.threadId, job.messageId, projectId)
    })
  const scopeJobs = jobsInScope()

  inTransaction(db, () => {
    receipt.stoppedItems = stopBoardItems(db, projectId, projectWide, taskIds, goalIds, mode, reason)
    for (const gid of goalIds) {
      const row = one(db, `SELECT status FROM goals WHERE id=? AND status NOT IN (${finishedGoals})`, gid)
      if (!row || mode === 'pause' && row.status === 'paused') continue
      if (mode === 'pause') pauseGoal(db, gid, undefined, reason)
      else stopGoal(db, gid, undefined, reason)
      receipt.stoppedGoals.push(gid)
    }

    for (const sid of scheduleIds) {
      const row = one(db, "SELECT state, json_extract(authScope,'$.awaitingGoalAcceptance') AS awaiting FROM automation_schedules WHERE id=?", sid)
      if (!row || ['completed', 'cancelled'].includes(String(row.state)) || mode === 'pause' && row.state === 'paused' && !row.awaiting) continue
      if (mode === 'pause') pauseSchedule(db, sid, undefined, reason)
      else cancelSchedule(db, sid)
      receipt.stoppedSchedules.push(sid)
    }

    for (const j of scopeJobs) {
      // Existing task/runtime controls do not provide a checkpointed pause.
      if (mode === 'pause' && !['automation_turn', 'goal_turn'].includes(String(j.kind))) continue
      if (j.status === 'awaiting_approval' && typeof j.operation === 'string') {
        const operation = JSON.parse(j.operation)
        if (operation?.id) receipt.invalidatedApprovals.push(String(operation.id))
      }
      const jid = Number(j.id)
      db.prepare("UPDATE chat_jobs SET status='cancelled', operation=NULL WHERE id=?").run(jid)
      if (j.kind === 'bot_delivery') db.prepare("UPDATE bot_messages SET status='rejected' WHERE id=? AND status='delivered'").run(j.messageId)
      cancelledJobs.add(jid)
      changed(db, 'chat', { threadId: j.threadId, messageId: j.messageId, status: 'cancelled' })
    }

    for (const tid of taskIds) {
      const task = one(db, 'SELECT * FROM tasks WHERE id=?', tid)
      if (!task) continue
      const runs = db.prepare(`SELECT * FROM runs WHERE taskId=? AND (? IS NULL OR id=?) AND status IN (${activeRuns})`).all(tid, runId, runId)
      const liveTask = !['completed', 'verified', 'cancelled', 'failed'].includes(String(task.status))
      if (mode === 'pause') {
        if (runs.length || !runId && liveTask) receipt.pending.push({ kind: 'task', id: tid, reason: '当前任务执行器没有可恢复的暂停接口，保留原状态' })
        continue
      }
      for (const r of runs) {
        if (r.status === 'cancelling' || r.status === 'uncertain') continue
        const rid = String(r.id)
        if (one(db, 'SELECT nodeId FROM instances WHERE id=?', task.instanceId)?.nodeId === '@subbot') {
          db.prepare("UPDATE runs SET status='cancelled', pendingRequest=NULL WHERE id=?").run(rid)
          db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(tid)
          db.prepare("UPDATE commands SET status='withdrawn' WHERE runId=? AND status IN ('queued','waiting','held','waiting_dep')").run(rid)
          db.prepare('DELETE FROM run_grants WHERE runId=?').run(rid)
          db.prepare('DELETE FROM communication_grants WHERE runId=?').run(rid)
          changed(db, 'run', { taskId: tid, runId: rid, threadId: r.threadId, status: 'cancelled' })
        } else {
          try {
            control(db, dir, rid, { kind: 'cancel' })
          } catch (error) {
            receipt.pending.push({ kind: 'run', id: rid, reason: error instanceof Error ? error.message : String(error) })
          }
        }
      }
      if (!runId && !runs.length && liveTask) {
        db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(tid)
      }
      if (liveTask && one(db, "SELECT 1 FROM tasks WHERE id=? AND status='cancelled'", tid)) {
        receipt.cancelledTasks.push(tid)
        onTaskStatusChangedForDependencies(db, tid, 'cancelled')
      }
      if (!runId) {
        db.prepare("UPDATE commands SET status='withdrawn' WHERE taskId=? AND status IN ('waiting','held','waiting_dep')").run(tid)
        db.prepare("UPDATE bot_messages SET status='rejected' WHERE taskId=? AND status='delivered' AND kind IN ('assign','handoff')").run(tid)
      }
    }
  })

  for (const job of jobsInScope("'cancelled'")) {
    if (mode === 'pause' && !['automation_turn', 'goal_turn'].includes(String(job.kind))) continue
    const jid = Number(job.id)
    const stoppingChat = hooks.abortChatJob?.(jid)
    const stoppingSubbot = hooks.abortSubbotJob?.(jid)
    const stoppingSystem = hooks.abortSystemTurnJob?.(jid)
    if (stoppingChat || stoppingSubbot || stoppingSystem) {
      receipt.pending.push({ kind: 'job', id: String(jid), reason: '已发出取消信号，执行器尚未退出' })
    }
  }
  receipt.cancelledJobs = [...cancelledJobs]

  for (const gid of goalIds) {
    if (one(db, `SELECT 1 FROM goals WHERE id=? AND status NOT IN (${finishedGoals}${mode === 'pause' ? ",'paused'" : ''})`, gid)) {
      receipt.pending.push({ kind: 'goal', id: gid, reason: '目标仍可派发工作' })
    }
  }
  for (const sid of scheduleIds) {
    if (one(db, "SELECT 1 FROM automation_schedules WHERE id=? AND (state='active' OR (state='paused' AND json_extract(authScope,'$.awaitingGoalAcceptance')=1))", sid)) {
      receipt.pending.push({ kind: 'schedule', id: sid, reason: '计划仍可触发' })
    }
    for (const occ of db.prepare(`SELECT id,status FROM automation_occurrences WHERE scheduleId=? AND status IN (${liveOccurrences})`).all(sid)) {
      receipt.pending.push({ kind: 'occurrence', id: String(occ.id), reason: `轮次状态待核对（${occ.status}）` })
    }
  }
  for (const tid of taskIds) {
    if (mode === 'stop' && hooks.abortSubbotRun) {
      for (const row of db.prepare(`SELECT r.id FROM runs r JOIN instances i ON i.id=r.instanceId
        WHERE r.taskId=? AND (? IS NULL OR r.id=?) AND r.status='cancelled' AND i.nodeId='@subbot'`).all(tid, runId, runId)) {
        const rid = String(row.id)
        if (hooks.abortSubbotRun(rid)) receipt.pending.push({ kind: 'run', id: rid, reason: '小毛球已收到取消信号，执行器尚未退出' })
      }
    }
    for (const r of db.prepare(`SELECT id,instanceId,status FROM runs WHERE taskId=? AND (? IS NULL OR id=?) AND status IN (${activeRuns})`).all(tid, runId, runId)) {
      if (one(db, 'SELECT nodeId FROM instances WHERE id=?', r.instanceId)?.nodeId !== '@subbot') {
        receipt.stillInFlightExternal.push({ taskId: tid, runId: String(r.id), instanceId: String(r.instanceId), status: String(r.status),
          reason: '外部运行尚未有终态回执，须等待或核对节点状态' })
      }
    }
  }
  for (const j of jobsInScope()) receipt.pending.push({ kind: 'job', id: String(j.id), reason: '仍有活动轮次、待送消息或审批' })
  receipt.verifiedClear = receipt.pending.length === 0 && receipt.stillInFlightExternal.length === 0
  return receipt
}
