import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required } from '../db/primitives.ts'
import { chatPolicy, saveChatPolicy } from '../chat/policy.ts'
import { modelSettings, updateModelSettings } from '../chat/model-settings.ts'
import { persona, savePersona } from '../chat/persona.ts'
import { contextSettings, saveContextSettings } from '../context/settings.ts'
import { contextStatus } from '../context/compaction.ts'
import { dreamingStatus } from '../context/dreaming.ts'
import { botSettings, listBots, saveBotSettings } from '../tasks/bots.ts'
import { agentMonitor } from '../tasks/agent-monitor.ts'
import type { PluginHost } from '../plugins/host.ts'

export type OptimizationCategory = 'context' | 'model' | 'policy' | 'bot' | 'persona' | 'automation' | 'maintenance'
export type OptimizationImpact = 'low' | 'medium' | 'high'
export type OptimizationSource = 'diagnostic' | 'main_bot' | 'agent' | 'user'
export type OptimizationActionKind =
  | 'context_settings'
  | 'chat_policy'
  | 'model_params'
  | 'bot_settings'
  | 'persona_append'
  | 'persona_replace'
  | 'compact_thread'
  | 'dream_run'
  | 'advisory'
export type OptimizationStatus = 'pending' | 'applied' | 'dismissed' | 'reverted'

export type OptimizationTrialState = {
  status: 'active' | 'kept' | 'reverted'
  baselineMetrics?: Record<string, unknown>
  afterMetrics?: Record<string, unknown>
  appliedValues?: Record<string, unknown>
  preservedUserFields?: string[]
  startedBy?: 'user' | 'system'
  improved?: boolean
  reason?: string
  startedAt: string
  concludedAt?: string | null
}

export type OptimizationProposal = {
  id: string
  fingerprint: string | null
  source: OptimizationSource
  category: OptimizationCategory
  title: string
  rationale: string
  impact: OptimizationImpact
  actionKind: OptimizationActionKind
  payload: Record<string, unknown>
  status: OptimizationStatus
  rollbackSnapshot: Record<string, unknown> | null
  trialState: OptimizationTrialState | null
  appliedAt: string | null
  revertedAt: string | null
  createdAt: string
  updatedAt: string
}

export type DiagnosticFinding = {
  id: string
  severity: 'info' | 'warn' | 'error'
  category: OptimizationCategory
  title: string
  detail: string
  proposalId?: string
}

export type WorkbenchDiagnostics = {
  id: string
  health: 'healthy' | 'attention' | 'needs_action'
  score: number
  summary: string
  metrics: {
    onlineBots: number
    totalBots: number
    pendingMemoryCandidates: number
    budgetPausedCount: number
    blockedGoals: number
    failedSchedules: number
    pendingOptimizations: number
  }
  findings: DiagnosticFinding[]
  createdProposals: OptimizationProposal[]
  createdAt: string
}

const allowedCategories = new Set<OptimizationCategory>(['context', 'model', 'policy', 'bot', 'persona', 'automation', 'maintenance'])
const allowedImpacts = new Set<OptimizationImpact>(['low', 'medium', 'high'])
const allowedSources = new Set<OptimizationSource>(['diagnostic', 'main_bot', 'agent', 'user'])
const allowedActionKinds = new Set<OptimizationActionKind>([
  'context_settings', 'chat_policy', 'model_params', 'bot_settings',
  'persona_append', 'persona_replace', 'compact_thread', 'dream_run', 'advisory'
])

const safeModelParamKeys = new Set([
  'name', 'providerPreset', 'model', 'inputChars', 'contextWindow', 'outputTokens', 'timeoutMs',
  'connectTimeoutMs', 'streamIdleTimeoutMs',
  'outputLimitField', 'temperature', 'sampling', 'reasoning', 'compat', 'cache',
  'headers', 'extraBody', 'omitBodyFields',
  'structured', 'tools', 'vision', 'stream',
  'shareProject', 'sharePersonal', 'shareAttachments', 'allowLanHttp', 'chatPath', 'modelsPath'
])

function hydrateProposal(row: any): OptimizationProposal {
  return {
    id: String(row.id),
    fingerprint: row.fingerprint ? String(row.fingerprint) : null,
    source: row.source as OptimizationSource,
    category: row.category as OptimizationCategory,
    title: String(row.title),
    rationale: String(row.rationale),
    impact: row.impact as OptimizationImpact,
    actionKind: row.actionKind as OptimizationActionKind,
    payload: row.payload ? JSON.parse(String(row.payload)) : {},
    status: row.status as OptimizationStatus,
    rollbackSnapshot: row.rollbackSnapshot ? JSON.parse(String(row.rollbackSnapshot)) : null,
    trialState: row.trialState ? JSON.parse(String(row.trialState)) : null,
    appliedAt: row.appliedAt ? String(row.appliedAt) : null,
    revertedAt: row.revertedAt ? String(row.revertedAt) : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

export function listOptimizations(db: DatabaseSync, opts: { status?: OptimizationStatus | 'all'; limit?: number } = {}): OptimizationProposal[] {
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 40))
  const rows = opts.status && opts.status !== 'all'
    ? db.prepare('SELECT * FROM optimization_proposals WHERE status=? ORDER BY updatedAt DESC, rowid DESC LIMIT ?').all(opts.status, limit)
    : db.prepare(`SELECT * FROM optimization_proposals ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'applied' THEN 1 ELSE 2 END, updatedAt DESC, rowid DESC LIMIT ?`).all(limit)
  return rows.map(hydrateProposal)
}

export function getOptimization(db: DatabaseSync, proposalId: string): OptimizationProposal {
  const row = must(db, 'SELECT * FROM optimization_proposals WHERE id=?', proposalId)
  return hydrateProposal(row)
}

