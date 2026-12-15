import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required, unpack } from '../db/primitives.ts'
import { assertProjectActive, projectInactive } from '../home/lifecycle.ts'
import { workboardAction } from '../workbench/workboard.ts'
import { managementBinding, parseManagement, saveManagement, managedRuns } from './management.ts'
import { adoptManagedTask, releaseManagedTask, createThread, getTask, getThread, message } from '../tasks/index.ts'
import { activateDeferredSchedulesForGoal, createSchedule, cancelSchedule, pauseSchedule, resumeSchedule } from '../automation/index.ts'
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
import {
  computeCriteriaDigest,
  evaluateCandidateExperiment,
  normalizeHypothesisFingerprint,
  type ExperimentAdoptionStatus
} from '../self-improve/experiments.ts'
import { authoritativeProjectSpecs } from '../subbots/specs.ts'

export type GoalMode = 'goal' | 'iteration' | 'watch'
export type GoalStatus =
  | 'draft' | 'ready' | 'running' | 'waiting_dependency' | 'waiting_schedule'
  | 'waiting_approval' | 'paused' | 'budget_paused' | 'blocked'
  | 'completed' | 'failed' | 'cancelled'

const PAUSABLE_GOAL_STATUSES: ReadonlySet<string> = new Set([
  'ready', 'running', 'waiting_dependency', 'waiting_schedule', 'waiting_approval'
])
const TERMINAL_GOAL_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'failed', 'cancelled'
])

export function isPausableGoalStatus(status: unknown): boolean {
  return typeof status === 'string' && PAUSABLE_GOAL_STATUSES.has(status)
}

export function isStoppableGoalStatus(status: unknown): boolean {
  return typeof status === 'string' && !TERMINAL_GOAL_STATUSES.has(status)
}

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
  adoptionStatus?: ExperimentAdoptionStatus
  hostVerified?: boolean
  reason: string
  retryWhen?: string
  evidenceRefs?: string[]
  verifiedEvidenceRefs?: string[]
  fingerprint?: string
  criteriaDigest?: string
  expectedCriteriaDigest?: string
  complexityDelta?: number
  simplified?: boolean
  tampered?: boolean
  blockedByRejectedHistory?: boolean
  newEvidenceRef?: string
  invariantsPassed?: boolean
  regressionDetected?: boolean
  improvementMeasured?: boolean
  equivalentOutcome?: boolean
  uncertain?: boolean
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
  cumulativeLimitsExplicit?: {
    maxIterations?: boolean
    maxTotalModelCalls?: boolean
    maxTotalSteps?: boolean
    maxTotalTokens?: boolean
  }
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
    'maintenancePolicy', 'rollingUsageJson', 'management'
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

function parseGoalBudget(
  raw: any,
  ceiling?: GoalBudgetConfig,
  presetId?: BudgetPresetId,
  opts: { isMaintenance?: boolean; existing?: GoalBudgetConfig | null } = {}
): GoalBudgetConfig {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const preset = presetId ? BUDGET_PRESETS[presetId] : null
  const existing = opts.existing ?? null
  const isMaintenance = Boolean(opts.isMaintenance)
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
  const isProvided = (v: unknown) => v !== undefined && v !== null && v !== ''
  const resolveExplicit = (
    field: 'maxIterations' | 'maxTotalModelCalls' | 'maxTotalSteps' | 'maxTotalTokens',
    hasValue: boolean
  ): boolean => {
    if (b[field] !== undefined) {
      if (b[field] === null || b[field] === '') return false
      return hasValue
    }
    if (existing) {
      // Legacy goals without cumulativeLimitsExplicit keep their existing hard limits (never silently loosen).
      if (existing.cumulativeLimitsExplicit && existing.cumulativeLimitsExplicit[field] !== undefined) {
        return Boolean(existing.cumulativeLimitsExplicit[field])
      }
      return field === 'maxTotalTokens' ? existing.maxTotalTokens != null : true
    }
    if (isMaintenance) {
      // New long-term maintenance goals only enforce cumulative hard limits when explicitly configured.
      return false
    }
    return field === 'maxTotalTokens' ? hasValue : true
  }

  const maxTotalTokens = optInt(b.maxTotalTokens, existing?.maxTotalTokens ?? defaultGoalBudget.maxTotalTokens, 100, 100_000_000)
  const parsed: GoalBudgetConfig = {
    maxIterations: int(b.maxIterations, existing?.maxIterations ?? preset?.maxIterations ?? defaultGoalBudget.maxIterations, 1, 500),
    maxModelCallsPerIteration: int(
      b.maxModelCallsPerIteration,
      existing?.maxModelCallsPerIteration ?? (preset ? Math.min(100, preset.maxModelCalls) : defaultGoalBudget.maxModelCallsPerIteration),
      1,
      100
    ),
    maxStepsPerIteration: int(b.maxStepsPerIteration, existing?.maxStepsPerIteration ?? preset?.maxSteps ?? defaultGoalBudget.maxStepsPerIteration, 1, 150),
    maxTotalModelCalls: int(b.maxTotalModelCalls, existing?.maxTotalModelCalls ?? preset?.maxTotalModelCalls ?? defaultGoalBudget.maxTotalModelCalls, 1, 50_000),
    maxTotalSteps: int(b.maxTotalSteps, existing?.maxTotalSteps ?? preset?.maxTotalSteps ?? defaultGoalBudget.maxTotalSteps, 1, 50_000),
    maxTotalTokens,
    maxDurationMsPerIteration: int(
      b.maxDurationMsPerIteration,
      existing?.maxDurationMsPerIteration ?? preset?.maxDurationMs ?? defaultGoalBudget.maxDurationMsPerIteration,
      5000,
      3_600_000
    ),
    maxWaitMs: optInt(b.maxWaitMs, existing?.maxWaitMs ?? 24 * 60 * 60_000, 60_000, 7 * 24 * 60 * 60_000),
    cumulativeLimitsExplicit: {
      maxIterations: resolveExplicit('maxIterations', isProvided(b.maxIterations)),
      maxTotalModelCalls: resolveExplicit('maxTotalModelCalls', isProvided(b.maxTotalModelCalls)),
      maxTotalSteps: resolveExplicit('maxTotalSteps', isProvided(b.maxTotalSteps)),
      maxTotalTokens: resolveExplicit('maxTotalTokens', maxTotalTokens != null)
    }
  }
  if (ceiling) {
    if (parsed.maxIterations > ceiling.maxIterations || parsed.maxTotalModelCalls > ceiling.maxTotalModelCalls ||
        parsed.maxTotalSteps > ceiling.maxTotalSteps) {
      fail('不能在后台自动提高目标硬预算上限', 403)
    }
  }
  return parsed
}

export function isGoalBudgetExceeded(
  config: GoalBudgetConfig,
  used: GoalBudgetUsed,
  opts: { isMaintenance?: boolean } = {}
): string | null {
  const explicit = config.cumulativeLimitsExplicit
  const checkCumulative = (field: 'maxIterations' | 'maxTotalModelCalls' | 'maxTotalSteps' | 'maxTotalTokens') => {
    if (!opts.isMaintenance) return true
    // Legacy maintenance goals created before cumulativeLimitsExplicit retain original limits (never silently widen).
    if (!explicit) return true
    return explicit[field] === true
  }
  if (checkCumulative('maxIterations') && used.iterations >= config.maxIterations) {
    return `已达到目标迭代次数上限（${used.iterations}/${config.maxIterations}）`
  }
  if (checkCumulative('maxTotalModelCalls') && used.modelCalls >= config.maxTotalModelCalls) {
    return `已达到累计模型调用上限（${used.modelCalls}/${config.maxTotalModelCalls}）`
  }
  if (checkCumulative('maxTotalSteps') && used.toolSteps >= config.maxTotalSteps) {
    return `已达到累计工具步数上限（${used.toolSteps}/${config.maxTotalSteps}）`
  }
  if (checkCumulative('maxTotalTokens') && config.maxTotalTokens != null) {
    if (used.totalTokens >= config.maxTotalTokens) return `已达到累计令牌上限（${used.totalTokens}/${config.maxTotalTokens}）`
    if (used.unknownUsageCalls > 0 && used.unknownUsageCalls * 2000 + used.totalTokens >= config.maxTotalTokens) {
      return `存在 ${used.unknownUsageCalls} 次未报告用量的调用，按保守上限已触及目标令牌限额`
    }
  }
  return null
}

