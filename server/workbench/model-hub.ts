import { historyBonus, routeHistory } from './history.ts'
import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { changed, fail, id, inTransaction, must, now, one, unpack } from '../db/primitives.ts'
import { modelSettings, selectedModel, type ModelConfig } from '../chat/model-settings.ts'
import { getAgentProvider } from '../agent-models/store.ts'
import { resolveAndValidateDispatch } from '../agent-models/resolver.ts'
import { getSubbot, resolveSubbotModel } from '../subbots/index.ts'
import { assertBotAllowed, registerApiBot, saveBotSettings } from '../tasks/bots.ts'
import { projectWorkspace } from '../tasks/index.ts'
import { probeCapability, probeHubModel } from '../chat/compatible.ts'
import { apiResponseUsage } from '../db/bot-usage.ts'
import { resolveLocalWallTime, zonedParts } from '../automation/schedule-time.ts'
import type { PluginHost } from '../plugins/host.ts'
import { body, instant, listPage, option, publicLink, str, strings, whole } from './inputs.ts'

export function recoverInterruptedHubBackgroundCalls(db: DatabaseSync) {
  db.exec("UPDATE model_hub_background_calls SET outcome='failed_or_uncertain' WHERE outcome='submitted'")
}

const capabilities = ['text', 'code', 'reasoning', 'research', 'tools', 'long_context', 'vision', 'structured', 'native_collaboration'] as const
export type Evidence = {
  kind: 'user' | 'official' | 'independent' | 'community' | 'local', url: string | null,
  at: string, publishedAt: string | null, expiresAt: string | null,
  version: string, capability: typeof capabilities[number], result: 'pass' | 'fail' | 'unknown',
  conditions: string, conclusion: string, confidence: 'low' | 'medium' | 'high', binding?: string,
  receiptId?: string, researchRunId?: string
}
type Channel = {
  name: string, source: string, sourceUrl: string | null, entitlement: string, notes: string,
  quotaOwner?: string | null,
  purpose: 'primary' | 'opportunity' | 'reserve', state: 'candidate' | 'available' | 'disabled',
  startsAt: string | null, expiresAt: string | null, timezone: string,
  concurrency: number | null, windowHours: number | null, reset?: 'daily' | 'monthly' | 'rolling',
  limit: number | null, unit: 'runs' | 'calls' | 'tokens',
  rpm: number | null, tpm: number | null, sessionCalls: number | null,
  unitCost: number | null, currency: string, paid: boolean, provenance: 'user' | 'official' | 'local' | 'estimate'
}
export type HubResearch = { enabled: boolean, capabilities: string[], originThreadId: string, instances: string[], maxCalls: number,
  itemId?: string, binding?: string, requestedAt?: string }

function researchAuthorization(db: DatabaseSync, projectId: string | null, input: Record<string, any>,
  value: unknown, instanceId: string, allowed?: ReadonlySet<string>): HubResearch {
  const details = body(value, '研究授权')
  const origin = must(db, "SELECT id FROM threads WHERE instanceId='main' AND projectId IS ? AND state<>'deleted' AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT 1",
    projectId, input.originThreadId ?? input.threadId ?? null, input.originThreadId ?? input.threadId ?? null)
  const requested = strings(details.capabilities ?? ['text'], '待研究能力', capabilities.length, 60)
  if (!requested.length || requested.some(c => !capabilities.includes(c as typeof capabilities[number]))) fail('待研究能力无效')
  const instances = [...new Set([instanceId, ...db.prepare('SELECT details FROM model_hub_routes WHERE projectId IS ?').all(projectId)
    .map(r => String(JSON.parse(String(r.details)).instanceId))].filter(key => key !== 'main' && (!allowed || allowed.has(key))))]
  return { enabled: boolean(details.enabled ?? true, '研究启用状态'), capabilities: requested, originThreadId: String(origin.id),
    instances, maxCalls: whole(details.maxCalls ?? 8, '研究任务调用预算', 1, 1000) }
}
type Route = {
  name: string, instanceId: string, modelRef: string, providerId: string | null,
  modelVersion: string, effort: string | null, enabled: boolean, taskTypes: string[],
  restrictions: string, evidence: Evidence[], recheckHours?: number | null, research?: HubResearch,
}
type RecordRow<T> = { id: string, revision: number, details: T, updatedAt: string }
type ChannelRow = RecordRow<Channel> & { retryUntil: number }
type RouteRow = RecordRow<Route> & { channelId: string, projectId: string | null }
type Candidate = {
  channel: ChannelRow, route: RouteRow, binding: string, adapter: string,
  taskType: string, reason: string, maxCalls: number, params: Record<string, unknown>, score: number
}

type Need = {
  projectId: string | null, taskType?: string, complexity?: 'routine' | 'complex' | 'critical',
  capabilities?: string[], instanceId?: string, routeId?: string, contextTokens?: number,
  maxCalls?: number, allowPaid?: boolean
  compareHistory?: boolean
  previousRunId?: string
  allowedInstances?: ReadonlySet<string>
  excludedRoutes?: ReadonlySet<string>
  requiredTools?: string[]
}

function getChannel(db: DatabaseSync, key: string): ChannelRow {
  return unpack(must(db, 'SELECT * FROM model_hub_channels WHERE id=?', key), ['details'])
}

export function getHubRoute(db: DatabaseSync, key: string, projectId: string | null): RouteRow {
  return unpack(must(db, 'SELECT * FROM model_hub_routes WHERE id=? AND projectId IS ?', key, projectId), ['details'])
}
const getRoute = getHubRoute

const positive = (v: unknown, label: string, high = 1_000_000_000) => v == null ? null : whole(v, label, 1, high)
const optional = (v: unknown, label: string, max = 120) => v == null || v === '' ? null : str(v, label, max)
const boolean = (v: unknown, label: string) => typeof v === 'boolean' ? v : fail(label + '须为布尔值')
const short = (v: unknown, label: string, max = 500) => v === '' || v == null ? '' : str(v, label, max)

function channelDetails(input: Record<string, any>): Channel {
  const timezone = str(input.timezone ?? 'Asia/Shanghai', '时区', 80)
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }) } catch { fail('时区无效') }
  const startsAt = instant(input.startsAt, '生效时间'), expiresAt = instant(input.expiresAt, '失效时间')
  if (startsAt && expiresAt && startsAt >= expiresAt) fail('失效时间须晚于生效时间')
  const limit = positive(input.limit, '额度上限'), windowHours = positive(input.windowHours, '滚动窗口小时数', 24 * 366)
  const reset = option(input.reset ?? 'rolling', ['daily', 'monthly', 'rolling'], '额度重置周期')
  if ((windowHours || reset !== 'rolling') && !limit) fail('设定重置周期时须填写额度上限')
  if (reset !== 'rolling' && windowHours) fail('自然周期与滚动窗口只能选一种')
  const unitCost = input.unitCost == null ? null : (typeof input.unitCost === 'number' && Number.isFinite(input.unitCost) && input.unitCost >= 0
    ? input.unitCost : fail('单价无效'))
  return {
    name: str(input.name, '渠道名称', 100), source: short(input.source, '渠道出处'), entitlement: short(input.entitlement, '套餐或账户权益'),
    sourceUrl: input.sourceUrl ? publicLink(input.sourceUrl) : null, notes: short(input.notes, '备注', 1600),
    quotaOwner: optional(input.quotaOwner, '共享额度归属', 160),
    purpose: option(input.purpose ?? 'reserve', ['primary', 'opportunity', 'reserve'], '用途'),
    state: option(input.state ?? 'candidate', ['candidate', 'available', 'disabled'], '渠道状态'),
    startsAt, expiresAt, timezone, concurrency: positive(input.concurrency, '并发', 100_000),
    limit, windowHours, reset, unit: option(input.unit ?? 'runs', ['runs', 'calls', 'tokens'], '额度单位'),
    rpm: positive(input.rpm, 'RPM'), tpm: positive(input.tpm, 'TPM'), sessionCalls: positive(input.sessionCalls, '每会话模型调用数'),
    unitCost, currency: short(input.currency, '币种', 12), paid: boolean(input.paid ?? false, '允许额外付费'),
    provenance: option(input.provenance ?? 'user', ['user', 'official', 'local', 'estimate'], '信息来源')
  }
}

