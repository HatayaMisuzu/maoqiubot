import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required } from '../db/primitives.ts'
import { modelSettings, readLocal, selectedModel, type ModelConfig } from '../chat/model-settings.ts'
import { allowedRoot } from '../chat/files.ts'
import type { PluginHost } from '../plugins/host.ts'
import type { BudgetPresetId, ExplicitSubbotLimitKey, SubbotPermissions } from '../chat/principal.ts'
import { BUDGET_PRESETS } from '../chat/subbot-execution.ts'
import { releaseClaimedInboxEvents } from '../automation/event-inbox.ts'
import { invalidateThreadDerivedContext } from '../context/segments.ts'

export const subbotNode = '@subbot'
export const subbotAdapterKey = 'subbot'

export type SubbotLifecycleState = 'active' | 'paused' | 'archived' | 'deleted'
export type SubbotLifecyclePolicy = 'persistent' | 'ephemeral'
export type SubbotModelMode = 'inherit' | 'explicit'

export type SubbotManagementPolicy = {
  enabled: boolean
  allowCreate: boolean
  allowFactCoordination: boolean
  allowUpdateRole: boolean
  allowAssignTools: boolean
  allowSelectModel: boolean
  allowManageTeams: boolean
  allowPauseArchive: boolean
  allowDeleteArchived: boolean
  allowPurgeHistory: boolean
  allowedModelIds: string[] | null
  allowedProjectIds: string[] | null
  allowedTools: string[] | null
  maxSubbots: number
  maxConcurrentSubbots: number
}

export const forbiddenSubbotTools = new Set([
  'subbot_manage',
  'team_manage',
  'workbench_policy_manage',
  'workbench_model_manage',
  'agent_model_manage',
  'workbench_persona_manage',
  'workbench_bot_configure',
  'workbench_context_manage',
  'workbench_optimization_manage',
  'plugin_list',
  'plugin_scaffold',
  'plugin_validate',
  'plugin_source_read',
  'plugin_revise',
  'plugin_review',
  'plugin_activate',
  'plugin_runtime_test',
  'plugin_switch',
  'bot_desktop_status',
  'bot_desktop_save',
  'bot_desktop_reconnect',
  'home_project_create',
  'home_project_directory',
  'home_workspace_register',
  'home_space_change',
  'memory_save',
  'memory_offer',
  'memory_update',
  'memory_forget',
  'chat_budget_continue'
])

export const defaultSubbotTools = [
  'utility_clock',
  'utility_calculate',
  'tool_catalog_search',
  'tool_schema_read',
  'bot_memory_manage',
  'project_spec_manage',
  'bot_message_send',
  'bot_messages_list',
  'home_search',
  'home_get',
  'home_record_save',
  'home_record_update',
  'home_collection_entries',
  'home_experience_manage',
  'web_archive',
  'task_list',
  'task_progress',
  'task_communications',
  'history_search',
  'history_read',
  'skill_list',
  'skill_read',
  'data_process',
  'document_read',
  'document_convert',
  'deliverable_create',
  'deliverable_update',
  'deliverable_verify',
  'deliverable_list'
] as const

export function defaultSubbotPermissions(): SubbotPermissions {
  return {
    allowedTools: [...defaultSubbotTools],
    allowedPlugins: ['web'],
    readRoots: [],
    writeRoots: [],
    allowHomeRead: true,
    allowHomeWrite: true,
    allowPersonalMemory: false,
    allowDelegate: false,
    allowedDelegateIds: [],
    allowExternalShare: true,
    maxSteps: BUDGET_PRESETS.standard.maxSteps,
    maxToolCalls: BUDGET_PRESETS.standard.maxToolCalls,
    maxDurationMs: BUDGET_PRESETS.standard.maxDurationMs,
    budgetPreset: 'standard',
    explicitLimits: []
  }
}

export function defaultSubbotManagementPolicy(preset: 'project_autonomous' | 'conservative' = 'project_autonomous'): SubbotManagementPolicy {
  if (preset === 'conservative') {
    return {
      enabled: false,
      allowCreate: false,
      allowFactCoordination: false,
      allowUpdateRole: false,
      allowAssignTools: false,
      allowSelectModel: false,
      allowManageTeams: false,
      allowPauseArchive: false,
      allowDeleteArchived: false,
      allowPurgeHistory: false,
      allowedModelIds: null,
      allowedProjectIds: null,
      allowedTools: null,
      maxSubbots: 12,
      maxConcurrentSubbots: 4
    }
  }
  return {
    enabled: true,
    allowCreate: true,
    allowFactCoordination: true,
    allowUpdateRole: true,
    allowAssignTools: true,
    allowSelectModel: true,
    allowManageTeams: true,
    allowPauseArchive: true,
    allowDeleteArchived: false,
    allowPurgeHistory: false,
    allowedModelIds: null,
    allowedProjectIds: null,
    allowedTools: null,
    maxSubbots: 16,
    maxConcurrentSubbots: 6
  }
}

function readChatPolicyRaw(dir: string): {
  policySchemaVersion?: number
  authorizationPreset?: 'conservative' | 'project_autonomous'
  task?: boolean
  memory?: boolean
  homeContent?: boolean
  homeSpace?: boolean
  routineWrites?: boolean
  routineRouting?: boolean
  readRoots?: string[]
  writeRoots?: string[]
  subbotManagement?: Partial<SubbotManagementPolicy>
  [key: string]: unknown
} | null {
  return readLocal(dir, 'chat-policy.json', null as any)
}

export function isLegacyDefaultChatPolicy(raw: Record<string, unknown> | null): boolean {
  if (!raw || typeof raw !== 'object') return false
  if (Number(raw.policySchemaVersion ?? 0) >= 2) return false
  if (raw.authorizationPreset !== undefined) return false
  if (raw.routineWrites !== undefined || raw.routineRouting !== undefined) return false
  if (raw.task === false || raw.memory === false) return false
  const sm = raw.subbotManagement as Record<string, unknown> | undefined
  if (sm && typeof sm === 'object') {
    if (sm.enabled === false || sm.allowedProjectIds !== undefined || sm.allowedModelIds !== undefined || sm.allowedTools !== undefined) {
      return false
    }
  }
  return true
}

