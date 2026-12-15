import { fail, one, required } from '../../db/primitives.ts'
import { offerMemory, saveUserMemory } from '../memory.ts'
import { createSchedule, hydrateSchedule, listSchedules, updateSchedule } from '../../automation/index.ts'
import { homeApi } from '../../home/index.ts'
import { assertProjectActive } from '../../home/lifecycle.ts'
import { owner } from '../../db/primitives.ts'
import { listExperiences, publishExperienceToProject, recordExperience, recordExperienceAdoption } from '../../self-improve/experience.ts'
import { chatPolicy, define, home, idPath, isSubbot, recordForScope, scopeQuery, trail, type Core, type Tool } from './shared.ts'

const DEFAULT_PROTECTED_SPACE_FIELDS = ['favorite', 'hidden', 'claimed', 'userNote', 'notes']

function verifyLiveBackgroundSpaceWrite(c: Core, collectionId: string, values: Record<string, unknown>) {
  const bg = c.principal?.backgroundAuth
  if (!bg || !bg.spaceDelivery) fail('后台任务未获准写入项目空间集合', 403)
  let liveSpaceDelivery = bg.spaceDelivery
  if (bg.sourceKind === 'schedule') {
    const row = one(c.db, 'SELECT * FROM automation_schedules WHERE id=?', bg.sourceId)
    const live = hydrateSchedule(row)
    if (!live || live.state !== 'active') fail('自动任务计划已暂停、取消或不存在，已拦截空间写入', 403)
    if (Number(live.revision) !== bg.sourceRevision || Number(live.authScope?.authVersion ?? 1) !== bg.authVersion) {
      fail('自动任务计划授权版本已变更，已拦截旧轮次空间写入', 403)
    }
    if (live.authScope?.expiresAt && Date.parse(String(live.authScope.expiresAt)) <= Date.now()) {
      fail('自动任务计划授权已到期，已拦截空间写入', 403)
    }
    if ((live.projectId ?? null) !== (c.thread.projectId ?? null)) fail('计划所属项目与当前范围不一致', 403)
    if (!live.authScope?.spaceDelivery) fail('该计划未授权写入空间集合', 403)
    liveSpaceDelivery = live.authScope.spaceDelivery
  } else if (bg.sourceKind === 'goal') {
    const liveGoal = one(c.db, 'SELECT status, revision, projectId FROM goals WHERE id=?', bg.sourceId)
    if (!liveGoal || liveGoal.status !== 'running' || Number(liveGoal.revision) !== bg.sourceRevision) {
      fail('持续目标状态或版本已变更，已拦截空间写入', 403)
    }
    if ((liveGoal.projectId ?? null) !== (c.thread.projectId ?? null)) fail('目标所属项目与当前范围不一致', 403)
  }

  const allowedCollections = new Set<string>([
    liveSpaceDelivery.collectionId,
    ...(liveSpaceDelivery.issueCollectionId ? [liveSpaceDelivery.issueCollectionId] : [])
  ])
  if (!allowedCollections.has(collectionId)) {
    fail('目标集合不在当前后台计划授权范围内', 403)
  }
  const isIssueCollection = liveSpaceDelivery.issueCollectionId && collectionId === liveSpaceDelivery.issueCollectionId
  const allowedFields = isIssueCollection ? undefined : liveSpaceDelivery.allowedFields
  const protectedFields = isIssueCollection ? [] : (liveSpaceDelivery.protectedFields ?? DEFAULT_PROTECTED_SPACE_FIELDS)

  if (allowedFields?.length) {
    const allowSet = new Set(allowedFields)
    for (const k of Object.keys(values)) {
      if (!allowSet.has(k)) fail(`字段 ${k} 不在计划授权可写字段范围内`, 403)
    }
  }
  const protSet = new Set(protectedFields)
  for (const k of Object.keys(values)) {
    if (protSet.has(k)) fail(`字段 ${k} 为用户保留字段，后台刷新禁止覆写`, 403)
  }
  return { allowedFields, protectedFields }
}

const GENERIC_DYNAMIC_ITEM_FIELDS = [
  { id: 'title', name: '标题', type: 'text' },
  { id: 'category', name: '分类', type: 'text' },
  { id: 'summary', name: '摘要/要点', type: 'text' },
  { id: 'status', name: '状态', type: 'select', options: ['待核实', '进行中', '已核实', '已归档'] },
  { id: 'sourceUrl', name: '来源链接', type: 'text' },
  { id: 'verifiedAt', name: '核实时间', type: 'text' },
  { id: 'issueDate', name: '记录日期', type: 'date' },
  { id: 'userNote', name: '我的备注', type: 'text' }
]

const RESEARCH_DYNAMIC_ITEM_FIELDS = [
  { id: 'title', name: '主题/对象', type: 'text' },
  { id: 'vendor', name: '厂商/主体', type: 'text' },
  { id: 'category', name: '分类', type: 'text' },
  { id: 'version', name: '版本/发布日期', type: 'text' },
  { id: 'pricing', name: '价格与额度', type: 'text' },
  { id: 'capabilities', name: '核心能力/特点', type: 'text' },
  { id: 'sourceUrl', name: '来源链接', type: 'text' },
  { id: 'sourceType', name: '来源类型', type: 'text' },
  { id: 'status', name: '核验状态', type: 'select', options: ['已核实', '待核实', '存在冲突', '已过时'] },
  { id: 'verifiedAt', name: '检索/核验日期', type: 'text' },
  { id: 'issueDate', name: '记录日期', type: 'date' },
  { id: 'notes', name: '冲突与变更备注', type: 'text' }
]