function publicBinding(config: ModelConfig | undefined): string | null {
  if (!config) return null
  const {
    id, protocol, baseUrl, chatPath, model, tools, structured, vision, contextWindow, inputChars, outputTokens,
    sharePersonal, shareProject, shareAttachments, auth, compat, reasoning, cache, extraBody, omitBodyFields
  } = config
  return createHash('sha256').update(JSON.stringify([
    id, protocol, baseUrl, chatPath, model, tools, structured, vision,
    contextWindow, inputChars, outputTokens, sharePersonal, shareProject, shareAttachments,
    auth ?? null, compat ?? null, reasoning ?? null, cache ?? null, extraBody ?? null, omitBodyFields ?? null
  ])).digest('hex')
}

export function assertSeparateWorkApi(dir: string, config: NonNullable<ReturnType<typeof selectedModel>>) {
  const activeId = modelSettings(dir).activeId
  if (config.model.id === activeId) fail('工作模型与当前主聊使用同一配置', 409)
  if (activeId === 'codex' || activeId.startsWith('plugin:')) return
  let main: ReturnType<typeof selectedModel>
  try { main = selectedModel(dir, activeId) }
  catch (error) { if ((error as { status?: number }).status) return; throw error }
  if (config.apiKey && main?.apiKey === config.apiKey && new URL(main.model.baseUrl).origin === new URL(config.model.baseUrl).origin)
    fail('工作 API 与主聊在同一服务入口使用同一凭据，请改用已授权的独立工作资源', 409)
}

export function resolveHubBinding(db: DatabaseSync, dir: string, route: RouteRow, checkScope = true, plugins?: PluginHost) {
  const d = route.details
  const inst = must(db, 'SELECT id,adapterKey,profileId,online,capabilities FROM instances WHERE id=?', d.instanceId)
  const adapter = String(inst.adapterKey)
  if (checkScope) {
    if (!inst.online) fail('执行实例离线', 409)
    assertBotAllowed(db, d.instanceId, 'delegate', route.projectId)
    projectWorkspace(db, route.projectId, d.instanceId)
  }
  if (adapter === 'subbot' || adapter === 'model-api') {
    const ref = adapter === 'subbot' ? one(db, 'SELECT modelMode,modelId FROM subbots WHERE id=?', d.instanceId) : null
    if (adapter === 'subbot' ? ref?.modelMode !== 'explicit' || ref.modelId !== d.modelRef : inst.profileId !== d.modelRef)
      fail('实例须显式绑定当前登记的工作模型', 409)
    if (d.modelRef === 'codex' || d.modelRef.startsWith('plugin:') || d.modelRef === modelSettings(dir).activeId)
      fail('工作模型引用与主聊或无法隔离的运行层冲突', 409)
    const cfg = selectedModel(dir, d.modelRef)
    if (!cfg || cfg.model.model !== d.modelVersion || d.providerId || d.effort) fail('工作 API 模型和版本与宿主设置不匹配', 409)
    assertSeparateWorkApi(dir, cfg)
    if (adapter === 'subbot' && !resolveSubbotModel(dir, { modelMode: 'explicit', modelId: d.modelRef }, plugins).available)
      fail('小毛球工作配置不可用', 409)
    if (route.projectId ? !cfg.model.shareProject : !cfg.model.sharePersonal) fail('模型未获本任务范围的数据共享授权', 403)
    return { adapter, binding: publicBinding(cfg.model)!, config: cfg.model, params: { instanceId: d.instanceId } }
  }
  if (!['codex', 'dsh', 'hermes', 'antigravity'].includes(adapter) || !d.providerId || d.modelRef !== d.modelVersion)
    fail('原生组合须指定受支持的实例、供应商及准确的模型 ID', 409)
  const provider = getAgentProvider(db, dir, d.providerId)
  const plan = resolveAndValidateDispatch(db, dir, {
    instanceId: d.instanceId, requestedProviderId: d.providerId, requestedModelId: d.modelRef, requestedEffort: d.effort
  })
  if (plan.providerId !== d.providerId || plan.modelId !== d.modelRef) fail('宿主实际配置与原生组合不符', 409)
  // A native client can have an independent subscription. Its locally inherited
  // Codex login cannot establish separation from a Codex main chat.
  if (adapter === 'codex' && modelSettings(dir).activeId === 'codex' && provider.authMode !== 'api_key')
    fail('此原生 Codex 组合继承本机登录，宿主无法核对其权益与主聊的关系。请在 Agent 设置选择实际生效的独立 API 供应商，或选用其他工作资源', 409)
  const binding = JSON.stringify([adapter, plan.providerId, plan.modelId, plan.reasoningEffort, plan.expectedProviderKey,
    plan.appliedVersion, provider.baseUrl, provider.protocol, provider.updatedAt])
  return { adapter, binding, config: null, params: {
    instanceId: d.instanceId, providerId: d.providerId, modelId: d.modelRef, reasoningEffort: d.effort ?? undefined, selectionScope: 'run'
  } }
}
const resolveBinding = resolveHubBinding

const live = "('queued','running','waiting_input','cancelling','uncertain','dispatching')"
function windowStart(c: Channel, at: number) {
  let start = c.windowHours ? at - c.windowHours * 3_600_000 : 0
  if (c.reset === 'daily' || c.reset === 'monthly') {
    const { year, month, day } = zonedParts(at, c.timezone)
    start = resolveLocalWallTime({ year, month, day: c.reset === 'monthly' ? 1 : day, hour: 0, minute: 0 }, c.timezone).utcMs
  }
  return Math.max(start, c.startsAt ? Date.parse(c.startsAt) : 0)
}
function quotaChannels(db: DatabaseSync, channelId: string): string[] {
  const owner = getChannel(db, channelId).details.quotaOwner
  return owner ? db.prepare("SELECT id FROM model_hub_channels WHERE json_extract(details,'$.quotaOwner')=?").all(owner)
    .map(row => String(row.id)) : [channelId]
}
function quotaScope(db: DatabaseSync, channelId: string) {
  const ids = quotaChannels(db, channelId)
  return { ids, sql: ids.map(() => '?').join(',') }
}
function observed(db: DatabaseSync, channelId: string, since: number) {
  const { ids, sql } = quotaScope(db, channelId)
  const api = must(db, `SELECT count(*) AS calls, coalesce(sum(coalesce(totalTokens,reservedTokens)),0) AS tokens,
    count(totalTokens) AS reported FROM (
      SELECT c.totalTokens,c.reservedTokens FROM model_hub_calls c JOIN model_hub_runs m USING(runId)
        WHERE m.channelId IN (${sql}) AND c.startedAt>=?
      UNION ALL SELECT totalTokens,reservedTokens FROM model_hub_background_calls WHERE channelId IN (${sql}) AND startedAt>=?
    )`, ...ids, since, ...ids, since)
  const native = must(db, `SELECT count(*) AS runs,count(u.totalTokens) AS reported,coalesce(sum(u.totalTokens),0) AS tokens
    FROM model_hub_runs m JOIN runs r ON r.id=m.runId JOIN instances i ON i.id=r.instanceId
    LEFT JOIN bot_usage_receipts u ON u.runId=r.id WHERE m.channelId IN (${sql}) AND m.reservedAt>=?
    AND i.adapterKey NOT IN ('subbot','model-api')`, ...ids, since)
  return { ...api, tokens: Number(api.tokens) + Number(native.tokens), nativeRuns: Number(native.runs),
    reported: Number(api.reported) + Number(native.reported),
    callsKnown: Number(native.runs) === 0, tokensKnown: Number(native.runs) === Number(native.reported) && Number(api.calls) === Number(api.reported),
    quotaChannels: ids }
}

