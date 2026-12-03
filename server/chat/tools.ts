import { fail, one, required } from '../db/index.ts'
import type { ChatToolDefinition } from './provider.ts'
import { parseTool, toolEntry, type RegisteredTool } from '../plugins/registry.ts'
import { routingBots } from '../tasks/bots.ts'
import { checkMainBotSubbotAuthorization, forbiddenSubbotTools } from '../subbots/index.ts'
import {
  chatPolicy, define, effectiveRoots, isSubbot, projectRouteTools,
  routineWrite, saveChatPolicy, scopeId,
  type Core, type DesktopBridge, type Policy, type Tool, type ToolServices
} from './tools/shared.ts'
import { botsTasksTools } from './tools/bots-tasks.ts'
import { historyThreadsTools } from './tools/history-threads.ts'
import { homeMemoryTools } from './tools/home-memory.ts'
import { filesDataTools } from './tools/files-data.ts'
import { automationGoalsTools } from './tools/automation-goals.ts'
import { pluginsSkillsTools } from './tools/plugins-skills.ts'
import { workbenchTools } from './tools/workbench.ts'
import { subbotsTeamsTools } from './tools/subbots-teams.ts'

export { chatPolicy, saveChatPolicy, type Core, type DesktopBridge, type ToolServices }

const discoveryTools: Tool[] = [
  define('tool_catalog_search', '搜索当前主体已获授权且可用的工具目录（不会暴露未授权工具或插件）。', { query: 'string', limit: 'integer' }, [], {
    public: true, allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system', execute: (c, a) => {
      const q = String(a.query ?? '').trim().toLowerCase()
      const limit = Math.max(1, Math.min(40, typeof a.limit === 'number' ? a.limit : 20))
      const all = toolsFor(c)
      const matched = q ? all.filter(t => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : all
      return { totalAuthorized: all.length, items: matched.slice(0, limit).map(({ name, description }) => ({ name, description })) }
    }
  }),
  define('tool_schema_read', '按需读取一个已授权工具的完整参数 Schema 以便调用。', { name: 'string' }, ['name'], {
    public: true, allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system', execute: (c, a) => {
      const name = required(a.name, '工具名称')
      const entry = builtin.get(name) ?? c.plugins?.tools.get(name)
      if (!entry || !available(c, entry)) fail('该工具不存在或不在当前授权范围内', 403)
      c.discoveredTools?.add(name)
      return { name: entry.name, description: entry.description, parameters: entry.parameters }
    }
  })
]

const tools: Tool[] = [
  ...botsTasksTools,
  ...historyThreadsTools,
  ...homeMemoryTools,
  ...filesDataTools,
  ...automationGoalsTools,
  ...pluginsSkillsTools,
  ...workbenchTools,
  ...discoveryTools,
  ...subbotsTeamsTools
]

function subbotLiveAuthorized(c: Core, strict = false): boolean {
  if (c.principal?.executorKind !== 'subbot' || !c.principal.subbotPermissions) return false
  const row = one(c.db, 'SELECT lifecycleState,revision,projectIdsJson,personalScope FROM subbots WHERE id=?', c.principal.executorId) as any
  if (!row || row.lifecycleState !== 'active') {
    if (strict) fail('小毛球已暂停、归档或删除，已拒绝工具调用', 403)
    return false
  }
  if (c.principal.subbotRevision !== undefined && Number(row.revision) !== c.principal.subbotRevision) {
    if (strict) fail('小毛球权限或配置已在途中变化，已立即拦截后续工具访问', 409)
    return false
  }
  const projectId = scopeId(c)
  if (c.principal.projectId !== projectId || c.thread.instanceId !== undefined && c.thread.instanceId !== c.principal.executorId) {
    if (strict) fail('小毛球执行主体与话题范围不一致', 403)
    return false
  }
  if (projectId === null) {
    if (!row.personalScope) {
      if (strict) fail('小毛球未获准在个人范围访问', 403)
      return false
    }
  } else {
    let pids: string[] = []
    try { pids = JSON.parse(String(row.projectIdsJson || '[]')) } catch {}
    if (!pids.includes(projectId)) {
      if (strict) fail('小毛球未获准访问该项目', 403)
      return false
    }
  }
  return true
}

