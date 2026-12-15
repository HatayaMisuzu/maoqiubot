import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { changed, fail, id, inTransaction, must, now, one, required, transaction, unpack } from '../db/primitives.ts'
import { createThread, getThread, message } from '../tasks/index.ts'
import { listDaily } from '../chat/daily.ts'
import type { ChatProvider } from '../chat/provider.ts'
import { uncertainTurnError, waitForTurnOperation } from '../chat/turn-operation.ts'
import type { PluginHost } from '../plugins/host.ts'
import type { PluginEmittedEvent } from '../../contracts/plugin.ts'
import { runDreamingPass } from '../context/dreaming.ts'
import type { NormalizedUsage } from '../context/budget.ts'
import { advanceScheduleTimes, assertValidTimeZone, computeInitialNextRun } from './schedule-time.ts'
import { runConditionChecker, validateConditionCheckerArgs } from './checkers.ts'
import { assertSubbotScopeAllowed, isInternalBotInstance, resolveSubbotModel } from '../subbots/index.ts'
import { BUDGET_PRESETS } from '../chat/subbot-execution.ts'
import type { BudgetPresetId, SpaceDeliveryAuth, WebSearchAuth } from '../chat/principal.ts'
import { networkUrl } from '../plugins/http.ts'
import { assertProjectActive, projectInactive } from '../home/lifecycle.ts'

export function localDateInTimeZone(ms: number, timeZone = 'Asia/Shanghai'): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(ms))
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}`
}

export type ScheduleBudgetConfig = {
  maxStepsPerRun: number
  maxModelCallsPerRun: number
  maxDurationMs: number
  maxRetries: number
  maxRunsTotal: number | null
  maxModelCallsTotal: number | null
  maxTokensTotal: number | null
  maxModelCallsPerDay?: number | null
}

export type ScheduleBudgetUsed = {
  runs: number
  modelCalls: number
  toolSteps: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  unknownUsageCalls: number
}

export type HostAutomationEvent = {
  eventId: string
  type: string
  source: 'host' | string
  projectId: string | null
  taskId?: string | null
  runId?: string | null
  threadId?: string | null
  summary?: string
  data?: Record<string, unknown>
}

export const defaultScheduleBudget: ScheduleBudgetConfig = {
  maxStepsPerRun: 35,
  maxModelCallsPerRun: 30,
  maxDurationMs: 900_000,
  maxRetries: 1,
  maxRunsTotal: null,
  maxModelCallsTotal: 500,
  maxTokensTotal: null,
  maxModelCallsPerDay: null
}

const allowedScheduleBudgetKeys = new Set([
  'maxStepsPerRun', 'maxModelCallsPerRun', 'maxDurationMs', 'maxRetries',
  'maxRunsTotal', 'maxModelCallsTotal', 'maxTokensTotal', 'maxModelCallsPerDay'
])

export const emptyBudgetUsed = (): ScheduleBudgetUsed => ({
  runs: 0,
  modelCalls: 0,
  toolSteps: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  unknownUsageCalls: 0
})

export function hydrateSchedule(row: any) {
  if (!row) return null
  const hydrated = unpack(row, ['actionConfig', 'triggerConfig', 'budgetConfig', 'budgetUsed', 'conditionState', 'authScope'])
  if (hydrated.authScope && typeof hydrated.authScope === 'object' && !hydrated.authScope.approvalOrigin) {
    hydrated.authScope = { ...hydrated.authScope, approvalOrigin: 'legacy' }
  }
  return hydrated
}

function parseBudgetConfig(raw: any, actionKind?: string, presetId?: BudgetPresetId): ScheduleBudgetConfig {
  const b = configObject(raw, '预算配置')
  if (Object.keys(b).some(key => !allowedScheduleBudgetKeys.has(key))) fail('不支持的预算参数')
  const preset = presetId ? BUDGET_PRESETS[presetId] : null
  const nonModelAction = actionKind === 'reminder' || actionKind === 'deterministic' || actionKind === 'goal_wake'
  const defSteps = preset ? preset.maxSteps : defaultScheduleBudget.maxStepsPerRun
  const defModelCalls = preset ? Math.min(100, preset.maxModelCalls) : defaultScheduleBudget.maxModelCallsPerRun
  const defDuration = preset ? preset.maxDurationMs : defaultScheduleBudget.maxDurationMs
  const defTotalModelCalls = nonModelAction ? null : (preset ? preset.maxTotalModelCalls : defaultScheduleBudget.maxModelCallsTotal)
  const int = (v: unknown, def: number, min: number, max: number) => {
    if (v === undefined || v === null || v === '') return def
    return boundedInteger(v, '预算参数', min, max)
  }
  const optInt = (v: unknown, def: number | null, min: number, max: number) => {
    if (v === undefined) return def
    if (v === null || v === '') return null
    return boundedInteger(v, '累计预算上限', min, max)
  }
  return {
    maxStepsPerRun: int(b.maxStepsPerRun, defSteps, 1, 150),
    maxModelCallsPerRun: int(b.maxModelCallsPerRun, defModelCalls, 1, 100),
    maxDurationMs: int(b.maxDurationMs, defDuration, 5000, 3_600_000),
    maxRetries: int(b.maxRetries, defaultScheduleBudget.maxRetries, 0, 5),
    maxRunsTotal: optInt(b.maxRunsTotal, defaultScheduleBudget.maxRunsTotal, 1, 100_000),
    maxModelCallsTotal: optInt(b.maxModelCallsTotal, defTotalModelCalls, 1, 100_000),
    maxTokensTotal: optInt(b.maxTokensTotal, defaultScheduleBudget.maxTokensTotal, 100, 100_000_000),
    maxModelCallsPerDay: optInt(b.maxModelCallsPerDay, null, 1, 50_000)
  }
}

export function isScheduleBudgetExceeded(config: ScheduleBudgetConfig, used: ScheduleBudgetUsed): string | null {
  if (config.maxRunsTotal != null && used.runs >= config.maxRunsTotal) {
    return `已达到总执行次数上限（${used.runs}/${config.maxRunsTotal}）`
  }
  if (config.maxModelCallsTotal != null && used.modelCalls >= config.maxModelCallsTotal) {
    return `已达到累计模型调用上限（${used.modelCalls}/${config.maxModelCallsTotal}）`
  }
  if (config.maxTokensTotal != null) {
    if (used.totalTokens >= config.maxTokensTotal) {
      return `已达到累计令牌上限（${used.totalTokens}/${config.maxTokensTotal}）`
    }
    // Conservative guard when provider does not report token usage: pause after conservative call estimate rather than pretending usage is 0
    if (used.unknownUsageCalls > 0 && used.unknownUsageCalls * 2000 + used.totalTokens >= config.maxTokensTotal) {
      return `存在 ${used.unknownUsageCalls} 次未报告用量的调用，按保守上限已触及令牌限额`
    }
  }
  return null
}

export function recordScheduleUsage(
  db: DatabaseSync,
  scheduleId: string,
  delta: { runs?: number; modelCalls?: number; toolSteps?: number; usage?: NormalizedUsage | null; unknownUsageCalls?: number },
  { applyBudgetState = true }: { applyBudgetState?: boolean } = {}
) {
  const row = one(db, 'SELECT budgetConfig, budgetUsed, state FROM automation_schedules WHERE id=?', scheduleId)
  if (!row) return
  const config: ScheduleBudgetConfig = { ...defaultScheduleBudget, ...JSON.parse(String(row.budgetConfig || '{}')) }
  const used: ScheduleBudgetUsed = { ...emptyBudgetUsed(), ...JSON.parse(String(row.budgetUsed || '{}')) }
  used.runs += delta.runs ?? 0
  used.modelCalls += delta.modelCalls ?? 0
  used.toolSteps += delta.toolSteps ?? 0
  if (delta.usage?.reported) {
    used.inputTokens += delta.usage.inputTokens ?? 0
    used.outputTokens += delta.usage.outputTokens ?? 0
    used.totalTokens += delta.usage.totalTokens ?? ((delta.usage.inputTokens ?? 0) + (delta.usage.outputTokens ?? 0))
  }
  // Call-level accounting preserves unknown calls even when another call in
  // the same run did report usage.
  const partialUsage = delta.usage?.reported && (delta.usage.inputTokens == null || delta.usage.outputTokens == null || delta.usage.totalTokens == null)
  used.unknownUsageCalls += delta.unknownUsageCalls ?? ((partialUsage || !delta.usage?.reported) && (delta.modelCalls ?? 0) > 0
    ? delta.modelCalls ?? 1 : 0)
  if (!applyBudgetState) {
    db.prepare('UPDATE automation_schedules SET budgetUsed=? WHERE id=?').run(JSON.stringify(used), scheduleId)
    return
  }
  const exceeded = isScheduleBudgetExceeded(config, used)
  const nextState = exceeded && row.state === 'active' ? 'budget_paused' : row.state
  db.prepare(`
    UPDATE automation_schedules
    SET budgetUsed=?, state=?, lastError=COALESCE(?, lastError), updatedAt=?
    WHERE id=?
  `).run(JSON.stringify(used), nextState, exceeded, now(), scheduleId)
  if (exceeded && nextState === 'budget_paused') {
    changed(db, 'automation', { scheduleId, action: 'budget_paused', reason: exceeded })
  }
}

const triggerFields = {
  once: ['runAt'],
  cron: ['cron'],
  interval: ['intervalMs', 'intervalMode', 'startAt'],
  condition: ['checkerId', 'args', 'intervalMs', 'edgeTriggered', 'startAt'],
  event: ['eventTypes', 'adapterId', 'eventFilter']
} as const
type TriggerKind = keyof typeof triggerFields

function configObject(value: unknown, label: string): Record<string, any> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}须为对象`)
  return value as Record<string, any>
}

function enumValue<const T extends string>(value: unknown, choices: readonly T[], error: string): T {
  return choices.find(choice => choice === value) ?? fail(error)
}

function boundedInteger(value: unknown, label: string, min: number, max: number): number {
  const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN
  if (!Number.isSafeInteger(n) || n < min || n > max) fail(`${label}须为 ${min} 到 ${max} 的整数`)
  return n
}

function validateTriggerConfig(triggerKind: TriggerKind, raw: unknown, projectId: string | null) {
  const cfg = configObject(raw, '触发配置')
  const keys: readonly string[] = triggerFields[triggerKind]
  if (Object.keys(cfg).some(key => !keys.includes(key))) fail('触发配置字段与触发类型不匹配')
  if (triggerKind === 'interval' && cfg.intervalMode !== undefined) {
    enumValue(cfg.intervalMode, ['fixed', 'after_complete'], '间隔执行方式无效')
  }
  if (triggerKind === 'condition') {
    required(cfg.checkerId, '条件检查器 checkerId')
    const checkerArgs = configObject(cfg.args, '条件参数')
    const validated = validateConditionCheckerArgs(String(cfg.checkerId), checkerArgs)
    if (!validated.ok) fail(validated.error)
    if (cfg.edgeTriggered !== undefined && typeof cfg.edgeTriggered !== 'boolean') fail('条件边沿触发选项须为布尔值')
  }
  if (triggerKind === 'event') {
    if (!Array.isArray(cfg.eventTypes) || !cfg.eventTypes.length || cfg.eventTypes.length > 10 || !cfg.eventTypes.every((t: unknown) => typeof t === 'string' && t.trim().length > 0)) {
      fail('事件触发须指定 1 到 10 个事件类型')
    }
    if (cfg.adapterId !== undefined) required(cfg.adapterId, '事件适配器 adapterId')
    const filter = configObject(cfg.eventFilter, '事件筛选器')
    for (const [key, value] of Object.entries(filter)) {
      if (!['projectId', 'taskId', 'runId'].includes(key)) fail('事件筛选字段无效')
      required(value, '事件筛选 ID')
    }
    if (filter.projectId !== undefined && projectId !== filter.projectId) fail('事件筛选项目不在当前授权范围内', 403)
    return { ...cfg, eventTypes: cfg.eventTypes.map((type: string) => type.trim()) }
  }
  return cfg
}