function availableChannel(db: DatabaseSync, channel: ChannelRow, at: number, addSlot: boolean) {
  const c = channel.details
  if (c.state !== 'available') fail(c.state === 'candidate' ? '候选渠道尚未获准调度' : '渠道已停用', 409)
  if (c.startsAt && Date.parse(c.startsAt) > at) fail('渠道尚未生效', 409)
  if (c.expiresAt && Date.parse(c.expiresAt) <= at) fail('渠道已到期', 409)
  if (channel.retryUntil > at) fail('渠道限流，等待至 ' + new Date(channel.retryUntil).toISOString(), 429)
  if (addSlot && c.concurrency != null) {
    const { ids, sql } = quotaScope(db, channel.id)
    const active = must(db, `SELECT (SELECT count(*) FROM model_hub_runs m JOIN runs r ON r.id=m.runId
      WHERE m.channelId IN (${sql}) AND r.status IN ${live}) +
      (SELECT count(*) FROM model_hub_background_calls WHERE channelId IN (${sql}) AND outcome='submitted') AS n`, ...ids, ...ids)
    if (Number(active.n) >= c.concurrency) fail('渠道并发已占满', 409)
  }
}

function capacity(db: DatabaseSync, channel: ChannelRow, at: number, maxTokens: number, isStart: boolean, sessionRun?: string) {
  const c = channel.details
  const { ids, sql } = quotaScope(db, channel.id)
  const current = observed(db, channel.id, windowStart(c, at))
  if ((!current.callsKnown && (c.rpm != null || c.limit != null && c.unit === 'calls')) ||
      (!current.tokensKnown && current.nativeRuns > 0 && (c.tpm != null || c.limit != null && c.unit === 'tokens')))
    fail('共享权益包含无法准确观测的原生消耗，不能按可见的零值继续使用受限额度', 409)
  if (c.limit !== null) {
    const usage = c.unit === 'runs'
      ? Number(must(db, `SELECT (SELECT count(*) FROM model_hub_runs m JOIN runs r ON r.id=m.runId
           WHERE channelId IN (${sql}) AND reservedAt>=? AND (r.status NOT IN ('cancelled','blocked','failed') OR
           EXISTS(SELECT 1 FROM commands cmd WHERE cmd.runId=m.runId AND cmd.kind='run' AND cmd.status IN ('done','sent','uncertain')) OR
           EXISTS(SELECT 1 FROM model_hub_calls ca WHERE ca.runId=m.runId))) +
           (SELECT count(*) FROM model_hub_background_calls WHERE channelId IN (${sql}) AND ordinal=1 AND startedAt>=?) AS n`,
           ...ids, windowStart(c, at), ...ids, windowStart(c, at)).n)
      : Number(current[c.unit])
    const increment = c.unit === 'runs' ? Number(isStart) : c.unit === 'tokens' ? maxTokens : 1
    if (usage + increment > c.limit) fail('渠道当前周期额度不足', 409)
  }
  if (c.rpm != null || c.tpm != null) {
    const minute = observed(db, channel.id, at - 60_000)
    if (c.rpm != null && Number(minute.calls) >= c.rpm) fail('渠道 RPM 暂无余量', 429)
    if (c.tpm != null && Number(minute.tokens) + maxTokens > c.tpm) fail('渠道 TPM 暂无余量', 429)
  }
  if (sessionRun && c.sessionCalls != null) {
    const session = must(db, `SELECT count(*) AS n FROM model_hub_calls c JOIN model_hub_runs h ON h.runId=c.runId
      JOIN runs old ON old.id=c.runId JOIN runs cur ON cur.threadId=old.threadId
      WHERE cur.id=? AND h.channelId IN (${sql})`, sessionRun, ...ids)
    if (Number(session.n) >= c.sessionCalls) fail('本上游会话已达到声明的模型调用上限，续接前须按供应商规则交接', 409)
  }
}

function freshEvidence(route: Route, binding: string, at: number) {
  return route.evidence.filter(e => {
    const original = Date.parse(e.publishedAt ?? e.at)
    return e.version === route.modelVersion && (!e.expiresAt || Date.parse(e.expiresAt) > at) &&
      at - original <= 90 * 86_400_000 && original <= at && Date.parse(e.at) <= at &&
      (e.kind === 'local' ? e.binding === binding : e.kind === 'user' || e.publishedAt !== null)
  })
}

function authenticationRefusal(route: Route, binding: string) {
  return route.evidence.find(e => e.kind === 'local' && e.capability === 'text' && e.result === 'fail' &&
    e.version === route.modelVersion && e.binding === binding && /^上游认证拒绝 HTTP (401|403)$/.test(e.conditions))
}

function routingConfiguration(route: Route) {
  const { evidence, name, recheckHours, research, ...settings } = route
  return JSON.stringify(settings)
}

export function chooseModelHubRoute(db: DatabaseSync, dir: string, need: Need, at = Date.now(), plugins?: PluginHost) {
  const candidates: Candidate[] = [], excluded: { routeId: string, name: string, reason: string }[] = []
  const rows = typeof need.routeId === 'string' && need.routeId
    ? db.prepare('SELECT * FROM model_hub_routes WHERE projectId IS ? AND id=?').all(need.projectId, need.routeId)
    : db.prepare('SELECT * FROM model_hub_routes WHERE projectId IS ? ORDER BY id').all(need.projectId)
  for (const raw of rows) {
    const route: RouteRow = unpack(raw, ['details']), d = route.details
    if (need.excludedRoutes instanceof Set && need.excludedRoutes.has(route.id) || need.routeId && need.routeId !== route.id || need.instanceId && need.instanceId !== d.instanceId ||
        need.allowedInstances && !need.allowedInstances.has(d.instanceId)) continue
    try {
      if (!d.enabled) fail('组合已停用', 409)
      const channel = getChannel(db, route.channelId), c = channel.details
      availableChannel(db, channel, at, true)
      if (c.paid && !need.allowPaid) fail('未授权产生新增费用', 403)
      if (d.taskTypes.length && (!need.taskType || !d.taskTypes.includes(need.taskType))) fail('不在允许的任务用途范围', 403)
      if (one(db, `SELECT 1 FROM runs WHERE instanceId=? AND status IN ${live} LIMIT 1`, d.instanceId) ||
          one(db, `SELECT 1 FROM chat_jobs j JOIN threads t ON t.id=j.threadId
            WHERE t.instanceId=? AND j.status IN ('queued','working') LIMIT 1`, d.instanceId)) fail('实例正在处理其他工作', 409)
      const { binding, adapter, config, params } = resolveBinding(db, dir, route, true, plugins)
      const refusal = authenticationRefusal(d, binding)
      if (refusal) fail(refusal.conditions + '，等待授权变化后重新探测', 409)
      if (need.requiredTools?.length) {
        if (adapter !== 'subbot') fail('此任务需要宿主工具，当前执行载体无法核对这些工具的权限', 409)
        const permissions = getSubbot(db, dir, d.instanceId, plugins).permissions
        for (const tool of need.requiredTools) {
          const plugin = plugins?.tools.get(tool) as { pluginId?: string } | undefined
          if (plugin?.pluginId ? !permissions.allowedPlugins.includes(plugin.pluginId) : !permissions.allowedTools.includes(tool))
            fail('执行者缺少任务所需工具授权 · ' + tool, 409)
          if (tool.includes('__') && !plugin) fail('任务所需插件工具尚未启用 · ' + tool, 409)
        }
      }
      if (!config && (c.sessionCalls || c.rpm || c.tpm || c.limit && c.unit !== 'runs'))
        fail('原生框架无法核实该渠道要求的逐次调用或会话限制', 409)
      if (need.contextTokens && (!config?.contextWindow || config.contextWindow < need.contextTokens))
        fail('已确认的上下文容量不足', 409)
      capacity(db, channel, at, config ? tokenReservation(config) : 0, true, need.previousRunId)
      const evidence = freshEvidence(d, binding, at)
      if (evidence.some(e => e.result === 'fail' && (e.kind === 'local' && e.capability === 'text' || need.capabilities?.includes(e.capability))))
        fail('近期核验失败或存在冲突，需重新核验', 409)
      const modelCapabilities = new Set(['text', ...(config?.tools && adapter === 'subbot' ? ['tools'] : []),
        ...(config?.vision ? ['vision'] : []), ...(config?.structured && adapter === 'subbot' ? ['structured'] : []),
        ...evidence.filter(e => e.result === 'pass' && e.kind === 'local').map(e => e.capability)])
      for (const cap of need.capabilities ?? []) {
        if (!modelCapabilities.has(cap) || cap === 'tools' && config && (!config.tools || adapter !== 'subbot'))
          fail('能力待核验或与执行框架不兼容 · ' + cap, 409)
      }
      const verified = evidence.some(e => e.kind === 'local' && e.result === 'pass')
      if (need.complexity === 'critical' && (!verified || !(need.capabilities ?? []).every(cap =>
        evidence.some(e => e.capability === cap && e.kind === 'local' && e.result === 'pass'))))
        fail('关键任务需要当前绑定的本地实测证据', 409)
      if (need.complexity === 'complex' && !config && !verified) fail('专业 Agent 组合缺少可复用的本地实测证据', 409)
      const major = need.complexity === 'complex' || need.complexity === 'critical'
      const score = (major ? (config ? 0 : 40) : adapter === 'subbot' ? 40 : 0) +
        (verified ? 12 : 0) + (major ? c.purpose === 'primary' ? 22 : 0 : c.purpose === 'opportunity' ? 18 : 0) +
        (c.expiresAt && Date.parse(c.expiresAt) - at < 7 * 86_400_000 && c.purpose === 'opportunity' && !major ? 8 : 0) -
        (c.paid ? 15 : 0)
      const maxCalls = Math.min(need.maxCalls ?? 8, c.sessionCalls ?? Infinity, adapter === 'model-api' ? 1 : Infinity)
      candidates.push({ channel, route, binding, adapter, params, maxCalls, score, taskType: need.taskType || '',
        reason: [adapter === 'subbot' ? '显式工作模型的小毛球' : config ? '独立工作 API' : '原生专业 Agent',
          verified ? '当前组合有近期实测' : '允许在当前任务试用', { primary: '主力资源', opportunity: '机会资源', reserve: '备用资源' }[c.purpose]].join(' · ') })
    } catch (e) { excluded.push({ routeId: route.id, name: d.name, reason: (e as Error).message }) }
  }
  if (need.compareHistory === true && need.taskType) {
    const history = routeHistory(db, need.projectId, candidates.map(candidate => candidate.route.id))
    for (const candidate of candidates) {
      const matches = history.filter(h => h.routeId === candidate.route.id && h.taskType === need.taskType &&
        h.version === candidate.route.details.modelVersion && h.adapter === candidate.adapter)
      if (matches.length !== 1 || matches[0].firstAttempts < 5) continue
      candidate.score += historyBonus(matches[0])
      candidate.reason += ' · 本机首次验收通过 ' + matches[0].firstPassed + '/' + matches[0].firstAttempts
    }
  }
  candidates.sort((a, b) => b.score - a.score ||
    (a.channel.details.currency === b.channel.details.currency && a.channel.details.unit === b.channel.details.unit &&
      a.channel.details.unitCost !== null && b.channel.details.unitCost !== null ? a.channel.details.unitCost - b.channel.details.unitCost : 0) ||
    (a.channel.details.expiresAt ?? '9999').localeCompare(b.channel.details.expiresAt ?? '9999'))
  return { selected: candidates.at(0) ?? null, excluded }
}

