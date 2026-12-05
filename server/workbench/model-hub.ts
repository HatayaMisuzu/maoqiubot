import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { changed, fail, id, inTransaction, must, now, one, unpack } from '../db/index.ts'
import { modelSettings, selectedModel, type ModelConfig } from '../chat/model-settings.ts'
import { getAgentProvider } from '../agent-models/store.ts'
import { resolveAndValidateDispatch } from '../agent-models/resolver.ts'
import { resolveSubbotModel } from '../subbots/index.ts'
import { assertBotAllowed } from '../tasks/bots.ts'
import { projectWorkspace } from '../tasks/index.ts'
import type { PluginHost } from '../plugins/host.ts'
import { body, instant, option, publicLink, str, strings, whole } from './inputs.ts'

const capabilities = ['text', 'code', 'reasoning', 'research', 'tools', 'long_context', 'vision', 'structured', 'native_collaboration'] as const
type Evidence = {
  kind: 'user' | 'official' | 'independent' | 'community' | 'local', url: string | null,
  at: string, publishedAt: string | null, expiresAt: string | null,
  version: string, capability: typeof capabilities[number], result: 'pass' | 'fail' | 'unknown',
  conditions: string, conclusion: string, confidence: 'low' | 'medium' | 'high', binding?: string
}
type Channel = {
  name: string, source: string, sourceUrl: string | null, entitlement: string, notes: string,
  purpose: 'primary' | 'opportunity' | 'reserve', state: 'candidate' | 'available' | 'disabled',
  startsAt: string | null, expiresAt: string | null, timezone: string,
  concurrency: number | null, windowHours: number | null, limit: number | null, unit: 'runs' | 'calls' | 'tokens',
  rpm: number | null, tpm: number | null, sessionCalls: number | null,
  unitCost: number | null, currency: string, paid: boolean, provenance: 'user' | 'official' | 'local' | 'estimate'
}
type Route = {
  name: string, instanceId: string, modelRef: string, providerId: string | null,
  modelVersion: string, effort: string | null, enabled: boolean, taskTypes: string[],
  restrictions: string, evidence: Evidence[],
}
type RecordRow<T> = { id: string, revision: number, details: T, updatedAt: string }
type ChannelRow = RecordRow<Channel> & { retryUntil: number }
type RouteRow = RecordRow<Route> & { channelId: string, projectId: string | null }
type Candidate = {
  channel: ChannelRow, route: RouteRow, binding: string, adapter: string,
  reason: string, maxCalls: number, params: Record<string, unknown>, score: number
}

type Need = {
  projectId: string | null, taskType?: string, complexity?: 'routine' | 'complex' | 'critical',
  capabilities?: string[], instanceId?: string, routeId?: string, contextTokens?: number,
  maxCalls?: number, allowPaid?: boolean
  previousRunId?: string
  allowedInstances?: ReadonlySet<string>
}

function getChannel(db: DatabaseSync, key: string): ChannelRow {
  return unpack(must(db, 'SELECT * FROM model_hub_channels WHERE id=?', key), ['details'])
}

function getRoute(db: DatabaseSync, key: string, projectId: string | null): RouteRow {
  return unpack(must(db, 'SELECT * FROM model_hub_routes WHERE id=? AND projectId IS ?', key, projectId), ['details'])
}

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
  if (windowHours && !limit) fail('设定重置周期时须填写额度上限')
  const unitCost = input.unitCost == null ? null : (typeof input.unitCost === 'number' && Number.isFinite(input.unitCost) && input.unitCost >= 0
    ? input.unitCost : fail('单价无效'))
  return {
    name: str(input.name, '渠道名称', 100), source: short(input.source, '渠道出处'), entitlement: short(input.entitlement, '套餐或账户权益'),
    sourceUrl: input.sourceUrl ? publicLink(input.sourceUrl) : null, notes: short(input.notes, '备注', 1600),
    purpose: option(input.purpose ?? 'reserve', ['primary', 'opportunity', 'reserve'], '用途'),
    state: option(input.state ?? 'candidate', ['candidate', 'available', 'disabled'], '渠道状态'),
    startsAt, expiresAt, timezone, concurrency: positive(input.concurrency, '并发', 100_000),
    limit, windowHours, unit: option(input.unit ?? 'runs', ['runs', 'calls', 'tokens'], '额度单位'),
    rpm: positive(input.rpm, 'RPM'), tpm: positive(input.tpm, 'TPM'), sessionCalls: positive(input.sessionCalls, '每会话模型调用数'),
    unitCost, currency: short(input.currency, '币种', 12), paid: boolean(input.paid ?? false, '允许额外付费'),
    provenance: option(input.provenance ?? 'user', ['user', 'official', 'local', 'estimate'], '信息来源')
  }
}