function scheduleSettings(b: any, projectId: string | null) {
  const actionKind = enumValue(b.actionKind, ['reminder', 'deterministic', 'agent_turn', 'goal_wake', 'dreaming'], '不支持的执行类型')
  const actionConfig = configObject(b.actionConfig, '执行配置')
  if (actionKind === 'goal_wake') required(actionConfig.goalId, '关联目标 goalId')
  if (actionKind === 'deterministic' && actionConfig.message !== undefined) required(actionConfig.message, '系统通知内容')
  const actionFields = actionKind === 'goal_wake' ? ['goalId'] : actionKind === 'deterministic' ? ['message'] : []
  if (Object.keys(actionConfig).some(key => !actionFields.includes(key))) fail('执行配置字段与执行类型不匹配')
  const triggerKind = enumValue<TriggerKind>(b.triggerKind, ['once', 'cron', 'interval', 'condition', 'event'], '不支持的触发类型')
  const presetId = b.budgetPreset !== undefined ? enumValue<BudgetPresetId>(b.budgetPreset, ['quick', 'standard', 'complex'], '预算预设无效') : undefined
  return {
    actionKind, actionConfig, triggerKind,
    triggerConfig: validateTriggerConfig(triggerKind, b.triggerConfig, projectId),
    timezone: assertValidTimeZone(b.timezone),
    misfirePolicy: enumValue(b.misfirePolicy, ['skip', 'coalesce', 'catch_up'], '错过策略无效'),
    maxCatchUp: boundedInteger(b.maxCatchUp, '补跑上限', 1, 10),
    overlapPolicy: enumValue(b.overlapPolicy, ['skip', 'coalesce', 'queue'], '并发重叠策略无效'),
    maxQueued: boundedInteger(b.maxQueued, '排队上限', 1, 5),
    notifyPolicy: enumValue(b.notifyPolicy, ['always', 'on_complete', 'on_change', 'on_error', 'silent'], '通知策略无效'),
    budgetConfig: parseBudgetConfig(b.budgetConfig, actionKind, presetId)
  }
}

function validateScheduleExecutor(
  db: DatabaseSync,
  dir: string | undefined,
  executorBotId: string,
  projectId: string | null,
  plugins?: PluginHost,
  actionKind?: string
) {
  if (executorBotId === 'main') return 'main'
  if (actionKind === 'dreaming') fail('后台记忆整理计划须由毛球主 Bot 执行', 403)
  const sub = assertSubbotScopeAllowed(db, executorBotId, projectId, true)
  if (dir) {
    const resolved = resolveSubbotModel(dir, sub, plugins)
    if (!resolved.available) fail(`小毛球「${sub.displayName}」当前模型不可用：${resolved.reason ?? '模型配置无效'}`, 409)
  }
  return sub.id
}

function validatedWorkThread(db: DatabaseSync, value: unknown, projectId: string | null, executorBotId = 'main'): string {
  const thread = getThread(db, required(value, '工作会话 ID'))
  if (thread.instanceId !== executorBotId || thread.projectId !== projectId || !['active', 'archived'].includes(String(thread.state))) {
    fail('指定工作会话不在当前范围内', 403)
  }
  return String(thread.id)
}

function parseSpaceDelivery(db: DatabaseSync, raw: unknown, projectId: string | null): SpaceDeliveryAuth | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const cfg = configObject(raw, '空间交付配置 spaceDelivery')
  if (!projectId) fail('空间交付计划必须归属一个具体项目', 403)
  const targetProjectId = cfg.projectId === undefined ? projectId : required(cfg.projectId, 'spaceDelivery.projectId')
  if (targetProjectId !== projectId) fail('空间交付配置不能跨项目授权', 403)
  const projectRow = one(db, 'SELECT id, space_id FROM projects WHERE id=?', projectId)
  if (!projectRow?.space_id) fail('项目默认空间不存在', 404)
  const spaceId = cfg.spaceId === undefined ? String(projectRow.space_id) : required(cfg.spaceId, 'spaceDelivery.spaceId')
  if (spaceId !== String(projectRow.space_id)) fail('空间交付配置必须指向当前项目默认空间', 403)
  const collectionId = required(cfg.collectionId, 'spaceDelivery.collectionId')
  if (!one(db, 'SELECT 1 FROM space_collections WHERE id=? AND space_id=?', collectionId, spaceId)) {
    fail('目标集合不在当前项目空间内', 403)
  }
  let issueCollectionId: string | null = null
  if (cfg.issueCollectionId !== undefined && cfg.issueCollectionId !== null && cfg.issueCollectionId !== '') {
    issueCollectionId = required(cfg.issueCollectionId, 'spaceDelivery.issueCollectionId')
    if (!one(db, 'SELECT 1 FROM space_collections WHERE id=? AND space_id=?', issueCollectionId, spaceId)) {
      fail('本期记录集合不在当前项目空间内', 403)
    }
  }
  const cleanFieldList = (val: unknown, label: string): string[] | undefined => {
    if (val === undefined || val === null) return undefined
    if (!Array.isArray(val) || val.length > 40 || !val.every(x => typeof x === 'string' && x.trim().length > 0 && x.trim().length <= 80)) {
      fail(`${label}须为至多 40 个字段 ID`)
    }
    return [...new Set(val.map((x: string) => x.trim()))]
  }
  const allowedFields = cleanFieldList(cfg.allowedFields, 'spaceDelivery.allowedFields')
  const protectedFields = cleanFieldList(cfg.protectedFields, 'spaceDelivery.protectedFields')
    ?? ['favorite', 'hidden', 'userNote', 'notes']
  return {
    projectId,
    spaceId,
    collectionId,
    ...(issueCollectionId ? { issueCollectionId } : {}),
    ...(allowedFields ? { allowedFields } : {}),
    protectedFields,
    requireDeliveryCheck: cfg.requireDeliveryCheck !== false,
    ...(typeof cfg.issueDateField === 'string' && cfg.issueDateField.trim() ? { issueDateField: cfg.issueDateField.trim() } : {}),
    ...(typeof cfg.entriesRefField === 'string' && cfg.entriesRefField.trim() ? { entriesRefField: cfg.entriesRefField.trim() } : {})
  }
}

function parseWebSearch(raw: unknown): WebSearchAuth | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const cfg = configObject(raw, '公开搜索授权 webSearch')
  const enabled = cfg.enabled !== false
  const topic = enabled ? required(cfg.topic, 'webSearch.topic').slice(0, 400) : String(cfg.topic ?? '').trim().slice(0, 400)
  let allowedDomains: string[] | undefined
  if (cfg.allowedDomains !== undefined && cfg.allowedDomains !== null) {
    if (!Array.isArray(cfg.allowedDomains) || cfg.allowedDomains.length > 20 || !cfg.allowedDomains.every(d => typeof d === 'string' && /^[a-zA-Z0-9.-]{3,120}$/.test(d.trim()))) {
      fail('webSearch.allowedDomains 须为至多 20 个合法域名')
    }
    allowedDomains = [...new Set(cfg.allowedDomains.map((d: string) => d.trim().toLowerCase()))]
  }
  let seedUrls: string[] | undefined
  if (cfg.seedUrls !== undefined && cfg.seedUrls !== null) {
    if (!Array.isArray(cfg.seedUrls) || cfg.seedUrls.length > 20) fail('webSearch.seedUrls 最多 20 个公开网址')
    seedUrls = [...new Set(cfg.seedUrls.map((u: unknown) => {
      const s = required(u, 'webSearch.seedUrl')
      return networkUrl(s, 'public').href
    }))]
  }
  return {
    enabled,
    topic,
    ...(allowedDomains?.length ? { allowedDomains } : {}),
    ...(seedUrls?.length ? { seedUrls } : {})
  }
}

function scheduleAuthorization(db: DatabaseSync, b: any, projectId: string | null) {
  const scope: {
    allowDelegate?: boolean
    allowedTools?: string[]
    modelId?: string
    expiresAt?: string | null
    spaceDelivery?: SpaceDeliveryAuth | null
    webSearch?: WebSearchAuth | null
  } = {}
  if (b.allowDelegate !== undefined) {
    if (typeof b.allowDelegate !== 'boolean') fail('允许委派选项须为布尔值')
    scope.allowDelegate = b.allowDelegate
  }
  if (b.allowedTools !== undefined) {
    if (b.allowedTools === null) {
      scope.allowedTools = undefined
    } else {
      if (!Array.isArray(b.allowedTools) || b.allowedTools.length > 40 || !b.allowedTools.every((tool: unknown) => typeof tool === 'string' && tool.trim())) {
        fail('允许工具须为至多 40 个工具名称')
      }
      scope.allowedTools = b.allowedTools.map((tool: string) => tool.trim())
    }
  }
  if (b.modelId !== undefined) {
    scope.modelId = b.modelId == null || b.modelId === '' ? undefined : required(b.modelId, '授权模型 ID')
  }
  if (b.expiresAt !== undefined) {
    if (b.expiresAt == null || b.expiresAt === '') {
      scope.expiresAt = null
    } else {
      const parsed = Date.parse(String(b.expiresAt))
      if (!Number.isFinite(parsed)) fail('计划授权有效期 expiresAt 须为合法时间戳')
      scope.expiresAt = new Date(parsed).toISOString()
    }
  }
  const spaceDelivery = parseSpaceDelivery(db, b.spaceDelivery, projectId)
  if (spaceDelivery !== undefined) scope.spaceDelivery = spaceDelivery
  const webSearch = parseWebSearch(b.webSearch)
  if (webSearch !== undefined) scope.webSearch = webSearch
  return scope
}

