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
import type { BudgetPresetId, SpaceDeliveryAuth, WebSearchAuth } from '../chat/principal.ts'
import {
  claimPendingInboxEvents,
  countPendingInboxEvents,
  enqueueInboxEvent,
  listInboxEvents,
  releaseClaimedInboxEvents,
  settleInboxEvents,
  type InboxEventRecord
} from '../automation/event-inbox.ts'
import { normalizeHypothesisFingerprint } from '../self-improve/experiments.ts'

export type GoalMode = 'goal' | 'iteration' | 'watch'
export type GoalStatus =
  | 'draft' | 'ready' | 'running' | 'waiting_dependency' | 'waiting_schedule'
  | 'waiting_approval' | 'paused' | 'budget_paused' | 'blocked'
  | 'completed' | 'failed' | 'cancelled'

export type GoalRollingBudget = {
  windowMs: number
  maxModelCalls?: number | null
  maxTokens?: number | null
  maxToolSteps?: number | null
}

export type RejectedHypothesisRecord = {
  fingerprint: string
  summary: string
  retryWhen?: string
  at: string
}

export type MaintenancePolicy = {
  enabled: boolean
  phase: 'bootstrap' | 'maintaining' | 'hibernating'
  hibernating: boolean
  hibernateReason?: string | null
  reviewIntervalMs?: number | null
  nextReviewAt?: string | null
  exploreDirections?: string[]
  rejectedHypotheses?: RejectedHypothesisRecord[]
  rollingBudget?: GoalRollingBudget | null
  spaceDelivery?: SpaceDeliveryAuth | null
  webSearch?: WebSearchAuth | null
  allowSubgoalSpawn?: boolean
  maxActiveSubgoals?: number
  eventSubscriptions?: string[]
  lastEvaluatedAt?: string | null
}

export type RollingUsageEntry = {
  at: number
  modelCalls: number
  toolSteps: number
  totalTokens: number
  unknownUsageCalls: number
  sourceGoalId?: string
}

export type GoalExperimentRecord = {
  problem?: string
  hypothesis?: string
  baselineRef: string
  candidateRef?: string
  verdict: 'keep' | 'discard' | 'defer'
  reason: string
  retryWhen?: string
  evidenceRefs?: string[]
  fingerprint?: string
  criteriaDigest?: string
  expectedCriteriaDigest?: string
  complexityDelta?: number
  simplified?: boolean
  tampered?: boolean
  newEvidenceRef?: string
}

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
    'waitingDependency', 'evidenceRefs', 'artifactRefs', 'budgetConfig', 'budgetUsed', 'userNotes',
    'maintenancePolicy', 'rollingUsageJson'
  ])
}

export function parseMaintenancePolicy(raw: unknown, existing?: MaintenancePolicy | null): MaintenancePolicy | null {
  if (raw === undefined) return existing ?? null
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('maintenancePolicy 须为对象')
  const r = raw as Record<string, unknown>
  const enabled = r.enabled !== undefined ? Boolean(r.enabled) : (existing?.enabled ?? true)
  const phaseRaw = r.phase ?? existing?.phase ?? 'bootstrap'
  if (!['bootstrap', 'maintaining', 'hibernating'].includes(String(phaseRaw))) fail('维护阶段 phase 无效')
  let reviewIntervalMs: number | null = existing?.reviewIntervalMs ?? 6 * 60 * 60_000
  if (r.reviewIntervalMs !== undefined) {
    if (r.reviewIntervalMs === null) reviewIntervalMs = null
    else {
      const n = Number(r.reviewIntervalMs)
      if (!Number.isSafeInteger(n) || n < 60_000 || n > 30 * 24 * 60 * 60_000) {
        fail('reviewIntervalMs 须为 60000 毫秒到 30 天之间的整数')
      }
      reviewIntervalMs = n
    }
  }
  let rollingBudget: GoalRollingBudget | null = existing?.rollingBudget ?? null
  if (r.rollingBudget !== undefined) {
    if (r.rollingBudget === null) rollingBudget = null
    else if (typeof r.rollingBudget === 'object' && !Array.isArray(r.rollingBudget)) {
      const rb = r.rollingBudget as Record<string, unknown>
      const windowMs = rb.windowMs === undefined ? 24 * 60 * 60_000 : Number(rb.windowMs)
      if (!Number.isSafeInteger(windowMs) || windowMs < 60_000 || windowMs > 30 * 24 * 60 * 60_000) {
        fail('滚动预算窗口 windowMs 须为 1 分钟到 30 天之间的整数')
      }
      const optBound = (v: unknown, max: number) => {
        if (v === undefined || v === null || v === '') return null
        const n = Number(v)
        if (!Number.isSafeInteger(n) || n < 1 || n > max) fail('滚动预算上限参数无效')
        return n
      }
      rollingBudget = {
        windowMs,
        maxModelCalls: optBound(rb.maxModelCalls, 50_000),
        maxTokens: optBound(rb.maxTokens, 100_000_000),
        maxToolSteps: optBound(rb.maxToolSteps, 50_000)
      }
    } else {
      fail('rollingBudget 须为对象')
    }
  }
  const maxActiveSubgoals = r.maxActiveSubgoals !== undefined
    ? Math.max(1, Math.min(10, Number(r.maxActiveSubgoals) || 3))
    : (existing?.maxActiveSubgoals ?? 3)
  return {
    enabled,
    phase: phaseRaw as MaintenancePolicy['phase'],
    hibernating: r.hibernating !== undefined ? Boolean(r.hibernating) : (existing?.hibernating ?? false),
    hibernateReason: r.hibernateReason !== undefined
      ? (r.hibernateReason == null ? null : String(r.hibernateReason).slice(0, 400))
      : (existing?.hibernateReason ?? null),
    reviewIntervalMs,
    nextReviewAt: r.nextReviewAt !== undefined
      ? (r.nextReviewAt == null ? null : String(r.nextReviewAt))
      : (existing?.nextReviewAt ?? null),
    exploreDirections: r.exploreDirections !== undefined ? cleanList(r.exploreDirections, 15, 400) : (existing?.exploreDirections ?? []),
    rejectedHypotheses: Array.isArray(r.rejectedHypotheses)
      ? (r.rejectedHypotheses as RejectedHypothesisRecord[]).slice(-30)
      : (existing?.rejectedHypotheses ?? []),
    rollingBudget,
    spaceDelivery: r.spaceDelivery !== undefined ? (r.spaceDelivery as SpaceDeliveryAuth | null) : (existing?.spaceDelivery ?? null),
    webSearch: r.webSearch !== undefined ? (r.webSearch as WebSearchAuth | null) : (existing?.webSearch ?? null),
    allowSubgoalSpawn: r.allowSubgoalSpawn !== undefined ? Boolean(r.allowSubgoalSpawn) : (existing?.allowSubgoalSpawn ?? true),
    maxActiveSubgoals,
    eventSubscriptions: r.eventSubscriptions !== undefined ? cleanList(r.eventSubscriptions, 20, 80) : (existing?.eventSubscriptions ?? []),
    lastEvaluatedAt: existing?.lastEvaluatedAt ?? null
  }
}