function publicBinding(config: ModelConfig | undefined): string | null {
  if (!config) return null
  const { id, protocol, baseUrl, chatPath, model, tools, structured, vision, contextWindow, inputChars, outputTokens, sharePersonal, shareProject, shareAttachments } = config
  return createHash('sha256').update(JSON.stringify([id, protocol, baseUrl, chatPath, model, tools, structured, vision,
    contextWindow, inputChars, outputTokens, sharePersonal, shareProject, shareAttachments])).digest('hex')
}

function resolveBinding(db: DatabaseSync, dir: string, route: RouteRow, checkScope = true, plugins?: PluginHost) {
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
    if (adapter === 'subbot' && !resolveSubbotModel(dir, { modelMode: 'explicit', modelId: d.modelRef }, plugins).available)
      fail('小毛球工作配置不可用', 409)
    if (route.projectId ? !cfg.model.shareProject : !cfg.model.sharePersonal) fail('模型未获本任务范围的数据共享授权', 403)
    return { adapter, binding: publicBinding(cfg.model)!, config: cfg.model, params: { instanceId: d.instanceId } }
  }
  if (!['codex', 'dsh', 'hermes'].includes(adapter) || !d.providerId || d.modelRef !== d.modelVersion)
    fail('原生组合须指定受支持的实例、供应商及准确的模型 ID', 409)
  const provider = getAgentProvider(db, dir, d.providerId)
  const plan = resolveAndValidateDispatch(db, dir, {
    instanceId: d.instanceId, requestedProviderId: d.providerId, requestedModelId: d.modelRef, requestedEffort: d.effort
  })
  if (plan.providerId !== d.providerId || plan.modelId !== d.modelRef) fail('宿主实际配置与原生组合不符', 409)
  // A native client can have an independent subscription. Its locally inherited
  // Codex login cannot establish separation from a Codex main chat.
  if (adapter === 'codex' && modelSettings(dir).activeId === 'codex' && provider.authMode !== 'api_key')
    fail('此原生 Codex 组合无法确认与主聊凭据独立', 409)
  const binding = JSON.stringify([adapter, plan.providerId, plan.modelId, plan.reasoningEffort, plan.expectedProviderKey,
    plan.appliedVersion, provider.baseUrl, provider.protocol, provider.updatedAt])
  return { adapter, binding, config: null, params: {
    instanceId: d.instanceId, providerId: d.providerId, modelId: d.modelRef, reasoningEffort: d.effort ?? undefined, selectionScope: 'run'
  } }
}

const live = "('queued','running','waiting_input','cancelling','uncertain','dispatching')"
const windowStart = (c: Channel, at: number) => Math.max(c.startsAt ? Date.parse(c.startsAt) : 0, c.windowHours ? at - c.windowHours * 3_600_000 : 0)
function observed(db: DatabaseSync, channelId: string, since: number) {
  return must(db, `SELECT count(*) AS calls, coalesce(sum(coalesce(c.totalTokens,c.reservedTokens)),0) AS tokens,
    count(c.totalTokens) AS reported FROM model_hub_calls c JOIN model_hub_runs m USING(runId)
    WHERE m.channelId=? AND c.startedAt>?`, channelId, since)
}

function availableChannel(db: DatabaseSync, channel: ChannelRow, at: number, addSlot: boolean) {
  const c = channel.details
  if (c.state !== 'available') fail(c.state === 'candidate' ? '候选渠道尚未获准调度' : '渠道已停用', 409)
  if (c.startsAt && Date.parse(c.startsAt) > at) fail('渠道尚未生效', 409)
  if (c.expiresAt && Date.parse(c.expiresAt) <= at) fail('渠道已到期', 409)
  if (channel.retryUntil > at) fail('渠道限流，等待至 ' + new Date(channel.retryUntil).toISOString(), 429)
  if (addSlot && c.concurrency != null) {
    const active = must(db, `SELECT count(*) AS n FROM model_hub_runs m JOIN runs r ON r.id=m.runId
      WHERE m.channelId=? AND r.status IN ${live}`, channel.id)
    if (Number(active.n) >= c.concurrency) fail('渠道并发已占满', 409)
  }
}

