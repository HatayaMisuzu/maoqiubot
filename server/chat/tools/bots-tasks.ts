import { currentManagement } from '../../goals/management.ts'
import { listAgentInstancesOverview } from '../../agent-models/index.ts'
import { fail, must, one, required } from '../../db/primitives.ts'
import {
  control,
  delegate,
  getThread,
  importNativeSession,
  nativeSessionCatalogTarget,
  reconcileRun,
  selectModel,
  sendInput,
  taskCommunications,
  taskView
} from '../../tasks/index.ts'
import { listBots, routingBots, tasksForThread } from '../../tasks/bots.ts'
import { projectWorkspaces } from '../../tasks/workspaces.ts'
import { allowedRoot, workspaceDirectory } from '../files.ts'
import { checkDelivery } from '../delivery.ts'
import { nativeLifecycle } from '../../sessions.ts'
import {
  botAllowed,
  chatPolicy,
  define,
  desktop,
  effectiveRoots,
  home,
  progress,
  routineWrite,
  scopedTask,
  workThread,
  type Tool
} from './shared.ts'

export const botsTasksTools: Tool[] = [
  define(
    'home_project_directory',
    '把授权根目录下的现有目录登记为逻辑项目；明确要求全新软件时可新建子目录。返回实际可复用实例。',
    {
      name: 'string',
      directory: 'string',
      root: 'integer',
      createDirectory: 'boolean'
    },
    ['name', 'directory', 'root'],
    {
      group: 'homeContent',
      confirm: true,
      allowed: c => !c.thread.projectId && c.actor === 'user' && (!c.model || (c.model.shareProject && c.model.shareAttachments)),
      execute: (c, a) => {
        const p = chatPolicy(c.dir)
        const create = a.createDirectory === true
        if (create && !p.projectDirectories) fail('尚未授权新建项目目录', 403)
        const root = (create ? p.writeRoots : p.readRoots)[a.root]
        if (!root) fail('资料目录不在授权范围', 403)
        const name = required(a.name, '项目名称')
        const base = allowedRoot(root, c.dir)
        const directory = required(a.directory, '子目录')
        const matching = c.db.prepare('SELECT id,binding FROM projects WHERE name=? LIMIT 2').all(name)
        if (matching.length > 1) fail('有多个同名项目，请先核对项目 ID 和目录', 409)
        const existing = matching[0]
        // Validate against an existing project before creating anything on disk.
        if (existing) {
          const verified = workspaceDirectory(base, directory, false)
          const binding = JSON.parse(String(existing.binding ?? 'null'))
          if (binding?.localDirectory !== verified.path) fail('已有同名项目，请核对其目录', 409)
          return { projectId: existing.id, workspaceRef: verified.path, created: false }
        }
        const ws = workspaceDirectory(base, directory, create)
        const mapped = one(
          c.db,
          `SELECT p.id FROM projects p WHERE json_extract(p.binding,'$.localDirectory')=?
        OR EXISTS(SELECT 1 FROM project_workspaces w JOIN instances i ON i.id=w.instanceId
        WHERE w.projectId=p.id AND i.nodeId='local' AND i.workspaceRef=?) LIMIT 1`,
          ws.path,
          ws.path
        )
        const project = mapped ?? home(c, 'POST', '/projects', { name, binding: { localDirectory: ws.path, nodeId: 'local' } }, {}, true)
        const candidates = listBots(c.db, c.dir)
          .filter(
            bot =>
              bot.nodeId === 'local' &&
              bot.workspaceRef === ws.path &&
              bot.settings.enabled &&
              bot.settings.allowDelegate &&
              (!bot.settings.allowedProjects || bot.settings.allowedProjects.includes(project.id))
          )
          .map(bot => bot.id)
        return { projectId: project.id, workspaceRef: ws.path, directoryCreated: ws.created, registeredInstances: candidates }
      }
    }
  ),
  define(
    'home_workspace_register',
    '把已登记实例的现有工作区关联到项目，复用原目录。只建立路由映射。',
    { projectId: 'string', instanceId: 'string', workspaceRef: 'string' },
    ['projectId', 'instanceId', 'workspaceRef'],
    {
      group: 'task',
      confirm: true,
      allowed: c => c.actor === 'user' && (!c.model || c.model.shareProject),
      execute: (c, a) => {
        const projectId = required(a.projectId, '项目')
        if (c.thread.projectId && c.thread.projectId !== projectId) fail('无法修改其他项目的映射', 403)
        const bot = listBots(c.db, c.dir).find(b => b.id === a.instanceId)
        if (
          !bot?.settings.enabled ||
          !bot.settings.allowDelegate ||
          bot.workspaceRef !== a.workspaceRef ||
          (bot.settings.allowedProjects && !bot.settings.allowedProjects.includes(projectId))
        )
          fail('实例不在此项目可映射范围', 403)
        const existing = one(c.db, 'SELECT 1 FROM project_workspaces WHERE projectId=? AND instanceId=?', projectId, bot.id)
        return projectWorkspaces(c.db, projectId, existing ? 'GET' : 'POST', { instanceId: bot.id, workspaceRef: bot.workspaceRef })
      }
    }
  ),
  define(
    'home_project_find',
    '只读查找项目入口。支持 ID、名称、别名或工作区，指定查询可查封存。多个候选需核对，按需用 project_work_context 查现场。',
    { query: 'string', includeArchived: 'boolean', includeBots: 'boolean' },
    [],
    {
      group: 'task',
      allowed: c => c.actor === 'user' && (!c.model || c.model.shareProject),
      execute: (c, a) => {
        const q = String(a.query ?? '').trim()
        return c.db
          .prepare(
            `SELECT p.id,p.name,p.space_id AS spaceId,COALESCE(json_extract(p.lifecycle,'$.state'),'active') AS state,
              (SELECT substr(g.title,1,100) FROM goals g WHERE g.projectId=p.id AND g.status NOT IN ('completed','cancelled','failed')
                ORDER BY g.updatedAt DESC LIMIT 1) AS activeGoal
            FROM projects p WHERE ($project IS NULL OR p.id=$project)
              AND (p.lifecycle IS NULL OR $archive OR $q<>'')
              AND (p.id=$q OR instr(lower(p.name),lower($q))>0
                OR EXISTS(SELECT 1 FROM json_each(p.binding,'$.aliases') WHERE type='text' AND instr(lower(value),lower($q))>0)
                OR EXISTS(SELECT 1 FROM project_workspaces w JOIN instances i ON i.id=w.instanceId
                  WHERE w.projectId=p.id AND instr(lower(i.workspaceRef),lower($q))>0))
            ORDER BY p.id=$q DESC,lower(p.name)=lower($q) DESC,p.name,p.id LIMIT 30`
          )
          .all({ $project: c.thread.projectId ?? null, $q: q, $archive: Number(a.includeArchived === true) })
          .map(p => (a.includeBots && p.state === 'active' ? { ...p, bots: routingBots(c.db, String(p.id), c.dir) } : p))
      }
    }
  ),
  define(
    'bot_workspace_discover',
    '查询已配置实例的真实工作目录、节点、profile 与映射的项目。不会创建目录或执行原生命令。',
    { query: 'string' },
    [],
    {
      group: 'task',
      allowed: c => c.actor === 'user' && (!c.model || c.model.shareProject),
      execute: (c, a) => {
        const q = String(a.query ?? '')
          .trim()
          .toLowerCase()
        const bots = c.thread.projectId
          ? routingBots(c.db, c.thread.projectId, c.dir)
          : listBots(c.db, c.dir).filter(b => b.settings.enabled && b.settings.allowDelegate)
        return bots
          .filter(b => b.workspaceRef && [b.name, b.workspaceRef, b.id].some(x => String(x).toLowerCase().includes(q)))
          .slice(0, 60)
          .map(b => ({
            instanceId: b.id,
            nodeId: b.nodeId,
            workspaceRef: b.workspaceRef,
            profileId: b.profileId,
            projects: c.db
              .prepare(
                'SELECT p.id,p.name FROM projects p JOIN project_workspaces w ON w.projectId=p.id WHERE w.instanceId=? AND (? IS NULL OR p.id=?)'
              )
              .all(b.id, c.thread.projectId, c.thread.projectId)
          }))
      }
    }
  ),
  define('bot_list', '查看本话题可用工作 Bot 的当前在线和能力', {}, [], { execute: c => c.allowedInstances }),
  define('bot_get', '查看一个已注册工作 Bot 的能力、工作区与连接状态', { instanceId: 'string' }, ['instanceId'], {
    execute: (c, a) => {
      if (!c.allowedInstances.some(i => i.id === a.instanceId)) fail('实例不在当前授权范围', 403)
      const bot = c.allowedInstances.find(i => i.id === a.instanceId)
      const raw = must(c.db, 'SELECT capabilities FROM instances WHERE id=?', a.instanceId)
      return { ...bot, capabilities: JSON.parse(raw.capabilities || '{}') }
    }
  }),
  define('bot_usage', '按需查询当前范围内工作 Bot 的官方额度窗口及更新时间。不可用时返回未知。', { instanceId: 'string' }, ['instanceId'], {
    async: true,
    execute: async (c, a) => {
      botAllowed(c, a.instanceId)
      const usage = await c.readUsage?.(a.instanceId)
      botAllowed(c, a.instanceId)
      return usage ?? { source: null, fetchedAt: null, windows: [] }
    }
  }),
  define(
    'bot_sessions',
    '按最近活动列出本范围的工作话题，可按名称片段查找或分页',
    { instanceId: 'string', query: 'string', offset: 'integer' },
    ['instanceId'],
    {
      execute: (c, a) => {
        if (!c.allowedInstances.some(i => i.id === a.instanceId)) fail('实例不在当前授权范围', 403)
        return c.db
          .prepare(
            `SELECT id AS threadId,title,sessionId,taskId,createdAt,lastActivity,source,state,
        (SELECT status FROM runs r WHERE r.threadId=t.id ORDER BY r.rowid DESC LIMIT 1) AS latestRunStatus
        FROM threads t WHERE instanceId=? AND projectId IS ? AND state IN ('active','archived') AND instr(lower(COALESCE(title,'')),lower(?))>0
        AND NOT EXISTS(SELECT 1 FROM task_drafts d WHERE d.threadId=t.id)
        ORDER BY lastActivity DESC,id LIMIT 25 OFFSET ?`
          )
          .all(a.instanceId, c.thread.projectId, String(a.query ?? ''), Math.max(0, a.offset ?? 0))
      }
    }
  ),
  define('bot_native_catalog', '读取当前工作区连接器实际提供的原生会话目录', { instanceId: 'string', cursor: 'string' }, ['instanceId'], {
    async: true,
    execute: (c, a) => {
      botAllowed(c, a.instanceId)
      if (!c.listSessions) fail('原生连接器不可用', 409)
      if (a.cursor?.length > 2000) fail('原生会话游标无效')
      return c.listSessions(nativeSessionCatalogTarget(c.db, a.instanceId, c.thread.projectId), a.cursor ?? null, c.thread.projectId)
    }
  }),
  define(
    'bot_native_import',
    '导入核对过的原生会话以便后续续接',
    { instanceId: 'string', sessionId: 'string', title: 'string' },
    ['instanceId', 'sessionId'],
    {
      group: 'task',
      confirm: true,
      execute: (c, a) => {
        botAllowed(c, a.instanceId)
        return importNativeSession(c.db, c.dir, a.instanceId, { ...a, projectId: c.thread.projectId })
      }
    }
  ),
  define(
    'bot_thread_model',
    '选择当前工作话题下一轮或本话题使用的原生模型与推理强度',
    { threadId: 'string', modelId: 'string', reasoningEffort: 'string', scope: 'string' },
    ['threadId'],
    {
      group: 'task',
      confirm: false,
      execute: (c, a) =>
        selectModel(c.db, workThread(c, a.threadId), a.modelId !== undefined ? a.modelId : undefined, {
          reasoningEffort: a.reasoningEffort !== undefined ? a.reasoningEffort : undefined,
          scope: a.scope === 'thread' ? 'thread' : 'run',
          allowManual: true
        })
    }
  ),
  define(
    'bot_workspaces',
    '查看、绑定或解除当前项目的执行工作区及资料授权',
    {
      action: 'string',
      instanceId: 'string',
      workspaceRef: 'string',
      allowAgentAccess: 'boolean',
      agentPermission: 'string'
    },
    ['action'],
    {
      group: 'task',
      project: true,
      confirm: a => a.action !== 'list',
      execute: (c, a) => {
        const method = ({ list: 'GET', bind: 'POST', unbind: 'DELETE' } as Record<string, string>)[a.action]
        if (!['GET', 'POST', 'DELETE'].includes(method)) fail('工作区操作无效')
        return projectWorkspaces(c.db, c.thread.projectId, method, a)
      }
    }
  ),
  define('bot_desktop_status', '查看桌面管理的连接器及工作 Bot 配置', {}, [], {
    group: 'desktop',
    allowed: c => !c.thread.projectId,
    execute: c => desktop(c).status()
  }),
  define(
    'bot_desktop_save',
    '在桌面保存经过校验的 Codex、DSH、Hermes 或 Antigravity 实例配置（支持 configurationHome 与 codexProviderMode）',
    { settings: 'object' },
    ['settings'],
    {
      group: 'desktop',
      allowed: c => !c.thread.projectId,
      confirm: true,
      execute: (c, a) => desktop(c).save(a.settings)
    }
  ),
  define('bot_desktop_reconnect', '重启本机连接器以载入设置。存在在途运行时由桌面服务拒绝。', {}, [], {
    group: 'desktop',
    allowed: c => !c.thread.projectId,
    confirm: true,
    async: true,
    execute: c => desktop(c).restart()
  }),
  define('bot_open_topic', '查找当前范围内可打开的工作话题', { threadId: 'string' }, ['threadId'], {
    execute: (c, a) => {
      const thread = workThread(c, a.threadId)
      return { workThreadId: thread.id, title: thread.title }
    }
  }),
  define(
    'bot_history',
    '只读读取当前授权范围内绑定原生会话的历史。返回原生用户与 Bot 消息，不包含工作台内部交接提示',
    { threadId: 'string', before: 'string' },
    ['threadId'],
    {
      group: 'task',
      async: true,
      execute: async (c, a) => {
        if (c.model?.shareAttachments === false) fail('当前模型未获准读取可能包含附件内容的原生历史', 403)
        if (!c.readNativeHistory) fail('原生历史读取服务不可用', 409)
        const thread = workThread(c, a.threadId)
        const page = await c.readNativeHistory(thread, a.before)
        const privatePrompts = new Set<string>(
          c.db
            .prepare(
              `SELECT text FROM messages WHERE threadId=? AND kind IN ('brief','communication')
        AND json_extract(data,'$.communication.visibility')='bot_internal'`
            )
            .all(thread.id)
            .map((row: any) => String(row.text))
        )
        const privatePath =
          /(?:[A-Za-z]:\\|\/)(?:[^\s"'<>]+[\\/])*(?:\.env(?:\.[^\s"'<>]+)?|\.credentials(?:\.[^\s"'<>]+)?|chat-model-keys\.json|[^\s"'<>]*(?:secret|credential|token|api[-_]?key|password)[^\s"'<>]*)(?:[^\s"'<>]*)/giu
        const visible = page.items.filter(
          item =>
            !item.text.startsWith('工作台通信 ') &&
            !item.text.includes('本次运行拥有项目 ') &&
            !item.text.includes('向小毛球报告：node ') &&
            ![...privatePrompts].some(prompt => prompt && item.text.includes(prompt))
        )
        const latestAssistant = new Set(
          visible
            .filter(item => item.role === 'assistant')
            .slice(-8)
            .map(item => item.id)
        )
        const items = visible
          .filter(item => item.role !== 'assistant' || latestAssistant.has(item.id))
          .map(item => ({ ...item, text: item.text.replace(privatePath, '[本机凭据路径已隐藏]') }))
        return { threadId: thread.id, scope: '当前项目原生会话', source: '连接器只读历史', items, nextBefore: page.nextBefore }
      }
    }
  ),
  define('bot_fork_session', '在指定原生会话分支，创建独立原生会话并返回排队回执', { threadId: 'string', title: 'string' }, ['threadId'], {
    group: 'task',
    execute: (c, a) => {
      const thread = workThread(c, a.threadId)
      return nativeLifecycle(c.db, c.dir, thread, 'fork', a.title, 'main_bot')
    }
  }),
  define('task_list', '列出当前项目或话题的工作任务', {}, [], {
    execute: c => {
      const linked = tasksForThread(c.db, c.thread.id).filter((task: any) => task.projectId === c.thread.projectId)
      const scoped = c.thread.projectId
        ? c.db.prepare('SELECT * FROM tasks WHERE projectId=? ORDER BY rowid DESC LIMIT 100').all(c.thread.projectId)
        : linked
      const all = new Map<string, any>()
      for (const task of [...scoped, ...linked] as any[]) all.set(String(task.id), task)
      return [...all.values()]
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
        .slice(0, 30)
        .map(({ id, goal, instanceId, status, workThreadId }: any) => ({ id, goal, instanceId, status, workThreadId }))
    }
  }),
  define('task_progress', '读取某个任务的真实运行、动作回执、最近消息与验收', { taskId: 'string' }, ['taskId'], {
    execute: (c, a) => progress(c, a.taskId)
  }),
  define('task_communications', '读取当前任务的澄清、回复、交接和交付消息', { taskId: 'string' }, ['taskId'], {
    execute: (c, a) => {
      scopedTask(c, a.taskId)
      return taskCommunications(c.db, a.taskId)
    }
  }),
  define(
    'task_check_delivery',
    '检查当前任务的实际运行回执、交付引用及获准读取的本机成果，列出待核对项。',
    { taskId: 'string', includeExcerpt: 'boolean' },
    ['taskId'],
    {
      execute: (c, a) => {
        const task = scopedTask(c, a.taskId)
        const mayRead = !c.model || c.model.shareAttachments
        return checkDelivery(
          c.db,
          c.dir,
          task,
          c.coordination?.runId,
          mayRead ? effectiveRoots(c, 'read') : [],
          mayRead && a.includeExcerpt === true
        )
      }
    }
  ),
  define('task_coordination_status', '检查任务协调方式、暂停状态、获准转交对象和近期协调结果。', { taskId: 'string' }, ['taskId'], {
    execute: (c, a) => {
      const task = scopedTask(c, a.taskId)
      return {
        taskId: task.id,
        scope: task.brief.coordination ?? null,
        events: c.db
          .prepare(
            `SELECT j.status,m.id,m.kind,m.createdAt,
        json_extract(m.data,'$.type') AS type FROM chat_jobs j JOIN messages m ON m.id=j.messageId
        WHERE j.kind='coordination' AND m.taskId=? ORDER BY j.id DESC LIMIT 12`
          )
          .all(task.id)
      }
    }
  }),
  define('maintenance_status', '检查当前范围内工作 Bot 掉线、运行待恢复、协调积压及扩展状态。', {}, [], {
    allowed: c => c.actor === 'user',
    execute: c => {
      const linked = tasksForThread(c.db, c.thread.id).filter((task: any) => task.projectId === c.thread.projectId)
      const scoped = c.thread.projectId ? c.db.prepare('SELECT * FROM tasks WHERE projectId=?').all(c.thread.projectId) : linked
      const unique = new Map<string, any>([...scoped, ...linked].map((task: any) => [task.id, task]))
      const tasks = [...unique.values()]
        .map((task: any) => ({
          id: task.id,
          instanceId: task.instanceId,
          status: task.status,
          workThreadId: task.workThreadId,
          runId: one(c.db, 'SELECT id FROM runs WHERE threadId=? ORDER BY rowid DESC LIMIT 1', task.workThreadId)?.id ?? null,
          runStatus: one(c.db, 'SELECT status FROM runs WHERE threadId=? ORDER BY rowid DESC LIMIT 1', task.workThreadId)?.status ?? null,
          held: one(c.db, "SELECT 1 FROM commands WHERE taskId=? AND status='held' LIMIT 1", task.id) ? 1 : 0
        }))
        .filter((task: any) => ['uncertain', 'waiting_input'].includes(task.runStatus) || task.held)
        .slice(0, 20)
      const coordination = c.db
        .prepare(
          `SELECT status,COUNT(*) AS count FROM chat_jobs
        WHERE threadId=? AND kind='coordination' AND status IN ('queued','working','failed') GROUP BY status`
        )
        .all(c.thread.id)
      const extensions =
        c.plugins
          ?.list()
          .plugins.filter(p => p.current && (!p.current.projectId || p.current.projectId === c.thread.projectId))
          .map(({ id, enabled, loaded, error }) => ({ id, enabled, loaded, hasError: !!error })) ?? []
      return {
        offlineBots: c.allowedInstances.filter(i => !i.online).map(({ id, name }) => ({ id, name })),
        tasks,
        coordination,
        extensions
      }
    }
  }),
  define(
    'task_delegate',
    '普通委派，原样转交时 verbatim=true、goal 仅填用户指定原文，默认只通知结果。可指定 instanceId，或仅提供 adapterKey / providerId / modelId / reasoningEffort 让系统自动优先选择已就绪的授权实例（若需先切换空闲实例供应商，先调用 agent_model_manage({ action: "route", ... })）。支持 dependsOnTaskIds 表达前后依赖、teamId 关联项目小组。协调策略默认为 notify；同项目小毛球获预授权后可用 assist 自动答复已确认事实，其它 assist 或 handoff 须用户确认。',
    {
      instanceId: 'string',
      adapterKey: 'string',
      goal: 'string',
      verbatim: 'boolean',
      workThreadId: 'string',
      taskId: 'string',
      modelId: 'string',
      reasoningEffort: 'string',
      providerId: 'string',
      selectionScope: 'string',
      allowManualModel: 'boolean',
      routeReason: 'string',
      constraints: 'array',
      doneWhen: 'array',
      refs: 'array',
      coordination: 'string',
      handoffTargets: 'array',
      dependsOnTaskIds: 'array',
      teamId: 'string',
      priority: 'integer'
    },
    ['goal'],
    {
      group: 'task',
      confirm: true,
      execute: (c, a) => {
        let targetInstanceId = typeof a.instanceId === 'string' && a.instanceId.trim() ? a.instanceId.trim() : ''
        if (!targetInstanceId) {
          // Autonomous ready-instance selection from authorized pool when instanceId is omitted
          const allowedSet = new Set(c.allowedInstances.map(i => i.id))
          const overview = listAgentInstancesOverview(c.db, c.dir)
          const wantedAdapter =
            a.adapterKey === 'codex' || a.adapterKey === 'dsh' || a.adapterKey === 'hermes' || a.adapterKey === 'antigravity'
              ? a.adapterKey
              : null
          const wantedProvider = typeof a.providerId === 'string' && a.providerId.trim() ? a.providerId.trim() : null
          const candidates = overview.instances
            .filter(
              p => allowedSet.has(p.instanceId) && p.online && !p.isolatedReason && (!wantedAdapter || p.adapterKey === wantedAdapter)
            )
            .sort((x, y) => {
              const xMatch = wantedProvider ? Number(x.activeProviderId === wantedProvider) : 0
              const yMatch = wantedProvider ? Number(y.activeProviderId === wantedProvider) : 0
              if (xMatch !== yMatch) return yMatch - xMatch
              if (x.busy !== y.busy) return x.busy ? 1 : -1
              return x.instanceId.localeCompare(y.instanceId)
            })
          const picked = wantedProvider ? candidates.find(p => p.activeProviderId === wantedProvider) : candidates[0]
          if (!picked) {
            fail(
              wantedProvider
                ? `当前授权范围内没有已应用供应商「${wantedProvider}」的在线实例，请先调用 agent_model_manage({ action: "route", providerId: "${wantedProvider}" }) 自动切换空闲实例`
                : '当前授权范围内没有可用的在线外接 Agent 实例，请明确指定 instanceId',
              409
            )
          }
          targetInstanceId = picked.instanceId
        }
        if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
          const perms = c.principal?.subbotPermissions
          if (!perms?.allowDelegate || !perms.allowedDelegateIds.includes(targetInstanceId)) fail('该小毛球未获准向目标 Bot 委派任务', 403)
        }
        if (!c.allowedInstances.some(i => i.id === targetInstanceId)) fail('实例不在当前授权范围', 403)
        if (a.routeReason !== undefined && (typeof a.routeReason !== 'string' || a.routeReason.length > 1000))
          fail('路由依据最多 1000 字符')
        if (a.taskId) {
          const task = scopedTask(c, a.taskId)
          if (task.instanceId !== targetInstanceId || (a.workThreadId && task.workThreadId !== a.workThreadId)) {
            fail('接续任务或工作话题与所选 Bot 不匹配', 403)
          }
        } else if (a.workThreadId) {
          const work = workThread(c, a.workThreadId)
          if (work.instanceId !== targetInstanceId) fail('工作话题不属于所选 Bot', 403)
        }
        const refs = (a.refs ?? []).map((v: any) => ({ type: v?.type, id: v?.id }))
        const auth = c.principal?.backgroundAuth
        const managed = auth?.sourceKind === 'goal' ? currentManagement(c.db, auth.sourceId, auth.sourceRevision) : undefined
        return delegate(
          c.db,
          c.dir,
          {
            ...a,
            managed,
            verbatim: !managed && a.verbatim === true,
            instanceId: targetInstanceId,
            originThreadId: c.thread.id,
            projectId: c.thread.projectId,
            attachmentIds: c.attachmentIds,
            refs: [...c.materials, ...refs]
          },
          c.current.id,
          undefined,
          {
            preauthorizedFactCoordination:
              a.coordination === 'assist' && routineWrite(c, 'task_delegate', { ...a, instanceId: targetInstanceId })
          }
        )
      }
    }
  ),
  define(
    'task_control',
    '补充、转达、停止或检查任务。原生权限确认由用户亲自作出',
    { taskId: 'string', action: 'string', text: 'string', commandId: 'string', replyTo: 'string' },
    ['taskId', 'action'],
    {
      group: 'task',
      confirm: a => a.action !== 'inspect',
      execute: (c, a) => {
        const task = scopedTask(c, a.taskId)
        const { run } = taskView(c.db, task.id)
        if (!run) fail('任务没有可操作的运行')
        if (a.action === 'inspect') return reconcileRun(c.db, run.id, { action: 'inspect' })
        if (a.action === 'message') {
          return sendInput(
            c.db,
            c.dir,
            getThread(c.db, task.workThreadId),
            { text: a.text, replyTo: a.replyTo, refs: c.materials, attachmentIds: c.attachmentIds },
            c.current.id
          )
        }
        if (!['steer', 'cancel', 'resume'].includes(a.action)) fail('需要所有者直接操作该项运行控制', 403)
        return control(
          c.db,
          c.dir,
          run.id,
          { kind: a.action, text: a.text, commandId: a.commandId, refs: c.materials, attachmentIds: c.attachmentIds },
          c.current.id
        )
      }
    }
  )
]