export function evaluateGoalRollingBudget(
  goal: { maintenancePolicy?: MaintenancePolicy | null; rollingUsageJson?: RollingUsageEntry[] },
  nowMs: number
): { exceeded: boolean; reason: string | null; nextAvailableAt: string | null; windowUsed: { modelCalls: number; toolSteps: number; totalTokens: number } } {
  const rb = goal.maintenancePolicy?.rollingBudget
  if (!rb) return { exceeded: false, reason: null, nextAvailableAt: null, windowUsed: { modelCalls: 0, toolSteps: 0, totalTokens: 0 } }
  const cutoff = nowMs - rb.windowMs
  const entries = (Array.isArray(goal.rollingUsageJson) ? goal.rollingUsageJson : []).filter(e => e && Number(e.at) > cutoff)
  entries.sort((a, b) => a.at - b.at)
  let modelCalls = 0
  let toolSteps = 0
  let totalTokens = 0
  let unknownCalls = 0
  for (const e of entries) {
    modelCalls += Number(e.modelCalls || 0)
    toolSteps += Number(e.toolSteps || 0)
    totalTokens += Number(e.totalTokens || 0)
    unknownCalls += Number(e.unknownUsageCalls || 0)
  }
  const oldestAt = entries[0]?.at ?? nowMs
  const nextAvailableAt = new Date(oldestAt + rb.windowMs).toISOString()
  if (rb.maxModelCalls != null && modelCalls >= rb.maxModelCalls) {
    return {
      exceeded: true,
      reason: `滚动窗口内模型调用已达上限（${modelCalls}/${rb.maxModelCalls}），将在 ${nextAvailableAt} 窗口释放后恢复`,
      nextAvailableAt,
      windowUsed: { modelCalls, toolSteps, totalTokens }
    }
  }
  if (rb.maxToolSteps != null && toolSteps >= rb.maxToolSteps) {
    return {
      exceeded: true,
      reason: `滚动窗口内工具步数已达上限（${toolSteps}/${rb.maxToolSteps}），将在 ${nextAvailableAt} 窗口释放后恢复`,
      nextAvailableAt,
      windowUsed: { modelCalls, toolSteps, totalTokens }
    }
  }
  if (rb.maxTokens != null && (totalTokens >= rb.maxTokens || (unknownCalls > 0 && unknownCalls * 2000 + totalTokens >= rb.maxTokens))) {
    return {
      exceeded: true,
      reason: `滚动窗口内令牌用量已达上限（${totalTokens}/${rb.maxTokens}），将在 ${nextAvailableAt} 窗口释放后恢复`,
      nextAvailableAt,
      windowUsed: { modelCalls, toolSteps, totalTokens }
    }
  }
  return { exceeded: false, reason: null, nextAvailableAt: null, windowUsed: { modelCalls, toolSteps, totalTokens } }
}

function appendRollingUsage(
  existing: RollingUsageEntry[] | undefined,
  delta: RollingUsageEntry,
  windowMs = 7 * 24 * 60 * 60_000
): RollingUsageEntry[] {
  const cutoff = delta.at - Math.max(windowMs, 24 * 60 * 60_000)
  const kept = (Array.isArray(existing) ? existing : []).filter(e => e && Number(e.at) > cutoff)
  if (delta.modelCalls > 0 || delta.toolSteps > 0 || delta.totalTokens > 0 || delta.unknownUsageCalls > 0) {
    kept.push(delta)
  }
  return kept.slice(-500)
}