export function subbotManagementPolicy(dir: string): SubbotManagementPolicy {
  const full = readChatPolicyRaw(dir)
  // Fresh install or provably untouched legacy default -> high-autonomy project defaults
  if (!full || isLegacyDefaultChatPolicy(full)) {
    const def = defaultSubbotManagementPolicy('project_autonomous')
    const raw = full?.subbotManagement
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def
    return {
      ...def,
      enabled: raw.enabled !== undefined ? raw.enabled === true : def.enabled,
      allowCreate: raw.allowCreate !== undefined ? raw.allowCreate === true : def.allowCreate,
      allowFactCoordination: raw.allowFactCoordination !== undefined ? raw.allowFactCoordination === true : def.allowFactCoordination,
      allowUpdateRole: raw.allowUpdateRole !== undefined ? raw.allowUpdateRole === true : def.allowUpdateRole,
      allowAssignTools: raw.allowAssignTools !== undefined ? raw.allowAssignTools === true : def.allowAssignTools,
      allowSelectModel: raw.allowSelectModel !== undefined ? raw.allowSelectModel === true : def.allowSelectModel,
      allowManageTeams: raw.allowManageTeams !== undefined ? raw.allowManageTeams === true : def.allowManageTeams,
      allowPauseArchive: raw.allowPauseArchive !== undefined ? raw.allowPauseArchive === true : def.allowPauseArchive,
      allowDeleteArchived: raw.allowDeleteArchived === true,
      allowPurgeHistory: false,
      allowedModelIds: Array.isArray(raw.allowedModelIds) ? raw.allowedModelIds.filter(x => typeof x === 'string' && x.trim()) : null,
      allowedProjectIds: Array.isArray(raw.allowedProjectIds) ? raw.allowedProjectIds.filter(x => typeof x === 'string' && x.trim()) : null,
      allowedTools: Array.isArray(raw.allowedTools) ? raw.allowedTools.filter(x => typeof x === 'string' && x.trim() && !forbiddenSubbotTools.has(x)) : null,
      maxSubbots: Number.isSafeInteger(raw.maxSubbots) && Number(raw.maxSubbots) >= 1 && Number(raw.maxSubbots) <= 50 ? Number(raw.maxSubbots) : def.maxSubbots,
      maxConcurrentSubbots: Number.isSafeInteger(raw.maxConcurrentSubbots) && Number(raw.maxConcurrentSubbots) >= 1 && Number(raw.maxConcurrentSubbots) <= 10 ? Number(raw.maxConcurrentSubbots) : def.maxConcurrentSubbots
    }
  }
  const raw = full.subbotManagement
  const def = defaultSubbotManagementPolicy(full.authorizationPreset === 'conservative' ? 'conservative' : 'project_autonomous')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return full.authorizationPreset === 'project_autonomous' ? defaultSubbotManagementPolicy('project_autonomous') : defaultSubbotManagementPolicy('conservative')
  }
  return {
    ...def,
    enabled: raw.enabled === true,
    allowCreate: raw.allowCreate === true,
    allowFactCoordination: raw.allowFactCoordination === true,
    allowUpdateRole: raw.allowUpdateRole === true,
    allowAssignTools: raw.allowAssignTools === true,
    allowSelectModel: raw.allowSelectModel === true,
    allowManageTeams: raw.allowManageTeams === true,
    allowPauseArchive: raw.allowPauseArchive === true,
    allowDeleteArchived: raw.allowDeleteArchived === true,
    // Never allow autonomous permanent history purge without explicit user action.
    allowPurgeHistory: false,
    allowedModelIds: Array.isArray(raw.allowedModelIds) ? raw.allowedModelIds.filter(x => typeof x === 'string' && x.trim()) : null,
    allowedProjectIds: Array.isArray(raw.allowedProjectIds) ? raw.allowedProjectIds.filter(x => typeof x === 'string' && x.trim()) : null,
    allowedTools: Array.isArray(raw.allowedTools) ? raw.allowedTools.filter(x => typeof x === 'string' && x.trim() && !forbiddenSubbotTools.has(x)) : null,
    maxSubbots: Number.isSafeInteger(raw.maxSubbots) && Number(raw.maxSubbots) >= 1 && Number(raw.maxSubbots) <= 50 ? Number(raw.maxSubbots) : def.maxSubbots,
    maxConcurrentSubbots: Number.isSafeInteger(raw.maxConcurrentSubbots) && Number(raw.maxConcurrentSubbots) >= 1 && Number(raw.maxConcurrentSubbots) <= 10 ? Number(raw.maxConcurrentSubbots) : def.maxConcurrentSubbots
  }
}

export function normalizeSubbotManagementPolicy(input: any, current: SubbotManagementPolicy): SubbotManagementPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('小毛球管理授权配置须为对象')
  const next: SubbotManagementPolicy = { ...current }
  for (const key of [
    'enabled', 'allowCreate', 'allowFactCoordination', 'allowUpdateRole', 'allowAssignTools',
    'allowSelectModel', 'allowManageTeams', 'allowPauseArchive', 'allowDeleteArchived'
  ] as const) {
    if (input[key] === undefined) continue
    if (typeof input[key] !== 'boolean') fail(`${key} 须为布尔值`)
    next[key] = input[key]
  }
  // Permanent purge of history/deliverables can never be silently pre-authorized to autonomous main bot.
  if (input.allowPurgeHistory === true) {
    fail('永久清理历史记录或成果须由真实所有者逐次明确确认，不可预授权给自动流程', 403)
  }
  next.allowPurgeHistory = false
  for (const key of ['allowedModelIds', 'allowedProjectIds', 'allowedTools'] as const) {
    if (input[key] === undefined) continue
    if (input[key] === null) {
      next[key] = null
    } else if (Array.isArray(input[key]) && input[key].length <= 100 && input[key].every((v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 128)) {
      const cleaned = [...new Set<string>(input[key].map((v: string) => v.trim()))]
      if (key === 'allowedTools' && cleaned.some(t => forbiddenSubbotTools.has(t))) {
        fail('小毛球允许工具列表中包含受限的系统管理类工具', 403)
      }
      next[key] = cleaned
    } else {
      fail(`${key} 须为字符串数组或 null`)
    }
  }
  if (input.maxSubbots !== undefined) {
    if (!Number.isSafeInteger(input.maxSubbots) || input.maxSubbots < 1 || input.maxSubbots > 50) {
      fail('maxSubbots 须为 1 到 50 的整数')
    }
    next.maxSubbots = input.maxSubbots
  }
  if (input.maxConcurrentSubbots !== undefined) {
    if (!Number.isSafeInteger(input.maxConcurrentSubbots) || input.maxConcurrentSubbots < 1 || input.maxConcurrentSubbots > 10) {
      fail('maxConcurrentSubbots 须为 1 到 10 的整数')
    }
    next.maxConcurrentSubbots = input.maxConcurrentSubbots
  }
  return next
}

export function isSubbotId(db: DatabaseSync, instanceId: string): boolean {
  if (!instanceId || instanceId === 'main') return false
  return Boolean(one(db, 'SELECT 1 FROM subbots WHERE id=?', instanceId))
}

export function isInternalBotInstance(db: DatabaseSync, instanceId: string): boolean {
  return instanceId === 'main' || isSubbotId(db, instanceId)
}

export type ResolvedSubbotModel = {
  mode: SubbotModelMode
  configuredModelId: string | null
  effectiveModelId: string
  modelName: string
  protocol: string
  available: boolean
  reason?: string
  supportsTools: boolean
  supportsStructured: boolean
  config: { model: ModelConfig; apiKey?: string } | null
  pluginModel: { id: string; name: string; generate: (input: { instruction: string; context: string; signal?: AbortSignal }) => Promise<string> } | null
}

export function resolveSubbotModel(
  dir: string,
  subbot: { modelMode: SubbotModelMode; modelId: string | null },
  plugins?: PluginHost
): ResolvedSubbotModel {
  const settings = modelSettings(dir, plugins?.providers())
  const effectiveModelId = subbot.modelMode === 'explicit'
    ? String(subbot.modelId || '')
    : settings.activeId

  if (!effectiveModelId) {
    return {
      mode: subbot.modelMode,
      configuredModelId: subbot.modelId,
      effectiveModelId: '',
      modelName: '未配置模型',
      protocol: 'none',
      available: false,
      reason: '显式模型未指定模型 ID',
      supportsTools: false,
      supportsStructured: false,
      config: null,
      pluginModel: null
    }
  }

  if (effectiveModelId === 'codex') {
    return {
      mode: subbot.modelMode,
      configuredModelId: subbot.modelId,
      effectiveModelId: 'codex',
      modelName: '本机 Codex',
      protocol: 'codex',
      available: true,
      supportsTools: true,
      supportsStructured: true,
      config: null,
      pluginModel: null
    }
  }

  if (effectiveModelId.startsWith('plugin:')) {
    const pm = plugins?.provider(effectiveModelId) ?? null
    if (!pm) {
      return {
        mode: subbot.modelMode,
        configuredModelId: subbot.modelId,
        effectiveModelId,
        modelName: effectiveModelId,
        protocol: 'plugin',
        available: false,
        reason: '所选插件模型已停用或未加载',
        supportsTools: false,
        supportsStructured: false,
        config: null,
        pluginModel: null
      }
    }
    return {
      mode: subbot.modelMode,
      configuredModelId: subbot.modelId,
      effectiveModelId,
      modelName: pm.name,
      protocol: 'plugin',
      available: true,
      supportsTools: false,
      supportsStructured: false,
      config: null,
      pluginModel: pm
    }
  }

  try {
    const config = selectedModel(dir, effectiveModelId)
    if (!config) {
      return {
        mode: subbot.modelMode,
        configuredModelId: subbot.modelId,
        effectiveModelId,
        modelName: effectiveModelId,
        protocol: 'unknown',
        available: false,
        reason: '所选模型配置不存在',
        supportsTools: false,
        supportsStructured: false,
        config: null,
        pluginModel: null
      }
    }
    return {
      mode: subbot.modelMode,
      configuredModelId: subbot.modelId,
      effectiveModelId,
      modelName: config.model.name,
      protocol: config.model.protocol,
      available: true,
      supportsTools: Boolean(config.model.tools),
      supportsStructured: Boolean(config.model.structured),
      config,
      pluginModel: null
    }
  } catch (e) {
    return {
      mode: subbot.modelMode,
      configuredModelId: subbot.modelId,
      effectiveModelId,
      modelName: effectiveModelId,
      protocol: 'external',
      available: false,
      reason: (e as Error).message || '模型配置不可用',
      supportsTools: false,
      supportsStructured: false,
      config: null,
      pluginModel: null
    }
  }
}

