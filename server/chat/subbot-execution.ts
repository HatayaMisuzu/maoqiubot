import type { DatabaseSync } from 'node:sqlite'
import type { BudgetPresetId, ExplicitSubbotLimitKey, SubbotPermissions } from './principal.ts'

export type BudgetPreset = {
  id: BudgetPresetId
  label: string
  softStepLimit: number
  segmentSteps: number
  maxSteps: number
  maxToolCalls: number
  maxModelCalls: number
  maxDurationMs: number
  maxIterations: number
  maxTotalModelCalls: number
  maxTotalSteps: number
  maxNoProgress: number
}

export const BUDGET_PRESETS: Record<BudgetPresetId, BudgetPreset> = {
  quick: {
    id: 'quick',
    label: '快速轻量',
    softStepLimit: 10,
    segmentSteps: 30,
    maxSteps: 30,
    maxToolCalls: 30,
    maxModelCalls: 35,
    maxDurationMs: 300_000,
    maxIterations: 15,
    maxTotalModelCalls: 150,
    maxTotalSteps: 180,
    maxNoProgress: 3
  },
  standard: {
    id: 'standard',
    label: '标准工作',
    softStepLimit: 15,
    segmentSteps: 40,
    maxSteps: 40,
    maxToolCalls: 40,
    maxModelCalls: 50,
    maxDurationMs: 900_000,
    maxIterations: 30,
    maxTotalModelCalls: 400,
    maxTotalSteps: 500,
    maxNoProgress: 5
  },
  complex: {
    id: 'complex',
    label: '复杂长任务',
    softStepLimit: 25,
    segmentSteps: 120,
    maxSteps: 120,
    maxToolCalls: 120,
    maxModelCalls: 140,
    maxDurationMs: 1_800_000,
    maxIterations: 60,
    maxTotalModelCalls: 1200,
    maxTotalSteps: 1500,
    maxNoProgress: 8
  }
}

export const MAX_TOOL_HARD_LIMIT = 500
export const DEFAULT_TOOL_HARD_LIMIT = 100

type Occupancy = { bots: Set<string>; threads: Set<string> }
const occupancy = new WeakMap<DatabaseSync, Occupancy>()

export function subbotExecuting(db: DatabaseSync, botId: string): boolean {
  return occupancy.get(db)?.bots.has(botId) ?? false
}

/** The two workers use one synchronous claim before issuing any async operations. */
export function claimSubbotExecution(db: DatabaseSync, botId: string, threadId: string, limit: number): (() => void) | null {
  let active = occupancy.get(db)
  if (!active) {
    active = { bots: new Set(), threads: new Set() }
    occupancy.set(db, active)
  }
  if (active.bots.size >= limit || active.bots.has(botId) || active.threads.has(threadId)) return null
  const claimed = active
  claimed.bots.add(botId)
  claimed.threads.add(threadId)
  return () => {
    claimed.bots.delete(botId)
    claimed.threads.delete(threadId)
  }
}

// Preserve task priority on ordinary dispatch, but let an older ready item
// claim the next free slot even if a different worker is polled first.
export function agedSubbotWork(db: DatabaseSync) {
  const cutoff = new Date(Date.now() - 10_000).toISOString()
  const rows = db.prepare(`
    SELECT id, bot, type FROM (
    SELECT CAST(j.id AS TEXT) AS id,
      CASE WHEN j.kind='subbot_turn' THEN t.instanceId ELSE json_extract(j.payload,'$.executorBotId') END AS bot,
      'job' AS type, m.createdAt
    FROM chat_jobs j JOIN messages m ON m.id=j.messageId JOIN threads t ON t.id=j.threadId
    WHERE j.status='queued' AND j.kind IN ('subbot_turn','automation_turn','goal_turn') AND m.createdAt<=?
    UNION ALL
    SELECT c.id, c.instanceId AS bot, 'command' AS type, c.createdAt
    FROM commands c JOIN subbots s ON s.id=c.instanceId JOIN runs r ON r.id=c.runId
    LEFT JOIN tasks task ON task.id=c.taskId
    WHERE c.status='queued' AND c.kind='run' AND r.status='queued'
      AND COALESCE(task.status,'queued')<>'waiting_dependency' AND c.createdAt<=?
    )
    ORDER BY createdAt, type, id
  `).all(cutoff, cutoff) as { id: string; bot: string | null; type: 'job' | 'command' }[]
  const firstByBot = new Map<string, string>()
  for (const row of rows) {
    if (!row.bot || row.bot === 'main' || subbotExecuting(db, row.bot) || firstByBot.has(row.bot)) continue
    firstByBot.set(row.bot, `${row.type}:${row.id}`)
  }
  return firstByBot
}

