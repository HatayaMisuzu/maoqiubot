import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required, unpack } from '../db/index.ts'
import { createThread, getTask, getThread, message } from '../tasks/index.ts'
import { createSchedule, cancelSchedule, pauseSchedule, resumeSchedule } from '../automation/index.ts'
import type { NormalizedUsage } from '../context/budget.ts'
import { createGoalHandoff, latestValidGoalHandoff, listGoalHandoffs, type UnverifiedClaim, type VerifiedAchievement } from './handoff.ts'
import { collectGoalRunEvidence, evaluateGoalAcceptance, parseGoalAcceptanceChecks, verifyGoalEvidence, type EvidenceCandidate } from './evidence.ts'
import type { PluginHost } from '../plugins/host.ts'
import { assertSubbotScopeAllowed, isInternalBotInstance, resolveSubbotModel } from '../subbots/index.ts'
import { getTeam } from '../subbots/teams.ts'
import { BUDGET_PRESETS } from '../chat/subbot-execution.ts'
import type { BudgetPresetId } from '../chat/principal.ts'

export type GoalMode = 'goal' | 'iteration' | 'watch'
export type GoalStatus =
  | 'draft' | 'ready' | 'running' | 'waiting_dependency' | 'waiting_schedule'
  | 'waiting_approval' | 'paused' | 'budget_paused' | 'blocked'
  | 'completed' | 'failed' | 'cancelled'

export type GoalBudgetConfig = {
  maxIterations: number
  maxModelCallsPerIteration: number
  maxStepsPerIteration: number
  maxTotalModelCalls: number
  maxTotalSteps: number
  maxTotalTokens: number | null
  maxDurationMsPerIteration: number
  maxWaitMs?: number | null
}

export type GoalBudgetUsed = {
  iterations: number
  modelCalls: number
  toolSteps: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  unknownUsageCalls: number
}

export const defaultGoalBudget: GoalBudgetConfig = {
  maxIterations: 30,
  maxModelCallsPerIteration: 30,
  maxStepsPerIteration: 35,
  maxTotalModelCalls: 400,
  maxTotalSteps: 500,
  maxTotalTokens: null,
  maxDurationMsPerIteration: 900_000
}

export const emptyGoalBudgetUsed = (): GoalBudgetUsed => ({
  iterations: 0,
  modelCalls: 0,
  toolSteps: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  unknownUsageCalls: 0
})

export function hydrateGoal(row: any) {
  if (!row) return null
  return unpack(row, [
    'acceptanceCriteria', 'acceptanceChecks', 'acceptanceResults', 'constraints', 'allowedInstances', 'allowedTools',
    'waitingDependency', 'evidenceRefs', 'artifactRefs', 'budgetConfig', 'budgetUsed', 'userNotes'
  ])
}

function parseGoalBudget(raw: any, ceiling?: GoalBudgetConfig, presetId?: BudgetPresetId): GoalBudgetConfig {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const preset = presetId ? BUDGET_PRESETS[presetId] : null
  const int = (v: unknown, def: number, min: number, max: number) => {
    if (v === undefined || v === null || v === '') return def
    const n = Number(v)
    if (!Number.isSafeInteger(n) || n < min || n > max) fail(`目标预算参数须为 ${min} 到 ${max} 的整数`)
    return n
  }
  const optInt = (v: unknown, def: number | null, min: number, max: number) => {
    if (v === undefined) return def
    if (v === null || v === '') return null
    const n = Number(v)
    if (!Number.isSafeInteger(n) || n < min || n > max) fail(`目标令牌上限须为 ${min} 到 ${max} 的整数`)
    return n
  }
  const parsed: GoalBudgetConfig = {
    maxIterations: int(b.maxIterations, preset?.maxIterations ?? defaultGoalBudget.maxIterations, 1, 500),
    maxModelCallsPerIteration: int(b.maxModelCallsPerIteration, preset ? Math.min(100, preset.maxModelCalls) : defaultGoalBudget.maxModelCallsPerIteration, 1, 100),
    maxStepsPerIteration: int(b.maxStepsPerIteration, preset?.maxSteps ?? defaultGoalBudget.maxStepsPerIteration, 1, 150),
    maxTotalModelCalls: int(b.maxTotalModelCalls, preset?.maxTotalModelCalls ?? defaultGoalBudget.maxTotalModelCalls, 1, 50_000),
    maxTotalSteps: int(b.maxTotalSteps, preset?.maxTotalSteps ?? defaultGoalBudget.maxTotalSteps, 1, 50_000),
    maxTotalTokens: optInt(b.maxTotalTokens, defaultGoalBudget.maxTotalTokens, 100, 100_000_000),
    maxDurationMsPerIteration: int(b.maxDurationMsPerIteration, preset?.maxDurationMs ?? defaultGoalBudget.maxDurationMsPerIteration, 5000, 3_600_000),
    maxWaitMs: optInt(b.maxWaitMs, 24 * 60 * 60_000, 60_000, 7 * 24 * 60 * 60_000)
  }
  if (ceiling) {
    if (parsed.maxIterations > ceiling.maxIterations || parsed.maxTotalModelCalls > ceiling.maxTotalModelCalls ||
        parsed.maxTotalSteps > ceiling.maxTotalSteps) {
      fail('不能在后台自动提高目标硬预算上限', 403)
    }
  }
  return parsed
}

export function isGoalBudgetExceeded(config: GoalBudgetConfig, used: GoalBudgetUsed): string | null {
  if (used.iterations >= config.maxIterations) return `已达到目标迭代次数上限（${used.iterations}/${config.maxIterations}）`
  if (used.modelCalls >= config.maxTotalModelCalls) return `已达到累计模型调用上限（${used.modelCalls}/${config.maxTotalModelCalls}）`
  if (used.toolSteps >= config.maxTotalSteps) return `已达到累计工具步数上限（${used.toolSteps}/${config.maxTotalSteps}）`
  if (config.maxTotalTokens != null) {
    if (used.totalTokens >= config.maxTotalTokens) return `已达到累计令牌上限（${used.totalTokens}/${config.maxTotalTokens}）`
    if (used.unknownUsageCalls > 0 && used.unknownUsageCalls * 2000 + used.totalTokens >= config.maxTotalTokens) {
      return `存在 ${used.unknownUsageCalls} 次未报告用量的调用，按保守上限已触及目标令牌限额`
    }
  }
  return null
}

function cleanList(v: unknown, maxItems = 20, maxLen = 600): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim().slice(0, maxLen)).slice(0, maxItems)
}

function validateGoalExecutor(db: DatabaseSync, dir: string | undefined, executorBotId: string, projectId: string | null, plugins?: PluginHost) {
  if (executorBotId === 'main') return 'main'
  const sub = assertSubbotScopeAllowed(db, executorBotId, projectId, true)
  if (dir) {
    const resolved = resolveSubbotModel(dir, sub, plugins)
    if (!resolved.available) fail(`小毛球「${sub.displayName}」当前模型不可用：${resolved.reason ?? '模型配置无效'}`, 409)
  }
  return sub.id
}

function validateGoalTeam(db: DatabaseSync, teamId: string, projectId: string | null) {
  if (!projectId) fail('协作小组仅支持绑定在项目内的持续目标', 403)
  const team = getTeam(db, teamId)
  if (team.projectId !== projectId) fail('协作小组不属于当前目标所在项目', 403)
  if (team.status !== 'active') fail('协作小组已归档，无法绑定至目标', 409)
  return { teamId: team.id, memberIds: team.members.map((m: any) => String(m.botId)) }
}