export type SubbotRecord = {
  id: string
  displayName: string
  rolePrompt: string
  lifecycleState: SubbotLifecycleState
  lifecyclePolicy: SubbotLifecyclePolicy
  modelMode: SubbotModelMode
  modelId: string | null
  permissions: SubbotPermissions
  projectIds: string[]
  personalScope: boolean
  createdBy: 'owner' | 'main_bot'
  createdByMessageId: string | null
  revision: number
  archivedAt: string | null
  deletedAt: string | null
  createdAt: string
  updatedAt: string
  resolvedModel?: Omit<ResolvedSubbotModel, 'config' | 'pluginModel'>
  capabilitySummary?: {
    effectiveModelId: string
    modelAvailable: boolean
    supportsTools: boolean
    canHomeRead: boolean
    canHomeWrite: boolean
    canWebSearch: boolean
    canWebRead: boolean
    authorizedPlugins: string[]
    authorizedToolCount: number
    gaps: string[]
  }
}

function hydrateSubbot(row: any, dir?: string, plugins?: PluginHost): SubbotRecord {
  const def = defaultSubbotPermissions()
  let parsedPerms: Partial<SubbotPermissions> = {}
  try { parsedPerms = JSON.parse(String(row.permissionsJson || '{}')) } catch {}
  const permissions: SubbotPermissions = {
    ...def,
    ...parsedPerms,
    allowedTools: Array.isArray(parsedPerms.allowedTools)
      ? parsedPerms.allowedTools.filter((t: unknown): t is string => typeof t === 'string' && !forbiddenSubbotTools.has(t))
      : def.allowedTools,
    allowedPlugins: Array.isArray(parsedPerms.allowedPlugins)
      ? parsedPerms.allowedPlugins.filter((p: unknown): p is string => typeof p === 'string')
      : [],
    readRoots: Array.isArray(parsedPerms.readRoots)
      ? parsedPerms.readRoots.filter((r: unknown): r is string => typeof r === 'string')
      : [],
    writeRoots: Array.isArray(parsedPerms.writeRoots)
      ? parsedPerms.writeRoots.filter((r: unknown): r is string => typeof r === 'string')
      : [],
    allowedDelegateIds: Array.isArray(parsedPerms.allowedDelegateIds)
      ? parsedPerms.allowedDelegateIds.filter((i: unknown): i is string => typeof i === 'string')
      : []
  }
  let projectIds: string[] = []
  try {
    const raw = JSON.parse(String(row.projectIdsJson || '[]'))
    if (Array.isArray(raw)) projectIds = raw.filter((v: unknown): v is string => typeof v === 'string')
  } catch {}
  const record: SubbotRecord = {
    id: String(row.id),
    displayName: String(row.displayName),
    rolePrompt: String(row.rolePrompt ?? ''),
    lifecycleState: row.lifecycleState as SubbotLifecycleState,
    lifecyclePolicy: row.lifecyclePolicy as SubbotLifecyclePolicy,
    modelMode: row.modelMode as SubbotModelMode,
    modelId: row.modelId == null ? null : String(row.modelId),
    permissions,
    projectIds,
    personalScope: Boolean(row.personalScope),
    createdBy: row.createdBy === 'main_bot' ? 'main_bot' : 'owner',
    createdByMessageId: row.createdByMessageId == null ? null : String(row.createdByMessageId),
    revision: Number(row.revision ?? 1),
    archivedAt: row.archivedAt == null ? null : String(row.archivedAt),
    deletedAt: row.deletedAt == null ? null : String(row.deletedAt),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
  if (dir) {
    const { config: _c, pluginModel: _p, ...summary } = resolveSubbotModel(dir, record, plugins)
    record.resolvedModel = summary
    const gaps: string[] = []
    if (!summary.available) gaps.push(`模型不可用：${summary.reason ?? summary.effectiveModelId}`)
    else if (!summary.supportsTools && !summary.supportsStructured) gaps.push('当前模型仅支持纯文本，无法执行工具调用')
    if (!permissions.allowHomeWrite) gaps.push('未开启毛球之家项目资料写入权限')
    const webAllowed = permissions.allowedPlugins.includes('web') && permissions.allowExternalShare
    const webEntry = plugins?.list().plugins.find(p => p.id === 'web')
    const webConfigured = Boolean(webEntry?.enabled && webEntry?.config && (webEntry.config.provider === 'brave' || webEntry.config.provider === 'searxng'))
    const canWebRead = Boolean(webAllowed && webEntry?.enabled)
    const canWebSearch = Boolean(webAllowed && webConfigured)
    if (permissions.allowedPlugins.includes('web')) {
      if (!permissions.allowExternalShare) gaps.push('未开放外部数据共享，无法调用联网插件')
      else if (!webEntry?.enabled) gaps.push('内置 Web 插件当前处于禁用状态')
      else if (!webConfigured) gaps.push('内置 Web 插件尚未配置搜索 provider（Brave/SearXNG）；公开读页仍可单独使用')
    }
    record.capabilitySummary = {
      effectiveModelId: summary.effectiveModelId,
      modelAvailable: summary.available,
      supportsTools: summary.supportsTools || summary.supportsStructured,
      canHomeRead: permissions.allowHomeRead,
      canHomeWrite: permissions.allowHomeWrite,
      canWebSearch,
      canWebRead,
      authorizedPlugins: permissions.allowedPlugins,
      authorizedToolCount: permissions.allowedTools.length,
      gaps
    }
  }
  return record
}

function normalizePermissions(
  db: DatabaseSync,
  dir: string,
  raw: any,
  base: SubbotPermissions,
  actor: 'owner' | 'main_bot'
): SubbotPermissions {
  if (raw === undefined) return base
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('小毛球权限配置须为对象')
  const policy = readChatPolicyRaw(dir) ?? {}
  const ownerReadRoots = new Set<string>(Array.isArray(policy.readRoots) ? policy.readRoots : [])
  const ownerWriteRoots = new Set<string>(Array.isArray(policy.writeRoots) ? policy.writeRoots : [])
  const next: SubbotPermissions = { ...base }

  if (raw.allowedTools !== undefined) {
    if (!Array.isArray(raw.allowedTools) || raw.allowedTools.length > 80 || !raw.allowedTools.every((t: unknown) => typeof t === 'string' && t.trim().length > 0 && t.length <= 120)) {
      fail('allowedTools 须为至多 80 个有效工具名')
    }
    const cleaned = [...new Set<string>(raw.allowedTools.map((t: string) => t.trim()))]
    const blocked = cleaned.find(t => forbiddenSubbotTools.has(t))
    if (blocked) fail(`工具 ${blocked} 属于主 Bot 或所有者专属能力，不能授予小毛球`, 403)
    next.allowedTools = cleaned
  }
  if (raw.allowedPlugins !== undefined) {
    if (!Array.isArray(raw.allowedPlugins) || raw.allowedPlugins.length > 30 || !raw.allowedPlugins.every((p: unknown) => typeof p === 'string' && p.trim().length > 0 && p.length <= 100)) {
      fail('allowedPlugins 须为至多 30 个插件 ID')
    }
    next.allowedPlugins = [...new Set<string>(raw.allowedPlugins.map((p: string) => p.trim()))]
  }
  if (raw.readRoots !== undefined) {
    if (!Array.isArray(raw.readRoots) || raw.readRoots.length > 10) fail('readRoots 最多包含 10 个目录')
    next.readRoots = [...new Set<string>(raw.readRoots.map((r: unknown) => {
      const normalized = allowedRoot(required(r, '可读目录'), dir)
      if (!ownerReadRoots.has(normalized)) fail('小毛球的可读目录必须属于用户已授予主 Bot 的可读目录范围', 403)
      return normalized
    }))]
  }
  if (raw.writeRoots !== undefined) {
    if (!Array.isArray(raw.writeRoots) || raw.writeRoots.length > 10) fail('writeRoots 最多包含 10 个目录')
    next.writeRoots = [...new Set<string>(raw.writeRoots.map((r: unknown) => {
      const normalized = allowedRoot(required(r, '可写目录'), dir)
      if (!ownerWriteRoots.has(normalized)) fail('小毛球的可写目录必须属于用户已授予主 Bot 的可写目录范围', 403)
      return normalized
    }))]
  }
  for (const key of ['allowHomeRead', 'allowHomeWrite', 'allowPersonalMemory', 'allowDelegate', 'allowExternalShare'] as const) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'boolean') fail(`${key} 须为布尔值`)
    if (key === 'allowPersonalMemory' && raw[key] === true && actor === 'main_bot') {
      fail('主 Bot 不可自行向小毛球开放个人长期记忆读取，须由所有者授权', 403)
    }
    next[key] = raw[key]
  }
  if (raw.allowedDelegateIds !== undefined) {
    if (!Array.isArray(raw.allowedDelegateIds) || raw.allowedDelegateIds.length > 20 || !raw.allowedDelegateIds.every((x: unknown) => typeof x === 'string' && x.trim().length > 0)) {
      fail('allowedDelegateIds 须为有效实例 ID 数组')
    }
    const ids = [...new Set<string>(raw.allowedDelegateIds.map((x: string) => x.trim()))]
    for (const targetId of ids) {
      if (targetId === 'main') fail('小毛球不能将主 Bot 设为委派目标', 403)
      if (!one(db, 'SELECT 1 FROM instances WHERE id=?', targetId)) fail(`委派目标实例 ${targetId} 不存在`, 404)
    }
    next.allowedDelegateIds = ids
  }
  const explicitSet = new Set<ExplicitSubbotLimitKey>(
    Array.isArray(next.explicitLimits) ? next.explicitLimits : []
  )
  if (raw.budgetPreset !== undefined) {
    if (!['quick', 'standard', 'complex'].includes(String(raw.budgetPreset))) {
      fail('budgetPreset 须为 quick、standard 或 complex')
    }
    const presetId = raw.budgetPreset as BudgetPresetId
    const preset = BUDGET_PRESETS[presetId]
    next.budgetPreset = presetId
    if (raw.maxSteps === undefined) {
      next.maxSteps = preset.maxSteps
      explicitSet.delete('maxSteps')
    }
    if (raw.maxToolCalls === undefined) {
      next.maxToolCalls = preset.maxToolCalls
      explicitSet.delete('maxToolCalls')
    }
    if (raw.maxDurationMs === undefined) {
      next.maxDurationMs = preset.maxDurationMs
      explicitSet.delete('maxDurationMs')
    }
  }
  if (raw.maxSteps !== undefined) {
    if (!Number.isSafeInteger(raw.maxSteps) || raw.maxSteps < 1 || raw.maxSteps > 200) fail('maxSteps 须为 1 到 200 的整数')
    next.maxSteps = raw.maxSteps
    explicitSet.add('maxSteps')
  }
  if (raw.maxToolCalls !== undefined) {
    if (!Number.isSafeInteger(raw.maxToolCalls) || raw.maxToolCalls < 1 || raw.maxToolCalls > 200) fail('maxToolCalls 须为 1 到 200 的整数')
    next.maxToolCalls = raw.maxToolCalls
    explicitSet.add('maxToolCalls')
  }
  if (raw.maxDurationMs !== undefined) {
    if (!Number.isSafeInteger(raw.maxDurationMs) || raw.maxDurationMs < 5000 || raw.maxDurationMs > 3_600_000) fail('maxDurationMs 须为 5000 到 3600000 毫秒')
    next.maxDurationMs = raw.maxDurationMs
    explicitSet.add('maxDurationMs')
  }
  next.explicitLimits = [...explicitSet]
  return next
}

