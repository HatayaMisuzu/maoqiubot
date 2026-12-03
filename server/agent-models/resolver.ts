import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { agentHome, agentHomeVariable } from '../../contracts/agent-runtime.ts'
import { one } from '../db/index.ts'
import {
  readCodexNativeConfig,
  readDshNativeConfig,
  readHermesNativeConfig,
  type CodexNativeConfigSummary,
  type DshNativeConfigSummary,
  type HermesNativeConfigSummary
} from './native-config.ts'
import {
  ensureBuiltinProviders,
  getAgentProvider,
  getInstanceBinding,
  listAgentProviders,
  type AgentAdapterKey,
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
}

export type ResolvedExecutionPlan = {
  instanceId: string
  instanceName: string
  adapterKey: AgentAdapterKey
  online: boolean
  busy: boolean
  activeRunCount: number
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
    confirmed: boolean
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
    cachedCount: number
    manualCount: number
    cachedAt: string | null
    lastError: string | null
    emptyReason: string | null
  }
  binding: AgentInstanceBinding | null
  provider: AgentProviderRecord | null
  nativeConfig: CodexNativeConfigSummary | DshNativeConfigSummary | HermesNativeConfigSummary | null
  conflicts: string[]
  warnings: string[]
  sharedHomeInstances: string[]
  affectedInstances: string[]
  status: AgentApplyState
}

