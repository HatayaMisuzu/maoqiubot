import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fail, now, one } from '../db/index.ts'
import { importCcSwitchMigration, previewCcSwitchMigration } from './migration.ts'
import {
  applyCodexNativeProviderConfig,
  readCodexNativeConfig,
  rollbackCodexNativeConfig
} from './native-config.ts'
import {
  normalizeHomePath,
  readConnectorInstanceHints,
  resolveAgentExecutionPlan,
  type ConnectorInstanceHint,
  type ResolvedExecutionPlan
} from './resolver.ts'
import {
  ensureBuiltinProviders,
  getAgentProvider,
  getCredentialStorageCapabilities,
  getInstanceBinding,
  listAgentProviders,
  listInstanceBindings,
  listLegacyImports,
  normalizeModelEntries,
  readProviderCredentialForOrigin,
  recordBindingTestResult,
  saveAgentProvider,
  saveInstanceBinding,
  setThreadModelSelection,
  updateProviderDiscoveryCache,
  type AgentAdapterKey,
  type AgentModelEntry,
  type AgentProviderRecord,
  type AgentTestReport
} from './store.ts'

export * from './store.ts'
export * from './native-config.ts'
export * from './resolver.ts'
export * from './migration.ts'

export type AgentModelRuntimeHooks = {
  /** Per-instance non-disruptive reload via node WS */
  reloadInstance?: (
    instanceId: string,
    opts?: { allowScopeChange?: boolean }
  ) => Promise<{ ok: boolean; error?: string; models?: any[]; effortOptions?: string[]; runtimeScopeId?: string | null }>
  /** Temporarily pause/resume dispatch for specific affected instances during atomic apply without stopping unrelated instances */
  pauseInstanceDispatch?: (instanceIds: string[], paused: boolean) => void
  /** Desktop bridge hook to sync per-instance connector settings (e.g. codexProviderMode) without global restart */
  syncDesktopInstanceMode?: (input: {
    instanceId: string
    adapterKey: AgentAdapterKey
    codexProviderMode?: 'official' | 'native'
  }) => Promise<{ ok: boolean; error?: string; previousMode?: 'official' | 'native' | null }>
  /** Optional custom fetch for endpoint /models discovery (for tests) */
  fetchFn?: typeof fetch
  /** Legacy CC Switch data roots for migration scan */
  legacyRoots?: () => string[]
  /** Real Agent-path inference verification hook */
  runInferenceProbe?: (input: {
    instanceId: string
    providerId: string | null
    modelId: string | null
    reasoningEffort: string | null
    appliedVersion: number
  }) => Promise<{
    ok: boolean
    errorCode?: string
    message: string
    effectiveModel?: string | null
    effectiveEffort?: string | null
    providerConfirmed?: boolean
    modelConfirmed?: boolean
    effortConfirmed?: boolean
    rerouted?: boolean
  }>
}

type ApplyRecoveryJournal = {
  version: 1
  id: string
  startedAt: string
  instanceId: string
  affectedInstances: string[]
  codexHome: string | null
  backupConfigPath: string | null
  backupAuthPath: string | null
  configExisted: boolean
  authExisted: boolean
  authModified: boolean
  previousModes: Record<string, 'official' | 'native'>
  previousScopes: Record<string, string | null>
}

const inFlightApplyLocks = new Set<string>()
const RECOVERY_JOURNAL_FILE = 'agent-apply-recovery.json'
const MAX_DISCOVERY_BODY_BYTES = 2 * 1024 * 1024