function normalizeProjectIds(db: DatabaseSync, raw: unknown, fallback: string[]): string[] {
  if (raw === undefined) return fallback
  if (!Array.isArray(raw) || raw.length > 200 || !raw.every(v => typeof v === 'string' && v.trim().length > 0 && v.length <= 128)) {
    fail('projectIds 须为明确的项目 ID 数组（空数组表示不授权任何项目）')
  }
  const unique = [...new Set<string>(raw.map(v => v.trim()))]
  for (const pid of unique) {
    if (!one(db, 'SELECT 1 FROM projects WHERE id=?', pid)) fail(`项目 ${pid} 不存在`, 404)
  }
  return unique
}

export function canPreauthorizeFactCoordination(db: DatabaseSync, dir: string, projectId: string | null, subbotId: string) {
  const policy = subbotManagementPolicy(dir)
  if (!projectId || readChatPolicyRaw(dir)?.task === false || !policy.enabled || !policy.allowFactCoordination ||
      policy.allowedProjectIds && !policy.allowedProjectIds.includes(projectId) || !isSubbotId(db, subbotId)) return false
  try {
    const { permissions } = assertSubbotScopeAllowed(db, subbotId, projectId, true)
    return permissions.allowHomeRead && permissions.allowExternalShare
  } catch { return false }
}

export function checkMainBotSubbotAuthorization(
  db: DatabaseSync,
  dir: string,
  action: 'create' | 'update' | 'pause' | 'resume' | 'archive' | 'restore' | 'delete' | 'team',
  payload: any = {}
): { preAuthorized: boolean; reason?: string } {
  const mgmt = subbotManagementPolicy(dir)
  if (!mgmt.enabled) {
    return { preAuthorized: false, reason: '未开启毛球自主管理小毛球预授权' }
  }
  if (action === 'create') {
    if (!mgmt.allowCreate) return { preAuthorized: false, reason: '预授权未开放自主创建小毛球' }
    const activeCount = Number(one(db, "SELECT count(*) AS n FROM subbots WHERE lifecycleState IN ('active','paused')")?.n ?? 0)
    if (activeCount >= mgmt.maxSubbots) {
      fail(`已达到小毛球数量预授权上限（${activeCount}/${mgmt.maxSubbots}）`, 403)
    }
    if (payload.modelMode === 'explicit' && payload.modelId) {
      if (!mgmt.allowSelectModel) return { preAuthorized: false, reason: '预授权未开放为小毛球指定显式模型' }
      if (mgmt.allowedModelIds && !mgmt.allowedModelIds.includes(String(payload.modelId))) {
        fail('所选模型不在毛球预授权的模型白名单内', 403)
      }
    }
    if (Array.isArray(payload.projectIds) && mgmt.allowedProjectIds) {
      const disallowed = payload.projectIds.find((pid: string) => !mgmt.allowedProjectIds!.includes(pid))
      if (disallowed) fail('所选项目不在毛球预授权的项目范围内', 403)
    }
    if (payload.permissions) {
      if (payload.permissions.allowPersonalMemory === true) {
        fail('毛球不可自行开放个人长期记忆权限给小毛球', 403)
      }
      if (Array.isArray(payload.permissions.allowedTools)) {
        if (!mgmt.allowAssignTools) return { preAuthorized: false, reason: '预授权未开放自定义工具分配' }
        if (mgmt.allowedTools) {
          const extra = payload.permissions.allowedTools.find((t: string) => !mgmt.allowedTools!.includes(t))
          if (extra) fail(`工具 ${extra} 不在毛球预授权可分配工具范围内`, 403)
        }
      }
      if (Array.isArray(payload.permissions.writeRoots) && payload.permissions.writeRoots.length > 0 && !mgmt.allowAssignTools) {
        return { preAuthorized: false, reason: '分配写入目录需要工具分配预授权或用户确认' }
      }
    }
    return { preAuthorized: true }
  }
  if (action === 'update') {
    if ((payload.rolePrompt !== undefined || payload.displayName !== undefined) && !mgmt.allowUpdateRole) {
      return { preAuthorized: false, reason: '预授权未开放自主调整小毛球职责或名称' }
    }
    if (payload.modelMode !== undefined || payload.modelId !== undefined) {
      if (!mgmt.allowSelectModel) return { preAuthorized: false, reason: '预授权未开放自主切换小毛球模型' }
      if (payload.modelMode === 'explicit' && payload.modelId && mgmt.allowedModelIds && !mgmt.allowedModelIds.includes(String(payload.modelId))) {
        fail('所选模型不在毛球预授权的模型白名单内', 403)
      }
    }
    if (payload.permissions !== undefined) {
      if (!mgmt.allowAssignTools) return { preAuthorized: false, reason: '预授权未开放自主调整小毛球工具授权' }
      if (payload.permissions?.allowPersonalMemory === true) {
        fail('毛球不可自行开放个人长期记忆权限给小毛球', 403)
      }
      if (Array.isArray(payload.permissions?.allowedTools) && mgmt.allowedTools) {
        const extra = payload.permissions.allowedTools.find((t: string) => !mgmt.allowedTools!.includes(t))
        if (extra) fail(`工具 ${extra} 不在毛球预授权可分配工具范围内`, 403)
      }
    }
    if (Array.isArray(payload.projectIds) && mgmt.allowedProjectIds) {
      const disallowed = payload.projectIds.find((pid: string) => !mgmt.allowedProjectIds!.includes(pid))
      if (disallowed) fail('所选项目不在毛球预授权的项目范围内', 403)
    }
    return { preAuthorized: true }
  }
  if (['pause', 'resume', 'archive', 'restore'].includes(action)) {
    return mgmt.allowPauseArchive
      ? { preAuthorized: true }
      : { preAuthorized: false, reason: '预授权未开放自主暂停/归档小毛球' }
  }
  if (action === 'delete') {
    return mgmt.allowDeleteArchived
      ? { preAuthorized: true }
      : { preAuthorized: false, reason: '预授权未开放自主删除已归档小毛球' }
  }
  if (action === 'team') {
    if (!mgmt.allowManageTeams) return { preAuthorized: false, reason: '预授权未开放自主管理协作小组' }
    if (payload.projectId && mgmt.allowedProjectIds && !mgmt.allowedProjectIds.includes(String(payload.projectId))) {
      fail('目标项目不在毛球预授权的小组管理范围内', 403)
    }
    return { preAuthorized: true }
  }
  return { preAuthorized: false }
}