const LEGACY_SUBBOT_DEFAULTS: Record<ExplicitSubbotLimitKey, number> = {
  maxSteps: 12,
  maxToolCalls: 12,
  maxDurationMs: 120_000
}

const CURRENT_SUBBOT_DEFAULTS: Record<ExplicitSubbotLimitKey, number> = {
  maxSteps: BUDGET_PRESETS.standard.maxSteps,
  maxToolCalls: BUDGET_PRESETS.standard.maxToolCalls,
  maxDurationMs: BUDGET_PRESETS.standard.maxDurationMs
}

export function isExplicitSubbotLimit(
  permissions: SubbotPermissions | null | undefined,
  key: ExplicitSubbotLimitKey
): boolean {
  if (!permissions) return false
  if (Array.isArray(permissions.explicitLimits)) {
    return permissions.explicitLimits.includes(key)
  }
  // Legacy records created before explicitLimits tracking: treat custom non-default values as explicit.
  const value = permissions[key]
  return value !== LEGACY_SUBBOT_DEFAULTS[key] && value !== CURRENT_SUBBOT_DEFAULTS[key]
}

function subbotModelCallAllowance(maxSteps: number): number {
  if (!Number.isFinite(maxSteps)) return Infinity
  if (maxSteps <= 3) return maxSteps + 1
  return Math.max(maxSteps + 4, Math.ceil(maxSteps * 1.25))
}

export type BudgetSourceTag = 'task' | 'schedule' | 'goal' | 'policy' | 'subbot_default' | 'subbot_explicit' | 'default'

export type EffectiveBudgetResult = {
  toolSteps: number
  modelCalls: number
  durationMs: number
  sources: {
    toolSteps: BudgetSourceTag
    modelCalls: BudgetSourceTag
    durationMs: BudgetSourceTag
  }
  explicitHardLimits: {
    toolSteps: boolean
    modelCalls: boolean
    durationMs: boolean
  }
}

