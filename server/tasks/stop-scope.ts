import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, inTransaction, now, one } from '../db/index.ts'
import { cancelSchedule, pauseSchedule } from '../automation/index.ts'
import { pauseGoal, stopGoal } from '../goals/index.ts'
import { control } from './index.ts'

export type StopScopeInput = {
  projectId?: string | null
  goalId?: string | null
  taskId?: string | null
  scheduleId?: string | null
  mode?: 'stop' | 'pause'
  reason?: string
  excludeChatJobId?: number | null
  excludeMessageId?: string | null
}

export type StopScopeAbortHooks = {
  abortChatJob?: (jobId: number) => void
  abortSubbotJob?: (jobId: number) => void
  abortSystemTurnJob?: (jobId: number) => void
  abortSubbotRun?: (runId: string) => void
}

export type StopScopeReceipt = {
  mode: 'stop' | 'pause'
  scope: { projectId: string | null; goalId: string | null; taskId: string | null; scheduleId: string | null }
  stoppedGoals: string[]
  stoppedSchedules: string[]
  cancelledTasks: string[]
  cancelledJobs: number[]
  invalidatedApprovals: string[]
  stillInFlightExternal: Array<{ taskId: string; runId: string; instanceId: string; status: string; reason: string }>
  verifiedClear: boolean
  preservedData: true
  checkedAt: string
}