function syncSubbotInstance(db: DatabaseSync, subbot: {
  id: string
  displayName: string
  rolePrompt: string
  lifecycleState: SubbotLifecycleState
  projectIds: string[]
  personalScope: boolean
}) {
  const active = subbot.lifecycleState === 'active'
  const ts = now()
  const caps = JSON.stringify({
    contextOwner: 'workbench',
    internalRuntime: true,
    tools: true,
    nativeActions: []
  })
  db.prepare(`
    INSERT INTO instances(id, nodeId, name, adapterKey, workspaceRef, availableActions, lastSeen, online, capabilities, profileId)
    VALUES(?, ?, ?, ?, '', '["run","cancel","message"]', ?, ?, ?, 'subbot')
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,
      online=excluded.online,
      lastSeen=excluded.lastSeen,
      capabilities=excluded.capabilities
  `).run(subbot.id, subbotNode, subbot.displayName, subbotAdapterKey, ts, Number(active), caps)

  db.prepare(`
    INSERT INTO bot_settings(instanceId, displayName, description, enabled, allowDirect, allowDelegate, allowedProjects, updatedAt)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(instanceId) DO UPDATE SET
      displayName=excluded.displayName,
      description=excluded.description,
      enabled=excluded.enabled,
      allowDirect=excluded.allowDirect,
      allowDelegate=excluded.allowDelegate,
      allowedProjects=excluded.allowedProjects,
      updatedAt=excluded.updatedAt
  `).run(
    subbot.id,
    subbot.displayName,
    subbot.rolePrompt.slice(0, 4000),
    Number(active),
    Number(active),
    Number(active),
    JSON.stringify(subbot.projectIds),
    ts
  )
}

export function getSubbot(db: DatabaseSync, dir: string, subbotId: string, plugins?: PluginHost): SubbotRecord {
  const row = must(db, 'SELECT * FROM subbots WHERE id=?', subbotId)
  return hydrateSubbot(row, dir, plugins)
}

export function listSubbots(
  db: DatabaseSync,
  dir: string,
  opts: { includeArchived?: boolean; includeDeleted?: boolean; projectId?: string; plugins?: PluginHost } = {}
): SubbotRecord[] {
  const states = ['active', 'paused']
  if (opts.includeArchived) states.push('archived')
  if (opts.includeDeleted) states.push('deleted')
  const placeholders = states.map(() => '?').join(',')
  const rows = db.prepare(`
    SELECT * FROM subbots
    WHERE lifecycleState IN (${placeholders})
    ORDER BY (lifecycleState='active') DESC, (lifecycleState='paused') DESC, updatedAt DESC, id
  `).all(...states) as any[]
  const hydrated = rows.map(row => hydrateSubbot(row, dir, opts.plugins))
  if (opts.projectId) {
    return hydrated.filter(s => s.projectIds.includes(opts.projectId!))
  }
  return hydrated
}

export function assertSubbotScopeAllowed(
  db: DatabaseSync,
  subbotId: string,
  projectId: string | null,
  requireActive = true
): SubbotRecord {
  const row = must(db, 'SELECT * FROM subbots WHERE id=?', subbotId)
  const subbot = hydrateSubbot(row)
  if (requireActive && subbot.lifecycleState !== 'active') {
    const label = ({ paused: '已暂停', archived: '已归档', deleted: '已删除' } as Record<string, string>)[subbot.lifecycleState] ?? subbot.lifecycleState
    fail(`小毛球「${subbot.displayName}」当前${label}，无法执行新任务`, 409)
  }
  if (projectId === null) {
    if (!subbot.personalScope) {
      fail(`小毛球「${subbot.displayName}」未获准在个人范围运行`, 403)
    }
  } else {
    if (!subbot.projectIds.includes(projectId)) {
      fail(`小毛球「${subbot.displayName}」未获准访问该项目`, 403)
    }
  }
  return subbot
}

export function createSubbot(
  db: DatabaseSync,
  dir: string,
  b: any,
  opts: { actor?: 'owner' | 'main_bot'; sourceMessageId?: string | null; plugins?: PluginHost } = {}
): SubbotRecord {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('小毛球配置须为对象')
  const actor = opts.actor ?? 'owner'
  const displayName = required(b.displayName ?? b.name, '小毛球名称').slice(0, 80)
  const rolePrompt = typeof b.rolePrompt === 'string'
    ? b.rolePrompt.trim().slice(0, 8000)
    : typeof b.description === 'string'
      ? b.description.trim().slice(0, 8000)
      : ''
  const lifecyclePolicy: SubbotLifecyclePolicy = b.lifecyclePolicy === 'ephemeral' ? 'ephemeral' : 'persistent'
  const modelMode: SubbotModelMode = b.modelMode === 'explicit' ? 'explicit' : 'inherit'
  let modelId: string | null = null
  if (modelMode === 'explicit') {
    modelId = required(b.modelId, '显式模型 ID').slice(0, 128)
    const resolved = resolveSubbotModel(dir, { modelMode, modelId }, opts.plugins)
    if (!resolved.available) fail(`指定模型不可用：${resolved.reason ?? modelId}`, 409)
  } else if (b.modelId != null && b.modelId !== '') {
    fail('继承毛球模型模式不需要指定 modelId', 400)
  }

  const projectIds = normalizeProjectIds(db, b.projectIds, [])
  const personalScope = b.personalScope === undefined ? (projectIds.length === 0) : Boolean(b.personalScope)
  if (!personalScope && projectIds.length === 0) {
    fail('小毛球至少须授权个人范围或一个明确项目', 400)
  }
  const permissions = normalizePermissions(db, dir, b.permissions, defaultSubbotPermissions(), actor)

  const subbotId = 'sub-' + id().replaceAll('-', '').slice(0, 16)
  const ts = now()

  return inTransaction(db, () => {
    syncSubbotInstance(db, {
      id: subbotId,
      displayName,
      rolePrompt,
      lifecycleState: 'active',
      projectIds,
      personalScope
    })
    db.prepare(`
      INSERT INTO subbots(
        id, displayName, rolePrompt, lifecycleState, lifecyclePolicy, modelMode, modelId,
        permissionsJson, projectIdsJson, personalScope, createdBy, createdByMessageId,
        revision, archivedAt, deletedAt, createdAt, updatedAt
      ) VALUES(?,?,?,'active',?,?,?,?,?,?,?,?,1,NULL,NULL,?,?)
    `).run(
      subbotId,
      displayName,
      rolePrompt,
      lifecyclePolicy,
      modelMode,
      modelId,
      JSON.stringify(permissions),
      JSON.stringify(projectIds),
      Number(personalScope),
      actor,
      opts.sourceMessageId ?? null,
      ts,
      ts
    )
    changed(db, 'subbot', { subbotId, action: 'created', displayName })
    changed(db, 'instance', { instanceId: subbotId })
    return getSubbot(db, dir, subbotId, opts.plugins)
  })
}

