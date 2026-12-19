import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { agentHome, agentHomeVariable } from '../../contracts/agent-runtime.ts'
import { fail, one } from '../db/primitives.ts'
import {
  readAntigravityNativeConfig,
  readCodexNativeConfig,
  readDshNativeConfig,
  readHermesNativeConfig,
  type AntigravityNativeConfigSummary,
  type CodexNativeConfigSummary,
  type DshNativeConfigSummary,
  type HermesNativeConfigSummary
} from './native-config.ts'
import {
  ensureBuiltinProviders,
  getAgentProvider,
  getInstanceBinding,
  type AgentAdapterKey,
  type AgentAppliedSnapshot,
  type AgentApplyState,
  type AgentInstanceBinding,
  type AgentModelEntry,
  type AgentProviderRecord
} from './store.ts'

export type ConnectorInstanceHint = {
  id: string
  adapterKey: AgentAdapterKey
  name?: string
  workspaceRef?: string
  configurationHome?: string | null
  args?: string[]
  codexProviderMode?: 'official' | 'native' | null
  command?: string | null
  editable?: boolean
}

export type ResolvedExecutionPlan = {
  instanceId: string
  instanceName: string
  nodeId: string
  adapterKey: AgentAdapterKey
  online: boolean
  busy: boolean
  activeRunCount: number
  isolatedReason: string | null
  activeProviderId: string | null
  savedIntent: {
    providerId: string | null
    defaultModel: string | null
    defaultEffort: string | null
    configVersion: number
    hasUnappliedChanges: boolean
  } | null
  appliedBinding: AgentAppliedSnapshot | null
  requested: {
    providerId: string | null
    modelId: string | null
    reasoningEffort: string | null
    scope: 'run' | 'thread' | 'instance' | 'native'
  }
  resolved: {
    providerId: string | null
    providerName: string | null
    modelId: string | null
    reasoningEffort: string | null
  }
  effective: {
    providerId: string | null
    modelId: string | null
    reasoningEffort: string | null
    source: string | null
    stage: 'rerouted' | 'confirmed' | 'accepted' | 'requested' | 'unverified'
    confirmed: boolean
    modelConfirmed: boolean
    providerConfirmed: boolean
    effortConfirmed: boolean
    rerouted: boolean
  }
  sources: {
    provider: string
    model: string
    reasoningEffort: string
  }
  availableModels: AgentModelEntry[]
  supportedEfforts: string[]
  discovery: {
    liveCount: number
    liveAttached: boolean
    cachedCount: number
    manualCount: number
    cachedAt: string | null
    lastError: string | null
    emptyReason: string | null
  }
  binding: AgentInstanceBinding | null
  provider: AgentProviderRecord | null
  nativeConfig: CodexNativeConfigSummary | DshNativeConfigSummary | HermesNativeConfigSummary | AntigravityNativeConfigSummary | null
  conflicts: string[]
  warnings: string[]
  sharedHomeInstances: string[]
  affectedInstances: string[]
  status: AgentApplyState
}

const DEFAULT_CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra']

function safeJson(raw: unknown): any {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

export function readConnectorInstanceHints(dir: string): ConnectorInstanceHint[] {
  const configuredPath = process.env.MAOQIU_CONNECTOR_CONFIG?.trim()
  const isExternalConfig = Boolean(configuredPath && existsSync(configuredPath))
  const file = isExternalConfig ? configuredPath! : join(dir, 'desktop-connector.json')
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.instances)) return []
    const homes = raw.homes && typeof raw.homes === 'object' ? raw.homes : {}
    const out: ConnectorInstanceHint[] = []
    for (const item of raw.instances) {
      if (!item || typeof item !== 'object') continue
      const adapterKey = item.adapterKey
      if (adapterKey !== 'codex' && adapterKey !== 'dsh' && adapterKey !== 'hermes' && adapterKey !== 'antigravity') continue
      const envObj = item.env && typeof item.env === 'object' && !Array.isArray(item.env)
        ? (item.env as Record<string, string>)
        : undefined
      const envKey = agentHomeVariable(adapterKey)
      const envConfiguredHome = envKey && typeof envObj?.[envKey] === 'string' && envObj[envKey].trim()
        ? envObj[envKey].trim()
        : null
      const defaultHome =
        adapterKey === 'codex'
          ? homes.codexHome
          : adapterKey === 'dsh'
            ? homes.dshHome
            : adapterKey === 'hermes'
              ? homes.hermesHome
              : homes.antigravityHome
      const configurationHome =
        typeof item.configurationHome === 'string' && item.configurationHome.trim()
          ? item.configurationHome.trim()
          : envConfiguredHome
            ? resolve(dirname(dir), envConfiguredHome)
            : typeof defaultHome === 'string' && defaultHome.trim()
              ? defaultHome.trim()
              : (agentHome(adapterKey, envObj, dirname(dir)) ?? null)
      out.push({
        id: String(item.id || ''),
        adapterKey,
        name: typeof item.name === 'string' ? item.name : undefined,
        workspaceRef: typeof item.workspaceRef === 'string' ? item.workspaceRef : undefined,
        configurationHome,
        args: Array.isArray(item.args) ? item.args.filter((v: unknown): v is string => typeof v === 'string') : [],
        codexProviderMode:
          adapterKey === 'codex'
            ? (item.codexProviderMode === 'native' || item.codexProviderMode === 'custom' ? 'native' : 'official')
            : null,
        command: typeof item.command === 'string' ? item.command : null,
        editable: !isExternalConfig
      })
    }
    return out.filter(i => i.id)
  } catch {
    return []
  }
}