export function createOptimizationProposal(db: DatabaseSync, input: {
  fingerprint?: string | null
  source?: OptimizationSource
  category: OptimizationCategory
  title: string
  rationale: string
  impact?: OptimizationImpact
  actionKind: OptimizationActionKind
  payload?: Record<string, unknown>
}): { proposal: OptimizationProposal; created: boolean } {
  const category = input.category
  if (!allowedCategories.has(category)) fail('优化分类无效')
  const actionKind = input.actionKind
  if (!allowedActionKinds.has(actionKind)) fail('优化动作类型无效')
  const source: OptimizationSource = input.source && allowedSources.has(input.source) ? input.source : 'main_bot'
  const impact: OptimizationImpact = input.impact && allowedImpacts.has(input.impact) ? input.impact : 'low'
  const title = required(input.title, '优化标题').slice(0, 160)
  const rationale = required(input.rationale, '优化依据').slice(0, 1200)
  const payload = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload) ? input.payload : {}
  const fingerprint = typeof input.fingerprint === 'string' && input.fingerprint.trim() ? input.fingerprint.trim().slice(0, 160) : null

  if (fingerprint) {
    const existing = one(db, `SELECT * FROM optimization_proposals WHERE fingerprint=? AND status IN ('pending','dismissed') ORDER BY updatedAt DESC LIMIT 1`, fingerprint)
    if (existing) return { proposal: hydrateProposal(existing), created: false }
  }

  const ts = now()
  const proposalId = id()
  db.prepare(`
    INSERT INTO optimization_proposals(id, fingerprint, source, category, title, rationale, impact, actionKind, payload, status, rollbackSnapshot, appliedAt, revertedAt, createdAt, updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,'pending',NULL,NULL,NULL,?,?)
  `).run(proposalId, fingerprint, source, category, title, rationale, impact, actionKind, JSON.stringify(payload), ts, ts)
  changed(db, 'optimization', { id: proposalId, action: 'created' })
  return { proposal: getOptimization(db, proposalId), created: true }
}

export function dismissOptimizationProposal(db: DatabaseSync, proposalId: string): OptimizationProposal {
  const current = getOptimization(db, proposalId)
  if (current.status !== 'pending') fail('仅待处理提案可以忽略', 409)
  const ts = now()
  db.prepare(`UPDATE optimization_proposals SET status='dismissed', updatedAt=? WHERE id=?`).run(ts, proposalId)
  changed(db, 'optimization', { id: proposalId, action: 'dismissed' })
  return getOptimization(db, proposalId)
}

export function updateModelSafeParams(dir: string, modelId: string, patch: Record<string, unknown>, plugins?: PluginHost) {
  const current = modelSettings(dir, plugins?.providers())
  const existing = current.models.find(m => m.id === modelId) as any
  if (!existing) fail('主聊模型配置不存在', 404)
  if (existing.protocol === 'codex' || existing.protocol === 'plugin') fail('仅自定义 API 模型支持参数调优', 409)
  const cleanPatch: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    if (!safeModelParamKeys.has(k)) continue
    cleanPatch[k] = v
  }
  if (!Object.keys(cleanPatch).length) fail('未提供可调整的模型参数')
  const merged = {
    action: 'save',
    id: existing.id,
    name: existing.name,
    providerPreset: existing.providerPreset,
    protocol: existing.protocol,
    baseUrl: existing.baseUrl,
    model: existing.model,
    auth: existing.auth,
    keyEnv: existing.keyEnv,
    secretHeaderEnvs: existing.secretHeaderEnvs,
    chatPath: existing.chatPath,
    modelsPath: existing.modelsPath,
    headers: existing.headers,
    inputChars: existing.inputChars,
    contextWindow: existing.contextWindow,
    outputTokens: existing.outputTokens,
    timeoutMs: existing.timeoutMs,
    connectTimeoutMs: existing.connectTimeoutMs,
    streamIdleTimeoutMs: existing.streamIdleTimeoutMs,
    outputLimitField: existing.outputLimitField,
    temperature: existing.temperature,
    sampling: existing.sampling,
    reasoning: existing.reasoning,
    compat: existing.compat,
    cache: existing.cache,
    extraBody: existing.extraBody,
    omitBodyFields: existing.omitBodyFields,
    structured: existing.structured,
    tools: existing.tools,
    vision: existing.vision,
    stream: existing.stream,
    allowLanHttp: existing.allowLanHttp,
    shareProject: existing.shareProject,
    sharePersonal: existing.sharePersonal,
    shareAttachments: existing.shareAttachments,
    ...cleanPatch
  }
  const rollback: Record<string, unknown> = { id: existing.id }
  for (const k of Object.keys(cleanPatch)) rollback[k] = existing[k]
  const updated = updateModelSettings(dir, merged, plugins?.providers())
  return { updated, rollback }
}