export function reserveHubRun(db: DatabaseSync, runId: string, candidate: Candidate, at: number, workboardGrant = false) {
  db.prepare(`INSERT INTO model_hub_runs(runId,routeId,channelId,routeRevision,channelRevision,binding,reason,reservedAt)
    VALUES(?,?,?,?,?,?,?,?)`).run(runId, candidate.route.id, candidate.channel.id, candidate.route.revision,
      candidate.channel.revision, candidate.binding, JSON.stringify({ text: candidate.reason, maxCalls: candidate.maxCalls,
        usageBasis: { adapter: candidate.adapter, taskType: candidate.taskType, version: candidate.route.details.modelVersion,
          currency: candidate.channel.details.currency, unit: candidate.channel.details.unit, unitCost: candidate.channel.details.unitCost },
        configuration: routingConfiguration(candidate.route.details), ...(workboardGrant ? { workboardGrant } : {}) }), at)
}

export function managedWorkThread(db: DatabaseSync, threadId: string) {
  return Boolean(one(db, `SELECT 1 FROM model_hub_runs m JOIN runs r ON r.id=m.runId WHERE r.threadId=?
    UNION ALL SELECT 1 FROM model_hub_background_calls WHERE threadId=? LIMIT 1`, threadId, threadId))
}

export function assertUnmanagedBackgroundModel(db: DatabaseSync, _projectId: string | null, modelId: string) {
  // Saved API credentials are shared across projects; callers enforce access to the current project separately.
  if (one(db, `SELECT 1 FROM model_hub_routes WHERE json_extract(details,'$.modelRef')=?
    AND (json_extract(details,'$.providerId') IS NULL OR json_extract(details,'$.providerId')='') LIMIT 1`, modelId))
    fail('此工作模型已纳入资源中心，直接会话和派发不会绕过共享额度；请通过已授权的 Model Hub 或 Workboard 执行', 409)
}

export function assertHubRun(db: DatabaseSync, dir: string, runId: string, plugins?: PluginHost, at = Date.now()) {
  const grant = one(db, 'SELECT m.*,t.projectId FROM model_hub_runs m JOIN runs r ON r.id=m.runId JOIN threads t ON t.id=r.threadId WHERE m.runId=?', runId)
  if (!grant) return null
  if (!plugins?.hasFeature('model-hub')) fail('模型资源中心已停止托管', 409)
  const route = getRoute(db, grant.routeId, grant.projectId)
  const channel = getChannel(db, grant.channelId)
  const { configuration, workboardGrant, maxCalls } = JSON.parse(String(grant.reason))
  let callLimit = Number(maxCalls)
  if (workboardGrant) {
    const plan = one(db, `SELECT json_extract(w.details,'$.maxCalls') AS maxCalls, json_extract(w.details,'$.allowPaid') AS allowPaid
      FROM workboard_items w JOIN runs r ON r.taskId=w.taskId
      WHERE r.id=? AND w.authorized=1 AND w.disposition IN ('open','paused')`, runId)
    if (!plan || channel.details.paid && plan.allowPaid !== 1) fail('任务板的托管授权已撤销或范围已变化', 409)
    callLimit = Math.min(callLimit, Number(plan.maxCalls))
  }
  if ((configuration ? routingConfiguration(route.details) !== configuration : route.revision !== grant.routeRevision) ||
      channel.revision !== grant.channelRevision || !route.details.enabled)
    fail('工作资源配置或授权已变化', 409)
  const { binding, config, adapter } = resolveBinding(db, dir, route, true, plugins)
  if (binding !== grant.binding) fail('实际工作模型绑定已改变，请重新核验', 409)
  if (authenticationRefusal(route.details, binding)) fail('上游拒绝对此工作模型的认证，等待重新探测', 409)
  availableChannel(db, channel, at, false)
  return { grant, channel, config, adapter, callLimit }
}

export function beginHubCall(db: DatabaseSync, dir: string, runId: string, plugins?: PluginHost, at = Date.now()) {
  return inTransaction(db, () => {
    const lease = assertHubRun(db, dir, runId, plugins, at)
    if (!lease?.config) return null
    const ordinal = Number(must(db, 'SELECT count(*) n FROM model_hub_calls WHERE runId=?', runId).n) + 1
    if (ordinal > lease.callLimit) fail('本任务的工作模型额度已用尽', 409)
    // Input character budget is a conservative estimate, not upstream TPM telemetry.
    const ceiling = tokenReservation(lease.config)
    capacity(db, lease.channel, at, ceiling, false, runId)
    db.prepare('INSERT INTO model_hub_calls VALUES(?,?,?,?,NULL,?)').run(runId, ordinal, at, ceiling, 'submitted')
    return { runId, ordinal, channelId: lease.channel.id }
  })
}

const tokenReservation = (config: ModelConfig) => config.contextWindow ?? config.inputChars + config.outputTokens