const TRACKER_DYNAMIC_ITEM_FIELDS = [
  { id: 'title', name: '问题/条目名称', type: 'text' },
  { id: 'module', name: '模块/版本', type: 'text' },
  { id: 'severity', name: '优先级/严重度', type: 'select', options: ['高', '中', '低'] },
  { id: 'status', name: '处理状态', type: 'select', options: ['待排查', '处理中', '已修复', '已关闭'] },
  { id: 'repro', name: '复现/细节', type: 'text' },
  { id: 'sourceUrl', name: '相关链接', type: 'text' },
  { id: 'issueDate', name: '更新日期', type: 'date' },
  { id: 'userNote', name: '我的备注', type: 'text' }
]

function sanitizeCustomDynamicFields(rawFields: unknown) {
  if (!Array.isArray(rawFields) || !rawFields.length || rawFields.length > 30) {
    fail('fields 须为 1 到 30 个合法字段定义')
  }
  const allowedTypes = new Set(['text', 'date', 'select', 'number', 'attachment', 'record'])
  const seenIds = new Set<string>()
  return rawFields.map((item: any, idx: number) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(`fields[${idx}] 须为对象`)
    const fid =
      typeof item.id === 'string' && /^[\p{L}\p{N}_.-]{1,60}$/u.test(item.id.trim()) ? item.id.trim() : fail(`fields[${idx}].id 无效`)
    if (seenIds.has(fid)) fail(`字段 ID 重复：${fid}`)
    seenIds.add(fid)
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : fid
    const type =
      typeof item.type === 'string' && allowedTypes.has(item.type)
        ? item.type
        : fail(`fields[${idx}].type 须为 text/date/select/number/attachment/record`)
    const options =
      type === 'select' && Array.isArray(item.options) && item.options.length
        ? [
            ...new Set<string>(
              item.options
                .map((v: unknown) => String(v ?? '').trim())
                .filter(Boolean)
                .slice(0, 30)
            )
          ]
        : undefined
    return { id: fid, name, type, ...(options?.length ? { options } : {}) }
  })
}

const DEFAULT_DYNAMIC_ITEM_FIELDS = [
  { id: 'title', name: '标题', type: 'text' },
  { id: 'channel', name: '渠道', type: 'text' },
  { id: 'benefit', name: '权益', type: 'text' },
  { id: 'period', name: '活动期', type: 'text' },
  { id: 'claimed', name: '已领取', type: 'select', options: ['否', '是'] },
  { id: 'category', name: '类别', type: 'select', options: ['AI额度', '云服务器', '开发工具', '综合优惠', '其他'] },
  { id: 'sourceUrl', name: '来源链接', type: 'text' },
  { id: 'eligibility', name: '资格/地区', type: 'text' },
  { id: 'costAndLimits', name: '费用与限制', type: 'text' },
  { id: 'status', name: '有效状态', type: 'select', options: ['有效', '即将截止', '已失效', '待核实'] },
  { id: 'deadline', name: '截止时间', type: 'text' },
  { id: 'verifiedAt', name: '核实时间', type: 'text' },
  { id: 'issueDate', name: '本期日期', type: 'date' },
  { id: 'favorite', name: '收藏', type: 'select', options: ['否', '是'] },
  { id: 'hidden', name: '忽略', type: 'select', options: ['否', '是'] },
  { id: 'userNote', name: '我的备注', type: 'text' }
]

const DEFAULT_DYNAMIC_ITEM_WRITABLE_FIELDS = [
  'title',
  'category',
  'sourceUrl',
  'eligibility',
  'costAndLimits',
  'status',
  'deadline',
  'verifiedAt',
  'issueDate'
]

const DEFAULT_ISSUE_LOG_FIELDS = [
  { id: 'issueDate', name: '期次日期', type: 'date' },
  { id: 'status', name: '交付状态', type: 'select', options: ['已交付', '零新增', '部分失败', '失败'] },
  { id: 'itemCount', name: '本期条目数', type: 'number' },
  { id: 'sourceSummary', name: '来源检查', type: 'text' },
  { id: 'summary', name: '本期摘要', type: 'text' },
  { id: 'entryRefs', name: '条目引用', type: 'text' }
]