export function stopScopeWork(
  db: DatabaseSync,
  dir: string,
  input: StopScopeInput,
  hooks: StopScopeAbortHooks = {}
): StopScopeReceipt {
  const mode: 'stop' | 'pause' = input.mode === 'pause' ? 'pause' : 'stop'
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null
  const goalId = typeof input.goalId === 'string' && input.goalId.trim() ? input.goalId.trim() : null
  const taskId = typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null
  const scheduleId = typeof input.scheduleId === 'string' && input.scheduleId.trim() ? input.scheduleId.trim() : null

  if (!projectId && !goalId && !taskId && !scheduleId) {
    fail('范围化停止需要明确指定 projectId、goalId、taskId 或 scheduleId 之一', 400)
  }
  if (projectId && !one(db, 'SELECT 1 FROM projects WHERE id=?', projectId)) {
    fail('指定项目不存在', 404)
  }

  const stoppedGoals: string[] = []
  const stoppedSchedules: string[] = []
  const cancelledTasks: string[] = []
  const cancelledJobs: number[] = []
  const invalidatedApprovals: string[] = []
  const stillInFlightExternal: StopScopeReceipt['stillInFlightExternal'] = []
  const jobsToAbort = new Set<number>()
  const runsToAbort = new Set<string>()
  const ts = now()

  // 1. Stop or pause goals in scope (including child subgoals).
  const goalIds = new Set<string>()
  if (goalId) {
    goalIds.add(goalId)
    for (const child of db.prepare('SELECT id FROM goals WHERE parentGoalId=?').all(goalId) as any[]) {
      goalIds.add(String(child.id))
    }
  } else if (projectId) {
    for (const row of db.prepare(
      "SELECT id FROM goals WHERE projectId=? AND status NOT IN ('completed','cancelled','failed')"
    ).all(projectId) as any[]) {
      goalIds.add(String(row.id))
    }
  }
  for (const gid of goalIds) {
    const row = one(db, 'SELECT id, status, revision FROM goals WHERE id=?', gid)
    if (!row) continue
    if (['completed', 'cancelled', 'failed'].includes(String(row.status))) continue
    if (mode === 'pause' && row.status === 'paused') continue
    try {
      const res: any = mode === 'pause' ? pauseGoal(db, gid) : stopGoal(db, gid)
      stoppedGoals.push(gid)
      if (Array.isArray(res?.cancelledJobs)) {
        for (const jid of res.cancelledJobs) {
          jobsToAbort.add(Number(jid))
          if (!cancelledJobs.includes(Number(jid))) cancelledJobs.push(Number(jid))
        }
      }
    } catch {
      // Fallback: directly move goal to target state and bump revision so in-flight turns invalidate.
      inTransaction(db, () => {
        db.prepare('UPDATE goals SET status=?, revision=revision+1, updatedAt=? WHERE id=?')
          .run(mode === 'pause' ? 'paused' : 'cancelled', ts, gid)
      })
      stoppedGoals.push(gid)
    }
  }

  // 2. Stop or pause automation schedules in scope.
  const scheduleIds = new Set<string>()
  if (scheduleId) {
    scheduleIds.add(scheduleId)
  } else if (projectId) {
    for (const row of db.prepare(
      "SELECT id FROM automation_schedules WHERE projectId=? AND state NOT IN ('cancelled','completed')"
    ).all(projectId) as any[]) {
      scheduleIds.add(String(row.id))
    }
  } else if (goalId) {
    for (const row of db.prepare(
      "SELECT id FROM automation_schedules WHERE (json_extract(actionConfig,'$.goalId')=? OR json_extract(authScope,'$.deferUntilGoalAccepted')=?) AND state NOT IN ('cancelled','completed')"
    ).all(goalId, goalId) as any[]) {
      scheduleIds.add(String(row.id))
    }
  }
  for (const sid of scheduleIds) {
    const row = one(db, 'SELECT id, state FROM automation_schedules WHERE id=?', sid)
    if (!row) continue
    if (row.state === 'cancelled' || row.state === 'completed') continue
    if (mode === 'pause' && row.state === 'paused') continue
    try {
      const res: any = mode === 'pause' ? pauseSchedule(db, sid) : cancelSchedule(db, sid)
      stoppedSchedules.push(sid)
      if (Array.isArray(res?.cancelledJobs)) {
        for (const jid of res.cancelledJobs) {
          jobsToAbort.add(Number(jid))
          if (!cancelledJobs.includes(Number(jid))) cancelledJobs.push(Number(jid))
        }
      }
    } catch {
      inTransaction(db, () => {
        db.prepare('UPDATE automation_schedules SET state=?, revision=revision+1, updatedAt=? WHERE id=?')
          .run(mode === 'pause' ? 'paused' : 'cancelled', ts, sid)
      })
      stoppedSchedules.push(sid)
    }
  }

  // 3. Cancel active tasks & runs strictly within scope (never touching other projects!).
  const taskRows: any[] = taskId
    ? (one(db, 'SELECT * FROM tasks WHERE id=?', taskId) ? [one(db, 'SELECT * FROM tasks WHERE id=?', taskId)] : [])
    : projectId
      ? (db.prepare("SELECT * FROM tasks WHERE projectId=? AND status IN ('queued','running','waiting_input','blocked','uncertain')").all(projectId) as any[])
      : []

  for (const t of taskRows) {
    if (!t || ['completed', 'cancelled', 'failed'].includes(String(t.status))) continue
    const tid = String(t.id)
    const run = one(db, "SELECT * FROM runs WHERE taskId=? AND status IN ('queued','running','waiting_input','cancelling') ORDER BY rowid DESC LIMIT 1", tid)
    const inst = one(db, 'SELECT nodeId FROM instances WHERE id=?', t.instanceId)
    const isInternalSubbot = inst?.nodeId === '@subbot'
    try {
      if (run) {
        if (isInternalSubbot) {
          inTransaction(db, () => {
            db.prepare("UPDATE runs SET status='cancelled', endedAt=COALESCE(endedAt,?) WHERE id=?").run(ts, run.id)
            db.prepare("UPDATE tasks SET status='cancelled', updatedAt=? WHERE id=?").run(ts, tid)
            db.prepare("UPDATE commands SET status='withdrawn' WHERE runId=? AND status IN ('queued','waiting')").run(run.id)
            db.prepare('DELETE FROM run_grants WHERE runId=?').run(run.id)
            db.prepare('DELETE FROM communication_grants WHERE runId=?').run(run.id)
          })
          runsToAbort.add(String(run.id))
        } else {
          inTransaction(db, () => {
            control(db, dir, String(run.id), { kind: 'cancel' })
          })
          const afterRun = one(db, 'SELECT status FROM runs WHERE id=?', run.id)
          if (afterRun && afterRun.status === 'cancelling') {
            stillInFlightExternal.push({
              taskId: tid,
              runId: String(run.id),
              instanceId: String(t.instanceId),
              status: 'cancelling',
              reason: '外部工作 Agent 已下发取消指令，正在等待节点回执确认中止'
            })
          }
        }
      } else {
        inTransaction(db, () => {
          db.prepare("UPDATE tasks SET status='cancelled', updatedAt=? WHERE id=?").run(ts, tid)
        })
      }
      cancelledTasks.push(tid)
    } catch {
      if (run) {
        stillInFlightExternal.push({
          taskId: tid,
          runId: String(run.id),
          instanceId: String(t.instanceId),
          status: String(run.status),
          reason: '取消外部运行遇到竞态或节点离线，请核对外部运行状态'
        })
      }
    }
  }

  // 4. Cancel queued/working/awaiting_approval chat_jobs strictly within scope (preserving the invoking stop turn itself).
  if (projectId) {
    const scopeJobs = db.prepare(`
      SELECT j.id, j.threadId, j.messageId, j.status, j.kind, j.operation
      FROM chat_jobs j JOIN threads t ON t.id=j.threadId
      WHERE t.projectId=? AND j.status IN ('queued','working','awaiting_approval','budget_paused')
    `).all(projectId) as any[]
    inTransaction(db, () => {
      for (const j of scopeJobs) {
        const jid = Number(j.id)
        if (input.excludeChatJobId && jid === input.excludeChatJobId) continue
        if (input.excludeMessageId && String(j.messageId) === input.excludeMessageId) continue
        if (j.status === 'awaiting_approval' && typeof j.operation === 'string') {
          try {
            const op = JSON.parse(j.operation)
            if (op?.id) invalidatedApprovals.push(String(op.id))
          } catch {}
        }
        db.prepare("UPDATE chat_jobs SET status='cancelled', operation=NULL, inFlight=NULL WHERE id=?").run(jid)
        jobsToAbort.add(jid)
        if (!cancelledJobs.includes(jid)) cancelledJobs.push(jid)
        changed(db, 'chat', { threadId: j.threadId, messageId: j.messageId, status: 'cancelled' })
      }
    })
  }

  // 5. Trigger in-memory aborts for active workers/runs.
  for (const jid of jobsToAbort) {
    try { hooks.abortChatJob?.(jid) } catch {}
    try { hooks.abortSubbotJob?.(jid) } catch {}
    try { hooks.abortSystemTurnJob?.(jid) } catch {}
  }
  for (const rid of runsToAbort) {
    try { hooks.abortSubbotRun?.(rid) } catch {}
  }

  // 6. Re-read DB to honestly verify clear status.
  let remainingActive = 0
  if (projectId) {
    remainingActive += Number(one(db, "SELECT count(*) AS n FROM goals WHERE projectId=? AND status IN ('running','ready','waiting_dependency','waiting_schedule')", projectId)?.n ?? 0)
    remainingActive += Number(one(db, "SELECT count(*) AS n FROM automation_schedules WHERE projectId=? AND state='active'", projectId)?.n ?? 0)
    remainingActive += Number(one(db, "SELECT count(*) AS n FROM automation_occurrences o JOIN automation_schedules s ON s.id=o.scheduleId WHERE s.projectId=? AND o.status IN ('queued','running')", projectId)?.n ?? 0)
    remainingActive += Number(one(db, "SELECT count(*) AS n FROM tasks WHERE projectId=? AND status IN ('queued','running','waiting_input')", projectId)?.n ?? 0)
  } else {
    if (goalId) {
      remainingActive += Number(one(db, "SELECT count(*) AS n FROM goals WHERE id=? AND status IN ('running','ready','waiting_dependency','waiting_schedule')", goalId)?.n ?? 0)
    }
    if (scheduleId) {
      remainingActive += Number(one(db, "SELECT count(*) AS n FROM automation_schedules WHERE id=? AND state='active'", scheduleId)?.n ?? 0)
    }
    if (taskId) {
      remainingActive += Number(one(db, "SELECT count(*) AS n FROM tasks WHERE id=? AND status IN ('queued','running','waiting_input')", taskId)?.n ?? 0)
    }
  }

  return {
    mode,
    scope: { projectId, goalId, taskId, scheduleId },
    stoppedGoals,
    stoppedSchedules,
    cancelledTasks,
    cancelledJobs,
    invalidatedApprovals,
    stillInFlightExternal,
    verifiedClear: remainingActive === 0 && stillInFlightExternal.length === 0,
    preservedData: true,
    checkedAt: now()
  }
}