function capacity(db: DatabaseSync, channel: ChannelRow, at: number, maxTokens: number, isStart: boolean, sessionRun?: string) {
  const c = channel.details
  if (c.limit !== null) {
    const usage = c.unit === 'runs'
      ? Number(must(db, `SELECT count(*) AS n FROM model_hub_runs m JOIN runs r ON r.id=m.runId
           WHERE channelId=? AND reservedAt>? AND (r.status NOT IN ('cancelled','blocked','failed') OR
           EXISTS(SELECT 1 FROM commands cmd WHERE cmd.runId=m.runId AND cmd.kind='run' AND cmd.status IN ('done','sent','uncertain')) OR
           EXISTS(SELECT 1 FROM model_hub_calls ca WHERE ca.runId=m.runId))`, channel.id, windowStart(c, at)).n)
      : Number(observed(db, channel.id, windowStart(c, at))[c.unit])
    const increment = c.unit === 'runs' ? Number(isStart) : c.unit === 'tokens' ? maxTokens : 1
    if (usage + increment > c.limit) fail('渠道滚动窗口额度不足', 409)
  }
  if (c.rpm != null || c.tpm != null) {
    const minute = observed(db, channel.id, at - 60_000)
    if (c.rpm != null && Number(minute.calls) >= c.rpm) fail('渠道 RPM 暂无余量', 429)
    if (c.tpm != null && Number(minute.tokens) + maxTokens > c.tpm) fail('渠道 TPM 暂无余量', 429)
  }
  if (sessionRun && c.sessionCalls != null) {
    const session = must(db, `SELECT count(*) AS n FROM model_hub_calls c JOIN runs old ON old.id=c.runId JOIN runs cur
      ON cur.threadId=old.threadId WHERE cur.id=?`, sessionRun)
    if (Number(session.n) >= c.sessionCalls) fail('本上游会话已达到声明的模型调用上限，续接前须按供应商规则交接', 409)
  }
}

function freshEvidence(route: Route, binding: string, at: number) {
  return route.evidence.filter(e => e.version === route.modelVersion && (!e.expiresAt || Date.parse(e.expiresAt) > at) &&
    at - Date.parse(e.at) <= 90 * 86_400_000 && Date.parse(e.at) <= at && (e.kind !== 'local' || e.binding === binding))
}

export function chooseModelHubRoute(db: DatabaseSync, dir: string, need: Need, at = Date.now(), plugins?: PluginHost) {
  const candidates: Candidate[] = [], excluded: { routeId: string, name: string, reason: string }[] = []
  const rows = db.prepare('SELECT * FROM model_hub_routes WHERE projectId IS ? ORDER BY id').all(need.projectId)
  for (const raw of rows) {
    const route: RouteRow = unpack(raw, ['details']), d = route.details
    if (need.routeId && need.routeId !== route.id || need.instanceId && need.instanceId !== d.instanceId ||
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
      if (!config && (c.sessionCalls || c.rpm || c.tpm || c.limit && c.unit !== 'runs'))
        fail('原生框架无法核实该渠道要求的逐次调用或会话限制', 409)
      if (need.contextTokens && (!config?.contextWindow || config.contextWindow < need.contextTokens))
        fail('已确认的上下文容量不足', 409)
      capacity(db, channel, at, config ? tokenReservation(config) : 0, true, need.previousRunId)
      const evidence = freshEvidence(d, binding, at)
      if (evidence.some(e => e.result === 'fail' && (e.kind === 'local' || need.capabilities?.includes(e.capability))))
        fail('近期核验失败或存在冲突，需重新核验', 409)
      const modelCapabilities = new Set(['text', ...(config?.tools && adapter === 'subbot' ? ['tools'] : []),
        ...(config?.vision ? ['vision'] : []), ...(config?.structured && adapter === 'subbot' ? ['structured'] : []),
        ...evidence.filter(e => e.result === 'pass' && e.confidence !== 'low' &&
          e.kind !== 'user' && (e.kind === 'local' || e.capability !== 'native_collaboration')).map(e => e.capability)])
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
      candidates.push({ channel, route, binding, adapter, params, maxCalls, score,
        reason: [adapter === 'subbot' ? '显式工作模型的小毛球' : config ? '独立工作 API' : '原生专业 Agent',
          verified ? '当前组合有近期实测' : '允许在当前任务试用', { primary: '主力资源', opportunity: '机会资源', reserve: '备用资源' }[c.purpose]].join(' · ') })
    } catch (e) { excluded.push({ routeId: route.id, name: d.name, reason: (e as Error).message }) }
  }
  candidates.sort((a, b) => b.score - a.score ||
    (a.channel.details.currency === b.channel.details.currency && a.channel.details.unit === b.channel.details.unit &&
      a.channel.details.unitCost !== null && b.channel.details.unitCost !== null ? a.channel.details.unitCost - b.channel.details.unitCost : 0) ||
    (a.channel.details.expiresAt ?? '9999').localeCompare(b.channel.details.expiresAt ?? '9999'))
  return { selected: candidates.at(0) ?? null, excluded }
}