export function resolveEffectiveBudget(
  limits: {
    toolSteps: number
    modelCalls: number
    durationMs: number
    source?: 'task' | 'schedule' | 'goal'
  },
  policy: { toolHardLimit?: number },
  permissions?: SubbotPermissions | null
): EffectiveBudgetResult {
  const baseSource: BudgetSourceTag = limits.source ?? 'task'
  const isBackgroundTask = limits.source === 'schedule' || limits.source === 'goal'
  const policyHard = policy.toolHardLimit ?? DEFAULT_TOOL_HARD_LIMIT

  let toolSteps = limits.toolSteps
  let toolSource: BudgetSourceTag = Number.isFinite(limits.toolSteps) ? baseSource : 'default'
  let toolExplicit = Number.isFinite(limits.toolSteps)

  if (policyHard < toolSteps) {
    toolSteps = policyHard
    toolSource = 'policy'
    toolExplicit = policy.toolHardLimit !== undefined
  }

  if (permissions) {
    const stepsExplicit = isExplicitSubbotLimit(permissions, 'maxSteps')
    const callsExplicit = isExplicitSubbotLimit(permissions, 'maxToolCalls')
    const applySteps = !isBackgroundTask || !Number.isFinite(limits.toolSteps) || stepsExplicit
    const applyCalls = !isBackgroundTask || !Number.isFinite(limits.toolSteps) || callsExplicit
    if (applySteps && permissions.maxSteps < toolSteps) {
      toolSteps = permissions.maxSteps
      toolSource = stepsExplicit ? 'subbot_explicit' : 'subbot_default'
      toolExplicit = stepsExplicit
    }
    if (applyCalls && permissions.maxToolCalls < toolSteps) {
      toolSteps = permissions.maxToolCalls
      toolSource = callsExplicit ? 'subbot_explicit' : 'subbot_default'
      toolExplicit = callsExplicit
    }
  }

  let modelCalls = limits.modelCalls
  let modelSource: BudgetSourceTag = Number.isFinite(limits.modelCalls) ? baseSource : 'default'
  let modelExplicit = Number.isFinite(limits.modelCalls)

  if (permissions) {
    const stepsExplicit = isExplicitSubbotLimit(permissions, 'maxSteps')
    const applySubbotModelCap = !isBackgroundTask || !Number.isFinite(limits.modelCalls) || stepsExplicit
    const subbotCap = subbotModelCallAllowance(permissions.maxSteps)
    if (applySubbotModelCap && subbotCap < modelCalls) {
      modelCalls = subbotCap
      modelSource = stepsExplicit ? 'subbot_explicit' : 'subbot_default'
      modelExplicit = stepsExplicit
    }
  }

  let durationMs = limits.durationMs
  let durationSource: BudgetSourceTag = Number.isFinite(limits.durationMs) ? baseSource : 'default'
  let durationExplicit = Number.isFinite(limits.durationMs)

  if (permissions) {
    const durExplicit = isExplicitSubbotLimit(permissions, 'maxDurationMs')
    const applyDur = !isBackgroundTask || !Number.isFinite(limits.durationMs) || durExplicit
    if (applyDur && permissions.maxDurationMs < durationMs) {
      durationMs = permissions.maxDurationMs
      durationSource = durExplicit ? 'subbot_explicit' : 'subbot_default'
      durationExplicit = durExplicit
    }
  }

  return {
    toolSteps,
    modelCalls,
    durationMs,
    sources: {
      toolSteps: toolSource,
      modelCalls: modelSource,
      durationMs: durationSource
    },
    explicitHardLimits: {
      toolSteps: toolExplicit,
      modelCalls: modelExplicit,
      durationMs: durationExplicit
    }
  }
}

export function effectiveSubbotBudget(
  limits: { toolSteps: number; modelCalls: number; durationMs: number; source?: 'task' | 'schedule' | 'goal' },
  policy: { toolHardLimit?: number },
  permissions?: SubbotPermissions | null
) {
  const resolved = resolveEffectiveBudget(limits, policy, permissions)
  return {
    toolSteps: resolved.toolSteps,
    modelCalls: resolved.modelCalls,
    durationMs: resolved.durationMs
  }
}

const SOURCE_LABELS: Record<BudgetSourceTag, string> = {
  task: '任务/会话设置',
  schedule: '定时计划预算',
  goal: '持续目标预算',
  policy: '工作台全局上限',
  subbot_default: '小毛球默认配额',
  subbot_explicit: '小毛球显式硬限',
  default: '系统默认'
}

export function describeBudgetSource(source: BudgetSourceTag): string {
  return SOURCE_LABELS[source] ?? source
}

export function formatBudgetSummary(info: {
  usedSteps: number
  segmentLimit?: number
  hardLimit: number
  usedModelCalls?: number
  maxModelCalls?: number
  elapsedMs?: number
  maxDurationMs?: number
  source: BudgetSourceTag
  reason: string
}): string {
  const parts = [
    `已用步数 ${info.usedSteps}/${info.hardLimit}` + (info.segmentLimit && info.segmentLimit < info.hardLimit ? `（本段 ${info.segmentLimit}）` : '')
  ]
  if (typeof info.usedModelCalls === 'number' && Number.isFinite(info.maxModelCalls)) {
    parts.push(`模型调用 ${info.usedModelCalls}/${info.maxModelCalls}`)
  }
  if (typeof info.elapsedMs === 'number' && Number.isFinite(info.maxDurationMs)) {
    parts.push(`耗时 ${Math.round(info.elapsedMs / 1000)}s/${Math.round(info.maxDurationMs! / 1000)}s`)
  }
  parts.push(`生效来源：${describeBudgetSource(info.source)}`)
  parts.push(`暂停原因：${info.reason}`)
  return parts.join('；')
}