export function pauseBoundAutomationsForSubbot(
  db: DatabaseSync,
  subbotId: string,
  reason: string,
  filterProjectIds?: Set<string> | null,
  personalOnly = false
) {
  const ts = now()
  const schedules = db.prepare(`
    SELECT id, projectId, state FROM automation_schedules
    WHERE executorBotId=? AND state='active'
  `).all(subbotId) as any[]
  const pausedSchedules: string[] = []
  for (const s of schedules) {
    if (personalOnly && s.projectId != null) continue
    if (!personalOnly && filterProjectIds && (!s.projectId || !filterProjectIds.has(String(s.projectId)))) continue
    db.prepare(`
      UPDATE automation_schedules
      SET state='paused', lastError=?, revision=revision+1, updatedAt=?
      WHERE id=? AND state='active'
    `).run(reason, ts, s.id)
    db.prepare(`
      UPDATE chat_jobs SET status='cancelled', operation=NULL
      WHERE kind='automation_turn' AND status='queued'
        AND json_extract(payload,'$.scheduleId')=?
    `).run(s.id)
    const unstartedOccs = db.prepare(`
      SELECT id FROM automation_occurrences WHERE scheduleId=? AND status='queued' AND startedAt IS NULL
    `).all(s.id) as { id: string }[]
    for (const occ of unstartedOccs) releaseClaimedInboxEvents(db, occ.id)
    db.prepare(`
      UPDATE automation_occurrences SET status='cancelled', finishedAt=?, error=?
      WHERE scheduleId=? AND status='queued' AND startedAt IS NULL
    `).run(ts, reason, s.id)
    pausedSchedules.push(String(s.id))
    changed(db, 'automation', { scheduleId: s.id, action: 'paused', reason })
  }

  const goals = db.prepare(`
    SELECT id, projectId, status FROM goals
    WHERE executorBotId=? AND status IN ('ready','running','waiting_dependency','waiting_schedule','waiting_approval')
  `).all(subbotId) as any[]
  const pausedGoals: string[] = []
  for (const g of goals) {
    if (personalOnly && g.projectId != null) continue
    if (!personalOnly && filterProjectIds && (!g.projectId || !filterProjectIds.has(String(g.projectId)))) continue
    db.prepare(`
      UPDATE goals
      SET status='paused', pauseReason=?, nextWakeAt=NULL, revision=revision+1, updatedAt=?
      WHERE id=?
    `).run(reason, ts, g.id)
    const unstartedIters = db.prepare(`
      SELECT id FROM goal_iterations WHERE goalId=? AND status='queued' AND startedAt IS NULL
    `).all(g.id) as { id: string }[]
    for (const iter of unstartedIters) releaseClaimedInboxEvents(db, iter.id)
    db.prepare(`
      UPDATE chat_jobs SET status='cancelled', operation=NULL
      WHERE kind='goal_turn' AND status='queued'
        AND json_extract(payload,'$.goalId')=?
    `).run(g.id)
    db.prepare(`
      UPDATE goal_iterations SET status='cancelled', finishedAt=?, error=?
      WHERE goalId=? AND status='queued' AND startedAt IS NULL
    `).run(ts, reason, g.id)
    pausedGoals.push(String(g.id))
    changed(db, 'goal', { goalId: g.id, action: 'paused', reason })
  }
  return { pausedSchedules, pausedGoals }
}

export function updateSubbot(
  db: DatabaseSync,
  dir: string,
  subbotId: string,
  b: any,
  opts: { actor?: 'owner' | 'main_bot'; plugins?: PluginHost } = {}
): SubbotRecord {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('更新配置须为对象')
  const actor = opts.actor ?? 'owner'
  return inTransaction(db, () => {
    const current = getSubbot(db, dir, subbotId, opts.plugins)
    if (current.lifecycleState === 'deleted') fail('已删除的小毛球无法修改', 410)
    if (b.expectedRevision !== undefined && Number(b.expectedRevision) !== current.revision) {
      throw Object.assign(new Error('小毛球配置版本已变化，请刷新后再修改'), { status: 409, current })
    }
    const displayName = b.displayName !== undefined
      ? required(b.displayName, '小毛球名称').slice(0, 80)
      : b.name !== undefined
        ? required(b.name, '小毛球名称').slice(0, 80)
        : current.displayName
    const rolePrompt = b.rolePrompt !== undefined
      ? (typeof b.rolePrompt === 'string' ? b.rolePrompt.trim().slice(0, 8000) : fail('职责说明须为文本'))
      : b.description !== undefined
        ? (typeof b.description === 'string' ? b.description.trim().slice(0, 8000) : fail('职责说明须为文本'))
        : current.rolePrompt
    const lifecyclePolicy: SubbotLifecyclePolicy = b.lifecyclePolicy !== undefined
      ? (['persistent', 'ephemeral'].includes(String(b.lifecyclePolicy)) ? b.lifecyclePolicy : fail('生命周期策略须为 persistent 或 ephemeral'))
      : current.lifecyclePolicy
    const modelMode: SubbotModelMode = b.modelMode !== undefined
      ? (['inherit', 'explicit'].includes(String(b.modelMode)) ? b.modelMode : fail('模型模式须为 inherit 或 explicit'))
      : current.modelMode
    let modelId = modelMode === 'inherit'
      ? null
      : b.modelId !== undefined
        ? required(b.modelId, '显式模型 ID').slice(0, 128)
        : current.modelId
    if (modelMode === 'explicit') {
      if (!modelId) fail('显式模型模式须指定 modelId')
      const resolved = resolveSubbotModel(dir, { modelMode, modelId }, opts.plugins)
      if (!resolved.available) fail(`指定模型不可用：${resolved.reason ?? modelId}`, 409)
    }

    const projectIds = normalizeProjectIds(db, b.projectIds, current.projectIds)
    const personalScope = b.personalScope !== undefined
      ? (typeof b.personalScope === 'boolean' ? b.personalScope : fail('personalScope 须为布尔值'))
      : current.personalScope
    if (!personalScope && projectIds.length === 0) {
      fail('小毛球至少须授权个人范围或一个明确项目', 400)
    }
    const permissions = normalizePermissions(db, dir, b.permissions, current.permissions, actor)
    const ts = now()

    db.prepare(`
      UPDATE subbots
      SET displayName=?, rolePrompt=?, lifecyclePolicy=?, modelMode=?, modelId=?,
          permissionsJson=?, projectIdsJson=?, personalScope=?, revision=revision+1, updatedAt=?
      WHERE id=?
    `).run(
      displayName,
      rolePrompt,
      lifecyclePolicy,
      modelMode,
      modelId,
      JSON.stringify(permissions),
      JSON.stringify(projectIds),
      Number(personalScope),
      ts,
      subbotId
    )

    syncSubbotInstance(db, {
      id: subbotId,
      displayName,
      rolePrompt,
      lifecycleState: current.lifecycleState,
      projectIds,
      personalScope
    })

    // Pause bound automations/goals if a project was unbound
    const removedProjects = new Set(current.projectIds.filter(pid => !projectIds.includes(pid)))
    if (removedProjects.size > 0) {
      pauseBoundAutomationsForSubbot(db, subbotId, '小毛球已解除该项目授权，关联自动任务已暂停', removedProjects)
    }
    // If personalScope was revoked, pause personal schedules/goals and settle queued runs/inbox events consistently
    if (current.personalScope && !personalScope) {
      pauseBoundAutomationsForSubbot(db, subbotId, '小毛球已关闭个人范围授权，关联个人自动任务已暂停', null, true)
    }

    changed(db, 'subbot', { subbotId, action: 'updated', displayName })
    changed(db, 'instance', { instanceId: subbotId })
    return getSubbot(db, dir, subbotId, opts.plugins)
  })
}

