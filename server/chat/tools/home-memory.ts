import { fail, one } from '../../db/index.ts'
import { offerMemory, saveUserMemory } from '../memory.ts'
import { chatPolicy, define, home, idPath, isSubbot, recordForScope, scopeQuery, trail, type Tool } from './shared.ts'

export const homeMemoryTools: Tool[] = [
  define('home_search', '按关键词查当前范围的来源、笔记、交接和记录', { query: 'string', kind: 'string' }, ['query'], {
    execute: (c, a) => {
      if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
        if (!c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取毛球之家资料', 403)
        if (!c.thread.projectId && !c.principal.subbotPermissions.allowPersonalMemory) fail('此小毛球未获准读取个人资料', 403)
      }
      if (c.model && !c.model.shareAttachments && a.kind === 'source') fail('此模型未获授权读取原件资料', 403)
      const kind = c.model && !c.model.shareAttachments ? 'record' : a.kind
      return home(c, 'GET', '/search', {}, { ...scopeQuery(c), q: a.query, limit: '20', ...(kind ? { kind } : {}) })
    }
  }),
  define('home_get', '读取当前项目简报、记录、已授权来源、附件元数据或空间', { kind: 'string', id: 'string' }, ['kind'], {
    execute: (c, a) => {
      if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
        if (!c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取毛球之家资料', 403)
        if (!c.thread.projectId && !c.principal.subbotPermissions.allowPersonalMemory) fail('此小毛球未获准读取个人资料', 403)
      }
      const project = c.thread.projectId
      if (a.kind === 'record') return recordForScope(c, a.id)
      if (a.kind === 'brief' && project) {
        const {
          project: meta,
          requirements,
          decisions,
          latestWork,
          openItems,
          pendingVerification
        } = home(c, 'GET', '/projects/' + idPath(project) + '/brief')
        return {
          project: meta,
          requirements: requirements.slice(0, 12),
          decisions: decisions.slice(0, 12),
          latestWork: latestWork.slice(0, 12),
          openItems,
          pendingVerification
        }
      }
      if (a.kind === 'space' && project) {
        const p = home(c, 'GET', '/projects/' + idPath(project))
        if (a.id && a.id !== p.spaceId) fail('只能读取当前项目的空间', 403)
        return home(c, 'GET', '/spaces/' + idPath(p.spaceId))
      }
      if (['source', 'attachment'].includes(a.kind)) {
        if (!project && isSubbot(c) && !(a.kind === 'attachment' && c.attachmentIds.includes(a.id))) {
          fail('个人资料必须由用户在本轮显式分享', 403)
        }
        if (c.model && !c.model.shareAttachments) fail('此模型未获授权读取原件资料', 403)
        const original = home(c, 'GET', '/' + a.kind + 's/' + idPath(a.id), {}, project ? { projectId: project, meta: '1' } : { meta: '1' })
        if (!project && (original.projectIds?.length || original.endpointIds?.length)) fail('资料不在个人范围内', 403)
        return a.kind === 'source' ? { ...original, text: original.text.slice(0, 9000), localRef: undefined } : original
      }
      fail('资料类型或范围不支持')
    }
  }),
  define('home_project_create', '使用用户本轮明确指定的名称创建项目及默认空间', { name: 'string' }, ['name'], {
    group: 'homeContent',
    confirm: true,
    execute: (c, a) => {
      if (c.thread.projectId || !a.name.trim() || !c.current.text.includes(a.name.trim())) fail('请在个人主聊明确指定新项目名称', 403)
      if (one(c.db, 'SELECT id FROM projects WHERE name=? LIMIT 1', a.name.trim())) fail('同名项目已存在，请先检查', 409)
      return home(c, 'POST', '/projects', { name: a.name.trim() }, {}, true)
    }
  }),
  define(
    'home_record_save',
    '在当前项目保存记录、待办或交接',
    { type: 'string', body: 'string', refs: 'array', sourceId: 'string', remaining: 'array', version: 'string' },
    ['type', 'body'],
    {
      group: 'homeContent',
      confirm: true,
      project: true,
      execute: (c, a) => {
        if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
          if (!c.principal?.subbotPermissions?.allowHomeWrite) fail('此小毛球未获准写入毛球之家记录', 403)
          if (!['note', 'handoff', 'todo'].includes(String(a.type)))
            fail('小毛球仅可写入普通笔记、待办或交接，不能直接写入项目权威规范或决策', 403)
        }
        if (!['note', 'decision', 'requirement', 'handoff', 'todo'].includes(a.type)) fail('该记录类型需所有者直接操作')
        const author =
          c.actor === 'subbot' || c.principal?.executorKind === 'subbot'
            ? (one(c.db, 'SELECT displayName FROM subbots WHERE id=?', c.principal?.executorId)?.displayName ??
              c.principal?.executorId ??
              '小毛球')
            : '毛球'
        return home(c, 'POST', '/projects/' + idPath(c.thread.projectId) + '/records', {
          type: a.type,
          body: a.body,
          refs: a.refs,
          sourceId: a.sourceId,
          author,
          extra: { ...trail(c), remaining: a.remaining, version: a.version, executorId: c.principal?.executorId ?? 'main' }
        })
      }
    }
  ),
  define(
    'home_record_update',
    '修订当前项目的一条普通记录，保留原版本',
    { id: 'string', expectedRevision: 'integer', body: 'string' },
    ['id', 'expectedRevision', 'body'],
    {
      group: 'homeContent',
      confirm: true,
      project: true,
      execute: (c, a) => {
        const item = recordForScope(c, a.id)
        if (isSubbot(c) && (!c.principal?.subbotPermissions?.allowHomeWrite || !['note', 'handoff', 'todo'].includes(item.type))) {
          fail('此小毛球未获准修改该记录', 403)
        }
        return home(c, 'PATCH', '/records/' + idPath(a.id), { expectedRevision: a.expectedRevision, body: a.body })
      }
    }
  ),
  define(
    'home_collection_entries',
    '查看当前项目集合条目，或按本轮指令新增、更新条目',
    {
      id: 'string',
      action: 'string',
      entryId: 'string',
      expectedRevision: 'integer',
      values: 'object'
    },
    ['id', 'action'],
    {
      project: true,
      confirm: a => a.action !== 'list',
      execute: (c, a) => {
        const { id: projectId, spaceId } = home(c, 'GET', '/projects/' + idPath(c.thread.projectId))
        if (!one(c.db, 'SELECT 1 FROM space_collections WHERE id=? AND space_id=?', a.id, spaceId) || projectId !== c.thread.projectId) {
          fail('集合不在当前项目默认空间', 403)
        }
        const path = '/collections/' + idPath(a.id) + '/entries'
        if (a.action === 'list') {
          if (isSubbot(c) && !c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取项目集合', 403)
          const result = home(c, 'GET', path)
          return { ...result, items: result.items.slice(0, 25) }
        }
        if (!chatPolicy(c.dir).homeContent || (isSubbot(c) && !c.principal?.subbotPermissions?.allowHomeWrite))
          fail('当前未授权修改集合内容', 403)
        if (a.action === 'create') return home(c, 'POST', path, { values: a.values })
        if (a.action === 'update')
          return home(c, 'PATCH', path + '/' + idPath(a.entryId), { expectedRevision: a.expectedRevision, values: a.values })
        fail('集合操作无效')
      }
    }
  ),
  define(
    'home_space_change',
    '预览或应用当前项目的页面、集合和布局操作',
    { mode: 'string', expectedRevision: 'integer', operations: 'array' },
    ['mode', 'expectedRevision', 'operations'],
    {
      group: 'homeSpace',
      confirm: a => a.mode === 'apply',
      project: true,
      execute: (c, a) => {
        if (!['preview', 'apply'].includes(a.mode) || !a.operations.length || a.operations.length > 12) fail('空间操作数量或模式无效')
        const benign = [
          'setSpace',
          'createPage',
          'updatePage',
          'movePage',
          'addBlock',
          'updateBlock',
          'moveBlock',
          'createCollection',
          'updateCollection',
          'addField',
          'toggleModule'
        ]
        if (a.operations.some((op: any) => !benign.includes(op?.op))) fail('删除、恢复、字段转换等操作请通过空间编辑器核对后执行', 403)
        const p = home(c, 'GET', '/projects/' + idPath(c.thread.projectId))
        const endpoint = '/spaces/' + idPath(p.spaceId) + '/changes'
        const preview = home(c, 'POST', endpoint, { ...a, mode: 'preview' })
        return a.mode === 'apply' ? home(c, 'POST', endpoint, a) : preview
      }
    }
  ),
  define('memory_search', '查找当前项目或个人范围内的记忆', { query: 'string' }, ['query'], {
    execute: (c, a) => {
      if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
        if (!c.thread.projectId && !c.principal?.subbotPermissions?.allowPersonalMemory) fail('此小毛球未获准读取个人长期记忆', 403)
        if (c.thread.projectId && !c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取项目资料', 403)
      }
      return home(c, 'GET', '/search', {}, { ...scopeQuery(c), q: a.query, kind: 'record', limit: '20' })
    }
  }),
  define('memory_get', '读取一条当前范围的记忆及修订', { id: 'string' }, ['id'], {
    execute: (c, a) => {
      if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
        if (!c.thread.projectId && !c.principal?.subbotPermissions?.allowPersonalMemory) fail('此小毛球未获准读取个人长期记忆', 403)
        if (c.thread.projectId && !c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取项目资料', 403)
      }
      recordForScope(c, a.id)
      return home(c, 'GET', '/records/' + idPath(a.id), {}, { history: '1' })
    }
  }),
  define(
    'memory_save',
    '保存用户明确要求记住的原话。body 必须是当前用户话语中的原文片段',
    { body: 'string', factKey: 'string', type: 'string', important: 'boolean', validUntil: 'string' },
    ['body'],
    {
      group: 'memory',
      confirm: true,
      execute: (c, a) => {
        if (!a.body.trim() || !c.current.text.includes(a.body.trim())) fail('确认的记忆须引用当前真实用户原话', 403)
        const type = a.type ?? 'preference'
        if (!['preference', 'note', 'decision', 'requirement'].includes(type)) fail('无效记忆分类')
        return saveUserMemory(c.db, c.dir, c.thread, { ...a, type, messageId: c.current.id })
      }
    }
  ),
  define(
    'memory_offer',
    '仅当用户本轮表达稳定信息且允许记忆候选时提议保存，候选仍需人工审阅。',
    { body: 'string', factKey: 'string', type: 'string', important: 'boolean' },
    ['body'],
    {
      group: 'memory',
      allowed: c => chatPolicy(c.dir).memoryCandidates === true && c.actor === 'user',
      execute: (c, a) => offerMemory(c.db, c.thread, c.current, a) ?? { status: 'skipped' }
    }
  ),
  define(
    'memory_update',
    '以本轮用户明确指定的原文更新记忆，保留原修订',
    { id: 'string', expectedRevision: 'integer', body: 'string' },
    ['id', 'expectedRevision', 'body'],
    {
      group: 'memory',
      confirm: true,
      execute: (c, a) => {
        if (!a.body.trim() || !c.current.text.includes(a.body.trim())) fail('须明确说明要更新的记忆和新的原文', 403)
        const saved = recordForScope(c, a.id)
        if (!['preference', 'note', 'decision', 'requirement'].includes(saved.type)) fail('所选记录不属于记忆分类', 403)
        return home(
          c,
          'PATCH',
          '/records/' + idPath(a.id),
          { ...a, confirmation: 'user', extra: { ...saved.extra, ...trail(c) } },
          {},
          true
        )
      }
    }
  ),
  define(
    'memory_forget',
    '遗忘用户明确指定的本范围记忆，保留原件',
    { id: 'string', expectedRevision: 'integer' },
    ['id', 'expectedRevision'],
    {
      group: 'memory',
      confirm: true,
      execute: (c, a) => {
        const saved = recordForScope(c, a.id)
        if (!['preference', 'note', 'decision', 'requirement'].includes(saved.type)) fail('所选记录不属于记忆分类', 403)
        return home(c, 'DELETE', '/records/' + idPath(a.id), { expectedRevision: a.expectedRevision }, {}, true)
      }
    }
  )
]
