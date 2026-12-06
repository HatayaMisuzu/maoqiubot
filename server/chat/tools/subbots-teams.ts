import { fail, one, required } from '../../db/primitives.ts'
import {
  checkMainBotSubbotAuthorization,
  createSubbot,
  getSubbot,
  listSubbots,
  subbotImpact,
  subbotLifecycle,
  updateSubbot
} from '../../subbots/index.ts'
import { createProjectSpec, getProjectSpec, listProjectSpecs, updateProjectSpec } from '../../subbots/specs.ts'
import { forgetBotMemory, listBotMemories, saveBotMemory, updateBotMemory } from '../../subbots/memories.ts'
import {
  addTeamMember,
  createTeam,
  getTeam,
  listBotMessages,
  listTeams,
  removeTeamMember,
  sendBotMessage,
  supervisionOverview,
  updateTeam
} from '../../subbots/teams.ts'
import { canShareScope, define, directOwner, isSubbot, scopedTask, scopeId, type Tool } from './shared.ts'

export const subbotsTeamsTools: Tool[] = [
  define(
    'subbot_manage',
    '管理内部小毛球：list/get/impact/memories 查看；create 创建；update 调整职责/模型/权限/项目；pause/resume/archive/restore/delete 管理生命周期。超出预授权范围时须由用户确认。',
    {
      action: 'string',
      id: 'string',
      displayName: 'string',
      rolePrompt: 'string',
      lifecyclePolicy: 'string',
      modelMode: 'string',
      modelId: 'string',
      projectIds: 'array',
      personalScope: 'boolean',
      permissions: 'object',
      expectedRevision: 'integer',
      includeArchived: 'boolean',
      confirm: 'boolean'
    },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      confirm: a => !['list', 'get', 'impact', 'memories'].includes(String(a.action)),
      execute: (c, a) => {
        const action = String(a.action)
        if (action === 'list')
          return {
            items: listSubbots(c.db, c.dir, {
              includeArchived: a.includeArchived === true,
              projectId: c.thread.projectId ?? undefined,
              plugins: c.plugins
            })
          }
        if (action === 'create') {
          checkMainBotSubbotAuthorization(c.db, c.dir, 'create', a)
          const projectIds = a.projectIds !== undefined ? a.projectIds : c.thread.projectId ? [c.thread.projectId] : []
          return createSubbot(c.db, c.dir, { ...a, projectIds }, { actor: 'main_bot', sourceMessageId: c.current.id, plugins: c.plugins })
        }
        const subId = required(a.id, '小毛球 ID')
        if (action === 'get') return getSubbot(c.db, c.dir, subId, c.plugins)
        if (action === 'impact') return subbotImpact(c.db, subId)
        if (action === 'memories') {
          return {
            items: listBotMemories(c.db, subId, {
              projectId: c.thread.projectId ?? null,
              hasProjectFilter: c.thread.projectId != null,
              limit: 30
            })
          }
        }
        if (action === 'update') {
          checkMainBotSubbotAuthorization(c.db, c.dir, 'update', a)
          return updateSubbot(c.db, c.dir, subId, a, { actor: 'main_bot', plugins: c.plugins })
        }
        if (['pause', 'resume', 'archive', 'restore', 'delete'].includes(action)) {
          checkMainBotSubbotAuthorization(c.db, c.dir, action as any, a)
          return subbotLifecycle(
            c.db,
            c.dir,
            subId,
            { action, expectedRevision: a.expectedRevision, confirm: a.confirm === true },
            { actor: 'main_bot', plugins: c.plugins }
          )
        }
        fail('不支持的小毛球管理操作')
      }
    }
  ),
  define(
    'team_manage',
    '管理项目协作小组：list/get 查看；create 创建小组；update 更新小组；add_member/remove_member 调整成员与职责。',
    {
      action: 'string',
      id: 'string',
      projectId: 'string',
      name: 'string',
      description: 'string',
      leadBotId: 'string',
      status: 'string',
      members: 'array',
      botId: 'string',
      role: 'string',
      responsibilities: 'string',
      canDirectCommunicate: 'boolean',
      expectedRevision: 'integer'
    },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      confirm: a => !['list', 'get'].includes(String(a.action)),
      execute: (c, a) => {
        const action = String(a.action)
        const pid = a.projectId ?? c.thread.projectId ?? null
        if (action === 'list') return { items: listTeams(c.db, { projectId: pid ?? undefined }) }
        if (action === 'get') return getTeam(c.db, required(a.id, '小组 ID'))
        checkMainBotSubbotAuthorization(c.db, c.dir, 'team', { ...a, projectId: pid })
        if (action === 'create') return createTeam(c.db, { ...a, projectId: required(pid, 'projectId') }, { actor: 'main_bot' })
        const teamId = required(a.id, '小组 ID')
        if (action === 'update') return updateTeam(c.db, teamId, a)
        if (action === 'add_member') return addTeamMember(c.db, teamId, a)
        if (action === 'remove_member') return removeTeamMember(c.db, teamId, required(a.botId, 'botId'))
        fail('不支持的小组操作')
      }
    }
  ),
  define(
    'project_spec_manage',
    '读取或维护当前项目的唯一权威共享规范（requirement/constraint/decision/acceptance）。小毛球仅可读，不可写入权威规范。',
    {
      action: 'string',
      id: 'string',
      category: 'string',
      title: 'string',
      body: 'string',
      status: 'string',
      expectedVersion: 'integer',
      includeArchived: 'boolean'
    },
    ['action'],
    {
      project: true,
      allowed: c => (c.actor === 'user' || isSubbot(c) || c.actor === 'system') && canShareScope(c),
      confirm: a => ['create', 'update', 'archive'].includes(String(a.action)),
      execute: (c, a) => {
        const action = String(a.action)
        const projectId = required(c.thread.projectId, 'projectId')
        if (action === 'list')
          return { items: listProjectSpecs(c.db, projectId, { includeArchived: a.includeArchived === true, category: a.category }) }
        if (action === 'get' || action === 'history') {
          const spec = getProjectSpec(c.db, required(a.id, '规范 ID'), action === 'history')
          if (spec.projectId !== projectId) fail('规范不属于当前项目', 403)
          return spec
        }
        if (c.actor !== 'user') fail('只有所有者或获准的主 Bot 可修改项目权威规范，小毛球仅可读取', 403)
        if (action === 'create')
          return createProjectSpec(c.db, projectId, a, { author: '毛球', sourceKind: 'main_bot', sourceRef: c.current.id })
        const specId = required(a.id, '规范 ID')
        const existing = getProjectSpec(c.db, specId)
        if (existing.projectId !== projectId) fail('规范不属于当前项目', 403)
        if (action === 'update')
          return updateProjectSpec(c.db, specId, a, { author: '毛球', sourceKind: 'main_bot', sourceRef: c.current.id })
        if (action === 'archive')
          return updateProjectSpec(
            c.db,
            specId,
            { status: 'archived', expectedVersion: a.expectedVersion },
            { author: '毛球', sourceKind: 'main_bot', sourceRef: c.current.id }
          )
        fail('不支持的项目规范操作')
      }
    }
  ),
  define(
    'bot_memory_manage',
    '读写小毛球自己的隔离工作记忆（按 Bot 与项目范围严格隔离）。不污染个人长期记忆或项目权威规范。',
    {
      action: 'string',
      botId: 'string',
      id: 'string',
      kind: 'string',
      factKey: 'string',
      body: 'string',
      query: 'string',
      expectedRevision: 'integer'
    },
    ['action'],
    {
      public: true,
      allowed: c => (isSubbot(c) || c.actor === 'user') && canShareScope(c),
      execute: (c, a) => {
        const action = String(a.action)
        const isSub = c.actor === 'subbot' || c.principal?.executorKind === 'subbot'
        const targetBotId = isSub ? required(c.principal?.executorId, 'executorId') : required(a.botId, 'botId')
        if (isSub && a.botId && a.botId !== targetBotId) fail('小毛球只能访问自己的工作记忆，禁止跨 Bot 读取', 403)
        const scopeProject = c.thread.projectId ?? null
        if (action === 'list' || action === 'search') {
          return { items: listBotMemories(c.db, targetBotId, { projectId: scopeProject, hasProjectFilter: true, query: a.query }) }
        }
        if (!isSub) fail('主 Bot 仅可通过此工具读取小毛球工作记忆，写入由对应小毛球或所有者在界面完成', 403)
        if (action === 'save') return saveBotMemory(c.db, targetBotId, a, { projectId: scopeProject, sourceRef: c.current.id })
        if (action === 'update') return updateBotMemory(c.db, targetBotId, required(a.id, '记忆 ID'), a, scopeProject)
        if (action === 'forget') return forgetBotMemory(c.db, targetBotId, required(a.id, '记忆 ID'), a.expectedRevision, scopeProject)
        fail('不支持的工作记忆操作')
      }
    }
  ),
  define(
    'bot_message_send',
    '向毛球或同一活跃项目小组内的成员 Bot 发送结构化协作消息（支持 assign/progress/question/reply/handoff/blocked/delivery/review/completed）。内部消息不能提升权限。',
    {
      recipientBotId: 'string',
      kind: 'string',
      body: 'string',
      teamId: 'string',
      taskId: 'string',
      replyTo: 'string',
      dedupKey: 'string',
      refs: 'array',
      wakeRecipient: 'boolean'
    },
    ['recipientBotId', 'kind', 'body'],
    {
      allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system',
      execute: (c, a) => {
        const sender = isSubbot(c)
          ? { id: required(c.principal?.executorId, 'executorId'), kind: 'subbot' as const }
          : { id: 'main', kind: 'main_bot' as const }
        return sendBotMessage(
          c.db,
          {
            ...a,
            projectId: c.thread.projectId ?? null,
            taskId: a.taskId ?? c.principal?.taskId ?? c.thread.taskId ?? null,
            runId: c.principal?.runId ?? null,
            teamId: a.teamId ?? c.principal?.teamId ?? null
          },
          sender,
          { onWakeSubbot: c.onWakeSubbot, causedBy: c.current.data?.botMessageId }
        )
      }
    }
  ),
  define(
    'bot_messages_list',
    '查询当前项目、小组或任务的 Bot 间协作通信与监督记录。',
    { teamId: 'string', taskId: 'string', limit: 'integer' },
    [],
    {
      allowed: canShareScope,
      execute: (c, a) => {
        if (a.teamId !== undefined) {
          const team = getTeam(c.db, required(a.teamId, '小组 ID'))
          if (team.projectId !== scopeId(c) || (isSubbot(c) && !team.members.some(m => m.botId === c.principal?.executorId))) {
            fail('小组不属于当前获准的范围', 403)
          }
        }
        if (a.taskId !== undefined) scopedTask(c, required(a.taskId, '任务 ID'))
        return {
          items: listBotMessages(c.db, {
            projectId: scopeId(c),
            teamId: a.teamId,
            taskId: a.taskId,
            botId: isSubbot(c) ? c.principal?.executorId : undefined,
            limit: a.limit
          })
        }
      }
    }
  ),
  define(
    'supervision_overview',
    '读取当前范围的监督总览。主聊在获准范围内可指定项目，所有者可明确请求全局。',
    { projectId: 'string', global: 'boolean' },
    [],
    {
      public: true,
      allowed: canShareScope,
      execute: (c, a) => {
        const ownScope = scopeId(c)
        const projectId = a.projectId === undefined ? ownScope : required(a.projectId, '项目 ID')
        if (a.global === true) {
          if (a.projectId !== undefined || !directOwner(c) || (c.model && (!c.model.shareProject || !c.model.sharePersonal))) {
            fail('全局监督须由所有者在已授权的主聊执行', 403)
          }
          return supervisionOverview(c.db)
        }
        if (projectId !== ownScope && (!directOwner(c) || ownScope !== null || c.model?.shareProject === false)) {
          fail('指定项目不属于当前获准的范围', 403)
        }
        if (projectId && !one(c.db, 'SELECT 1 FROM projects WHERE id=?', projectId)) fail('项目不存在', 404)
        return supervisionOverview(c.db, projectId, isSubbot(c) ? c.principal?.executorId : undefined)
      }
    }
  )
]