export function applyOptimizationProposal(db: DatabaseSync, dir: string, proposalId: string, opts: { plugins?: PluginHost } = {}): {
  proposal: OptimizationProposal
  result: unknown
  asyncAction?: { kind: 'compact_thread' | 'dream_run'; threadId?: string }
} {
  const proposal = getOptimization(db, proposalId)
  if (proposal.status !== 'pending') fail('该优化提案当前不是待处理状态', 409)
  const p = proposal.payload || {}
  let rollbackSnapshot: Record<string, unknown> | null = null
  let result: unknown = null
  let asyncAction: { kind: 'compact_thread' | 'dream_run'; threadId?: string } | undefined

  if (proposal.actionKind === 'context_settings') {
    const before = contextSettings(dir)
    const saved = saveContextSettings(dir, p, {
      summarizers: opts.plugins?.summarizers?.().map((s: any) => s.id),
      embeddings: opts.plugins?.embeddingProviders?.().map((e: any) => e.id)
    })
    rollbackSnapshot = { kind: 'context_settings', before }
    result = saved
    changed(db, 'context', { action: 'settings' })
  } else if (proposal.actionKind === 'chat_policy') {
    const before = chatPolicy(dir)
    const saved = saveChatPolicy(dir, p)
    rollbackSnapshot = { kind: 'chat_policy', before }
    result = saved
  } else if (proposal.actionKind === 'model_params') {
    const modelId = required(p.modelId ?? p.id, 'modelId')
    const patch = (p.params && typeof p.params === 'object' ? p.params : p) as Record<string, unknown>
    const out = updateModelSafeParams(dir, modelId, patch, opts.plugins)
    rollbackSnapshot = { kind: 'model_params', modelId, before: out.rollback }
    result = out.updated
    changed(db, 'instance', {})
  } else if (proposal.actionKind === 'bot_settings') {
    const instanceId = required(p.instanceId, 'instanceId')
    const before = botSettings(db, instanceId)
    const saved = saveBotSettings(db, instanceId, p.settings ?? p)
    rollbackSnapshot = { kind: 'bot_settings', instanceId, before }
    result = saved
    changed(db, 'instance', { instanceId })
  } else if (proposal.actionKind === 'persona_append') {
    const rule = required(p.text ?? p.rule, '人格补充规则')
    const before = persona(dir)
    const nextText = before.text.includes(rule) ? before.text : `${before.text}\n- ${rule}`
    if (nextText.length > 4000) fail('追加后人格内容超过 4000 字符上限')
    const saved = savePersona(dir, { text: nextText })
    rollbackSnapshot = { kind: 'persona', before }
    result = saved
  } else if (proposal.actionKind === 'persona_replace') {
    const text = required(p.text, '人格内容')
    const before = persona(dir)
    const saved = savePersona(dir, { text })
    rollbackSnapshot = { kind: 'persona', before }
    result = saved
  } else if (proposal.actionKind === 'compact_thread') {
    const threadId = typeof p.threadId === 'string' && p.threadId.trim() ? p.threadId.trim() : undefined
    asyncAction = { kind: 'compact_thread', threadId }
    result = { queued: true, action: 'compact_thread', threadId }
  } else if (proposal.actionKind === 'dream_run') {
    const threadId = typeof p.threadId === 'string' && p.threadId.trim() ? p.threadId.trim() : undefined
    asyncAction = { kind: 'dream_run', threadId }
    result = { queued: true, action: 'dream_run', threadId }
  } else if (proposal.actionKind === 'advisory') {
    result = { acknowledged: true }
  }

  const ts = now()
  db.prepare(`
    UPDATE optimization_proposals
    SET status='applied', rollbackSnapshot=?, appliedAt=?, updatedAt=?
    WHERE id=?
  `).run(rollbackSnapshot ? JSON.stringify(rollbackSnapshot) : null, ts, ts, proposalId)
  changed(db, 'optimization', { id: proposalId, action: 'applied' })
  return { proposal: getOptimization(db, proposalId), result, asyncAction }
}

function readLiveConfigForSnapshot(dir: string, db: DatabaseSync, snap: any, plugins?: PluginHost): Record<string, unknown> | null {
  if (!snap || typeof snap !== 'object') return null
  if (snap.kind === 'context_settings') return contextSettings(dir) as unknown as Record<string, unknown>
  if (snap.kind === 'model_params' && snap.modelId) {
    const ms = modelSettings(dir, plugins?.providers())
    const found = ms.models.find(m => m.id === snap.modelId) as Record<string, unknown> | undefined
    return found ?? null
  }
  if (snap.kind === 'bot_settings' && snap.instanceId) {
    return botSettings(db, String(snap.instanceId)) as unknown as Record<string, unknown>
  }
  return null
}

function extractAppliedTrialValues(proposal: OptimizationProposal, appliedResult: any, dir: string, db: DatabaseSync, plugins?: PluginHost): Record<string, unknown> {
  const p = proposal.payload || {}
  if (proposal.actionKind === 'context_settings') {
    const live = (appliedResult && typeof appliedResult === 'object' ? appliedResult : contextSettings(dir)) as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(p)) {
      if (k in live) out[k] = live[k]
    }
    return out
  }
  if (proposal.actionKind === 'model_params') {
    const modelId = String(p.modelId ?? p.id ?? '')
    const patch = (p.params && typeof p.params === 'object' ? p.params : p) as Record<string, unknown>
    const ms = modelSettings(dir, plugins?.providers())
    const live = ms.models.find(m => m.id === modelId) as Record<string, unknown> | undefined
    const out: Record<string, unknown> = {}
    if (live) {
      for (const k of Object.keys(patch)) {
        if (safeModelParamKeys.has(k) && k in live) out[k] = live[k]
      }
    }
    return out
  }
  if (proposal.actionKind === 'bot_settings') {
    const instanceId = String(p.instanceId ?? '')
    const settingsPatch = (p.settings && typeof p.settings === 'object' ? p.settings : p) as Record<string, unknown>
    const live = botSettings(db, instanceId) as unknown as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(settingsPatch)) {
      if (k !== 'instanceId' && k in live) out[k] = live[k]
    }
    return out
  }
  return {}
}

function hasObservableMetrics(metrics?: Record<string, unknown> | null): boolean {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return false
  const entries = Object.entries(metrics).filter(([, v]) => v !== undefined && v !== null && v !== '')
  return entries.length > 0
}