function subbotEntryAuthorized(c: Core, entry: RegisteredTool<Core>): boolean {
  const perms = c.principal?.subbotPermissions
  if (!perms || forbiddenSubbotTools.has(entry.name)) return false
  if (c.principal?.allowedToolsOverride && !c.principal.allowedToolsOverride.has(entry.name)) return false
  const pluginId = (entry as RegisteredTool<Core> & { pluginId?: string }).pluginId
  if (pluginId) return perms.allowedPlugins.includes(pluginId)
  return perms.allowedTools.includes(entry.name)
}

function enabled(c: Core, t: Tool, policy: Policy) {
  const roots = t.file ? effectiveRoots(c, t.file) : null
  return (!t.group || policy[t.group]) && (!t.project || c.thread.projectId) && (!t.creator || policy.pluginCreator && c.actor === 'user') &&
    (!c.model || !c.thread.projectId || c.model.shareProject || t.public) &&
    (!t.file || (!c.model || c.model.shareAttachments) && (roots?.length ?? 0) > 0) &&
    (!c.model || c.thread.projectId || c.model.sharePersonal || Boolean(t.file) || t.public) && t.allowed?.(c) !== false
}

const builtin = new Map<string, RegisteredTool<Core>>(
  tools.map(tool => [tool.name, toolEntry({ ...tool, allowed: (c: Core) => enabled(c, tool, chatPolicy(c.dir)) })])
)

const coordinationTools = new Set(['task_progress', 'task_communications', 'task_check_delivery', 'task_coordination_status', 'utility_calculate', 'utility_clock'])

const available = (c: Core, entry: RegisteredTool<Core>): boolean => {
  if (isSubbot(c)) {
    if (c.actor === 'system' && c.principal?.backgroundAuth) {
      if (c.principal.allowedToolsOverride && !c.principal.allowedToolsOverride.has(entry.name)) return false
      return subbotLiveAuthorized(c, false) && subbotEntryAuthorized(c, entry) && entry.allowed?.(c) !== false
    }
    return subbotLiveAuthorized(c, false) && subbotEntryAuthorized(c, entry) && entry.allowed?.(c) !== false
  }
  if (c.actor === 'system' && c.principal?.backgroundAuth) {
    if (!c.principal.allowedToolsOverride || !c.principal.allowedToolsOverride.has(entry.name)) return false
    return entry.allowed?.(c) !== false
  }
  return (c.actor === 'user' || !!c.coordination && coordinationTools.has(entry.name)) && entry.allowed?.(c) !== false
}

export function toolsFor(c: Core): ChatToolDefinition[] {
  return [...builtin.values(), ...(c.plugins?.tools.values() ?? [])]
    .filter(t => available(c, t))
    .map(({ name, description, parameters }) => ({ name, description, parameters }))
}

const coreDiscoveryToolNames = new Set([
  'tool_catalog_search', 'tool_schema_read', 'utility_clock', 'utility_calculate',
  'bot_memory_manage', 'project_spec_manage', 'bot_message_send', 'bot_messages_list',
  'task_list', 'task_progress', 'task_delegate', 'task_control', 'subbot_manage', 'team_manage',
  'supervision_overview', 'home_search', 'home_get', 'home_collection_entries', 'home_dynamic_space_setup',
  'project_work_context', 'automation_manage', 'goal_manage', 'experience_manage', 'deliverable_create', 'deliverable_verify', 'document_read',
  'agent_model_manage'
])

export function selectActiveTools(c: Core, maxDirect = 28): ChatToolDefinition[] {
  const all = toolsFor(c)
  if (all.length <= maxDirect) return all
  const selected = all.filter(
    t => coreDiscoveryToolNames.has(t.name) || c.discoveredTools?.has(t.name) || c.plugins?.tools.has(t.name)
  )
  for (const t of all) {
    if (selected.length >= maxDirect) break
    if (!selected.some(x => x.name === t.name)) selected.push(t)
  }
  return selected
}

const subbotDirectGrantedTools = new Set([
  'local_files_write', 'local_files_edit', 'home_record_save', 'home_record_update',
  'home_collection_entries', 'task_delegate', 'task_control', 'deliverable_create', 'deliverable_update'
])

