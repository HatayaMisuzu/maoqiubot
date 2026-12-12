import { fail, one, required } from '../db/primitives.ts'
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
import { workPlanningTools } from './tools/work-planning.ts'
import { roleGrowthTools } from './tools/role-growth.ts'
import { modelEvidenceTools } from './tools/model-evidence.ts'

export { chatPolicy, saveChatPolicy, type Core, type DesktopBridge, type ToolServices }

const TOOL_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['web', 'search', 'internet', 'online', 'url', 'page', 'fetch', 'research', 'http', 'https', '联网', '搜索', '检索', '网页', '调研', '研究', '查询', '查一下', '搜一下', '最新', '官网', '新闻', '链接'],
  ['home', 'project', 'space', 'collection', 'record', 'brief', 'note', '项目', '空间', '集合', '记录', '简报', '笔记', '资料', '页面', '条目'],
  ['subbot', 'bot', 'team', 'agent', 'delegate', 'task', 'supervision', '小毛球', '子bot', '团队', '小组', '委派', '派发', '任务', '监督', '协作'],
  ['goal', 'automation', 'schedule', 'cron', 'timer', 'reminder', 'todo', 'daily', 'calculate', '目标', '计划', '定时', '周期', '提醒', '待办', '每日', '每周', '计算'],
  ['plugin', 'skill', 'mcp', 'extension', 'tool', '插件', '扩展', '技能', '工具', '目录'],
  ['file', 'local_files', 'document', 'doc', 'pdf', 'xlsx', 'docx', 'deliverable', 'report', '文件', '读取', '写入', '编辑', '文档', '交付', '报告', '附件', '.txt', '.md', '.json'],
  ['memory', 'remember', 'forget', 'preference', '记忆', '记住', '忘掉', '遗忘', '偏好'],
  ['model', 'provider', 'policy', 'config', 'workbench', 'context', '模型', '供应商', '权限', '配置', '工作台', '上下文', '诊断']
]

function expandQueryTerms(raw: string): string[] {
  const lowered = raw.trim().toLowerCase()
  if (!lowered) return []
  const base = lowered.split(/[\s,，。；;、/|]+/).filter(Boolean)
  const terms = new Set<string>([lowered, ...base])
  for (const token of [...base, lowered]) {
    for (const part of token.split(/[_-]+/).filter(p => p.length >= 2)) terms.add(part)
    for (const group of TOOL_SYNONYM_GROUPS) {
      if (group.some(word => token.includes(word) || word.includes(token) && token.length >= 2)) {
        for (const word of group) terms.add(word)
      }
    }
  }
  return [...terms]
}

function toolCategoryFor(name: string, pluginId?: string): string {
  if (pluginId) return pluginId.startsWith('mcp-') ? 'mcp' : `plugin:${pluginId}`
  if (name.startsWith('home_') || name.startsWith('memory_') || name.startsWith('project_')) return 'home'
  if (name.startsWith('subbot_') || name.startsWith('team_') || name.startsWith('bot_') || name.startsWith('task_') || name === 'supervision_overview') return 'collaboration'
  if (name.startsWith('goal_') || name.startsWith('automation_') || name.startsWith('utility_')) return 'automation'
  if (name.startsWith('plugin_') || name.startsWith('skill_') || name.startsWith('tool_')) return 'plugins'
  if (name.startsWith('local_files_') || name.startsWith('document_') || name.startsWith('deliverable_') || name === 'data_process') return 'files'
  if (name.startsWith('workbench_') || name.startsWith('agent_model_')) return 'workbench'
  return 'general'
}

function scoreToolMatch(entry: RegisteredTool<Core>, rawQuery: string, expandedTerms: string[]): number {
  if (!rawQuery) return 1
  const name = entry.name.toLowerCase()
  const desc = entry.description.toLowerCase()
  const pluginId = String((entry as RegisteredTool<Core> & { pluginId?: string }).pluginId ?? '').toLowerCase()
  const cat = toolCategoryFor(entry.name, pluginId || undefined).toLowerCase()
  const haystack = `${name} ${pluginId} ${cat} ${desc}`
  let score = 0
  if (name === rawQuery) score += 200
  else if (name.startsWith(rawQuery)) score += 120
  else if (name.includes(rawQuery)) score += 80
  if (pluginId && (pluginId === rawQuery || pluginId.includes(rawQuery))) score += 60
  if (desc.includes(rawQuery)) score += 40
  for (const term of expandedTerms) {
    if (term.length < 2) continue
    if (name.includes(term)) score += 18
    else if (pluginId && pluginId.includes(term)) score += 12
    else if (haystack.includes(term)) score += 6
  }
  return score
}