export function normalizeHomePath(p: string | null | undefined): string | null {
  if (!p || !p.trim()) return null
  const normalized = resolve(p.trim())
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function findSharedHomeInstances(hints: ConnectorInstanceHint[], instanceId: string): string[] {
  const self = hints.find(h => h.id === instanceId)
  const selfHome = normalizeHomePath(self?.configurationHome)
  if (!self || !selfHome) return []
  return hints
    .filter(h => h.id !== instanceId && h.adapterKey === self.adapterKey && normalizeHomePath(h.configurationHome) === selfHome)
    .map(h => h.id)
}

function defaultBuiltinProviderFor(adapterKey: AgentAdapterKey, hint?: ConnectorInstanceHint): string {
  if (adapterKey === 'codex') {
    // Preserve historical native Codex users: never silently force them back to official!
    return hint?.codexProviderMode === 'native' ? 'codex-native' : 'codex-official'
  }
  if (adapterKey === 'dsh') return 'dsh-native'
  if (adapterKey === 'hermes') return 'hermes-native'
  return 'antigravity-native'
}

/**
 * Computes the actually active/applied provider ID for an instance.
 * Never treats an unapplied saved draft or failed binding as active!
 */
export function activeProviderIdForInstance(
  adapterKey: AgentAdapterKey,
  binding: AgentInstanceBinding | null,
  hint?: ConnectorInstanceHint
): string {
  if (binding?.appliedBinding?.providerId) {
    return binding.appliedBinding.providerId
  }
  return defaultBuiltinProviderFor(adapterKey, hint)
}

function mergeAvailableModels(
  liveModels: any[],
  includeLive: boolean,
  provider: AgentProviderRecord | null
): {
  models: AgentModelEntry[]
  liveCount: number
  cachedCount: number
  manualCount: number
} {
  const byId = new Map<string, AgentModelEntry>()
  const disabledSet = new Set<string>()
  const manualList = provider?.models ?? []
  const cachedList = provider?.cachedModels ?? []

  for (const m of manualList) {
    if (m.disabled) disabledSet.add(m.id)
  }

  let liveCount = 0
  if (includeLive) {
    for (const item of liveModels) {
      const modelId = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!modelId) continue
      liveCount++
      const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : modelId
      const supportedEfforts = Array.isArray(item?.supportedEfforts)
        ? item.supportedEfforts.filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined
      byId.set(modelId, {
        id: modelId,
        label,
        source: 'discovered',
        ...(supportedEfforts?.length ? { supportedEfforts } : {}),
        ...(disabledSet.has(modelId) ? { disabled: true } : {})
      })
    }
  }

  let cachedCount = 0
  for (const item of cachedList) {
    cachedCount++
    if (!byId.has(item.id)) {
      byId.set(item.id, {
        ...item,
        source: 'discovered',
        ...(disabledSet.has(item.id) ? { disabled: true } : {})
      })
    }
  }

  let manualCount = 0
  for (const item of manualList) {
    manualCount++
    const existing = byId.get(item.id)
    if (!existing) {
      byId.set(item.id, { ...item })
    } else {
      byId.set(item.id, {
        ...existing,
        label: item.label || existing.label,
        ...(item.supportedEfforts?.length ? { supportedEfforts: item.supportedEfforts } : {}),
        ...(item.contextWindow ? { contextWindow: item.contextWindow } : {}),
        ...(item.note ? { note: item.note } : {}),
        ...(item.disabled ? { disabled: true } : {})
      })
    }
  }

  return {
    models: [...byId.values()],
    liveCount,
    cachedCount,
    manualCount
  }
}