export function createGoal(db: DatabaseSync, dir: string, b: any, opts: { nowMs?: number; actor?: 'user' | 'system'; plugins?: PluginHost } = {}) {
  if (opts.actor === 'system') fail('持续目标须由真实用户发起授权创建', 403)
  const nowMs = opts.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const title = required(b.title ?? String(b.goalText ?? '').slice(0, 60), '目标标题').slice(0, 120)
  const goalText = required(b.goalText ?? b.goal ?? title, '目标内容').slice(0, 6000)
  const mode = String(b.mode ?? 'goal') as GoalMode
  if (!['goal', 'iteration', 'watch'].includes(mode)) fail('目标模式须为 goal、iteration 或 watch')

  const originThread = getThread(db, required(b.originThreadId, 'originThreadId'))
  if (!isInternalBotInstance(db, String(originThread.instanceId))) fail('目标来源会话须为毛球或小毛球会话')
  const projectId = b.projectId === undefined ? (originThread.projectId ?? null) : (b.projectId || null)
  if (projectId && !one(db, 'SELECT 1 FROM projects WHERE id=?', projectId)) fail('项目不存在', 404)
  if (originThread.projectId && projectId !== originThread.projectId) fail('目标所属项目与来源话题不匹配', 403)

  const requestedExecutor = b.executorBotId === undefined || b.executorBotId === null || b.executorBotId === ''
    ? String(originThread.instanceId || 'main')
    : required(b.executorBotId, '执行 Bot ID')
  const executorBotId = validateGoalExecutor(db, dir, requestedExecutor, projectId, opts.plugins)
  const teamInfo = b.teamId ? validateGoalTeam(db, required(b.teamId, '协作小组 ID'), projectId) : { teamId: null as string | null, memberIds: [] as string[] }

  const acceptanceCriteria = cleanList(b.acceptanceCriteria ?? b.doneWhen)
  const acceptanceChecks = parseGoalAcceptanceChecks(b.acceptanceChecks === undefined ? [] : b.acceptanceChecks, acceptanceCriteria)
  const constraints = cleanList(b.constraints)
  const allowedInstances = b.allowedInstances !== undefined ? cleanList(b.allowedInstances, 20, 128) : teamInfo.memberIds.slice(0, 20)
  const allowedTools = Array.isArray(b.allowedTools) ? cleanList(b.allowedTools, 40, 80) : null
  const modelId = typeof b.modelId === 'string' && b.modelId.trim() ? b.modelId.trim() : null
  const presetId = b.budgetPreset !== undefined ? (['quick', 'standard', 'complex'].includes(String(b.budgetPreset)) ? b.budgetPreset as BudgetPresetId : fail('预算预设无效')) : undefined
  const defaultNoProg = presetId ? BUDGET_PRESETS[presetId].maxNoProgress : (mode === 'watch' ? 3 : 5)
  const maxNoProgress = Math.max(1, Math.min(20, Number(b.maxNoProgress ?? defaultNoProg) || defaultNoProg))
  const notifyPolicy = String(b.notifyPolicy ?? 'on_change')
  if (!['always', 'on_complete', 'on_change', 'on_error', 'silent'].includes(notifyPolicy)) fail('通知策略无效')
  const budgetConfig = parseGoalBudget(b.budgetConfig, undefined, presetId)

  // Dedicated isolated execution thread for this Goal so main chat stays clean
  const workThread = createThread(db, dir, {
    instanceId: executorBotId,
    projectId,
    title: `持续目标 · ${title.slice(0, 60)}`,
    source: 'local'
  })

  const goalId = id()
  let scheduleId: string | null = null
  let initialStatus: GoalStatus = b.startImmediately === false ? 'draft' : (mode === 'watch' ? 'waiting_schedule' : 'ready')

  if (mode === 'watch' || b.watchTrigger) {
    const wt = b.watchTrigger ?? { triggerKind: 'condition', triggerConfig: { checkerId: 'home_query', args: { query: title }, intervalMs: 60_000 } }
    const sched = createSchedule(db, dir, {
      name: `目标监控 · ${title.slice(0, 60)}`,
      projectId,
      originThreadId: originThread.id,
      workThreadId: workThread.id,
      executorBotId,
      actionKind: 'goal_wake',
      instruction: goalText,
      actionConfig: { goalId },
      triggerKind: wt.triggerKind ?? 'condition',
      triggerConfig: wt.triggerConfig ?? {},
      timezone: wt.timezone ?? 'Asia/Shanghai',
      misfirePolicy: wt.misfirePolicy ?? 'coalesce',
      overlapPolicy: 'skip',
      notifyPolicy: 'silent',
      paused: initialStatus === 'draft'
    }, { nowMs, internalGoalWake: true, plugins: opts.plugins })
    scheduleId = sched.id
  }

  db.prepare(`
    INSERT INTO goals(
      id, revision, title, goalText, mode, status, projectId, originThreadId, workThreadId,
      sourceMessageId, scheduleId, executorBotId, teamId, acceptanceCriteria, acceptanceChecks, constraints, allowedInstances,
      allowedTools, modelId, currentPhase, iterationCount, noProgressStreak, maxNoProgress,
      waitingDependency, evidenceRefs, artifactRefs, budgetConfig, budgetUsed,
      nextWakeAt, notifyPolicy, lastProgress, pauseReason, lastError, userNotes, createdAt, updatedAt
    ) VALUES(?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'init',0,0,?,NULL,'[]','[]',?,?,?,?,'目标已创建',NULL,NULL,'[]',?,?)
  `).run(
    goalId, title, goalText, mode, initialStatus, projectId, originThread.id, workThread.id,
    b.sourceMessageId ?? null, scheduleId, executorBotId, teamInfo.teamId, JSON.stringify(acceptanceCriteria), JSON.stringify(acceptanceChecks), JSON.stringify(constraints),
    JSON.stringify(allowedInstances), allowedTools ? JSON.stringify(allowedTools) : null, modelId,
    maxNoProgress, JSON.stringify(budgetConfig), JSON.stringify(emptyGoalBudgetUsed()),
    initialStatus === 'ready' ? nowIso : null, notifyPolicy, nowIso, nowIso
  )

  message(db, workThread.id, 'system', 'activity', `已启动持续目标「${title}」（模式：${mode}，执行 Bot：${executorBotId}）。\n原目标：${goalText}`, {
    goalId, mode, executorBotId, teamId: teamInfo.teamId, acceptanceCriteria, acceptanceChecks, constraints
  })
  changed(db, 'goal', { goalId, action: 'created', status: initialStatus, projectId, executorBotId, teamId: teamInfo.teamId })
  return getGoal(db, goalId)
}

export function getGoal(db: DatabaseSync, goalId: string) {
  const row = must(db, 'SELECT * FROM goals WHERE id=?', goalId)
  const goal = hydrateGoal(row)
  const iterations = db.prepare('SELECT * FROM goal_iterations WHERE goalId=? ORDER BY iterationNumber DESC, attempt DESC LIMIT 30')
    .all(goalId).map((r: any) => unpack(r, ['evidenceJson', 'usageJson']))
  const handoffs = listGoalHandoffs(db, goalId, 10)
  const linkedTasks = db.prepare(`
    SELECT t.id, t.instanceId, t.goal, t.status, t.workThreadId, t.createdAt,
      (SELECT r.status FROM runs r WHERE r.threadId=t.workThreadId ORDER BY r.rowid DESC LIMIT 1) AS runStatus,
      (SELECT r.id FROM runs r WHERE r.threadId=t.workThreadId ORDER BY r.rowid DESC LIMIT 1) AS runId
    FROM tasks t
    WHERE json_extract(t.brief,'$.goalId')=?
    ORDER BY t.rowid DESC LIMIT 20
  `).all(goalId)
  const schedule = goal.scheduleId ? one(db, 'SELECT id, state, triggerKind, nextRunAt, timezone, lastRunAt, lastOutcome FROM automation_schedules WHERE id=?', goal.scheduleId) : null
  return { ...goal, iterations, handoffs, linkedTasks, schedule }
}