export function rootBudgetLedgerKey(db: DatabaseSync, goalId: string): string {
  let currentId = goalId
  const seen = new Set<string>([currentId])
  for (let i = 0; i < 6; i++) {
    const row = one(db, 'SELECT parentGoalId FROM goals WHERE id=?', currentId)
    const parentId = row?.parentGoalId ? String(row.parentGoalId) : null
    if (!parentId || seen.has(parentId)) break
    seen.add(parentId)
    currentId = parentId
  }
  return currentId
}

export function computeGoalCriteriaDigest(db: DatabaseSync, goal: any): string {
  const specSnapshot = goal?.projectId ? authoritativeProjectSpecs(db, String(goal.projectId)) : null
  const criteria = Array.isArray(goal?.acceptanceCriteria) ? goal.acceptanceCriteria.map(String) : []
  const checks = Array.isArray(goal?.acceptanceChecks)
    ? goal.acceptanceChecks.map((c: any) => JSON.stringify(c))
    : []
  const constraints = Array.isArray(goal?.constraints) ? goal.constraints.map(String) : []
  return computeCriteriaDigest({
    objective: String(goal?.goalText || goal?.title || ''),
    checks: [...criteria, ...checks],
    invariants: constraints,
    directionDigest: specSnapshot?.versionDigest ?? null
  })
}

export function evaluateGoalEffectiveBudget(
  db: DatabaseSync,
  goalId: string,
  nowMs: number,
  extraDelta: Partial<{ iterations: number; modelCalls: number; toolSteps: number; totalTokens: number; unknownUsageCalls: number }> = {}
): {
  blockedByParent: string | null
  cumulativeExceeded: string | null
  rollingExceeded: string | null
  nextAvailableAt: string | null
  ownerGoalId: string | null
  remaining: { modelCalls: number | null; toolSteps: number | null; tokens: number | null }
} {
  const chain: any[] = []
  let curId: string | null = goalId
  const seen = new Set<string>()
  for (let i = 0; i < 6 && curId && !seen.has(curId); i++) {
    seen.add(curId)
    const g = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', curId))
    if (!g) break
    chain.push(g)
    curId = g.parentGoalId ? String(g.parentGoalId) : null
  }
  if (!chain.length) {
    return {
      blockedByParent: null,
      cumulativeExceeded: null,
      rollingExceeded: null,
      nextAvailableAt: null,
      ownerGoalId: null,
      remaining: { modelCalls: null, toolSteps: null, tokens: null }
    }
  }

  let remCalls: number | null = null
  let remSteps: number | null = null
  let remTokens: number | null = null
  const minNullable = (cur: number | null, next: number) => (cur === null ? next : Math.min(cur, next))

  for (let idx = 0; idx < chain.length; idx++) {
    const g = chain[idx]
    const isSelf = idx === 0
    const isMaint = Boolean(g.maintenancePolicy?.enabled)
    if (!isSelf && ['paused', 'cancelled', 'budget_paused', 'completed', 'failed'].includes(String(g.status))) {
      return {
        blockedByParent: `父长期维护委托「${g.title}」当前状态为 ${g.status}，已停止共享额度与子目标执行`,
        cumulativeExceeded: g.status === 'budget_paused' ? (g.pauseReason || '父目标已触发累计硬预算暂停') : null,
        rollingExceeded: null,
        nextAvailableAt: null,
        ownerGoalId: g.id,
        remaining: { modelCalls: 0, toolSteps: 0, tokens: 0 }
      }
    }
    const baseUsed: GoalBudgetUsed = { ...emptyGoalBudgetUsed(), ...g.budgetUsed }
    const projectedUsed: GoalBudgetUsed = {
      ...baseUsed,
      iterations: baseUsed.iterations + (isSelf ? Number(extraDelta.iterations || 0) : 0),
      modelCalls: baseUsed.modelCalls + Number(extraDelta.modelCalls || 0),
      toolSteps: baseUsed.toolSteps + Number(extraDelta.toolSteps || 0),
      totalTokens: baseUsed.totalTokens + Number(extraDelta.totalTokens || 0),
      unknownUsageCalls: baseUsed.unknownUsageCalls + Number(extraDelta.unknownUsageCalls || 0)
    }
    const cumLimit = isGoalBudgetExceeded(g.budgetConfig, projectedUsed, { isMaintenance: isMaint })
    if (cumLimit) {
      return {
        blockedByParent: null,
        cumulativeExceeded: isSelf ? cumLimit : `共享父目标「${g.title}」${cumLimit}`,
        rollingExceeded: null,
        nextAvailableAt: null,
        ownerGoalId: g.id,
        remaining: { modelCalls: 0, toolSteps: 0, tokens: 0 }
      }
    }

    const explicit = g.budgetConfig?.cumulativeLimitsExplicit
    const hasExplicitCalls = !isMaint || !explicit || explicit.maxTotalModelCalls === true
    const hasExplicitSteps = !isMaint || !explicit || explicit.maxTotalSteps === true
    const hasExplicitTokens = (!isMaint || !explicit || explicit.maxTotalTokens === true) && g.budgetConfig?.maxTotalTokens != null
    if (hasExplicitCalls) remCalls = minNullable(remCalls, Math.max(0, Number(g.budgetConfig.maxTotalModelCalls) - projectedUsed.modelCalls))
    if (hasExplicitSteps) remSteps = minNullable(remSteps, Math.max(0, Number(g.budgetConfig.maxTotalSteps) - projectedUsed.toolSteps))
    if (hasExplicitTokens) {
      const effectiveTok = projectedUsed.totalTokens + projectedUsed.unknownUsageCalls * 2000
      remTokens = minNullable(remTokens, Math.max(0, Number(g.budgetConfig.maxTotalTokens) - effectiveTok))
    }

    const extraRolling: RollingUsageEntry[] =
      (extraDelta.modelCalls || extraDelta.toolSteps || extraDelta.totalTokens || extraDelta.unknownUsageCalls)
        ? [
            ...(Array.isArray(g.rollingUsageJson) ? g.rollingUsageJson : []),
            {
              at: nowMs,
              modelCalls: Number(extraDelta.modelCalls || 0),
              toolSteps: Number(extraDelta.toolSteps || 0),
              totalTokens: Number(extraDelta.totalTokens || 0),
              unknownUsageCalls: Number(extraDelta.unknownUsageCalls || 0)
            }
          ]
        : (Array.isArray(g.rollingUsageJson) ? g.rollingUsageJson : [])
    const rollingCheck = evaluateGoalRollingBudget({ maintenancePolicy: g.maintenancePolicy, rollingUsageJson: extraRolling }, nowMs)
    if (rollingCheck.exceeded) {
      return {
        blockedByParent: null,
        cumulativeExceeded: null,
        rollingExceeded: isSelf ? rollingCheck.reason : `共享父目标「${g.title}」${rollingCheck.reason}`,
        nextAvailableAt: rollingCheck.nextAvailableAt,
        ownerGoalId: g.id,
        remaining: { modelCalls: 0, toolSteps: 0, tokens: 0 }
      }
    }
    const rb = g.maintenancePolicy?.rollingBudget
    if (rb) {
      if (rb.maxModelCalls != null) remCalls = minNullable(remCalls, Math.max(0, rb.maxModelCalls - rollingCheck.windowUsed.modelCalls))
      if (rb.maxToolSteps != null) remSteps = minNullable(remSteps, Math.max(0, rb.maxToolSteps - rollingCheck.windowUsed.toolSteps))
      if (rb.maxTokens != null) remTokens = minNullable(remTokens, Math.max(0, rb.maxTokens - rollingCheck.windowUsed.totalTokens))
    }
  }

  return {
    blockedByParent: null,
    cumulativeExceeded: null,
    rollingExceeded: null,
    nextAvailableAt: null,
    ownerGoalId: null,
    remaining: { modelCalls: remCalls, toolSteps: remSteps, tokens: remTokens }
  }
}