export function finishHubCall(db: DatabaseSync, call: ReturnType<typeof beginHubCall>, usage?: number | null, error?: unknown) {
  if (!call || !db.isOpen) return
  const settled = db.prepare("UPDATE model_hub_calls SET totalTokens=?,outcome=? WHERE runId=? AND ordinal=? AND outcome='submitted'")
    .run(typeof usage === 'number' && Number.isSafeInteger(usage) && usage >= 0 ? usage : null, error ? 'failed_or_uncertain' : 'responded',
      call.runId, call.ordinal)
  if (!settled.changes) return
  deferChannel(db, call.channelId, error)
  const status = (error as { upstreamStatus?: number } | undefined)?.upstreamStatus
  if (status !== 401 && status !== 403) return
  inTransaction(db, () => {
    const grant = one(db, `SELECT h.*,t.projectId FROM model_hub_runs h JOIN runs r ON r.id=h.runId
      JOIN threads t ON t.id=r.threadId WHERE h.runId=?`, call.runId)
    if (!grant) return
    const route = getRoute(db, grant.routeId, grant.projectId)
    if (JSON.parse(grant.reason).configuration !== routingConfiguration(route.details)) return
    addHubEvidence(db, route, { kind: 'local', capability: 'text', version: route.details.modelVersion,
      binding: grant.binding, at: now(), expiresAt: null, url: null, publishedAt: null, confidence: 'high', result: 'fail',
      conditions: '上游认证拒绝 HTTP ' + status, conclusion: '实际工作运行 ' + call.runId })
  })
}

function deferChannel(db: DatabaseSync, channelId: string, error?: unknown) {
  const upstream = error as { upstreamStatus?: number, retryAfterMs?: number } | undefined
  if (upstream?.upstreamStatus === 429) {
    const { ids, sql } = quotaScope(db, channelId)
    db.prepare(`UPDATE model_hub_channels SET retryUntil=max(retryUntil,?) WHERE id IN (${sql})`)
      .run(Date.now() + (upstream.retryAfterMs ?? 60_000), ...ids)
  }
}

function beginBackgroundCall(db: DatabaseSync, channel: ChannelRow, config: ModelConfig, sourceId: string,
  kind: string, threadId: string | null, at: number) {
  const ordinal = Number(must(db, 'SELECT count(*) AS n FROM model_hub_background_calls WHERE sourceId=?', sourceId).n) + 1
  const ceiling = tokenReservation(config)
  availableChannel(db, channel, at, true)
  capacity(db, channel, at, ceiling, ordinal === 1)
  if (threadId && channel.details.sessionCalls != null) {
    const { ids, sql } = quotaScope(db, channel.id)
    const session = must(db, `SELECT count(*) AS n FROM model_hub_background_calls WHERE threadId=? AND channelId IN (${sql})`, threadId, ...ids)
    if (Number(session.n) >= channel.details.sessionCalls) fail('本岗位会话已达到声明的模型调用上限', 409)
  }
  db.prepare('INSERT INTO model_hub_background_calls VALUES(?,?,?,?,?,?,?,NULL,?)')
    .run(sourceId, ordinal, kind, channel.id, threadId, at, ceiling, 'submitted')
  return { sourceId, ordinal, channelId: channel.id }
}

type ScheduleRoute = { routeId: string, instanceId: string, modelId: string, projectId: string | null }
export function hubScheduleBinding(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, input: ScheduleRoute, at = Date.now()) {
  if (!plugins?.hasFeature('model-hub')) fail('模型资源中心已停止托管', 409)
  const route = getRoute(db, input.routeId, input.projectId)
  if (!route.details.enabled || route.details.instanceId !== input.instanceId || route.details.modelRef !== input.modelId ||
      route.details.taskTypes.length && !route.details.taskTypes.includes('schedule')) fail('组合未授权给当前岗位日程', 409)
  const channel = getChannel(db, route.channelId)
  if (channel.details.paid) fail('岗位日程未获新增按量付费授权', 403)
  const { config, binding } = resolveBinding(db, dir, route, true, plugins)
  if (!config || freshEvidence(route.details, binding, at).some(e => e.kind === 'local' && e.result === 'fail'))
    fail('当前岗位组合需要重新核验', 409)
  const signature = JSON.stringify([channel.id, channel.revision, binding, routingConfiguration(route.details)])
  return { channel, config, signature, restrictions: route.details.restrictions }
}

export function beginHubScheduleCall(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  input: ScheduleRoute & { occurrenceId: string, threadId: string, signature: string }, at: number) {
  return inTransaction(db, () => {
    const { channel, config, signature } = hubScheduleBinding(db, dir, plugins, input, at)
    if (signature !== input.signature) fail('岗位工作资源配置已变化', 409)
    return beginBackgroundCall(db, channel, config, input.occurrenceId, 'schedule', input.threadId, at)
  })
}

export function finishHubBackgroundCall(db: DatabaseSync, call: ReturnType<typeof beginBackgroundCall> | null, usage: number | null, error?: unknown) {
  if (!call || !db.isOpen) return
  inTransaction(db, () => {
    const settled = db.prepare(`UPDATE model_hub_background_calls SET totalTokens=?,outcome=?
      WHERE sourceId=? AND ordinal=? AND outcome='submitted'`)
      .run(usage !== null && Number.isSafeInteger(usage) && usage >= 0 ? usage : null,
        error ? 'failed_or_uncertain' : 'responded', call.sourceId, call.ordinal)
    if (settled.changes) deferChannel(db, call.channelId, error)
  })
}

type BackgroundNeed = { projectId: string | null, modelId?: string, taskType: string, allowedRouteIds?: readonly string[], sourceId?: string }
/** Background inference uses existing scoped API routes, not the foreground model.
 * The API is called directly, so the route's instance need not be idle. Account
 * concurrency is still reserved atomically immediately before every request. */
export function hubBackgroundBinding(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  input: BackgroundNeed, at = Date.now()) {
  if (!plugins?.hasFeature('model-hub')) fail('等待模型资源中心及独立工作资源，未调用主模型', 409)
  const rows = db.prepare('SELECT * FROM model_hub_routes WHERE projectId IS ? ORDER BY id').all(input.projectId)
  const candidates: { routeId: string, modelRef: string, channel: ChannelRow, config: ModelConfig, signature: string, restrictions: string, score: number }[] = []
  for (const raw of rows) {
    const route: RouteRow = unpack(raw, ['details']), d = route.details
    if (!d.enabled || d.providerId || input.modelId && d.modelRef !== input.modelId ||
        input.allowedRouteIds && !input.allowedRouteIds.includes(route.id) ||
        d.taskTypes.length && !d.taskTypes.includes(input.taskType)) continue
    try {
      const channel = getChannel(db, route.channelId)
      if (channel.details.paid) continue
      const { config, binding } = resolveBinding(db, dir, route, true, plugins)
      if (!config || authenticationRefusal(d, binding) ||
          freshEvidence(d, binding, at).some(e => e.kind === 'local' && e.result === 'fail' && e.capability === 'text')) continue
      availableChannel(db, channel, at, true)
      const isStart = !input.sourceId || !one(db, 'SELECT 1 FROM model_hub_background_calls WHERE sourceId=? LIMIT 1', input.sourceId)
      capacity(db, channel, at, tokenReservation(config), isStart)
      candidates.push({ routeId: route.id, modelRef: d.modelRef, channel, config,
        signature: JSON.stringify([route.id, channel.id, channel.revision, binding, routingConfiguration(d)]),
        restrictions: d.restrictions, score: channel.details.purpose === 'opportunity' ? 2 : channel.details.purpose === 'reserve' ? 1 : 0 })
    } catch (error) { if (!(error as { status?: number }).status) throw error }
  }
  candidates.sort((a, b) => b.score - a.score || a.routeId.localeCompare(b.routeId))
  const selected = candidates[0]
  if (!selected) fail('没有满足范围、用途、额度和模型隔离要求的工作资源，保留待办且不回退主模型', 409)
  return selected
}

/** Re-check a background resource after inference without reserving quota a
 * second time. Capability evidence refresh is deliberately excluded: it does
 * not change the selected binding or authorization for an in-flight call. */