export function classifyScheduleChange(current: any, next: {
  actionKind: string
  triggerKind: string
  triggerConfig: any
  executorBotId: string
  budgetConfig: ScheduleBudgetConfig
  authScope: any
}): { expanded: boolean; reasons: string[] } {
  const reasons: string[] = []
  const prevAuth = current.authScope ?? {}
  const nextAuth = next.authScope ?? {}
  if (nextAuth.allowDelegate === true && prevAuth.allowDelegate !== true) reasons.push('开启自动委派权限')
  if (current.actionKind !== 'agent_turn' && next.actionKind === 'agent_turn') reasons.push('升级为模型自主执行')
  if (String(current.executorBotId || 'main') !== String(next.executorBotId || 'main')) reasons.push('变更执行主体 Bot')
  if ((nextAuth.modelId ?? null) !== (prevAuth.modelId ?? null) && nextAuth.modelId) reasons.push('变更授权模型')
  const prevTools = Array.isArray(prevAuth.allowedTools) ? new Set<string>(prevAuth.allowedTools) : null
  const nextTools = Array.isArray(nextAuth.allowedTools) ? nextAuth.allowedTools : null
  if (prevTools && !nextTools) reasons.push('放宽工具白名单限制')
  else if (prevTools && nextTools && nextTools.some((t: string) => !prevTools.has(t))) reasons.push('新增允许工具')
  else if (!prevTools && nextTools?.some((t: string) => t.includes('__') && !t.startsWith('web__'))) reasons.push('将外部扩展加入后台计划')

  const curB = current.budgetConfig ?? {}
  const nxtB = next.budgetConfig ?? {}
  const raised = (a: number | null | undefined, b: number | null | undefined) => {
    if (a == null && b == null) return false
    if (a != null && b == null) return true // removing an explicit cap is expansion
    if (a == null && b != null) return false // adding a cap is narrowing
    return Number(b) > Number(a)
  }
  if (raised(curB.maxRunsTotal, nxtB.maxRunsTotal)) reasons.push('提高总运行次数上限')
  if (raised(curB.maxModelCallsTotal, nxtB.maxModelCallsTotal)) reasons.push('提高累计模型调用上限')
  if (raised(curB.maxTokensTotal, nxtB.maxTokensTotal)) reasons.push('提高累计令牌上限')
  if (raised(curB.maxModelCallsPerDay, nxtB.maxModelCallsPerDay)) reasons.push('提高日模型调用上限')
  if (Number(nxtB.maxStepsPerRun ?? 0) > Number(curB.maxStepsPerRun ?? 0)) reasons.push('提高单次工具步数上限')
  if (Number(nxtB.maxModelCallsPerRun ?? 0) > Number(curB.maxModelCallsPerRun ?? 0)) reasons.push('提高单次模型调用上限')
  if (Number(nxtB.maxDurationMs ?? 0) > Number(curB.maxDurationMs ?? 0)) reasons.push('提高单次执行时长上限')

  if (current.triggerKind === 'once' && ['interval', 'cron', 'condition', 'event'].includes(next.triggerKind)) {
    reasons.push('由单次任务升级为周期/监听计划')
  } else if (current.triggerKind === 'interval' && next.triggerKind === 'interval') {
    const prevInt = Number(current.triggerConfig?.intervalMs ?? 0)
    const nextInt = Number(next.triggerConfig?.intervalMs ?? 0)
    if (prevInt > 0 && nextInt > 0 && nextInt < prevInt * 0.8) reasons.push('显著提高触发频率')
  }

  if (prevAuth.expiresAt && (!nextAuth.expiresAt || Date.parse(nextAuth.expiresAt) > Date.parse(prevAuth.expiresAt))) {
    reasons.push('延长计划授权有效期')
  }

  const prevSpace = prevAuth.spaceDelivery ?? null
  const nextSpace = nextAuth.spaceDelivery ?? null
  if (!prevSpace && nextSpace) {
    reasons.push('开启空间集合写入权限')
  } else if (prevSpace && nextSpace) {
    if (prevSpace.collectionId !== nextSpace.collectionId || (nextSpace.issueCollectionId ?? null) !== (prevSpace.issueCollectionId ?? null)) {
      reasons.push('变更空间目标写入集合')
    }
    const prevFields = Array.isArray(prevSpace.allowedFields) ? new Set<string>(prevSpace.allowedFields) : null
    const nextFields = Array.isArray(nextSpace.allowedFields) ? nextSpace.allowedFields : null
    if (prevFields && (!nextFields || nextFields.some((f: string) => !prevFields.has(f)))) {
      reasons.push('扩大空间集合可写字段')
    }
  }

  const prevWeb = prevAuth.webSearch ?? null
  const nextWeb = nextAuth.webSearch ?? null
  if ((!prevWeb || !prevWeb.enabled) && nextWeb?.enabled) {
    reasons.push('开启后台公开网页检索权限')
  } else if (prevWeb?.enabled && nextWeb?.enabled) {
    const prevDomains = Array.isArray(prevWeb.allowedDomains) && prevWeb.allowedDomains.length ? new Set<string>(prevWeb.allowedDomains) : null
    const nextDomains = Array.isArray(nextWeb.allowedDomains) && nextWeb.allowedDomains.length ? nextWeb.allowedDomains : null
    if (prevDomains && (!nextDomains || nextDomains.some((d: string) => !prevDomains.has(d)))) {
      reasons.push('放宽公开网页检索域名范围')
    }
    const prevSeeds = new Set<string>(Array.isArray(prevWeb.seedUrls) ? prevWeb.seedUrls : [])
    const nextSeeds = Array.isArray(nextWeb.seedUrls) ? nextWeb.seedUrls : []
    if (nextSeeds.some((u: string) => !prevSeeds.has(u))) {
      reasons.push('新增后台直接读取网页来源')
    }
  }
  return { expanded: reasons.length > 0, reasons }
}

export function ensureAutomationWorkThread(db: DatabaseSync, dir: string, schedule: any): string {
  const executorBotId = String(schedule.executorBotId || 'main')
  if (schedule.workThreadId) {
    const existing = one(db, "SELECT id FROM threads WHERE id=? AND instanceId=? AND projectId IS ? AND state IN ('active','archived')", schedule.workThreadId, executorBotId, schedule.projectId)
    if (existing) return String(existing.id)
  }
  const thread = createThread(db, dir, {
    instanceId: executorBotId,
    projectId: schedule.projectId ?? null,
    title: '自动任务 · ' + String(schedule.name).slice(0, 60),
    source: 'local'
  })
  db.prepare('UPDATE automation_schedules SET workThreadId=?, updatedAt=? WHERE id=?').run(thread.id, now(), schedule.id)
  return thread.id
}

function acceptanceGoal(db: DatabaseSync, goalId: string, projectId: string | null) {
  const goal = one(db, 'SELECT status, projectId FROM goals WHERE id=?', goalId)
  if (!goal) fail('前置验收目标不存在', 404)
  if (goal.projectId !== projectId) fail('前置验收目标必须属于同一范围', 403)
  return goal
}

export function assertScheduleAcceptance(db: DatabaseSync, authScope: any, projectId: string | null) {
  const goalId = authScope?.deferUntilGoalAccepted
  if (goalId && acceptanceGoal(db, goalId, projectId).status !== 'completed') {
    fail('自动计划正在等待前置目标通过验收', 409)
  }
}