export function reserveHubRun(db: DatabaseSync, runId: string, candidate: Candidate, at: number) {
  db.prepare(`INSERT INTO model_hub_runs(runId,routeId,channelId,routeRevision,channelRevision,binding,reason,reservedAt)
    VALUES(?,?,?,?,?,?,?,?)`).run(runId, candidate.route.id, candidate.channel.id, candidate.route.revision,
      candidate.channel.revision, candidate.binding, JSON.stringify({ text: candidate.reason, maxCalls: candidate.maxCalls }), at)
}

export function managedWorkThread(db: DatabaseSync, threadId: string) {
  return Boolean(one(db, 'SELECT 1 FROM model_hub_runs m JOIN runs r ON r.id=m.runId WHERE r.threadId=? LIMIT 1', threadId))
}

export function assertHubRun(db: DatabaseSync, dir: string, runId: string, plugins?: PluginHost, at = Date.now()) {
  const grant = one(db, 'SELECT m.*,t.projectId FROM model_hub_runs m JOIN runs r ON r.id=m.runId JOIN threads t ON t.id=r.threadId WHERE m.runId=?', runId)
  if (!grant) return null
  if (!plugins?.hasFeature('model-hub')) fail('模型资源中心已停止托管', 409)
  const route = getRoute(db, grant.routeId, grant.projectId)
  const channel = getChannel(db, grant.channelId)
  if (route.revision !== grant.routeRevision || channel.revision !== grant.channelRevision || !route.details.enabled)
    fail('工作资源配置或授权已变化', 409)
  const { binding, config, adapter } = resolveBinding(db, dir, route, true, plugins)
  if (binding !== grant.binding) fail('实际工作模型绑定已改变，请重新核验', 409)
  availableChannel(db, channel, at, false)
  return { grant, channel, config, adapter }
}