export function resolveAgentExecutionPlan(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    threadId?: string | null
    requestedProviderId?: string | null
    requestedModelId?: string | null
    requestedEffort?: string | null
    connectorHints?: ConnectorInstanceHint[]
    /** When true (dispatch path), strictly uses appliedBinding and NEVER leaks unapplied saved intent. */
    forDispatch?: boolean
  }
): ResolvedExecutionPlan {
  ensureBuiltinProviders(db)
  const inst = one(db, 'SELECT * FROM instances WHERE id=?', input.instanceId)
  const hints = input.connectorHints ?? readConnectorInstanceHints(dir)
  const hint = hints.find(h => h.id === input.instanceId)
  const adapterKey = ((inst?.adapterKey ?? hint?.adapterKey) || 'codex') as AgentAdapterKey
  const instanceName = String(inst?.name ?? hint?.name ?? input.instanceId)
  const nodeId = String(inst?.nodeId ?? 'local')
  const online = Boolean(inst?.online)
  const caps = safeJson(inst?.capabilities)
  const liveModels: any[] = Array.isArray(caps?.models) ? caps.models : []
  const activeRunRow = one(
    db,
    `SELECT COUNT(*) AS c FROM runs WHERE instanceId=? AND status IN ('queued','running','waiting_input','cancelling')`,
    input.instanceId
  )
  const activeRunCount = Number(activeRunRow?.c ?? 0)
  const busy = activeRunCount > 0

  const binding = getInstanceBinding(db, input.instanceId)
  const appliedBinding = binding?.appliedBinding ?? null
  const activeProviderId = activeProviderIdForInstance(adapterKey, binding, hint)
  const threadModel = input.threadId
    ? one(db, 'SELECT * FROM thread_models WHERE threadId=?', input.threadId)
    : null

  const conflicts: string[] = []
  const warnings: string[] = []

  if (binding?.isolatedReason) {
    conflicts.push(`实例当前处于恢复隔离状态：${binding.isolatedReason}`)
  }

  // Native config inspection (read-only, sanitized)
  let nativeConfig: CodexNativeConfigSummary | DshNativeConfigSummary | HermesNativeConfigSummary | AntigravityNativeConfigSummary | null = null
  const configHome = nodeId === 'local' ? (hint?.configurationHome ?? null) : null
  if (configHome) {
    if (adapterKey === 'codex') {
      nativeConfig = readCodexNativeConfig(configHome, inst?.workspaceRef ?? hint?.workspaceRef ?? null)
      if (nativeConfig.error) warnings.push(nativeConfig.error)
      if (nativeConfig.projectOverrides.length) {
        const top = nativeConfig.projectOverrides[0]
        conflicts.push(
          `项目目录存在 ${top.path} 覆盖配置（provider=${top.modelProvider ?? '继承'}, model=${top.model ?? '继承'}, effort=${top.reasoningEffort ?? '继承'}），原生 Codex 运行时可能优先采用项目级覆盖。`
        )
      }
    } else if (adapterKey === 'dsh') {
      nativeConfig = readDshNativeConfig(configHome, hint?.args ?? [])
      if (nativeConfig.error) warnings.push(nativeConfig.error)
      conflicts.push(...nativeConfig.conflicts)
    } else if (adapterKey === 'hermes') {
      nativeConfig = readHermesNativeConfig(configHome)
      if (nativeConfig.error) warnings.push(nativeConfig.error)
    } else if (adapterKey === 'antigravity') {
      nativeConfig = readAntigravityNativeConfig(configHome)
      if (nativeConfig.error) warnings.push(nativeConfig.error)
    }
  } else if (nodeId !== 'local') {
    warnings.push(`该实例位于远端节点（${nodeId}），本机无法直接写入或检查其远端原生配置文件。`)
  }

  const sharedHomeInstances = nodeId === 'local' ? findSharedHomeInstances(hints, input.instanceId) : []
  const affectedInstances = [input.instanceId, ...sharedHomeInstances]
  if (sharedHomeInstances.length) {
    warnings.push(
      `本实例与 ${sharedHomeInstances.join('、')} 共享同一原生配置目录（${configHome}），修改写入原生配置会同步影响这些实例。`
    )
  }

  const hasUnappliedChanges = Boolean(
    binding && (binding.appliedVersion < binding.configVersion || ['saved', 'pending_apply', 'failed'].includes(binding.applyState))
  )
  const savedIntent = binding
    ? {
        providerId: binding.providerId,
        defaultModel: binding.defaultModel,
        defaultEffort: binding.defaultEffort,
        configVersion: binding.configVersion,
        hasUnappliedChanges
      }
    : null

  if (hasUnappliedChanges && binding) {
    warnings.push(
      binding.applyState === 'pending_apply'
        ? `实例有待生效变更（v${binding.configVersion}），任务仍按已生效配置（v${binding.appliedVersion || 0}）运行。`
        : binding.applyState === 'failed'
          ? `最新配置（v${binding.configVersion}）应用失败，实际执行仍沿用此前已生效配置。`
          : `实例默认配置（v${binding.configVersion}）已保存但尚未应用，不会自动替换当前生效配置。`
    )
  }

  // Priority resolution (strictly separating appliedBinding from unapplied savedIntent!):
  // 1. Explicit authorized run/task selection
  // 2. Thread-level override (thread_models)
  // 3. Applied instance binding (binding.appliedBinding)
  // 4. Native / builtin default (recognizing historical native Codex!)
  let resolvedProviderId: string | null = null
  let providerSource = 'native_default'
  if (input.requestedProviderId) {
    resolvedProviderId = input.requestedProviderId
    providerSource = 'explicit_request'
  } else if (threadModel?.selectedProviderId) {
    resolvedProviderId = String(threadModel.selectedProviderId)
    providerSource = 'thread_override'
  } else if (appliedBinding?.providerId) {
    resolvedProviderId = appliedBinding.providerId
    providerSource = 'applied_instance_binding'
  } else {
    resolvedProviderId = defaultBuiltinProviderFor(adapterKey, hint)
    providerSource = hint?.codexProviderMode === 'native' && adapterKey === 'codex' ? 'detected_native_codex' : 'builtin_default'
  }

  let provider: AgentProviderRecord | null = null
  let providerNotFound = false
  if (resolvedProviderId) {
    try {
      provider = getAgentProvider(db, dir, resolvedProviderId)
      if (provider.adapterKey !== adapterKey) {
        conflicts.push(`所选供应商「${provider.name}」类型为 ${provider.adapterKey}，与实例类型 ${adapterKey} 不匹配。`)
      }
      if (!provider.enabled) {
        conflicts.push(`所选供应商「${provider.name}」已停用。`)
      }
    } catch {
      providerNotFound = true
      conflicts.push(`指定的供应商「${resolvedProviderId}」不存在。`)
    }
  }

  // Detect explicit/thread provider mismatch against instance's actually applied/active provider!
  const providerMatchesActiveInstance = Boolean(resolvedProviderId && resolvedProviderId === activeProviderId)
  if (resolvedProviderId && !providerMatchesActiveInstance) {
    conflicts.push(
      `请求的供应商「${provider?.name ?? resolvedProviderId}」与实例当前已生效供应商（${activeProviderId}）不一致，不能直接路由到旧供应商。`
    )
  }

  // Detect Codex native provider drift vs applied binding
  if (adapterKey === 'codex' && nativeConfig && 'modelProvider' in nativeConfig) {
    const codexNative = nativeConfig as CodexNativeConfigSummary
    const mode = hint?.codexProviderMode ?? 'official'
    const activeProv = (() => {
      try { return getAgentProvider(db, dir, activeProviderId) } catch { return null }
    })()
    if (activeProv?.authMode === 'official' && mode === 'native') {
      conflicts.push('实例已生效供应商为 Codex 官方登录，但本机连接器启动模式仍为 native（跟随本机自定义供应商），请重新应用使两者一致。')
    } else if (activeProv && activeProv.authMode !== 'official' && mode === 'official') {
      conflicts.push(`实例已生效供应商为「${activeProv.name}」，但本机连接器启动模式仍为 official（隔离官方登录），请重新应用生效。`)
    }
    if (activeProv && (activeProv.authMode === 'api_key' || activeProv.authMode === 'env_key') && codexNative.exists) {
      const expectedKey = String(activeProv.extraConfig?.providerKey || activeProv.id.replace(/[^A-Za-z0-9_-]/g, '_'))
      if (codexNative.modelProvider && codexNative.modelProvider !== expectedKey && binding?.applyState === 'applied') {
        conflicts.push(
          `CODEX_HOME/config.toml 当前 model_provider 为「${codexNative.modelProvider}」，与已生效供应商键名「${expectedKey}」不一致（可能被外部修改）。`
        )
      }
    }
  }

  // Model resolution — strictly scoped to matching provider! Never inherit incompatible model across providers.
  let resolvedModelId: string | null = null
  let modelSource = 'native_default'
  if (input.requestedModelId) {
    resolvedModelId = input.requestedModelId
    modelSource = 'explicit_request'
  } else if (threadModel?.selected && (!threadModel.selectedProviderId || String(threadModel.selectedProviderId) === resolvedProviderId)) {
    resolvedModelId = String(threadModel.selected)
    modelSource = 'thread_override'
  } else if (appliedBinding?.defaultModel && appliedBinding.providerId === resolvedProviderId) {
    resolvedModelId = appliedBinding.defaultModel
    modelSource = 'applied_instance_binding'
  } else if (provider?.defaultModel) {
    resolvedModelId = provider.defaultModel
    modelSource = 'provider_default'
  } else if (providerMatchesActiveInstance && adapterKey === 'codex' && nativeConfig && 'model' in nativeConfig && nativeConfig.model) {
    resolvedModelId = nativeConfig.model
    modelSource = 'codex_config_toml'
  } else if (providerMatchesActiveInstance && adapterKey === 'dsh' && nativeConfig && 'effectiveModelHint' in nativeConfig && nativeConfig.effectiveModelHint) {
    resolvedModelId = nativeConfig.effectiveModelHint
    modelSource = 'dsh_native_patch'
  } else if (providerMatchesActiveInstance && adapterKey === 'hermes' && nativeConfig && 'defaultModel' in nativeConfig && nativeConfig.defaultModel) {
    resolvedModelId = nativeConfig.defaultModel
    modelSource = 'hermes_native_config'
  } else if (providerMatchesActiveInstance && adapterKey === 'antigravity' && nativeConfig && 'defaultModel' in nativeConfig && nativeConfig.defaultModel) {
    resolvedModelId = nativeConfig.defaultModel
    modelSource = 'antigravity_native_config'
  }

  // Reasoning effort resolution — strictly scoped to matching provider!
  let resolvedEffort: string | null = null
  let effortSource = 'native_default'
  if (input.requestedEffort) {
    resolvedEffort = input.requestedEffort
    effortSource = 'explicit_request'
  } else if (threadModel?.selectedEffort && (!threadModel.selectedProviderId || String(threadModel.selectedProviderId) === resolvedProviderId)) {
    resolvedEffort = String(threadModel.selectedEffort)
    effortSource = 'thread_override'
  } else if (appliedBinding?.defaultEffort && appliedBinding.providerId === resolvedProviderId) {
    resolvedEffort = appliedBinding.defaultEffort
    effortSource = 'applied_instance_binding'
  } else if (provider?.defaultEffort) {
    resolvedEffort = provider.defaultEffort
    effortSource = 'provider_default'
  } else if (providerMatchesActiveInstance && adapterKey === 'codex' && nativeConfig && 'reasoningEffort' in nativeConfig && nativeConfig.reasoningEffort) {
    resolvedEffort = nativeConfig.reasoningEffort
    effortSource = 'codex_config_toml'
  }

  // Strict model catalog isolation: ONLY attach live instance models when resolved provider === activeProviderId!
  const merged = mergeAvailableModels(liveModels, providerMatchesActiveInstance, provider)
  const selectedModelEntry = resolvedModelId ? merged.models.find(m => m.id === resolvedModelId) : undefined
  if (selectedModelEntry?.disabled) {
    conflicts.push(`所选模型「${resolvedModelId}」已在供应商目录中标记为停用。`)
  }

  // Supported reasoning efforts: prefer exact model's advertised efforts first!
  let supportedEfforts: string[] = []
  let effortListExplicit = false
  if (selectedModelEntry?.supportedEfforts?.length) {
    supportedEfforts = selectedModelEntry.supportedEfforts
    effortListExplicit = true
  } else if (providerMatchesActiveInstance && Array.isArray(caps?.effortOptions) && caps.effortOptions.length) {
    supportedEfforts = caps.effortOptions.filter((v: unknown): v is string => typeof v === 'string')
    effortListExplicit = adapterKey !== 'codex'
  } else if (provider?.supportedEfforts?.length) {
    supportedEfforts = provider.supportedEfforts
    effortListExplicit = true
  } else if (adapterKey === 'codex') {
    supportedEfforts = DEFAULT_CODEX_EFFORTS
  }

  if (resolvedEffort) {
    if (adapterKey === 'hermes' && !supportedEfforts.length) {
      conflicts.push(`请求了推理强度「${resolvedEffort}」，但 Hermes 原生 ACP 未声明推理强度配置项，运行时将拒绝强行透传。`)
    } else if (adapterKey === 'dsh' && !supportedEfforts.length) {
      warnings.push(`请求了推理强度「${resolvedEffort}」，当前 DSH 原生 ACP 会话未声明独立推理强度选项，实际执行时若会话未声明将被显式拒绝。`)
    } else if (effortListExplicit && supportedEfforts.length && !supportedEfforts.includes(resolvedEffort)) {
      conflicts.push(`请求的推理强度「${resolvedEffort}」不在当前模型支持的选项（${supportedEfforts.join(', ')}）中。`)
    }
  }

  // Discovery diagnostics (distinguish empty vs failed vs offline vs isolated provider)
  const capModelError = providerMatchesActiveInstance && typeof caps?.modelListError === 'string' && caps.modelListError ? caps.modelListError : null
  const capError = typeof caps?.error === 'string' && caps.error ? caps.error : null
  const lastDiscoveryError = capModelError || provider?.lastDiscoveryError || null
  let emptyReason: string | null = null
  if (!merged.models.length) {
    if (!providerMatchesActiveInstance) emptyReason = '该供应商尚未应用到此实例，暂未关联在线模型目录；可先点击「发现模型」或手动添加模型 ID。'
    else if (!online) emptyReason = '实例当前离线，且供应商尚无缓存或手动模型条目。'
    else if (lastDiscoveryError) emptyReason = `模型自动发现失败：${lastDiscoveryError}`
    else if (capError) emptyReason = `原生 Agent 状态异常：${capError}`
    else emptyReason = '原生后端返回空模型列表；可在供应商目录中手动添加并保存可用模型 ID。'
  }

  // Effective runtime truth — NEVER overstate confirmed!
  // Historical binding effective evidence is only valid if configVersion & runtimeScopeId still match!
  const bindingEffectiveFresh = Boolean(
    binding &&
    binding.appliedVersion > 0 &&
    binding.effective?.configVersion === binding.appliedVersion &&
    (!inst?.runtimeScopeId || !binding.effective?.runtimeScopeId || binding.effective.runtimeScopeId === inst.runtimeScopeId)
  )
  const threadSource = threadModel?.effectiveSource ? String(threadModel.effectiveSource) : null
  const threadModelConfirmed = Boolean(
    threadModel?.current && (threadSource === 'native_confirmed' || threadSource === 'model_confirmed' || threadSource === 'rerouted')
  )
  const threadEffortConfirmed = Boolean(
    threadModel?.currentEffort && (threadSource === 'native_confirmed' || threadSource === 'effort_confirmed')
  )
  const liveCurrentModel = threadModel?.current
    ? String(threadModel.current)
    : (bindingEffectiveFresh ? binding!.effective.modelId ?? null : null)
  const liveCurrentEffort = threadModel?.currentEffort
    ? String(threadModel.currentEffort)
    : (bindingEffectiveFresh ? binding!.effective.reasoningEffort ?? null : null)
  const hasThreadEvidence = Boolean(threadModel && (threadModel.current || threadModel.effectiveSource))
  const modelConfirmed = hasThreadEvidence
    ? Boolean(threadModelConfirmed && (!resolvedModelId || String(threadModel.current) === resolvedModelId))
    : Boolean(bindingEffectiveFresh && binding!.effective.modelConfirmed === true)
  const providerConfirmed = Boolean(bindingEffectiveFresh && binding!.effective.providerConfirmed === true)
  const effortConfirmed = hasThreadEvidence
    ? Boolean(threadEffortConfirmed && (!resolvedEffort || String(threadModel.currentEffort) === resolvedEffort))
    : Boolean(bindingEffectiveFresh && binding!.effective.effortConfirmed === true)
  const effectiveConfirmed = Boolean(modelConfirmed && (!resolvedEffort || effortConfirmed))
  const rerouted = Boolean(threadSource === 'rerouted' || (liveCurrentModel && resolvedModelId && liveCurrentModel !== resolvedModelId))
  const effectiveStage: ResolvedExecutionPlan['effective']['stage'] = rerouted
    ? 'rerouted'
    : effectiveConfirmed
      ? 'confirmed'
      : threadSource === 'accepted' || threadSource === 'model_confirmed' || threadSource === 'effort_confirmed' || threadSource === 'reported'
        ? 'accepted'
        : threadSource === 'requested'
          ? 'requested'
          : 'unverified'
  if (rerouted) {
    warnings.push(`请求模型为「${resolvedModelId}」，但原生后端实际回传生效模型为「${liveCurrentModel}」（可能发生了原生改路由或回退）。`)
  }
  if (providerNotFound) {
    warnings.push(`未能加载供应商 ${resolvedProviderId}，请检查供应商目录。`)
  }

  const requestScope: ResolvedExecutionPlan['requested']['scope'] = input.requestedModelId || input.requestedProviderId || input.requestedEffort
    ? 'run'
    : threadModel?.selected || threadModel?.selectedProviderId || threadModel?.selectedEffort
      ? 'thread'
      : appliedBinding
        ? 'instance'
        : 'native'

  const status: AgentApplyState = binding?.applyState ?? (online ? 'applied' : 'unconfigured')

  return {
    instanceId: input.instanceId,
    instanceName,
    nodeId,
    adapterKey,
    online,
    busy,
    activeRunCount,
    isolatedReason: binding?.isolatedReason ?? null,
    activeProviderId,
    savedIntent,
    appliedBinding,
    requested: {
      providerId: input.requestedProviderId ?? (threadModel?.selectedProviderId ? String(threadModel.selectedProviderId) : null),
      modelId: input.requestedModelId ?? (threadModel?.selected ? String(threadModel.selected) : null),
      reasoningEffort: input.requestedEffort ?? (threadModel?.selectedEffort ? String(threadModel.selectedEffort) : null),
      scope: requestScope
    },
    resolved: {
      providerId: resolvedProviderId,
      providerName: provider?.name ?? null,
      modelId: resolvedModelId,
      reasoningEffort: resolvedEffort
    },
    effective: {
      providerId: activeProviderId,
      modelId: liveCurrentModel,
      reasoningEffort: liveCurrentEffort,
      source: threadSource ?? (bindingEffectiveFresh ? binding!.effective.source ?? null : null),
      stage: effectiveStage,
      confirmed: effectiveConfirmed,
      modelConfirmed,
      providerConfirmed,
      effortConfirmed,
      rerouted
    },
    sources: {
      provider: providerSource,
      model: modelSource,
      reasoningEffort: effortSource
    },
    availableModels: merged.models,
    supportedEfforts,
    discovery: {
      liveCount: merged.liveCount,
      liveAttached: providerMatchesActiveInstance,
      cachedCount: merged.cachedCount,
      manualCount: merged.manualCount,
      cachedAt: provider?.cachedAt ?? null,
      lastError: lastDiscoveryError,
      emptyReason
    },
    binding,
    provider,
    nativeConfig,
    conflicts,
    warnings,
    sharedHomeInstances,
    affectedInstances,
    status
  }
}

