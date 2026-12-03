import { existsSync } from 'node:fs'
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
  readConnectorInstanceHints,
  resolveAgentExecutionPlan,
  type ConnectorInstanceHint,
  type ResolvedExecutionPlan
} from './resolver.ts'
import {
  ensureBuiltinProviders,
  getAgentProvider,
  getInstanceBinding,
  listAgentProviders,
  listInstanceBindings,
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
  reloadInstance?: (instanceId: string) => Promise<{ ok: boolean; error?: string; models?: any[]; effortOptions?: string[]; runtimeScopeId?: string | null }>
  /** Desktop bridge hook to sync per-instance connector settings (e.g. codexProviderMode) without global restart */
  syncDesktopInstanceMode?: (input: {
    instanceId: string
    adapterKey: AgentAdapterKey
    codexProviderMode?: 'official' | 'native'
  }) => Promise<{ ok: boolean; error?: string }>
  /** Optional custom fetch for endpoint /models discovery (for tests) */
  fetchFn?: typeof fetch
  /** Legacy CC Switch data roots for migration scan */
  legacyRoots?: () => string[]
  /** Optional real Agent-path inference verification hook */
  runInferenceProbe?: (input: {
    instanceId: string
    providerId: string | null
    modelId: string | null
    reasoningEffort: string | null
  }) => Promise<{
    ok: boolean
    errorCode?: string
    message: string
    effectiveModel?: string | null
    effectiveEffort?: string | null
  }>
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
    `SELECT COUNT(*) AS c FROM runs WHERE instanceId=? AND status IN ('queued','running','waiting_input','cancelling')`,
    instanceId
  )
  return Number(row?.c ?? 0)
}