export function revertOptimizationProposal(
  db: DatabaseSync,
  dir: string,
  proposalId: string,
  opts: { plugins?: PluginHost; preserveUserEditsAgainst?: Record<string, unknown> } = {}
): {
  proposal: OptimizationProposal
  result: unknown
  preservedUserFields: string[]
} {
  const proposal = getOptimization(db, proposalId)
  if (proposal.status !== 'applied') fail('仅已应用的优化提案支持回滚', 409)
  const snap = proposal.rollbackSnapshot as any
  if (!snap || typeof snap !== 'object') fail('该优化提案没有可恢复的配置快照', 409)

  const preservedUserFields: string[] = []
  const appliedValues = opts.preserveUserEditsAgainst ?? proposal.trialState?.appliedValues ?? undefined
  let result: unknown = null

  if (snap.kind === 'context_settings') {
    if (appliedValues && Object.keys(appliedValues).length > 0) {
      const live = contextSettings(dir) as unknown as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      for (const [k, trialVal] of Object.entries(appliedValues)) {
        if (JSON.stringify(live[k]) === JSON.stringify(trialVal)) {
          patch[k] = snap.before?.[k]
        } else {
          preservedUserFields.push(k)
        }
      }
      result = Object.keys(patch).length
        ? saveContextSettings(dir, patch, {
            summarizers: opts.plugins?.summarizers?.().map((s: any) => s.id),
            embeddings: opts.plugins?.embeddingProviders?.().map((e: any) => e.id)
          })
        : live
    } else {
      result = saveContextSettings(dir, snap.before, {
        summarizers: opts.plugins?.summarizers?.().map((s: any) => s.id),
        embeddings: opts.plugins?.embeddingProviders?.().map((e: any) => e.id)
      })
    }
    changed(db, 'context', { action: 'settings' })
  } else if (snap.kind === 'chat_policy') {
    result = saveChatPolicy(dir, snap.before)
  } else if (snap.kind === 'model_params') {
    if (appliedValues && Object.keys(appliedValues).length > 0) {
      const live = readLiveConfigForSnapshot(dir, db, snap, opts.plugins)
      const patch: Record<string, unknown> = {}
      for (const [k, trialVal] of Object.entries(appliedValues)) {
        if (!live || JSON.stringify(live[k]) === JSON.stringify(trialVal)) {
          patch[k] = snap.before?.[k]
        } else {
          preservedUserFields.push(k)
        }
      }
      result = Object.keys(patch).length
        ? updateModelSafeParams(dir, snap.modelId, patch, opts.plugins).updated
        : modelSettings(dir, opts.plugins?.providers())
    } else {
      result = updateModelSafeParams(dir, snap.modelId, snap.before, opts.plugins).updated
    }
    changed(db, 'instance', {})
  } else if (snap.kind === 'bot_settings') {
    if (appliedValues && Object.keys(appliedValues).length > 0) {
      const live = botSettings(db, String(snap.instanceId)) as unknown as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      for (const [k, trialVal] of Object.entries(appliedValues)) {
        if (JSON.stringify(live[k]) === JSON.stringify(trialVal)) {
          patch[k] = snap.before?.[k]
        } else {
          preservedUserFields.push(k)
        }
      }
      result = Object.keys(patch).length ? saveBotSettings(db, snap.instanceId, patch) : live
    } else {
      result = saveBotSettings(db, snap.instanceId, snap.before)
    }
    changed(db, 'instance', { instanceId: snap.instanceId })
  } else if (snap.kind === 'persona') {
    result = snap.before?.source === 'default'
      ? savePersona(dir, { reset: true })
      : savePersona(dir, { text: snap.before?.text })
  } else {
    fail('该优化类型不支持自动回滚', 409)
  }

  const ts = now()
  db.prepare(`UPDATE optimization_proposals SET status='reverted', revertedAt=?, updatedAt=? WHERE id=?`).run(ts, ts, proposalId)
  changed(db, 'optimization', { id: proposalId, action: 'reverted', preservedUserFields })
  return { proposal: getOptimization(db, proposalId), result, preservedUserFields }
}

const autonomousTrialActionKinds = new Set<OptimizationActionKind>(['context_settings', 'model_params', 'bot_settings'])
const forbiddenTrialModelKeys = new Set(['shareProject', 'sharePersonal', 'shareAttachments', 'allowLanHttp', 'baseUrl', 'keyEnv', 'headers'])
const forbiddenTrialBotKeys = new Set(['allowedProjects', 'allowExternalShare', 'directChat', 'canDelegate', 'allowedPlugins', 'permissions'])

/**
 * Validates whether an optimization proposal is eligible for autonomous low-risk reversible trial:
 * strictly blocks persona edits, chat_policy (permissions/hard budgets), non-low impact changes,
 * and model/bot permission or data-sharing flags.
 */
export function assertLowRiskTrialEligible(proposal: OptimizationProposal) {
  if (proposal.impact !== 'low') {
    fail('仅低影响（impact=low）的可回退参数优化允许低风险试用，高/中影响变更须人工确认', 403)
  }
  if (!autonomousTrialActionKinds.has(proposal.actionKind)) {
    fail(`优化类型「${proposal.actionKind}」涉及人格、权限策略或非可回退动作，禁止自动试用`, 403)
  }
  const payload = proposal.payload || {}
  if (proposal.actionKind === 'model_params') {
    const patch = (payload.params && typeof payload.params === 'object' ? payload.params : payload) as Record<string, unknown>
    const forbidden = Object.keys(patch).filter(k => forbiddenTrialModelKeys.has(k))
    if (forbidden.length) {
      fail(`自动试用禁止修改模型数据共享或连接边界字段：${forbidden.join(', ')}`, 403)
    }
  }
  if (proposal.actionKind === 'bot_settings') {
    const settings = (payload.settings && typeof payload.settings === 'object' ? payload.settings : payload) as Record<string, unknown>
    const forbidden = Object.keys(settings).filter(k => forbiddenTrialBotKeys.has(k))
    if (forbidden.length) {
      fail(`自动试用禁止修改 Bot 授权与外部分享边界字段：${forbidden.join(', ')}`, 403)
    }
  }
}