const DEFAULT_CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh']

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
  const file = configuredPath && existsSync(configuredPath) ? configuredPath : join(dir, 'desktop-connector.json')
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.instances)) return []
    const homes = raw.homes && typeof raw.homes === 'object' ? raw.homes : {}
    const out: ConnectorInstanceHint[] = []
    for (const item of raw.instances) {
      if (!item || typeof item !== 'object') continue
      const adapterKey = item.adapterKey
      if (adapterKey !== 'codex' && adapterKey !== 'dsh' && adapterKey !== 'hermes') continue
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
            : homes.hermesHome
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
        command: typeof item.command === 'string' ? item.command : null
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

function mergeAvailableModels(
  liveModels: any[],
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
  }
): ResolvedExecutionPlan {
  ensureBuiltinProviders(db)
  const inst = one(db, 'SELECT * FROM instances WHERE id=?', input.instanceId)
  const hints = input.connectorHints ?? readConnectorInstanceHints(dir)
  const hint = hints.find(h => h.id === input.instanceId)
  const adapterKey = ((inst?.adapterKey ?? hint?.adapterKey) || 'codex') as AgentAdapterKey
  const instanceName = String(inst?.name ?? hint?.name ?? input.instanceId)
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
  const threadModel = input.threadId
    ? one(db, 'SELECT * FROM thread_models WHERE threadId=?', input.threadId)
    : null

  const conflicts: string[] = []
  const warnings: string[] = []

  // Native config inspection (read-only, sanitized)
  let nativeConfig: CodexNativeConfigSummary | DshNativeConfigSummary | HermesNativeConfigSummary | null = null
  const configHome = hint?.configurationHome ?? null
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
    }
  }

  const sharedHomeInstances = findSharedHomeInstances(hints, input.instanceId)
  const affectedInstances = [input.instanceId, ...sharedHomeInstances]
  if (sharedHomeInstances.length) {
    warnings.push(
      `本实例与 ${sharedHomeInstances.join('、')} 共享同一原生配置目录（${configHome}），修改写入原生配置会同步影响这些实例。`
    )
  }

  // Priority resolution:
  // 1. Explicit authorized run/task selection
  // 2. Thread-level override (thread_models)
  // 3. Instance persistent binding (agent_instance_bindings)
  // 4. Native/provider default
  let resolvedProviderId: string | null = null
  let providerSource = 'native_default'
  if (input.requestedProviderId) {
    resolvedProviderId = input.requestedProviderId
    providerSource = 'explicit_request'
  } else if (threadModel?.selectedProviderId) {
    resolvedProviderId = String(threadModel.selectedProviderId)
    providerSource = 'thread_override'
  } else if (binding?.providerId) {
    resolvedProviderId = binding.providerId
    providerSource = 'instance_binding'
  } else {
    resolvedProviderId =
      adapterKey === 'codex'
        ? 'codex-official'
        : adapterKey === 'dsh'
          ? 'dsh-native'
          : 'hermes-native'
    providerSource = 'builtin_default'
  }

  let provider: AgentProviderRecord | null = null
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
      warnings.push(`绑定的供应商 ${resolvedProviderId} 不存在，已回退到内置默认视图。`)
      const fallbackId = adapterKey === 'codex' ? 'codex-official' : adapterKey === 'dsh' ? 'dsh-native' : 'hermes-native'
      provider = listAgentProviders(db, dir, { adapterKey }).find(p => p.id === fallbackId) ?? null
      resolvedProviderId = provider?.id ?? null
      providerSource = 'fallback_builtin'
    }
  }

  // Detect Codex native provider drift vs saved binding
  if (adapterKey === 'codex' && nativeConfig && 'modelProvider' in nativeConfig) {
    const codexNative = nativeConfig as CodexNativeConfigSummary
    const mode = hint?.codexProviderMode
    if (provider?.authMode === 'official' && mode === 'native') {
      conflicts.push('实例绑定为 Codex 官方登录，但本机连接器启动模式仍为 native（跟随本机自定义供应商），请点击应用使两者一致。')
    } else if (provider && provider.authMode !== 'official' && mode === 'official') {
      conflicts.push(`实例绑定为自定义供应商「${provider.name}」，但本机连接器启动模式仍为 official（隔离官方登录），请点击应用生效。`)
    }
    if (provider && provider.authMode !== 'official' && codexNative.exists) {
      const expectedKey = String(provider.extraConfig?.providerKey || provider.id.replace(/[^A-Za-z0-9_-]/g, '_'))
      if (codexNative.modelProvider && codexNative.modelProvider !== expectedKey && binding?.applyState === 'applied') {
        conflicts.push(
          `CODEX_HOME/config.toml 当前 model_provider 为「${codexNative.modelProvider}」，与绑定供应商键名「${expectedKey}」不一致（可能被外部修改）。`
        )
      }
    }
  }

  // Model resolution
  let resolvedModelId: string | null = null
  let modelSource = 'native_default'
  if (input.requestedModelId) {
    resolvedModelId = input.requestedModelId
    modelSource = 'explicit_request'
  } else if (threadModel?.selected) {
    resolvedModelId = String(threadModel.selected)
    modelSource = 'thread_override'
  } else if (binding?.defaultModel) {
    resolvedModelId = binding.defaultModel
    modelSource = 'instance_binding'
  } else if (provider?.defaultModel) {
    resolvedModelId = provider.defaultModel
    modelSource = 'provider_default'
  } else if (adapterKey === 'codex' && nativeConfig && 'model' in nativeConfig && nativeConfig.model) {
    resolvedModelId = nativeConfig.model
    modelSource = 'codex_config_toml'
  } else if (adapterKey === 'dsh' && nativeConfig && 'effectiveModelHint' in nativeConfig && nativeConfig.effectiveModelHint) {
    resolvedModelId = nativeConfig.effectiveModelHint
    modelSource = 'dsh_native_patch'
  } else if (adapterKey === 'hermes' && nativeConfig && 'defaultModel' in nativeConfig && nativeConfig.defaultModel) {
    resolvedModelId = nativeConfig.defaultModel
    modelSource = 'hermes_native_config'
  }

  // Reasoning effort resolution
  let resolvedEffort: string | null = null
  let effortSource = 'native_default'
  if (input.requestedEffort) {
    resolvedEffort = input.requestedEffort
    effortSource = 'explicit_request'
  } else if (threadModel?.selectedEffort) {
    resolvedEffort = String(threadModel.selectedEffort)
    effortSource = 'thread_override'
  } else if (binding?.defaultEffort) {
    resolvedEffort = binding.defaultEffort
    effortSource = 'instance_binding'
  } else if (provider?.defaultEffort) {
    resolvedEffort = provider.defaultEffort
    effortSource = 'provider_default'
  } else if (adapterKey === 'codex' && nativeConfig && 'reasoningEffort' in nativeConfig && nativeConfig.reasoningEffort) {
    resolvedEffort = nativeConfig.reasoningEffort
    effortSource = 'codex_config_toml'
  }

  const merged = mergeAvailableModels(liveModels, provider)
  const selectedModelEntry = resolvedModelId ? merged.models.find(m => m.id === resolvedModelId) : undefined
  if (selectedModelEntry?.disabled) {
    conflicts.push(`所选模型「${resolvedModelId}」已在供应商目录中标记为停用。`)
  }

  // Determine supported reasoning efforts
  let supportedEfforts: string[] = []
  if (selectedModelEntry?.supportedEfforts?.length) {
    supportedEfforts = selectedModelEntry.supportedEfforts
  } else if (Array.isArray(caps?.effortOptions) && caps.effortOptions.length) {
    supportedEfforts = caps.effortOptions.filter((v: unknown): v is string => typeof v === 'string')
  } else if (provider?.supportedEfforts?.length) {
    supportedEfforts = provider.supportedEfforts
  } else if (adapterKey === 'codex') {
    supportedEfforts = DEFAULT_CODEX_EFFORTS
  }

  if (resolvedEffort) {
    if (adapterKey === 'hermes' && !supportedEfforts.length) {
      conflicts.push(`请求了推理强度「${resolvedEffort}」，但 Hermes 原生 ACP 未声明推理强度配置项，运行时将不会伪装生效。`)
    } else if (adapterKey === 'dsh' && !supportedEfforts.length) {
      warnings.push(`请求了推理强度「${resolvedEffort}」，当前 DSH 原生 ACP 会话未声明独立推理强度选项，实际是否支持取决于目标会话能力。`)
    } else if (supportedEfforts.length && !supportedEfforts.includes(resolvedEffort)) {
      conflicts.push(`请求的推理强度「${resolvedEffort}」不在当前支持的选项（${supportedEfforts.join(', ')}）中。`)
    }
  }

  // Discovery diagnostics (distinguish empty vs failed vs offline)
  const capModelError = typeof caps?.modelListError === 'string' && caps.modelListError ? caps.modelListError : null
  const capError = typeof caps?.error === 'string' && caps.error ? caps.error : null
  const lastDiscoveryError = capModelError || provider?.lastDiscoveryError || null
  let emptyReason: string | null = null
  if (!merged.models.length) {
    if (!online) emptyReason = '实例当前离线，且供应商尚无缓存或手动模型条目。'
    else if (lastDiscoveryError) emptyReason = `模型自动发现失败：${lastDiscoveryError}`
    else if (capError) emptyReason = `原生 Agent 状态异常：${capError}`
    else emptyReason = '原生后端返回空模型列表；可在供应商目录中手动添加并保存可用模型 ID。'
  }

  // Effective runtime truth (never fabricated!)
  const liveCurrentModel = threadModel?.current ? String(threadModel.current) : binding?.effective?.modelId ?? null
  const liveCurrentEffort = threadModel?.currentEffort ? String(threadModel.currentEffort) : binding?.effective?.reasoningEffort ?? null
  const effectiveConfirmed = Boolean(
    (threadModel?.current && (!resolvedModelId || String(threadModel.current) === resolvedModelId)) ||
    binding?.effective?.confirmed === true
  )
  const rerouted = Boolean(liveCurrentModel && resolvedModelId && liveCurrentModel !== resolvedModelId)
  if (rerouted) {
    warnings.push(`请求模型为「${resolvedModelId}」，但原生后端实际回传生效模型为「${liveCurrentModel}」（可能发生了原生改路由或回退）。`)
  }

  const requestScope: ResolvedExecutionPlan['requested']['scope'] = input.requestedModelId || input.requestedProviderId || input.requestedEffort
    ? 'run'
    : threadModel?.selected || threadModel?.selectedProviderId || threadModel?.selectedEffort
      ? 'thread'
      : binding
        ? 'instance'
        : 'native'

  const status: AgentApplyState = binding?.applyState ?? (online ? 'applied' : 'unconfigured')

  return {
    instanceId: input.instanceId,
    instanceName,
    adapterKey,
    online,
    busy,
    activeRunCount,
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
      providerId: binding?.effective?.providerId ?? (effectiveConfirmed ? resolvedProviderId : null),
      modelId: liveCurrentModel,
      reasoningEffort: liveCurrentEffort,
      source: threadModel?.effectiveSource ? String(threadModel.effectiveSource) : (binding?.effective?.source ?? null),
      confirmed: effectiveConfirmed,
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