export function recordGoalIncrementalUsage(
  db: DatabaseSync,
  goalId: string,
  delta: {
    modelCalls: number
    toolSteps: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    unknownUsageCalls: number
  },
  nowMs: number
) {
  if (
    delta.modelCalls <= 0 &&
    delta.toolSteps <= 0 &&
    delta.inputTokens <= 0 &&
    delta.outputTokens <= 0 &&
    delta.totalTokens <= 0 &&
    delta.unknownUsageCalls <= 0
  ) {
    return
  }
  inTransaction(db, () => {
    const goal = hydrateGoal(one(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (!goal) return
    const used: GoalBudgetUsed = { ...emptyGoalBudgetUsed(), ...goal.budgetUsed }
    used.modelCalls += delta.modelCalls
    used.toolSteps += delta.toolSteps
    used.inputTokens += delta.inputTokens
    used.outputTokens += delta.outputTokens
    used.totalTokens += delta.totalTokens
    used.unknownUsageCalls += delta.unknownUsageCalls
    const nextRolling = appendRollingUsage(
      goal.rollingUsageJson,
      {
        at: nowMs,
        modelCalls: delta.modelCalls,
        toolSteps: delta.toolSteps,
        totalTokens: delta.totalTokens,
        unknownUsageCalls: delta.unknownUsageCalls
      },
      goal.maintenancePolicy?.rollingBudget?.windowMs
    )
    db.prepare('UPDATE goals SET budgetUsed=?, rollingUsageJson=?, updatedAt=? WHERE id=?')
      .run(JSON.stringify(used), JSON.stringify(nextRolling), new Date(nowMs).toISOString(), goal.id)
    if (goal.parentGoalId) {
      propagateUsageToParent(db, goal.parentGoalId, delta, goal.id, nowMs)
    }
  })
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

export function createGoal(db: DatabaseSync, dir: string, b: any, opts: { nowMs?: number; actor?: 'user' | 'system'; plugins?: PluginHost } = {}): ReturnType<typeof getGoal> {
  if (!db.isTransaction) return inTransaction(db, () => createGoal(db, dir, b, opts))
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

  assertProjectActive(db, projectId)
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
  const management = b.management == null ? null : parseManagement(db, b.management, projectId, allowedInstances, b.taskId)
  if (b.taskId && !management) fail('接管任务需要本次托管约定')
  if (management && (mode !== 'goal' || b.watchTrigger || b.maintenancePolicy || executorBotId !== 'main' || b.parentGoalId))
    fail('本次托管须由主毛球负责，持续订阅需另行授权')
  if (management && (!modelId || !acceptanceCriteria.length)) fail('请指定独立工作模型和验收条件')
  if (management && b.sourceMessageId && !one(db, "SELECT 1 FROM messages WHERE id=? AND threadId=? AND role='user'", b.sourceMessageId, originThread.id))
    fail('原始要求不属于本话题', 403)
  const presetId = b.budgetPreset !== undefined ? (['quick', 'standard', 'complex'].includes(String(b.budgetPreset)) ? b.budgetPreset as BudgetPresetId : fail('预算预设无效')) : undefined
  const defaultNoProg = presetId ? BUDGET_PRESETS[presetId].maxNoProgress : (mode === 'watch' ? 3 : 5)
  const maxNoProgress = Math.max(1, Math.min(20, Number(b.maxNoProgress ?? defaultNoProg) || defaultNoProg))
  const notifyPolicy = String(b.notifyPolicy ?? 'on_change')
  if (!['always', 'on_complete', 'on_change', 'on_error', 'silent'].includes(notifyPolicy)) fail('通知策略无效')
  const maintenancePolicy = parseMaintenancePolicy(b.maintenancePolicy, null)
  const budgetConfig = parseGoalBudget(b.budgetConfig, undefined, presetId, { isMaintenance: Boolean(maintenancePolicy?.enabled) })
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

  if (management) {
    const managed = { id: goalId, revision: 1, management }
    if (b.taskId) {
      const task = getTask(db, required(b.taskId, '原任务'))
      if (task.originThreadId !== originThread.id || task.projectId !== projectId || !allowedInstances.includes(task.instanceId) ||
          one(db, 'SELECT 1 FROM workboard_items WHERE taskId=? AND authorized=1', task.id))
        fail('不能接管其他来源或已托管的任务', 403)
      const binding = adoptManagedTask(db, task.id, managementBinding(managed))
      management.adopted = true
      management.assignments.push({ id: 'adopted', stage: 0, instanceId: task.instanceId, objective: task.goal,
        deliverable: acceptanceCriteria[0]!, writeScope: '*', dependsOn: [], ...binding })
      db.prepare("UPDATE goals SET status='waiting_dependency', waitingDependency=?, nextWakeAt=NULL WHERE id=?")
        .run(JSON.stringify({ kind: 'task', ...binding, since: nowIso }), goalId)
      initialStatus = 'waiting_dependency'
    }
    saveManagement(db, managed)
    if (opts.plugins?.hasFeature('workboard') && originThread.instanceId === 'main' && originThread.projectId === projectId) {
      // One display item per goal, never a second dispatch grant.
      workboardAction(db, dir, opts.plugins, originThread.id, {
        action:'create', goalId, details:{title, kind:'task', objective:goalText.slice(0,3800),
          next:management.endpoint, steps:management.assignments.map(a=>({
            id:a.id, title:a.objective.slice(0,180), executor:a.instanceId.slice(0,120), dependsOn:a.dependsOn, acceptance:a.deliverable
          }))}
      },'owner')
    }
  }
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
    const parentBudgetCheck = evaluateGoalEffectiveBudget(db, parent.id, nowMs)
    if (parentBudgetCheck.blockedByParent) fail(parentBudgetCheck.blockedByParent, 409)
    if (parentBudgetCheck.cumulativeExceeded) fail(`无法派生子目标：${parentBudgetCheck.cumulativeExceeded}`, 409)
    if (parentBudgetCheck.rollingExceeded) fail(`无法派生子目标：${parentBudgetCheck.rollingExceeded}`, 409)
    const { modelCalls: remModelCalls, toolSteps: remSteps, tokens: remTokens } = parentBudgetCheck.remaining
    if (remModelCalls !== null && remModelCalls <= 0) fail('父目标共享模型调用剩余额度为 0，无法派生可消费任务', 409)
    if (remSteps !== null && remSteps <= 0) fail('父目标共享工具步数剩余额度为 0，无法派生可消费任务', 409)
    if (remTokens !== null && remTokens < 100) fail('父目标共享令牌剩余额度不足，无法派生可消费任务', 409)

    const reqBudget = input.budgetConfig ?? {}
    const parentHasExplicitIter = !parent.maintenancePolicy?.enabled ||
      !parent.budgetConfig.cumulativeLimitsExplicit ||
      parent.budgetConfig.cumulativeLimitsExplicit.maxIterations === true
    const maxChildIter = parentHasExplicitIter
      ? Math.max(1, Number(parent.budgetConfig.maxIterations) - Number(parent.budgetUsed.iterations))
      : 30
    const boundCalls = remModelCalls !== null
      ? Math.min(reqBudget.maxTotalModelCalls ?? Math.min(40, remModelCalls), remModelCalls)
      : (reqBudget.maxTotalModelCalls ?? 40)
    const boundSteps = remSteps !== null
      ? Math.min(reqBudget.maxTotalSteps ?? Math.min(60, remSteps), remSteps)
      : (reqBudget.maxTotalSteps ?? 60)
    const boundTokens = remTokens !== null
      ? Math.min(reqBudget.maxTotalTokens ?? remTokens, remTokens)
      : (reqBudget.maxTotalTokens ?? null)
    const childBudget: Partial<GoalBudgetConfig> = {
      maxIterations: Math.min(reqBudget.maxIterations ?? 10, maxChildIter),
      maxModelCallsPerIteration: Math.min(
        reqBudget.maxModelCallsPerIteration ?? parent.budgetConfig.maxModelCallsPerIteration,
        parent.budgetConfig.maxModelCallsPerIteration,
        boundCalls
      ),
      maxStepsPerIteration: Math.min(
        reqBudget.maxStepsPerIteration ?? parent.budgetConfig.maxStepsPerIteration,
        parent.budgetConfig.maxStepsPerIteration,
        boundSteps
      ),
      maxTotalModelCalls: boundCalls,
      maxTotalSteps: boundSteps,
      maxTotalTokens: boundTokens,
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
  const unstarted = db.prepare(`
    SELECT id FROM goal_iterations WHERE goalId=? AND status='queued' AND startedAt IS NULL
  `).all(goalId) as { id: string }[]
  for (const iter of unstarted) {
    releaseClaimedInboxEvents(db, iter.id)
  }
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
    if (b.allowedTools !== undefined && b.allowedTools !== null && !Array.isArray(b.allowedTools)) fail('允许工具须为列表')
    const allowedTools = b.allowedTools === undefined ? current.allowedTools
      : b.allowedTools === null ? null : cleanList(b.allowedTools, 40, 80)
    const notifyPolicy = b.notifyPolicy !== undefined ? String(b.notifyPolicy) : current.notifyPolicy
    if (!['always', 'on_complete', 'on_change', 'on_error', 'silent'].includes(notifyPolicy)) fail('通知策略无效')
    const maxNoProgress = b.maxNoProgress !== undefined ? Math.max(1, Math.min(20, Number(b.maxNoProgress) || 3)) : current.maxNoProgress
    const maintenancePolicy = b.maintenancePolicy !== undefined
      ? parseMaintenancePolicy(b.maintenancePolicy, current.maintenancePolicy)
      : current.maintenancePolicy
    const budgetConfig = b.budgetConfig !== undefined
      ? parseGoalBudget(b.budgetConfig, undefined, undefined, {
          isMaintenance: Boolean(maintenancePolicy?.enabled),
          existing: current.budgetConfig
        })
      : current.budgetConfig
    const userNotes = [...(Array.isArray(current.userNotes) ? current.userNotes : [])]
    if (typeof b.appendInstruction === 'string' && b.appendInstruction.trim()) {
      const noteText = b.appendInstruction.trim().slice(0, 2000)
      userNotes.push({ text: noteText, sourceMessageId: b.sourceMessageId ?? null, at: nowIso, revision: current.revision + 1 })
      message(db, current.workThreadId, 'system', 'activity', `用户追加目标指令（v${current.revision + 1}）：${noteText}`, { goalId, userInstruction: true })
    }
    if (current.management && b.maintenancePolicy !== undefined) fail('一次性托管不能转换为长期委托')
    if (current.management && b.management !== undefined) {
      if (current.management.adopted || current.management.released) fail('不能替换已接管或交还的分工')
      const revised = parseManagement(db, b.management, current.projectId, current.allowedInstances)
      for (const old of current.management.assignments) {
        if (!old.taskId) continue
        const replacement = revised.assignments.find(a => a.id === old.id)
        const { taskId, workThreadId, runId, ...scope } = old
        if (!replacement || JSON.stringify(replacement) !== JSON.stringify(scope)) fail('请保留已派发的分工，仅调整未执行部分', 409)
        Object.assign(replacement, {taskId, workThreadId, runId})
      }
      current.management = { ...current.management, ...revised, stage: current.management.stage }
      saveManagement(db, current)
    }
    let status: GoalStatus = current.status
    let pauseReason: string | null = current.pauseReason
    let nextWakeAt: string | null = current.nextWakeAt
    if (status === 'running' || (status === 'budget_paused' && !isGoalBudgetExceeded(budgetConfig, current.budgetUsed, { isMaintenance: Boolean(maintenancePolicy?.enabled) }))) {
      status = current.mode === 'watch' ? 'waiting_schedule' : 'ready'
      pauseReason = null
      if (status === 'ready') nextWakeAt = nowIso
    }

    cancelUnstartedGoalTurns(db, goalId, nowIso, '目标已更新，原轮次未开始')
    const acceptanceResults = current.status !== 'completed' &&
      (criteriaChanged || current.goalText !== goalText || userNotes.length !== current.userNotes?.length) ? [] : current.acceptanceResults

    db.prepare(`
      UPDATE goals
      SET revision=revision+1, title=?, goalText=?, teamId=?, acceptanceCriteria=?, acceptanceChecks=?, acceptanceResults=?, constraints=?, allowedTools=?,
          notifyPolicy=?, maxNoProgress=?, budgetConfig=?, maintenancePolicy=?, userNotes=?,
          status=?, pauseReason=?, nextWakeAt=?, updatedAt=?
      WHERE id=?
    `).run(
      title, goalText, teamId, JSON.stringify(acceptanceCriteria), JSON.stringify(acceptanceChecks), JSON.stringify(acceptanceResults), JSON.stringify(constraints),
      allowedTools ? JSON.stringify(allowedTools) : null,
      notifyPolicy, maxNoProgress, JSON.stringify(budgetConfig), maintenancePolicy ? JSON.stringify(maintenancePolicy) : null, JSON.stringify(userNotes.slice(-40)),
      status, pauseReason, nextWakeAt, nowIso, goalId
    )
    changed(db, 'goal', { goalId, action: 'updated', status, projectId: current.projectId })
    return getGoal(db, goalId)
  })
}

export function releaseGoal(db: DatabaseSync, goalId: string, revision: number, manualTaskId?: string) {
  return inTransaction(db, () => {
    const goal = getGoal(db, goalId)
    if (!goal.management || goal.revision !== revision || goal.management.released) fail('请核对托管任务与当前版本', 409)
    const runs = managedRuns(db, goal)
    for (const run of runs) releaseManagedTask(db, run.taskId, goal.id, run.taskId === manualTaskId)
    if (!runs.length) pauseGoal(db, goalId, revision)
    db.prepare("UPDATE goals SET management=json_set(management,'$.released',json('true')) WHERE id=?").run(goalId)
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
    const activeChildren = db.prepare("SELECT id FROM goals WHERE parentGoalId=? AND projectId IS ? AND status NOT IN ('paused','completed','cancelled','failed')").all(goalId, current.projectId) as { id: string }[]
    for (const child of activeChildren) {
      pauseGoal(db, child.id, undefined, '父长期维护委托已暂停')
    }
    changed(db, 'goal', { goalId, action: 'paused', status: 'paused', projectId: current.projectId })
    return getGoal(db, goalId)
  })
}

export function resumeGoal(db: DatabaseSync, goalId: string, expectedRevision?: number, nowMs = Date.now(), opts?: { dir?: string; plugins?: PluginHost }) {
  return inTransaction(db, () => {
    const current = hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', goalId))
    if (expectedRevision !== undefined && Number(expectedRevision) !== Number(current.revision)) fail('目标版本已变化，请刷新后重试', 409)
    assertProjectActive(db, current.projectId)
    if (current.management?.released) fail('已交还控制权，请重新委托', 409)
    if (!['draft', 'paused', 'budget_paused', 'blocked', 'failed'].includes(current.status)) fail('目标当前状态无需恢复', 409)
    const executorBotId = String(current.executorBotId || 'main')
    if (executorBotId !== 'main') {
      validateGoalExecutor(db, opts?.dir, executorBotId, current.projectId ?? null, opts?.plugins)
    }
    if (current.teamId) {
      validateGoalTeam(db, String(current.teamId), current.projectId ?? null)
    }
    const effBudget = evaluateGoalEffectiveBudget(db, goalId, nowMs)
    if (effBudget.blockedByParent) fail('无法恢复目标：' + effBudget.blockedByParent, 409)
    if (effBudget.cumulativeExceeded) fail('无法恢复目标：' + effBudget.cumulativeExceeded + '，请先在允许范围内调整预算', 409)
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
    const activeChildren = db.prepare("SELECT id FROM goals WHERE parentGoalId=? AND projectId IS ? AND status NOT IN ('completed','cancelled','failed')").all(goalId, current.projectId) as { id: string }[]
    for (const child of activeChildren) {
      childCancelledJobs.push(...stopGoal(db, child.id, undefined, '父长期维护委托已停止').cancelledJobs)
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

export type GoalEventDisposition = {
  eventId: string
  status: 'acked' | 'discarded' | 'pending' | 'handed_off'
  reason?: string
  handoffRef?: string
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
  handledEventIds?: string[]
  eventDispositions?: GoalEventDisposition[]
  spawnedSubgoalIds?: string[]
  waitingDependency?: { kind: 'task' | 'run' | 'event' | 'schedule'; taskId?: string; runId?: string; workThreadId?: string; reason?: string }
  handoffRequired?: boolean
  handoffReason?: 'phase_boundary' | 'context_limit' | 'model_switch' | 'bot_handoff'
  modelCallsUsed: number
  toolStepsUsed: number
  usage?: NormalizedUsage | null
  /** Number of provider calls with missing or incomplete usage metadata. */
  unknownUsageCalls?: number
  /** Usage already incrementally flushed into the goal & parent ledgers during execution. */
  alreadySettledUsage?: {
    modelCalls: number
    toolSteps: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    unknownUsageCalls: number
  }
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
  `, dependency.taskId, goal.projectId, goal.management?.adopted ? goal.originThreadId : goal.workThreadId, goal.id, dependency.runId ?? null, dependency.runId ?? null)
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
    if (!goal || projectInactive(db, goal.projectId) || ['progress','notice','checkpoint'].includes(String(event.payload?.kind ?? event.eventType)) || ['completed', 'cancelled', 'paused', 'budget_paused'].includes(goal.status)) return null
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
      if (!goal || projectInactive(db, goal.projectId) || goal.management?.released) return null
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

      const budgetCheck = evaluateGoalEffectiveBudget(db, goal.id, clock())
      if (budgetCheck.blockedByParent) {
        db.prepare("UPDATE goals SET status='paused', pauseReason=?, nextWakeAt=NULL, updatedAt=? WHERE id=?")
          .run(budgetCheck.blockedByParent, nowIso, goal.id)
        changed(db, 'goal', { goalId: goal.id, status: 'paused', reason: budgetCheck.blockedByParent })
        return null
      }
      if (budgetCheck.cumulativeExceeded) {
        db.prepare("UPDATE goals SET status='budget_paused', pauseReason=?, nextWakeAt=NULL, updatedAt=? WHERE id=?")
          .run(budgetCheck.cumulativeExceeded, nowIso, goal.id)
        notifyGoalUpdate(db, { ...goal, status: 'budget_paused' }, budgetCheck.cumulativeExceeded, 'paused', opts.notify)
        changed(db, 'goal', { goalId: goal.id, status: 'budget_paused', reason: budgetCheck.cumulativeExceeded })
        return null
      }
      if (budgetCheck.rollingExceeded) {
        db.prepare("UPDATE goals SET status='waiting_schedule', pauseReason=?, nextWakeAt=?, updatedAt=? WHERE id=?")
          .run(budgetCheck.rollingExceeded, budgetCheck.nextAvailableAt, nowIso, goal.id)
        changed(db, 'goal', { goalId: goal.id, status: 'waiting_schedule', reason: budgetCheck.rollingExceeded, nextWakeAt: budgetCheck.nextAvailableAt })
        return null
      }

      const activeIter = one(db, "SELECT id FROM goal_iterations WHERE goalId=? AND status IN ('queued','running') LIMIT 1", goal.id)
      if (activeIter) return null

      const lastIteration = one(db, 'SELECT max(iterationNumber) AS value FROM goal_iterations WHERE goalId=?', goal.id)
      const nextIterNum = Math.max(Number(lastIteration?.value ?? 0), Number(goal.iterationCount ?? 0)) + 1
      const latestHandoff = latestValidGoalHandoff(db, goal.id)
      const contextEpoch = latestHandoff ? latestHandoff.contextEpoch : 1
      const hostCriteriaDigest = computeGoalCriteriaDigest(db, goal)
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
        { goalId: goal.id, iterationId: iterId, iterationNumber: nextIterNum, triggerKind, triggerKey, eventData, inboxEvents: claimedEvents, goalRevision: goal.revision, hostCriteriaDigest },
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
        inboxEvents: claimedEvents,
        hostCriteriaDigest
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

      // Always record only the unsettled delta so incremental ledger writes and final settlement never double-count.
      const totalInputTokens = outcome.usage?.reported ? (outcome.usage.inputTokens ?? 0) : 0
      const totalOutputTokens = outcome.usage?.reported ? (outcome.usage.outputTokens ?? 0) : 0
      const totalTokens = outcome.usage?.reported ? (outcome.usage.totalTokens ?? (totalInputTokens + totalOutputTokens)) : 0
      const partialUsage = outcome.usage?.reported &&
        (outcome.usage.inputTokens == null || outcome.usage.outputTokens == null || outcome.usage.totalTokens == null)
      const totalUnknownCalls = outcome.unknownUsageCalls ?? ((partialUsage || !outcome.usage?.reported) && outcome.modelCallsUsed > 0
        ? outcome.modelCallsUsed : 0)
      const already = outcome.alreadySettledUsage
      const deltaModelCalls = Math.max(0, outcome.modelCallsUsed - Number(already?.modelCalls ?? 0))
      const deltaToolSteps = Math.max(0, outcome.toolStepsUsed - Number(already?.toolSteps ?? 0))
      const deltaInputTokens = Math.max(0, totalInputTokens - Number(already?.inputTokens ?? 0))
      const deltaOutputTokens = Math.max(0, totalOutputTokens - Number(already?.outputTokens ?? 0))
      const deltaTotalTokens = Math.max(0, totalTokens - Number(already?.totalTokens ?? 0))
      const deltaUnknownCalls = Math.max(0, totalUnknownCalls - Number(already?.unknownUsageCalls ?? 0))

      const used: GoalBudgetUsed = { ...emptyGoalBudgetUsed(), ...goal.budgetUsed }
      used.iterations += Number(started)
      used.modelCalls += deltaModelCalls
      used.toolSteps += deltaToolSteps
      used.inputTokens += deltaInputTokens
      used.outputTokens += deltaOutputTokens
      used.totalTokens += deltaTotalTokens
      used.unknownUsageCalls += deltaUnknownCalls
      const nextRollingUsage = appendRollingUsage(goal.rollingUsageJson, {
        at: nowMs,
        modelCalls: deltaModelCalls,
        toolSteps: deltaToolSteps,
        totalTokens: deltaTotalTokens,
        unknownUsageCalls: deltaUnknownCalls
      }, goal.maintenancePolicy?.rollingBudget?.windowMs)
      if (goal.parentGoalId && (deltaModelCalls > 0 || deltaToolSteps > 0 || deltaTotalTokens > 0 || deltaUnknownCalls > 0)) {
        propagateUsageToParent(db, goal.parentGoalId, {
          modelCalls: deltaModelCalls,
          toolSteps: deltaToolSteps,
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
      const expEvidenceKinds = new Set(['task_receipt', 'delivery_check', 'test_exit', 'home_record', 'file_read', 'tool_receipt'])
      const experimentCandidates: EvidenceCandidate[] = (Array.isArray(outcome.experiment?.evidenceRefs) ? outcome.experiment!.evidenceRefs : [])
        .flatMap((raw: string) => {
          const ref = String(raw || '').trim()
          const sep = ref.indexOf(':')
          if (sep <= 0) return []
          const kind = ref.slice(0, sep)
          const refId = ref.slice(sep + 1).trim()
          if (!expEvidenceKinds.has(kind) || !refId) return []
          return [{ evidenceKind: kind as VerifiedAchievement['evidenceKind'], refId }]
        })
      const verification = verifyGoalEvidence(db, dir, goal, [
        ...previous,
        ...previous.filter(e => e.evidenceKind === 'task_receipt').map(e => ({ evidenceKind: 'delivery_check' as const, refId: e.refId })),
        ...(outcome.evidence ?? []), ...runEvidence, ...experimentCandidates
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
      const nextNoProgress = progressed || (goal.management && activeDependency) ? 0 : priorNoProgress + Number(!canExplore && !(activeDependency && outcome.action === 'wait'))
      const isMaintenance = Boolean(goal.maintenancePolicy?.enabled)
      const selfBudgetExceeded = isGoalBudgetExceeded(goal.budgetConfig, used, { isMaintenance })
      const parentBudgetAfter = goal.parentGoalId ? evaluateGoalEffectiveBudget(db, goal.parentGoalId, nowMs) : null
      const budgetExceeded = selfBudgetExceeded ?? parentBudgetAfter?.cumulativeExceeded ?? null
      const selfRollingAfter = evaluateGoalRollingBudget({
        maintenancePolicy: goal.maintenancePolicy,
        rollingUsageJson: nextRollingUsage
      }, nowMs)
      const rollingBudgetAfter = selfRollingAfter.exceeded
        ? selfRollingAfter
        : parentBudgetAfter?.rollingExceeded
          ? {
              exceeded: true,
              reason: parentBudgetAfter.rollingExceeded,
              nextAvailableAt: parentBudgetAfter.nextAvailableAt,
              windowUsed: selfRollingAfter.windowUsed
            }
          : selfRollingAfter
      const acceptance = evaluateGoalAcceptance(goal, verification, outcome.acceptanceAssessments, { observation })
      let nextMaintenance: MaintenancePolicy | null = goal.maintenancePolicy ? { ...goal.maintenancePolicy, lastEvaluatedAt: nowIso } : null
      let settledExperiment: GoalExperimentRecord | null = null
      if (outcome.experiment) {
        const rawExp = outcome.experiment
        const hostExpectedDigest = computeGoalCriteriaDigest(db, goal)
        const submittedRefs = Array.isArray(rawExp.evidenceRefs)
          ? rawExp.evidenceRefs.map(x => String(x || '').trim()).filter(Boolean)
          : []
        const isSubstantiveDetail = (d: (typeof verification.details)[number]) => {
          const kind = d.evidence.evidenceKind
          if (kind === 'test_exit') return d.evidence.exitCode === 0
          if (kind === 'delivery_check') return true
          if (kind === 'task_receipt') return true
          if (kind === 'file_read') {
            return acceptance.results.some(r => r.status === 'verified' && r.met && r.refId === d.evidence.refId)
          }
          return false
        }
        const matchDetail = (ref: string) =>
          verification.details.find(d =>
            d.evidence.refId === ref || `${d.evidence.evidenceKind}:${d.evidence.refId}` === ref
          )
        const matchedDetails = submittedRefs.length
          ? submittedRefs.map(matchDetail).filter((d): d is NonNullable<typeof d> => Boolean(d))
          : verification.details.filter(d => isSubstantiveDetail(d))
        // Check for failed test commands (group by command/progressKey and check latest result).
        const latestTestByKey = new Map<string, (typeof verification.details)[number]>()
        for (const d of (submittedRefs.length ? matchedDetails : verification.details)) {
          if (d.evidence.evidenceKind !== 'test_exit') continue
          const k = d.evidence.progressKey || d.evidence.refId
          const prev = latestTestByKey.get(k)
          if (!prev || (d.details.sequence ?? 0) >= (prev.details.sequence ?? 0)) latestTestByKey.set(k, d)
        }
        const failedTestDetected = [...latestTestByKey.values()].some(d => d.evidence.exitCode !== undefined && d.evidence.exitCode !== 0)
        const failedAcceptanceCheck = acceptance.results.some(r => r.status === 'verified' && !r.met)
        const unmetExplicitChecks = Array.isArray(goal.acceptanceChecks) && goal.acceptanceChecks.length > 0 && !acceptance.passed
        const substantiveDetails = matchedDetails.filter(d => isSubstantiveDetail(d))
        const verifiedEvidenceRefs = substantiveDetails.map(d => `${d.evidence.evidenceKind}:${d.evidence.refId}`)
        const hasSubstantiveEvidence = verifiedEvidenceRefs.length > 0 && !failedTestDetected && !failedAcceptanceCheck && !unmetExplicitChecks

        const verifyNewEvidenceRef = (ref: string): boolean => {
          if (verification.verified.some(e => e.refId === ref || `${e.evidenceKind}:${e.refId}` === ref)) return true
          const clean = ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : ref
          if (one(db, "SELECT 1 FROM automation_event_inbox WHERE scopeKind='goal' AND scopeId=? AND (id=? OR eventId=? OR eventKey=?)", goal.id, ref, ref, ref)) return true
          if (one(db, "SELECT 1 FROM automation_event_inbox WHERE scopeKind='goal' AND scopeId=? AND (id=? OR eventId=?)", goal.id, clean, clean)) return true
          if (Array.isArray(goal.userNotes) && goal.userNotes.some((n: any) => ref === `note:${n.revision}` || ref === `user_note:${n.revision}`)) return true
          if (goal.projectId) {
            const spec = authoritativeProjectSpecs(db, String(goal.projectId))
            if (spec?.versionDigest && (ref === `spec:${spec.versionDigest}` || ref === spec.versionDigest)) return true
            if (one(db, 'SELECT 1 FROM tasks WHERE id=? AND projectId=?', clean, goal.projectId)) return true
            if (one(db, 'SELECT 1 FROM runs r JOIN tasks t ON t.id=r.taskId WHERE r.id=? AND t.projectId=?', clean, goal.projectId)) return true
            if (one(db, 'SELECT 1 FROM records WHERE id=? AND project_id=? AND forgotten=0', clean, goal.projectId)) return true
            if (one(db, 'SELECT 1 FROM deliverables WHERE id=? AND projectId=?', clean, goal.projectId)) return true
          }
          return false
        }

        const modelWantsKeep = rawExp.verdict === 'keep'
        const isSimplifyClaim = typeof rawExp.complexityDelta === 'number' && rawExp.complexityDelta < 0 && (rawExp.equivalentOutcome === true || modelWantsKeep)
        const evaluated = evaluateCandidateExperiment({
          problem: rawExp.problem || rawExp.hypothesis || goal.title,
          hypothesis: rawExp.hypothesis,
          baselineRef: rawExp.baselineRef,
          candidateRef: rawExp.candidateRef,
          hostExpectedCriteriaDigest: hostExpectedDigest,
          expectedCriteriaDigest: rawExp.expectedCriteriaDigest,
          candidateCriteriaDigest: rawExp.criteriaDigest,
          invariantsPassed: rawExp.invariantsPassed === false || failedAcceptanceCheck ? false : true,
          regressionDetected: rawExp.regressionDetected === true || failedTestDetected,
          improvementMeasured: rawExp.improvementMeasured !== undefined
            ? rawExp.improvementMeasured
            : (modelWantsKeep && !isSimplifyClaim),
          equivalentOutcome: rawExp.equivalentOutcome !== undefined
            ? rawExp.equivalentOutcome
            : isSimplifyClaim,
          complexityDelta: rawExp.complexityDelta,
          uncertain: rawExp.uncertain === true || rawExp.verdict === 'defer',
          evidenceRefs: submittedRefs,
          verifiedEvidenceRefs,
          requireHostEvidence: true,
          hasSubstantiveEvidence,
          canAdoptDirectly: false,
          rejectedHypotheses: goal.maintenancePolicy?.rejectedHypotheses ?? [],
          verifyNewEvidenceRef,
          reason: rawExp.reason,
          retryWhen: rawExp.retryWhen,
          newEvidenceRef: rawExp.newEvidenceRef
        })
        settledExperiment = {
          ...rawExp,
          ...evaluated,
          fingerprint: rawExp.fingerprint
            ? normalizeHypothesisFingerprint({ fingerprint: rawExp.fingerprint })
            : evaluated.fingerprint
        }
      }
      if (nextMaintenance && settledExperiment && settledExperiment.verdict === 'discard' && !settledExperiment.blockedByRejectedHistory) {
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

      // Create persistent Handoff at phase boundaries, context pressure, or iteration transitions
      const prevHandoff = latestValidGoalHandoff(db, goal.id)
      const currentEpoch = prevHandoff ? prevHandoff.contextEpoch : 1
      let createdHandoffId: string | null = null
      if (phaseChanged || outcome.handoffRequired || goal.mode === 'iteration' || nextStatus === 'completed') {
        const linkedTaskRows = db.prepare(`
          SELECT t.id, t.workThreadId, th.sessionId,
                 (SELECT r.id FROM runs r WHERE r.threadId=t.workThreadId ORDER BY r.rowid DESC LIMIT 1) AS runId
          FROM tasks t LEFT JOIN threads th ON th.id=t.workThreadId
          WHERE json_extract(t.brief,'$.goalId')=?
          ORDER BY t.rowid DESC LIMIT 10
        `).all(goal.id) as any[]
        const nextEpoch = (outcome.handoffRequired || phaseChanged || goal.mode === 'iteration') ? currentEpoch + 1 : currentEpoch
        const liveSpecDigest = goal.projectId ? authoritativeProjectSpecs(db, String(goal.projectId)).versionDigest : null
        const evidenceRecordIds = [...new Set(allEvidence.filter(e => e.evidenceKind === 'home_record').map(e => e.refId))]
        const ho = createGoalHandoff(db, {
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
            sourceThreadIds: [String(goal.originThreadId), String(goal.workThreadId)],
            ...(evidenceRecordIds.length ? { recordIds: evidenceRecordIds } : {}),
            ...(liveSpecDigest ? { specVersionDigest: liveSpecDigest } : {})
          },
          constraints: goal.constraints,
          budgetSnapshot: { config: goal.budgetConfig, used },
          blockers: pauseReason ? [pauseReason] : [],
          nextStep: outcome.nextStep ?? null
        })
        createdHandoffId = ho.id
      }

      // Settle claimed inbox events with accurate per-event semantics:
      // - Never blindly ack events when paused/blocked/waiting_approval/budget-exhausted/failed.
      // - Support per-event partial settlement and verified handoff references (task/subgoal/handoff).
      const verifyHandoffRef = (ref: string | undefined): string | null => {
        if (!ref || typeof ref !== 'string') return null
        const trimmed = ref.trim()
        if (!trimmed) return null
        const [prefix, rawId] = trimmed.includes(':') ? [trimmed.slice(0, trimmed.indexOf(':')), trimmed.slice(trimmed.indexOf(':') + 1)] : ['', trimmed]
        if (prefix === 'task' && rawId) {
          return one(db, "SELECT id FROM tasks WHERE id=? AND (projectId IS ? OR json_extract(brief,'$.goalId')=?)", rawId, goal.projectId ?? null, goal.id)
            ? `task:${rawId}` : null
        }
        if ((prefix === 'goal' || prefix === 'subgoal') && rawId) {
          return one(db, 'SELECT id FROM goals WHERE id=? AND (parentGoalId=? OR id=?)', rawId, goal.id, goal.id)
            ? `goal:${rawId}` : null
        }
        if (prefix === 'handoff' && rawId) {
          return (createdHandoffId && rawId === createdHandoffId) || one(db, 'SELECT id FROM goal_handoffs WHERE id=? AND goalId=?', rawId, goal.id)
            ? `handoff:${rawId}` : null
        }
        if (outcome.spawnedSubgoalIds?.includes(trimmed)) return `goal:${trimmed}`
        return null
      }

      const unresolvedTurnState =
        ['failed', 'cancelled', 'budget_paused', 'waiting_approval', 'blocked', 'no_progress'].includes(iterStatus) ||
        outcome.uncertain === true ||
        Boolean(budgetExceeded) ||
        rollingBudgetAfter.exceeded

      const dispositions = Array.isArray(outcome.eventDispositions) ? outcome.eventDispositions : []
      const handledIds = Array.isArray(outcome.handledEventIds) ? outcome.handledEventIds.filter(Boolean) : []
      const defaultHandoffRef = activeDependency?.taskId
        ? `task:${activeDependency.taskId}`
        : outcome.spawnedSubgoalIds?.length
          ? `goal:${outcome.spawnedSubgoalIds[0]}`
          : null

      if (dispositions.length > 0 || handledIds.length > 0) {
        for (const disp of dispositions) {
          if (!disp?.eventId) continue
          if (disp.status === 'acked') {
            settleInboxEvents(db, iterationId, 'acked', disp.reason || outcome.summary.slice(0, 200), nowIso, {
              eventIds: [disp.eventId],
              handoffRef: verifyHandoffRef(disp.handoffRef)
            })
          } else if (disp.status === 'discarded') {
            settleInboxEvents(db, iterationId, 'discarded', disp.reason || '无需处理', nowIso, {
              eventIds: [disp.eventId]
            })
          } else if (disp.status === 'handed_off') {
            const validRef = verifyHandoffRef(disp.handoffRef) ?? defaultHandoffRef
            if (validRef) {
              settleInboxEvents(db, iterationId, 'acked', disp.reason || `已可靠转交至 ${validRef}`, nowIso, {
                eventIds: [disp.eventId],
                handoffRef: validRef
              })
            }
          }
          // status === 'pending' or unverified handoff stays claimed and will be released back to pending below
        }
        if (handledIds.length > 0) {
          settleInboxEvents(db, iterationId, 'acked', outcome.summary.slice(0, 200), nowIso, {
            eventIds: handledIds,
            handoffRef: defaultHandoffRef
          })
        }
        // Any remaining claimed events in this batch were not completed or handed off -> release back to pending!
        releaseClaimedInboxEvents(db, iterationId)
      } else if (unresolvedTurnState) {
        // Turn stopped due to approval wait, budget limit, failure, or block -> release unhandled events back to pending!
        releaseClaimedInboxEvents(db, iterationId)
      } else if (outcome.action === 'delegate') {
        if (activeDependency?.taskId) {
          settleInboxEvents(db, iterationId, 'acked', `已委派工作任务 task:${activeDependency.taskId}`, nowIso, {
            handoffRef: `task:${activeDependency.taskId}`
          })
        } else {
          releaseClaimedInboxEvents(db, iterationId)
        }
      } else if (outcome.action === 'wait' && !activeDependency) {
        // Waiting without an active delegated task or verified handoff does not count as consumed.
        releaseClaimedInboxEvents(db, iterationId)
      } else {
        settleInboxEvents(db, iterationId, 'acked', outcome.summary.slice(0, 200), nowIso, {
          handoffRef: defaultHandoffRef
        })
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

      if (nextStatus === 'completed') {
        activateDeferredSchedulesForGoal(db, goal.id, nowMs, { dir, plugins: opts.plugins })
      }
      if (notifyKind !== 'progress' || !goal.management && (progressed || goal.notifyPolicy === 'always')) {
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
    if (event.kind === 'input_required' && goal.management && event.runId !== goal.waitingDependency?.runId) {
      const approval = managedRuns(db,goal).find(r=>r.taskId===event.taskId && r.id===event.runId && r.status==='waiting_input')
      if (!approval) return
      goal.waitingDependency = { ...goal.waitingDependency, taskId:event.taskId, runId:event.runId, workThreadId:approval.assignment.workThreadId }
      db.prepare("UPDATE goals SET waitingDependency=?,status='waiting_dependency' WHERE id=?").run(JSON.stringify(goal.waitingDependency),goal.id)
      goal.status = 'waiting_dependency'
    }
    const run = goalDependencyRun(db, goal, goal.waitingDependency)
    if (!run || run.taskId !== event.taskId || run.id !== event.runId) return
    if (event.kind !== 'input_required' && (!terminalDependencyStates.includes(run.status) || event.kind !== run.status)) return
    if (event.kind === 'input_required' && run.status !== 'waiting_input') return

    if (event.kind === 'input_required') {
      if (goal.status === 'waiting_approval') return
      db.prepare("UPDATE goals SET status='waiting_approval', pauseReason=?, updatedAt=? WHERE id=? AND status='waiting_dependency'")
        .run('工作 Bot 正等待原生授权，请在工作话题中确认后恢复目标', new Date(clock()).toISOString(), goal.id)
      notifyGoalUpdate(db, { ...goal, status: 'waiting_approval' }, '关联工作 Bot 正等待你的原生授权。', 'paused', opts.notify)
      changed(db, 'goal', { goalId: goal.id, status: 'waiting_approval', taskId: event.taskId })
      return
    }

    // Transition waiting_dependency -> wake next iteration with deduplicated triggerKey
    if (waitForSibling(goal)) return
    const triggerKey = `dep-settled:${run.id}:${run.status}`
    wakeGoal(goal.id, triggerKey, 'dependency_event', {
      taskId: event.taskId,
      runId: event.runId ?? null,
      kind: event.kind,
      status: event.status ?? event.kind,
      summary: event.summary ?? ''
    })
  }

  function waitForSibling(goal: any) {
    if (!goal.management) return false
    const live = managedRuns(db, goal).find(r => r.active)
    if (!live) return false
    db.prepare("UPDATE goals SET status='waiting_dependency',waitingDependency=? WHERE id=? AND revision=?")
      .run(JSON.stringify({ ...goal.waitingDependency, taskId: live.taskId, runId: live.id, workThreadId: live.assignment.workThreadId }), goal.id, goal.revision)
    return true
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
    // Wake sleeping goals that have pending inbox events (e.g. after busy turn or restart),
    // but never spin-wake goals currently cooling down in a rolling-budget window until nextWakeAt arrives.
    const inboxGoals = db.prepare(`
      SELECT DISTINCT g.* FROM goals g
      JOIN automation_event_inbox e ON e.scopeKind='goal' AND e.scopeId=g.id AND e.status='pending'
      WHERE g.status IN ('ready','waiting_schedule')
        AND (g.nextWakeAt IS NULL OR g.nextWakeAt<=? OR g.pauseReason IS NULL OR g.pauseReason NOT LIKE '%滚动窗口%')
      LIMIT 10
    `).all(nowIso)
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
        AND t.originThreadId=CASE WHEN json_extract(g.management,'$.adopted') THEN g.originThreadId ELSE g.workThreadId END AND t.projectId IS g.projectId AND json_extract(t.brief,'$.goalId')=g.id
      LIMIT 10
    `).all()
    for (const row of settled) {
      if (waitForSibling(hydrateGoal(must(db, 'SELECT * FROM goals WHERE id=?', row.goalId)))) continue
      wakeGoal(String(row.goalId), `dep-settled:${row.runId}:${row.status}`, 'dependency_event', {
        taskId: row.taskId, runId: row.runId, kind: row.status, status: row.status
      })
    }
    // Auto-pause goals stuck waiting on an unresponsive dependency or approval beyond maxWaitMs.
    // Filter by actual expiration deadline and order deterministically by earliest expiry so
    // unexpired waiting goals can never starve expired ones behind the batch limit.
    const nowMs = clock()
    const waiting = db.prepare(`
      SELECT * FROM goals
      WHERE status IN ('waiting_dependency','waiting_approval')
        AND COALESCE(CAST(json_extract(budgetConfig, '$.maxWaitMs') AS REAL), 86400000.0) > 0
        AND unixepoch(COALESCE(NULLIF(json_extract(waitingDependency, '$.since'), ''), updatedAt), 'subsec') IS NOT NULL
        AND (
          unixepoch(COALESCE(NULLIF(json_extract(waitingDependency, '$.since'), ''), updatedAt), 'subsec') * 1000.0
          + COALESCE(CAST(json_extract(budgetConfig, '$.maxWaitMs') AS REAL), 86400000.0)
        ) <= ?
      ORDER BY (
          unixepoch(COALESCE(NULLIF(json_extract(waitingDependency, '$.since'), ''), updatedAt), 'subsec') * 1000.0
          + COALESCE(CAST(json_extract(budgetConfig, '$.maxWaitMs') AS REAL), 86400000.0)
        ) ASC, rowid ASC
      LIMIT 20
    `).all(nowMs).map(hydrateGoal)
    for (const goal of waiting) {
      const maxWaitMs = Number(goal.budgetConfig?.maxWaitMs ?? 24 * 60 * 60_000)
      if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) continue
      const sinceIso = goal.waitingDependency?.since || goal.updatedAt
      const sinceMs = Date.parse(String(sinceIso || ''))
      if (!Number.isFinite(sinceMs) || nowMs - sinceMs < maxWaitMs) continue
      const reason = `等待依赖或审批超过 ${Math.round(maxWaitMs / 60_000)} 分钟，已自动暂停并保留当前检查点，可随时恢复。`
      inTransaction(db, () => {
        const updated = db.prepare(
          "UPDATE goals SET status='paused', pauseReason=?, updatedAt=? WHERE id=? AND revision=? AND status IN ('waiting_dependency','waiting_approval')"
        ).run(reason, nowIso, goal.id, goal.revision)
        if (!updated.changes) return
        if (goal.originThreadId && goal.notifyPolicy !== 'silent') {
          message(db, goal.originThreadId, 'assistant', 'goal_update', `持续目标「${goal.title}」已自动暂停：${reason}`, {
            goalId: goal.id, status: 'paused', autoPaused: true
          })
        }
        changed(db, 'goal', { goalId: goal.id, status: 'paused', reason })
      })
    }
  }

  function handleScheduleWake(goalId: string, triggerKey: string, payload?: Record<string, unknown>): boolean {
    const g = one(db, 'SELECT status,maintenancePolicy FROM goals WHERE id=?', goalId)
    const mp = g?.maintenancePolicy ? JSON.parse(String(g.maintenancePolicy)) : null
    if (mp?.enabled || g?.status === 'running') {
      const enq = enqueueGoalEvent(goalId, {
        source: 'schedule',
        eventType: String((payload?.event as any)?.event?.type || 'schedule_wake'),
        eventId: String((payload?.event as any)?.event?.eventId || triggerKey),
        payload
      })
      return Boolean(enq?.queued)
    }
    return Boolean(wakeGoal(goalId, triggerKey, 'schedule', payload))
  }

  function onHostLifecycleEvent(event: {
    projectId?: string | null
    type: string
    eventKey: string
    taskId?: string | null
    runId?: string | null
    kind?: string
    status?: string
    summary?: string
  }) {
    if (!event.projectId || ['progress','notice','checkpoint','delivery','handoff'].includes(event.kind ?? '')) return
    const ownerId = event.taskId && one(db, "SELECT json_extract(brief,'$.goalId') AS id FROM tasks WHERE id=?", event.taskId)?.id
    const subscribers = db.prepare(
      "SELECT id,maintenancePolicy FROM goals WHERE projectId=? AND maintenancePolicy IS NOT NULL AND status NOT IN ('completed','cancelled','paused','budget_paused')"
    ).all(event.projectId) as any[]
    for (const sub of subscribers) {
      if (sub.id === ownerId) continue
      try {
        const mp = JSON.parse(String(sub.maintenancePolicy))
        if (mp?.enabled && Array.isArray(mp.eventSubscriptions) && mp.eventSubscriptions.includes(event.type)) {
          enqueueGoalEvent(String(sub.id), {
            source: 'host',
            eventType: event.type,
            eventId: event.eventKey,
            payload: { taskId: event.taskId, runId: event.runId, kind: event.kind, status: event.status, summary: event.summary }
          })
        }
      } catch {}
    }
  }

  return {
    tick,
    wakeGoal,
    handleScheduleWake,
    enqueueGoalEvent,
    applyGoalTurnOutcome,
    onTaskRunEvent,
    onHostLifecycleEvent
  }
}