export function listGoals(db: DatabaseSync, filter: { projectId?: string | null; hasProjectFilter?: boolean; status?: string; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
  const rows = db.prepare(`
    SELECT * FROM goals
    WHERE (?=0 OR projectId IS ?)
      AND (? IS NULL OR status=?)
    ORDER BY (status IN ('running','ready','waiting_dependency','waiting_schedule','waiting_approval')) DESC, updatedAt DESC
    LIMIT ?
  `).all(
    Number(filter.hasProjectFilter === true), filter.projectId ?? null,
    filter.status ?? null, filter.status ?? null,
    limit
  )
  return rows.map(hydrateGoal)
}

function cancelUnstartedGoalTurns(db: DatabaseSync, goalId: string, at: string, reason: string) {
  db.prepare(`
    UPDATE chat_jobs SET status='cancelled', operation=NULL
    WHERE kind='goal_turn' AND status IN ('queued','working') AND id IN (
      SELECT chatJobId FROM goal_iterations WHERE goalId=? AND status='queued' AND startedAt IS NULL
    )
  `).run(goalId)
  db.prepare(`
    UPDATE goal_iterations SET status='cancelled', finishedAt=?, error=?
    WHERE goalId=? AND status='queued' AND startedAt IS NULL
  `).run(at, reason, goalId)
}

function repairCancelledGoalTurns(db: DatabaseSync, at: string, goalId?: string) {
  db.prepare(`
    UPDATE goal_iterations SET status='cancelled', finishedAt=?, error='关联排队任务已取消'
    WHERE status='queued' AND startedAt IS NULL AND (? IS NULL OR goalId=?) AND EXISTS (
      SELECT 1 FROM chat_jobs j WHERE j.id=goal_iterations.chatJobId AND j.kind='goal_turn' AND j.status='cancelled'
    )
  `).run(at, goalId ?? null, goalId ?? null)
}

function linkedScheduleState(db: DatabaseSync, goal: any): string | null {
  if (!goal.scheduleId) return null
  const schedule = one(db, 'SELECT state, actionKind, actionConfig, projectId, workThreadId FROM automation_schedules WHERE id=?', goal.scheduleId)
  if (!schedule || schedule.actionKind !== 'goal_wake' || JSON.parse(String(schedule.actionConfig)).goalId !== goal.id ||
      schedule.projectId !== goal.projectId || schedule.workThreadId !== goal.workThreadId) {
    fail('目标关联计划不存在或关联信息不匹配', 409)
  }
  return String(schedule.state)
}

export function updateGoal(db: DatabaseSync, goalId: string, b: any, opts: { actor?: 'user' | 'system'; nowMs?: number } = {}) {
  if (opts.actor === 'system') fail('持续目标的授权与预算须由用户调整', 403)
  return inTransaction(db, () => {
    const current = hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (b.expectedRevision !== undefined && Number(b.expectedRevision) !== Number(current.revision)) {
      fail('目标版本已变化，请刷新后再修改', 409)
    }
    if (b.executorBotId !== undefined && String(b.executorBotId) !== String(current.executorBotId || 'main')) {
      fail('不能直接切换已有目标的执行 Bot，请新建目标或由毛球重新委派', 409)
    }
    const teamId = b.teamId === undefined
      ? (current.teamId ?? null)
      : (b.teamId ? validateGoalTeam(db, required(b.teamId, '协作小组 ID'), current.projectId).teamId : null)
    const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString()
    const title = b.title !== undefined ? required(b.title, '目标标题').slice(0, 120) : current.title
    const goalText = b.goalText !== undefined ? required(b.goalText, '目标内容').slice(0, 6000) : current.goalText
    const acceptanceCriteria = b.acceptanceCriteria !== undefined ? cleanList(b.acceptanceCriteria) : current.acceptanceCriteria
    const retainedChecks = (current.acceptanceChecks ?? []).filter((check: { criterion: string }) => acceptanceCriteria.includes(check.criterion))
    const acceptanceChecks = parseGoalAcceptanceChecks(b.acceptanceChecks === undefined ? retainedChecks : b.acceptanceChecks, acceptanceCriteria)
    const criteriaChanged = JSON.stringify(acceptanceCriteria) !== JSON.stringify(current.acceptanceCriteria) ||
      JSON.stringify(acceptanceChecks) !== JSON.stringify(current.acceptanceChecks)
    if (criteriaChanged && current.status === 'completed') fail('已完成目标保留原验收条件，请新建目标核对其他条件', 409)
    const constraints = b.constraints !== undefined ? cleanList(b.constraints) : current.constraints
    const notifyPolicy = b.notifyPolicy !== undefined ? String(b.notifyPolicy) : current.notifyPolicy
    if (!['always', 'on_complete', 'on_change', 'on_error', 'silent'].includes(notifyPolicy)) fail('通知策略无效')
    const maxNoProgress = b.maxNoProgress !== undefined ? Math.max(1, Math.min(20, Number(b.maxNoProgress) || 3)) : current.maxNoProgress
    const budgetConfig = b.budgetConfig !== undefined ? parseGoalBudget({ ...current.budgetConfig, ...b.budgetConfig }) : current.budgetConfig
    const userNotes = [...(Array.isArray(current.userNotes) ? current.userNotes : [])]
    if (typeof b.appendInstruction === 'string' && b.appendInstruction.trim()) {
      const noteText = b.appendInstruction.trim().slice(0, 2000)
      userNotes.push({ text: noteText, at: nowIso, revision: current.revision + 1 })
      message(db, current.workThreadId, 'system', 'activity', `用户追加目标指令（v${current.revision + 1}）：${noteText}`, { goalId, userInstruction: true })
    }
    let status: GoalStatus = current.status
    let pauseReason: string | null = current.pauseReason
    let nextWakeAt: string | null = current.nextWakeAt
    if (status === 'running' || (status === 'budget_paused' && !isGoalBudgetExceeded(budgetConfig, current.budgetUsed))) {
      status = current.mode === 'watch' ? 'waiting_schedule' : 'ready'
      pauseReason = null
      if (status === 'ready') nextWakeAt = nowIso
    }

    cancelUnstartedGoalTurns(db, goalId, nowIso, '目标已更新，原轮次未开始')
    const acceptanceResults = current.status !== 'completed' &&
      (criteriaChanged || current.goalText !== goalText || userNotes.length !== current.userNotes?.length) ? [] : current.acceptanceResults

    db.prepare(`
      UPDATE goals
      SET revision=revision+1, title=?, goalText=?, teamId=?, acceptanceCriteria=?, acceptanceChecks=?, acceptanceResults=?, constraints=?,
          notifyPolicy=?, maxNoProgress=?, budgetConfig=?, userNotes=?,
          status=?, pauseReason=?, nextWakeAt=?, updatedAt=?
      WHERE id=?
    `).run(
      title, goalText, teamId, JSON.stringify(acceptanceCriteria), JSON.stringify(acceptanceChecks), JSON.stringify(acceptanceResults), JSON.stringify(constraints),
      notifyPolicy, maxNoProgress, JSON.stringify(budgetConfig), JSON.stringify(userNotes.slice(-40)),
      status, pauseReason, nextWakeAt, nowIso, goalId
    )
    changed(db, 'goal', { goalId, action: 'updated', status, projectId: current.projectId })
    return getGoal(db, goalId)
  })
}

export function pauseGoal(db: DatabaseSync, goalId: string, expectedRevision?: number, reason = '用户已暂停') {
  return inTransaction(db, () => {
    const current = hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (expectedRevision !== undefined && Number(expectedRevision) !== Number(current.revision)) fail('目标版本已变化，请刷新后重试', 409)
    if (['completed', 'cancelled'].includes(current.status)) fail('已结束的目标无法暂停', 409)
    const scheduleState = linkedScheduleState(db, current)
    const at = now()
    db.prepare("UPDATE goals SET status='paused', pauseReason=?, nextWakeAt=NULL, revision=revision+1, updatedAt=? WHERE id=?")
      .run(reason.slice(0, 400), at, goalId)
    cancelUnstartedGoalTurns(db, goalId, at, `目标已暂停：${reason.slice(0, 400)}`)
    if (scheduleState && !['paused', 'completed', 'cancelled'].includes(scheduleState)) {
      pauseSchedule(db, current.scheduleId, undefined, '关联目标已暂停')
    }
    changed(db, 'goal', { goalId, action: 'paused', status: 'paused', projectId: current.projectId })
    return getGoal(db, goalId)
  })
}

export function resumeGoal(db: DatabaseSync, goalId: string, expectedRevision?: number, nowMs = Date.now(), opts?: { dir?: string; plugins?: PluginHost }) {
  return inTransaction(db, () => {
    const current = hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (expectedRevision !== undefined && Number(expectedRevision) !== Number(current.revision)) fail('目标版本已变化，请刷新后重试', 409)
    if (!['draft', 'paused', 'budget_paused', 'blocked', 'failed'].includes(current.status)) fail('目标当前状态无需恢复', 409)
    const executorBotId = String(current.executorBotId || 'main')
    if (executorBotId !== 'main') {
      validateGoalExecutor(db, opts?.dir, executorBotId, current.projectId ?? null, opts?.plugins)
    }
    if (current.teamId) {
      validateGoalTeam(db, String(current.teamId), current.projectId ?? null)
    }
    const exceeded = isGoalBudgetExceeded(current.budgetConfig, current.budgetUsed)
    if (exceeded) fail('无法恢复目标：' + exceeded + '，请先在允许范围内调整预算', 409)
    const at = new Date(nowMs).toISOString()
    repairCancelledGoalTurns(db, at, goalId)
    const dependencyRun = goalDependencyRun(db, current, current.waitingDependency)
    const dependency = activeGoalDependency(db, current, current.waitingDependency)
    const scheduleState = linkedScheduleState(db, current)
    if (scheduleState === 'cancelled' || (scheduleState === 'completed' && current.mode === 'watch' && !dependencyRun)) {
      fail('关联计划已结束，无法继续监控', 409)
    }
    if (scheduleState && !['active', 'completed'].includes(scheduleState)) {
      resumeSchedule(db, current.scheduleId, undefined, nowMs, opts)
    }
    const nextStatus: GoalStatus = dependency ? 'waiting_dependency' : current.mode === 'watch' && !dependencyRun ? 'waiting_schedule' : 'ready'
    db.prepare(`
      UPDATE goals
      SET status=?, pauseReason=NULL, lastError=NULL, noProgressStreak=0,
          waitingDependency=?, nextWakeAt=?, revision=revision+1, updatedAt=?
      WHERE id=?
    `).run(nextStatus, current.waitingDependency ? JSON.stringify(dependency ?? current.waitingDependency) : null,
      nextStatus === 'ready' ? at : null, at, goalId)
    changed(db, 'goal', { goalId, action: 'resumed', status: nextStatus, projectId: current.projectId })
    return getGoal(db, goalId)
  })
}

export function stopGoal(db: DatabaseSync, goalId: string, expectedRevision?: number, reason = '已由用户停止') {
  return inTransaction(db, () => {
    const current = hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (expectedRevision !== undefined && Number(expectedRevision) !== Number(current.revision)) fail('目标版本已变化，请刷新后重试', 409)
    const at = now()
    const activeJobs = db.prepare(`
      SELECT id FROM chat_jobs
      WHERE kind='goal_turn' AND status IN ('queued','working','awaiting_approval','budget_paused')
        AND json_extract(payload,'$.goalId')=?
    `).all(goalId) as { id: number }[]
    db.prepare(`
      UPDATE chat_jobs SET status='cancelled', operation=NULL
      WHERE kind='goal_turn' AND status IN ('queued','working','awaiting_approval','budget_paused')
        AND json_extract(payload,'$.goalId')=?
    `).run(goalId)
    cancelUnstartedGoalTurns(db, goalId, at, reason)
    db.prepare("UPDATE goals SET status='cancelled', pauseReason=?, waitingDependency=NULL, nextWakeAt=NULL, revision=revision+1, updatedAt=? WHERE id=?")
      .run(reason.slice(0, 400), at, goalId)
    const scheduleState = linkedScheduleState(db, current)
    const scheduleJobs = scheduleState && !['completed', 'cancelled'].includes(scheduleState)
      ? cancelSchedule(db, current.scheduleId, { cancelActiveRun: true }).cancelledJobs : []
    message(db, current.workThreadId, 'system', 'activity', `持续目标已停止：${reason}`, { goalId })
    changed(db, 'goal', { goalId, action: 'cancelled', status: 'cancelled', projectId: current.projectId })
    return { goal: getGoal(db, goalId), cancelledJobs: [...activeJobs.map(j => Number(j.id)), ...scheduleJobs] }
  })
}

export function deleteGoal(db: DatabaseSync, goalId: string, confirm = false) {
  const detail = getGoal(db, goalId)
  const activeRuns = detail.linkedTasks.filter((t: any) => t.runStatus && !['completed', 'failed', 'cancelled', 'blocked'].includes(String(t.runStatus)))
  if ((['running', 'waiting_dependency', 'waiting_approval'].includes(detail.status) || activeRuns.length > 0) && !confirm) {
    fail('该目标仍有活动中的推进轮次或未结束的工作 Bot 运行，请先停止或明确确认', 409)
  }
  if (!['completed', 'cancelled', 'failed'].includes(detail.status)) {
    stopGoal(db, goalId)
  }
  const schedId = detail.scheduleId
  db.prepare('DELETE FROM goals WHERE id=?').run(goalId)
  if (schedId) {
    try { db.prepare('DELETE FROM automation_schedules WHERE id=?').run(schedId) } catch {}
  }
  changed(db, 'goal', { goalId, action: 'deleted', projectId: detail.projectId })
  return { id: goalId, status: 'deleted' }
}

export type GoalTurnOutcome = {
  action: 'reply' | 'wait' | 'delegate' | 'request_approval' | 'propose_complete' | 'block' | 'schedule_next'
  summary: string
  phase?: string
  hypothesis?: string
  metricsBefore?: string
  metricsAfter?: string
  progressed?: boolean
  evidence?: EvidenceCandidate[]
  /** Model supplied claims remain unverified until the host checks their references. */
  evidenceClaims?: VerifiedAchievement[]
  acceptanceAssessments?: unknown
  unverifiedClaims?: UnverifiedClaim[]
  nextStep?: string
  delayMs?: number
  waitingDependency?: { kind: 'task' | 'run' | 'event' | 'schedule'; taskId?: string; runId?: string; workThreadId?: string; reason?: string }
  handoffRequired?: boolean
  handoffReason?: 'phase_boundary' | 'context_limit' | 'model_switch' | 'bot_handoff'
  modelCallsUsed: number
  toolStepsUsed: number
  usage?: NormalizedUsage | null
  /** Number of provider calls with missing or incomplete usage metadata. */
  unknownUsageCalls?: number
  taskId?: string | null
  runId?: string | null
  error?: string
  uncertain?: boolean
}

function goalDependencyRun(db: DatabaseSync, goal: any, dependency: GoalTurnOutcome['waitingDependency']) {
  if (!dependency?.taskId) return null
  return one(db, `
    SELECT r.id, r.taskId, r.status, r.threadId FROM runs r JOIN tasks t ON t.id=r.taskId
    WHERE t.id=? AND t.projectId IS ? AND t.originThreadId=? AND t.workThreadId=r.threadId
      AND json_extract(t.brief,'$.goalId')=? AND (? IS NULL OR r.id=?)
    ORDER BY r.rowid DESC LIMIT 1
  `, dependency.taskId, goal.projectId, goal.workThreadId, goal.id, dependency.runId ?? null, dependency.runId ?? null)
}

const terminalDependencyStates = ['completed', 'failed', 'blocked', 'cancelled']

function activeGoalDependency(db: DatabaseSync, goal: any, dependency: GoalTurnOutcome['waitingDependency']) {
  const run = goalDependencyRun(db, goal, dependency)
  if (!run || terminalDependencyStates.includes(run.status)) return null
  return { ...dependency, taskId: run.taskId, runId: run.id, workThreadId: run.threadId }
}

export function notifyGoalUpdate(
  db: DatabaseSync,
  goal: any,
  summary: string,
  kind: 'progress' | 'completed' | 'paused' | 'blocked' | 'error',
  notify?: (body: string) => void
) {
  const policy = String(goal.notifyPolicy ?? 'on_change')
  if (policy === 'silent') return
  const shouldNotify =
    policy === 'always' ||
    (policy === 'on_complete' && ['completed', 'paused', 'blocked', 'error'].includes(kind)) ||
    (policy === 'on_error' && ['paused', 'blocked', 'error'].includes(kind)) ||
    (policy === 'on_change' && (kind !== 'progress' || summary !== goal.lastProgress))
  if (!shouldNotify) return
  const label = { progress: '推进进展', completed: '已达成完成', paused: '已暂停', blocked: '受阻待处理', error: '执行异常' }[kind]
  const text = `持续目标「${goal.title}」· ${label}\n${summary}`.slice(0, 2400)
  message(
    db,
    String(goal.originThreadId),
    'system',
    'task_update',
    text,
    { goalId: goal.id, workThreadId: goal.workThreadId, status: goal.status, mode: goal.mode, goalUpdate: true },
    [],
    null,
    { sender: { kind: 'system', id: 'goal_engine' }, type: 'goal_notice' }
  )
  try { notify?.(`持续目标「${goal.title}」${label}`) } catch {}
}

export function goalWorker(db: DatabaseSync, dir: string, opts: {
  clock?: () => number
  notify?: (body: string) => void
  onSystemJobQueued?: () => void
  plugins?: PluginHost
  providerOverride?: unknown
} = {}) {
  const clock = opts.clock ?? (() => Date.now())
  repairCancelledGoalTurns(db, new Date(clock()).toISOString())

  // Recover stale running iterations on restart
  const staleIters = db.prepare("SELECT * FROM goal_iterations WHERE status='running'").all() as any[]
  for (const iter of staleIters) {
    const job = iter.chatJobId ? one(db, 'SELECT status FROM chat_jobs WHERE id=?', iter.chatJobId) : null
    if (!job || ['failed', 'cancelled', 'done'].includes(String(job.status))) {
      db.prepare("UPDATE goal_iterations SET status='failed', finishedAt=?, error='工作台重启时原推进轮次中断' WHERE id=?").run(now(), iter.id)
      db.prepare("UPDATE goals SET status='paused', pauseReason='工作台重启时原推进轮次中断，请核对后恢复', updatedAt=? WHERE id=? AND status='running' AND revision=?")
        .run(now(), iter.goalId, iter.goalRevision)
    }
  }

  function wakeGoal(
    goalId: string,
    triggerKey: string,
    triggerKind: 'initial' | 'schedule' | 'dependency_event' | 'resume' | 'continue' | 'manual',
    eventData: Record<string, unknown> = {}
  ): { iterationId: string; chatJobId: number; iterationNumber: number } | null {
    const nowIso = new Date(clock()).toISOString()
    return inTransaction(db, () => {
      const goal = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', goalId))
      if (!goal) return null
      const waiting = ['waiting_dependency', 'waiting_approval'].includes(goal.status)
      const waitingForEvent = goal.status === 'waiting_dependency' && goal.waitingDependency?.kind === 'event'
      if (waiting && triggerKind !== 'dependency_event' && !(waitingForEvent && ['manual', 'schedule'].includes(triggerKind))) return null
      if (!waiting && !['ready', 'waiting_schedule'].includes(goal.status) &&
          !(triggerKind === 'manual' && ['draft', 'blocked', 'failed'].includes(goal.status))) return null

      const executorBotId = String(goal.executorBotId || 'main')
      if (executorBotId !== 'main') {
        try {
          const sub = assertSubbotScopeAllowed(db, executorBotId, goal.projectId ?? null, true)
          if (!opts.providerOverride) {
            const resolved = resolveSubbotModel(dir, sub, opts.plugins)
            if (!resolved.available) fail(`绑定小毛球「${sub.displayName}」模型不可用：${resolved.reason ?? '模型配置无效'}`, 409)
          }
        } catch (e) {
          const reason = (e as Error).message || '绑定的小毛球不可用，目标已暂停'
          db.prepare("UPDATE goals SET status='paused', pauseReason=?, nextWakeAt=NULL, updatedAt=? WHERE id=?")
            .run(reason, nowIso, goal.id)
          notifyGoalUpdate(db, { ...goal, status: 'paused' }, reason, 'paused', opts.notify)
          changed(db, 'goal', { goalId: goal.id, status: 'paused', reason })
          return null
        }
      }

      const exceeded = isGoalBudgetExceeded(goal.budgetConfig, goal.budgetUsed)
      if (exceeded) {
        db.prepare("UPDATE goals SET status='budget_paused', pauseReason=?, nextWakeAt=NULL, updatedAt=? WHERE id=?")
          .run(exceeded, nowIso, goal.id)
        notifyGoalUpdate(db, { ...goal, status: 'budget_paused' }, exceeded, 'paused', opts.notify)
        changed(db, 'goal', { goalId: goal.id, status: 'budget_paused', reason: exceeded })
        return null
      }

      const activeIter = one(db, "SELECT id FROM goal_iterations WHERE goalId=? AND status IN ('queued','running') LIMIT 1", goal.id)
      if (activeIter) return null

      const lastIteration = one(db, 'SELECT max(iterationNumber) AS value FROM goal_iterations WHERE goalId=?', goal.id)
      const nextIterNum = Math.max(Number(lastIteration?.value ?? 0), Number(goal.iterationCount ?? 0)) + 1
      const latestHandoff = latestValidGoalHandoff(db, goal.id)
      const contextEpoch = latestHandoff ? latestHandoff.contextEpoch : 1
      const iterId = id()
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO goal_iterations(
          id, goalId, goalRevision, iterationNumber, attempt, triggerKind, triggerKey,
          status, contextEpoch, createdAt
        ) VALUES(?,?,?,?,1,?,?,'queued',?,?)
      `).run(iterId, goal.id, goal.revision, nextIterNum, triggerKind, triggerKey, contextEpoch, nowIso)
      if (!inserted.changes) return null

      const triggerMsgId = message(
        db,
        String(goal.workThreadId),
        'system',
        'goal_trigger',
        `[目标推进第 ${nextIterNum} 轮] ${goal.title}（触发：${triggerKind}）`,
        { goalId: goal.id, iterationId: iterId, iterationNumber: nextIterNum, triggerKind, triggerKey, eventData, goalRevision: goal.revision },
        [],
        null,
        { sender: { kind: 'system', id: 'goal_engine' }, type: 'goal_trigger' }
      )

      const jobPayload = {
        goalId: goal.id,
        goalRevision: goal.revision,
        executorBotId,
        teamId: goal.teamId ?? null,
        iterationId: iterId,
        iterationNumber: nextIterNum,
        contextEpoch,
        triggerKind,
        triggerKey,
        eventData
      }
      const jobRes = db.prepare(`
        INSERT INTO chat_jobs(threadId, messageId, status, kind, payload)
        VALUES(?, ?, 'queued', 'goal_turn', ?)
      `).run(goal.workThreadId, triggerMsgId, JSON.stringify(jobPayload))
      const chatJobId = Number(jobRes.lastInsertRowid)
      db.prepare('UPDATE goal_iterations SET chatJobId=? WHERE id=?').run(chatJobId, iterId)
      db.prepare("UPDATE goals SET status='running', waitingDependency=NULL, nextWakeAt=NULL, updatedAt=? WHERE id=?")
        .run(nowIso, goal.id)
      changed(db, 'goal', { goalId: goal.id, status: 'running', iterationId: iterId, iterationNumber: nextIterNum })
      opts.onSystemJobQueued?.()
      return { iterationId: iterId, chatJobId, iterationNumber: nextIterNum }
    })
  }

  function applyGoalTurnOutcome(goalId: string, iterationId: string, expectedRevision: number, outcome: GoalTurnOutcome) {
    const nowMs = clock()
    const nowIso = new Date(nowMs).toISOString()
    inTransaction(db, () => {
      const goal = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', goalId))
      const iter = one(db, 'SELECT * FROM goal_iterations WHERE id=? AND goalId=?', iterationId, goalId)
      if (!goal || !iter || Number(iter.goalRevision) !== expectedRevision || !['queued', 'running'].includes(iter.status)) return
      const started = iter.status === 'running'

      // Always record real usage even if goal was paused/revised mid-flight
      const used: GoalBudgetUsed = { ...emptyGoalBudgetUsed(), ...goal.budgetUsed }
      used.iterations += Number(started)
      used.modelCalls += outcome.modelCallsUsed
      used.toolSteps += outcome.toolStepsUsed
      if (outcome.usage?.reported) {
        used.inputTokens += outcome.usage.inputTokens ?? 0
        used.outputTokens += outcome.usage.outputTokens ?? 0
        used.totalTokens += outcome.usage.totalTokens ?? ((outcome.usage.inputTokens ?? 0) + (outcome.usage.outputTokens ?? 0))
      }
      // Missing usage is still a real provider call. Keep this call-level
      // count separate from the aggregate so known calls cannot erase it.
      const partialUsage = outcome.usage?.reported &&
        (outcome.usage.inputTokens == null || outcome.usage.outputTokens == null || outcome.usage.totalTokens == null)
      used.unknownUsageCalls += outcome.unknownUsageCalls ?? ((partialUsage || !outcome.usage?.reported) && outcome.modelCallsUsed > 0
        ? outcome.modelCallsUsed : 0)

      // If user paused/cancelled/updated goal mid-flight, do not overwrite user state or auto-dispatch next step!
      if (goal.status !== 'running' || Number(goal.revision) !== expectedRevision) {
        db.prepare(`
          UPDATE goal_iterations
          SET status='cancelled', finishedAt=?, summary=?, usageJson=?, error=?
          WHERE id=?
        `).run(nowIso, outcome.summary.slice(0, 1500), outcome.usage ? JSON.stringify(outcome.usage) : null,
          outcome.uncertain ? outcome.error ?? outcome.summary : '目标在推进期间被修改或暂停，保留已记录结果且不再自动派发', iterationId)
        db.prepare('UPDATE goals SET iterationCount=iterationCount+?, budgetUsed=? WHERE id=?')
          .run(Number(started), JSON.stringify(used), goal.id)
        return
      }

      const unverifiedClaims = [...(outcome.unverifiedClaims ?? [])]
      for (const claim of outcome.evidenceClaims ?? []) {
        if (claim?.summary) unverifiedClaims.push({ summary: String(claim.summary).slice(0, 600), source: 'model', observedAt: nowIso })
      }

      const previous = (Array.isArray(goal.evidenceRefs) ? goal.evidenceRefs : []) as VerifiedAchievement[]
      const runEvidence = outcome.taskId ? collectGoalRunEvidence(db, goal, outcome.taskId, outcome.runId ?? undefined) : []
      const verification = verifyGoalEvidence(db, dir, goal, [
        ...previous,
        ...previous.filter(e => e.evidenceKind === 'task_receipt').map(e => ({ evidenceKind: 'delivery_check' as const, refId: e.refId })),
        ...(outcome.evidence ?? []), ...runEvidence
      ], { iterationId })
      unverifiedClaims.push(...verification.unverified)
      const refOf = (e: VerifiedAchievement) => `${e.evidenceKind}:${e.refId}`
      const keyOf = (e: VerifiedAchievement) => e.progressKey ?? refOf(e)
      const evidenceByKey = new Map<string, VerifiedAchievement>()
      for (const evidence of verification.verified) {
        const key = keyOf(evidence)
        const prior = evidenceByKey.get(key)
        if ((prior?.sourceOrder ?? 0) > (evidence.sourceOrder ?? 0)) continue
        if (prior?.version !== evidence.version) evidenceByKey.delete(key)
        evidenceByKey.set(key, evidence)
      }
      const allEvidence = [...evidenceByKey.values()].slice(-50)
      const nextPhase = outcome.phase?.trim() ? outcome.phase.trim().slice(0, 120) : goal.currentPhase
      const phaseChanged = nextPhase !== goal.currentPhase
      const previousEvidence = new Map(previous.map(e => [keyOf(e), e]))
      const seenRefs = new Set(previous.map(refOf))
      const missingKeys = allEvidence.filter(e => !previousEvidence.has(keyOf(e))).flatMap(e => [keyOf(e), refOf(e)])
      if (missingKeys.length) {
        // The goal summary retains only the newest evidence. Evicted or temporarily
        // unreadable evidence must still compare against its last observed version.
        const history = db.prepare(`
          SELECT e.value FROM goal_iterations i JOIN json_each(i.evidenceJson) e
          WHERE i.goalId=? AND i.iterationNumber<? AND i.status NOT IN ('cancelled','queued','running')
            AND COALESCE(json_extract(e.value,'$.progressKey'), json_extract(e.value,'$.evidenceKind') || ':' || json_extract(e.value,'$.refId'))
              IN (SELECT value FROM json_each(?))
          ORDER BY i.iterationNumber DESC
        `).all(goal.id, iter.iterationNumber, JSON.stringify(missingKeys))
        for (const row of history) {
          const evidence = JSON.parse(String(row.value)) as VerifiedAchievement
          if (!previousEvidence.has(keyOf(evidence))) previousEvidence.set(keyOf(evidence), evidence)
          seenRefs.add(refOf(evidence))
        }
      }
      const newEvidence = allEvidence.filter(e => {
        const prior = previousEvidence.get(keyOf(e))
        if (prior) return prior.version !== e.version && (e.sourceOrder ?? 0) >= (prior.sourceOrder ?? 0)
        return !seenRefs.has(refOf(e))
      })
      const job = iter.triggerKind === 'schedule' && goal.scheduleId
        ? unpack(one(db, 'SELECT payload FROM chat_jobs WHERE id=?', iter.chatJobId), ['payload']) : null
      const observation = goal.mode === 'watch' && !!job?.payload?.eventData?.occurrenceId && !!one(db, `
        SELECT 1 FROM automation_occurrences WHERE id=? AND scheduleId=? AND status='completed'
      `, job.payload.eventData.occurrenceId, goal.scheduleId)
      const commandRefs = new Set(verification.details.filter(item => item.details.command).map(item => item.evidence.refId))
      const progressed = observation || newEvidence.some(e => ['file_read', 'delivery_check'].includes(e.evidenceKind) || commandRefs.has(e.refId))
      // Allow a phase transition one exploratory turn after objective progress (or at the start).
      const previousTurn = one(db, `
        SELECT progressed FROM goal_iterations WHERE goalId=? AND iterationNumber<? AND startedAt IS NOT NULL
          AND status NOT IN ('cancelled','queued','running') ORDER BY iterationNumber DESC LIMIT 1
      `, goal.id, iter.iterationNumber)
      const canExplore = (phaseChanged || newEvidence.some(e => e.evidenceKind === 'home_record')) && !outcome.error &&
        (!previousTurn || previousTurn.progressed === 1)
      const priorNoProgress = Number(goal.noProgressStreak ?? 0)
      const activeDependency = outcome.action === 'delegate' || outcome.action === 'wait'
        ? activeGoalDependency(db, goal, outcome.waitingDependency ?? (outcome.taskId
          ? { kind: 'task', taskId: outcome.taskId, runId: outcome.runId ?? undefined } : undefined)) : null
      const nextNoProgress = progressed ? 0 : priorNoProgress + Number(!canExplore && !(activeDependency && outcome.action === 'wait'))
      const budgetExceeded = isGoalBudgetExceeded(goal.budgetConfig, used)
      const acceptance = evaluateGoalAcceptance(goal, verification, outcome.acceptanceAssessments, { observation })

      let nextStatus: GoalStatus = goal.status
      let iterStatus = 'completed'
      let pauseReason: string | null = null
      let nextWakeAt: string | null = null
      let waitingDep: any = null
      let notifyKind: 'progress' | 'completed' | 'paused' | 'blocked' | 'error' = 'progress'

      if (outcome.uncertain) {
        iterStatus = 'failed'
        nextStatus = 'paused'
        pauseReason = (outcome.error ?? outcome.summary).slice(0, 400)
        notifyKind = 'error'
      } else if (outcome.action === 'propose_complete' && !outcome.error && acceptance.passed) {
        nextStatus = 'completed'
        notifyKind = 'completed'
      } else if (budgetExceeded) {
        iterStatus = 'budget_paused'
        nextStatus = 'budget_paused'
        pauseReason = budgetExceeded
        notifyKind = 'paused'
      } else if (outcome.error) {
        iterStatus = 'failed'
        nextStatus = nextNoProgress >= goal.maxNoProgress ? 'paused' : 'blocked'
        pauseReason = outcome.error.slice(0, 400)
        notifyKind = 'error'
      } else if (outcome.action === 'propose_complete') {
        unverifiedClaims.push({ summary: '模型提议完成但缺少可核对证据', source: 'model', observedAt: nowIso })
        nextStatus = nextNoProgress >= goal.maxNoProgress ? 'paused' : 'blocked'
        pauseReason = '模型提议完成，但尚未收集到可核对的验收证据，请核对成果或补充检查'
        notifyKind = 'blocked'
      } else if (nextNoProgress < goal.maxNoProgress && (activeDependency ||
          (outcome.action === 'wait' && !outcome.taskId && goal.mode !== 'watch'))) {
        iterStatus = 'waiting_dependency'
        nextStatus = 'waiting_dependency'
        waitingDep = { ...(activeDependency ?? { kind: 'event', reason: outcome.summary.slice(0, 400) }), since: nowIso }
      } else if (outcome.action === 'request_approval') {
        iterStatus = 'waiting_approval'
        nextStatus = 'waiting_approval'
        pauseReason = outcome.summary.slice(0, 400)
        notifyKind = 'paused'
      } else if (outcome.action === 'block') {
        iterStatus = 'blocked'
        nextStatus = 'blocked'
        pauseReason = outcome.summary.slice(0, 400)
        notifyKind = 'blocked'
      } else if (nextNoProgress >= goal.maxNoProgress) {
        iterStatus = 'no_progress'
        nextStatus = 'paused'
        pauseReason = `连续 ${nextNoProgress} 轮未产生可核对进展，已自动暂停等待检查`
        waitingDep = activeDependency
        notifyKind = 'paused'
      } else if (goal.mode === 'watch') {
        // Watch mode returns to sleep until next scheduled/event wake
        nextStatus = 'waiting_schedule'
      } else if (outcome.action === 'schedule_next' || goal.mode === 'iteration' || goal.mode === 'goal') {
        const delayMs = Math.max(0, Math.min(3600_000, Number(outcome.delayMs ?? 200)))
        nextStatus = delayMs > 0 ? 'waiting_schedule' : 'ready'
        nextWakeAt = new Date(nowMs + delayMs).toISOString()
      }

      // Create persistent Handoff at phase boundaries, context pressure, or iteration transitions
      const prevHandoff = latestValidGoalHandoff(db, goal.id)
      const currentEpoch = prevHandoff ? prevHandoff.contextEpoch : 1
      if (phaseChanged || outcome.handoffRequired || goal.mode === 'iteration' || nextStatus === 'completed') {
        const linkedTaskRows = db.prepare(`
          SELECT t.id, t.workThreadId, th.sessionId,
                 (SELECT r.id FROM runs r WHERE r.threadId=t.workThreadId ORDER BY r.rowid DESC LIMIT 1) AS runId
          FROM tasks t LEFT JOIN threads th ON th.id=t.workThreadId
          WHERE json_extract(t.brief,'$.goalId')=?
          ORDER BY t.rowid DESC LIMIT 10
        `).all(goal.id) as any[]
        const nextEpoch = (outcome.handoffRequired || phaseChanged || goal.mode === 'iteration') ? currentEpoch + 1 : currentEpoch
        createGoalHandoff(db, {
          goalId: goal.id,
          goalRevision: goal.revision,
          iterationNumber: Number(iter.iterationNumber),
          contextEpoch: nextEpoch,
          reason: outcome.handoffReason ?? (phaseChanged ? 'phase_boundary' : 'phase_boundary'),
          phase: nextPhase,
          verifiedAchievements: allEvidence.slice(-15),
          unverifiedClaims: unverifiedClaims.slice(-10),
          acceptanceResults: acceptance.results,
          refs: {
            taskIds: linkedTaskRows.map(r => String(r.id)),
            runIds: linkedTaskRows.map(r => r.runId).filter(Boolean).map(String),
            nativeSessionIds: linkedTaskRows.map(r => r.sessionId).filter(Boolean).map(String),
            sourceThreadIds: [String(goal.originThreadId), String(goal.workThreadId)]
          },
          constraints: goal.constraints,
          budgetSnapshot: { config: goal.budgetConfig, used },
          blockers: pauseReason ? [pauseReason] : [],
          nextStep: outcome.nextStep ?? null
        })
      }

      db.prepare(`
        UPDATE goal_iterations
        SET status=?, hypothesis=?, actionTaken=?, taskId=?, runId=?,
            metricsBefore=?, metricsAfter=?, progressed=?, evidenceJson=?,
            summary=?, nextRecommendation=?, usageJson=?, error=?, finishedAt=?
        WHERE id=?
      `).run(
        iterStatus,
        outcome.hypothesis ?? null,
        outcome.action,
        outcome.taskId ?? null,
        outcome.runId ?? null,
        outcome.metricsBefore ?? null,
        outcome.metricsAfter ?? null,
        Number(progressed),
        JSON.stringify(newEvidence),
        outcome.summary.slice(0, 2000),
        outcome.nextStep ?? null,
        outcome.usage ? JSON.stringify(outcome.usage) : null,
        outcome.error ?? null,
        nowIso,
        iterationId
      )

      db.prepare(`
        UPDATE goals
        SET status=?, currentPhase=?, iterationCount=iterationCount+?, noProgressStreak=?,
            waitingDependency=?, evidenceRefs=?, acceptanceResults=?, budgetUsed=?, nextWakeAt=?,
            lastProgress=?, pauseReason=?, lastError=?, updatedAt=?
        WHERE id=?
      `).run(
        nextStatus,
        nextPhase,
        Number(started),
        nextNoProgress,
        waitingDep ? JSON.stringify(waitingDep) : null,
        JSON.stringify(allEvidence),
        JSON.stringify(acceptance.results),
        JSON.stringify(used),
        nextWakeAt,
        progressed ? outcome.summary.slice(0, 1000) : goal.lastProgress,
        pauseReason,
        outcome.error ?? null,
        nowIso,
        goal.id
      )

      if (notifyKind !== 'progress' || progressed || goal.notifyPolicy === 'always') {
        notifyGoalUpdate(db, { ...goal, status: nextStatus }, pauseReason ? `${outcome.summary}\n${pauseReason}` : outcome.summary, notifyKind, opts.notify)
      }
      changed(db, 'goal', { goalId: goal.id, status: nextStatus, iterationId, phase: nextPhase })
    })
  }

  function onTaskRunEvent(event: {
    taskId: string
    runId?: string
    eventKey: string
    kind: string
    status?: string
    summary?: string
  }) {
    if (!db.isOpen || !event.taskId) return
    let goalId: string | null = null
    try {
      const task = getTask(db, event.taskId)
      goalId = typeof task.brief?.goalId === 'string' ? task.brief.goalId : null
    } catch { return }
    if (!goalId) return
    const goal = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (!goal || !['waiting_dependency', 'waiting_approval'].includes(goal.status)) return
    const run = goalDependencyRun(db, goal, goal.waitingDependency)
    if (!run || run.taskId !== event.taskId || run.id !== event.runId) return
    if (!['completed', 'failed', 'blocked', 'delivery', 'handoff', 'question', 'input_required'].includes(event.kind)) return

    if (event.kind === 'input_required') {
      if (goal.status === 'waiting_approval') return
      db.prepare("UPDATE goals SET status='waiting_approval', pauseReason=?, updatedAt=? WHERE id=? AND status='waiting_dependency'")
        .run('工作 Bot 正等待原生授权，请在工作话题中确认后恢复目标', new Date(clock()).toISOString(), goal.id)
      notifyGoalUpdate(db, { ...goal, status: 'waiting_approval' }, '关联工作 Bot 正等待你的原生授权。', 'paused', opts.notify)
      changed(db, 'goal', { goalId: goal.id, status: 'waiting_approval', taskId: event.taskId })
      return
    }

    // Transition waiting_dependency -> wake next iteration with deduplicated triggerKey
    const triggerKey = `dep:${event.taskId}:${event.runId ?? 'none'}:${event.eventKey}`
    wakeGoal(goal.id, triggerKey, 'dependency_event', {
      taskId: event.taskId,
      runId: event.runId ?? null,
      kind: event.kind,
      status: event.status ?? event.kind,
      summary: event.summary ?? ''
    })
  }

  function tick() {
    if (!db.isOpen) return
    const nowIso = new Date(clock()).toISOString()
    const due = db.prepare(`
      SELECT * FROM goals
      WHERE status IN ('ready','waiting_schedule') AND nextWakeAt IS NOT NULL AND nextWakeAt<=?
      ORDER BY nextWakeAt ASC LIMIT 10
    `).all(nowIso)
    for (const row of due) {
      const goal = hydrateGoal(row)
      const triggerKind = goal.iterationCount === 0 ? 'initial' : 'continue'
      const run = goalDependencyRun(db, goal, goal.waitingDependency)
      const event = run && terminalDependencyStates.includes(run.status)
        ? { taskId: run.taskId, runId: run.id, kind: run.status, status: run.status } : undefined
      wakeGoal(goal.id, `${triggerKind}:${goal.revision}:${goal.iterationCount + 1}:${nowIso}`, triggerKind, event)
    }
    // Recover completed dependencies after a restart or when a run was cancelled before receipt.
    const settled = db.prepare(`
      SELECT g.id AS goalId, r.id AS runId, r.taskId, r.status
      FROM goals g JOIN runs r ON r.id=json_extract(g.waitingDependency,'$.runId')
      JOIN tasks t ON t.id=r.taskId AND t.id=json_extract(g.waitingDependency,'$.taskId')
      WHERE g.status IN ('waiting_dependency','waiting_approval') AND r.status IN ('completed','failed','blocked','cancelled')
        AND t.originThreadId=g.workThreadId AND t.projectId IS g.projectId AND json_extract(t.brief,'$.goalId')=g.id
      LIMIT 10
    `).all()
    for (const row of settled) {
      wakeGoal(String(row.goalId), `dep-settled:${row.runId}:${row.status}`, 'dependency_event', {
        taskId: row.taskId, runId: row.runId, kind: row.status, status: row.status
      })
    }
    // Auto-pause goals stuck waiting on an unresponsive dependency or approval beyond maxWaitMs.
    const waiting = db.prepare(`
      SELECT * FROM goals WHERE status IN ('waiting_dependency','waiting_approval') LIMIT 20
    `).all().map(hydrateGoal)
    const nowMs = clock()
    for (const goal of waiting) {
      const maxWaitMs = Number(goal.budgetConfig?.maxWaitMs ?? 24 * 60 * 60_000)
      if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) continue
      const sinceIso = goal.waitingDependency?.since ?? goal.updatedAt
      const sinceMs = Date.parse(String(sinceIso || ''))
      if (!Number.isFinite(sinceMs) || nowMs - sinceMs < maxWaitMs) continue
      const reason = `等待依赖或审批超过 ${Math.round(maxWaitMs / 60_000)} 分钟，已自动暂停并保留当前检查点，可随时恢复。`
      inTransaction(db, () => {
        db.prepare("UPDATE goals SET status='paused', pauseReason=?, updatedAt=? WHERE id=? AND status IN ('waiting_dependency','waiting_approval')")
          .run(reason, nowIso, goal.id)
        if (goal.originThreadId && goal.notifyPolicy !== 'silent') {
          message(db, goal.originThreadId, 'assistant', 'goal_update', `持续目标「${goal.title}」已自动暂停：${reason}`, {
            goalId: goal.id, status: 'paused', autoPaused: true
          })
        }
        changed(db, 'goal', { goalId: goal.id, status: 'paused', reason })
      })
    }
  }

  return {
    tick,
    wakeGoal,
    applyGoalTurnOutcome,
    onTaskRunEvent
  }
}