export function assertHubBackgroundBinding(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  input: BackgroundNeed & { routeId: string, signature: string }, at = Date.now()) {
  if (!plugins?.hasFeature('model-hub')) fail('模型资源中心已停止托管', 409)
  const route = getRoute(db, input.routeId, input.projectId)
  if (!route.details.enabled || route.details.providerId ||
      route.details.taskTypes.length && !route.details.taskTypes.includes(input.taskType))
    fail('后台工作资源授权已变化', 409)
  const channel = getChannel(db, route.channelId)
  if (channel.details.paid) fail('后台工作资源权益已变化', 409)
  const { config, binding } = resolveBinding(db, dir, route, true, plugins)
  const signature = JSON.stringify([route.id, channel.id, channel.revision, binding, routingConfiguration(route.details)])
  if (!config || signature !== input.signature) fail('后台工作资源配置或授权已变化', 409)
  availableChannel(db, channel, at, false)
  return { routeId: route.id, modelRef: route.details.modelRef, channel, config, signature, restrictions: route.details.restrictions }
}

export function beginHubBackgroundWork(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  input: BackgroundNeed & { sourceId: string, threadId: string | null, signature: string }, at = Date.now()) {
  return inTransaction(db, () => {
    const current = hubBackgroundBinding(db, dir, plugins, input, at)
    if (current.signature !== input.signature) fail('后台工作资源或授权已变化，等待重新选择', 409)
    return beginBackgroundCall(db, current.channel, current.config, input.sourceId, input.taskType, input.threadId, at)
  })
}

export async function probeModelHub(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  projectId: string | null, input: Record<string, any>, allowed?: ReadonlySet<string>, signal?: AbortSignal, at = Date.now()) {
  if (!plugins?.hasFeature('model-hub')) fail('请先启用模型资源中心', 409)
  const provisioning = input.action === 'provision'
  const details = body(input.details ?? {}, '探测设置')
  const route = provisioning ? null : getRoute(db, str(input.id, '组合 ID'), projectId)
  if (route && route.revision !== input.expectedRevision) fail('组合内容已修改，请刷新', 409)
  const channel = getChannel(db, route?.channelId ?? str(input.channelId, '渠道 ID'))
  if (channel.details.paid) fail('此入口只探测无需额外付费的渠道', 403)
  const modelRef = route?.details.modelRef ?? str(details.modelRef, '已保存工作模型 ID')
  if (modelRef === modelSettings(dir).activeId) fail('探测使用独立工作模型', 409)
  const config = selectedModel(dir, modelRef)
  if (!config || !(projectId ? config.model.shareProject : config.model.sharePersonal)) fail('工作模型配置不可用或未获准在当前范围使用', 403)
  assertSeparateWorkApi(dir, config)
  const instanceId = route?.details.instanceId ?? (details.instanceId ? str(details.instanceId, '工作实例') : 'api-' + modelRef)
  const existing = one(db, 'SELECT 1 FROM instances WHERE id=?', instanceId)
  if (existing && allowed && !allowed.has(instanceId)) fail('实例不在授权范围', 403)
  if (!existing && (!provisioning || projectId || details.instanceId || details.createApiBot !== true))
    fail('请选择已授权实例，或允许在个人范围创建独立 API Bot', 403)
  const proposed: RouteRow = route ?? { id: '', channelId: channel.id, updatedAt: '', projectId, revision: 0, details: {
    name: str(details.name, '组合名称', 120), instanceId, modelRef, modelVersion: config.model.model, providerId: null, effort: null,
    enabled: true, taskTypes: strings(details.taskTypes, '允许任务用途', 30, 60), restrictions: short(details.restrictions, '适用限制', 1200), evidence: []
  } }
  if (provisioning && one(db, "SELECT 1 FROM model_hub_routes WHERE projectId IS ? AND channelId=? AND json_extract(details,'$.instanceId')=?", projectId, channel.id, instanceId))
    fail('渠道已有该工作实例的组合，请核对或更新原组合', 409)
  const checkInstance = () => {
    if (!existing) return
    if (one(db, `SELECT 1 FROM runs WHERE instanceId=? AND status IN ${live} LIMIT 1`, instanceId) ||
        one(db, "SELECT 1 FROM chat_jobs j JOIN threads t ON t.id=j.threadId WHERE t.instanceId=? AND j.status IN ('queued','working') LIMIT 1", instanceId))
      fail('工作实例忙，等待空闲后核验', 409)
    resolveBinding(db, dir, proposed, true, plugins)
  }
  checkInstance()
  const capability = option(details.capability ?? 'text', ['text', 'structured', 'tools'], '探测能力')
  if (capability === 'structured' && (!config.model.structured || one(db, "SELECT 1 FROM instances WHERE id=? AND adapterKey<>'subbot'", instanceId) || !existing))
    fail('结构化探测要求已启用结构化输出的小毛球', 409)
  if (capability === 'tools' && (!config.model.tools || !existing || !one(db, "SELECT 1 FROM instances WHERE id=? AND adapterKey='subbot'", instanceId)))
    fail('工具专项探测要求已启用工具调用的小毛球', 409)
  signal?.throwIfAborted()
  const sourceId = id()
  const begin = () => inTransaction(db, () => {
    if (!plugins.hasFeature('model-hub') || getChannel(db, channel.id).revision !== channel.revision ||
        JSON.stringify(selectedModel(dir, modelRef)) !== JSON.stringify(config) || modelSettings(dir).activeId === modelRef ||
        route && getRoute(db, route.id, projectId).revision !== route.revision) fail('探测期间资源配置或授权已变化', 409)
    assertSeparateWorkApi(dir, config)
    checkInstance()
    const testing = channel.details.state === 'candidate' ? { ...channel, details: { ...channel.details, state: 'available' as const } } : channel
    return beginBackgroundCall(db, testing, config.model, sourceId, 'probe', null, at)
  })
  // Reject unavailable capacity before issuing any inference, retaining the
  // public API's actionable 409/429 result rather than a failed probe report.
  let firstCall = begin()
  let result: Awaited<ReturnType<typeof probeHubModel>> | null = null
  let error: unknown
  try {
    if (capability === 'tools') {
      let first = true
      const tested = await probeCapability(config, capability, signal, { begin: () => {
        if (first) { first = false; return firstCall }
        return begin()
      },
        finish: (call, usage, error) => finishHubBackgroundCall(db, call as ReturnType<typeof begin>,
          apiResponseUsage(config.model.protocol, usage).totalTokens, error) })
      result = { ok: tested.ok, reportedModel: null, usage: null }
    } else {
      try { result = await probeHubModel(config, capability, signal, failure => {
        finishHubBackgroundCall(db, firstCall, null, failure)
        firstCall = begin()
      }) }
      catch (e) { error = e }
      finishHubBackgroundCall(db, firstCall, result ? apiResponseUsage(config.model.protocol, result.usage).totalTokens : null, error)
    }
  }
  catch (e) { error = e }
  if (signal?.aborted || !db.isOpen || !plugins.hasFeature('model-hub')) return { ok: false, reason: '探测已结束，配置未应用' }
  return inTransaction(db, () => {
    if (getChannel(db, channel.id).revision !== channel.revision || JSON.stringify(selectedModel(dir, modelRef)) !== JSON.stringify(config) ||
        modelSettings(dir).activeId === modelRef || route && getRoute(db, route.id, projectId).revision !== route.revision)
      fail('探测期间配置或授权已变化，请重新核验', 409)
    assertSeparateWorkApi(dir, config)
    checkInstance()
    const reported = result?.reportedModel ?? null
    const ok = result?.ok === true && (reported === null || reported === config.model.model)
    const status = (error as { upstreamStatus?: number } | undefined)?.upstreamStatus
    const refusal = status === 401 || status === 403 ? '上游认证拒绝 HTTP ' + status : null
    const outcome = { ok, reportedModel: reported, requestedModel: config.model.model,
      identity: reported === null ? 'unreported' : reported === config.model.model ? 'upstream_reported' : 'mismatch',
      probeId: sourceId, reason: ok ? null : refusal ?? (error ? '工作端点请求失败' : '响应或上游报告的模型与探测条件不符') }
    if (!ok && provisioning) return outcome
    if (provisioning && !existing) {
      if (one(db, 'SELECT 1 FROM instances WHERE id=?', instanceId)) fail('工作实例刚刚被创建，请核对原配置', 409)
      registerApiBot(db, dir, { modelId: modelRef })
      saveBotSettings(db, instanceId, { allowDelegate: true, allowDirect: false })
    }
    const saved = route ?? modelHubAction(db, dir, plugins, projectId, { action: 'route', channelId: channel.id,
      originThreadId: input.originThreadId, details: { ...proposed.details, research: details.research } },
      allowed && !existing ? new Set([...allowed, instanceId]) : allowed) as RouteRow
    const binding = resolveBinding(db, dir, saved, true, plugins).binding
    const verified = addEvidence(db, saved, {
      kind: 'local', at: new Date(at).toISOString(), url: null, publishedAt: null, expiresAt: null,
      capability: refusal ? 'text' : capability, version: saved.details.modelVersion,
      conditions: refusal ?? '持有凭据引用的实际端点 · 固定响应专项检查', confidence: reported === config.model.model || refusal ? 'high' : 'medium',
      result: ok ? 'pass' : 'fail', binding, conclusion: '探测 ' + sourceId + ' · 上游报告 ' + (reported ?? '未提供') + (outcome.reason ? ' · ' + outcome.reason : '')
    })
    return { ...outcome, route: verified }
  })
}