export function subbotImpact(db: DatabaseSync, subbotId: string) {
  const row = must(db, 'SELECT * FROM subbots WHERE id=?', subbotId)
  const subbot = hydrateSubbot(row)
  const activeTasks = db.prepare(`
    SELECT id, goal, status, projectId FROM tasks
    WHERE instanceId=? AND status NOT IN ('completed','failed','cancelled','blocked')
  `).all(subbotId)
  const activeRuns = db.prepare(`
    SELECT id, taskId, threadId, status FROM runs
    WHERE instanceId=? AND status NOT IN ('completed','failed','cancelled','blocked')
  `).all(subbotId)
  const activeJobs = db.prepare(`
    SELECT j.id, j.threadId, j.status, j.kind FROM chat_jobs j
    JOIN threads t ON t.id=j.threadId
    WHERE t.instanceId=? AND j.status IN ('queued','working','awaiting_approval','budget_paused')
  `).all(subbotId)
  const teams = db.prepare(`
    SELECT t.id, t.name, t.projectId, t.status, m.role
    FROM bot_team_members m JOIN bot_teams t ON t.id=m.teamId
    WHERE m.botId=? AND t.status<>'archived'
  `).all(subbotId)
  const schedules = db.prepare(`
    SELECT id, name, state, projectId FROM automation_schedules
    WHERE executorBotId=? AND state NOT IN ('completed','cancelled')
  `).all(subbotId)
  const goals = db.prepare(`
    SELECT id, title, status, projectId FROM goals
    WHERE executorBotId=? AND status NOT IN ('completed','cancelled','failed')
  `).all(subbotId)
  const threadCount = Number(one(db, "SELECT count(*) AS n FROM threads WHERE instanceId=? AND state<>'purged'", subbotId)?.n ?? 0)
  const memoryCount = Number(one(db, 'SELECT count(*) AS n FROM bot_memories WHERE botId=? AND forgotten=0', subbotId)?.n ?? 0)
  const deliverableCount = Number(one(db, 'SELECT count(*) AS n FROM deliverables WHERE botId=?', subbotId)?.n ?? 0)
  const hasBlockingRuns = activeRuns.length > 0 || activeJobs.length > 0
  return {
    subbotId,
    displayName: subbot.displayName,
    lifecycleState: subbot.lifecycleState,
    activeTasks,
    activeRuns,
    activeJobs,
    teams,
    schedules,
    goals,
    threadCount,
    memoryCount,
    deliverableCount,
    canDelete: subbot.lifecycleState === 'archived' && !hasBlockingRuns,
    canPurgeData: ['archived', 'deleted'].includes(subbot.lifecycleState) && !hasBlockingRuns,
    note: '归档会阻止新任务并暂停关联自动计划与目标；删除实例前须先归档，且默认保留独立交付物、项目资料、任务来源与审计引用。清除私有记忆或归档会话是独立操作。'
  }
}

export function archiveCompletedEphemeralSubbots(db: DatabaseSync, dir: string, plugins?: PluginHost) {
  return inTransaction(db, () => {
    const ready = db.prepare(`SELECT s.id FROM subbots s
      WHERE s.lifecyclePolicy='ephemeral' AND s.lifecycleState='active'
      AND EXISTS(SELECT 1 FROM tasks t JOIN messages m ON m.taskId=t.id AND m.threadId=t.workThreadId
        WHERE t.instanceId=s.id AND t.status IN ('completed','verified') AND m.createdAt>=s.updatedAt
        AND ((m.role='assistant' AND m.kind='message') OR m.kind='review'))
      AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.instanceId=s.id AND t.status NOT IN ('completed','verified','cancelled'))
      AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.instanceId=s.id AND r.status NOT IN ('completed','failed','blocked','cancelled'))
      AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.instanceId=s.id AND c.status IN ('queued','sent','received','waiting','held','uncertain','waiting_dep'))
      AND NOT EXISTS(SELECT 1 FROM chat_jobs j JOIN threads t ON t.id=j.threadId WHERE t.instanceId=s.id
        AND j.status IN ('queued','working','awaiting_approval','budget_paused'))
      AND NOT EXISTS(SELECT 1 FROM chat_jobs j JOIN messages m ON m.id=j.messageId JOIN tasks t ON t.id=m.taskId
        WHERE t.instanceId=s.id AND j.kind='coordination' AND j.status IN ('queued','working'))
      AND NOT EXISTS(SELECT 1 FROM chat_jobs j JOIN bot_messages m ON m.id=j.messageId WHERE j.kind='bot_delivery' AND j.status='queued'
        AND m.recipientBotId=s.id)
      AND NOT EXISTS(SELECT 1 FROM bot_messages b WHERE b.senderBotId=s.id AND b.kind IN ('question','blocked')
        AND (b.dedupKey IS NULL OR b.dedupKey NOT LIKE 'task-event:%') AND b.createdAt>=s.updatedAt
        AND NOT EXISTS(SELECT 1 FROM bot_messages answer WHERE answer.replyTo=b.id AND answer.kind='reply'))
      AND NOT EXISTS(SELECT 1 FROM automation_schedules a WHERE a.executorBotId=s.id AND a.state NOT IN ('completed','cancelled'))
      AND NOT EXISTS(SELECT 1 FROM goals g WHERE g.executorBotId=s.id AND g.status NOT IN ('completed','cancelled','failed'))`).all()
    for (const row of ready) subbotLifecycle(db, dir, String(row.id), { action: 'archive' }, { plugins })
    return ready.map(row => String(row.id))
  })
}