export function toolCall(c: Core, name: string, raw: string, pluginAuthorization?: { digest: string; trustCode: boolean; allowNetwork: boolean; pluginRevision?: number }) {
  if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') subbotLiveAuthorized(c, true)
  const entry = builtin.get(name) ?? c.plugins?.tools.get(name)
  if (!entry || !available(c, entry)) fail('当前未授权该工具或资料范围', 403)
  const args = parseTool(entry, raw)
  if (projectRouteTools.has(name) && args.projectId != null) {
    const projectId = required(args.projectId, '项目 ID')
    // A background turn may never upgrade its durable scope by routing through
    // a project.  User-initiated chat has no background scope and keeps its
    // existing routing behaviour.
    if (c.backgroundProjectId !== undefined && projectId !== c.backgroundProjectId) {
      fail('后台任务不能切换项目范围', 403)
    }
    // Repeating the current project keeps the existing execution principal and scope.
    if (c.actor !== 'user' && projectId !== scopeId(c) || c.model && !c.model.shareProject || c.thread.projectId && c.thread.projectId !== projectId) {
      fail('当前模型或会话未获准路由到该项目', 403)
    }
    if (!one(c.db, 'SELECT 1 FROM projects WHERE id=?', projectId)) fail('路由项目不存在', 404)
    if (!c.thread.projectId) {
      let routed = routingBots(c.db, projectId, c.dir, c.plugins)
      if (c.backgroundAllowedInstanceIds) {
        routed = routed.filter(instance => c.backgroundAllowedInstanceIds!.has(String(instance.id)))
      }
      c = { ...c, thread: { ...c.thread, projectId }, allowedInstances: routed, materials: [], attachmentIds: [] }
    }
  }
  let needsConfirmation = typeof entry.confirm === 'function' ? entry.confirm(args) : entry.confirm === true
  // Pre-authorized Maoqiu subbot/team management skips per-call confirmation within bounds
  if (c.actor === 'user' && needsConfirmation && (name === 'subbot_manage' || name === 'team_manage')) {
    const act = name === 'team_manage' ? 'team' : String(args.action)
    if (['create', 'update', 'pause', 'resume', 'archive', 'restore', 'delete', 'team'].includes(act)) {
      const effectiveProjectIds = name === 'subbot_manage' && act === 'create' && args.projectIds === undefined && c.thread.projectId
        ? [c.thread.projectId]
        : args.projectIds
      const auth = checkMainBotSubbotAuthorization(c.db, c.dir, act as any, {
        ...args,
        projectId: args.projectId ?? c.thread.projectId,
        ...(effectiveProjectIds !== undefined ? { projectIds: effectiveProjectIds } : {})
      })
      if (auth.preAuthorized) needsConfirmation = false
    }
  }
  let confirm = needsConfirmation && !routineWrite(c, name, args)
  if (c.actor === 'subbot') {
    if (confirm && subbotDirectGrantedTools.has(name)) {
      confirm = false
    } else if (confirm && c.principal?.instructionOrigin !== 'user_direct') {
      fail('这项操作超出小毛球自主授权范围，须由所有者或毛球明确确认', 403)
    }
  } else if (c.actor === 'system' && c.principal?.backgroundAuth) {
    const bg = c.principal.backgroundAuth
    if (name === 'home_collection_entries' && bg.spaceDelivery && ['create', 'update', 'upsert'].includes(String(args.action))) {
      confirm = false
    } else if (name === 'task_delegate' && bg.allowDelegate) {
      confirm = false
    } else if (bg.sourceKind === 'goal' && ['task_delegate', 'task_control', 'home_record_save', 'bot_message_send', 'document_convert'].includes(name)) {
      confirm = false
    }
  } else if (c.actor === 'system' && c.principal?.executorKind === 'subbot') {
    // Allow background system turns executed by a subbot to inspect confirm and apply their explicit allowlist without spoofing actor='user'.
  } else if (confirm && c.actor !== 'user') {
    fail('这项操作须由真实用户发起并确认', 403)
  }
  const risk = (entry as RegisteredTool<Core> & { risk?: string }).risk
  const retrySafe = risk === 'read' || !needsConfirmation && !routineWrite(c, name, args)
  const authorizedPluginAction = name === 'plugin_activate' || name === 'plugin_switch' && args.action === 'rollback'
  if (pluginAuthorization && (!authorizedPluginAction || pluginAuthorization.digest !== args.digest)) {
    fail('插件授权与待执行版本不匹配', 409)
  }
  return {
    confirm, async: entry.async === true, retrySafe, execute: () => {
      c.signal?.throwIfAborted()
      if (isSubbot(c)) subbotLiveAuthorized(c, true)
      if (!available(c, entry)) fail('当前未授权该工具或资料范围', 403)
      return entry.execute(c, pluginAuthorization
        ? {
            ...args, trustCode: pluginAuthorization.trustCode, allowNetwork: pluginAuthorization.allowNetwork,
            expectedPluginRevision: pluginAuthorization.pluginRevision
          }
        : args)
    }
  }
}