export function startLowRiskTrial(
  db: DatabaseSync,
  dir: string,
  proposalId: string,
  opts: { baselineMetrics?: Record<string, unknown>; plugins?: PluginHost; actor?: 'user' | 'system' } = {}
): { proposal: OptimizationProposal; result: unknown } {
  const proposal = getOptimization(db, proposalId)
  assertLowRiskTrialEligible(proposal)
  if (proposal.status !== 'pending') fail('仅待处理提案可进入低风险试用', 409)
  const applied = applyOptimizationProposal(db, dir, proposalId, { plugins: opts.plugins })
  if (!applied.proposal.rollbackSnapshot) {
    fail('该提案缺少配置快照，无法作为可回退试用运行', 409)
  }
  const appliedValues = extractAppliedTrialValues(proposal, applied.result, dir, db, opts.plugins)
  const ts = now()
  const trialState: OptimizationTrialState = {
    status: 'active',
    ...(opts.baselineMetrics ? { baselineMetrics: opts.baselineMetrics } : {}),
    appliedValues,
    startedBy: opts.actor ?? 'user',
    startedAt: ts,
    concludedAt: null
  }
  db.prepare(`UPDATE optimization_proposals SET trialState=?, updatedAt=? WHERE id=?`)
    .run(JSON.stringify(trialState), ts, proposalId)
  changed(db, 'optimization', { id: proposalId, action: 'trial_started' })
  return { proposal: getOptimization(db, proposalId), result: applied.result }
}

export function concludeLowRiskTrial(
  db: DatabaseSync,
  dir: string,
  proposalId: string,
  opts: {
    improved: boolean
    afterMetrics?: Record<string, unknown>
    reason?: string
    plugins?: PluginHost
    actor?: 'user' | 'system'
  }
): { proposal: OptimizationProposal; outcome: 'kept' | 'reverted'; result: unknown; preservedUserFields?: string[] } {
  const proposal = getOptimization(db, proposalId)
  if (proposal.status !== 'applied' || proposal.trialState?.status !== 'active') {
    fail('该优化提案当前不在活跃试用状态', 409)
  }
  const ts = now()
  const baselineMetrics = proposal.trialState.baselineMetrics
  const afterMetrics = opts.afterMetrics
  const hasBeforeAfter = hasObservableMetrics(baselineMetrics) && hasObservableMetrics(afterMetrics)
  const metricsUnchanged = hasBeforeAfter && JSON.stringify(baselineMetrics) === JSON.stringify(afterMetrics)

  // Verify real before/after observation before keeping: bare `improved: true` without before/after metrics
  // (or unchanged metrics on autonomous background conclude) must NOT auto-keep.
  let canKeep = opts.improved === true
  let forcedRevertReason: string | null = null
  if (canKeep && !hasBeforeAfter) {
    canKeep = false
    forcedRevertReason = '缺少真实前后观察指标（baselineMetrics / afterMetrics），不能仅凭 improved=true 自动保留，已恢复稳定配置。'
  } else if (canKeep && opts.actor === 'system' && metricsUnchanged) {
    canKeep = false
    forcedRevertReason = '试用前后观察指标无变化，后台自动试用未获改善证据，已恢复稳定配置。'
  }

  if (canKeep) {
    const nextTrial: OptimizationTrialState = {
      ...proposal.trialState,
      status: 'kept',
      ...(afterMetrics ? { afterMetrics } : {}),
      improved: true,
      ...(opts.reason ? { reason: opts.reason.trim().slice(0, 600) } : {}),
      concludedAt: ts
    }
    db.prepare(`UPDATE optimization_proposals SET trialState=?, updatedAt=? WHERE id=?`)
      .run(JSON.stringify(nextTrial), ts, proposalId)
    changed(db, 'optimization', { id: proposalId, action: 'trial_kept' })
    return { proposal: getOptimization(db, proposalId), outcome: 'kept', result: null }
  }
  const reverted = revertOptimizationProposal(db, dir, proposalId, {
    plugins: opts.plugins,
    preserveUserEditsAgainst: proposal.trialState.appliedValues
  })
  const baseReason = forcedRevertReason || opts.reason?.trim().slice(0, 600) || '试用未产生可验证改善或发生退化，已自动恢复配置快照。'
  const preservedNote = reverted.preservedUserFields.length
    ? `（检测到用户在试用期间手动修改了 ${reverted.preservedUserFields.join('、')}，已保留用户新配置未覆盖）`
    : ''
  const nextTrial: OptimizationTrialState = {
    ...proposal.trialState,
    status: 'reverted',
    ...(afterMetrics ? { afterMetrics } : {}),
    ...(reverted.preservedUserFields.length ? { preservedUserFields: reverted.preservedUserFields } : {}),
    improved: false,
    reason: `${baseReason}${preservedNote}`.slice(0, 600),
    concludedAt: ts
  }
  db.prepare(`UPDATE optimization_proposals SET trialState=?, updatedAt=? WHERE id=?`)
    .run(JSON.stringify(nextTrial), ts, proposalId)
  changed(db, 'optimization', { id: proposalId, action: 'trial_reverted', preservedUserFields: reverted.preservedUserFields })
  return {
    proposal: getOptimization(db, proposalId),
    outcome: 'reverted',
    result: reverted.result,
    preservedUserFields: reverted.preservedUserFields
  }
}

export function listActiveTrials(db: DatabaseSync): OptimizationProposal[] {
  const rows = db.prepare(`
    SELECT * FROM optimization_proposals
    WHERE status='applied' AND trialState IS NOT NULL AND json_extract(trialState,'$.status')='active'
    ORDER BY updatedAt DESC
  `).all()
  return rows.map(hydrateProposal)
}