function sanitizeErrorText(raw: string): string {
  return String(raw || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .slice(0, 500)
}

function defaultLegacyRoots(dir: string, hooks?: AgentModelRuntimeHooks): string[] {
  const roots = new Set<string>()
  if (hooks?.legacyRoots) {
    for (const r of hooks.legacyRoots()) if (r) roots.add(r)
  }
  const sibling = join(dirname(dir), 'agent-manager')
  if (existsSync(sibling)) roots.add(sibling)
  const nested = join(dir, 'agent-manager')
  if (existsSync(nested)) roots.add(nested)
  if (process.env.MAOQIU_AGENT_MANAGER_DATA) roots.add(process.env.MAOQIU_AGENT_MANAGER_DATA)
  return [...roots]
}

function activeRunCountFor(db: DatabaseSync, instanceId: string): number {
  const row = one(
    db,
    `SELECT COUNT(*) AS c FROM runs WHERE instanceId=? AND status IN ('queued','running','waiting_input','cancelling','uncertain')`,
    instanceId
  )
  return Number(row?.c ?? 0)
}

function writeJournalAtomic(dir: string, journal: ApplyRecoveryJournal) {
  const target = join(dir, RECOVERY_JOURNAL_FILE)
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(journal, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function clearJournalAndBackups(dir: string, journalId?: string) {
  rmSync(join(dir, RECOVERY_JOURNAL_FILE), { force: true })
  if (journalId) {
    rmSync(join(dir, '.agent-apply-backups', journalId), { recursive: true, force: true })
  }
}

/**
 * Recovers any interrupted agent-model apply transaction left over from a mid-apply crash.
 * Restores backed-up config.toml/auth.json & connector mode, or isolates affected instances if recovery fails.
 */
export async function recoverInterruptedAgentApply(
  db: DatabaseSync,
  dir: string,
  hooks?: AgentModelRuntimeHooks
): Promise<{ recovered: boolean; isolated: boolean; detail?: string }> {
  const journalPath = join(dir, RECOVERY_JOURNAL_FILE)
  if (!existsSync(journalPath)) return { recovered: false, isolated: false }
  let journal: ApplyRecoveryJournal | null = null
  try {
    journal = JSON.parse(readFileSync(journalPath, 'utf8')) as ApplyRecoveryJournal
  } catch (error) {
    return { recovered: false, isolated: true, detail: `无法解析中断恢复日志：${(error as Error).message}` }
  }
  if (!journal || journal.version !== 1 || !Array.isArray(journal.affectedInstances)) {
    return { recovered: false, isolated: true, detail: '中断恢复日志格式无效' }
  }

  const errors: string[] = []
  if (journal.codexHome) {
    const prevConfig = journal.configExisted && journal.backupConfigPath && existsSync(journal.backupConfigPath)
      ? readFileSync(journal.backupConfigPath, 'utf8')
      : null
    const prevAuth = journal.authExisted && journal.backupAuthPath && existsSync(journal.backupAuthPath)
      ? readFileSync(journal.backupAuthPath, 'utf8')
      : null
    const rb = rollbackCodexNativeConfig(journal.codexHome, {
      previousConfigText: prevConfig,
      previousAuthText: prevAuth,
      authModified: journal.authModified
    })
    if (!rb.ok) errors.push(rb.error || '恢复 Codex 原生文件失败')
  }

  for (const [instId, prevMode] of Object.entries(journal.previousModes || {})) {
    if (hooks?.syncDesktopInstanceMode) {
      try {
        const res = await hooks.syncDesktopInstanceMode({ instanceId: instId, adapterKey: 'codex', codexProviderMode: prevMode })
        if (!res.ok) errors.push(`恢复实例 ${instId} 模式失败：${res.error || '未知错误'}`)
      } catch (e) {
        errors.push(`恢复实例 ${instId} 模式异常：${(e as Error).message}`)
      }
    }
  }

  for (const [instId, prevScope] of Object.entries(journal.previousScopes || {})) {
    if (prevScope) {
      db.prepare('UPDATE instances SET runtimeScopeId=? WHERE id=?').run(prevScope, instId)
    }
  }

  if (errors.length) {
    const reason = '启动恢复未能完整还原上次中断的配置应用：' + errors.join('；')
    for (const instId of journal.affectedInstances) {
      const existing = getInstanceBinding(db, instId)
      if (existing) {
        saveInstanceBinding(db, dir, {
          instanceId: instId,
          adapterKey: existing.adapterKey,
          providerId: existing.providerId,
          defaultModel: existing.defaultModel,
          defaultEffort: existing.defaultEffort,
          applyState: 'failed',
          isolatedReason: reason
        })
      }
    }
    return { recovered: false, isolated: true, detail: reason }
  }

  clearJournalAndBackups(dir, journal.id)
  return { recovered: true, isolated: false, detail: '已自动恢复上次中断的外接 Agent 配置应用。' }
}

export function listAgentInstancesOverview(
  db: DatabaseSync,
  dir: string,
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
): {
  providers: AgentProviderRecord[]
  instances: ResolvedExecutionPlan[]
  credentialStorage: ReturnType<typeof getCredentialStorageCapabilities>
  legacyImports: ReturnType<typeof listLegacyImports>
} {
  ensureBuiltinProviders(db)
  const providers = listAgentProviders(db, dir)
  const hints = opts.connectorHints ?? readConnectorInstanceHints(dir)
  const dbInstances = db
    .prepare(`SELECT id, adapterKey FROM instances WHERE id!='main' AND adapterKey IN ('codex','dsh','hermes') ORDER BY id ASC`)
    .all() as Array<{ id: string; adapterKey: string }>
  const idSet = new Set<string>()
  for (const row of dbInstances) idSet.add(String(row.id))
  for (const h of hints) idSet.add(h.id)
  for (const b of listInstanceBindings(db)) idSet.add(b.instanceId)

  const instances = [...idSet]
    .sort()
    .map(instanceId => resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints }))
  return {
    providers,
    instances,
    credentialStorage: getCredentialStorageCapabilities(),
    legacyImports: listLegacyImports(db)
  }
}

export function manageProviderModels(
  db: DatabaseSync,
  dir: string,
  providerId: string,
  action: 'add' | 'remove' | 'disable' | 'enable' | 'replace',
  payload: { model?: unknown; modelId?: string; models?: unknown }
): AgentProviderRecord {
  const provider = getAgentProvider(db, dir, providerId)
  let next = [...provider.models]
  if (action === 'replace') {
    next = normalizeModelEntries(payload.models, 'manual')
  } else if (action === 'add') {
    const incoming = normalizeModelEntries(Array.isArray(payload.models) ? payload.models : [payload.model ?? payload.modelId], 'manual')
    if (!incoming.length) fail('请提供有效的模型 ID')
    for (const entry of incoming) {
      const idx = next.findIndex(m => m.id === entry.id)
      if (idx >= 0) next[idx] = { ...next[idx], ...entry, disabled: false }
      else next.push(entry)
    }
  } else if (action === 'remove') {
    const targetId = String(payload.modelId || '').trim()
    if (!targetId) fail('请指定要移除的模型 ID')
    next = next.filter(m => m.id !== targetId)
  } else if (action === 'disable' || action === 'enable') {
    const targetId = String(payload.modelId || '').trim()
    if (!targetId) fail('请指定要操作的模型 ID')
    const idx = next.findIndex(m => m.id === targetId)
    if (idx >= 0) {
      next[idx] = { ...next[idx], disabled: action === 'disable' ? true : undefined }
    } else if (action === 'disable') {
      const fromCache = provider.cachedModels.find(m => m.id === targetId)
      next.push({
        id: targetId,
        label: fromCache?.label ?? targetId,
        source: 'manual',
        disabled: true
      })
    }
  }
  return saveAgentProvider(db, dir, {
    id: provider.id,
    name: provider.name,
    adapterKey: provider.adapterKey,
    models: next
  }).provider
}

/**
 * Strictly isolated, read-only model discovery:
 * - NEVER triggers instance reload/restart just to refresh models.
 * - NEVER writes live instance models into a different provider's cache (only when provider === instance's activeProviderId).
 * - HTTP discovery uses redirect:'error', caps response size <= 2 MiB, sanitizes errors, and preserves previous cache on failure.
 */
export async function discoverAgentModels(
  db: DatabaseSync,
  dir: string,
  input: { instanceId?: string; providerId?: string },
  hooks?: AgentModelRuntimeHooks
): Promise<{
  ok: boolean
  source: 'live_connector' | 'provider_http' | 'cache'
  models: AgentModelEntry[]
  cachedAt: string | null
  error: string | null
  emptyReason: string | null
}> {
  ensureBuiltinProviders(db)
  let provider: AgentProviderRecord | null = null
  let planBefore: ResolvedExecutionPlan | null = null
  if (input.instanceId) {
    planBefore = resolveAgentExecutionPlan(db, dir, {
      instanceId: input.instanceId,
      requestedProviderId: input.providerId ?? null
    })
    provider = input.providerId ? getAgentProvider(db, dir, input.providerId) : planBefore.provider
  } else if (input.providerId) {
    provider = getAgentProvider(db, dir, input.providerId)
  }

  // 1. Read-only live connector catalog — ONLY when target provider MATCHES the instance's activeProviderId!
  if (input.instanceId && planBefore) {
    const matchesActive = !provider || provider.id === planBefore.activeProviderId
    if (matchesActive && planBefore.online) {
      const instRow = one(db, 'SELECT capabilities FROM instances WHERE id=?', input.instanceId)
      const caps = instRow?.capabilities ? JSON.parse(String(instRow.capabilities)) : {}
      const liveRaw = Array.isArray(caps?.models) ? caps.models : []
      const liveError = typeof caps?.modelListError === 'string' && caps.modelListError ? caps.modelListError : null
      if (liveError && !liveRaw.length) {
        if (provider) updateProviderDiscoveryCache(db, dir, provider.id, { error: liveError })
        return {
          ok: false,
          source: 'cache',
          models: provider?.cachedModels ?? [],
          cachedAt: provider?.cachedAt ?? null,
          error: liveError,
          emptyReason: null
        }
      }
      if (liveRaw.length > 0) {
        const normalized = normalizeModelEntries(liveRaw, 'discovered')
        if (provider) {
          updateProviderDiscoveryCache(db, dir, provider.id, { models: normalized, error: null })
        }
        return {
          ok: true,
          source: 'live_connector',
          models: normalized,
          cachedAt: now(),
          error: null,
          emptyReason: null
        }
      }
    }
  }

  // 2. If provider has a custom HTTP endpoint (e.g. Codex custom OpenAI-compatible provider), query GET /models safely
  if (provider && provider.baseUrl && (provider.authMode === 'api_key' || provider.authMode === 'env_key')) {
    const expectedOrigin = URL.parse(provider.baseUrl)?.origin ?? null
    const credCheck = readProviderCredentialForOrigin(dir, provider.id, expectedOrigin, {
      protocol: provider.protocol,
      authMode: provider.authMode
    })
    if (credCheck.originMismatch) {
      const msg = '供应商端点域名、协议或认证方式已变更，为保护凭据安全已阻止自动携带旧密钥，请重新保存 API Key 后重试。'
      updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
      return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
    }
    const token =
      provider.authMode === 'env_key'
        ? (provider.envKeyName ? process.env[provider.envKeyName] ?? null : null)
        : (credCheck.value || (provider.envKeyName ? process.env[provider.envKeyName] ?? null : null))
    const headers: Record<string, string> = { Accept: 'application/json', ...provider.headers }
    if (token) headers.Authorization = `Bearer ${token}`
    const endpoint = provider.baseUrl.replace(/\/$/, '') + '/models'
    const fetchImpl = hooks?.fetchFn ?? fetch
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 10000)
    try {
      const res = await fetchImpl(endpoint, { method: 'GET', headers, redirect: 'error', signal: ctrl.signal })
      if (!res.ok) {
        const msg = `模型发现请求返回 HTTP ${res.status}`
        updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
        return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
      }
      const rawText = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json())
      if (Buffer.byteLength(rawText, 'utf8') > MAX_DISCOVERY_BODY_BYTES) {
        const msg = '供应商 /models 响应体超过 2 MiB 安全上限，已拒绝解析'
        updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
        return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
      }
      const data = JSON.parse(rawText) as any
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
      const models = normalizeModelEntries(
        list.map((m: any) =>
          typeof m === 'string'
            ? { id: m, label: m, source: 'discovered' }
            : { id: String(m?.id || m?.model || '').trim(), label: String(m?.name || m?.display_name || m?.id || m?.model || '').trim(), source: 'discovered' }
        ),
        'discovered'
      )
      const updated = updateProviderDiscoveryCache(db, dir, provider.id, { models, error: null })
      return {
        ok: true,
        source: 'provider_http',
        models: updated.cachedModels,
        cachedAt: updated.cachedAt,
        error: null,
        emptyReason: models.length ? null : '供应商 /models 返回了空列表；你仍可手动添加模型 ID。'
      }
    } catch (e) {
      const rawMsg = (e as Error).name === 'AbortError' ? '模型发现请求超时（10 秒）' : `模型发现失败：${(e as Error).message}`
      const msg = sanitizeErrorText(rawMsg)
      updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
      return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    ok: false,
    source: 'cache',
    models: provider?.cachedModels ?? [],
    cachedAt: provider?.cachedAt ?? null,
    error: input.instanceId && planBefore && provider && provider.id !== planBefore.activeProviderId
      ? '该供应商尚未应用到此实例且不支持独立 HTTP /models 查询，暂无法借用其他供应商的在线模型目录。'
      : input.instanceId
        ? '实例当前离线或原生客户端未返回模型目录。'
        : '当前供应商不支持直接 HTTP 模型发现，请通过已应用该供应商的在线实例发现或手动添加模型 ID。',
    emptyReason: '无可用在线发现途径；可手动添加模型 ID。'
  }
}