export function beginHubCall(db: DatabaseSync, dir: string, runId: string, plugins?: PluginHost, at = Date.now()) {
  return inTransaction(db, () => {
    const lease = assertHubRun(db, dir, runId, plugins, at)
    if (!lease?.config) return null
    const ordinal = Number(must(db, 'SELECT count(*) n FROM model_hub_calls WHERE runId=?', runId).n) + 1
    if (ordinal > JSON.parse(String(lease.grant.reason)).maxCalls) fail('本任务的工作模型额度已用尽', 409)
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
  db.prepare('UPDATE model_hub_calls SET totalTokens=?,outcome=? WHERE runId=? AND ordinal=?')
    .run(typeof usage === 'number' && Number.isSafeInteger(usage) && usage >= 0 ? usage : null, error ? 'failed_or_uncertain' : 'responded',
      call.runId, call.ordinal)
  const upstream = error as { upstreamStatus?: number, retryAfterMs?: number } | undefined
  if (upstream?.upstreamStatus === 429)
    db.prepare('UPDATE model_hub_channels SET retryUntil=max(retryUntil,?) WHERE id=?')
      .run(Date.now() + (upstream.retryAfterMs ?? 60_000), call.channelId)
}

export function modelHubAction(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, projectId: string | null, input: Record<string, any>, allowed?: ReadonlySet<string>) {
  if (!plugins?.hasFeature('model-hub')) fail('请在插件管理中启用模型资源中心', 409)
  if (input.action === 'list') {
    const routes: RouteRow[] = db.prepare('SELECT * FROM model_hub_routes WHERE projectId IS ? ORDER BY updatedAt DESC LIMIT 150')
      .all(projectId).map(r => unpack(r, ['details'])).filter(r => !allowed || allowed.has(r.details.instanceId))
    const ids = new Set(routes.map(r => r.channelId))
    const channels: ChannelRow[] = db.prepare('SELECT * FROM model_hub_channels ORDER BY updatedAt DESC LIMIT 150').all()
      .filter(r => !allowed || ids.has(String(r.id))).map(r => unpack(r, ['details']))
    return { channels: channels.map(ch => ({ ...ch, observed: observed(db, ch.id, windowStart(ch.details, Date.now())) })), routes,
      recent: db.prepare(`SELECT m.runId,m.routeId,m.channelId,m.reason,m.reservedAt,r.status,r.taskId,t.status AS taskStatus,
        u.model AS reportedModel,u.totalTokens,
        (SELECT count(*) FROM model_hub_calls c WHERE c.runId=m.runId) AS calls
        FROM model_hub_runs m JOIN runs r ON r.id=m.runId JOIN tasks t ON t.id=r.taskId
        LEFT JOIN bot_usage_receipts u ON u.runId=m.runId WHERE t.projectId IS ? ORDER BY m.reservedAt DESC LIMIT 30`)
        .all(projectId).filter(row => routes.some(r => r.id === row.routeId)).map(row => unpack(row, ['reason'])) }
  }
  if (input.action === 'choose') {
    const need = body(input.details ?? {}, '任务要求')
    const result = chooseModelHubRoute(db, dir, { ...need, projectId, allowedInstances: allowed }, Date.now(), plugins)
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
      const row = channelDetails({ ...previous?.details, ...details })
      const key = previous?.id ?? id()
      db.prepare(`INSERT INTO model_hub_channels(id,revision,details,updatedAt) VALUES(?,1,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=revision+1,details=excluded.details,updatedAt=excluded.updatedAt`).run(key, JSON.stringify(row), now())
      changed(db, 'model_hub', { channelId: key })
      return getChannel(db, key)
    }
    if (!['route', 'evidence'].includes(input.action)) fail('未知模型资源操作')
    const previous = input.id ? getRoute(db, str(input.id, '组合 ID'), projectId) : null
    if (previous && previous.revision !== input.expectedRevision) fail('组合内容已修改，请刷新', 409)
    const key = previous?.id ?? id()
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
      if (kind !== 'user' && !evidence.url) fail('外部能力证据须填写来源链接')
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
      evidence: previous && (['instanceId', 'modelRef', 'modelVersion', 'providerId', 'effort'] as const)
        .every(k => previous.details[k] === (merged[k] || null)) ? previous.details.evidence : []
    }
    if (allowed && !allowed.has(d.instanceId)) fail('实例不在授权范围', 403)
    assertBotAllowed(db, d.instanceId, 'delegate', projectId)
    const row = { id: key, revision: (previous?.revision ?? 0) + 1, details: d, projectId, channelId, updatedAt: now() }
    if (d.enabled) resolveBinding(db, dir, row, false, plugins)
    db.prepare(`INSERT INTO model_hub_routes(id,channelId,projectId,revision,details,updatedAt) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,details=excluded.details,updatedAt=excluded.updatedAt`)
      .run(key, channelId, projectId, row.revision, JSON.stringify(d), row.updatedAt)
    changed(db, 'model_hub', { routeId: key, projectId })
    return row
  })
}

function addEvidence(db: DatabaseSync, route: RouteRow, evidence: Evidence) {
  const list = route.details.evidence.filter(e => !(e.kind === evidence.kind && e.url === evidence.url &&
    e.capability === evidence.capability && e.version === evidence.version))
  const details = { ...route.details, evidence: [...list, evidence].slice(-60) }
  db.prepare('UPDATE model_hub_routes SET revision=revision+1,details=?,updatedAt=? WHERE id=?')
    .run(JSON.stringify(details), now(), route.id)
  changed(db, 'model_hub', { routeId: route.id, projectId: route.projectId })
  return getRoute(db, route.id, route.projectId)
}

export function recordHubVerifiedRun(db: DatabaseSync, dir: string, runId: string, plugins: PluginHost) {
  const grant = one(db, `SELECT m.*,t.projectId FROM model_hub_runs m JOIN runs r ON r.id=m.runId
    JOIN tasks t ON t.id=r.taskId WHERE r.id=? AND r.status='completed' AND t.status='completed'`, runId)
  if (!grant) return null
  const route = getRoute(db, grant.routeId, grant.projectId)
  const binding = resolveBinding(db, dir, route, false, plugins).binding
  if (grant.binding !== binding) fail('运行使用的模型绑定已变化，证据不能转移到新绑定', 409)
  return addEvidence(db, route, {
    kind: 'local', at: now(), url: null, publishedAt: null, expiresAt: null, capability: 'text', version: route.details.modelVersion,
    result: 'pass', conditions: '真实任务且宿主验收通过', conclusion: '运行回执 ' + runId, confidence: 'medium', binding
  })
}