export function unifiedWorkbenchConfig(db: DatabaseSync, dir: string, opts: {
  scope?: string
  threadId?: string | null
  plugins?: PluginHost
  desktopStatus?: unknown
} = {}) {
  const scope = opts.scope && opts.scope !== 'all' ? opts.scope : 'all'
  const out: Record<string, unknown> = { scope }

  if (scope === 'all' || scope === 'models') {
    const ms = modelSettings(dir, opts.plugins?.providers())
    out.models = {
      activeId: ms.activeId,
      activeName: ms.models.find(m => m.id === ms.activeId)?.name ?? ms.activeId,
      items: ms.models.map((m: any) => ({
        id: m.id,
        name: m.name,
        protocol: m.protocol,
        model: m.model ?? null,
        baseUrl: m.baseUrl ?? null,
        disabled: Boolean(m.disabled),
        hasKey: Boolean(m.hasKey),
        keyEnv: m.keyEnv ?? null,
        structured: Boolean(m.structured),
        tools: Boolean(m.tools),
        vision: Boolean(m.vision),
        stream: Boolean(m.stream),
        inputChars: m.inputChars ?? null,
        contextWindow: m.contextWindow ?? null,
        outputTokens: m.outputTokens ?? null,
        timeoutMs: m.timeoutMs ?? null,
        temperature: m.temperature ?? null,
        shareProject: Boolean(m.shareProject),
        sharePersonal: Boolean(m.sharePersonal),
        shareAttachments: Boolean(m.shareAttachments)
      }))
    }
  }

  if (scope === 'all' || scope === 'context' || scope === 'thread') {
    const ctxCfg = contextSettings(dir)
    const dream = dreamingStatus(db, dir)
    let currentThread: unknown = null
    if (opts.threadId) {
      try { currentThread = contextStatus(db, dir, opts.threadId, opts.plugins) } catch {}
    }
    out.context = { settings: ctxCfg, dreaming: dream, currentThread }
  }

  if (scope === 'all' || scope === 'policy') {
    out.policy = chatPolicy(dir)
  }

  if (scope === 'all' || scope === 'persona') {
    out.persona = persona(dir)
  }

  if (scope === 'all' || scope === 'bots') {
    out.bots = listBots(db, dir).map(bot => ({
      id: bot.id,
      name: bot.settings.name || bot.name,
      adapterKey: bot.adapterKey,
      online: bot.online,
      workspaceRef: bot.workspaceRef,
      lastSeen: bot.lastSeen,
      settings: bot.settings,
      capabilities: {
        sessionList: Boolean(bot.capabilities?.sessionList),
        nativeHistory: Boolean(bot.capabilities?.nativeHistory),
        usage: Boolean(bot.capabilities?.usage),
        modelCount: Array.isArray(bot.capabilities?.models) ? bot.capabilities.models.length : 0,
        error: bot.capabilities?.error ?? null
      }
    }))
  }

  if (scope === 'all' || scope === 'automations') {
    const goalsCount = Number(one(db, 'SELECT COUNT(*) AS n FROM goals')?.n ?? 0)
    const activeGoals = Number(one(db, "SELECT COUNT(*) AS n FROM goals WHERE status IN ('ready','running','waiting_dependency','waiting_schedule')")?.n ?? 0)
    const blockedGoals = Number(one(db, "SELECT COUNT(*) AS n FROM goals WHERE status IN ('blocked','failed','budget_paused')")?.n ?? 0)
    const schedulesCount = Number(one(db, 'SELECT COUNT(*) AS n FROM automation_schedules')?.n ?? 0)
    const activeSchedules = Number(one(db, "SELECT COUNT(*) AS n FROM automation_schedules WHERE state='active'")?.n ?? 0)
    out.automations = { goalsCount, activeGoals, blockedGoals, schedulesCount, activeSchedules }
  }

  if (scope === 'all' || scope === 'plugins') {
    out.plugins = opts.plugins
      ? opts.plugins.list().plugins.map(p => ({
        id: p.id,
        name: p.current?.manifest.name || p.pending?.manifest.name || p.id,
        enabled: p.enabled,
        loaded: p.loaded,
        hasPending: Boolean(p.pending),
        tools: p.tools,
        skills: p.skills,
        error: p.error ?? null
      }))
      : []
  }

  if (scope === 'all' || scope === 'desktop') {
    out.desktop = opts.desktopStatus ?? null
  }

  if (scope === 'all' || scope === 'optimizations') {
    out.optimizations = listOptimizations(db, { status: 'pending', limit: 20 })
    out.activeTrials = listActiveTrials(db)
  }

  return out
}

