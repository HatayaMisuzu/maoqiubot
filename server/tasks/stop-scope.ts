import { stopBoardItems } from '../workbench/workboard-edits.ts'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, inTransaction, must, now, one, unpack } from '../db/primitives.ts'
import { cancelSchedule, pauseSchedule, resumeSchedule } from '../automation/index.ts'
import { pauseGoal, resumeGoal, stopGoal } from '../goals/index.ts'
import { pendingProjectWork } from '../home/lifecycle.ts'
import { resetChatContext } from '../home/visibility.ts'
import { subbotLifecycle } from '../subbots/index.ts'
import { workboardAction } from '../workbench/workboard.ts'
import type { PluginHost } from '../plugins/host.ts'
import { onTaskStatusChangedForDependencies } from '../subbots/teams.ts'
import { control } from './index.ts'

export type StopScopeInput = {
  projectId?: string | null
  goalId?: string | null
  taskId?: string | null
  runId?: string | null
  scheduleId?: string | null
  mode?: 'stop' | 'pause' | 'archive'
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
  mode: 'stop' | 'pause' | 'archive'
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
const activeRuns = "'queued','running','waiting_input','dispatching','cancelling','uncertain'"
const finishedGoals = "'completed','cancelled','failed'"
const liveOccurrences = "'queued','running','awaiting_approval','uncertain'"

type PausedRef = { id: string; revision: number }
type ProjectPause = {
  state: 'paused' | 'archived'
  pausedAt: string
  goals: PausedRef[]
  schedules: PausedRef[]
  deferred: PausedRef[]
  bots: PausedRef[]
  board: PausedRef[]
}

function discardProjectEvents(db: DatabaseSync, projectId: string) {
  db.prepare(`UPDATE automation_event_inbox SET status='discarded', settledAt=?, settleReason='项目暂停期间不追赶'
    WHERE status IN ('pending','claimed') AND (
      (scopeKind='goal' AND scopeId IN (SELECT id FROM goals WHERE projectId=?)) OR
      (scopeKind='schedule' AND scopeId IN (SELECT id FROM automation_schedules WHERE projectId=?)))`).run(now(), projectId, projectId)
}

function suspendProject(db: DatabaseSync, projectId: string, archive: boolean): ProjectPause {
  const original = unpack(must(db, 'SELECT lifecycle FROM projects WHERE id=?', projectId), ['lifecycle']).lifecycle
  // Only restore objects suspended by this action, and only at their exact paused revision.
  const refs = (sql: string) => db.prepare(sql).all(projectId) as PausedRef[]
  const snapshot: ProjectPause = original ?? {
    state: 'paused', pausedAt: now(),
    goals: refs(`SELECT id,revision+1 AS revision FROM goals WHERE projectId=?
      AND status IN ('ready','waiting_schedule','waiting_dependency','running') ORDER BY parentGoalId IS NOT NULL, rowid`),
    schedules: refs(`SELECT id,revision+1 AS revision FROM automation_schedules WHERE projectId=?
      AND state='active' AND actionKind<>'goal_wake'`),
    deferred: refs(`SELECT id,revision+1 AS revision FROM automation_schedules WHERE projectId=?
      AND state='paused' AND json_extract(authScope,'$.awaitingGoalAcceptance')=1`),
    bots: refs(`SELECT id,revision+1 AS revision FROM subbots WHERE lifecycleState='active' AND personalScope=0
      AND json_array_length(projectIdsJson)=1 AND json_extract(projectIdsJson,'$[0]')=?`),
    board: refs(`SELECT id,revision+1 AS revision FROM workboard_items WHERE projectId=? AND disposition='open'
      AND taskId IS NULL AND (authorized=1 OR goalId IS NOT NULL)`)
  }
  if (archive) snapshot.state = 'archived'
  db.prepare('UPDATE projects SET lifecycle=? WHERE id=?').run(JSON.stringify(snapshot), projectId)
  if (!original) resetChatContext(db, projectId)
  return snapshot
}

export function resumeProject(db: DatabaseSync, dir: string, projectId: string, opts: {
  plugins?: PluginHost; nowMs?: number; pausedAt?: string; reviewedOccurrences?: string[]
} = {}) {
  return inTransaction(db, () => {
    const snapshot: ProjectPause = unpack(must(db, 'SELECT lifecycle FROM projects WHERE id=?', projectId), ['lifecycle']).lifecycle
    if (!snapshot || opts.pausedAt && opts.pausedAt !== snapshot.pausedAt) fail('项目状态已变化，请刷新后核对', 409)
    const pending = pendingProjectWork(db, projectId)
    const reviewed = new Set(Array.isArray(opts.reviewedOccurrences) ? opts.reviewedOccurrences : [])
    if (pending.some(p => p.kind !== 'occurrence' || p.status !== 'uncertain' || !reviewed.has(String(p.id)))) {
      fail('停止待核对，请先核实项目在途运行和未确定的操作结果', 409)
    }
    const nowMs = opts.nowMs ?? Date.now()
    discardProjectEvents(db, projectId)
    db.prepare("UPDATE daily_items SET state='cancelled',revision=revision+1 WHERE projectId=? AND state='open' AND kind='reminder' AND dueAt<=?")
      .run(projectId, new Date(nowMs).toISOString())
    db.prepare('UPDATE projects SET lifecycle=NULL WHERE id=?').run(projectId)
    const uncertainSchedules = new Set(pending.map(p => String(p.scheduleId)))
    const blocked = [...uncertainSchedules].map(id => ({id, reason:'此前轮次结果不明，保留原记录，计划仍暂停'}))
    const restore = (refs: PausedRef[], action: (ref: PausedRef) => void) => {
      const restored: string[] = []
      for (const ref of refs) {
        db.exec('SAVEPOINT restore_project_item')
        try {
          action(ref)
          restored.push(ref.id)
        } catch (error) {
          db.exec('ROLLBACK TO restore_project_item')
          if (!(error instanceof Error && 'status' in error)) throw error
          blocked.push({ id: ref.id, reason: error.message })
        } finally {
          db.exec('RELEASE restore_project_item')
        }
      }
      return restored
    }
    const resumedBots = restore(snapshot.bots, ({id, revision}) => {
      subbotLifecycle(db, dir, id, { action: 'resume', expectedRevision: revision }, opts)
    })
    const resumedGoals = restore(snapshot.goals, ({id, revision}) => {
      if (uncertainSchedules.has(one(db,'SELECT scheduleId FROM goals WHERE id=?',id)?.scheduleId)) fail('关联计划结果待核对',409)
      resumeGoal(db, id, revision, nowMs, { dir, plugins: opts.plugins })
    })
    const resumedSchedules = restore(snapshot.schedules.filter(s => !uncertainSchedules.has(s.id)), ({id, revision}) => {
      resumeSchedule(db, id, revision, nowMs, { dir, plugins: opts.plugins })
    })
    for (const {id, revision} of snapshot.deferred) {
      if (uncertainSchedules.has(id)) continue
      db.prepare(`UPDATE automation_schedules SET authScope=json_set(authScope,'$.awaitingGoalAcceptance',json('true')),
        revision=revision+1 WHERE id=? AND revision=? AND state='paused' AND projectId=?
        AND EXISTS(SELECT 1 FROM goals WHERE id=json_extract(authScope,'$.deferUntilGoalAccepted') AND projectId=?
          AND status NOT IN ('completed','cancelled','failed'))`).run(id, revision, projectId, projectId)
    }
    const resumedItems = restore(snapshot.board, ({id, revision}) => {
      const row = must(db, 'SELECT originThreadId,goalId FROM workboard_items WHERE projectId=? AND id=?', projectId, id)
      if (row.goalId && !resumedGoals.includes(row.goalId)) fail('关联目标尚未恢复', 409)
      workboardAction(db, dir, opts.plugins, row.originThreadId, {action:'resume', id, expectedRevision:revision}, 'owner')
    })
    changed(db, 'home', { path: '/projects/' + projectId, projectId, state: 'active' })
    return { projectId, state: 'active', resumedBots, resumedGoals, resumedSchedules, resumedItems, blocked }
  })
}

export function stopScopeWork(
  db: DatabaseSync,
  dir: string,
  input: StopScopeInput,
  hooks: StopScopeAbortHooks = {}
): StopScopeReceipt {
  const mode = input.mode === 'archive' ? 'archive' : input.mode === 'pause' ? 'pause' : 'stop'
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
  if (!projectWide && mode === 'archive') fail('封存请单独指定整个项目，子任务可单独暂停或停止', 400)
  const suspend = projectWide && mode !== 'stop'
  const preservePlans = mode !== 'stop'
  const cancelExecution = mode !== 'pause' || projectWide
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
      if (goalIds.has(payload.goalId) || scheduleIds.has(payload.scheduleId)) return job.threadProjectId === projectId || job.threadProjectId === null
      if (taskIds.has(String(job.taskId ?? payload.taskId ?? ''))) return job.threadProjectId === projectId || job.threadProjectId === null
      if (!projectWide) return false
      if (job.threadProjectId === projectId) return true
      if (job.threadProjectId === null && job.operation) {
        try {
          const operation = JSON.parse(String(job.operation))
          if (operation?.projectId === projectId || JSON.parse(operation?.args ?? '{}')?.projectId === projectId) return true
        } catch { /* Legacy operations without valid routing data require another trusted binding. */ }
      }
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
    const snapshot = suspend ? suspendProject(db, projectId!, mode === 'archive') : null
    receipt.stoppedItems = stopBoardItems(db, projectId, projectWide, taskIds, goalIds, preservePlans ? 'pause' : 'stop', reason)
    for (const gid of goalIds) {
      const row = one(db, `SELECT status FROM goals WHERE id=? AND status NOT IN (${finishedGoals})`, gid)
      if (!row || preservePlans && row.status === 'paused') continue
      if (preservePlans) pauseGoal(db, gid, undefined, reason)
      else stopGoal(db, gid, undefined, reason)
      receipt.stoppedGoals.push(gid)
    }

    for (const sid of scheduleIds) {
      const row = one(db, "SELECT state, json_extract(authScope,'$.awaitingGoalAcceptance') AS awaiting FROM automation_schedules WHERE id=?", sid)
      if (!row || ['completed', 'cancelled'].includes(String(row.state)) || preservePlans && row.state === 'paused' && !row.awaiting) continue
      if (preservePlans) pauseSchedule(db, sid, undefined, reason)
      else cancelSchedule(db, sid)
      receipt.stoppedSchedules.push(sid)
    }

    for (const j of scopeJobs) {
      // Existing task/runtime controls do not provide a checkpointed pause.
      if (!cancelExecution && !['automation_turn', 'goal_turn'].includes(String(j.kind))) continue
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
      if (!cancelExecution) {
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
    if (snapshot) {
      db.prepare('DELETE FROM run_grants WHERE projectId=?').run(projectId)
      for (const sub of snapshot.bots) {
        if (one(db, "SELECT 1 FROM subbots WHERE id=? AND lifecycleState='active' AND revision=?", sub.id, sub.revision - 1)) {
          subbotLifecycle(db, dir, sub.id, { action: 'pause', expectedRevision: sub.revision - 1 })
        }
      }
      for (const r of db.prepare(`SELECT r.id FROM runs r JOIN threads t ON t.id=r.threadId
        WHERE t.projectId=? AND r.taskId IS NULL AND r.status IN (${activeRuns}) AND r.status NOT IN ('uncertain','cancelling')`).all(projectId)) {
        try { control(db, dir, String(r.id), { kind: 'cancel' }) }
        catch (e) { receipt.pending.push({ kind: 'run', id: String(r.id), reason: String(e) }) }
      }
      db.prepare(`UPDATE commands SET status='withdrawn' WHERE threadId IN (SELECT id FROM threads WHERE projectId=?)
        AND kind<>'cancel' AND status IN ('waiting','held','waiting_dep','queued')`).run(projectId)
      db.prepare(`UPDATE bot_messages SET status='rejected' WHERE projectId=? AND status='delivered'
        AND kind IN ('assign','handoff','supervision')`).run(projectId)
      discardProjectEvents(db, projectId!)
      changed(db, 'home', { path: '/projects/' + projectId, projectId, state: snapshot.state })
    }
  })

  for (const job of jobsInScope("'cancelled'")) {
    if (!cancelExecution && !['automation_turn', 'goal_turn'].includes(String(job.kind))) continue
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
    if (one(db, `SELECT 1 FROM goals WHERE id=? AND status NOT IN (${finishedGoals}${preservePlans ? ",'paused'" : ''})`, gid)) {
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
    if (cancelExecution && hooks.abortSubbotRun) {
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
  if (suspend) {
    for (const pending of pendingProjectWork(db, projectId!)) {
      if (!receipt.stillInFlightExternal.some(r => r.runId === pending.id) && !receipt.pending.some(p => p.id === pending.id)) {
        receipt.pending.push({ kind: String(pending.kind), id: String(pending.id), reason: '停止待核对（' + pending.status + '）' })
      }
    }
  }
  receipt.verifiedClear = receipt.pending.length === 0 && receipt.stillInFlightExternal.length === 0
  return receipt
}