const discoveryTools: Tool[] = [
  define(
    'tool_catalog_search',
    '按关键词、分类或插件 ID 分页搜索当前主体已获授权且可用的轻量工具目录（支持中英文与同义词，不会暴露未授权工具或插件；命中前几项会自动加入下一轮可直接调用的工具列表，仅当参数缺失或过长时才需再用 tool_schema_read）。',
    { query: 'string', category: 'string', pluginId: 'string', limit: 'integer', offset: 'integer' },
    [],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system',
      execute: (c, a) => {
        const rawQ = String(a.query ?? '').trim().toLowerCase()
        const categoryFilter = typeof a.category === 'string' && a.category.trim() ? a.category.trim().toLowerCase() : null
        const pluginFilter = typeof a.pluginId === 'string' && a.pluginId.trim() ? a.pluginId.trim().toLowerCase() : null
        const limit = Math.max(1, Math.min(40, typeof a.limit === 'number' ? a.limit : 15))
        const offset = Math.max(0, typeof a.offset === 'number' ? a.offset : 0)
        const allEntries = availableEntries(c)
        const pluginIndex = new Map((c.plugins?.list().plugins ?? []).map(p => [p.id, p]))
        const expanded = expandQueryTerms(rawQ)
        const filtered = allEntries
          .filter(entry => {
            const pid = (entry as RegisteredTool<Core> & { pluginId?: string }).pluginId
            if (pluginFilter && String(pid ?? '').toLowerCase() !== pluginFilter) return false
            if (categoryFilter && !toolCategoryFor(entry.name, pid).toLowerCase().includes(categoryFilter)) return false
            return true
          })
          .map(entry => ({ entry, score: scoreToolMatch(entry, rawQ, expanded) }))
          .filter(item => !rawQ || item.score > 0)
          .sort((x, y) => y.score - x.score || x.entry.name.localeCompare(y.entry.name))

        const page = filtered.slice(offset, offset + limit).map(({ entry }) => {
          const ext = entry as RegisteredTool<Core> & { pluginId?: string; risk?: string }
          const pInfo = ext.pluginId ? pluginIndex.get(ext.pluginId) : undefined
          return {
            name: entry.name,
            description: entry.description.slice(0, 180),
            category: toolCategoryFor(entry.name, ext.pluginId),
            ...(ext.pluginId ? { pluginId: ext.pluginId } : {}),
            ...(ext.risk ? { risk: ext.risk } : {}),
            ...(pInfo ? { runtimeState: pInfo.runtimeState } : {}),
            callable: true
          }
        })

        const autoExposeCount = rawQ ? Math.min(4, page.length) : (page.length <= 3 ? page.length : 0)
        const discovered = c.discoveredTools
        const autoExposed: string[] = []
        const enrichedPage = page.map((item, idx) => {
          if (idx >= autoExposeCount) return item
          const entry = filtered[offset + idx]?.entry
          if (!entry) return item
          if (discovered) {
            discovered.delete(entry.name)
            discovered.add(entry.name)
            if (discovered.size > 24) discovered.delete(discovered.values().next().value!)
            autoExposed.push(entry.name)
          }
          return {
            ...item,
            readyToCall: true
          }
        })

        const hints: string[] = []
        if (rawQ && /(web|search|internet|research|联网|搜索|检索|网页)/.test(rawQ)) {
          const wd = c.plugins?.webDiagnostics?.()
          if (wd && !wd.searchReady && wd.searchBlockedReason) {
            hints.push(`Web 能力诊断：${wd.searchBlockedReason}${wd.nextAction ? `；建议：${wd.nextAction}` : ''}`)
          }
        }
        if (autoExposed.length) {
          hints.push(`已自动将匹配工具（${autoExposed.join(', ')}）加入下一轮可直接调用列表，无需重复搜索目录。`)
        }
        if (enrichedPage.length === 0) {
          hints.push('当前查询未匹配到已授权工具；请勿反复换词搜索，可留空 query 浏览一次目录，或直接用现有已授权工具推进。')
        }
        return {
          totalAuthorized: allEntries.length,
          totalMatched: filtered.length,
          offset,
          limit,
          hasMore: offset + enrichedPage.length < filtered.length,
          items: enrichedPage,
          ...(hints.length ? { hints } : {})
        }
      }
    }
  ),
  define('tool_schema_read', '按需读取一个已授权工具的参数 Schema。大型 Schema 按字符分页，使用返回的 nextOffset 继续读取。', { name: 'string', offset: 'integer' }, ['name'], {
    public: true,
    allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system',
    execute: (c, a) => {
      const name = required(a.name, '工具名称')
      const entry = builtin.get(name) ?? c.plugins?.tools.get(name)
      if (!entry || !available(c, entry)) fail('该工具不存在或不在当前授权范围内', 403)
      const discovered = c.discoveredTools
      if (discovered) {
        discovered.delete(name)
        discovered.add(name)
        if (discovered.size > 24) discovered.delete(discovered.values().next().value!)
      }
      const ext = entry as RegisteredTool<Core> & { pluginId?: string; risk?: string }
      const pInfo = ext.pluginId ? c.plugins?.list().plugins.find(p => p.id === ext.pluginId) : undefined
      const schema = JSON.stringify(entry.parameters)
      const pageSize = 8_000
      const offset = Math.max(0, Number(a.offset ?? 0))
      if (offset >= schema.length) fail('Schema 分页偏移超出范围')
      const nextOffset = offset + pageSize < schema.length ? offset + pageSize : null
      return {
        name: entry.name,
        description: entry.description,
        ...(schema.length <= pageSize && offset === 0 ? { parameters: entry.parameters } : {
          schemaJson: schema.slice(offset, offset + pageSize), offset, nextOffset, schemaChars: schema.length
        }),
        ...(ext.pluginId ? { pluginId: ext.pluginId } : {}),
        ...(ext.risk ? { risk: ext.risk } : {}),
        ...(pInfo ? { runtimeState: pInfo.runtimeState } : {})
      }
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
  ...workPlanningTools,
  ...roleGrowthTools,
  ...modelEvidenceTools,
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
  // Enabling a persistent role's growth authorizes only its own bounded asset proposals.
  if (entry.name === 'subbot_role_improve' || entry.name === 'model_hub_record_evidence') return entry.allowed?.(c) !== false
  const pluginId = (entry as RegisteredTool<Core> & { pluginId?: string }).pluginId
  if (pluginId) return perms.allowedPlugins.includes(pluginId)
  return perms.allowedTools.includes(entry.name)
}

function enabled(c: Core, t: Tool, policy: Policy) {
  const roots = t.file ? effectiveRoots(c, t.file) : null
  const projectSatisfied = !t.project || Boolean(c.thread.projectId) || (c.actor === 'user' && projectRouteTools.has(t.name) && (!c.model || c.model.shareProject))
  return (!t.group || policy[t.group]) && projectSatisfied && (!t.creator || policy.pluginCreator && c.actor === 'user') &&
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

function availableEntries(c: Core): RegisteredTool<Core>[] {
  return [...builtin.values(), ...(c.plugins?.tools.values() ?? [])].filter(t => available(c, t))
}

export function toolsFor(c: Core): ChatToolDefinition[] {
  return availableEntries(c).map(({ name, description, parameters }) => ({ name, description, parameters }))
}

const alwaysRequiredEntryTools = new Set(['tool_catalog_search', 'tool_schema_read', 'skill_list', 'skill_read'])

const compactChatCoreTools = new Set([
  'utility_clock', 'utility_calculate', 'home_search', 'home_get', 'task_list', 'subbot_manage', 'workbench_config_get'
])

const projectWorkCoreTools = new Set([
  'utility_clock', 'utility_calculate', 'bot_memory_manage', 'project_spec_manage', 'bot_message_send', 'bot_messages_list',
  'task_list', 'task_progress', 'task_delegate', 'task_control', 'subbot_manage', 'team_manage',
  'supervision_overview', 'home_search', 'home_get', 'home_project_create', 'home_record_save', 'home_collection_entries',
  'home_dynamic_space_setup', 'project_work_context', 'automation_manage', 'goal_manage', 'project_work_stop',
  'deliverable_create', 'deliverable_verify', 'local_files_read'
])

export type ToolSelectionOptions = {
  maxDirect?: number
  maxSchemaChars?: number
  contextWindow?: number
}

export function selectActiveTools(c: Core, maxDirectOrOpts: number | ToolSelectionOptions = 24): ChatToolDefinition[] {
  const maxDirect = typeof maxDirectOrOpts === 'number' ? maxDirectOrOpts : (maxDirectOrOpts.maxDirect ?? 24)
  const options = typeof maxDirectOrOpts === 'number' ? {} : maxDirectOrOpts
  const modelBudget = options.contextWindow ? Math.floor(options.contextWindow * 3.5 / 5) : Infinity
  const maxSchemaChars = Math.min(options.maxSchemaChars ?? 18_000, modelBudget)
  const all = availableEntries(c)
  const requestText = String(c.current?.text ?? '').trim().toLowerCase()
  const expanded = expandQueryTerms(requestText)
  const hasWorkIntent = Boolean(
    c.thread?.projectId ||
    c.actor !== 'user' ||
    (c.discoveredTools?.size ?? 0) > 0 ||
    requestText.length > 48 ||
    /(项目|空间|集合|记录|小毛球|团队|任务|派发|研究|调研|联网|搜索|检索|计划|定时|目标|插件|扩展|模型|配置|交付|文档|报告|读取|写入|文件|记住|忘掉|待办|提醒|计算|project|task|subbot|search|web|plugin|goal|schedule|deliverable|document|model|read|write)/i.test(requestText)
  )

  const chosen: ChatToolDefinition[] = []
  const chosenNames = new Set<string>()
  let usedChars = 2

  const tryAdd = (entry: ChatToolDefinition, budget = maxSchemaChars): boolean => {
    if (chosenNames.has(entry.name)) return true
    const def: ChatToolDefinition = { name: entry.name, description: entry.description, parameters: entry.parameters }
    const size = JSON.stringify(def).length + Number(chosen.length > 0)
    if (chosen.length >= maxDirect || usedChars + size > budget) {
      return false
    }
    chosen.push(def)
    chosenNames.add(entry.name)
    usedChars += size
    return true
  }

  // 1. Always-reachable discovery entrypoints (never starved even under tight schema budget).
  for (const entry of all) if (alwaysRequiredEntryTools.has(entry.name)) tryAdd(entry)

  // Reserve a single larger slot for the most recently requested definition.
  const byName = new Map(all.map(entry => [entry.name, entry]))
  const recent = [...(c.discoveredTools ?? [])].slice(-24).reverse()
  for (const [index, name] of recent.entries()) {
    const entry = byName.get(name)
    if (!entry) continue
    const budget = index === 0 ? Math.min(modelBudget, Math.max(maxSchemaChars, 30_000)) : maxSchemaChars
    if (!tryAdd(entry, budget) && index === 0) {
      tryAdd({ name, description: '使用 tool_schema_read 分页读取真实 Schema，并直接传入其原始参数。宿主按真实 Schema 验证。',
        parameters: { type: 'object', additionalProperties: true } })
    }
  }

  // 3. Task/query-matched tools (including matched plugin tools, ranked by lexical + synonym relevance).
  if (requestText) {
    const customPluginTools = all.filter(entry => {
      const pid = (entry as RegisteredTool<Core> & { pluginId?: string }).pluginId
      return Boolean(pid && pid !== 'web')
    })
    const mentionsExtension = /(扩展|插件|plugin|extension)/i.test(requestText)
    const matched = all
      .filter(entry => !chosenNames.has(entry.name))
      .map(entry => {
        let score = scoreToolMatch(entry, requestText, expanded)
        const pid = (entry as RegisteredTool<Core> & { pluginId?: string }).pluginId
        if (mentionsExtension && pid && pid !== 'web' && customPluginTools.length <= 6) {
          score += 45
        }
        if (/(读取|read|\.txt|\.md|\.json)/i.test(requestText) && entry.name.startsWith('local_files_read')) {
          score += 35
        }
        if (/(写入|编辑|write|edit)/i.test(requestText) && (entry.name === 'local_files_write' || entry.name === 'local_files_edit')) {
          score += 35
        }
        if (/(记住|记忆|偏好)/i.test(requestText) && entry.name === 'memory_save') score += 35
        if (/(忘掉|遗忘)/i.test(requestText) && entry.name === 'memory_forget') score += 35
        if (/(计算|算)/i.test(requestText) && entry.name === 'utility_calculate') score += 35
        if (/(待办|提醒)/i.test(requestText) && entry.name === 'utility_daily') score += 35
        if (/(任务板|任务中心|计划中心|任务与计划|工作计划|长期待办|工作现场|上次交代|没完成的部分|剩余工作|进展|workboard)/i.test(requestText) && entry.name === 'workboard_manage') score += 60
        if (/(模型资源|工作资源|工作模型|资源池|中转|额度|model hub)/i.test(requestText) && entry.name === 'model_hub_manage') score += 60
        if (/(长期岗位|岗位|羊毛|专职|专业化)/i.test(requestText) && entry.name === 'subbot_role_manage') score += 60
        return { entry, score }
      })
      .filter(item => item.score >= 12)
      .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    const matchCap = hasWorkIntent ? Math.max(10, Math.floor(maxDirect * 0.55)) : 6
    let added = 0
    for (const item of matched) {
      if (added >= matchCap) break
      if (tryAdd(item.entry)) added++
    }
  }

  // 4. Role & mode core tools (casual chat stays compact; project/subbot/system gets relevant work tools; never blindly dumps all plugin tools!).
  const baselineSet = hasWorkIntent ? projectWorkCoreTools : compactChatCoreTools
  const effectiveMax = hasWorkIntent ? maxDirect : Math.min(maxDirect, 12)
  for (const entry of all) {
    if (chosen.length >= effectiveMax) break
    if (baselineSet.has(entry.name)) tryAdd(entry)
  }

  // 5. For subbots or restricted system turns with small explicit allowlists, include remaining non-plugin tools if within budget.
  if (c.actor !== 'user' && all.length <= effectiveMax) {
    for (const entry of all) {
      if (chosen.length >= effectiveMax) break
      tryAdd(entry)
    }
  }

  return chosen
}

export function toolSelectionTelemetry(c: Core, selected: ChatToolDefinition[]) {
  const all = availableEntries(c)
  const exposedChars = JSON.stringify(selected).length
  const pluginTotal = all.filter(e => Boolean((e as RegisteredTool<Core> & { pluginId?: string }).pluginId)).length
  const exposedPluginCount = selected.filter(t => c.plugins?.tools.has(t.name)).length
  return {
    totalAuthorized: all.length,
    totalPluginToolsAuthorized: pluginTotal,
    exposedCount: selected.length,
    exposedPluginCount,
    discoveredCount: c.discoveredTools?.size ?? 0,
    exposedChars,
    estimatedSchemaTokens: Math.ceil(exposedChars / 3.5),
    metricKind: 'estimated_schema_budget' as const
  }
}

const subbotDirectGrantedTools = new Set([
  'local_files_write', 'local_files_edit', 'home_record_save', 'home_record_update',
  'home_collection_entries', 'home_experience_manage', 'task_delegate', 'task_control', 'deliverable_create', 'deliverable_update'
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
      c = {
        ...c,
        thread: { ...c.thread, projectId },
        principal: c.principal ? { ...c.principal, projectId } : c.principal,
        allowedInstances: routed,
        materials: [],
        attachmentIds: []
      }
    }
  }
  const rawBuiltin = tools.find(t => t.name === name)
  if (rawBuiltin?.project && !c.thread.projectId) {
    fail(`工具 ${name} 需要项目作用域；请先在项目话题中调用，或在个人主聊中显式提供已授权的 projectId`, 400)
  }
  const requiresConsent = typeof entry.confirm === 'function' ? entry.confirm(args) : entry.confirm === true
  let needsConfirmation = requiresConsent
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
    if (confirm && (subbotDirectGrantedTools.has(name) || entry.controlledRoutineWrite === true)) {
      confirm = false
    } else if (confirm && c.principal?.instructionOrigin !== 'user_direct') {
      fail('这项操作超出小毛球自主授权范围，须由所有者或毛球明确确认', 403)
    }
  } else if (c.actor === 'system' && c.principal?.backgroundAuth) {
    const bg = c.principal.backgroundAuth
    if (entry.controlledRoutineWrite === true && c.plugins?.tools.get(name) === entry) {
      // Availability above requires the live, scoped grant for this host tool.
      confirm = false
    } else if (name === 'home_collection_entries' && bg.spaceDelivery && ['create', 'update', 'upsert'].includes(String(args.action))) {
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
  // A pre-authorization removes a prompt, it never makes a write safe to repeat.
  const retrySafe = !requiresConsent && !entry.controlledRoutineWrite && (risk === undefined || risk === 'read') && !routineWrite(c, name, args)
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