export function selectThreadOrRunModel(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    threadId?: string | null
    providerId?: string | null
    modelId?: string | null
    reasoningEffort?: string | null
    scope?: 'run' | 'thread'
  }
) {
  const plan = resolveAgentExecutionPlan(db, dir, {
    instanceId: input.instanceId,
    threadId: input.threadId,
    requestedProviderId: input.providerId,
    requestedModelId: input.modelId,
    requestedEffort: input.reasoningEffort
  })
  if (plan.isolatedReason) {
    fail(`实例当前处于配置恢复隔离状态（${plan.isolatedReason}），请先恢复配置后再选择模型`, 409)
  }
  if (input.providerId) {
    if (!plan.provider) fail(`指定的供应商「${input.providerId}」不存在`, 404)
    if (plan.provider.adapterKey !== plan.adapterKey) {
      fail(`供应商「${plan.provider.name}」与实例类型 ${plan.adapterKey} 不匹配`, 409)
    }
    if (!plan.provider.enabled) {
      fail(`供应商「${plan.provider.name}」已停用`, 409)
    }
  }
  if (input.modelId) {
    const entry = plan.availableModels.find(m => m.id === input.modelId)
    if (entry?.disabled) fail(`模型「${input.modelId}」已停用，请先启用或选择其他模型`, 409)
  }
  if (input.reasoningEffort && plan.adapterKey === 'hermes' && !plan.supportedEfforts.length) {
    fail('Hermes 原生 ACP 当前未声明推理强度选项，无法设置推理强度', 409)
  }
  if (input.reasoningEffort && plan.supportedEfforts.length && !plan.supportedEfforts.includes(input.reasoningEffort)) {
    fail(`不支持的推理强度「${input.reasoningEffort}」，可选值：${plan.supportedEfforts.join(', ')}`, 400)
  }

  const scope = input.scope ?? 'run'
  if (input.threadId) {
    const thread = one(db, 'SELECT id, instanceId FROM threads WHERE id=?', input.threadId)
    if (!thread) fail('话题不存在', 404)
    if (thread.instanceId !== input.instanceId) fail('话题与目标实例不匹配', 409)
    setThreadModelSelection(db, input.threadId, {
      providerId: input.providerId !== undefined ? input.providerId : undefined,
      modelId: input.modelId !== undefined ? input.modelId : undefined,
      reasoningEffort: input.reasoningEffort !== undefined ? input.reasoningEffort : undefined,
      scope
    })
    return {
      scope,
      persisted: true,
      persistedToInstanceDefaults: false,
      plan: resolveAgentExecutionPlan(db, dir, {
        instanceId: input.instanceId,
        threadId: input.threadId
      })
    }
  }

  // Honest contract when no threadId is provided: do NOT claim it was saved or auto-applied!
  return {
    scope,
    persisted: false,
    persistedToInstanceDefaults: false,
    nextTaskParams: {
      instanceId: input.instanceId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      selectionScope: scope
    },
    note: '未指定 threadId，该选择仅作为下一轮 task_delegate 的显式参数方案，尚未写入任何话题或实例默认配置。',
    plan
  }
}