export function createSchedule(db: DatabaseSync, dir: string, b: any, opts: { nowMs?: number; actor?: 'user' | 'system'; internalGoalWake?: boolean; plugins?: PluginHost } = {}) {
  if (opts.actor === 'system') fail('自动任务执行中不能擅自创建新的周期计划', 403)
  if (b.actionKind === 'goal_wake' && !opts.internalGoalWake) fail('目标唤醒计划须从持续目标创建', 403)
  const nowMs = opts.nowMs ?? Date.now()
  const name = required(b.name, '计划名称').slice(0, 120)
  const originThread = getThread(db, required(b.originThreadId, 'originThreadId'))
  if (!isInternalBotInstance(db, String(originThread.instanceId))) fail('自动任务来源会话须为毛球或小毛球会话')
  const projectId = b.projectId === undefined ? (originThread.projectId ?? null) : b.projectId == null || b.projectId === '' ? null : required(b.projectId, '项目 ID')
  if (projectId && !one(db, 'SELECT 1 FROM projects WHERE id=?', projectId)) fail('项目不存在', 404)
  if (originThread.projectId && projectId !== originThread.projectId) fail('自动任务所属项目与来源话题不匹配', 403)
  assertProjectActive(db, projectId)

  const instruction = required(b.instruction ?? b.body ?? name, '任务内容').slice(0, 4000)
  const { actionKind, actionConfig, triggerKind, triggerConfig, timezone, misfirePolicy, maxCatchUp,
    overlapPolicy, maxQueued, notifyPolicy, budgetConfig } = scheduleSettings({
    actionKind: 'agent_turn', triggerKind: 'once', timezone: 'Asia/Shanghai', misfirePolicy: 'coalesce',
    maxCatchUp: 1, overlapPolicy: 'skip', maxQueued: 1, notifyPolicy: 'on_change', ...b
  }, projectId)
  const requestedExecutor = b.executorBotId === undefined || b.executorBotId === null || b.executorBotId === ''
    ? String(originThread.instanceId || 'main')
    : required(b.executorBotId, '执行 Bot ID')
  const executorBotId = validateScheduleExecutor(db, dir, requestedExecutor, projectId, opts.plugins, actionKind)

  const nextRunAt = computeInitialNextRun(triggerKind, triggerConfig, timezone, nowMs, b.allowPastOnce === true)
  const authorization = scheduleAuthorization(db, b, projectId)
  const sourceMessageId = b.sourceMessageId == null ? null : required(b.sourceMessageId, '来源消息 ID')
  if (sourceMessageId) {
    const srcMsg = one(db, "SELECT id FROM messages WHERE id=? AND threadId=? AND role='user'", sourceMessageId, originThread.id)
    if (!srcMsg) fail('来源消息不存在或非本会话用户消息，不能冒充用户批准记录', 403)
  }
  const approvalOrigin = opts.internalGoalWake
    ? 'internal_goal_wake'
    : sourceMessageId
      ? 'approved_chat_tool'
      : 'user_direct'
  const scheduleId = id()
  const created = new Date(nowMs).toISOString()
  const deferUntilGoalAccepted = b.deferUntilGoalAccepted == null
    ? null : required(b.deferUntilGoalAccepted, '前置验收目标')
  const waitingForAcceptance = !!deferUntilGoalAccepted &&
    acceptanceGoal(db, deferUntilGoalAccepted, projectId).status !== 'completed'
  const authScope = {
    actor: 'user',
    approvalOrigin,
    authVersion: 1,
    grantedAt: created,
    projectId,
    executorBotId,
    actionKind,
    triggerKind,
    allowDelegate: false,
    expiresAt: null as string | null,
    ...(deferUntilGoalAccepted ? { deferUntilGoalAccepted } : {}),
    ...(waitingForAcceptance && b.paused !== true ? { awaitingGoalAcceptance: true } : {}),
    ...authorization,
    hardLimits: budgetConfig
  }
  const initialState = b.paused === true || waitingForAcceptance ||
    (b.deferSchedule === true && !deferUntilGoalAccepted) ? 'paused' : 'active'

  return inTransaction(db, () => {
    let workThreadId: string | null = null
    if (b.workThreadId != null) {
      if (actionKind !== 'agent_turn' && actionKind !== 'goal_wake') fail('当前执行类型不使用工作会话')
      workThreadId = validatedWorkThread(db, b.workThreadId, projectId, executorBotId)
    } else if (actionKind === 'agent_turn') {
      workThreadId = createThread(db, dir, {
        instanceId: executorBotId, projectId,
        title: '自动任务 · ' + name.slice(0, 60), source: 'local'
      }).id
    }
    db.prepare(`
      INSERT INTO automation_schedules(
        id, revision, name, projectId, originThreadId, workThreadId, sourceMessageId, executorBotId,
        actionKind, instruction, actionConfig, triggerKind, triggerConfig, timezone,
        nextRunAt, lastRunAt, lastOutcome, lastError, state, misfirePolicy, maxCatchUp,
        overlapPolicy, maxQueued, notifyPolicy, budgetConfig, budgetUsed, conditionState,
        authScope, createdAt, updatedAt
      ) VALUES(?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      scheduleId, name, projectId, originThread.id, workThreadId, sourceMessageId, executorBotId,
      actionKind, instruction, JSON.stringify(actionConfig), triggerKind, JSON.stringify(triggerConfig), timezone,
      nextRunAt, initialState, misfirePolicy, maxCatchUp, overlapPolicy, maxQueued, notifyPolicy,
      JSON.stringify(budgetConfig), JSON.stringify(emptyBudgetUsed()), JSON.stringify({}),
      JSON.stringify(authScope), created, created
    )
    changed(db, 'automation', { scheduleId, action: 'created', projectId, executorBotId })
    return getSchedule(db, scheduleId)
  })
}

export function activateDeferredSchedulesForGoal(db: DatabaseSync, goalId: string, nowMs: number, opts?: { dir?: string; plugins?: PluginHost }): string[] {
  const rows = db.prepare(`
    SELECT id, revision FROM automation_schedules
    WHERE state='paused' AND json_extract(authScope,'$.deferUntilGoalAccepted')=?
      AND json_extract(authScope,'$.awaitingGoalAcceptance')=1
  `).all(goalId) as { id: string; revision: number }[]
  const activated: string[] = []
  for (const row of rows) {
    try {
      resumeSchedule(db, row.id, row.revision, nowMs, opts)
      activated.push(String(row.id))
    } catch (error) {
      // An invalid schedule cannot undo the independently verified acceptance.
      const reason = error instanceof Error ? error.message : String(error)
      db.prepare("UPDATE automation_schedules SET lastError=?, updatedAt=? WHERE id=? AND revision=? AND state='paused'")
        .run(`前置验收已完成，计划未能启用：${reason}`, new Date(nowMs).toISOString(), row.id, row.revision)
      changed(db, 'automation', { scheduleId: row.id, action: 'deferred_activation_blocked' })
    }
  }
  return activated
}

export function getSchedule(db: DatabaseSync, scheduleId: string) {
  const row = must(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId)
  const schedule = hydrateSchedule(row)
  const activeOccurrences = db.prepare(`
    SELECT id, status, plannedAt, startedAt, chatJobId, taskId, runId
    FROM automation_occurrences WHERE scheduleId=? AND status IN ('queued','running','awaiting_approval')
    ORDER BY createdAt DESC LIMIT 10
  `).all(scheduleId)
  return { ...schedule, activeOccurrences }
}

export function listSchedules(db: DatabaseSync, filter: { projectId?: string | null; hasProjectFilter?: boolean; state?: string; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 100))
  const rows = db.prepare(`
    SELECT s.*,
      (SELECT count(*) FROM automation_occurrences o WHERE o.scheduleId=s.id AND o.status IN ('queued','running','awaiting_approval')) AS activeCount
    FROM automation_schedules s
    WHERE (?=0 OR s.projectId IS ?)
      AND (? IS NULL OR s.state=?)
    ORDER BY (s.state='active') DESC, s.nextRunAt IS NULL, s.nextRunAt ASC, s.updatedAt DESC
    LIMIT ?
  `).all(
    Number(filter.hasProjectFilter === true), filter.projectId ?? null,
    filter.state ?? null, filter.state ?? null,
    limit
  )
  return rows.map(hydrateSchedule)
}

export function updateSchedule(db: DatabaseSync, scheduleId: string, b: any, opts: { nowMs?: number; dir?: string; plugins?: PluginHost } = {}) {
  const current = hydrateSchedule(must(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId))
  assertProjectActive(db, current.projectId)
  if (b.expectedRevision !== undefined && Number(b.expectedRevision) !== Number(current.revision)) {
    fail('自动任务已被更新，请刷新最新版本后重试', 409)
  }
  const nowMs = opts.nowMs ?? Date.now()
  const name = b.name !== undefined ? required(b.name, '计划名称').slice(0, 120) : current.name
  const instruction = b.instruction !== undefined ? required(b.instruction, '任务内容').slice(0, 4000) : current.instruction
  if ((b.projectId !== undefined && b.projectId !== current.projectId) ||
      (b.originThreadId !== undefined && b.originThreadId !== current.originThreadId)) {
    fail('不能修改计划的所属项目或来源会话', 403)
  }
  const editsActionKind = b.actionKind !== undefined && b.actionKind !== current.actionKind
  const editsTriggerKind = b.triggerKind !== undefined && b.triggerKind !== current.triggerKind
  if (editsTriggerKind && b.triggerConfig === undefined) fail('更换触发类型时须提供对应触发配置')
  if (editsActionKind && (current.actionKind === 'goal_wake' || b.actionKind === 'goal_wake')) fail('不能更改目标唤醒计划的执行类型', 403)

  const settings = scheduleSettings({ ...current, ...b,
    actionConfig: b.actionConfig === undefined ? (editsActionKind ? {} : current.actionConfig) : b.actionConfig,
    budgetConfig: { ...current.budgetConfig, ...configObject(b.budgetConfig, '预算配置') }
  }, current.projectId)
  const { actionKind, actionConfig, triggerKind, triggerConfig, timezone, misfirePolicy, maxCatchUp,
    overlapPolicy, maxQueued, notifyPolicy, budgetConfig } = settings
  const currentExecutor = String(current.executorBotId || 'main')
  const executorBotId = b.executorBotId !== undefined
    ? validateScheduleExecutor(db, opts.dir, required(b.executorBotId, '执行 Bot ID'), current.projectId, opts.plugins, actionKind)
    : currentExecutor
  const editsExecutor = executorBotId !== currentExecutor
  if (editsExecutor && actionKind === 'goal_wake') fail('不能更改目标唤醒计划的执行 Bot', 403)
  const dependency = b.deferUntilGoalAccepted === undefined ? null : required(b.deferUntilGoalAccepted, '前置验收目标')
  if (dependency && dependency !== current.authScope?.deferUntilGoalAccepted &&
      (current.state !== 'paused' || current.authScope?.deferUntilGoalAccepted || actionKind === 'goal_wake')) {
    fail('只可为已暂停且尚未绑定的计划关联首次验收', 409)
  }
  const binding = dependency && !current.authScope?.deferUntilGoalAccepted
    ? { deferUntilGoalAccepted: dependency, awaitingGoalAcceptance: acceptanceGoal(db, dependency, current.projectId).status !== 'completed' }
    : {}
  const baseAuthScope = {
    ...current.authScope,
    ...scheduleAuthorization(db, b, current.projectId),
    ...binding,
    executorBotId,
    actionKind,
    triggerKind,
    hardLimits: budgetConfig
  }
  const changeClass = classifyScheduleChange(current, {
    actionKind, triggerKind, triggerConfig, executorBotId, budgetConfig, authScope: baseAuthScope
  })
  const authScope = changeClass.expanded
    ? {
        ...baseAuthScope,
        authVersion: Number(current.authScope?.authVersion ?? 1) + 1,
        grantedAt: new Date(nowMs).toISOString(),
        lastChangeKind: 'expanded',
        lastChangeReasons: changeClass.reasons
      }
    : {
        ...baseAuthScope,
        lastChangeKind: 'narrowed_or_cosmetic',
        lastChangeReasons: []
      }

  let workThreadId = editsActionKind || editsExecutor ? null : current.workThreadId
  if (b.workThreadId !== undefined) {
    if (b.workThreadId != null && actionKind !== 'agent_turn' && actionKind !== 'goal_wake') fail('当前执行类型不使用工作会话')
    workThreadId = b.workThreadId == null ? null : validatedWorkThread(db, b.workThreadId, current.projectId, executorBotId)
  }
  if (actionKind === 'goal_wake' && (!isDeepStrictEqual(actionConfig, current.actionConfig) || workThreadId !== current.workThreadId)) {
    fail('不能更改目标唤醒计划的关联目标或工作会话', 403)
  }

  const settingsChanged = Object.entries(settings).some(([key, value]) => !isDeepStrictEqual(current[key], value))
  if (!settingsChanged && !editsExecutor && name === current.name && instruction === current.instruction && workThreadId === current.workThreadId && isDeepStrictEqual(authScope, current.authScope)) {
    return getSchedule(db, scheduleId)
  }

  const triggerChanged = editsTriggerKind || timezone !== current.timezone || !isDeepStrictEqual(triggerConfig, current.triggerConfig)
  const computedRunAt = computeInitialNextRun(triggerKind, triggerConfig, timezone, nowMs, !triggerChanged || b.allowPastOnce === true)

  let nextState = current.state
  if (current.state === 'budget_paused' && b.budgetConfig !== undefined && !isScheduleBudgetExceeded(budgetConfig, current.budgetUsed)) {
    assertScheduleAcceptance(db, authScope, current.projectId)
    nextState = 'active'
  }
  const terminal = ['completed', 'cancelled'].includes(nextState)
  const rearmInterval = nextState === 'active' && !current.nextRunAt && triggerKind === 'interval'
  const nextRunAt = terminal ? null : (triggerChanged || rearmInterval) ? computedRunAt : current.nextRunAt
  const at = new Date(nowMs).toISOString()

  return inTransaction(db, () => {
    if (actionKind === 'agent_turn' && !workThreadId) {
      workThreadId = createThread(db, opts.dir ?? '', {
        instanceId: executorBotId, projectId: current.projectId,
        title: '自动任务 · ' + name.slice(0, 60), source: 'local'
      }).id
    }
    db.prepare(`
      UPDATE automation_schedules
      SET revision=revision+1, name=?, instruction=?, executorBotId=?, actionKind=?, workThreadId=?, actionConfig=?, triggerKind=?, triggerConfig=?,
          timezone=?, nextRunAt=?, misfirePolicy=?, maxCatchUp=?, overlapPolicy=?, maxQueued=?, notifyPolicy=?,
          budgetConfig=?, conditionState=?, authScope=?, state=?, updatedAt=?
      WHERE id=?
    `).run(
      name, instruction, executorBotId, actionKind, workThreadId, JSON.stringify(actionConfig), triggerKind, JSON.stringify(triggerConfig),
      timezone, nextRunAt, misfirePolicy, maxCatchUp, overlapPolicy, maxQueued, notifyPolicy, JSON.stringify(budgetConfig),
      JSON.stringify(triggerChanged ? {} : current.conditionState), JSON.stringify(authScope),
      nextState, at, scheduleId
    )
    cancelPendingScheduleOccurrences(db, scheduleId, at, '计划已修改，原轮次已取消')
    changed(db, 'automation', { scheduleId, action: 'updated', projectId: current.projectId, executorBotId })
    return getSchedule(db, scheduleId)
  })
}

function cancelPendingScheduleOccurrences(db: DatabaseSync, scheduleId: string, at: string, reason: string) {
  db.prepare(`
    UPDATE chat_jobs SET status='cancelled', operation=NULL
    WHERE kind='automation_turn' AND status IN ('queued','awaiting_approval','budget_paused') AND id IN (
      SELECT chatJobId FROM automation_occurrences WHERE scheduleId=? AND status IN ('queued','awaiting_approval')
    )
  `).run(scheduleId)
  db.prepare(`
    UPDATE automation_occurrences SET status='cancelled', finishedAt=?, error=?
    WHERE scheduleId=? AND status IN ('queued','awaiting_approval')
  `).run(at, reason, scheduleId)
}

export function pauseSchedule(db: DatabaseSync, scheduleId: string, expectedRevision?: number, reason?: string) {
  const current = hydrateSchedule(must(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId))
  if (expectedRevision !== undefined && Number(expectedRevision) !== Number(current.revision)) {
    fail('自动任务版本已变化，请刷新后重试', 409)
  }
  if (['cancelled', 'completed'].includes(current.state)) fail('已结束的计划无法暂停', 409)
  if (current.state === 'paused' && !current.authScope?.awaitingGoalAcceptance) return getSchedule(db, scheduleId)
  return inTransaction(db, () => {
    const pausedAt = now()
    db.prepare("UPDATE automation_schedules SET state='paused', authScope=json_remove(authScope,'$.awaitingGoalAcceptance'), revision=revision+1, lastError=COALESCE(?, lastError), updatedAt=? WHERE id=?")
      .run(reason ?? null, pausedAt, scheduleId)
    cancelPendingScheduleOccurrences(db, scheduleId, pausedAt, reason ?? '计划已暂停，原轮次已取消')
    changed(db, 'automation', { scheduleId, action: 'paused', projectId: current.projectId })
    return getSchedule(db, scheduleId)
  })
}

export function resumeSchedule(db: DatabaseSync, scheduleId: string, expectedRevision?: number, nowMs = Date.now(), opts?: { dir?: string; plugins?: PluginHost }) {
  const current = hydrateSchedule(must(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId))
  assertProjectActive(db, current.projectId)
  if (expectedRevision !== undefined && Number(expectedRevision) !== Number(current.revision)) {
    fail('自动任务版本已变化，请刷新后重试', 409)
  }
  if (!['paused', 'budget_paused', 'failed'].includes(current.state)) fail('当前状态无需恢复', 409)
  assertScheduleAcceptance(db, current.authScope, current.projectId)
  if (current.authScope?.expiresAt && Date.parse(current.authScope.expiresAt) <= nowMs) {
    fail('自动计划的授权已过期', 403)
  }
  const executorBotId = String(current.executorBotId || 'main')
  if (executorBotId !== 'main') {
    validateScheduleExecutor(db, opts?.dir, executorBotId, current.projectId ?? null, opts?.plugins, current.actionKind)
  }
  const exceeded = isScheduleBudgetExceeded(current.budgetConfig, current.budgetUsed)
  if (exceeded) fail('无法恢复：' + exceeded + '，请先提高允许预算', 409)
  let nextRunAt = current.nextRunAt
  if (current.triggerKind !== 'event' && (!nextRunAt || Date.parse(nextRunAt) <= nowMs)) {
    if (current.triggerKind === 'once') {
      if (!nextRunAt || Date.parse(nextRunAt) <= nowMs) fail('单次计划的原定时间已过，请先修改触发时间后再恢复', 409)
    } else {
      nextRunAt = computeInitialNextRun(current.triggerKind, current.triggerConfig, current.timezone, nowMs)
    }
  }
  db.prepare("UPDATE automation_schedules SET state='active', authScope=json_remove(authScope,'$.awaitingGoalAcceptance'), nextRunAt=?, lastError=NULL, revision=revision+1, updatedAt=? WHERE id=?")
    .run(nextRunAt, new Date(nowMs).toISOString(), scheduleId)
  changed(db, 'automation', { scheduleId, action: 'resumed', projectId: current.projectId })
  return getSchedule(db, scheduleId)
}

export function cancelSchedule(db: DatabaseSync, scheduleId: string, opts: { expectedRevision?: number; cancelActiveRun?: boolean } = {}) {
  const current = hydrateSchedule(must(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId))
  if (opts.expectedRevision !== undefined && Number(opts.expectedRevision) !== Number(current.revision)) {
    fail('自动任务版本已变化，请刷新后重试', 409)
  }
  const cancelledJobs: number[] = []
  const at = now()
  if (opts.cancelActiveRun !== false) {
    const active = db.prepare("SELECT id, chatJobId FROM automation_occurrences WHERE scheduleId=? AND status IN ('queued','running','awaiting_approval')").all(scheduleId) as any[]
    for (const occ of active) {
      db.prepare("UPDATE automation_occurrences SET status='cancelled', finishedAt=?, error='已由用户停止' WHERE id=?").run(at, occ.id)
      if (occ.chatJobId) {
        db.prepare("UPDATE chat_jobs SET status='cancelled', operation=NULL WHERE id=? AND status IN ('queued','working','awaiting_approval','budget_paused')").run(occ.chatJobId)
        cancelledJobs.push(Number(occ.chatJobId))
      }
    }
  }
  db.prepare("UPDATE automation_schedules SET state='cancelled', nextRunAt=NULL, revision=revision+1, updatedAt=? WHERE id=?").run(at, scheduleId)
  changed(db, 'automation', { scheduleId, action: 'cancelled', projectId: current.projectId })
  return { schedule: getSchedule(db, scheduleId), cancelledJobs }
}

export function deleteSchedule(db: DatabaseSync, scheduleId: string, confirm = false) {
  const current = getSchedule(db, scheduleId)
  if (current.activeOccurrences.length > 0 && !confirm) {
    fail('该计划仍有正在运行或排队中的实例，请先停止运行或明确确认', 409)
  }
  const linkedGoal = one(db, "SELECT id FROM goals WHERE scheduleId=? AND status NOT IN ('completed','cancelled','failed') LIMIT 1", scheduleId)
  if (linkedGoal) fail('该计划关联了活动中的持续目标，请先停止或删除对应目标', 409)
  return inTransaction(db, () => {
    if (current.activeOccurrences.length > 0) cancelSchedule(db, scheduleId, { cancelActiveRun: true })
    db.prepare('UPDATE goals SET scheduleId=NULL WHERE scheduleId=?').run(scheduleId)
    db.prepare('DELETE FROM automation_schedules WHERE id=?').run(scheduleId)
    changed(db, 'automation', { scheduleId, action: 'deleted', projectId: current.projectId })
    return { id: scheduleId, status: 'deleted' }
  })
}

export function listOccurrences(db: DatabaseSync, scheduleId: string, limit = 30, offset = 0) {
  must(db, 'SELECT id FROM automation_schedules WHERE id=?', scheduleId)
  const boundedLimit = Math.max(1, Math.min(100, limit))
  const boundedOffset = Math.max(0, offset)
  const items = db.prepare(`
    SELECT * FROM automation_occurrences
    WHERE scheduleId=? ORDER BY createdAt DESC, rowid DESC LIMIT ? OFFSET ?
  `).all(scheduleId, boundedLimit, boundedOffset).map((row: any) => unpack(row, ['eventPayload', 'usageJson', 'deliveryJson']))
  return { items }
}

export function listUnifiedAutomations(db: DatabaseSync, projectId?: string | null, hasProjectFilter = false) {
  const schedules = listSchedules(db, { projectId, hasProjectFilter })
  const goals = db.prepare(`
    SELECT * FROM goals
    WHERE (?=0 OR projectId IS ?)
    ORDER BY (status IN ('running','ready','waiting_dependency','waiting_schedule')) DESC, updatedAt DESC
    LIMIT 100
  `).all(Number(hasProjectFilter), projectId ?? null).map((r: any) =>
    unpack(r, ['acceptanceCriteria', 'constraints', 'allowedInstances', 'allowedTools', 'waitingDependency', 'evidenceRefs', 'artifactRefs', 'budgetConfig', 'budgetUsed', 'userNotes'])
  )
  const legacyReminders = hasProjectFilter
    ? listDaily(db, projectId ?? null, 'reminder')
    : db.prepare("SELECT * FROM daily_items WHERE kind='reminder' ORDER BY state='open' DESC, dueAt IS NULL, dueAt, rowid DESC LIMIT 100").all()
  return {
    schedules,
    goals,
    legacyReminders,
    hostNotice: '定时计划、条件检查与持续目标由本机工作台宿主驱动；应用关闭期间不会在后台运行，重启后将按错过策略处理。'
  }
}

export function notifyAutomationOutcome(
  db: DatabaseSync,
  schedule: any,
  occurrence: { id: string; status: string; resultSummary: string; resultDigest?: string | null; error?: string | null; delivery?: Record<string, unknown> | null },
  notify?: (body: string) => void
) {
  if (projectInactive(db, schedule.projectId)) return false
  const existingOcc = one(db, 'SELECT notified FROM automation_occurrences WHERE id=?', occurrence.id)
  if (existingOcc && Number(existingOcc.notified) === 1) return false
  const policy = String(schedule.notifyPolicy ?? 'on_change')
  if (policy === 'silent') return false
  const isError = ['failed', 'budget_paused', 'uncertain', 'awaiting_approval'].includes(occurrence.status)
  const prev = one(db, `
    SELECT resultDigest FROM automation_occurrences
    WHERE scheduleId=? AND id<>? AND status='completed'
    ORDER BY createdAt DESC LIMIT 1
  `, schedule.id, occurrence.id)
  const changedDigest = !prev || prev.resultDigest !== occurrence.resultDigest
  const shouldNotify =
    policy === 'always' ||
    (policy === 'on_error' && isError) ||
    (policy === 'on_complete' && (occurrence.status === 'completed' || isError)) ||
    (policy === 'on_change' && (isError || changedDigest))

  if (!shouldNotify) return false
  const prefix = schedule.actionKind === 'reminder' ? '定时提醒' : '自动任务'
  const text = `${prefix}「${schedule.name}」· ${occurrence.status === 'completed' ? '已执行' : occurrence.status}${occurrence.resultSummary ? '\n' + occurrence.resultSummary : ''}${occurrence.error ? '\n原因：' + occurrence.error : ''}`
  const spaceDelivery = schedule.authScope?.spaceDelivery ?? null
  message(
    db,
    String(schedule.originThreadId),
    'system',
    schedule.actionKind === 'reminder' ? 'reminder' : 'task_update',
    text.slice(0, 2400),
    {
      scheduleId: schedule.id,
      occurrenceId: occurrence.id,
      workThreadId: schedule.workThreadId,
      status: occurrence.status,
      automation: true,
      ...(schedule.projectId ? { projectId: schedule.projectId } : {}),
      ...(spaceDelivery ? { spaceId: spaceDelivery.spaceId, collectionId: spaceDelivery.collectionId } : {}),
      ...(occurrence.delivery ? { delivery: occurrence.delivery } : {})
    },
    [],
    null,
    {
      sender: { kind: 'system', id: 'scheduler' },
      type: schedule.actionKind === 'reminder' ? 'reminder' : 'automation_notice'
    }
  )
  db.prepare('UPDATE automation_occurrences SET notified=1 WHERE id=?').run(occurrence.id)
  try { notify?.(`${schedule.name}：${occurrence.resultSummary || occurrence.error || occurrence.status}`) } catch {}
  return true
}

export type AutomationWorkerOptions = {
  clock?: () => number
  notify?: (body: string) => void
  plugins?: PluginHost
  providerOverride?: ChatProvider
  canDispatch?: () => boolean
  onGoalWake?: (goalId: string, triggerKey: string, payload: Record<string, unknown>) => boolean
  onSystemJobQueued?: () => void
}

export function reconcileAutomationState(
  db: DatabaseSync,
  opts: { mode: 'restore' | 'startup'; nowMs?: number }
): { releasedQueued: number; markedUncertain: number; cancelledApprovals: number; rearmedAfterComplete: number } {
  const hasOcc = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automation_occurrences'"))
  const hasSched = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automation_schedules'"))
  if (!hasOcc || !hasSched) {
    return { releasedQueued: 0, markedUncertain: 0, cancelledApprovals: 0, rearmedAfterComplete: 0 }
  }
  const hasChatJobs = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_jobs'"))
  const hasOperationCol = hasChatJobs && Boolean(one(db, "SELECT 1 FROM pragma_table_info('chat_jobs') WHERE name='operation'"))
  const nowMs = opts.nowMs ?? Date.now()
  const at = new Date(nowMs).toISOString()
  const isRestore = opts.mode === 'restore'

  let releasedQueued = 0
  let markedUncertain = 0
  let cancelledApprovals = 0
  let rearmedAfterComplete = 0
  const schedulesWithReleasedQueued = new Set<string>()
  const schedulesMarkedUncertain = new Set<string>()

  const markJobCancelled = (jobId: unknown) => {
    if (!hasChatJobs || jobId == null) return
    const jid = Number(jobId)
    if (!Number.isSafeInteger(jid)) return
    if (hasOperationCol) {
      db.prepare("UPDATE chat_jobs SET status='cancelled', operation=NULL WHERE id=? AND status IN ('queued','working','awaiting_approval','budget_paused')").run(jid)
    } else {
      db.prepare("UPDATE chat_jobs SET status='cancelled' WHERE id=? AND status IN ('queued','working','awaiting_approval','budget_paused')").run(jid)
    }
  }
  const markJobFailed = (jobId: unknown) => {
    if (!hasChatJobs || jobId == null) return
    const jid = Number(jobId)
    if (!Number.isSafeInteger(jid)) return
    if (hasOperationCol) {
      db.prepare("UPDATE chat_jobs SET status='failed', operation=NULL WHERE id=? AND status IN ('queued','working')").run(jid)
    } else {
      db.prepare("UPDATE chat_jobs SET status='failed' WHERE id=? AND status IN ('queued','working')").run(jid)
    }
  }

  return inTransaction(db, () => {
    const openOccs = db.prepare(
      "SELECT * FROM automation_occurrences WHERE status IN ('queued','running','awaiting_approval') ORDER BY rowid ASC"
    ).all() as any[]

    for (const occ of openOccs) {
      const job = hasChatJobs && occ.chatJobId != null
        ? one(db, 'SELECT id, status FROM chat_jobs WHERE id=?', occ.chatJobId)
        : undefined
      const jobStatus = job ? String(job.status) : null
      const scheduleId = String(occ.scheduleId)

      if (occ.status === 'queued') {
        if (isRestore) {
          const provenUnstarted = occ.startedAt == null && (jobStatus == null || jobStatus !== 'working')
          if (provenUnstarted) {
            db.prepare(`
              UPDATE automation_occurrences
              SET status='cancelled', finishedAt=COALESCE(finishedAt, ?), error='从备份恢复，未开始的排队轮次已安全取消并释放占位'
              WHERE id=? AND status='queued'
            `).run(at, occ.id)
            markJobCancelled(occ.chatJobId)
            releasedQueued++
            schedulesWithReleasedQueued.add(scheduleId)
          } else {
            const reason = '从备份恢复时原自动轮次执行状态不明，请核对后恢复'
            db.prepare(`
              UPDATE automation_occurrences
              SET status='uncertain', finishedAt=COALESCE(finishedAt, ?), error=?
              WHERE id=? AND status='queued'
            `).run(at, reason, occ.id)
            markJobFailed(occ.chatJobId)
            db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active'")
              .run(reason, at, scheduleId)
            markedUncertain++
            schedulesMarkedUncertain.add(scheduleId)
          }
        } else {
          // Startup reconciliation: keep healthy queued jobs/dreaming intact, only clean orphaned queued slots
          if (occ.chatJobId != null && (!job || ['failed', 'cancelled', 'done', 'budget_paused'].includes(jobStatus!))) {
            if (occ.startedAt == null) {
              db.prepare(`
                UPDATE automation_occurrences
                SET status='cancelled', finishedAt=COALESCE(finishedAt, ?), error='工作台启动核对：关联排队作业已结束，已释放孤立占位'
                WHERE id=? AND status='queued'
              `).run(at, occ.id)
              releasedQueued++
              schedulesWithReleasedQueued.add(scheduleId)
            } else {
              const reason = '工作台启动核对：原自动轮次状态待核对，请核对后恢复'
              db.prepare(`
                UPDATE automation_occurrences
                SET status='uncertain', finishedAt=COALESCE(finishedAt, ?), error=?
                WHERE id=? AND status='queued'
              `).run(at, reason, occ.id)
              db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active'")
                .run(reason, at, scheduleId)
              markedUncertain++
              schedulesMarkedUncertain.add(scheduleId)
            }
          }
        }
        continue
      }

      if (occ.status === 'running') {
        const shouldSettle = isRestore || !occ.chatJobId || !job || ['failed', 'cancelled', 'done'].includes(jobStatus!)
        if (shouldSettle) {
          const reason = isRestore
            ? '从备份恢复时原自动轮次处于执行中，状态待核对，未自动重放'
            : (occ.chatJobId ? '工作台重启时原自动运行状态待核对' : '工作台重启时原触发状态待核对')
          db.prepare(`
            UPDATE automation_occurrences
            SET status='uncertain', finishedAt=COALESCE(finishedAt, ?), error=?
            WHERE id=? AND status='running'
          `).run(at, reason, occ.id)
          if (isRestore) markJobFailed(occ.chatJobId)
          db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active'")
            .run(reason, at, scheduleId)
          markedUncertain++
          schedulesMarkedUncertain.add(scheduleId)
        }
        continue
      }

      if (occ.status === 'awaiting_approval') {
        // Never auto-approve on restore; cancel pending approval and pause schedule for explicit review.
        // On startup, only reconcile if the backing chat_job is no longer awaiting_approval.
        const orphanedApproval = isRestore || !occ.chatJobId || !job || jobStatus !== 'awaiting_approval'
        if (orphanedApproval) {
          const occReason = isRestore
            ? '从备份恢复，原待审批自动轮次已取消（未自动批准），请核对后重新发起或恢复计划'
            : '工作台启动核对：原待审批作业已结束（未自动批准），已释放占位'
          const schedReason = isRestore
            ? '从备份恢复，原待审批轮次已取消且未自动批准，请核对后恢复计划'
            : '工作台启动核对：原待审批轮次已失效且未自动批准，请核对后恢复计划'
          db.prepare(`
            UPDATE automation_occurrences
            SET status='cancelled', finishedAt=COALESCE(finishedAt, ?), error=?
            WHERE id=? AND status='awaiting_approval'
          `).run(at, occReason, occ.id)
          if (isRestore) markJobCancelled(occ.chatJobId)
          db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active'")
            .run(schedReason, at, scheduleId)
          cancelledApprovals++
          schedulesMarkedUncertain.add(scheduleId)
        }
      }
    }

    // Re-arm after_complete interval schedules ONLY when a proven-unstarted queued slot was released,
    // the schedule is still active with nextRunAt IS NULL, and no active/uncertain occurrence remains.
    for (const scheduleId of schedulesWithReleasedQueued) {
      if (schedulesMarkedUncertain.has(scheduleId)) continue
      const sched = hydrateSchedule(one(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId))
      if (!sched || sched.state !== 'active' || sched.nextRunAt != null) continue
      if (sched.triggerKind !== 'interval' || sched.triggerConfig?.intervalMode !== 'after_complete') continue
      const stillOpen = Number(one(db, "SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=? AND status IN ('queued','running','awaiting_approval')", scheduleId)?.n ?? 0)
      if (stillOpen > 0) continue
      try {
        const next = computeInitialNextRun('interval', { ...sched.triggerConfig, startAt: undefined }, sched.timezone, nowMs)
        db.prepare("UPDATE automation_schedules SET nextRunAt=?, updatedAt=? WHERE id=? AND state='active' AND nextRunAt IS NULL")
          .run(next, at, scheduleId)
        rearmedAfterComplete++
      } catch {
        // Leave paused/unmodified if triggerConfig cannot be computed
      }
    }

    return { releasedQueued, markedUncertain, cancelledApprovals, rearmedAfterComplete }
  })
}

export function automationWorker(db: DatabaseSync, dir: string, opts: AutomationWorkerOptions = {}) {
  const clock = opts.clock ?? (() => Date.now())
  let ticking = false
  const abortController = new AbortController()
  const dreamingRuns = new Map<string, { schedule: any; controller: AbortController }>()
  const dreamingSettlements = new Set<Promise<void>>()

  function currentOccurrence(schedule: any, occurrenceId: string, status: string) {
    return db.isOpen && one(db, `
      SELECT 1 FROM automation_occurrences o JOIN automation_schedules s ON s.id=o.scheduleId
      WHERE o.id=? AND o.scheduleId=? AND o.status=? AND s.revision=? AND s.state<>'cancelled'
    `, occurrenceId, schedule.id, status, schedule.revision) !== undefined
  }

  function revalidateDreaming() {
    for (const [occurrenceId, { schedule, controller }] of dreamingRuns) {
      if (!currentOccurrence(schedule, occurrenceId, 'running')) {
        controller.abort(new Error('计划已暂停、取消或修改，已中止原记忆整理轮次'))
      }
    }
  }

  // Reconcile any stale running/orphaned queued/orphaned awaiting_approval occurrences on startup
  reconcileAutomationState(db, { mode: 'startup', nowMs: clock() })

  function enqueueOccurrence(
    schedule: any,
    triggerKey: string,
    plannedAt: string,
    eventPayload: Record<string, unknown> | null = null
  ): { occurrenceId: string; status: string; schedule: any } | null {
    const curMs = clock()
    const nowIso = new Date(curMs).toISOString()
    if (projectInactive(db, schedule.projectId) || !verifyScheduleAuthorization(schedule, curMs, nowIso)) return null
    const executorBotId = String(schedule.executorBotId || 'main')
    if (executorBotId !== 'main') {
      try {
        const sub = assertSubbotScopeAllowed(db, executorBotId, schedule.projectId ?? null, true)
        if (schedule.actionKind === 'agent_turn' && !opts.providerOverride) {
          const resolved = resolveSubbotModel(dir, sub, opts.plugins)
          if (!resolved.available) fail(`绑定小毛球「${sub.displayName}」模型不可用：${resolved.reason ?? '模型配置无效'}`, 409)
        }
      } catch (e) {
        const reason = (e as Error).message || '绑定的小毛球不可用，计划已暂停'
        db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active' AND revision=?")
          .run(reason, nowIso, schedule.id, schedule.revision)
        changed(db, 'automation', { scheduleId: schedule.id, action: 'paused', reason })
        return null
      }
    }
    const budgetExceeded = isScheduleBudgetExceeded(schedule.budgetConfig, schedule.budgetUsed)
    if (budgetExceeded) {
      db.prepare("UPDATE automation_schedules SET state='budget_paused', lastError=?, updatedAt=? WHERE id=?")
        .run(budgetExceeded, nowIso, schedule.id)
      changed(db, 'automation', { scheduleId: schedule.id, action: 'budget_paused', reason: budgetExceeded })
      return null
    }
    if (schedule.budgetConfig?.maxModelCallsPerDay != null && schedule.actionKind === 'agent_turn') {
      const sinceIso = new Date(clock() - 24 * 3_600_000).toISOString()
      const rollingCalls = Number(one(db, `
        SELECT COALESCE(SUM(modelCallsUsed), 0) AS n FROM automation_occurrences
        WHERE scheduleId=? AND createdAt>=? AND status NOT IN ('skipped','cancelled')
      `, schedule.id, sinceIso)?.n ?? 0)
      if (rollingCalls >= schedule.budgetConfig.maxModelCallsPerDay) {
        const reason = `已达到 24 小时滚动模型调用上限（${rollingCalls}/${schedule.budgetConfig.maxModelCallsPerDay}）`
        const occId = id()
        const ins = db.prepare(`
          INSERT OR IGNORE INTO automation_occurrences(id, scheduleId, triggerKey, plannedAt, finishedAt, status, eventPayload, resultSummary, createdAt)
          VALUES(?,?,?,?,?,'skipped',?,?,?)
        `).run(occId, schedule.id, triggerKey, plannedAt, nowIso, eventPayload ? JSON.stringify(eventPayload) : null, reason, nowIso)
        return ins.changes ? { occurrenceId: occId, status: 'skipped', schedule } : null
      }
    }

    // Check overlap policy
    const activeCount = Number(one(db, "SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=? AND status IN ('running','awaiting_approval')", schedule.id)?.n ?? 0)
    const queuedCount = Number(one(db, "SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=? AND status='queued'", schedule.id)?.n ?? 0)
    if (activeCount > 0 || queuedCount > 0) {
      if (schedule.overlapPolicy === 'skip') {
        const occId = id()
        const ins = db.prepare(`
          INSERT OR IGNORE INTO automation_occurrences(id, scheduleId, triggerKey, plannedAt, finishedAt, status, eventPayload, resultSummary, createdAt)
          VALUES(?,?,?,?,?,'skipped',?,'上一轮仍在执行，按不重叠策略跳过',?)
        `).run(occId, schedule.id, triggerKey, plannedAt, nowIso, eventPayload ? JSON.stringify(eventPayload) : null, nowIso)
        return ins.changes ? { occurrenceId: occId, status: 'skipped', schedule } : null
      }
      if (schedule.overlapPolicy === 'coalesce' && queuedCount > 0) {
        return null
      }
      if (schedule.overlapPolicy === 'queue' && queuedCount >= (schedule.maxQueued || 1)) {
        return null
      }
    }

    const occId = id()
    const inserted = db.prepare(`
      INSERT OR IGNORE INTO automation_occurrences(id, scheduleId, triggerKey, plannedAt, status, eventPayload, createdAt)
      VALUES(?,?,?,?,'queued',?,?)
    `).run(occId, schedule.id, triggerKey, plannedAt, eventPayload ? JSON.stringify(eventPayload) : null, nowIso)
    if (!inserted.changes) return null

    // Execute deterministic / reminder immediately without LLM
    if (schedule.actionKind === 'reminder' || schedule.actionKind === 'deterministic') {
      const summary = schedule.actionKind === 'reminder'
        ? schedule.instruction
        : String(schedule.actionConfig?.message ?? schedule.instruction)
      const digest = createHash('sha256').update(summary).digest('hex').slice(0, 16)
      db.prepare(`
        UPDATE automation_occurrences
        SET status='completed', startedAt=?, finishedAt=?, resultSummary=?, resultDigest=?
        WHERE id=?
      `).run(nowIso, nowIso, summary, digest, occId)
      recordScheduleUsage(db, schedule.id, { runs: 1 })
      db.prepare('UPDATE automation_schedules SET lastRunAt=?, lastOutcome=?, lastError=NULL, updatedAt=? WHERE id=?')
        .run(nowIso, summary.slice(0, 500), nowIso, schedule.id)
      notifyAutomationOutcome(db, schedule, { id: occId, status: 'completed', resultSummary: summary, resultDigest: digest }, opts.notify)
      changed(db, 'automation', { scheduleId: schedule.id, occurrenceId: occId, status: 'completed' })
      return { occurrenceId: occId, status: 'completed', schedule }
    }

    if (schedule.actionKind === 'goal_wake') {
      const goalId = String(schedule.actionConfig?.goalId ?? '')
      const linkedGoal = one(db, 'SELECT 1 FROM goals WHERE id=? AND scheduleId=? AND projectId IS ? AND workThreadId=?',
        goalId, schedule.id, schedule.projectId, schedule.workThreadId)
      if (!linkedGoal) {
        db.prepare("UPDATE automation_occurrences SET status='failed', finishedAt=?, error='计划与持续目标的关联无效' WHERE id=?").run(nowIso, occId)
        changed(db, 'automation', { scheduleId: schedule.id, occurrenceId: occId, status: 'failed' })
        return { occurrenceId: occId, status: 'failed', schedule }
      }
      const woke = opts.onGoalWake?.(goalId, `sched:${schedule.id}:${triggerKey}`, {
        scheduleId: schedule.id,
        occurrenceId: occId,
        plannedAt,
        event: eventPayload
      })
      if (!woke) {
        db.prepare("UPDATE automation_occurrences SET status='skipped', finishedAt=?, resultSummary='关联目标当前无法接受唤醒' WHERE id=?").run(nowIso, occId)
        changed(db, 'automation', { scheduleId: schedule.id, occurrenceId: occId, status: 'skipped', goalId })
        return { occurrenceId: occId, status: 'skipped', schedule }
      }
      db.prepare("UPDATE automation_occurrences SET status='completed', startedAt=?, finishedAt=?, resultSummary='已唤醒持续目标' WHERE id=?")
        .run(nowIso, nowIso, occId)
      recordScheduleUsage(db, schedule.id, { runs: 1 })
      db.prepare('UPDATE automation_schedules SET lastRunAt=?, lastOutcome=?, updatedAt=? WHERE id=?')
        .run(nowIso, '已唤醒持续目标', nowIso, schedule.id)
      changed(db, 'automation', { scheduleId: schedule.id, occurrenceId: occId, status: 'completed', goalId })
      return { occurrenceId: occId, status: 'completed', schedule }
    }

    if (schedule.actionKind === 'agent_turn') {
      const workThreadId = ensureAutomationWorkThread(db, dir, schedule)
      const triggerMsgId = message(
        db,
        workThreadId,
        'system',
        'automation_trigger',
        `[自动任务触发] ${schedule.name}\n计划时间：${plannedAt}\n指令：${schedule.instruction}`,
        {
          scheduleId: schedule.id,
          occurrenceId: occId,
          triggerKind: schedule.triggerKind,
          plannedAt,
          eventPayload,
          automation: true
        },
        [],
        null,
        { sender: { kind: 'system', id: 'scheduler' }, type: 'automation_trigger' }
      )
      const jobPayload = {
        scheduleId: schedule.id,
        scheduleRevision: schedule.revision,
        executorBotId,
        occurrenceId: occId,
        originThreadId: schedule.originThreadId,
        instruction: schedule.instruction,
        plannedAt,
        eventPayload,
        authScope: schedule.authScope,
        budgetConfig: schedule.budgetConfig
      }
      const jobRes = db.prepare(`
        INSERT INTO chat_jobs(threadId, messageId, status, kind, payload)
        VALUES(?, ?, 'queued', 'automation_turn', ?)
      `).run(workThreadId, triggerMsgId, JSON.stringify(jobPayload))
      const chatJobId = Number(jobRes.lastInsertRowid)
      db.prepare('UPDATE automation_occurrences SET chatJobId=? WHERE id=?').run(chatJobId, occId)
      db.prepare('UPDATE automation_schedules SET lastRunAt=?, updatedAt=? WHERE id=?').run(nowIso, nowIso, schedule.id)
      changed(db, 'automation', { scheduleId: schedule.id, occurrenceId: occId, status: 'queued', chatJobId })
      opts.onSystemJobQueued?.()
      return { occurrenceId: occId, status: 'queued', schedule }
    }

    // dreaming handled asynchronously right after tx
    return { occurrenceId: occId, status: 'queued', schedule }
  }

  function processDreamingOccurrence(schedule: any, occId: string) {
    if (opts.canDispatch?.() === false) return
    const work = executeDreamingOccurrence(schedule, occId).finally(() => dreamingSettlements.delete(work))
    dreamingSettlements.add(work)
    return work
  }

  async function executeDreamingOccurrence(schedule: any, occId: string) {
    if (abortController.signal.aborted || !currentOccurrence(schedule, occId, 'queued')) return
    const startIso = new Date(clock()).toISOString()
    db.prepare("UPDATE automation_occurrences SET status='running', startedAt=? WHERE id=?").run(startIso, occId)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, abortController.signal])
    const timer = setTimeout(() => controller.abort(new Error('自动记忆整理超出单次执行时长上限')),
      schedule.budgetConfig?.maxDurationMs ?? defaultScheduleBudget.maxDurationMs)
    dreamingRuns.set(occId, { schedule, controller })
    let modelCalls = 0
    let res: Awaited<ReturnType<typeof runDreamingPass>> | undefined
    let interrupted: unknown
    try {
      res = await waitForTurnOperation(signal, () => runDreamingPass({
        db,
        dir,
        projectId: schedule.projectId ?? null,
        modelId: schedule.authScope?.modelId,
        providerOverride: opts.providerOverride,
        plugins: opts.plugins,
        force: true,
        signal,
        isCurrent: () => currentOccurrence(schedule, occId, 'running'),
        onModelCall: () => { modelCalls++ }
      }), true)
      signal.throwIfAborted()
    } catch (error) {
      interrupted = error
    } finally {
      clearTimeout(timer)
      dreamingRuns.delete(occId)
    }
    if (!db.isOpen) return
    const sameRevision = currentOccurrence(schedule, occId, 'running')
    const endIso = new Date(clock()).toISOString()
    const error = interrupted instanceof Error ? interrupted.message : res?.error ?? null
    const summary = res?.status === 'done' && !interrupted
      ? `后台记忆整理扫描 ${res.scannedMessages} 条消息，提议 ${res.proposedCount} 条候选`
      : res?.status === 'skipped' && !interrupted
        ? '无新增待整理消息'
        : ''
    const occStatus = uncertainTurnError(interrupted) ? 'uncertain' : !sameRevision ? 'cancelled'
      : interrupted || res?.status === 'failed' ? 'failed' : 'completed'
    const digest = res && occStatus === 'completed'
      ? createHash('sha256').update(`${res.proposedCount}:${res.candidateIds.join(',')}`).digest('hex').slice(0, 16)
      : null
    transaction(db, () => {
      const settled = db.prepare(`
        UPDATE automation_occurrences SET status=?, finishedAt=?, resultSummary=?, resultDigest=?, error=?
        WHERE id=? AND (status='running' OR (status='cancelled' AND ?='uncertain'))
      `).run(occStatus, endIso, summary, digest, error ?? (occStatus === 'cancelled' ? '计划已修改，原轮次已取消' : null), occId, occStatus).changes
      recordScheduleUsage(db, schedule.id, { runs: 1, modelCalls }, { applyBudgetState: sameRevision })
      if (sameRevision && settled) {
        if (occStatus === 'uncertain') {
          db.prepare("UPDATE automation_schedules SET state='paused' WHERE id=? AND state='active'").run(schedule.id)
        } else if (schedule.triggerKind === 'interval' && schedule.triggerConfig?.intervalMode === 'after_complete') {
          const next = computeInitialNextRun('interval', { ...schedule.triggerConfig, startAt: undefined }, schedule.timezone, clock())
          db.prepare("UPDATE automation_schedules SET nextRunAt=? WHERE id=? AND state='active' AND nextRunAt IS NULL").run(next, schedule.id)
        }
        db.prepare(`
          UPDATE automation_schedules SET lastRunAt=?, lastOutcome=?,
            lastError=CASE WHEN state='budget_paused' THEN lastError ELSE ? END, updatedAt=? WHERE id=?
        `).run(endIso, summary, error, endIso, schedule.id)
        if ((res?.proposedCount ?? 0) > 0 || ['failed', 'uncertain'].includes(occStatus)) {
          notifyAutomationOutcome(db, schedule, { id: occId, status: occStatus, resultSummary: summary, resultDigest: digest, error }, opts.notify)
        }
      }
      if (settled) changed(db, 'automation', { scheduleId: schedule.id, occurrenceId: occId, status: occStatus })
    })
  }

  function canTriggerAfterAcceptance(schedule: any, nowIso: string) {
    try {
      assertScheduleAcceptance(db, schedule.authScope, schedule.projectId)
      return true
    } catch (error) {
      const reason = (error as Error).message
      const paused = db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active' AND revision=?")
        .run(reason, nowIso, schedule.id, schedule.revision)
      if (paused.changes) changed(db, 'automation', { scheduleId: schedule.id, action: 'paused', reason })
      return false
    }
  }

  function verifyScheduleAuthorization(schedule: any, nowMs: number, nowIso: string) {
    if (!canTriggerAfterAcceptance(schedule, nowIso)) return false
    const expiresAt = schedule.authScope?.expiresAt
    if (expiresAt) {
      const expMs = Date.parse(String(expiresAt))
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        const reason = '计划授权已到期，已自动暂停。请核对范围后延长有效期或恢复。'
        const paused = db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=? AND state='active' AND revision=?")
          .run(reason, nowIso, schedule.id, schedule.revision)
        if (paused.changes) changed(db, 'automation', { scheduleId: schedule.id, action: 'paused', reason })
        return false
      }
    }
    return true
  }

  async function tick() {
    if (!db.isOpen || abortController.signal.aborted) return
    revalidateDreaming()
    if (ticking) return
    ticking = true
    try {
      const nowMs = clock()
      const nowIso = new Date(nowMs).toISOString()
      const dueRows = db.prepare(`
        SELECT * FROM automation_schedules
        WHERE state='active' AND nextRunAt IS NOT NULL AND nextRunAt<=?
        ORDER BY nextRunAt ASC LIMIT 20
      `).all(nowIso).map(hydrateSchedule)

      for (const schedule of dueRows) {
        if (!db.isOpen || abortController.signal.aborted) break
        const preNowMs = clock()
        const preNowIso = new Date(preNowMs).toISOString()
        const preLive = hydrateSchedule(one(db, 'SELECT * FROM automation_schedules WHERE id=?', schedule.id))
        if (!preLive || preLive.state !== 'active' || preLive.revision !== schedule.revision) continue
        if (!verifyScheduleAuthorization(preLive, preNowMs, preNowIso)) continue

        // Condition trigger: run read-only checker outside write lock first
        if (preLive.triggerKind === 'condition') {
          const checkRes = await runConditionChecker({
            db,
            dir,
            checkerId: String(preLive.triggerConfig.checkerId),
            args: (preLive.triggerConfig.args ?? {}) as Record<string, unknown>,
            projectId: preLive.projectId ?? null,
            threadId: preLive.originThreadId,
            plugins: opts.plugins,
            signal: abortController.signal
          })
          if (!db.isOpen || abortController.signal.aborted) break
          transaction(db, () => {
            const postNowMs = clock()
            const postNowIso = new Date(postNowMs).toISOString()
            const live = hydrateSchedule(one(db, 'SELECT * FROM automation_schedules WHERE id=?', preLive.id))
            if (!live || live.state !== 'active' || live.revision !== preLive.revision) return
            if (!verifyScheduleAuthorization(live, postNowMs, postNowIso)) return
            if (checkRes.unavailable) {
              db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, updatedAt=? WHERE id=?")
                .run(checkRes.error ?? '条件检查器不可用，计划已暂停', postNowIso, live.id)
              changed(db, 'automation', { scheduleId: live.id, action: 'paused', reason: checkRes.error })
              return
            }
            const prevState = live.conditionState ?? {}
            const edgeTriggered = live.triggerConfig.edgeTriggered !== false
            const wasMatched = prevState.lastMatched === true
            const hasCheckError = Boolean(checkRes.error)
            const consecutiveErrors = hasCheckError ? Number(prevState.consecutiveErrors ?? 0) + 1 : 0
            if (consecutiveErrors >= 5) {
              const reason = `条件检查连续失败 ${consecutiveErrors} 次（${checkRes.error}），计划已自动暂停`
              db.prepare("UPDATE automation_schedules SET state='paused', lastError=?, conditionState=?, updatedAt=? WHERE id=?")
                .run(reason, JSON.stringify({ ...prevState, consecutiveErrors, lastCheckedAt: postNowIso, lastError: checkRes.error }), postNowIso, live.id)
              changed(db, 'automation', { scheduleId: live.id, action: 'paused', reason })
              return
            }
            const shouldFire = !hasCheckError && checkRes.matched && (!edgeTriggered || !wasMatched || prevState.lastDigest !== checkRes.digest)
            const baseIntervalMs = Math.max(10_000, Number(live.triggerConfig.intervalMs) || 60_000)
            const backoffFactor = hasCheckError ? Math.min(8, 2 ** consecutiveErrors) : 1
            const nextRunAt = new Date(postNowMs + baseIntervalMs * backoffFactor).toISOString()
            const nextCondState = {
              lastMatched: hasCheckError ? prevState.lastMatched === true : checkRes.matched,
              lastDigest: hasCheckError ? (prevState.lastDigest ?? null) : checkRes.digest,
              lastCheckedAt: postNowIso,
              lastEvidence: checkRes.evidence ?? null,
              lastSummary: checkRes.summary,
              consecutiveErrors
            }
            db.prepare('UPDATE automation_schedules SET nextRunAt=?, conditionState=?, updatedAt=? WHERE id=?')
              .run(nextRunAt, JSON.stringify(nextCondState), postNowIso, live.id)
            if (shouldFire) {
              const triggerKey = `cond:${postNowIso}:${checkRes.digest}`
              enqueueOccurrence(live, triggerKey, postNowIso, {
                condition: { checkerId: live.triggerConfig.checkerId, summary: checkRes.summary, evidence: checkRes.evidence }
              })
            }
          })
          continue
        }

        // Time triggers: once / cron / interval
        transaction(db, () => {
          const txNowMs = clock()
          const txNowIso = new Date(txNowMs).toISOString()
          const live = hydrateSchedule(one(db, 'SELECT * FROM automation_schedules WHERE id=?', preLive.id))
          if (!live || live.state !== 'active' || live.revision !== preLive.revision || !live.nextRunAt || Date.parse(live.nextRunAt) > txNowMs) return
          if (!verifyScheduleAuthorization(live, txNowMs, txNowIso)) return
          const { plannedTimes, nextRunAt } = advanceScheduleTimes({
            triggerKind: live.triggerKind,
            triggerConfig: live.triggerConfig,
            timezone: live.timezone,
            currentNextRunAt: live.nextRunAt,
            nowMs: txNowMs,
            misfirePolicy: live.misfirePolicy,
            maxCatchUp: live.maxCatchUp
          })
          const nextState = live.triggerKind === 'once' && nextRunAt === null ? 'completed' : live.state
          db.prepare('UPDATE automation_schedules SET nextRunAt=?, state=?, updatedAt=? WHERE id=?')
            .run(nextRunAt, nextState, txNowIso, live.id)
          for (const plannedAt of plannedTimes) {
            const queued = enqueueOccurrence(live, `time:${plannedAt}`, plannedAt, null)
            if (live.triggerKind === 'interval' && live.triggerConfig.intervalMode === 'after_complete' && queued?.status !== 'queued') {
              const next = computeInitialNextRun('interval', { ...live.triggerConfig, startAt: undefined }, live.timezone, txNowMs)
              db.prepare("UPDATE automation_schedules SET nextRunAt=? WHERE id=? AND state='active'").run(next, live.id)
            }
          }
        })
      }

      for (const row of db.prepare(`
        SELECT s.*, o.id AS occurrenceId FROM automation_occurrences o JOIN automation_schedules s ON s.id=o.scheduleId
        WHERE s.actionKind='dreaming' AND s.state<>'cancelled' AND o.status='queued'
        ORDER BY o.rowid ASC LIMIT 20
      `).all()) {
        if (!db.isOpen || abortController.signal.aborted || opts.canDispatch?.() === false) break
        await processDreamingOccurrence(hydrateSchedule(row), String(row.occurrenceId))
      }
    } finally {
      ticking = false
    }
  }

  function onHostEvent(event: HostAutomationEvent) {
    if (!db.isOpen || abortController.signal.aborted) return
    if (event.source === 'host' && ['progress','notice','checkpoint','delivery','handoff'].includes(String(event.data?.kind))) return
    const ownerId = event.source === 'host' && event.taskId && one(db,
      "SELECT json_extract(brief,'$.goalId') AS id FROM tasks WHERE id=? AND projectId IS ?", event.taskId, event.projectId)?.id
    const candidates = db.prepare("SELECT * FROM automation_schedules WHERE state='active' AND triggerKind='event'").all().map(hydrateSchedule)
    const nowIso = new Date(clock()).toISOString()
    for (const schedule of candidates) {
      if (ownerId && schedule.actionKind === 'goal_wake' && schedule.actionConfig?.goalId === ownerId) continue
      const types: string[] = Array.isArray(schedule.triggerConfig?.eventTypes) ? schedule.triggerConfig.eventTypes : []
      if (!types.includes(event.type)) continue
      if (schedule.triggerConfig?.adapterId && schedule.triggerConfig.adapterId !== event.source) continue
      if (schedule.projectId !== event.projectId) continue
      const filter = schedule.triggerConfig?.eventFilter ?? {}
      if (filter.projectId && filter.projectId !== event.projectId) continue
      if (filter.taskId && filter.taskId !== event.taskId) continue
      if (filter.runId && filter.runId !== event.runId) continue
      const queued = inTransaction(db, () => {
        const live = hydrateSchedule(one(db, 'SELECT * FROM automation_schedules WHERE id=?', schedule.id))
        if (!live || live.state !== 'active' || live.revision !== schedule.revision) return
        return enqueueOccurrence(live, `event:${event.source}:${event.eventId}`, nowIso, { event })
      })
      if (queued?.status === 'queued' && queued.schedule.actionKind === 'dreaming') {
        queueMicrotask(() => { void processDreamingOccurrence(queued.schedule, queued.occurrenceId) })
      }
    }
  }

  function runNow(scheduleId: string) {
    const nowIso = new Date(clock()).toISOString()
    let dreamingJob: { schedule: any; occId: string } | null = null
    const result = transaction(db, () => {
      const schedule = hydrateSchedule(must(db, 'SELECT * FROM automation_schedules WHERE id=?', scheduleId))
      assertProjectActive(db, schedule.projectId)
      if (['cancelled'].includes(schedule.state)) fail('已取消的计划不能手动触发', 409)
      assertScheduleAcceptance(db, schedule.authScope, schedule.projectId)
      const manualKey = `manual:${id()}`
      const queued = enqueueOccurrence(schedule, manualKey, nowIso, { manual: true })
      if (!queued) fail('计划已达预算上限或正在运行，未能立即触发', 409)
      if (schedule.actionKind === 'dreaming' && queued.status === 'queued') {
        dreamingJob = { schedule, occId: queued.occurrenceId }
      }
      return queued
    })
    if (dreamingJob) void processDreamingOccurrence((dreamingJob as any).schedule, (dreamingJob as any).occId)
    return { occurrenceId: result.occurrenceId, status: result.status, scheduleId }
  }

  // Subscribe to plugin event adapters (trusted adapter source, never user actor)
  const unsubscribeAdapter = opts.plugins?.onAdapterEvent?.((source: string, event: PluginEmittedEvent) => {
    onHostEvent({
      eventId: event.eventId,
      type: event.type,
      source,
      projectId: event.projectId ?? null,
      taskId: event.taskId ?? null,
      summary: event.summary,
      data: event.data
    })
  })

  // Pause event-adapter schedules if their adapter plugin is disabled/unloaded
  function revalidatePluginDependencies() {
    if (!db.isOpen || !opts.plugins) return
    const active = db.prepare("SELECT * FROM automation_schedules WHERE state='active' AND triggerKind IN ('condition','event')").all().map(hydrateSchedule)
    for (const s of active) {
      if (s.triggerKind === 'condition' && typeof s.triggerConfig?.checkerId === 'string' && s.triggerConfig.checkerId.startsWith('plugin:')) {
        if (!opts.plugins.conditionChecker?.(s.triggerConfig.checkerId)) {
          pauseSchedule(db, s.id, undefined, `插件条件检查器 ${s.triggerConfig.checkerId} 已卸载或停用`)
        }
      }
      if (s.triggerKind === 'event' && typeof s.triggerConfig?.adapterId === 'string' && s.triggerConfig.adapterId.startsWith('plugin:')) {
        if (!opts.plugins.eventAdapter?.(s.triggerConfig.adapterId)) {
          pauseSchedule(db, s.id, undefined, `插件事件适配器 ${s.triggerConfig.adapterId} 已卸载或停用`)
        }
      }
    }
  }

  return {
    tick,
    busy: () => ticking || dreamingSettlements.size > 0,
    onHostEvent,
    runNow,
    revalidatePluginDependencies,
    async close() {
      abortController.abort(new Error('工作台正在关闭，自动轮次已中止'))
      unsubscribeAdapter?.()
      await Promise.allSettled(dreamingSettlements)
    }
  }
}