export function listAgentInstancesOverview(
  db: DatabaseSync,
  dir: string,
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
): {
  providers: AgentProviderRecord[]
  instances: ResolvedExecutionPlan[]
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
  return { providers, instances }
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
  if (input.providerId) {
    provider = getAgentProvider(db, dir, input.providerId)
  } else if (input.instanceId) {
    const plan = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
    provider = plan.provider
  }

  // 1. If targeting a live instance, try live connector reload/capability snapshot first
  if (input.instanceId) {
    const planBefore = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
    if (hooks?.reloadInstance && !planBefore.busy && planBefore.online) {
      try {
        const res = await hooks.reloadInstance(input.instanceId)
        if (res.ok && Array.isArray(res.models)) {
          const normalized = normalizeModelEntries(res.models, 'discovered')
          if (provider) {
            updateProviderDiscoveryCache(db, dir, provider.id, { models: normalized, error: null })
          }
          return {
            ok: true,
            source: 'live_connector',
            models: normalized,
            cachedAt: now(),
            error: null,
            emptyReason: normalized.length ? null : '原生 Agent 返回空模型列表；你仍可手动添加模型 ID。'
          }
        }
        if (!res.ok && res.error) {
          if (provider) updateProviderDiscoveryCache(db, dir, provider.id, { error: res.error })
          return {
            ok: false,
            source: 'cache',
            models: planBefore.availableModels,
            cachedAt: provider?.cachedAt ?? null,
            error: res.error,
            emptyReason: null
          }
        }
      } catch (e) {
        const msg = (e as Error).message
        if (provider) updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
        return {
          ok: false,
          source: 'cache',
          models: planBefore.availableModels,
          cachedAt: provider?.cachedAt ?? null,
          error: msg,
          emptyReason: null
        }
      }
    }
    if (planBefore.discovery.liveCount > 0) {
      const liveEntries = planBefore.availableModels.filter(m => m.source === 'discovered')
      if (provider) updateProviderDiscoveryCache(db, dir, provider.id, { models: liveEntries, error: null })
      return {
        ok: true,
        source: 'live_connector',
        models: liveEntries,
        cachedAt: now(),
        error: null,
        emptyReason: null
      }
    }
  }

  // 2. If provider has a custom HTTP endpoint (e.g. Codex custom OpenAI-compatible provider), query GET /models safely
  if (provider && provider.baseUrl && provider.authMode !== 'official' && provider.authMode !== 'native') {
    const expectedOrigin = URL.parse(provider.baseUrl)?.origin ?? null
    const credCheck = readProviderCredentialForOrigin(dir, provider.id, expectedOrigin)
    if (credCheck.originMismatch) {
      const msg = '供应商端点域名已变更，为保护凭据安全已阻止自动携带旧密钥，请重新保存 API Key 后重试。'
      updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
      return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
    }
    const token = credCheck.value || (provider.envKeyName ? process.env[provider.envKeyName] ?? null : null)
    const headers: Record<string, string> = { Accept: 'application/json', ...provider.headers }
    if (token) headers.Authorization = `Bearer ${token}`
    const endpoint = provider.baseUrl.replace(/\/$/, '') + '/models'
    const fetchImpl = hooks?.fetchFn ?? fetch
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 10000)
    try {
      const res = await fetchImpl(endpoint, { method: 'GET', headers, signal: ctrl.signal })
      if (!res.ok) {
        const msg = `模型发现请求返回 HTTP ${res.status}`
        updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
        return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
      }
      const data = (await res.json()) as any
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
      const msg = (e as Error).name === 'AbortError' ? '模型发现请求超时（10 秒）' : `模型发现失败：${(e as Error).message}`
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
    error: input.instanceId ? '实例当前离线或原生客户端未返回模型目录。' : '当前供应商不支持直接 HTTP 模型发现，请通过在线实例发现或手动添加模型 ID。',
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
  if (input.providerId && plan.provider && plan.provider.adapterKey !== plan.adapterKey) {
    fail(`供应商「${plan.provider.name}」与实例类型 ${plan.adapterKey} 不匹配`, 409)
  }
  if (input.providerId && plan.provider && !plan.provider.enabled) {
    fail(`供应商「${plan.provider.name}」已停用`, 409)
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
  }
  return {
    scope,
    persistedToInstanceDefaults: false,
    plan: resolveAgentExecutionPlan(db, dir, {
      instanceId: input.instanceId,
      threadId: input.threadId,
      requestedProviderId: input.threadId ? undefined : input.providerId,
      requestedModelId: input.threadId ? undefined : input.modelId,
      requestedEffort: input.threadId ? undefined : input.reasoningEffort
    })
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
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
): Promise<{
  applied: boolean
  applyState: string
  deferred: boolean
  busyInstances: string[]
  affectedInstances: string[]
  rolledBack: boolean
  message: string
  plan: ResolvedExecutionPlan
}> {
  const hints = opts.connectorHints ?? readConnectorInstanceHints(dir)
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
  const binding = plan.binding ?? saveInstanceBinding(db, dir, {
    instanceId,
    adapterKey: plan.adapterKey,
    providerId: plan.resolved.providerId,
    defaultModel: plan.resolved.modelId,
    defaultEffort: plan.resolved.reasoningEffort,
    applyState: 'saved'
  })
  const provider = binding.providerId ? getAgentProvider(db, dir, binding.providerId) : null

  // Check busy runs across target + any shared-home instances so we never interrupt running work!
  const busyInstances = plan.affectedInstances.filter(id => activeRunCountFor(db, id) > 0)
  if (busyInstances.length) {
    saveInstanceBinding(db, dir, {
      instanceId,
      adapterKey: plan.adapterKey,
      providerId: binding.providerId,
      defaultModel: binding.defaultModel,
      defaultEffort: binding.defaultEffort,
      applyState: 'pending_apply'
    })
    return {
      applied: false,
      applyState: 'pending_apply',
      deferred: true,
      busyInstances,
      affectedInstances: plan.affectedInstances,
      rolledBack: false,
      message: `实例 ${busyInstances.join('、')} 当前有运行中任务，已将变更记为待生效（pending_apply），不会中断正在执行的任务；任务空闲后再应用生效。`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  }

  const hint = hints.find(h => h.id === instanceId)
  let codexSnapshot: { codexHome: string; previousConfigText: string | null; previousAuthText: string | null } | null = null
  let configPath: string | null = null

  try {
    // Write native Codex config when applying a custom Codex provider
    if (plan.adapterKey === 'codex' && provider) {
      const codexMode: 'official' | 'native' = provider.authMode === 'official' ? 'official' : 'native'
      if (codexMode === 'native') {
        if (!provider.baseUrl) fail('自定义 Codex 供应商缺少 Base URL，无法写入原生配置', 400)
        const expectedOrigin = URL.parse(provider.baseUrl)?.origin ?? null
        const cred = readProviderCredentialForOrigin(dir, provider.id, expectedOrigin)
        if (cred.originMismatch) {
          fail('供应商 Base URL 域名已变更，为防止凭据误发已阻止应用，请重新保存 API Key', 409)
        }
        if (hint?.configurationHome) {
          const providerKey = String(provider.extraConfig?.providerKey || provider.id.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64)
          const res = applyCodexNativeProviderConfig(hint.configurationHome, {
            providerKey,
            providerName: provider.name,
            baseUrl: provider.baseUrl,
            wireApi: provider.wireApi || 'responses',
            envKey: provider.envKeyName,
            model: binding.defaultModel ?? provider.defaultModel ?? undefined,
            reasoningEffort: binding.defaultEffort ?? provider.defaultEffort ?? undefined,
            apiKey: cred.value ?? undefined
          })
          codexSnapshot = {
            codexHome: hint.configurationHome,
            previousConfigText: res.previousConfigText,
            previousAuthText: res.previousAuthText
          }
          configPath = res.configPath
        }
      }
      if (hooks?.syncDesktopInstanceMode) {
        const modeRes = await hooks.syncDesktopInstanceMode({
          instanceId,
          adapterKey: 'codex',
          codexProviderMode: codexMode
        })
        if (!modeRes.ok) throw Error(modeRes.error || '同步桌面端实例模式失败')
      }
    }

    // Per-instance non-disruptive local reload when hook is available and instance is online
    let reloadConfirmed = false
    if (hooks?.reloadInstance) {
      for (const targetId of plan.affectedInstances) {
        const instRow = one(db, 'SELECT online FROM instances WHERE id=?', targetId)
        if (!instRow?.online) continue
        const reloadRes = await hooks.reloadInstance(targetId)
        if (!reloadRes.ok) throw Error(reloadRes.error || `实例 ${targetId} 局部重载失败`)
        if (targetId === instanceId) {
          reloadConfirmed = true
          if (Array.isArray(reloadRes.models) && provider) {
            updateProviderDiscoveryCache(db, dir, provider.id, {
              models: normalizeModelEntries(reloadRes.models, 'discovered'),
              error: null
            })
          }
        }
      }
    }

    saveInstanceBinding(db, dir, {
      instanceId,
      adapterKey: plan.adapterKey,
      providerId: binding.providerId,
      defaultModel: binding.defaultModel,
      defaultEffort: binding.defaultEffort,
      markApplied: true,
      applyState: 'applied',
      effective: {
        providerId: binding.providerId,
        modelId: binding.defaultModel ?? provider?.defaultModel ?? null,
        reasoningEffort: binding.defaultEffort ?? provider?.defaultEffort ?? null,
        source: reloadConfirmed ? 'local_reload' : 'config_written',
        confirmed: false,
        configPath
      }
    })

    return {
      applied: true,
      applyState: 'applied',
      deferred: false,
      busyInstances: [],
      affectedInstances: plan.affectedInstances,
      rolledBack: false,
      message: reloadConfirmed
        ? `已局部应用到实例「${plan.instanceName}」并完成轻量重载（未中断其他实例）。`
        : `已保存并写入实例「${plan.instanceName}」绑定配置（待在线连接或下次执行时验证生效）。`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  } catch (error) {
    let rolledBack = false
    if (codexSnapshot) {
      try {
        rollbackCodexNativeConfig(codexSnapshot.codexHome, {
          previousConfigText: codexSnapshot.previousConfigText,
          previousAuthText: codexSnapshot.previousAuthText
        })
        rolledBack = true
      } catch {}
    }
    const msg = (error as Error).message
    saveInstanceBinding(db, dir, {
      instanceId,
      adapterKey: plan.adapterKey,
      providerId: binding.providerId,
      defaultModel: binding.defaultModel,
      defaultEffort: binding.defaultEffort,
      applyState: 'failed',
      effective: {
        ...binding.effective,
        confirmed: false
      }
    })
    return {
      applied: false,
      applyState: 'failed',
      deferred: false,
      busyInstances: [],
      affectedInstances: plan.affectedInstances,
      rolledBack,
      message: `应用失败：${msg}${rolledBack ? '（已自动回滚 Codex 原生配置文件）' : ''}`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  }
}

export async function rollbackInstanceBinding(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks,
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
) {
  const existing = getInstanceBinding(db, instanceId)
  if (!existing?.previousBinding) {
    fail('当前实例没有可回滚的上一份已应用配置快照', 409)
  }
  saveInstanceBinding(db, dir, {
    instanceId,
    adapterKey: existing.adapterKey,
    providerId: existing.previousBinding.providerId,
    defaultModel: existing.previousBinding.defaultModel,
    defaultEffort: existing.previousBinding.defaultEffort,
    applyState: 'saved'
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
    setThreadModelSelection(db, input.threadId, {
      modelId: null,
      providerId: null,
      reasoningEffort: null,
      scope: null
    })
    return {
      resetScope: 'thread',
      plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, threadId: input.threadId })
    }
  }
  const current = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
  const builtinId =
    current.adapterKey === 'codex'
      ? 'codex-official'
      : current.adapterKey === 'dsh'
        ? 'dsh-native'
        : 'hermes-native'
  saveInstanceBinding(db, dir, {
    instanceId: input.instanceId,
    adapterKey: current.adapterKey,
    providerId: builtinId,
    defaultModel: null,
    defaultEffort: null,
    applyState: 'saved'
  })
  return {
    resetScope: 'instance',
    plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
  }
}

export async function testAgentInstance(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    kind: 'config' | 'handshake' | 'discover' | 'inference'
    threadId?: string | null
    modelId?: string | null
    reasoningEffort?: string | null
  },
  hooks?: AgentModelRuntimeHooks
): Promise<AgentTestReport> {
  const plan = resolveAgentExecutionPlan(db, dir, {
    instanceId: input.instanceId,
    threadId: input.threadId,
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

  if (input.kind === 'config') {
    const issues: string[] = [...plan.conflicts]
    if (plan.provider && plan.provider.authMode === 'api_key') {
      const origin = plan.provider.baseUrl ? URL.parse(plan.provider.baseUrl)?.origin ?? null : null
      const cred = readProviderCredentialForOrigin(dir, plan.provider.id, origin)
      if (cred.originMismatch) issues.push('凭据域名与当前 Base URL 不匹配，请重新输入 API Key')
      else if (!cred.value && !(plan.provider.envKeyName && process.env[plan.provider.envKeyName])) {
        issues.push('缺少可用的 API Key 或环境变量凭据')
      }
    }
    if (plan.adapterKey === 'codex' && plan.provider?.authMode !== 'official' && !plan.provider?.baseUrl) {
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
        message: `实例在线，原生协议握手正常${caps?.version ? `（版本 ${caps.version}）` : ''}。`,
        requested,
        effective: {
          providerId: plan.resolved.providerId,
          source: 'handshake',
          confirmed: false
        },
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
    // Layered Level 4: real Agent-path inference verification (never fake success!)
    if (!plan.online) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INSTANCE_OFFLINE',
        message: '实例当前离线，无法执行真实 Agent 推理验证。',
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
          providerId: plan.resolved.providerId,
          modelId: plan.resolved.modelId,
          reasoningEffort: plan.resolved.reasoningEffort
        })
        const effectiveModel = probe.effectiveModel ?? null
        const effectiveEffort = probe.effectiveEffort ?? null
        const rerouted = Boolean(effectiveModel && plan.resolved.modelId && effectiveModel !== plan.resolved.modelId)
        report = {
          kind: 'inference',
          ok: probe.ok,
          stage: 'agent_inference',
          errorCode: probe.ok ? null : (probe.errorCode || 'INFERENCE_FAILED'),
          message: probe.message + (rerouted ? `（注意：请求模型 ${plan.resolved.modelId}，实际回传 ${effectiveModel}）` : ''),
          requested,
          effective: {
            providerId: plan.resolved.providerId,
            modelId: effectiveModel,
            reasoningEffort: effectiveEffort,
            source: 'inference_probe',
            confirmed: probe.ok && Boolean(effectiveModel)
          },
          testedAt
        }
      } catch (e) {
        report = {
          kind: 'inference',
          ok: false,
          stage: 'agent_inference',
          errorCode: 'INFERENCE_EXCEPTION',
          message: `推理验证异常：${(e as Error).message}`,
          requested,
          testedAt
        }
      }
    }
  }

  recordBindingTestResult(db, input.instanceId, report)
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
  input: { roots?: string[]; selectedFingerprints?: string[] } = {},
  hooks?: AgentModelRuntimeHooks
) {
  const roots = input.roots?.length ? input.roots : defaultLegacyRoots(dir, hooks)
  return importCcSwitchMigration(db, dir, roots, { selectedFingerprints: input.selectedFingerprints })
}

export function detectCodexNativeProviders(codexHome: string) {
  const summary = readCodexNativeConfig(codexHome)
  return summary
}