export function diagnoseWorkbench(db: DatabaseSync, dir: string, opts: {
  threadId?: string | null
  plugins?: PluginHost
  recordProposals?: boolean
} = {}): WorkbenchDiagnostics {
  const recordProposals = opts.recordProposals !== false
  const findings: DiagnosticFinding[] = []
  const createdProposals: OptimizationProposal[] = []
  let score = 100

  const addProposal = (input: Parameters<typeof createOptimizationProposal>[1]): string | undefined => {
    if (!recordProposals) return undefined
    const res = createOptimizationProposal(db, { ...input, source: 'diagnostic' })
    if (res.created) createdProposals.push(res.proposal)
    return res.proposal.id
  }

  // 1. Model health & latency/UX alignment
  const ms = modelSettings(dir, opts.plugins?.providers())
  const activeModel = ms.models.find(m => m.id === ms.activeId) as any
  if (activeModel && activeModel.protocol !== 'codex' && activeModel.protocol !== 'plugin') {
    if (!activeModel.stream) {
      score -= 6
      const proposalId = addProposal({
        fingerprint: `diag:model-stream:${activeModel.id}`,
        category: 'model',
        title: `为「${activeModel.name}」开启流式响应`,
        rationale: '当前主聊模型关闭了流式输出，回复较长时会出现较长时间空白等待。开启流式接口可显著改善对话交互体验。',
        impact: 'low',
        actionKind: 'model_params',
        payload: { modelId: activeModel.id, params: { stream: true } }
      })
      findings.push({
        id: 'model-stream-off',
        severity: 'info',
        category: 'model',
        title: `主聊模型「${activeModel.name}」未启用流式输出`,
        detail: '开启流式输出后可边生成边阅读，降低等待感。',
        proposalId
      })
    }
    if (typeof activeModel.outputTokens === 'number' && activeModel.outputTokens < 1600) {
      score -= 5
      const proposalId = addProposal({
        fingerprint: `diag:model-output:${activeModel.id}`,
        category: 'model',
        title: `提高「${activeModel.name}」输出上限至 2400`,
        rationale: `当前输出令牌预算仅 ${activeModel.outputTokens}，复杂回答和结构化方案容易被截断。`,
        impact: 'low',
        actionKind: 'model_params',
        payload: { modelId: activeModel.id, params: { outputTokens: 2400 } }
      })
      findings.push({
        id: 'model-output-low',
        severity: 'warn',
        category: 'model',
        title: `主聊模型输出预算偏小（${activeModel.outputTokens}）`,
        detail: '建议提升至 2400 以上以减少长回复截断。',
        proposalId
      })
    }
  }

  // 2. Context & Memory dreaming health
  const ctxCfg = contextSettings(dir)
  const policy = chatPolicy(dir)
  const mainThread = one(db, "SELECT id FROM threads WHERE instanceId='main' AND kind='main' LIMIT 1")
  const checkThreadId = opts.threadId || (mainThread?.id ? String(mainThread.id) : null)
  const userMessageCount = Number(one(db, "SELECT COUNT(*) AS n FROM messages m JOIN threads t ON t.id=m.threadId WHERE t.instanceId='main' AND m.role='user' AND m.kind='message'")?.n ?? 0)
  const pendingMemoryCandidates = Number(one(db, "SELECT COUNT(*) AS n FROM memory_candidates WHERE status='pending'")?.n ?? 0)

  if (checkThreadId) {
    try {
      const status = contextStatus(db, dir, checkThreadId, opts.plugins)
      const avail = Math.max(1, Number(status.budget?.availableInputTokens) || 1)
      const used = status.budget?.reportedUsage?.reported && status.budget.reportedUsage.inputTokens != null
        ? Number(status.budget.reportedUsage.inputTokens)
        : Number(status.budget?.estimatedInputTokens || 0)
      const ratio = used / avail
      const softRatio = Number(status.settings?.softThresholdRatio ?? 0.8)
      const maxTurns = Number(status.settings?.maxRecentTurns ?? 40)
      if (ratio >= softRatio || (status.messageCount >= maxTurns * 2 + 12 && (status.segments?.length ?? 0) === 0)) {
        score -= 10
        const proposalId = addProposal({
          fingerprint: `diag:compact:${checkThreadId}:${Math.floor(status.messageCount / 10)}`,
          category: 'context',
          title: '压缩当前长对话上下文以保持响应清晰',
          rationale: `当前会话已累计 ${status.messageCount} 条消息（上下文占用约 ${Math.round(ratio * 100)}%），归档早期分段可降低模型噪声且完整保留原文。`,
          impact: 'low',
          actionKind: 'compact_thread',
          payload: { threadId: checkThreadId }
        })
        findings.push({
          id: 'context-pressure',
          severity: 'warn',
          category: 'context',
          title: `当前主聊上下文较满（约 ${Math.round(ratio * 100)}%）`,
          detail: `共有 ${status.messageCount} 条消息、${status.segments?.length || 0} 个历史分段，建议执行一次无损上下文压缩。`,
          proposalId
        })
      }
      if (status.lastCompaction?.status === 'failed') {
        score -= 12
        findings.push({
          id: 'compaction-failed',
          severity: 'error',
          category: 'context',
          title: '最近一次上下文压缩失败',
          detail: status.lastCompaction.error || '请检查当前压缩模型或主聊模型配置。'
        })
      }
    } catch {}
  }

  if (!ctxCfg.dreamingEnabled && userMessageCount >= 8 && policy.memory) {
    score -= 6
    const proposalId = addProposal({
      fingerprint: 'diag:enable-dreaming',
      category: 'context',
      title: '开启后台记忆自动整理',
      rationale: `你已与小毛球交流 ${userMessageCount} 轮，但后台记忆整理尚未开启。开启后小毛球会定期从对话中提炼稳定偏好与项目约定供你审阅，不会自动覆盖确认事实。`,
      impact: 'low',
      actionKind: 'context_settings',
      payload: { dreamingEnabled: true }
    })
    findings.push({
      id: 'dreaming-disabled',
      severity: 'info',
      category: 'context',
      title: '后台记忆自动整理未开启',
      detail: '开启后可自动提炼长期偏好候选，减少重复说明。',
      proposalId
    })
  }

  if (pendingMemoryCandidates > 0) {
    findings.push({
      id: 'pending-memory-candidates',
      severity: 'info',
      category: 'context',
      title: `有 ${pendingMemoryCandidates} 条待核对记忆候选`,
      detail: '核对保存后，小毛球将在后续对话中更贴合你的偏好。'
    })
  }

  // 3. Chat Policy & Tool Budget friction
  const budgetPausedCount = Number(one(db, "SELECT COUNT(*) AS n FROM chat_jobs WHERE status='budget_paused'")?.n ?? 0)
  const currentBudget = policy.toolBudget ?? 10
  const hardLimit = policy.toolHardLimit ?? 100
  if (budgetPausedCount >= 1 && currentBudget < Math.min(40, hardLimit)) {
    score -= 8
    const suggested = Math.min(hardLimit, Math.max(20, currentBudget + 10))
    const proposalId = addProposal({
      fingerprint: `diag:tool-budget:${suggested}`,
      category: 'policy',
      title: `将每轮工具起始预算提高至 ${suggested}`,
      rationale: `检测到有 ${budgetPausedCount} 轮任务因工具预算上限（当前 ${currentBudget}）暂停。适当放宽起始预算可减少复杂任务的中途打断。`,
      impact: 'low',
      actionKind: 'chat_policy',
      payload: { toolBudget: suggested }
    })
    findings.push({
      id: 'budget-friction',
      severity: 'warn',
      category: 'policy',
      title: `近期有 ${budgetPausedCount} 次任务触发工具预算暂停`,
      detail: `当前每轮起始预算为 ${currentBudget}，建议提高到 ${suggested}。`,
      proposalId
    })
  }

  // 4. Work Bot fleet health & routing metadata
  const monitor = agentMonitor(db, dir, { days: 14 }, [])
  const onlineBots = monitor.instances.filter(b => b.online && b.settings.enabled).length
  const totalBots = monitor.instances.length
  const offlineEnabled = monitor.instances.filter(b => b.settings.enabled && !b.online)
  if (offlineEnabled.length) {
    score -= Math.min(18, offlineEnabled.length * 6)
    findings.push({
      id: 'bots-offline',
      severity: 'warn',
      category: 'bot',
      title: `${offlineEnabled.length} 个已启用的工作 Bot 当前离线`,
      detail: `离线列表：${offlineEnabled.map(b => b.name).join('、')}。可在「Agent 设置」测试连接或让小毛球排查。`
    })
  }
  const botsWithUncertain = monitor.instances.filter(b => b.uncertainRuns > 0)
  if (botsWithUncertain.length) {
    score -= 12
    findings.push({
      id: 'runs-uncertain',
      severity: 'error',
      category: 'maintenance',
      title: `存在待核对的原生运行状态`,
      detail: `涉及 Bot：${botsWithUncertain.map(b => `${b.name}(${b.uncertainRuns})`).join('、')}，建议核对原生回执。`
    })
  }
  const allBots = listBots(db, dir)
  const undescribed = allBots.filter(b => b.settings.enabled && !b.settings.description.trim())
  if (undescribed.length) {
    score -= 4
    findings.push({
      id: 'bots-no-description',
      severity: 'info',
      category: 'bot',
      title: `${undescribed.length} 个工作 Bot 尚未填写「擅长与用途」`,
      detail: `补充 ${undescribed.map(b => b.settings.name || b.name).join('、')} 的专长说明后，小毛球能更精准地自动路由与委派任务。`
    })
  }

  // 5. Automation & Goals health
  const blockedGoals = Number(one(db, "SELECT COUNT(*) AS n FROM goals WHERE status IN ('blocked','failed','budget_paused')")?.n ?? 0)
  const failedSchedules = Number(one(db, "SELECT COUNT(*) AS n FROM automation_schedules WHERE state IN ('failed','budget_paused')")?.n ?? 0)
  if (blockedGoals > 0) {
    score -= Math.min(15, blockedGoals * 8)
    findings.push({
      id: 'goals-blocked',
      severity: 'warn',
      category: 'automation',
      title: `${blockedGoals} 个持续目标处于阻塞或暂停状态`,
      detail: '可在自动化中心查看阻塞原因，或直接让小毛球分析并调整预算/条件。'
    })
  }
  if (failedSchedules > 0) {
    score -= Math.min(12, failedSchedules * 6)
    findings.push({
      id: 'schedules-failed',
      severity: 'warn',
      category: 'automation',
      title: `${failedSchedules} 个自动计划发生异常或预算暂停`,
      detail: '请检查触发条件、模型权限或计划预算。'
    })
  }

  score = Math.max(0, Math.min(100, score))
  const health: WorkbenchDiagnostics['health'] = score >= 85 ? 'healthy' : score >= 65 ? 'attention' : 'needs_action'
  const pendingOptimizations = Number(one(db, "SELECT COUNT(*) AS n FROM optimization_proposals WHERE status='pending'")?.n ?? 0)
  const summary = findings.length === 0
    ? '工作台运行状态良好，暂无需要调整的配置项。'
    : `共发现 ${findings.length} 项可关注状态，当前有 ${pendingOptimizations} 条可一键应用的优化建议。`

  const diagId = id()
  const ts = now()
  inTransaction(db, () => {
    db.prepare(`
      INSERT INTO self_diagnostics_log(id, health, score, summary, findingsJson, createdAt)
      VALUES(?,?,?,?,?,?)
    `).run(diagId, health, score, summary, JSON.stringify(findings), ts)
    db.prepare(`DELETE FROM self_diagnostics_log WHERE id NOT IN (SELECT id FROM self_diagnostics_log ORDER BY createdAt DESC LIMIT 30)`).run()
  })

  return {
    id: diagId,
    health,
    score,
    summary,
    metrics: {
      onlineBots,
      totalBots,
      pendingMemoryCandidates,
      budgetPausedCount,
      blockedGoals,
      failedSchedules,
      pendingOptimizations
    },
    findings,
    createdProposals,
    createdAt: ts
  }
}

export function latestDiagnostic(db: DatabaseSync) {
  const row = one(db, 'SELECT * FROM self_diagnostics_log ORDER BY createdAt DESC LIMIT 1')
  if (!row) return null
  return {
    id: String(row.id),
    health: row.health as WorkbenchDiagnostics['health'],
    score: Number(row.score),
    summary: String(row.summary),
    findings: JSON.parse(String(row.findingsJson || '[]')) as DiagnosticFinding[],
    createdAt: String(row.createdAt)
  }
}