export const homeMemoryTools: Tool[] = [
  define(
    'home_search',
    '按关键词查当前范围的来源、笔记、经验、交接、记录、集合条目或附件元数据',
    {
      query: 'string',
      kind: 'string',
      recordType: 'string',
      status: 'string',
      collectionId: 'string',
      limit: 'integer'
    },
    ['query'],
    {
      execute: (c, a) => {
        if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
          if (!c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取毛球之家资料', 403)
          if (!c.thread.projectId && !c.principal.subbotPermissions.allowPersonalMemory) fail('此小毛球未获准读取个人资料', 403)
        }
        if (c.model && !c.model.shareAttachments && ['source', 'attachment'].includes(String(a.kind ?? ''))) {
          fail('此模型未获授权读取原件资料', 403)
        }
        const kind = c.model && !c.model.shareAttachments && !['record', 'entry'].includes(String(a.kind ?? '')) ? 'record' : a.kind
        const limit = typeof a.limit === 'number' && Number.isSafeInteger(a.limit) ? String(Math.max(1, Math.min(50, a.limit))) : '20'
        return home(
          c,
          'GET',
          '/search',
          {},
          {
            ...scopeQuery(c),
            q: a.query,
            limit,
            ...(kind ? { kind } : {}),
            ...(a.recordType ? { recordType: a.recordType } : {}),
            ...(a.status ? { status: a.status } : {}),
            ...(a.collectionId ? { collectionId: a.collectionId } : {})
          }
        )
      }
    }
  ),
  define(
    'home_get',
    '读取项目简报（brief）、空间（space，个人聊天默认读取个人空间 personal）、记录（record，可选 includeHistory）、来源（source）或附件元数据（attachment）。个人主聊查询项目数据时请显式传 projectId。',
    { kind: 'string', id: 'string', includeHistory: 'boolean' },
    ['kind'],
    {
      execute: (c, a) => {
        if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
          if (!c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取毛球之家资料', 403)
          if (!c.thread.projectId && !c.principal.subbotPermissions.allowPersonalMemory) fail('此小毛球未获准读取个人资料', 403)
        }
        const kind = String(a.kind ?? '').trim()
        const validKinds = ['brief', 'space', 'record', 'source', 'attachment']
        if (!validKinds.includes(kind)) {
          fail(`home_get 的 kind "${kind}" 无效；合法值为：${validKinds.join(' | ')}`, 400)
        }
        const project = c.thread.projectId
        if (kind === 'record') {
          if (!a.id) fail('home_get(kind="record") 需要提供记录 id', 400)
          const rec = recordForScope(c, a.id)
          if (a.includeHistory === true) return home(c, 'GET', '/records/' + idPath(a.id), {}, { history: '1' })
          return rec
        }
        if (kind === 'brief') {
          if (!project) {
            fail(
              '读取项目简报（kind="brief"）需要项目范围：请在项目话题调用，或在个人主聊中传入已授权的 projectId（可先用 home_project_find 获取）',
              400
            )
          }
          const {
            project: meta,
            requirements,
            decisions,
            experiences,
            latestWork,
            handoffs,
            openItems,
            verified,
            claimedVerification,
            pendingVerification,
            conflicts,
            nextSteps,
            authoritativeSpecs
          } = home(c, 'GET', '/projects/' + idPath(project) + '/brief')
          return {
            project: meta,
            authoritativeSpecs,
            requirements: requirements.slice(0, 12),
            decisions: decisions.slice(0, 12),
            experiences: (experiences ?? []).slice(0, 8),
            handoffs: (handoffs ?? []).slice(0, 6),
            latestWork: latestWork.slice(0, 12),
            openItems,
            verified: (verified ?? []).slice(0, 12),
            claimedVerification: (claimedVerification ?? []).slice(0, 12),
            pendingVerification,
            conflicts: (conflicts ?? []).slice(0, 8),
            nextSteps: (nextSteps ?? []).slice(0, 12)
          }
        }
        if (kind === 'space') {
          if (!project) {
            if (isSubbot(c)) fail('小毛球读取项目空间需要明确的项目范围', 403)
            if (a.id && a.id !== 'personal') fail('个人范围仅可读取个人空间（personal），读取项目空间请传 projectId', 403)
            return home(c, 'GET', '/spaces/personal')
          }
          const p = home(c, 'GET', '/projects/' + idPath(project))
          if (a.id && a.id !== p.spaceId) fail('只能读取当前项目的空间', 403)
          return home(c, 'GET', '/spaces/' + idPath(p.spaceId))
        }
        if (['source', 'attachment'].includes(kind)) {
          if (!a.id) fail(`home_get(kind="${kind}") 需要提供 id`, 400)
          if (!project && isSubbot(c) && !(kind === 'attachment' && c.attachmentIds.includes(a.id))) {
            fail('个人资料必须由用户在本轮显式分享', 403)
          }
          if (c.model && !c.model.shareAttachments) fail('此模型未获授权读取原件资料', 403)
          const original = home(c, 'GET', '/' + kind + 's/' + idPath(a.id), {}, project ? { projectId: project, meta: '1' } : { meta: '1' })
          if (!project && (original.projectIds?.length || original.endpointIds?.length)) fail('资料不在个人范围内', 403)
          return kind === 'source' ? { ...original, text: original.text.slice(0, 9000), localRef: undefined } : original
        }
        fail('资料类型或范围不支持')
      }
    }
  ),
  define('home_project_create', '使用用户本轮明确指定的名称和可选别名创建项目及默认空间', { name: 'string', aliases: 'array' }, ['name'], {
    group: 'homeContent',
    confirm: true,
    execute: (c, a) => {
      if (c.thread.projectId || !a.name.trim() || !c.current.text.includes(a.name.trim())) fail('请在个人主聊明确指定新项目名称', 403)
      if (one(c.db, 'SELECT id FROM projects WHERE name=? LIMIT 1', a.name.trim())) fail('同名项目已存在，请先检查', 409)
      return home(c, 'POST', '/projects', { name: a.name.trim(), aliases: a.aliases }, {}, true)
    }
  }),
  define(
    'home_record_save',
    '在当前项目保存记录、经验、待办或交接（支持 factKey 幂等 upsert、validUntil 有效期、supersedes 取代旧记录）',
    {
      type: 'string',
      body: 'string',
      refs: 'array',
      sourceId: 'string',
      factKey: 'string',
      upsert: 'boolean',
      validUntil: 'string',
      verifiedAt: 'string',
      supersedes: 'string',
      remaining: 'array',
      version: 'string'
    },
    ['type', 'body'],
    {
      group: 'homeContent',
      confirm: true,
      project: true,
      execute: (c, a) => {
        if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
          if (!c.principal?.subbotPermissions?.allowHomeWrite) fail('此小毛球未获准写入毛球之家记录', 403)
          if (!['note', 'handoff', 'todo', 'experience'].includes(String(a.type)))
            fail('小毛球仅可写入普通笔记、待办、经验候选或交接，不能直接写入项目权威规范或决策', 403)
        }
        if (!['note', 'decision', 'requirement', 'handoff', 'todo', 'experience'].includes(a.type)) fail('该记录类型需所有者直接操作')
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
          ...(a.factKey !== undefined ? { factKey: a.factKey } : {}),
          ...(a.upsert === true ? { upsert: true } : {}),
          ...(a.validUntil !== undefined ? { validUntil: a.validUntil } : {}),
          ...(a.verifiedAt !== undefined ? { verifiedAt: a.verifiedAt } : {}),
          ...(a.supersedes !== undefined ? { supersedes: a.supersedes } : {}),
          author,
          sourceType: isSubbot(c) ? 'bot_claim' : undefined,
          extra: { ...trail(c), remaining: a.remaining, version: a.version, executorId: c.principal?.executorId ?? 'main' }
        })
      }
    }
  ),
  define(
    'home_record_update',
    '修订当前项目的一条普通记录（可更新正文、有效期、核验时间或状态），保留原版本',
    {
      id: 'string',
      expectedRevision: 'integer',
      body: 'string',
      validUntil: 'string',
      verifiedAt: 'string',
      status: 'string',
      factKey: 'string'
    },
    ['id', 'expectedRevision', 'body'],
    {
      group: 'homeContent',
      confirm: true,
      project: true,
      execute: (c, a) => {
        const item = recordForScope(c, a.id)
        if (
          isSubbot(c) &&
          (!c.principal?.subbotPermissions?.allowHomeWrite || !['note', 'handoff', 'todo', 'experience'].includes(item.type))
        ) {
          fail('此小毛球未获准修改该记录', 403)
        }
        return home(c, 'PATCH', '/records/' + idPath(a.id), {
          expectedRevision: a.expectedRevision,
          body: a.body,
          ...(a.validUntil !== undefined ? { validUntil: a.validUntil } : {}),
          ...(a.verifiedAt !== undefined ? { verifiedAt: a.verifiedAt } : {}),
          ...(a.status !== undefined ? { status: a.status } : {}),
          ...(a.factKey !== undefined ? { factKey: a.factKey } : {})
        })
      }
    }
  ),
  define(
    'home_collection_entries',
    '查看当前范围有效集合条目（includeHistory 含过期项），或按授权新增、更新、按稳定键 upsert。优惠条目填 channel、benefit、eligibility、period 区分渠道、权益、条件、活动期。保留用户领取、收藏、忽略与手改字段。',
    {
      id: 'string',
      action: 'string',
      entryId: 'string',
      includeHistory: 'boolean',
      sourceKey: 'string',
      expectedRevision: 'integer',
      values: 'object',
      search: 'string',
      sortBy: 'string',
      sortDir: 'string',
      limit: 'integer',
      offset: 'integer'
    },
    ['id', 'action'],
    {
      confirm: a => a.action !== 'list',
      execute: (c, a) => {
        let spaceId = 'personal'
        if (c.thread.projectId) {
          const { id: projectId, spaceId: pidSpace } = home(c, 'GET', '/projects/' + idPath(c.thread.projectId))
          if (projectId !== c.thread.projectId) fail('集合不在当前项目默认空间', 403)
          spaceId = pidSpace
        } else if (isSubbot(c)) {
          fail('小毛球操作集合需要明确的项目范围', 403)
        }
        if (!one(c.db, 'SELECT 1 FROM space_collections WHERE id=? AND space_id=?', a.id, spaceId)) {
          fail('集合不在当前范围的空间中', 403)
        }
        const path = '/collections/' + idPath(a.id) + '/entries'
        if (a.action === 'list') {
          if (isSubbot(c) && !c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取项目集合', 403)
          const query: Record<string, string> = {}
          if (!a.includeHistory) query.current = '1'
          if (a.search) query.search = String(a.search)
          if (a.sortBy) query.sortBy = String(a.sortBy)
          if (a.sortDir) query.sortDir = String(a.sortDir)
          if (typeof a.limit === 'number' && Number.isSafeInteger(a.limit)) query.limit = String(Math.max(1, Math.min(100, a.limit)))
          if (typeof a.offset === 'number' && Number.isSafeInteger(a.offset)) query.offset = String(Math.max(0, a.offset))
          const result = home(c, 'GET', path, {}, query)
          return query.limit ? result : { ...result, items: result.items.slice(0, 50) }
        }
        const isBackgroundSpaceWrite = c.actor === 'system' && Boolean(c.principal?.backgroundAuth?.spaceDelivery)
        if (isBackgroundSpaceWrite) {
          if (isSubbot(c) && !c.principal?.subbotPermissions?.allowHomeWrite) fail('此小毛球未获准写入项目集合', 403)
          const vals =
            a.values && typeof a.values === 'object' && !Array.isArray(a.values)
              ? (a.values as Record<string, unknown>)
              : fail('values 须为对象')
          const { allowedFields, protectedFields } = verifyLiveBackgroundSpaceWrite(c, String(a.id), vals)
          const bgMeta = {
            updatedBy: c.principal?.executorId ?? 'main',
            updatedOrigin: c.principal?.backgroundAuth?.sourceKind ?? 'background'
          }
          if (a.action === 'upsert' || (a.action === 'create' && a.sourceKey)) {
            if (!a.sourceKey && !vals.sourceUrl) fail('upsert 操作需要提供稳定的 sourceKey（官方活动 ID 或规范链接）')
            return home(c, 'POST', path + '/upsert', {
              values: vals,
              sourceKey: a.sourceKey ?? vals.sourceUrl,
              upsert: true,
              preserveUserFields: true,
              allowedFields,
              protectedFields,
              ...bgMeta
            })
          }
          if (a.action === 'create') {
            return home(c, 'POST', path, {
              values: vals,
              preserveUserFields: true,
              allowedFields,
              protectedFields,
              ...bgMeta
            })
          }
          if (a.action === 'update') {
            return home(c, 'PATCH', path + '/' + idPath(a.entryId), {
              expectedRevision: a.expectedRevision,
              values: vals,
              preserveUserFields: true,
              allowedFields,
              protectedFields,
              ...bgMeta
            })
          }
          fail('集合操作无效')
        }
        if (!chatPolicy(c.dir).homeContent || (isSubbot(c) && !c.principal?.subbotPermissions?.allowHomeWrite))
          fail('当前未授权修改集合内容', 403)
        const recordUserEdits = c.actor === 'user'
        const meta = {
          updatedBy: c.principal?.executorId ?? (c.actor === 'user' ? 'user' : 'main'),
          updatedOrigin: c.actor === 'user' ? 'user' : 'bot'
        }
        if (a.action === 'upsert') {
          return home(c, 'POST', path + '/upsert', { values: a.values, sourceKey: a.sourceKey, upsert: true, recordUserEdits, ...meta })
        }
        if (a.action === 'create') return home(c, 'POST', path, { values: a.values, sourceKey: a.sourceKey, recordUserEdits, ...meta })
        if (a.action === 'update')
          return home(c, 'PATCH', path + '/' + idPath(a.entryId), {
            expectedRevision: a.expectedRevision,
            values: a.values,
            recordUserEdits,
            ...meta
          })
        fail('集合操作无效')
      }
    }
  ),
  define(
    'home_dynamic_space_setup',
    'action=status 只查状态。仅明确立项才用 setup，更新已有空间用 update。仅明确长期订阅才指定 createSchedule=true 或周期参数。优惠使用 template=deals。重复兴趣、搜索、备忘均不立项。',
    {
      action: 'string',
      projectId: 'string',
      projectName: 'string',
      topic: 'string',
      template: 'string',
      fields: 'array',
      protectedFields: 'array',
      views: 'array',
      collectionName: 'string',
      issueCollectionName: 'string',
      createSchedule: 'boolean',
      deferSchedule: 'boolean',
      deferUntilGoalAccepted: 'string',
      scheduleId: 'string',
      scheduleName: 'string',
      instruction: 'string',
      triggerKind: 'string',
      triggerConfig: 'object',
      timezone: 'string',
      notifyPolicy: 'string',
      executorBotId: 'string',
      allowedDomains: 'array',
      seedUrls: 'array',
      budgetConfig: 'object',
      budgetPreset: 'string'
    },
    ['action'],
    {
      allowed: c => c.actor === 'user',
      confirm: a => String(a.action) !== 'status',
      execute: (c, a) => {
        if (c.model && !c.model.shareProject) fail('当前模型未获授权读写项目空间', 403)
        const action = String(a.action)
        if (!['setup', 'update', 'status'].includes(action)) fail('action 须为 setup、update 或 status')
        const callOwnerHome = (method: string, path: string, body: object = {}, query: Record<string, string> = {}) => {
          const res = homeApi(c.db, { method, path, body, dataDir: c.dir, principal: owner, query: new URLSearchParams(query) })
          if (res === undefined) fail('空间接口不存在', 404)
          return res
        }

        // Resolve existing project by explicit projectId, current thread projectId, or exact projectName
        let projectRow: any = null
        if (a.projectId) {
          if (c.thread.projectId && c.thread.projectId !== a.projectId) fail('当前项目话题不能访问其他项目的动态空间', 403)
          projectRow = one(c.db, 'SELECT * FROM projects WHERE id=?', required(a.projectId, 'projectId'))
          if (!projectRow) fail('指定项目不存在', 404)
        } else if (c.thread.projectId) {
          projectRow = one(c.db, 'SELECT * FROM projects WHERE id=?', c.thread.projectId)
        } else if (typeof a.projectName === 'string' && a.projectName.trim()) {
          const matches = c.db
            .prepare("SELECT * FROM projects WHERE name=? OR ? IN (SELECT value FROM json_each(binding,'$.aliases')) LIMIT 2")
            .all(a.projectName.trim(), a.projectName.trim())
          if (matches.length > 1) fail('找到多个同名项目，请核对后指定 projectId', 409)
          projectRow = matches[0]
        }

        if (action === 'status') {
          if (!projectRow) return { found: false, message: '尚未建立对应的动态空间项目' }
          const space = callOwnerHome('GET', '/spaces/' + idPath(projectRow.space_id))
          const schedules = listSchedules(c.db, { projectId: projectRow.id, hasProjectFilter: true }).filter((s: any) =>
            Boolean(s.authScope?.spaceDelivery)
          )
          return {
            found: true,
            state: projectRow.lifecycle ? JSON.parse(projectRow.lifecycle).state : 'active',
            projectId: projectRow.id,
            projectName: projectRow.name,
            spaceId: space.id,
            pageId: space.structure.pages[0]?.id ?? null,
            collections: space.structure.collections.map((col: any) => ({
              id: col.id,
              name: col.name,
              entryCount: Number(one(c.db, 'SELECT count(*) AS n FROM collection_entries WHERE collection_id=?', col.id)?.n ?? 0)
            })),
            schedules: schedules.map((s: any) => ({
              id: s.id,
              name: s.name,
              state: s.state,
              triggerKind: s.triggerKind,
              triggerConfig: s.triggerConfig,
              timezone: s.timezone,
              nextRunAt: s.nextRunAt,
              lastRunAt: s.lastRunAt,
              lastOutcome: s.lastOutcome,
              lastError: s.lastError,
              spaceDelivery: s.authScope?.spaceDelivery ?? null,
              webSearch: s.authScope?.webSearch ?? null
            }))
          }
        }

        if (action === 'update' && !projectRow) fail('未找到待更新项目，请先核对项目', 404)
        if (!projectRow && !a.projectName?.trim()) fail('建立项目需要明确项目名称')
        if (projectRow) assertProjectActive(c.db, projectRow.id)
        const projectName =
          typeof a.projectName === 'string' && a.projectName.trim() ? a.projectName.trim().slice(0, 80) : (projectRow?.name ?? '动态空间')
        const topic =
          typeof a.topic === 'string' && a.topic.trim()
            ? a.topic.trim().slice(0, 400)
            : typeof a.instruction === 'string' && a.instruction.trim()
              ? a.instruction.trim().slice(0, 400)
              : projectName
        const collectionName =
          typeof a.collectionName === 'string' && a.collectionName.trim() ? a.collectionName.trim().slice(0, 60) : '条目列表'
        const issueCollectionName =
          typeof a.issueCollectionName === 'string' && a.issueCollectionName.trim() ? a.issueCollectionName.trim().slice(0, 60) : '期次记录'

        let reusedProject = Boolean(projectRow)
        if (!projectRow) {
          const created = callOwnerHome('POST', '/projects', { name: projectName })
          projectRow = one(c.db, 'SELECT * FROM projects WHERE id=?', created.id)
        }
        const projectId = String(projectRow.id)
        const spaceId = String(projectRow.space_id)
        let space = callOwnerHome('GET', '/spaces/' + idPath(spaceId))

        // Reuse existing spaceDelivery schedule if present for this project
        const existingSchedules = listSchedules(c.db, { projectId, hasProjectFilter: true }).filter(
          (s: any) => s.state !== 'cancelled' && Boolean(s.authScope?.spaceDelivery)
        )
        if (!a.scheduleId && existingSchedules.length > 1) fail('项目存在多份动态计划，请指定 scheduleId', 409)
        const existingSchedule = a.scheduleId ? existingSchedules.find((s: any) => s.id === a.scheduleId) : (existingSchedules[0] ?? null)
        if (a.scheduleId && !existingSchedule) fail('指定的计划不存在或不在此项目中', 404)
        const scheduleRequested =
          a.createSchedule !== false &&
          Boolean(a.createSchedule || a.deferSchedule || a.deferUntilGoalAccepted || a.triggerKind || a.triggerConfig || a.scheduleId)

        let itemCol = existingSchedule?.authScope?.spaceDelivery?.collectionId
          ? space.structure.collections.find((col: any) => col.id === existingSchedule.authScope.spaceDelivery.collectionId)
          : space.structure.collections.find((col: any) => col.name === collectionName)
        let issueCol = existingSchedule?.authScope?.spaceDelivery?.issueCollectionId
          ? space.structure.collections.find((col: any) => col.id === existingSchedule.authScope.spaceDelivery.issueCollectionId)
          : space.structure.collections.find((col: any) => col.name === issueCollectionName)

        const reusedCollection = Boolean(itemCol)
        const ops: any[] = []
        const firstPageId = space.structure.pages[0]?.id
        const itemColId = itemCol?.id ?? 'items_' + projectId.slice(0, 8)
        const issueColId = issueCol?.id ?? 'issues_' + projectId.slice(0, 8)

        const templateRaw = typeof a.template === 'string' ? a.template.trim().toLowerCase() : ''
        const isDealsIntent =
          templateRaw === 'deals' ||
          (!templateRaw && !Array.isArray(a.fields) && /(优惠|羊毛|折扣|免费额度|活动|促销|deal|coupon)/i.test(`${projectName} ${topic}`))
        const chosenFields = Array.isArray(a.fields)
          ? sanitizeCustomDynamicFields(a.fields)
          : isDealsIntent
            ? DEFAULT_DYNAMIC_ITEM_FIELDS
            : templateRaw === 'research'
              ? RESEARCH_DYNAMIC_ITEM_FIELDS
              : templateRaw === 'tracker'
                ? TRACKER_DYNAMIC_ITEM_FIELDS
                : GENERIC_DYNAMIC_ITEM_FIELDS

        if (!itemCol) {
          ops.push({
            op: 'createCollection',
            collection: { id: itemColId, name: collectionName, fields: chosenFields }
          })
          if (firstPageId) {
            const hasIssueDate = chosenFields.some(f => f.id === 'issueDate')
            const hasFavorite = chosenFields.some(f => f.id === 'favorite')
            if (Array.isArray(a.views) && a.views.length) {
              for (const v of a.views.slice(0, 4)) {
                if (!v || typeof v !== 'object') continue
                ops.push({
                  op: 'addBlock',
                  pageId: firstPageId,
                  block: {
                    title: typeof v.title === 'string' && v.title.trim() ? v.title.trim().slice(0, 60) : collectionName,
                    type: 'collection',
                    config: {
                      collectionId: itemColId,
                      view: v.view === 'list' ? 'list' : 'table',
                      ...(v.sort && typeof v.sort === 'object' ? { sort: v.sort } : {}),
                      ...(v.filter && typeof v.filter === 'object' ? { filter: v.filter } : {})
                    }
                  }
                })
              }
            } else {
              ops.push({
                op: 'addBlock',
                pageId: firstPageId,
                block: {
                  title: `${collectionName}（全部与筛选）`,
                  type: 'collection',
                  config: {
                    collectionId: itemColId,
                    view: 'table',
                    ...(hasIssueDate ? { sort: { fieldId: 'issueDate', direction: 'desc' } } : {})
                  }
                }
              })
              if (hasFavorite) {
                ops.push({
                  op: 'addBlock',
                  pageId: firstPageId,
                  block: {
                    title: '已收藏',
                    type: 'collection',
                    config: { collectionId: itemColId, view: 'list', filter: { fieldId: 'favorite', value: '是' } }
                  }
                })
              }
            }
          }
        }
        if (!issueCol && scheduleRequested) {
          ops.push({
            op: 'createCollection',
            collection: { id: issueColId, name: issueCollectionName, fields: DEFAULT_ISSUE_LOG_FIELDS }
          })
          if (firstPageId) {
            ops.push({
              op: 'addBlock',
              pageId: firstPageId,
              block: {
                title: '往期记录',
                type: 'collection',
                config: { collectionId: issueColId, view: 'list', sort: { fieldId: 'issueDate', direction: 'desc' } }
              }
            })
          }
        }
        if (ops.length) {
          space = callOwnerHome('POST', '/spaces/' + idPath(spaceId) + '/changes', {
            mode: 'apply',
            expectedRevision: space.revision,
            operations: ops
          })
          itemCol = space.structure.collections.find((col: any) => col.id === itemColId)
          issueCol = space.structure.collections.find((col: any) => col.id === issueColId)
        }

        // Only allow writing fields that actually exist on the collection and are not protected user fields
        const itemFieldIds = (itemCol?.fields ?? []).map((f: any) => String(f.id))
        const requestedProtected = Array.isArray(a.protectedFields)
          ? a.protectedFields.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
          : DEFAULT_PROTECTED_SPACE_FIELDS.filter(fid => itemFieldIds.includes(fid))
        const protectedFields = [
          ...new Set([...requestedProtected, ...['favorite', 'claimed', 'hidden', 'userNote'].filter(k => itemFieldIds.includes(k))])
        ]
        const allowedFields = itemFieldIds.filter((fid: string) => !protectedFields.includes(fid))
        const effectiveAllowedFields = allowedFields.length ? allowedFields : DEFAULT_DYNAMIC_ITEM_WRITABLE_FIELDS

        if (!scheduleRequested && (!existingSchedule || action === 'setup' || a.createSchedule === false)) {
          return {
            projectId,
            projectName: projectRow.name,
            spaceId,
            pageId: space.structure.pages[0]?.id ?? null,
            collectionId: String(itemCol.id),
            fields: itemCol?.fields ?? chosenFields,
            issueCollectionId: issueCol ? String(issueCol.id) : null,
            scheduleId: existingSchedule?.id ?? null,
            schedule: existingSchedule ? { id: existingSchedule.id, state: existingSchedule.state } : null,
            reusedProject,
            reusedCollection,
            reusedSchedule: Boolean(existingSchedule)
          }
        }

        const spaceDelivery = {
          projectId,
          spaceId,
          collectionId: String(itemCol.id),
          issueCollectionId: issueCol ? String(issueCol.id) : null,
          allowedFields: effectiveAllowedFields,
          protectedFields,
          requireDeliveryCheck: true
        }
        const existingWeb = existingSchedule?.authScope?.webSearch ?? null
        const effectiveTopic = typeof a.topic === 'string' && a.topic.trim() ? a.topic.trim().slice(0, 400) : (existingWeb?.topic ?? topic)
        const effectiveAllowedDomains =
          a.allowedDomains !== undefined
            ? Array.isArray(a.allowedDomains) && a.allowedDomains.length
              ? a.allowedDomains
              : undefined
            : existingWeb?.allowedDomains
        const effectiveSeedUrls =
          a.seedUrls !== undefined ? (Array.isArray(a.seedUrls) && a.seedUrls.length ? a.seedUrls : undefined) : existingWeb?.seedUrls
        const webSearch = {
          enabled: true,
          topic: effectiveTopic,
          ...(effectiveAllowedDomains?.length ? { allowedDomains: effectiveAllowedDomains } : {}),
          ...(effectiveSeedUrls?.length ? { seedUrls: effectiveSeedUrls } : {})
        }
        const defaultInstruction = `围绕主题「${effectiveTopic}」检索最新公开信息并核实有效性与条件，使用 home_collection_entries(action="upsert", id="${itemCol.id}", sourceKey=官方ID或规范链接) 将核实后的条目写入空间集合（未知限制明确写“未知”，不覆盖用户保留字段），最后简明汇报本期新增、更新与来源检查结果。`
        const scheduleInstruction =
          typeof a.instruction === 'string' && a.instruction.trim()
            ? a.instruction.trim()
            : defaultInstruction +
              (itemFieldIds.includes('claimed')
                ? '每次写入同时填写 channel 渠道、benefit 权益、eligibility 适用条件和 period 活动期。已失效只改状态，保留用户领取记录。'
                : '')
        const scheduleName =
          typeof a.scheduleName === 'string' && a.scheduleName.trim() ? a.scheduleName.trim() : `${projectName} · 自动更新`
        const allowedTools = ['home_get', 'home_collection_entries', 'web__search', 'web__read', 'web__read_many', 'utility_clock']

        let schedule: any
        let reusedSchedule = false
        if (existingSchedule) {
          reusedSchedule = true
          schedule = updateSchedule(
            c.db,
            existingSchedule.id,
            {
              ...(a.scheduleName !== undefined ? { name: scheduleName } : {}),
              ...(a.instruction !== undefined || a.topic !== undefined ? { instruction: scheduleInstruction } : {}),
              ...(a.triggerKind !== undefined ? { triggerKind: a.triggerKind } : {}),
              ...(a.triggerConfig !== undefined ? { triggerConfig: a.triggerConfig } : {}),
              ...(a.timezone !== undefined ? { timezone: a.timezone } : {}),
              ...(a.notifyPolicy !== undefined ? { notifyPolicy: a.notifyPolicy } : {}),
              ...(a.executorBotId !== undefined ? { executorBotId: a.executorBotId } : {}),
              ...(a.budgetConfig !== undefined ? { budgetConfig: a.budgetConfig } : {}),
              ...(a.budgetPreset !== undefined ? { budgetPreset: a.budgetPreset } : {}),
              ...(a.deferUntilGoalAccepted !== undefined ? { deferUntilGoalAccepted: a.deferUntilGoalAccepted } : {}),
              allowedTools,
              spaceDelivery,
              webSearch
            },
            { dir: c.dir, plugins: c.plugins, nowMs: c.clock?.() }
          )
        } else {
          const triggerKind = typeof a.triggerKind === 'string' && a.triggerKind.trim() ? a.triggerKind.trim() : 'cron'
          const triggerConfig =
            a.triggerConfig && typeof a.triggerConfig === 'object'
              ? a.triggerConfig
              : triggerKind === 'cron'
                ? { cron: '0 8 * * *' }
                : triggerKind === 'interval'
                  ? { intervalMs: 86_400_000 }
                  : {}
          schedule = createSchedule(
            c.db,
            c.dir,
            {
              name: scheduleName,
              projectId,
              originThreadId: c.thread.id,
              sourceMessageId: c.current.id,
              executorBotId: a.executorBotId ?? 'main',
              actionKind: 'agent_turn',
              instruction: scheduleInstruction,
              triggerKind,
              triggerConfig,
              timezone: a.timezone ?? 'Asia/Shanghai',
              misfirePolicy: 'coalesce',
              overlapPolicy: 'skip',
              notifyPolicy: a.notifyPolicy ?? 'on_change',
              ...(a.deferSchedule === true ? { deferSchedule: true } : {}),
              ...(typeof a.deferUntilGoalAccepted === 'string' && a.deferUntilGoalAccepted.trim()
                ? { deferUntilGoalAccepted: a.deferUntilGoalAccepted.trim() }
                : {}),
              ...(a.budgetConfig !== undefined ? { budgetConfig: a.budgetConfig } : {}),
              ...(a.budgetPreset !== undefined ? { budgetPreset: a.budgetPreset } : {}),
              allowedTools,
              spaceDelivery,
              webSearch
            },
            { actor: 'user', plugins: c.plugins, nowMs: c.clock?.() }
          )
        }

        return {
          projectId,
          projectName: projectRow.name,
          spaceId,
          pageId: space.structure.pages[0]?.id ?? null,
          collectionId: String(itemCol.id),
          issueCollectionId: issueCol ? String(issueCol.id) : null,
          scheduleId: schedule.id,
          schedule: {
            id: schedule.id,
            name: schedule.name,
            state: schedule.state,
            triggerKind: schedule.triggerKind,
            triggerConfig: schedule.triggerConfig,
            timezone: schedule.timezone,
            nextRunAt: schedule.nextRunAt,
            executorBotId: schedule.executorBotId
          },
          reusedProject,
          reusedCollection,
          reusedSchedule
        }
      }
    }
  ),
  define(
    'home_space_change',
    '预览或应用当前项目空间或个人空间的页面、集合和布局操作',
    { mode: 'string', expectedRevision: 'integer', operations: 'array' },
    ['mode', 'expectedRevision', 'operations'],
    {
      group: 'homeSpace',
      confirm: a => a.mode === 'apply',
      execute: (c, a) => {
        if (isSubbot(c)) fail('小毛球无权修改空间结构', 403)
        if (!['preview', 'apply'].includes(a.mode) || !a.operations.length || a.operations.length > 12) fail('空间操作数量或模式无效')
        const benign = [
          'setSpace',
          'createPage',
          'updatePage',
          'movePage',
          'addBlock',
          'updateBlock',
          'moveBlock',
          'removeBlock',
          'createCollection',
          'updateCollection',
          'addField',
          'toggleModule'
        ]
        if (a.operations.some((op: any) => !benign.includes(op?.op)))
          fail('删除页面、恢复历史、字段转换等操作请通过空间编辑器核对后执行', 403)
        const spaceId = c.thread.projectId ? home(c, 'GET', '/projects/' + idPath(c.thread.projectId)).spaceId : 'personal'
        const endpoint = '/spaces/' + idPath(spaceId) + '/changes'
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
        if (isSubbot(c)) fail('小毛球不能写入用户长期记忆', 403)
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
        if (isSubbot(c)) fail('小毛球不能修改用户长期记忆', 403)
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
        if (isSubbot(c)) fail('小毛球不能遗忘用户长期记忆', 403)
        const saved = recordForScope(c, a.id)
        if (!['preference', 'note', 'decision', 'requirement'].includes(saved.type)) fail('所选记录不属于记忆分类', 403)
        return home(c, 'DELETE', '/records/' + idPath(a.id), { expectedRevision: a.expectedRevision }, {}, true)
      }
    }
  ),
  define(
    'home_experience_manage',
    '按范围查询、沉淀经验候选、记录经验采用反馈（helped/neutral/failed），或由主 Bot 将已验证经验发布至项目共享知识。严格遵守项目隔离，单次成功不会自动固化为强制规则。',
    {
      action: 'string',
      id: 'string',
      query: 'string',
      title: 'string',
      summary: 'string',
      condition: 'string',
      outcome: 'string',
      sourceRef: 'string',
      fingerprint: 'string',
      note: 'string',
      privateOnly: 'boolean',
      promoteToGlobal: 'boolean'
    },
    ['action'],
    {
      confirm: a => a.action === 'publish',
      execute: (c, a) => {
        const action = String(a.action)
        const sub = isSubbot(c)
        const botId = sub ? c.principal?.executorId : undefined
        const projectId = c.thread.projectId ?? null
        if (sub) {
          if (!c.principal?.subbotPermissions?.allowHomeRead) fail('此小毛球未获准读取项目经验', 403)
          if (!projectId && !c.principal?.subbotPermissions?.allowPersonalMemory) fail('此小毛球未获准访问个人/全局经验', 403)
        }
        if (action === 'list') {
          return {
            items: listExperiences(c.db, {
              projectId,
              botId,
              privateOnly: a.privateOnly === true && Boolean(botId),
              includeGlobal: true,
              query: a.query,
              limit: 30
            })
          }
        }
        if (action === 'record') {
          if (sub && !c.principal?.subbotPermissions?.allowHomeWrite) fail('此小毛球未获准写入经验候选', 403)
          if (!projectId && sub) fail('小毛球沉淀经验需要明确项目范围', 403)
          return recordExperience(c.db, {
            projectId,
            botId: a.privateOnly === true ? botId : undefined,
            title: a.title,
            summary: a.summary,
            condition: a.condition,
            outcome: a.outcome,
            stage: 'candidate',
            fingerprint: a.fingerprint,
            sourceRef: a.sourceRef ?? c.current.id
          })
        }
        if (action === 'adopt_feedback') {
          if (sub && !c.principal?.subbotPermissions?.allowHomeWrite) fail('此小毛球未获准记录经验采用结果', 403)
          return recordExperienceAdoption(c.db, required(a.id, 'id'), {
            botId: botId ?? 'main',
            taskId: c.principal?.taskId ?? c.thread.taskId ?? null,
            runId: c.principal?.runId ?? null,
            outcome: a.outcome,
            note: a.note
          })
        }
        if (action === 'publish') {
          if (sub) fail('仅所有者或主 Bot 可将经验发布为共享项目知识', 403)
          return publishExperienceToProject(c.db, required(a.id, 'id'), {
            targetProjectId: projectId,
            promoteToGlobal: a.promoteToGlobal === true,
            linkHomeRecord: true,
            author: '毛球',
            confirmedByOwner: false
          })
        }
        fail('不支持的经验操作；支持 list、record、adopt_feedback、publish')
      }
    }
  )
]