export async function refreshHubEvidence(db: DatabaseSync, dir: string, plugins: PluginHost, at: number, signal: AbortSignal) {
  if (!plugins.hasFeature('model-hub') || signal.aborted ||
      one(db, "SELECT 1 FROM chat_jobs WHERE status IN ('queued','working') LIMIT 1")) return
  for (const raw of db.prepare(`SELECT * FROM model_hub_routes WHERE json_extract(details,'$.enabled')=1
    AND json_extract(details,'$.recheckHours') IS NOT NULL ORDER BY updatedAt,id`).all()) {
    const route: RouteRow = unpack(raw, ['details'])
    try {
      const channel = getChannel(db, route.channelId)
      if (channel.details.state !== 'available' || channel.details.paid) continue
      const { binding, config } = resolveBinding(db, dir, route, true, plugins)
      if (!config || authenticationRefusal(route.details, binding)) continue
      const previous = route.details.evidence.find(e => e.kind === 'local' && e.capability === 'text' && e.binding === binding)
      if (previous && at - Date.parse(previous.at) < route.details.recheckHours! * 3_600_000 &&
          (!previous.expiresAt || Date.parse(previous.expiresAt) > at)) continue
      await probeModelHub(db, dir, plugins, route.projectId, { action: 'probe', id: route.id, expectedRevision: route.revision },
        undefined, signal, at)
      return
    } catch (e) {
      if (!(e as { status?: number }).status) throw e
    }
  }
}