export function subbotLifecycle(
  db: DatabaseSync,
  dir: string,
  subbotId: string,
  b: any,
  opts: { actor?: 'owner' | 'main_bot'; plugins?: PluginHost } = {}
) {
  const action = required(b?.action, 'action')
  const actor = opts.actor ?? 'owner'
  return inTransaction(db, () => {
    const current = getSubbot(db, dir, subbotId, opts.plugins)
    if (b.expectedRevision !== undefined && Number(b.expectedRevision) !== current.revision) {
      throw Object.assign(new Error('小毛球版本已变化，请刷新后重试'), { status: 409, current })
    }
    const ts = now()

    if (action === 'pause') {
      if (current.lifecycleState !== 'active') fail('仅活跃状态的小毛球可以暂停', 409)
      db.prepare("UPDATE subbots SET lifecycleState='paused', revision=revision+1, updatedAt=? WHERE id=?").run(ts, subbotId)
      syncSubbotInstance(db, { ...current, lifecycleState: 'paused' })
      // Cancel queued unstarted subbot jobs; running jobs will abort via revalidate()
      const cancelledJobs = db.prepare(`
        UPDATE chat_jobs SET status='cancelled', operation=NULL
        WHERE status='queued' AND kind IN ('subbot_turn','automation_turn','goal_turn')
          AND threadId IN (SELECT id FROM threads WHERE instanceId=?)
        RETURNING id
      `).all(subbotId).map((r: any) => Number(r.id))
      const affected = pauseBoundAutomationsForSubbot(db, subbotId, `小毛球「${current.displayName}」已暂停`)
      changed(db, 'subbot', { subbotId, action: 'paused' })
      changed(db, 'instance', { instanceId: subbotId })
      return { subbot: getSubbot(db, dir, subbotId, opts.plugins), ...affected, cancelledJobs }
    }

    if (action === 'resume') {
      if (current.lifecycleState !== 'paused') fail('仅已暂停的小毛球可以恢复', 409)
      db.prepare("UPDATE subbots SET lifecycleState='active', revision=revision+1, updatedAt=? WHERE id=?").run(ts, subbotId)
      syncSubbotInstance(db, { ...current, lifecycleState: 'active' })
      changed(db, 'subbot', { subbotId, action: 'resumed' })
      changed(db, 'instance', { instanceId: subbotId })
      return {
        subbot: getSubbot(db, dir, subbotId, opts.plugins),
        note: '小毛球已恢复活跃。历史暂停的自动计划与任务不会自动重启，请按需手动恢复。'
      }
    }

    if (action === 'archive') {
      if (!['active', 'paused'].includes(current.lifecycleState)) fail('小毛球已归档或已删除', 409)
      db.prepare("UPDATE subbots SET lifecycleState='archived', archivedAt=?, revision=revision+1, updatedAt=? WHERE id=?")
        .run(ts, ts, subbotId)
      syncSubbotInstance(db, { ...current, lifecycleState: 'archived' })
      // Safely handle queued commands & jobs
      const cancelledJobs = db.prepare(`
        UPDATE chat_jobs SET status='cancelled', operation=NULL
        WHERE status IN ('queued','awaiting_approval','budget_paused')
          AND threadId IN (SELECT id FROM threads WHERE instanceId=?)
        RETURNING id
      `).all(subbotId).map((r: any) => Number(r.id))
      db.prepare(`
        UPDATE commands SET status='withdrawn', detail='小毛球已归档'
        WHERE instanceId=? AND status IN ('queued','waiting')
      `).run(subbotId)
      db.prepare(`
        UPDATE runs SET status='cancelled'
        WHERE instanceId=? AND status='queued'
      `).run(subbotId)
      const cancelledTasks = db.prepare(`
        UPDATE tasks SET status='cancelled'
        WHERE instanceId=? AND status IN ('queued','waiting_dependency')
        RETURNING id
      `).all(subbotId).map((r: any) => String(r.id))
      if (cancelledTasks.length && one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_dependencies'")) {
        const depQueue = [...cancelledTasks]
        while (depQueue.length) {
          const upId = depQueue.shift()!
          const deps = db.prepare(`
            SELECT t.id, t.workThreadId FROM task_dependencies d JOIN tasks t ON t.id=d.taskId
            WHERE d.dependsOnTaskId=? AND t.status='waiting_dependency'
          `).all(upId) as any[]
          for (const dep of deps) {
            db.prepare("UPDATE tasks SET status='blocked' WHERE id=? AND status='waiting_dependency'").run(dep.id)
            db.prepare("UPDATE runs SET status='blocked' WHERE taskId=? AND status='queued'").run(dep.id)
            db.prepare("UPDATE commands SET status='held', detail=? WHERE taskId=? AND status='waiting_dep'")
              .run(`前置依赖任务 ${upId} 变为 cancelled`, dep.id)
            changed(db, 'run', { taskId: dep.id, threadId: dep.workThreadId, status: 'blocked' })
            depQueue.push(String(dep.id))
          }
        }
      }
      const affected = pauseBoundAutomationsForSubbot(db, subbotId, `小毛球「${current.displayName}」已归档`)
      changed(db, 'subbot', { subbotId, action: 'archived' })
      changed(db, 'instance', { instanceId: subbotId })
      return { subbot: getSubbot(db, dir, subbotId, opts.plugins), ...affected, cancelledJobs }
    }

    if (action === 'restore') {
      if (current.lifecycleState !== 'archived') fail('仅已归档的小毛球可以恢复', 409)
      db.prepare("UPDATE subbots SET lifecycleState='active', archivedAt=NULL, revision=revision+1, updatedAt=? WHERE id=?")
        .run(ts, subbotId)
      syncSubbotInstance(db, { ...current, lifecycleState: 'active' })
      changed(db, 'subbot', { subbotId, action: 'restored' })
      changed(db, 'instance', { instanceId: subbotId })
      return {
        subbot: getSubbot(db, dir, subbotId, opts.plugins),
        note: '小毛球已从归档恢复。此前暂停的旧任务与自动计划不会自动重启。'
      }
    }

    if (action === 'delete') {
      if (current.lifecycleState !== 'archived') fail('删除小毛球实例前须先归档', 409)
      if (b.confirm !== true) fail('删除已归档小毛球须明确确认（confirm: true）', 409)
      const impact = subbotImpact(db, subbotId)
      if (!impact.canDelete) fail('该小毛球尚有未结束或待核对的运行，暂不能删除', 409)
      // Remove active team memberships & deactivate bound roles while preserving shared project assets, deliverables & history
      db.prepare('DELETE FROM bot_team_members WHERE botId=?').run(subbotId)
      if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='subbot_roles'")) {
        db.prepare("UPDATE subbot_roles SET details=json_set(details,'$.active',json('false')), updatedAt=? WHERE botId=?").run(ts, subbotId)
      }
      db.prepare("UPDATE subbots SET lifecycleState='deleted', deletedAt=?, revision=revision+1, updatedAt=? WHERE id=?")
        .run(ts, ts, subbotId)
      syncSubbotInstance(db, { ...current, lifecycleState: 'deleted' })
      changed(db, 'subbot', { subbotId, action: 'deleted' })
      changed(db, 'instance', { instanceId: subbotId })
      return {
        subbot: getSubbot(db, dir, subbotId, opts.plugins),
        preserved: {
          deliverables: impact.deliverableCount,
          threads: impact.threadCount,
          memories: impact.memoryCount
        },
        note: '已删除小毛球实例并保留历史任务/运行/交付来源引用；ID 不会复用。'
      }
    }

    if (action === 'purge_data') {
      if (actor !== 'owner') fail('永久清除小毛球会话或私有记忆仅限本机所有者明确操作', 403)
      if (b.confirm !== true) fail('永久清除小毛球历史资料须明确确认（confirm: true）', 409)
      const impact = subbotImpact(db, subbotId)
      if (!impact.canPurgeData) fail('仅已归档或已删除且无活跃运行的小毛球可清理历史数据', 409)
      const purgeThreads = b.purgeThreads === true
      const purgeMemories = b.purgeMemories === true
      if (!purgeThreads && !purgeMemories) fail('请明确指定要清理的目标（purgeThreads 或 purgeMemories）', 400)
      let purgedThreads = 0
      let purgedMemories = 0
      let purgedPrivateExperiences = 0
      if (purgeMemories) {
        const res = db.prepare('DELETE FROM bot_memories WHERE botId=?').run(subbotId)
        purgedMemories = Number(res.changes)
        // Only delete bot-private experiences; shared project/global experiences (botId IS NULL) are always preserved!
        if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='experience_records'")) {
          const expRes = db.prepare('DELETE FROM experience_records WHERE botId=?').run(subbotId)
          purgedPrivateExperiences = Number(expRes.changes)
        }
      }
      if (purgeThreads) {
        const threadIds = db.prepare("SELECT id FROM threads WHERE instanceId=? AND state<>'purged'").all(subbotId).map((r: any) => String(r.id))
        for (const tid of threadIds) {
          invalidateThreadDerivedContext(db, tid)
          db.prepare('DELETE FROM context_runs WHERE threadId=?').run(tid)
          db.prepare('DELETE FROM thread_summaries WHERE threadId=?').run(tid)
          db.prepare("DELETE FROM memory_candidates WHERE threadId=? AND status='pending'").run(tid)
          db.prepare("UPDATE messages SET kind='deleted_message', text='', refs='[]', data='{}' WHERE threadId=?").run(tid)
          db.prepare("UPDATE threads SET state='purged', title='已清理会话', contextRevision=contextRevision+1 WHERE id=?").run(tid)
          purgedThreads++
        }
      }
      changed(db, 'subbot', { subbotId, action: 'purged_data', purgedThreads, purgedMemories, purgedPrivateExperiences })
      return { subbotId, purgedThreads, purgedMemories, purgedPrivateExperiences, deliverablesPreserved: impact.deliverableCount }
    }

    fail('不支持的小毛球生命周期操作：' + action)
  })
}

export function onModelConfigChangedForSubbots(db: DatabaseSync, dir: string, plugins?: PluginHost) {
  const active = listSubbots(db, dir, { plugins }).filter(s => s.lifecycleState === 'active')
  for (const sub of active) {
    if (sub.resolvedModel && !sub.resolvedModel.available) {
      pauseBoundAutomationsForSubbot(db, sub.id, `小毛球「${sub.displayName}」绑定的模型不可用：${sub.resolvedModel.reason ?? '已停用或删除'}`)
    }
  }
}