export function updateInstanceDefaults(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    adapterKey?: AgentAdapterKey
    providerId?: string | null
    defaultModel?: string | null
    defaultEffort?: string | null
  }
) {
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
  const adapterKey = input.adapterKey ?? plan.adapterKey
  const binding = saveInstanceBinding(db, dir, {
    instanceId: input.instanceId,
    adapterKey,
    providerId: input.providerId,
    defaultModel: input.defaultModel,
    defaultEffort: input.defaultEffort,
    applyState: 'saved'
  })
  return {
    binding,
    plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
  }
}

export async function applyInstanceBinding(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks,
  opts: { connectorHints?: ConnectorInstanceHint[]; autoApplyWhenIdle?: boolean } = {}
): Promise<{
  applied: boolean
  applyState: string
  deferred: boolean
  busyInstances: string[]
  affectedInstances: string[]
  rolledBack: boolean
  recoveryRequired: boolean
  message: string
  plan: ResolvedExecutionPlan
}> {
  const hints = opts.connectorHints ?? readConnectorInstanceHints(dir)
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
  const hint = hints.find(h => h.id === instanceId)

  // Guard 1: Remote nodes cannot have local files written from this host
  if (plan.nodeId !== 'local') {
    fail(`实例「${plan.instanceName}」位于远端节点（${plan.nodeId}），本机无法直接写入远端配置；请在目标节点维护其原生配置`, 409)
  }

  const binding = plan.binding ?? saveInstanceBinding(db, dir, {
    instanceId,
    adapterKey: plan.adapterKey,
    providerId: plan.resolved.providerId,
    defaultModel: plan.resolved.modelId,
    defaultEffort: plan.resolved.reasoningEffort,
    applyState: 'saved'
  })
  const provider = binding.providerId ? getAgentProvider(db, dir, binding.providerId) : null
  if (!provider) fail('目标供应商不存在，无法应用', 404)
  if (!provider.enabled) fail(`供应商「${provider.name}」已停用，无法应用`, 409)

  // Guard 2: Honest adapter support — NEVER pretend DSH/Hermes custom non-native provider was written to disk!
  if ((plan.adapterKey === 'dsh' || plan.adapterKey === 'hermes') && provider.authMode !== 'native') {
    fail(
      `${plan.adapterKey.toUpperCase()} 当前仅支持原生配置（native / profile / patch / ACP）绑定，不支持将自定义 ${provider.authMode} 供应商直接写入原生配置文件；请使用原生配置或独立配置目录实例`,
      409
    )
  }

  // Guard 3: Read-only external connector JSON cannot sync codexProviderMode changes
  const desiredCodexMode: 'official' | 'native' | null =
    plan.adapterKey === 'codex'
      ? (provider.authMode === 'official' ? 'official' : 'native')
      : null
  const currentCodexMode = hint?.codexProviderMode ?? 'official'
  if (plan.adapterKey === 'codex' && hint?.editable === false && desiredCodexMode !== currentCodexMode) {
    fail('当前使用只读独立连接器 JSON（MAOQIU_CONNECTOR_CONFIG），无法自动切换 codexProviderMode，请在原配置文件中修改', 409)
  }

  // Acquire per-home/instance concurrency lock to prevent concurrent apply races!
  const lockKey = normalizeHomePath(hint?.configurationHome) || `inst:${instanceId}`
  if (inFlightApplyLocks.has(lockKey)) {
    fail('同一配置目录或实例正在执行配置应用，请稍候重试', 409)
  }
  inFlightApplyLocks.add(lockKey)

  // Pause new dispatches ONLY for affectedInstances during busy-check -> write -> reload!
  hooks?.pauseInstanceDispatch?.(plan.affectedInstances, true)

  const journalId = randomUUID()
  const previousModes: Record<string, 'official' | 'native'> = {}
  const previousScopes: Record<string, string | null> = {}
  let codexSnapshot: { codexHome: string; previousConfigText: string | null; previousAuthText: string | null; authModified: boolean } | null = null
  let configPath: string | null = null
  let modeChangedInstances: string[] = []
  let reloadedInstances: string[] = []
  let journalWritten = false

  try {
    // Check busy runs across target + shared-home siblings AFTER pausing new dispatches (zero race window!)
    const busyInstances = plan.affectedInstances.filter(id => activeRunCountFor(db, id) > 0)
    if (busyInstances.length) {
      saveInstanceBinding(db, dir, {
        instanceId,
        adapterKey: plan.adapterKey,
        providerId: binding.providerId,
        defaultModel: binding.defaultModel,
        defaultEffort: binding.defaultEffort,
        applyState: 'pending_apply',
        pendingAutoApply: opts.autoApplyWhenIdle !== false
      })
      return {
        applied: false,
        applyState: 'pending_apply',
        deferred: true,
        busyInstances,
        affectedInstances: plan.affectedInstances,
        rolledBack: false,
        recoveryRequired: false,
        message: `实例 ${busyInstances.join('、')} 当前有运行中或待核对任务，已挂起为待生效（pending_apply），不会中断正在执行的任务；空闲后可自动或手动应用。`,
        plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
      }
    }

    // Record previous scopes & modes before touching anything
    for (const targetId of plan.affectedInstances) {
      const row = one(db, 'SELECT runtimeScopeId FROM instances WHERE id=?', targetId)
      previousScopes[targetId] = row?.runtimeScopeId ? String(row.runtimeScopeId) : null
      const tHint = hints.find(h => h.id === targetId)
      if (plan.adapterKey === 'codex') {
        previousModes[targetId] = tHint?.codexProviderMode ?? 'official'
      }
    }

    // Prepare crash-safe backup files on disk before any mutation
    const backupDir = join(dir, '.agent-apply-backups', journalId)
    let backupConfigPath: string | null = null
    let backupAuthPath: string | null = null
    let configExisted = false
    let authExisted = false
    const needsCodexFileWrite =
      plan.adapterKey === 'codex' &&
      (provider.authMode === 'api_key' || provider.authMode === 'env_key') &&
      Boolean(hint?.configurationHome)

    if (needsCodexFileWrite && hint?.configurationHome) {
      mkdirSync(backupDir, { recursive: true })
      const cfgFile = join(hint.configurationHome, 'config.toml')
      const authFile = join(hint.configurationHome, 'auth.json')
      if (existsSync(cfgFile)) {
        configExisted = true
        backupConfigPath = join(backupDir, 'config.toml.bak')
        writeFileSync(backupConfigPath, readFileSync(cfgFile, 'utf8'), { mode: 0o600 })
      }
      if (existsSync(authFile)) {
        authExisted = true
        backupAuthPath = join(backupDir, 'auth.json.bak')
        writeFileSync(backupAuthPath, readFileSync(authFile, 'utf8'), { mode: 0o600 })
      }
    }

    const journal: ApplyRecoveryJournal = {
      version: 1,
      id: journalId,
      startedAt: now(),
      instanceId,
      affectedInstances: plan.affectedInstances,
      codexHome: needsCodexFileWrite ? (hint?.configurationHome ?? null) : null,
      backupConfigPath,
      backupAuthPath,
      configExisted,
      authExisted,
      authModified: false,
      previousModes,
      previousScopes
    }
    writeJournalAtomic(dir, journal)
    journalWritten = true

    // Step 1: Write Codex native config ONLY for api_key / env_key custom providers (NEVER clobber official/native files!)
    if (needsCodexFileWrite && hint?.configurationHome) {
      if (!provider.baseUrl) fail('自定义 Codex 供应商缺少 Base URL，无法写入原生配置', 400)
      const expectedOrigin = URL.parse(provider.baseUrl)?.origin ?? null
      const cred = provider.authMode === 'api_key'
        ? readProviderCredentialForOrigin(dir, provider.id, expectedOrigin, { protocol: provider.protocol, authMode: provider.authMode })
        : { value: null, originMismatch: false, protection: null }
      if (cred.originMismatch) {
        fail('供应商 Base URL 域名、协议或认证方式已变更，为防止凭据误发已阻止应用，请重新保存 API Key', 409)
      }
      if (provider.authMode === 'env_key' && !provider.envKeyName) {
        fail('env_key 模式供应商缺少环境变量名（envKeyName）', 400)
      }
      const providerKey = String(provider.extraConfig?.providerKey || provider.id.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64)
      const res = applyCodexNativeProviderConfig(hint.configurationHome, {
        providerKey,
        providerName: provider.name,
        baseUrl: provider.baseUrl,
        authMode: provider.authMode as 'api_key' | 'env_key',
        wireApi: provider.wireApi || 'responses',
        envKey: provider.envKeyName,
        headers: provider.headers,
        model: binding.defaultModel ?? provider.defaultModel ?? undefined,
        reasoningEffort: binding.defaultEffort ?? provider.defaultEffort ?? undefined,
        apiKey: provider.authMode === 'api_key' ? (cred.value ?? undefined) : undefined
      })
      codexSnapshot = {
        codexHome: hint.configurationHome,
        previousConfigText: res.previousConfigText,
        previousAuthText: res.previousAuthText,
        authModified: res.authModified
      }
      configPath = res.configPath
      journal.authModified = res.authModified
      writeJournalAtomic(dir, journal)
    }

    // Step 2: Sync desktop connector codexProviderMode across ALL affected shared-home instances
    if (plan.adapterKey === 'codex' && desiredCodexMode && hooks?.syncDesktopInstanceMode) {
      for (const targetId of plan.affectedInstances) {
        const modeRes = await hooks.syncDesktopInstanceMode({
          instanceId: targetId,
          adapterKey: 'codex',
          codexProviderMode: desiredCodexMode
        })
        if (!modeRes.ok) throw Error(modeRes.error || `同步实例 ${targetId} 模式失败`)
        modeChangedInstances.push(targetId)
      }
    }

    // Step 3: Per-instance non-disruptive local reload (ONLY affectedInstances, NEVER stopping unrelated instances!)
    const scopeChanged = Boolean(
      plan.adapterKey === 'codex' &&
      (provider.id !== plan.activeProviderId || desiredCodexMode !== currentCodexMode || needsCodexFileWrite)
    )
    const newScopes: Record<string, string | null> = {}
    let reloadConfirmed = false
    if (hooks?.reloadInstance) {
      for (const targetId of plan.affectedInstances) {
        const instRow = one(db, 'SELECT online FROM instances WHERE id=?', targetId)
        if (!instRow?.online) continue
        const reloadRes = await hooks.reloadInstance(targetId, { allowScopeChange: scopeChanged })
        if (!reloadRes.ok) throw Error(reloadRes.error || `实例 ${targetId} 局部重载失败`)
        reloadedInstances.push(targetId)
        newScopes[targetId] = reloadRes.runtimeScopeId ?? previousScopes[targetId] ?? null
        if (targetId === instanceId) {
          reloadConfirmed = true
          if (Array.isArray(reloadRes.models)) {
            updateProviderDiscoveryCache(db, dir, provider.id, {
              models: normalizeModelEntries(reloadRes.models, 'discovered'),
              error: null
            })
          }
        }
      }
    }

    // Step 4: Atomically persist appliedBinding across ALL affected shared-home instances so DB stays 100% consistent!
    for (const targetId of plan.affectedInstances) {
      const targetBinding = targetId === instanceId ? binding : getInstanceBinding(db, targetId)
      saveInstanceBinding(db, dir, {
        instanceId: targetId,
        adapterKey: plan.adapterKey,
        providerId: binding.providerId,
        defaultModel: targetId === instanceId ? binding.defaultModel : (targetBinding?.defaultModel ?? binding.defaultModel),
        defaultEffort: targetId === instanceId ? binding.defaultEffort : (targetBinding?.defaultEffort ?? binding.defaultEffort),
        markApplied: true,
        applyState: 'applied',
        appliedCodexMode: desiredCodexMode,
        appliedRuntimeScopeId: newScopes[targetId] ?? previousScopes[targetId] ?? null,
        effective: {
          providerId: binding.providerId,
          modelId: targetId === instanceId ? (binding.defaultModel ?? provider.defaultModel ?? null) : (targetBinding?.defaultModel ?? provider.defaultModel ?? null),
          reasoningEffort: targetId === instanceId ? (binding.defaultEffort ?? provider.defaultEffort ?? null) : (targetBinding?.defaultEffort ?? provider.defaultEffort ?? null),
          source: reloadConfirmed ? 'local_reload' : 'config_written',
          confirmed: false,
          modelConfirmed: false,
          providerConfirmed: reloadConfirmed,
          effortConfirmed: false,
          runtimeScopeId: newScopes[targetId] ?? previousScopes[targetId] ?? null,
          configPath
        }
      })
    }

    clearJournalAndBackups(dir, journalId)
    journalWritten = false

    return {
      applied: true,
      applyState: 'applied',
      deferred: false,
      busyInstances: [],
      affectedInstances: plan.affectedInstances,
      rolledBack: false,
      recoveryRequired: false,
      message: reloadConfirmed
        ? `已局部应用到实例「${plan.instanceName}」${plan.sharedHomeInstances.length ? `（及共享目录实例 ${plan.sharedHomeInstances.join('、')}）` : ''}并完成轻量重载，未中断其他运行中实例。`
        : `已保存并写入实例「${plan.instanceName}」绑定配置（待在线连接或真实推理探测验证生效）。`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  } catch (error) {
    const failureMsg = sanitizeErrorText((error as Error).message)
    const rollbackErrors: string[] = []

    // Rollback 1: Restore config.toml & auth.json and verify disk readback!
    if (codexSnapshot) {
      const rb = rollbackCodexNativeConfig(codexSnapshot.codexHome, {
        previousConfigText: codexSnapshot.previousConfigText,
        previousAuthText: codexSnapshot.previousAuthText,
        authModified: codexSnapshot.authModified
      })
      if (!rb.ok) rollbackErrors.push(rb.error || 'Codex 原生文件回滚失败')
    }

    // Rollback 2: Restore desktop connector mode for all modified instances
    if (modeChangedInstances.length && hooks?.syncDesktopInstanceMode) {
      for (const targetId of modeChangedInstances) {
        const prevMode = previousModes[targetId]
        if (!prevMode) continue
        try {
          const res = await hooks.syncDesktopInstanceMode({ instanceId: targetId, adapterKey: 'codex', codexProviderMode: prevMode })
          if (!res.ok) rollbackErrors.push(`恢复实例 ${targetId} 模式失败：${res.error || '未知错误'}`)
        } catch (e) {
          rollbackErrors.push(`恢复实例 ${targetId} 模式异常：${(e as Error).message}`)
        }
      }
    }

    // Rollback 3: Restore previous runtimeScopeId and reload any instance that was already reloaded
    for (const targetId of reloadedInstances) {
      if (previousScopes[targetId]) {
        db.prepare('UPDATE instances SET runtimeScopeId=? WHERE id=?').run(previousScopes[targetId], targetId)
      }
      if (hooks?.reloadInstance) {
        try {
          const rr = await hooks.reloadInstance(targetId, { allowScopeChange: true })
          if (!rr.ok) rollbackErrors.push(`恢复重载实例 ${targetId} 失败：${rr.error || '未知错误'}`)
        } catch (e) {
          rollbackErrors.push(`恢复重载实例 ${targetId} 异常：${(e as Error).message}`)
        }
      }
    }

    const rollbackFullyOk = rollbackErrors.length === 0
    const isolatedReason = rollbackFullyOk
      ? null
      : `应用失败且自动回滚不完整：${rollbackErrors.join('；')}`

    if (rollbackFullyOk && journalWritten) {
      clearJournalAndBackups(dir, journalId)
    }

    // Mark failed state WITHOUT corrupting existing appliedBinding!
    saveInstanceBinding(db, dir, {
      instanceId,
      adapterKey: plan.adapterKey,
      providerId: binding.providerId,
      defaultModel: binding.defaultModel,
      defaultEffort: binding.defaultEffort,
      applyState: 'failed',
      isolatedReason,
      clearPendingIntent: true
    })
    if (isolatedReason) {
      for (const siblingId of plan.sharedHomeInstances) {
        const sb = getInstanceBinding(db, siblingId)
        if (sb) {
          saveInstanceBinding(db, dir, {
            instanceId: siblingId,
            adapterKey: sb.adapterKey,
            providerId: sb.providerId,
            defaultModel: sb.defaultModel,
            defaultEffort: sb.defaultEffort,
            applyState: 'failed',
            isolatedReason
          })
        }
      }
    }

    return {
      applied: false,
      applyState: 'failed',
      deferred: false,
      busyInstances: [],
      affectedInstances: plan.affectedInstances,
      rolledBack: rollbackFullyOk && Boolean(codexSnapshot || modeChangedInstances.length || reloadedInstances.length),
      recoveryRequired: !rollbackFullyOk,
      message: rollbackFullyOk
        ? `应用失败：${failureMsg}${codexSnapshot || modeChangedInstances.length ? '（已完整回滚配置、模式与连接状态）' : ''}`
        : `应用失败：${failureMsg}；自动回滚未完全成功（${rollbackErrors.join('；')}），受影响实例已隔离，请核对后重试恢复。`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  } finally {
    hooks?.pauseInstanceDispatch?.(plan.affectedInstances, false)
    inFlightApplyLocks.delete(lockKey)
  }
}

/**
 * Checks whether an instance (or any sibling sharing its home) has an eligible `pending_apply`
 * intent whose version matches current configVersion and all affected instances are now idle.
 * Called automatically when runs reach terminal state.
 */
export async function processPendingAppliesForInstance(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks
): Promise<{ triggered: boolean; instanceId?: string; result?: Awaited<ReturnType<typeof applyInstanceBinding>> }> {
  const hints = readConnectorInstanceHints(dir)
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
  const candidates = plan.affectedInstances
  for (const candId of candidates) {
    const b = getInstanceBinding(db, candId)
    if (!b || b.applyState !== 'pending_apply' || !b.pendingIntent?.autoApply) continue
    if (b.pendingIntent.version !== b.configVersion) continue
    const candPlan = resolveAgentExecutionPlan(db, dir, { instanceId: candId, connectorHints: hints })
    const anyBusy = candPlan.affectedInstances.some(id => activeRunCountFor(db, id) > 0)
    if (anyBusy) continue
    const res = await applyInstanceBinding(db, dir, candId, hooks, { connectorHints: hints })
    return { triggered: true, instanceId: candId, result: res }
  }
  return { triggered: false }
}

export async function rollbackInstanceBinding(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks,
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
) {
  const existing = getInstanceBinding(db, instanceId)
  const target = existing?.previousBinding
    || (existing?.appliedBinding && (existing.applyState === 'failed' || existing.applyState === 'saved' || existing.providerId !== existing.appliedBinding.providerId)
      ? existing.appliedBinding
      : null)
  if (!target) {
    fail('当前实例没有可回滚的上一份已应用配置快照', 409)
  }
  saveInstanceBinding(db, dir, {
    instanceId,
    adapterKey: existing!.adapterKey,
    providerId: target.providerId,
    defaultModel: target.defaultModel,
    defaultEffort: target.defaultEffort,
    applyState: 'saved',
    isolatedReason: null
  })
  return await applyInstanceBinding(db, dir, instanceId, hooks, opts)
}

export function resetAgentSelectionOrBinding(
  db: DatabaseSync,
  dir: string,
  input: { instanceId: string; threadId?: string | null; scope: 'thread' | 'instance' }
) {
  if (input.scope === 'thread') {
    if (!input.threadId) fail('重置话题选择需要提供 threadId')
    const thread = one(db, 'SELECT id, instanceId FROM threads WHERE id=?', input.threadId)
    if (!thread) fail('话题不存在', 404)
    if (thread.instanceId !== input.instanceId) fail('话题与目标实例不匹配', 409)
    setThreadModelSelection(db, input.threadId, {
      modelId: null,
      providerId: null,
      reasoningEffort: null,
      scope: null,
      baselineModel: null,
      baselineEffort: null,
      restoreBaselineNext: false
    })
    return {
      resetScope: 'thread',
      plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, threadId: input.threadId })
    }
  }
  const hints = readConnectorInstanceHints(dir)
  const hint = hints.find(h => h.id === input.instanceId)
  const current = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, connectorHints: hints })
  const builtinId =
    current.adapterKey === 'codex'
      ? (hint?.codexProviderMode === 'native' ? 'codex-native' : 'codex-official')
      : current.adapterKey === 'dsh'
        ? 'dsh-native'
        : 'hermes-native'
  saveInstanceBinding(db, dir, {
    instanceId: input.instanceId,
    adapterKey: current.adapterKey,
    providerId: builtinId,
    defaultModel: null,
    defaultEffort: null,
    applyState: 'saved',
    isolatedReason: null
  })
  return {
    resetScope: 'instance',
    plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, connectorHints: hints })
  }
}