export function modelHubAction(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, projectId: string | null, input: Record<string, any>, allowed?: ReadonlySet<string>, at = Date.now()) {
  if (!plugins?.hasFeature('model-hub')) fail('请在插件管理中启用模型资源中心', 409)
  if (input.action === 'list') {
    const page = listPage(db, input, 'model_hub', allowed ? 5 : 150)
    const end = page.offset + page.limit
    const allowedIds = allowed ? JSON.stringify([...allowed]) : null
    const visible = db.prepare(`SELECT id,channelId,json_extract(details,'$.enabled') AS enabled FROM model_hub_routes
      WHERE projectId IS ? AND (? IS NULL OR json_extract(details,'$.instanceId') IN (SELECT value FROM json_each(?)))
      ORDER BY updatedAt DESC,id`).all(projectId, allowedIds, allowedIds)
    const channelIds = allowed ? new Set(visible.map(row => row.channelId)) : null
    const allChannels = db.prepare(`SELECT id,json_extract(details,'$.state') AS state FROM model_hub_channels
      ORDER BY updatedAt DESC,id`).all().filter(row => !channelIds || channelIds.has(row.id))
    const routes: RouteRow[] = db.prepare(`SELECT * FROM model_hub_routes WHERE id IN (SELECT value FROM json_each(?))
      ORDER BY updatedAt DESC,id`).all(JSON.stringify(visible.slice(page.offset, end).map(row => row.id))).map(row => unpack(row, ['details']))
    const pageChannels = new Set(allChannels.slice(page.offset, end).map(row => row.id))
    const related = [...pageChannels, ...routes.map(route => route.channelId)]
    const loaded: ChannelRow[] = db.prepare(`SELECT * FROM model_hub_channels WHERE id IN (SELECT value FROM json_each(?))
      ORDER BY updatedAt DESC,id`).all(JSON.stringify(related)).map(row => unpack(row, ['details']))
    const channels = loaded.filter(ch => pageChannels.has(ch.id))
    const referencedChannels = loaded.filter(ch => !pageChannels.has(ch.id))
    const verification = routes.map(route => {
      let binding: string
      try { binding = resolveBinding(db, dir, route, false, plugins).binding }
      catch (error) { return { routeId: route.id, dispatchable: false, pending: ['text'], conflicts: [], reason: (error as Error).message } }
      const fresh = freshEvidence(route.details, binding, at)
      const pending = capabilities.filter(cap => !fresh.some(e => e.capability === cap && e.kind === 'local' && e.result === 'pass'))
      const conflicts = capabilities.filter(cap => fresh.some(e => e.capability === cap && e.result === 'fail'))
      const choice = chooseModelHubRoute(db, dir, { projectId, allowedInstances: allowed, routeId: route.id }, at, plugins)
      return { routeId: route.id, pending, conflicts, dispatchable: Boolean(choice.selected), reason: choice.excluded[0]?.reason }
    })
    const total = Math.max(visible.length, allChannels.length)
    return { ...page, routeTotal: visible.length, channelTotal: allChannels.length, nextOffset: end < total ? end : null, referencedChannels,
      counts: { enabled: visible.filter(row => row.enabled).length, disabled: visible.filter(row => !row.enabled).length,
        channels: Object.fromEntries(['candidate', 'available', 'disabled'].map(state => [state, allChannels.filter(c => c.state === state).length])) },
      channels: channels.map(ch => ({ ...ch, observed: observed(db, ch.id, windowStart(ch.details, at)) })), routes, verification,
      history: routeHistory(db, projectId, routes.map(route => route.id)),
      recent: db.prepare(`SELECT m.runId,m.routeId,m.channelId,m.reason,m.reservedAt,r.status,r.taskId,r.instanceId,t.status AS taskStatus,
        coalesce(json_extract(m.reason,'$.usageBasis.version'),json_extract(route.details,'$.modelVersion')) AS modelVersion,
        u.model AS reportedModel,u.totalTokens,
        (SELECT count(*) FROM model_hub_calls c WHERE c.runId=m.runId) AS calls
        FROM model_hub_runs m JOIN runs r ON r.id=m.runId JOIN tasks t ON t.id=r.taskId
        JOIN model_hub_routes route ON route.id=m.routeId
        LEFT JOIN bot_usage_receipts u ON u.runId=m.runId WHERE t.projectId IS ? AND m.routeId IN (SELECT value FROM json_each(?))
        ORDER BY m.reservedAt DESC,m.runId LIMIT 30`)
        .all(projectId, JSON.stringify(visible.map(row => row.id))).map(row => unpack(row, ['reason'])) }
  }
  if (input.action === 'choose') {
    const need = body(input.details ?? {}, '任务要求')
    const result = chooseModelHubRoute(db, dir, { ...need, projectId, allowedInstances: allowed }, at, plugins)
    const chosen = result.selected
    return { selected: chosen && (!allowed || allowed.has(chosen.route.details.instanceId))
      ? { routeId: chosen.route.id, instanceId: chosen.route.details.instanceId, reason: chosen.reason, model: chosen.route.details.modelVersion } : null,
      excluded: allowed ? result.excluded.filter(x => allowed.has(getRoute(db, x.routeId, projectId).details.instanceId)) : result.excluded }
  }
  return inTransaction(db, () => {
    const details = body(input.details ?? {}, '资源信息')
    if (input.action === 'channel') {
      if (projectId) fail('跨项目共享的渠道须在主聊个人范围管理', 403)
      const previous = input.id ? getChannel(db, str(input.id, '渠道 ID')) : null
      if (previous && previous.revision !== input.expectedRevision) fail('渠道内容已修改，请刷新', 409)
      const owner = details.quotaOwner === undefined ? previous?.details.quotaOwner : details.quotaOwner
      const shared = owner ? db.prepare("SELECT id,details FROM model_hub_channels WHERE json_extract(details,'$.quotaOwner')=?").all(owner)
        .map(row => unpack(row, ['details'])) : []
      const policyFields = ['limit','unit','windowHours','reset','timezone','concurrency','rpm','tpm','sessionCalls'] as const
      const inherited = Object.fromEntries(policyFields.map(field => [field, shared.length ? shared[0].details[field] : previous?.details[field]]))
      const row = channelDetails({ ...previous?.details, ...inherited, ...details })
      const key = previous?.id ?? id()
      db.prepare(`INSERT INTO model_hub_channels(id,revision,details,updatedAt) VALUES(?,1,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=revision+1,details=excluded.details,updatedAt=excluded.updatedAt`).run(key, JSON.stringify(row), now())
      // Explicitly linked channels represent one entitlement. Keep the policy
      // coherent when a user changes it from any channel, preserving metadata.
      const quotaPolicy = Object.fromEntries(policyFields.map(field => [field, row[field]]))
      for (const peer of shared) if (peer.id !== key) {
        const next = { ...peer.details, ...quotaPolicy }
        if (JSON.stringify(next) !== JSON.stringify(peer.details)) db.prepare(`UPDATE model_hub_channels
          SET details=?,revision=revision+1,updatedAt=? WHERE id=?`).run(JSON.stringify(next), now(), peer.id)
      }
      changed(db, 'model_hub', { channelId: key })
      return getChannel(db, key)
    }
    if (!['route', 'evidence', 'research'].includes(input.action)) fail('未知模型资源操作')
    const previous = input.id ? getRoute(db, str(input.id, '组合 ID'), projectId) : null
    if (previous && previous.revision !== input.expectedRevision) fail('组合内容已修改，请刷新', 409)
    const key = previous?.id ?? id()
    if (input.action === 'research') {
      if (!previous) fail('请先登记工作组合')
      if (allowed && !allowed.has(previous.details.instanceId)) fail('实例不在授权范围', 403)
      const research = researchAuthorization(db, projectId, input, details, previous.details.instanceId, allowed)
      const next = { ...previous.details, research }
      db.prepare('UPDATE model_hub_routes SET details=?,revision=revision+1,updatedAt=? WHERE id=?').run(JSON.stringify(next), now(), key)
      changed(db, 'model_hub', { routeId: key, projectId })
      return getRoute(db, key, projectId)
    }
    if (input.action === 'evidence') {
      if (!previous) fail('请先登记工作组合')
      if (allowed && !allowed.has(previous.details.instanceId)) fail('实例不在授权范围', 403)
      const kind = option(details.kind, ['user', 'official', 'independent', 'community'], '证据来源')
      const evidence: Evidence = {
        kind, url: details.url ? publicLink(details.url) : null, at: now(), publishedAt: instant(details.publishedAt, '发布日期'),
        expiresAt: instant(details.expiresAt, '证据有效期'), version: str(details.version, '准确模型版本', 160),
        capability: option(details.capability, capabilities, '能力'), result: option(details.result, ['pass', 'fail', 'unknown'], '结论'),
        conditions: short(details.conditions, '评估条件'), conclusion: str(details.conclusion, '证据与限制', 1200),
        confidence: option(details.confidence ?? 'low', ['low', 'medium', 'high'], '可信度')
      }
      if (kind !== 'user' && !evidence.url) fail('外部能力证据须填写来源链接；没有原始日期时保留未知，不延长有效期')
      if (evidence.publishedAt && Date.parse(evidence.publishedAt) > Date.now()) fail('原始发布日期不能晚于采集日期')
      return addEvidence(db, previous, evidence)
    }
    const merged = { ...previous?.details, ...details }
    const channelId = previous?.channelId ?? str(input.channelId, '渠道 ID')
    getChannel(db, channelId)
    const d: Route = {
      name: str(merged.name, '组合名称', 120), instanceId: str(merged.instanceId, '实例 ID', 160),
      modelRef: str(merged.modelRef, '宿主模型 ID', 160), modelVersion: str(merged.modelVersion, '准确模型版本', 160),
      providerId: optional(merged.providerId, '供应商 ID', 160), effort: optional(merged.effort, '推理强度'),
      enabled: boolean(merged.enabled ?? false, '启用状态'),
      taskTypes: strings(merged.taskTypes, '允许任务用途', 30, 60), restrictions: short(merged.restrictions, '适用限制', 1200),
      recheckHours: positive(merged.recheckHours, '自动探测间隔小时', 24 * 90),
      research: details.research === undefined ? previous?.details.research :
        researchAuthorization(db, projectId, input, details.research, str(merged.instanceId, '实例 ID', 160), allowed),
      evidence: previous && (['instanceId', 'modelRef', 'modelVersion', 'providerId', 'effort'] as const)
        .every(k => previous.details[k] === (merged[k] || null)) ? previous.details.evidence : []
    }
    if (allowed && !allowed.has(d.instanceId)) fail('实例不在授权范围', 403)
    assertBotAllowed(db, d.instanceId, 'delegate', projectId)
    const row = { id: key, revision: (previous?.revision ?? 0) + 1, details: d, projectId, channelId, updatedAt: now() }
    if (d.recheckHours && (d.providerId || getChannel(db, channelId).details.paid))
      fail('自动探测仅适用于无新增费用的工作 API 组合', 409)
    if (d.enabled) resolveBinding(db, dir, row, false, plugins)
    db.prepare(`INSERT INTO model_hub_routes(id,channelId,projectId,revision,details,updatedAt) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,details=excluded.details,updatedAt=excluded.updatedAt`)
      .run(key, channelId, projectId, row.revision, JSON.stringify(d), row.updatedAt)
    changed(db, 'model_hub', { routeId: key, projectId })
    return row
  })
}

export function addHubEvidence(db: DatabaseSync, route: RouteRow, evidence: Evidence) {
  const previous = route.details.evidence.find(e => e.kind === evidence.kind && e.url === evidence.url &&
    e.capability === evidence.capability && e.version === evidence.version)
  if (previous?.publishedAt && evidence.publishedAt !== previous.publishedAt)
    fail('同一来源和模型版本的原始日期已登记，请使用新版发布的独立链接', 409)
  const list = route.details.evidence.filter(e => !(e.kind === evidence.kind && e.url === evidence.url &&
    e.capability === evidence.capability && e.version === evidence.version))
  const details = { ...route.details, evidence: [...list, evidence].slice(-60) }
  db.prepare('UPDATE model_hub_routes SET revision=revision+1,details=?,updatedAt=? WHERE id=?')
    .run(JSON.stringify(details), now(), route.id)
  changed(db, 'model_hub', { routeId: route.id, projectId: route.projectId })
  return getRoute(db, route.id, route.projectId)
}
const addEvidence = addHubEvidence

export function recordHubVerifiedRun(db: DatabaseSync, dir: string, runId: string, plugins: PluginHost, capability: 'text' | 'tools' = 'text') {
  const grant = one(db, `SELECT m.*,t.projectId FROM model_hub_runs m JOIN runs r ON r.id=m.runId
    JOIN tasks t ON t.id=r.taskId WHERE r.id=? AND r.status='completed' AND t.status='completed'`, runId)
  if (!grant) return null
  const route = getRoute(db, grant.routeId, grant.projectId)
  let binding: string
  try { binding = resolveBinding(db, dir, route, false, plugins).binding }
  catch (e) { if (capability === 'tools') return null; throw e }
  if (capability === 'tools' && grant.binding !== binding) return null
  if (grant.binding !== binding) fail('运行使用的模型绑定已变化，证据不能转移到新绑定', 409)
  if (authenticationRefusal(route.details, binding)) return null
  return addEvidence(db, route, {
    kind: 'local', at: now(), url: null, publishedAt: null, expiresAt: null, capability, version: route.details.modelVersion,
    result: 'pass', conditions: capability === 'tools' ? '宿主核对任务当次计算工具参数与精确结果' : '真实任务且交付验收通过',
    conclusion: '运行回执 ' + runId, confidence: 'medium', binding
  })
}