function propagateUsageToParent(
  db: DatabaseSync,
  parentGoalId: string | null | undefined,
  delta: { modelCalls: number; toolSteps: number; inputTokens: number; outputTokens: number; totalTokens: number; unknownUsageCalls: number },
  sourceGoalId: string,
  nowMs: number,
  depth = 0
) {
  if (!parentGoalId || depth > 5) return
  const parent = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', parentGoalId))
  if (!parent) return
  const pUsed: GoalBudgetUsed = { ...emptyGoalBudgetUsed(), ...parent.budgetUsed }
  pUsed.modelCalls += delta.modelCalls
  pUsed.toolSteps += delta.toolSteps
  pUsed.inputTokens += delta.inputTokens
  pUsed.outputTokens += delta.outputTokens
  pUsed.totalTokens += delta.totalTokens
  pUsed.unknownUsageCalls += delta.unknownUsageCalls
  const nextRolling = appendRollingUsage(parent.rollingUsageJson, {
    at: nowMs,
    modelCalls: delta.modelCalls,
    toolSteps: delta.toolSteps,
    totalTokens: delta.totalTokens,
    unknownUsageCalls: delta.unknownUsageCalls,
    sourceGoalId
  }, parent.maintenancePolicy?.rollingBudget?.windowMs)
  db.prepare('UPDATE goals SET budgetUsed=?, rollingUsageJson=?, updatedAt=? WHERE id=?')
    .run(JSON.stringify(pUsed), JSON.stringify(nextRolling), new Date(nowMs).toISOString(), parent.id)
  if (parent.parentGoalId) {
    propagateUsageToParent(db, parent.parentGoalId, delta, sourceGoalId, nowMs, depth + 1)
  }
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
  const maintenancePolicy = parseMaintenancePolicy(b.maintenancePolicy, null)
  const parentGoalId = typeof b.parentGoalId === 'string' && b.parentGoalId.trim() ? b.parentGoalId.trim() : null

  // Dedicated isolated execution thread for this Goal so main chat stays clean
  const workThread = createThread(db, dir, {
    instanceId: executorBotId,
    projectId,
    title: `${maintenancePolicy?.enabled ? '长期维护' : '持续目标'} · ${title.slice(0, 60)}`,
    source: 'local'
  })

  const goalId = id()
  let scheduleId: string | null = null
  let initialStatus: GoalStatus = b.startImmediately === false
    ? 'draft'
    : (maintenancePolicy?.enabled && maintenancePolicy.phase === 'bootstrap'
        ? 'ready'
        : mode === 'watch'
          ? 'waiting_schedule'
          : 'ready')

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

  const initialNextWakeAt = initialStatus === 'ready'
    ? nowIso
    : (maintenancePolicy?.enabled && maintenancePolicy.nextReviewAt ? maintenancePolicy.nextReviewAt : null)

  db.prepare(`
    INSERT INTO goals(
      id, revision, title, goalText, mode, status, projectId, originThreadId, workThreadId,
      sourceMessageId, scheduleId, executorBotId, teamId, acceptanceCriteria, acceptanceChecks, constraints, allowedInstances,
      allowedTools, modelId, currentPhase, iterationCount, noProgressStreak, maxNoProgress,
      waitingDependency, evidenceRefs, artifactRefs, budgetConfig, budgetUsed,
      maintenancePolicy, parentGoalId, rollingUsageJson,
      nextWakeAt, notifyPolicy, lastProgress, pauseReason, lastError, userNotes, createdAt, updatedAt
    ) VALUES(?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'init',0,0,?,NULL,'[]','[]',?,?,?,?,'[]',?,?,'目标已创建',NULL,NULL,'[]',?,?)
  `).run(
    goalId, title, goalText, mode, initialStatus, projectId, originThread.id, workThread.id,
    b.sourceMessageId ?? null, scheduleId, executorBotId, teamInfo.teamId, JSON.stringify(acceptanceCriteria), JSON.stringify(acceptanceChecks), JSON.stringify(constraints),
    JSON.stringify(allowedInstances), allowedTools ? JSON.stringify(allowedTools) : null, modelId,
    maxNoProgress, JSON.stringify(budgetConfig), JSON.stringify(emptyGoalBudgetUsed()),
    maintenancePolicy ? JSON.stringify(maintenancePolicy) : null, parentGoalId,
    initialNextWakeAt, notifyPolicy, nowIso, nowIso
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
    .all(goalId).map((r: any) => unpack(r, ['evidenceJson', 'usageJson', 'experimentJson']))
  const handoffs = listGoalHandoffs(db, goalId, 10)
  const linkedTasks = db.prepare(`
    SELECT t.id, t.instanceId, t.goal, t.status, t.workThreadId, t.createdAt,
      (SELECT r.status FROM runs r WHERE r.threadId=t.workThreadId ORDER BY r.rowid DESC LIMIT 1) AS runStatus,
      (SELECT r.id FROM runs r WHERE r.threadId=t.workThreadId ORDER BY r.rowid DESC LIMIT 1) AS runId
    FROM tasks t
    WHERE json_extract(t.brief,'$.goalId')=?
    ORDER BY t.rowid DESC LIMIT 20
  `).all(goalId)
  const subgoals = db.prepare('SELECT id, title, mode, status, currentPhase, iterationCount, createdAt, updatedAt FROM goals WHERE parentGoalId=? ORDER BY createdAt DESC LIMIT 20').all(goalId)
  const pendingEvents = listInboxEvents(db, 'goal', goalId, 20)
  const schedule = goal.scheduleId ? one(db, 'SELECT id, state, triggerKind, nextRunAt, timezone, lastRunAt, lastOutcome FROM automation_schedules WHERE id=?', goal.scheduleId) : null
  return { ...goal, iterations, handoffs, linkedTasks, subgoals, pendingEvents, schedule }
}

/**
 * Spawn a bounded finite subgoal inside a parent maintenance delegation.
 * Strictly enforces authorization subset (same project, subset of instances/tools/budget)
 * and accounts all subgoal usage back to the parent delegation ledger.
 */
export function spawnSubgoalFromMaintenance(
  db: DatabaseSync,
  dir: string,
  parentGoalId: string,
  input: {
    title: string
    goalText: string
    acceptanceCriteria?: string[]
    constraints?: string[]
    allowedInstances?: string[]
    allowedTools?: string[]
    budgetConfig?: Partial<GoalBudgetConfig>
  },
  opts: { nowMs?: number; plugins?: PluginHost } = {}
) {
  const nowMs = opts.nowMs ?? Date.now()
  return inTransaction(db, () => {
    const parent = hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', parentGoalId))
    if (!parent.maintenancePolicy?.enabled) fail('仅启用长期维护策略的父目标可内部派生子目标', 403)
    if (parent.maintenancePolicy.allowSubgoalSpawn === false) fail('父目标未允许派生子目标', 403)
    if (!['running', 'ready', 'waiting_schedule'].includes(parent.status)) fail('父目标当前未处于活动状态，禁止派生子目标', 403)
    const activeChildren = Number(one(
      db,
      "SELECT count(*) AS n FROM goals WHERE parentGoalId=? AND status NOT IN ('completed','cancelled','failed')",
      parent.id
    )?.n ?? 0)
    const maxChildren = parent.maintenancePolicy.maxActiveSubgoals ?? 3
    if (activeChildren >= maxChildren) fail(`活跃派生子目标已达上限（${activeChildren}/${maxChildren}）`, 409)

    // Authorization subset validation
    const parentInstances: string[] = Array.isArray(parent.allowedInstances) ? parent.allowedInstances : []
    const requestedInstances = input.allowedInstances !== undefined ? cleanList(input.allowedInstances, 20, 128) : parentInstances
    if (parentInstances.length && requestedInstances.some(id => !parentInstances.includes(id))) {
      fail('派生子目标的工作 Bot 实例超出父目标授权范围', 403)
    }
    const parentTools: string[] | null = Array.isArray(parent.allowedTools) ? parent.allowedTools : null
    const requestedTools = input.allowedTools !== undefined ? cleanList(input.allowedTools, 40, 80) : parentTools
    if (parentTools && (!requestedTools || requestedTools.some(t => !parentTools.includes(t)))) {
      fail('派生子目标的工具超出父目标授权范围', 403)
    }
    const remModelCalls = Math.max(1, Number(parent.budgetConfig.maxTotalModelCalls) - Number(parent.budgetUsed.modelCalls))
    const remSteps = Math.max(1, Number(parent.budgetConfig.maxTotalSteps) - Number(parent.budgetUsed.toolSteps))
    const remTokens = parent.budgetConfig.maxTotalTokens != null
      ? Math.max(100, Number(parent.budgetConfig.maxTotalTokens) - Number(parent.budgetUsed.totalTokens))
      : null
    const reqBudget = input.budgetConfig ?? {}
    const childBudget: Partial<GoalBudgetConfig> = {
      maxIterations: Math.min(reqBudget.maxIterations ?? 10, Math.max(1, Number(parent.budgetConfig.maxIterations))),
      maxModelCallsPerIteration: Math.min(reqBudget.maxModelCallsPerIteration ?? parent.budgetConfig.maxModelCallsPerIteration, parent.budgetConfig.maxModelCallsPerIteration),
      maxStepsPerIteration: Math.min(reqBudget.maxStepsPerIteration ?? parent.budgetConfig.maxStepsPerIteration, parent.budgetConfig.maxStepsPerIteration),
      maxTotalModelCalls: Math.min(reqBudget.maxTotalModelCalls ?? Math.min(40, remModelCalls), remModelCalls),
      maxTotalSteps: Math.min(reqBudget.maxTotalSteps ?? Math.min(60, remSteps), remSteps),
      maxTotalTokens: remTokens != null
        ? Math.min(reqBudget.maxTotalTokens ?? remTokens, remTokens)
        : (reqBudget.maxTotalTokens ?? null),
      maxDurationMsPerIteration: Math.min(reqBudget.maxDurationMsPerIteration ?? parent.budgetConfig.maxDurationMsPerIteration, parent.budgetConfig.maxDurationMsPerIteration)
    }

    return createGoal(db, dir, {
      title: input.title,
      goalText: input.goalText,
      mode: 'goal',
      projectId: parent.projectId,
      originThreadId: parent.workThreadId,
      executorBotId: parent.executorBotId,
      teamId: parent.teamId ?? undefined,
      parentGoalId: parent.id,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      constraints: [...(parent.constraints ?? []), ...(input.constraints ?? [])].slice(0, 20),
      allowedInstances: requestedInstances,
      allowedTools: requestedTools ?? undefined,
      modelId: parent.modelId ?? undefined,
      budgetConfig: childBudget,
      notifyPolicy: 'silent'
    }, { nowMs, actor: 'user', plugins: opts.plugins })
  })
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
    const maintenancePolicy = b.maintenancePolicy !== undefined
      ? parseMaintenancePolicy(b.maintenancePolicy, current.maintenancePolicy)
      : current.maintenancePolicy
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
          notifyPolicy=?, maxNoProgress=?, budgetConfig=?, maintenancePolicy=?, userNotes=?,
          status=?, pauseReason=?, nextWakeAt=?, updatedAt=?
      WHERE id=?
    `).run(
      title, goalText, teamId, JSON.stringify(acceptanceCriteria), JSON.stringify(acceptanceChecks), JSON.stringify(acceptanceResults), JSON.stringify(constraints),
      notifyPolicy, maxNoProgress, JSON.stringify(budgetConfig), maintenancePolicy ? JSON.stringify(maintenancePolicy) : null, JSON.stringify(userNotes.slice(-40)),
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
    const activeChildren = db.prepare("SELECT id FROM goals WHERE parentGoalId=? AND status NOT IN ('paused','completed','cancelled','failed')").all(goalId) as { id: string }[]
    for (const child of activeChildren) {
      try { pauseGoal(db, child.id, undefined, '父长期维护委托已暂停') } catch {}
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
    const childCancelledJobs: number[] = []
    const activeChildren = db.prepare("SELECT id FROM goals WHERE parentGoalId=? AND status NOT IN ('completed','cancelled','failed')").all(goalId) as { id: string }[]
    for (const child of activeChildren) {
      try { childCancelledJobs.push(...stopGoal(db, child.id, undefined, '父长期维护委托已停止').cancelledJobs) } catch {}
    }
    message(db, current.workThreadId, 'system', 'activity', `持续目标已停止：${reason}`, { goalId })
    changed(db, 'goal', { goalId, action: 'cancelled', status: 'cancelled', projectId: current.projectId })
    return { goal: getGoal(db, goalId), cancelledJobs: [...activeJobs.map(j => Number(j.id)), ...scheduleJobs, ...childCancelledJobs] }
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
  action: 'reply' | 'wait' | 'delegate' | 'request_approval' | 'propose_complete' | 'block' | 'schedule_next' | 'hibernate'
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
  wakeAt?: string
  hibernateReason?: string
  experiment?: GoalExperimentRecord | null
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
  // Release any unacknowledged claimed events back to pending after restart so no busy-window events are lost.
  releaseClaimedInboxEvents(db)

  // Recover stale running iterations on restart
  const staleIters = db.prepare("SELECT * FROM goal_iterations WHERE status='running'").all() as any[]
  for (const iter of staleIters) {
    const job = iter.chatJobId ? one(db, 'SELECT status FROM chat_jobs WHERE id=?', iter.chatJobId) : null
    if (!job || ['failed', 'cancelled', 'done'].includes(String(job.status))) {
      db.prepare("UPDATE goal_iterations SET status='failed', finishedAt=?, error='工作台重启时原推进轮次中断' WHERE id=?").run(now(), iter.id)
      const ownerGoal = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', iter.goalId))
      if (ownerGoal?.maintenancePolicy?.enabled) {
        // Long-term maintenance goals recover back to waiting_schedule with pending inbox events preserved
        db.prepare("UPDATE goals SET status='waiting_schedule', nextWakeAt=?, pauseReason='工作台重启后已恢复待核对检查点', updatedAt=? WHERE id=? AND status='running' AND revision=?")
          .run(new Date(clock()).toISOString(), now(), iter.goalId, iter.goalRevision)
      } else {
        db.prepare("UPDATE goals SET status='paused', pauseReason='工作台重启时原推进轮次中断，请核对后恢复', updatedAt=? WHERE id=? AND status='running' AND revision=?")
          .run(now(), iter.goalId, iter.goalRevision)
      }
    }
  }

  function enqueueGoalEvent(
    goalId: string,
    event: {
      source: string
      eventType: string
      eventId: string
      coalesceKey?: string
      replaceable?: boolean
      payload?: Record<string, unknown>
    }
  ): { queued: boolean; woke: boolean; inserted: boolean; replaced: boolean; eventRecord: InboxEventRecord } | null {
    const nowIso = new Date(clock()).toISOString()
    const goal = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (!goal || ['completed', 'cancelled', 'paused', 'budget_paused'].includes(goal.status)) return null
    const enq = enqueueInboxEvent(db, {
      scopeKind: 'goal',
      scopeId: goal.id,
      source: event.source,
      eventType: event.eventType,
      eventId: event.eventId,
      coalesceKey: event.coalesceKey,
      replaceable: event.replaceable,
      projectId: goal.projectId ?? null,
      payload: event.payload,
      nowIso
    })
    let woke = false
    if (enq.inserted || enq.replaced) {
      const triggerKey = `inbox:${enq.record.id}:${nowIso}`
      const res = wakeGoal(goal.id, triggerKey, 'schedule', { inboxEventId: enq.record.id, eventType: event.eventType })
      woke = Boolean(res)
    }
    return { queued: true, woke, inserted: enq.inserted, replaced: enq.replaced, eventRecord: enq.record }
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

      const rollingCheck = evaluateGoalRollingBudget(goal, clock())
      if (rollingCheck.exceeded) {
        db.prepare("UPDATE goals SET status='waiting_schedule', pauseReason=?, nextWakeAt=?, updatedAt=? WHERE id=?")
          .run(rollingCheck.reason, rollingCheck.nextAvailableAt, nowIso, goal.id)
        changed(db, 'goal', { goalId: goal.id, status: 'waiting_schedule', reason: rollingCheck.reason, nextWakeAt: rollingCheck.nextAvailableAt })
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

      const claimedEvents = claimPendingInboxEvents(db, 'goal', goal.id, iterId, 10, nowIso)

      const triggerMsgId = message(
        db,
        String(goal.workThreadId),
        'system',
        'goal_trigger',
        `[目标推进第 ${nextIterNum} 轮] ${goal.title}（触发：${triggerKind}${claimedEvents.length ? `，待处理事件 ${claimedEvents.length} 条` : ''}）`,
        { goalId: goal.id, iterationId: iterId, iterationNumber: nextIterNum, triggerKind, triggerKey, eventData, inboxEvents: claimedEvents, goalRevision: goal.revision },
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
        eventData,
        inboxEvents: claimedEvents
      }
      const jobRes = db.prepare(`
        INSERT INTO chat_jobs(threadId, messageId, status, kind, payload)
        VALUES(?, ?, 'queued', 'goal_turn', ?)
      `).run(goal.workThreadId, triggerMsgId, JSON.stringify(jobPayload))
      const chatJobId = Number(jobRes.lastInsertRowid)
      db.prepare('UPDATE goal_iterations SET chatJobId=? WHERE id=?').run(chatJobId, iterId)
      const nextMaint = goal.maintenancePolicy?.enabled
        ? { ...goal.maintenancePolicy, hibernating: false, hibernateReason: null, lastEvaluatedAt: nowIso }
        : goal.maintenancePolicy
      db.prepare("UPDATE goals SET status='running', waitingDependency=NULL, nextWakeAt=NULL, pauseReason=NULL, maintenancePolicy=?, updatedAt=? WHERE id=?")
        .run(nextMaint ? JSON.stringify(nextMaint) : null, nowIso, goal.id)
      changed(db, 'goal', { goalId: goal.id, status: 'running', iterationId: iterId, iterationNumber: nextIterNum, claimedEvents: claimedEvents.length })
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
      const deltaInputTokens = outcome.usage?.reported ? (outcome.usage.inputTokens ?? 0) : 0
      const deltaOutputTokens = outcome.usage?.reported ? (outcome.usage.outputTokens ?? 0) : 0
      const deltaTotalTokens = outcome.usage?.reported ? (outcome.usage.totalTokens ?? (deltaInputTokens + deltaOutputTokens)) : 0
      const partialUsage = outcome.usage?.reported &&
        (outcome.usage.inputTokens == null || outcome.usage.outputTokens == null || outcome.usage.totalTokens == null)
      const deltaUnknownCalls = outcome.unknownUsageCalls ?? ((partialUsage || !outcome.usage?.reported) && outcome.modelCallsUsed > 0
        ? outcome.modelCallsUsed : 0)
      used.unknownUsageCalls += deltaUnknownCalls
      const nextRollingUsage = appendRollingUsage(goal.rollingUsageJson, {
        at: nowMs,
        modelCalls: outcome.modelCallsUsed,
        toolSteps: outcome.toolStepsUsed,
        totalTokens: deltaTotalTokens,
        unknownUsageCalls: deltaUnknownCalls
      }, goal.maintenancePolicy?.rollingBudget?.windowMs)
      if (goal.parentGoalId) {
        propagateUsageToParent(db, goal.parentGoalId, {
          modelCalls: outcome.modelCallsUsed,
          toolSteps: outcome.toolStepsUsed,
          inputTokens: deltaInputTokens,
          outputTokens: deltaOutputTokens,
          totalTokens: deltaTotalTokens,
          unknownUsageCalls: deltaUnknownCalls
        }, goal.id, nowMs)
      }

      // If user paused/cancelled/updated goal mid-flight, do not overwrite user state or auto-dispatch next step!
      if (goal.status !== 'running' || Number(goal.revision) !== expectedRevision) {
        releaseClaimedInboxEvents(db, iterationId)
        db.prepare(`
          UPDATE goal_iterations
          SET status='cancelled', finishedAt=?, summary=?, usageJson=?, modelCallsUsed=?, error=?
          WHERE id=?
        `).run(nowIso, outcome.summary.slice(0, 1500), outcome.usage ? JSON.stringify(outcome.usage) : null, outcome.modelCallsUsed,
          outcome.uncertain ? outcome.error ?? outcome.summary : '目标在推进期间被修改或暂停，保留已记录结果且不再自动派发', iterationId)
        db.prepare('UPDATE goals SET iterationCount=iterationCount+?, budgetUsed=?, rollingUsageJson=? WHERE id=?')
          .run(Number(started), JSON.stringify(used), JSON.stringify(nextRollingUsage), goal.id)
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
      const rollingBudgetAfter = evaluateGoalRollingBudget({
        maintenancePolicy: goal.maintenancePolicy,
        rollingUsageJson: nextRollingUsage
      }, nowMs)
      const acceptance = evaluateGoalAcceptance(goal, verification, outcome.acceptanceAssessments, { observation })
      const isMaintenance = Boolean(goal.maintenancePolicy?.enabled)
      let nextMaintenance: MaintenancePolicy | null = goal.maintenancePolicy ? { ...goal.maintenancePolicy, lastEvaluatedAt: nowIso } : null
      let settledExperiment: GoalExperimentRecord | null = outcome.experiment ? { ...outcome.experiment } : null
      if (settledExperiment) {
        settledExperiment.fingerprint = normalizeHypothesisFingerprint({
          baselineRef: settledExperiment.baselineRef,
          problem: settledExperiment.problem,
          hypothesis: settledExperiment.hypothesis,
          reason: settledExperiment.reason,
          fingerprint: settledExperiment.fingerprint
        })
        if (
          settledExperiment.expectedCriteriaDigest &&
          settledExperiment.criteriaDigest &&
          settledExperiment.criteriaDigest !== settledExperiment.expectedCriteriaDigest
        ) {
          settledExperiment.verdict = 'discard'
          settledExperiment.tampered = true
          settledExperiment.reason = '候选改动偏离或篡改了固定评价标准，宿主已拒绝采用。'
          settledExperiment.retryWhen = settledExperiment.retryWhen || '恢复或独立对齐评价标准后用统一基线重新比较'
        }
        if (typeof settledExperiment.complexityDelta === 'number' && settledExperiment.complexityDelta < 0 && settledExperiment.verdict === 'keep') {
          settledExperiment.simplified = true
        }
      }
      if (nextMaintenance && settledExperiment && settledExperiment.verdict === 'discard') {
        const fp = settledExperiment.fingerprint!
        const existingRej = Array.isArray(nextMaintenance.rejectedHypotheses) ? nextMaintenance.rejectedHypotheses : []
        if (!existingRej.some(r => r.fingerprint === fp)) {
          nextMaintenance.rejectedHypotheses = [...existingRej, {
            fingerprint: fp,
            summary: (settledExperiment.hypothesis || settledExperiment.reason).slice(0, 300),
            retryWhen: settledExperiment.retryWhen,
            at: nowIso
          }].slice(-30)
        }
      }

      let nextStatus: GoalStatus = goal.status
      let iterStatus = 'completed'
      let pauseReason: string | null = null
      let nextWakeAt: string | null = null
      let waitingDep: any = null
      let notifyKind: 'progress' | 'completed' | 'paused' | 'blocked' | 'error' = 'progress'

      const resolveWakeTime = () => {
        if (outcome.wakeAt && Number.isFinite(Date.parse(outcome.wakeAt))) {
          return new Date(Math.max(nowMs + 1000, Date.parse(outcome.wakeAt))).toISOString()
        }
        if (typeof outcome.delayMs === 'number' && Number.isFinite(outcome.delayMs) && outcome.delayMs > 0) {
          const maxDelay = isMaintenance ? 30 * 24 * 60 * 60_000 : 3600_000
          return new Date(nowMs + Math.min(maxDelay, Math.max(0, outcome.delayMs))).toISOString()
        }
        if (nextMaintenance?.reviewIntervalMs) {
          return new Date(nowMs + nextMaintenance.reviewIntervalMs).toISOString()
        }
        return null
      }

      if (outcome.uncertain) {
        iterStatus = 'failed'
        nextStatus = 'paused'
        pauseReason = (outcome.error ?? outcome.summary).slice(0, 400)
        notifyKind = 'error'
      } else if (outcome.action === 'propose_complete' && !outcome.error && acceptance.passed) {
        if (isMaintenance && nextMaintenance) {
          // Long-term maintenance: completing initial bootstrap or a stage transitions into healthy maintaining/hibernation instead of terminating.
          nextStatus = 'waiting_schedule'
          nextMaintenance.phase = 'maintaining'
          nextMaintenance.hibernating = true
          nextMaintenance.hibernateReason = outcome.hibernateReason ?? '阶段目标已达成，进入健康维护待命'
          nextWakeAt = resolveWakeTime()
          nextMaintenance.nextReviewAt = nextWakeAt
          notifyKind = 'completed'
        } else {
          nextStatus = 'completed'
          notifyKind = 'completed'
        }
      } else if (budgetExceeded) {
        iterStatus = 'budget_paused'
        nextStatus = 'budget_paused'
        pauseReason = budgetExceeded
        notifyKind = 'paused'
      } else if (rollingBudgetAfter.exceeded) {
        iterStatus = 'completed'
        nextStatus = 'waiting_schedule'
        pauseReason = rollingBudgetAfter.reason
        nextWakeAt = rollingBudgetAfter.nextAvailableAt
        if (nextMaintenance) {
          nextMaintenance.hibernating = true
          nextMaintenance.hibernateReason = rollingBudgetAfter.reason
          nextMaintenance.nextReviewAt = nextWakeAt
        }
        notifyKind = 'progress'
      } else if (outcome.action === 'hibernate' && isMaintenance && !outcome.error) {
        nextStatus = 'waiting_schedule'
        nextWakeAt = resolveWakeTime()
        if (nextMaintenance) {
          nextMaintenance.phase = nextMaintenance.phase === 'bootstrap' ? 'maintaining' : nextMaintenance.phase
          nextMaintenance.hibernating = true
          nextMaintenance.hibernateReason = (outcome.hibernateReason ?? outcome.summary).slice(0, 400)
          nextMaintenance.nextReviewAt = nextWakeAt
        }
        notifyKind = 'progress'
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
        if (isMaintenance && nextMaintenance) {
          // Maintenance goals do not stall requiring manual resume when healthy/no new work; hibernate until next review or event.
          iterStatus = 'completed'
          nextStatus = 'waiting_schedule'
          nextWakeAt = resolveWakeTime() ?? new Date(nowMs + 6 * 60 * 60_000).toISOString()
          nextMaintenance.hibernating = true
          nextMaintenance.hibernateReason = '当前暂无新的可验证改进行动，已进入健康休眠等待新事件或下一次复查'
          nextMaintenance.nextReviewAt = nextWakeAt
          notifyKind = 'progress'
        } else {
          iterStatus = 'no_progress'
          nextStatus = 'paused'
          pauseReason = `连续 ${nextNoProgress} 轮未产生可核对进展，已自动暂停等待检查`
          waitingDep = activeDependency
          notifyKind = 'paused'
        }
      } else if (goal.mode === 'watch' || (isMaintenance && outcome.action === 'reply')) {
        // Watch / maintenance mode returns to sleep until next scheduled/event wake
        nextStatus = 'waiting_schedule'
        nextWakeAt = resolveWakeTime()
        if (nextMaintenance) {
          nextMaintenance.hibernating = true
          nextMaintenance.hibernateReason = outcome.hibernateReason ?? '本轮检查完成，等待下次复查或事件唤醒'
          nextMaintenance.nextReviewAt = nextWakeAt
        }
      } else if (outcome.action === 'schedule_next' || goal.mode === 'iteration' || goal.mode === 'goal') {
        if (outcome.wakeAt && Number.isFinite(Date.parse(outcome.wakeAt))) {
          nextWakeAt = new Date(Math.max(nowMs, Date.parse(outcome.wakeAt))).toISOString()
          nextStatus = Date.parse(nextWakeAt) > nowMs ? 'waiting_schedule' : 'ready'
        } else {
          const maxDelay = isMaintenance ? 30 * 24 * 60 * 60_000 : 3600_000
          const defaultDelay = isMaintenance ? 60_000 : 200
          const delayMs = Math.max(0, Math.min(maxDelay, Number(outcome.delayMs ?? defaultDelay)))
          nextStatus = delayMs > 0 ? 'waiting_schedule' : 'ready'
          nextWakeAt = new Date(nowMs + delayMs).toISOString()
        }
      }

      // Settle claimed inbox events: ack on clean completion, release back to pending on failure/uncertainty so events are never lost!
      if (['failed', 'cancelled'].includes(iterStatus) || outcome.uncertain) {
        releaseClaimedInboxEvents(db, iterationId)
      } else {
        settleInboxEvents(db, iterationId, 'acked', outcome.summary.slice(0, 200), nowIso)
      }

      // If new inbox events arrived while this turn was busy and we are going to sleep (and not paused/budget-limited), wake immediately to consume the next batch!
      const pendingInbox = countPendingInboxEvents(db, 'goal', goal.id)
      if (pendingInbox > 0 && nextStatus === 'waiting_schedule' && !rollingBudgetAfter.exceeded && !budgetExceeded) {
        nextWakeAt = nowIso
        if (nextMaintenance) {
          nextMaintenance.hibernating = false
          nextMaintenance.hibernateReason = `有 ${pendingInbox} 条忙时到达的新事件待处理`
        }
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
            metricsBefore=?, metricsAfter=?, progressed=?, evidenceJson=?, experimentJson=?,
            modelCallsUsed=?, summary=?, nextRecommendation=?, usageJson=?, error=?, finishedAt=?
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
        settledExperiment ? JSON.stringify(settledExperiment) : null,
        outcome.modelCallsUsed,
        outcome.summary.slice(0, 2000),
        outcome.nextStep ?? null,
        outcome.usage ? JSON.stringify(outcome.usage) : null,
        outcome.error ?? null,
        nowIso,
        iterationId
      )

      const resetStreak = isMaintenance && nextMaintenance?.hibernating ? 0 : nextNoProgress
      db.prepare(`
        UPDATE goals
        SET status=?, currentPhase=?, iterationCount=iterationCount+?, noProgressStreak=?,
            waitingDependency=?, evidenceRefs=?, acceptanceResults=?, budgetUsed=?, rollingUsageJson=?, maintenancePolicy=?, nextWakeAt=?,
            lastProgress=?, pauseReason=?, lastError=?, updatedAt=?
        WHERE id=?
      `).run(
        nextStatus,
        nextPhase,
        Number(started),
        resetStreak,
        waitingDep ? JSON.stringify(waitingDep) : null,
        JSON.stringify(allEvidence),
        JSON.stringify(acceptance.results),
        JSON.stringify(used),
        JSON.stringify(nextRollingUsage),
        nextMaintenance ? JSON.stringify(nextMaintenance) : null,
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
    // Wake sleeping goals that have pending inbox events (e.g. after busy turn or restart)
    const inboxGoals = db.prepare(`
      SELECT DISTINCT g.* FROM goals g
      JOIN automation_event_inbox e ON e.scopeKind='goal' AND e.scopeId=g.id AND e.status='pending'
      WHERE g.status IN ('ready','waiting_schedule')
      LIMIT 10
    `).all()
    for (const row of inboxGoals) {
      const goal = hydrateGoal(row)
      wakeGoal(goal.id, `inbox-flush:${goal.revision}:${goal.iterationCount + 1}:${nowIso}`, 'schedule', { inboxFlush: true })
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
    enqueueGoalEvent,
    applyGoalTurnOutcome,
    onTaskRunEvent
  }
}