export type ValidatedDispatchPlan = {
  instanceId: string
  providerId: string | null
  modelId: string | null
  reasoningEffort: string | null
  expectedProviderKey: string | null
  appliedVersion: number
  source: {
    provider: string
    model: string
    reasoningEffort: string
  }
  restoreBaselineUsed: boolean
}

/**
 * Single authoritative pre-dispatch validator shared by tasks/index.ts (`nextModel`, `delegate`,
 * `continueTask`, `sendInput`) and `runInferenceProbe`.
 * - Rejects isolated instances, unknown/disabled providers, disabled models, incompatible efforts.
 * - Rejects misrouting an explicit `providerId` onto an instance whose active/applied provider differs,
 *   suggesting a ready instance if one is already applied to that provider.
 * - Restores baseline model/effort after a one-shot (`scope='run'`) override so native session stickiness
 *   does not leak into subsequent turns.
 */
export function resolveAndValidateDispatch(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    threadId?: string | null
    requestedProviderId?: string | null
    requestedModelId?: string | null
    requestedEffort?: string | null
    allowedInstanceIds?: string[]
    connectorHints?: ConnectorInstanceHint[]
  }
): ValidatedDispatchPlan {
  const hints = input.connectorHints ?? readConnectorInstanceHints(dir)
  const threadModel = input.threadId
    ? one(db, 'SELECT * FROM thread_models WHERE threadId=?', input.threadId)
    : null
  const plan = resolveAgentExecutionPlan(db, dir, {
    instanceId: input.instanceId,
    threadId: input.threadId,
    requestedProviderId: input.requestedProviderId,
    requestedModelId: input.requestedModelId,
    requestedEffort: input.requestedEffort,
    connectorHints: hints,
    forDispatch: true
  })

  if (plan.isolatedReason) {
    fail(`实例「${plan.instanceName}」当前处于配置恢复隔离状态（${plan.isolatedReason}），禁止派发，请先在 Agent 设置中核对或回滚恢复`, 409)
  }

  const explicitProvider = input.requestedProviderId ?? (threadModel?.selectedProviderId ? String(threadModel.selectedProviderId) : null)
  if (explicitProvider) {
    if (!plan.provider) {
      fail(`请求的供应商「${explicitProvider}」不存在`, 404)
    }
    if (plan.provider.adapterKey !== plan.adapterKey) {
      fail(`供应商「${plan.provider.name}」适配 ${plan.provider.adapterKey}，与实例类型 ${plan.adapterKey} 不匹配`, 409)
    }
    if (!plan.provider.enabled) {
      fail(`供应商「${plan.provider.name}」已停用，禁止派发`, 409)
    }
    if (explicitProvider !== plan.activeProviderId) {
      // Look for an already-applied ready instance for that exact provider to give actionable guidance
      const candidates = db
        .prepare(`SELECT i.id, i.name, i.adapterKey FROM instances i WHERE i.id!='main' AND i.online=1 AND i.adapterKey=?`)
        .all(plan.adapterKey) as Array<{ id: string; name: string; adapterKey: AgentAdapterKey }>
      const allowedSet = input.allowedInstanceIds ? new Set(input.allowedInstanceIds) : null
      const match = candidates.find(c => {
        if (c.id === input.instanceId) return false
        if (allowedSet && !allowedSet.has(c.id)) return false
        const b = getInstanceBinding(db, c.id)
        const h = hints.find(x => x.id === c.id)
        return !b?.isolatedReason && activeProviderIdForInstance(c.adapterKey, b, h) === explicitProvider
      })
      const hintMsg = match
        ? `可选已就绪实例「${match.name} (${match.id})」`
        : '请先在 Agent 设置中局部应用目标供应商，或选择已绑定该供应商的独立实例'
      fail(
        `实例「${plan.instanceName}」当前生效供应商为「${plan.activeProviderId}」，与请求的供应商「${plan.provider.name} (${explicitProvider})」不一致；${hintMsg}`,
        409
      )
    }
  }

  const resolvedModel = plan.resolved.modelId
  if (resolvedModel) {
    const entry = plan.availableModels.find(m => m.id === resolvedModel)
    if (entry?.disabled) {
      fail(`模型「${resolvedModel}」已停用，禁止派发`, 409)
    }
  }

  const resolvedEffort = plan.resolved.reasoningEffort
  if (resolvedEffort) {
    if (plan.adapterKey === 'hermes' && !plan.supportedEfforts.length) {
      fail('Hermes 原生 ACP 当前未声明推理强度选项，无法应用推理强度', 409)
    }
    const modelAdvertisedEfforts = resolvedModel
      ? plan.availableModels.find(m => m.id === resolvedModel)?.supportedEfforts
      : undefined
    const strictEfforts = modelAdvertisedEfforts?.length
      ? modelAdvertisedEfforts
      : plan.provider?.supportedEfforts?.length
        ? plan.provider.supportedEfforts
        : null
    if (strictEfforts && !strictEfforts.includes(resolvedEffort)) {
      fail(`不支持的推理强度「${resolvedEffort}」，可选值：${strictEfforts.join(', ')}`, 400)
    }
  }

  // Handle one-shot baseline restoration: if previous turn used a one-shot override and no new override is requested,
  // explicitly pass the baseline model/effort so native session stickiness does not leak the one-shot model!
  // Hermes / Antigravity already read their native default. ACP may expose that model under a different ID.
  let finalModel = plan.sources.model === 'hermes_native_config' || plan.sources.model === 'antigravity_native_config' ? null : resolvedModel
  let finalEffort = resolvedEffort
  let restoreBaselineUsed = false
  const hasExplicitModelOrEffort = Boolean(
    input.requestedModelId || input.requestedEffort || threadModel?.selected || threadModel?.selectedEffort
  )
  if (!hasExplicitModelOrEffort && threadModel?.restoreBaselineNext) {
    if ((!finalModel || plan.sources.model === 'session_current') && threadModel.baselineModel) {
      finalModel = String(threadModel.baselineModel)
      restoreBaselineUsed = true
    }
    if ((!finalEffort || plan.sources.reasoningEffort === 'session_current') && threadModel.baselineEffort) {
      finalEffort = String(threadModel.baselineEffort)
      restoreBaselineUsed = true
    }
  }

  const expectedProviderKey =
    plan.adapterKey === 'codex' && plan.provider
      ? (plan.provider.authMode === 'official'
          ? 'openai'
          : plan.provider.authMode === 'native'
            ? ((plan.nativeConfig as CodexNativeConfigSummary | null)?.modelProvider ?? null)
            : String(plan.provider.extraConfig?.providerKey || plan.provider.id.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64))
      : null

  return {
    instanceId: input.instanceId,
    providerId: plan.activeProviderId,
    modelId: finalModel,
    reasoningEffort: finalEffort,
    expectedProviderKey,
    appliedVersion: plan.binding?.appliedVersion ?? 0,
    source: plan.sources,
    restoreBaselineUsed
  }
}