export async function testAgentInstance(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    kind: 'config' | 'handshake' | 'discover' | 'inference'
    threadId?: string | null
    providerId?: string | null
    modelId?: string | null
    reasoningEffort?: string | null
  },
  hooks?: AgentModelRuntimeHooks
): Promise<AgentTestReport> {
  const plan = resolveAgentExecutionPlan(db, dir, {
    instanceId: input.instanceId,
    threadId: input.threadId,
    requestedProviderId: input.providerId,
    requestedModelId: input.modelId,
    requestedEffort: input.reasoningEffort
  })
  const testedAt = now()
  const requested = {
    providerId: plan.resolved.providerId,
    modelId: plan.resolved.modelId,
    reasoningEffort: plan.resolved.reasoningEffort
  }

  let report: AgentTestReport
  let allowMarkVerified = false

  if (input.kind === 'config') {
    const issues: string[] = [...plan.conflicts]
    if (plan.provider && plan.provider.authMode === 'api_key') {
      const origin = plan.provider.baseUrl ? URL.parse(plan.provider.baseUrl)?.origin ?? null : null
      const cred = readProviderCredentialForOrigin(dir, plan.provider.id, origin, {
        protocol: plan.provider.protocol,
        authMode: plan.provider.authMode
      })
      if (cred.originMismatch) issues.push('凭据域名、协议或认证方式与当前配置不匹配，请重新输入 API Key')
      else if (!cred.value && !(plan.provider.envKeyName && process.env[plan.provider.envKeyName])) {
        issues.push('缺少可用的 API Key 或环境变量凭据')
      }
    }
    if (plan.adapterKey === 'codex' && (plan.provider?.authMode === 'api_key' || plan.provider?.authMode === 'env_key') && !plan.provider?.baseUrl) {
      issues.push('自定义 Codex 供应商缺少 Base URL')
    }
    if (plan.adapterKey === 'codex' && plan.nativeConfig && 'error' in plan.nativeConfig && plan.nativeConfig.error) {
      issues.push(plan.nativeConfig.error)
    }
    report = {
      kind: 'config',
      ok: issues.length === 0,
      stage: 'config_validation',
      errorCode: issues.length ? 'CONFIG_CONFLICT_OR_INCOMPLETE' : null,
      message: issues.length ? issues.join('；') : '配置合法性与本地覆盖检查通过。',
      requested,
      testedAt
    }
  } else if (input.kind === 'handshake') {
    const inst = one(db, 'SELECT * FROM instances WHERE id=?', input.instanceId)
    const caps = inst?.capabilities ? JSON.parse(String(inst.capabilities)) : {}
    const actions = inst?.availableActions ? JSON.parse(String(inst.availableActions)) : []
    if (!inst || !inst.online) {
      report = {
        kind: 'handshake',
        ok: false,
        stage: 'connector_handshake',
        errorCode: 'INSTANCE_OFFLINE',
        message: caps?.error ? `实例未在线：${caps.error}` : '实例当前离线，未完成原生连接器握手。',
        requested,
        testedAt
      }
    } else if (!actions.includes('run')) {
      report = {
        kind: 'handshake',
        ok: false,
        stage: 'connector_handshake',
        errorCode: 'RUN_ACTION_UNAVAILABLE',
        message: '实例已连接，但当前未开放 run 执行能力。',
        requested,
        testedAt
      }
    } else {
      report = {
        kind: 'handshake',
        ok: true,
        stage: 'connector_handshake',
        errorCode: null,
        message: `实例在线，原生协议握手正常${caps?.version ? `（版本 ${caps.version}）` : ''}（注意：握手通过不代表真实模型推理已验证）。`,
        requested,
        evidence: { requestCompleted: false, modelConfirmed: false, providerConfirmed: false, effortConfirmed: false },
        testedAt
      }
    }
  } else if (input.kind === 'discover') {
    const disc = await discoverAgentModels(db, dir, { instanceId: input.instanceId, providerId: plan.resolved.providerId ?? undefined }, hooks)
    report = {
      kind: 'discover',
      ok: disc.ok,
      stage: 'model_discovery',
      errorCode: disc.ok ? null : 'DISCOVERY_FAILED',
      message: disc.ok
        ? disc.models.length
          ? `发现 ${disc.models.length} 个模型（来源：${disc.source}）。`
          : disc.emptyReason || '模型目录为空。'
        : disc.error || '模型发现失败。',
      requested,
      testedAt
    }
  } else {
    // Level 4: Real Agent-path inference verification (strictly rejects unapplied provider & checks evidence!)
    if (plan.isolatedReason) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INSTANCE_ISOLATED',
        message: `实例处于恢复隔离状态（${plan.isolatedReason}），禁止推理验证。`,
        requested,
        testedAt
      }
    } else if (!plan.online) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INSTANCE_OFFLINE',
        message: '实例当前离线，无法执行真实 Agent 推理验证。',
        requested,
        testedAt
      }
    } else if (plan.resolved.providerId && plan.resolved.providerId !== plan.activeProviderId) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'PROVIDER_NOT_APPLIED',
        message: `目标供应商「${plan.resolved.providerName ?? plan.resolved.providerId}」尚未应用到实例（当前生效：${plan.activeProviderId}），不能拿旧供应商验证新供应商；请先点击「局部应用」。`,
        requested,
        testedAt
      }
    } else if (!hooks?.runInferenceProbe) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INFERENCE_PROBE_UNAVAILABLE',
        message: '当前运行环境未挂载实时 Agent 推理探测通道；请通过实际话题发送一条短消息验证真实推理生效。',
        requested,
        testedAt
      }
    } else {
      try {
        const probe = await hooks.runInferenceProbe({
          instanceId: input.instanceId,
          providerId: plan.activeProviderId,
          modelId: plan.resolved.modelId,
          reasoningEffort: plan.resolved.reasoningEffort,
          appliedVersion: plan.binding?.appliedVersion ?? 0
        })
        const effectiveModel = probe.effectiveModel ?? null
        const effectiveEffort = probe.effectiveEffort ?? null
        const rerouted = probe.rerouted === true || Boolean(effectiveModel && plan.resolved.modelId && effectiveModel !== plan.resolved.modelId)
        const matchesAppliedBinding = Boolean(
          plan.binding &&
          plan.binding.appliedVersion > 0 &&
          plan.binding.appliedVersion === plan.binding.configVersion &&
          plan.binding.appliedBinding?.providerId === plan.activeProviderId &&
          (!input.modelId || input.modelId === (plan.binding.appliedBinding?.defaultModel ?? plan.resolved.modelId)) &&
          (!input.reasoningEffort || input.reasoningEffort === (plan.binding.appliedBinding?.defaultEffort ?? plan.resolved.reasoningEffort))
        )
        const modelConfirmed = probe.modelConfirmed === true || Boolean(probe.ok && effectiveModel)
        const providerConfirmed = probe.providerConfirmed === true
        const effortConfirmed = probe.effortConfirmed === true || Boolean(probe.ok && plan.resolved.reasoningEffort && effectiveEffort === plan.resolved.reasoningEffort)
        allowMarkVerified = Boolean(probe.ok && matchesAppliedBinding && modelConfirmed && !rerouted)
        report = {
          kind: 'inference',
          ok: probe.ok,
          stage: 'agent_inference',
          errorCode: probe.ok ? null : (probe.errorCode || 'INFERENCE_FAILED'),
          message: sanitizeErrorText(probe.message) + (rerouted ? `（注意：请求模型 ${plan.resolved.modelId}，实际回传 ${effectiveModel}）` : ''),
          requested,
          effective: {
            providerId: plan.activeProviderId,
            modelId: effectiveModel,
            reasoningEffort: effectiveEffort,
            source: 'inference_probe',
            confirmed: Boolean(probe.ok && modelConfirmed),
            modelConfirmed,
            providerConfirmed,
            effortConfirmed,
            runtimeScopeId: one(db, 'SELECT runtimeScopeId FROM instances WHERE id=?', input.instanceId)?.runtimeScopeId ?? null
          },
          evidence: {
            requestCompleted: probe.ok,
            modelConfirmed,
            providerConfirmed,
            effortConfirmed,
            rerouted,
            matchesAppliedBinding
          },
          testedAt
        }
      } catch (e) {
        report = {
          kind: 'inference',
          ok: false,
          stage: 'agent_inference',
          errorCode: 'INFERENCE_EXCEPTION',
          message: `推理验证异常：${sanitizeErrorText((e as Error).message)}`,
          requested,
          testedAt
        }
      }
    }
  }

  recordBindingTestResult(db, input.instanceId, report, { allowMarkVerified })
  return report
}

export function previewLegacyMigration(
  db: DatabaseSync,
  dir: string,
  customRoots?: string[],
  hooks?: AgentModelRuntimeHooks
) {
  const roots = customRoots?.length ? customRoots : defaultLegacyRoots(dir, hooks)
  return previewCcSwitchMigration(db, dir, roots)
}

export function runLegacyMigration(
  db: DatabaseSync,
  dir: string,
  input: { roots?: string[]; selectedFingerprints?: string[]; includeResources?: boolean } = {},
  hooks?: AgentModelRuntimeHooks
) {
  const roots = input.roots?.length ? input.roots : defaultLegacyRoots(dir, hooks)
  return importCcSwitchMigration(db, dir, roots, {
    selectedFingerprints: input.selectedFingerprints,
    includeResources: input.includeResources
  })
}

export function detectCodexNativeProviders(codexHome: string) {
  return readCodexNativeConfig(codexHome)
}
