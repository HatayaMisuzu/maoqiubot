import type { DatabaseSync } from 'node:sqlite'
import { one } from '../db/primitives.ts'
import { hasHistoryFts } from '../db/nextgen.ts'
import type { ModelConfig } from '../chat/model-settings.ts'
import type { PluginHost } from '../plugins/host.ts'
import { cosineSimilarity, indexMessage, resolveEmbeddingBackend } from './index-store.ts'
import { localMessageScope, readableSegmentScope, shareScopeAllowed } from './segments.ts'
import { projectInactive } from '../home/lifecycle.ts'
import { sharedRecordSql } from '../home/visibility.ts'
import { queryHomeKnowledge } from '../home/search.ts'

export type Sharing = Pick<ModelConfig, 'shareProject' | 'sharePersonal' | 'shareAttachments'> | undefined

export type RecallDemand = 'none' | 'low' | 'normal' | 'high'

export type RetrievedItem = {
  id: string
  kind: 'message' | 'segment' | 'memory' | 'source' | 'entry'
  threadId: string | null
  threadTitle?: string
  projectId: string | null
  role?: string
  createdAt: string
  text: string
  excerpt: string
  score: number
  channels: ('keyword' | 'structured' | 'semantic' | 'plugin' | 'explicit')[]
  sourceMessageIds?: string[]
  factKey?: string | null
  revision?: number
  historical?: boolean
  authority?: string
  sourceId?: string | null
  collectionId?: string
  neighbors?: { id: string; role: string; text: string; createdAt: string }[]
}

export type RetrievalResult = {
  demand: RecallDemand
  query: string
  expandedTerms: string[]
  timeFilter: { from?: string; to?: string }
  semanticEnabled: boolean
  ftsEnabled: boolean
  items: RetrievedItem[]
}

const smallTalkPattern = /^(?:你好|嗨|哈喽|早安|晚安|谢谢|感谢|好的|嗯|ok|hi|hello|thanks|thx|拜拜|再见)[！!。.~～\s]*$/i
const highRecallPattern = /(?:之前|上次|以前|早先|记得|约定|定过|决定|旧方案|历史|最初|原先|继续|上次说|怎么定|什么时候|昨天|上周|上个月|earlier|previous|before|last time|remember|decided|history)/i
const askOldVersionPattern = /(?:旧方案|以前的版本|最初|原先|原来|之前改过|历史版本|previous version|old plan|originally)/i

// Lightweight Chinese/English synonym expansion for retrieval recall without external service.
const synonymGroups: string[][] = [
  ['数据库', 'sqlite', '表结构', 'schema', '迁移', 'migration'],
  ['接口', 'api', '路由', 'route', '端点', 'endpoint'],
  ['颜色', '主题', '配色', 'theme', '样式', '外观'],
  ['约定', '规范', '规则', '约束', 'constraint', '要求'],
  ['预算', '限额', '额度', 'token', '上限', 'budget', 'limit'],
  ['定时', '周期', '计划', 'cron', '提醒', 'schedule', '闹钟'],
  ['目标', '持续任务', '迭代', '监控', 'goal', 'watch'],
  ['部署', '发布', '打包', '发行', 'release', 'package', 'dist'],
  ['黑胶', 'vinyl', '唱片'],
  ['命名', '称呼', '名字', '昵称', 'name'],
  ['框架', '技术栈', '语言', 'stack'],
  ['密码', '口令', '凭据'],
  ['目录', '路径', '文件夹', '工作区', 'workspace', 'path'],
  ['模型', '供应商', 'provider', 'model']
]

export function classifyRecallDemand(query: string, hasProject: boolean): RecallDemand {
  const q = query.trim()
  if (!q || q.length < 2) return 'none'
  if (smallTalkPattern.test(q)) return 'none'
  if (highRecallPattern.test(q) || /#[\w-]{6,}/.test(q)) return 'high'
  if (q.length <= 6 && !hasProject) return 'low'
  return 'normal'
}

export function extractQueryTerms(query: string): string[] {
  const clean = query.toLowerCase().slice(0, 600)
  const raw = clean.match(/\p{Script=Han}+|[a-z0-9_.-]{2,}/gu) ?? []
  const base = new Set<string>()
  const stop = new Set(['什么', '怎么', '我们', '之前', '上次', '一下', '这个', '那个', '是不是', '可以', '请问', '帮我', '继续', 'the', 'and', 'for', 'with', 'that', 'this', 'what', 'about'])
  for (const token of raw) {
    if (stop.has(token)) continue
    base.add(token)
    const chars = Array.from(token)
    if (/\p{Script=Han}/u.test(token) && chars.length > 2) {
      // Split into bigrams and trigrams for Chinese partial & compound matching
      for (let i = 0; i < chars.length; i++) {
        if (i + 3 <= chars.length) {
          const g3 = chars.slice(i, i + 3).join('')
          if (!stop.has(g3)) base.add(g3)
        }
        if (i + 2 <= chars.length) {
          const g2 = chars.slice(i, i + 2).join('')
          if (!stop.has(g2)) base.add(g2)
        }
      }
    }
  }
  const expanded = new Set<string>(base)
  for (const group of synonymGroups) {
    if (group.some(term => clean.includes(term) || base.has(term))) {
      for (const syn of group) expanded.add(syn)
    }
  }
  return [...expanded].filter(t => t.length >= 2).slice(0, 48)
}

export function extractTimeFilter(query: string, nowMs = Date.now()): { from?: string; to?: string } {
  const isoMatches = query.match(/\b(20\d{2}-\d{2}-\d{2})\b/g)
  if (isoMatches?.length === 1) {
    return { from: isoMatches[0] + 'T00:00:00.000Z', to: isoMatches[0] + 'T23:59:59.999Z' }
  }
  if (isoMatches && isoMatches.length >= 2) {
    const sorted = [...isoMatches].sort()
    return { from: sorted[0] + 'T00:00:00.000Z', to: sorted.at(-1)! + 'T23:59:59.999Z' }
  }
  if (/昨天|yesterday/i.test(query)) {
    const start = new Date(nowMs - 2 * 86400_000)
    const end = new Date(nowMs)
    return { from: start.toISOString(), to: end.toISOString() }
  }
  if (/上周|最近一周|这周|last week/i.test(query)) {
    return { from: new Date(nowMs - 14 * 86400_000).toISOString(), to: new Date(nowMs).toISOString() }
  }
  if (/上个月|最近一月|last month/i.test(query)) {
    return { from: new Date(nowMs - 45 * 86400_000).toISOString(), to: new Date(nowMs).toISOString() }
  }
  return {}
}

function ensureThreadIndexed(db: DatabaseSync, threadId: string) {
  const count = Number(one(db, "SELECT count(*) AS n FROM history_index_entries WHERE threadId=? AND kind='message'", threadId)?.n ?? 0)
  const msgCount = Number(one(db, "SELECT count(*) AS n FROM messages WHERE threadId=? AND kind IN ('message','task_update')", threadId)?.n ?? 0)
  if (msgCount > 0 && count === 0) {
    const rows = db.prepare("SELECT id FROM messages WHERE threadId=? AND kind IN ('message','task_update') ORDER BY rowid DESC LIMIT 400").all(threadId) as { id: string }[]
    for (const row of rows) indexMessage(db, String(row.id))
  }
}

function liveAuthorizeMessage(
  db: DatabaseSync,
  messageId: string,
  currentInstanceId: string,
  currentProjectId: string | null,
  model: Sharing,
  taskIds?: string[]
): { ok: boolean; row?: any } {
  const row = one(db, `
    SELECT m.rowid AS sourceRowid, m.id, m.threadId, m.role, m.kind, m.text, m.refs, m.data, m.createdAt,
           t.title AS threadTitle, t.projectId, t.state AS threadState, t.instanceId,
           COALESCE((SELECT anchor.rowid FROM thread_context_resets r JOIN messages anchor ON anchor.id=r.throughMessageId WHERE r.threadId=m.threadId), 0) AS resetRowid,
           parent.kind AS parentKind, parent.rowid AS parentRowid, parent.refs AS parentRefs, parent.data AS parentData
    FROM messages m
    JOIN threads t ON t.id=m.threadId
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'), json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=m.threadId
    WHERE m.id=? AND ${localMessageScope}
      AND (? IS NULL OR COALESCE(m.taskId,parent.taskId,t.taskId) IS NULL
        OR COALESCE(m.taskId,parent.taskId,t.taskId) IN (SELECT value FROM json_each(?)))
  `, messageId, taskIds ? JSON.stringify(taskIds) : null, JSON.stringify(taskIds??[]))
  if (!row) return { ok: false }
  if (String(row.instanceId) !== currentInstanceId || !['active', 'archived'].includes(String(row.threadState))) return { ok: false }
  if (!['message', 'task_update'].includes(String(row.kind))) return { ok: false }
  if (row.parentKind === 'deleted_message') return { ok: false }
  const data = JSON.parse(String(row.data || '{}'))
  if ((data?.communication?.visibility ?? 'user_visible') !== 'user_visible') return { ok: false }
  if (data?.communication?.type === 'automation_notice') return { ok: false }
  if (Number(row.sourceRowid) <= Number(row.resetRowid)) return { ok: false }
  if (row.parentRowid != null && Number(row.parentRowid) <= Number(row.resetRowid)) return { ok: false }
  if (row.projectId !== currentProjectId) return { ok: false }
  if (model) {
    if (row.projectId !== null && !model.shareProject) return { ok: false }
    if (row.projectId === null && !model.sharePersonal) return { ok: false }
    if (!model.shareAttachments) {
      const refs = JSON.parse(String(row.refs || '[]'))
      const pRefs = JSON.parse(String(row.parentRefs || '[]'))
      const pData = JSON.parse(String(row.parentData || '{}'))
      if (row.role !== 'user' || refs.length > 0 || (data.attachmentIds?.length ?? 0) > 0 || pRefs.length > 0 || (pData.attachmentIds?.length ?? 0) > 0) {
        return { ok: false }
      }
    }
  }
  return { ok: true, row }
}

function liveAuthorizeSegment(
  db: DatabaseSync,
  segmentId: string,
  currentInstanceId: string,
  currentProjectId: string | null,
  model: Sharing,
  taskIds?: string[]
): { ok: boolean; row?: any } {
  const row = one(db, `
    SELECT s.*, t.title AS threadTitle, t.state AS threadState, t.instanceId,
           COALESCE(r.version, 0) AS liveResetVersion,
           COALESCE((SELECT anchor.rowid FROM messages anchor WHERE anchor.id=r.throughMessageId), 0) AS resetRowid
    FROM context_segments s
    JOIN threads t ON t.id=s.threadId
    LEFT JOIN thread_context_resets r ON r.threadId=s.threadId
    WHERE s.segmentId=? AND s.projectId IS t.projectId AND s.contextRevision=t.contextRevision AND ${readableSegmentScope}
  `, segmentId)
  if (!row || row.status !== 'active' || String(row.instanceId) !== currentInstanceId || !['active', 'archived'].includes(String(row.threadState))) return { ok: false }
  if (Number(row.resetVersion) !== Number(row.liveResetVersion) || Number(row.fromRowid) <= Number(row.resetRowid)) return { ok: false }
  if (row.projectId !== currentProjectId) return { ok: false }
  if (taskIds && (JSON.parse(row.payload).taskRefs??[]).some((id:string)=>!taskIds.includes(id))) return { ok:false }
  const viewer = {
    includeAttachments: model?.shareAttachments !== false,
    includePersonal: model?.sharePersonal !== false,
    includeProject: model?.shareProject !== false
  }
  if (!shareScopeAllowed(String(row.shareScope), viewer)) return { ok: false }
  return { ok: true, row }
}

function loadNeighbors(
  db: DatabaseSync,
  threadId: string,
  sourceRowid: number,
  currentInstanceId: string,
  currentProjectId: string | null,
  model: Sharing,
  taskIds?: string[]
) {
  const prev = one(db, `
    SELECT id FROM messages WHERE threadId=? AND rowid<? AND kind IN ('message','task_update')
    ORDER BY rowid DESC LIMIT 1
  `, threadId, sourceRowid)
  const next = one(db, `
    SELECT id FROM messages WHERE threadId=? AND rowid>? AND kind IN ('message','task_update')
    ORDER BY rowid ASC LIMIT 1
  `, threadId, sourceRowid)
  const out: { id: string; role: string; text: string; createdAt: string }[] = []
  for (const candidate of [prev, next]) {
    if (!candidate) continue
    const auth = liveAuthorizeMessage(db, String(candidate.id), currentInstanceId, currentProjectId, model, taskIds)
    if (auth.ok && auth.row) {
      out.push({
        id: String(auth.row.id),
        role: String(auth.row.role),
        text: String(auth.row.text).slice(0, 480),
        createdAt: String(auth.row.createdAt)
      })
    }
  }
  return out
}

export async function runRetrievalPipeline(params: {
  db: DatabaseSync
  dir: string
  thread: any
  query: string
  topicHint?: string
  model?: Sharing
  includePersonalInProject?: boolean
  taskIds?: string[]
  allowPersonalMemory?: boolean
  allowHomeRead?: boolean
  limit?: number
  excludeMessageIds?: Set<string>
  excludeBeforeRowid?: number
  includeNeighbors?: boolean
  plugins?: PluginHost
  nowMs?: number
  force?: boolean
  allowExternalQuery?: boolean
  signal?: AbortSignal
}): Promise<RetrievalResult> {
  const { db, dir, thread, model, plugins } = params
  const currentInstanceId = String(thread.instanceId || 'main')
  const isMainBot = currentInstanceId === 'main'
  const includePersonal = isMainBot && params.includePersonalInProject === true
  const allowPersonalMemory = params.allowPersonalMemory ?? isMainBot
  const allowHomeRead = params.allowHomeRead ?? true
  const query = params.query.trim()
  const demand: RecallDemand = params.force ? 'high' : classifyRecallDemand(query, Boolean(thread.projectId))
  const ftsEnabled = hasHistoryFts(db)
  const timeFilter = extractTimeFilter(query, params.nowMs)
  const expandedTerms = extractQueryTerms(query + (params.topicHint ? ' ' + params.topicHint : ''))
  const shareScope = thread.projectId ? model?.shareProject !== false : model?.sharePersonal !== false
  const allowExternalQuery = params.allowExternalQuery !== false && shareScope && (isMainBot || Boolean(model))
  const selectedBackend = allowExternalQuery ? resolveEmbeddingBackend(dir, plugins) : null
  const embeddingBackend = selectedBackend?.plugin && !isMainBot ? null : selectedBackend
  const semanticEnabled = Boolean(embeddingBackend)

  if (demand === 'none' || !expandedTerms.length || !shareScope || projectInactive(db,thread.projectId)) {
    return { demand, query, expandedTerms, timeFilter, semanticEnabled, ftsEnabled, items: [] }
  }

  ensureThreadIndexed(db, String(thread.id))
  const limit = Math.max(1, Math.min(30, params.limit ?? (demand === 'high' ? 8 : demand === 'normal' ? 5 : 2)))
  const askOldVersion = askOldVersionPattern.test(query)
  const rrfK = 40
  type Candidate = {
    key: string
    kind: 'message' | 'segment' | 'memory' | 'source' | 'entry'
    objectId: string
    score: number
    channels: Set<'keyword' | 'structured' | 'semantic' | 'plugin' | 'explicit'>
    extra?: any
  }
  const pool = new Map<string, Candidate>()
  const addRank = (
    kind: Candidate['kind'],
    objectId: string,
    rank: number,
    channel: 'keyword' | 'structured' | 'semantic' | 'plugin' | 'explicit',
    weight = 1,
    extra?: any
  ) => {
    const key = kind + ':' + objectId
    const gain = weight / (rrfK + rank + 1)
    const prev = pool.get(key)
    if (prev) {
      prev.score += gain
      prev.channels.add(channel)
      if (extra) prev.extra = { ...prev.extra, ...extra }
    } else {
      pool.set(key, { key, kind, objectId, score: gain, channels: new Set([channel]), extra })
    }
  }

  // 0. Explicit message ID references in query (UUID-like)
  const explicitIds = query.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []
  explicitIds.slice(0, 4).forEach((mid, i) => addRank('message', mid, i, 'explicit', 4.0))

  // 1. Keyword channel (FTS5 trigram + BM25, plus short-term / fallback LIKE scan)
  const ftsTerms = expandedTerms.filter(t => Array.from(t).length >= 3).slice(0, 16)
  const shortTerms = expandedTerms.filter(t => Array.from(t).length < 3).slice(0, 12)
  if (ftsEnabled && ftsTerms.length) {
    try {
      const ftsQuery = ftsTerms.map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR ')
      const rows = db.prepare(`
        SELECT e.kind, e.objectId, e.threadId, e.createdAt, bm25(history_fts) AS rankScore
        FROM history_fts
        JOIN history_index_entries e ON e.key=history_fts.rowid
        JOIN threads t ON t.id=e.threadId
        WHERE history_fts MATCH ?
          AND t.instanceId=?
          AND e.projectId IS ?
          AND (? IS NULL OR e.createdAt >= ?)
          AND (? IS NULL OR e.createdAt <= ?)
        ORDER BY rankScore ASC, e.sourceRowid DESC LIMIT 40
      `).all(ftsQuery, currentInstanceId, thread.projectId ?? null,
        timeFilter.from ?? null, timeFilter.from ?? null, timeFilter.to ?? null, timeFilter.to ?? null) as any[]
      rows.forEach((row, idx) => {
        const sameThreadBoost = row.threadId === thread.id ? 1.25 : 1.0
        addRank(row.kind, String(row.objectId), idx, 'keyword', sameThreadBoost)
      })
    } catch {
      // Fallback handled below
    }
  }

  // Fallback / short-CJK term keyword search directly over history_index_entries
  const fallbackTerms = (!ftsEnabled ? expandedTerms : shortTerms.length ? shortTerms : expandedTerms.slice(0, 8)).slice(0, 12)
  if (fallbackTerms.length) {
    const scopeRows = db.prepare(`
      SELECT e.key, e.kind, e.objectId, e.threadId, e.createdAt, e.body, e.sourceRowid
      FROM history_index_entries e
      JOIN threads t ON t.id=e.threadId
      WHERE t.instanceId=?
        AND e.projectId IS ?
        AND (? IS NULL OR e.createdAt >= ?)
        AND (? IS NULL OR e.createdAt <= ?)
      ORDER BY e.sourceRowid DESC LIMIT 400
    `).all(currentInstanceId, thread.projectId ?? null,
      timeFilter.from ?? null, timeFilter.from ?? null, timeFilter.to ?? null, timeFilter.to ?? null) as any[]
    const scored: { kind: 'message' | 'segment'; objectId: string; hits: number; sameThread: boolean; rowid: number }[] = []
    for (const row of scopeRows) {
      const lower = String(row.body).toLowerCase()
      let hits = 0
      for (const term of fallbackTerms) {
        if (lower.includes(term)) hits += term.length >= 3 ? 2 : 1
      }
      if (hits > 0) {
        scored.push({
          kind: row.kind,
          objectId: String(row.objectId),
          hits,
          sameThread: row.threadId === thread.id,
          rowid: Number(row.sourceRowid)
        })
      }
    }
    scored.sort((a, b) => b.hits - a.hits || Number(b.sameThread) - Number(a.sameThread) || b.rowid - a.rowid)
    scored.slice(0, 30).forEach((item, idx) => {
      addRank(item.kind, item.objectId, idx, 'keyword', item.sameThread ? 1.15 : 0.95)
    })
  }

  // 2. Structured facts / MaoQiu Home knowledge channel (FTS5-backed, no recent-120 blind spot!)
  const canReadProject = allowHomeRead && (!model || !thread.projectId || model.shareProject)
  const canReadPersonal = allowPersonalMemory && (!model || model.sharePersonal)
  const recordScopes: (string | null)[] = []
  if (thread.projectId && canReadProject) recordScopes.push(String(thread.projectId))
  if ((!thread.projectId && canReadPersonal) || (thread.projectId && includePersonal && canReadPersonal)) recordScopes.push(null)
  const currentIso = new Date(params.nowMs ?? Date.now()).toISOString()

  if (recordScopes.length) {
    const homeHits = queryHomeKnowledge(db, {
      scopes: recordScopes,
      query,
      terms: expandedTerms,
      includeSources: !model || model.shareAttachments !== false,
      includeEntries: true,
      includeHistorical: askOldVersion,
      nowIso: currentIso,
      limit: 18
    })
    homeHits.forEach((hit, idx) => {
      // A grant for personal preferences does not import personal chat or project-derived notes.
      if (thread.projectId && hit.projectId == null && hit.recordType !== 'preference') return
      const candKind: Candidate['kind'] = hit.kind === 'record' ? 'memory' : hit.kind
      const weight = hit.historical ? 1.05 : hit.kind === 'record' ? (hit.confirmed ? 1.55 : 1.35) : 1.15
      addRank(candKind, hit.id, idx, 'structured', weight, hit)
    })
  }

  // 3. Optional Semantic Retrieval channel (only when explicitly configured and permitted)
  if (embeddingBackend) {
    const scopePermitted = thread.projectId
      ? embeddingBackend.shareProject
      : embeddingBackend.sharePersonal
    if (scopePermitted) {
      try {
        const qEmb = await embeddingBackend.embed([query.slice(0, 2000)], params.signal)
        const qVec = qEmb.vectors[0]
        if (qVec?.length) {
          const embRows = db.prepare(`
            SELECT e.kind, e.objectId, e.threadId, e.createdAt, v.vector
            FROM history_embeddings v
            JOIN history_index_entries e ON e.key=v.entryKey
            JOIN threads t ON t.id=e.threadId
            WHERE v.providerId=? AND v.model=? AND v.dimensions=? AND v.version=?
              AND t.instanceId=?
              AND e.projectId IS ?
              AND (? IS NULL OR e.createdAt >= ?)
              AND (? IS NULL OR e.createdAt <= ?)
            ORDER BY e.sourceRowid DESC LIMIT 400
          `).all(
            embeddingBackend.providerId, embeddingBackend.model, qEmb.dimensions, embeddingBackend.version,
            currentInstanceId,
            thread.projectId ?? null,
            timeFilter.from ?? null, timeFilter.from ?? null, timeFilter.to ?? null, timeFilter.to ?? null
          ) as any[]
          const simScored: { kind: 'message' | 'segment'; objectId: string; sim: number; sameThread: boolean }[] = []
          for (const row of embRows) {
            try {
              const vec = JSON.parse(String(row.vector)) as number[]
              const sim = cosineSimilarity(qVec, vec)
              if (sim > 0.2) {
                simScored.push({ kind: row.kind, objectId: String(row.objectId), sim, sameThread: row.threadId === thread.id })
              }
            } catch {}
          }
          simScored.sort((a, b) => b.sim - a.sim)
          simScored.slice(0, 20).forEach((item, idx) => {
            addRank(item.kind, item.objectId, idx, 'semantic', item.sameThread ? 1.35 : 1.15)
          })
        }
      } catch {
        // Degrade gracefully to keyword + structured without failing chat
      }
    }
  }

  // 4. Optional Plugin Retriever Extensions (read-only candidate IDs, still live-authorized below!)
  if (allowExternalQuery && isMainBot && plugins?.retrievers) {
    // Project-scoped retrievers are selected by the host before any query is
    // delivered. A retriever registered for another project must never see
    // this thread's query, even though returned candidates are authorized
    // again below.
    for (const retriever of plugins.retrievers(thread.projectId ?? null)) {
      try {
        const extHits = await retriever.retrieve({
          query,
          threadId: String(thread.id),
          projectId: thread.projectId ?? null,
          limit: 10,
          signal: params.signal
        })
        extHits.slice(0, 10).forEach((hit, idx) => {
          if (hit && (hit.kind === 'message' || hit.kind === 'segment') && typeof hit.id === 'string') {
            addRank(hit.kind, hit.id, idx, 'plugin', 1.0)
          }
        })
      } catch {
        // Ignore broken plugin retriever without failing host
      }
    }
  }

  // 5. Merge, deduplicate, live-authorize, and expand neighbors
  const sorted = [...pool.values()].sort((a, b) => b.score - a.score)
  if (projectInactive(db, thread.projectId)) return { demand, query, expandedTerms, timeFilter, semanticEnabled, ftsEnabled, items: [] }
  const results: RetrievedItem[] = []
  const seenText = new Set<string>()
  const exclude = params.excludeMessageIds ?? new Set<string>()

  for (const cand of sorted) {
    if (results.length >= limit) break
    if (cand.kind === 'message') {
      if (exclude.has(cand.objectId)) continue
      const auth = liveAuthorizeMessage(db, cand.objectId, currentInstanceId, thread.projectId ?? null, model, params.taskIds)
      if (!auth.ok || !auth.row) continue
      if (params.excludeBeforeRowid && auth.row.threadId === thread.id && Number(auth.row.sourceRowid) >= params.excludeBeforeRowid) continue
      const text = String(auth.row.text)
      const dedupKey = 'msg:' + text.slice(0, 140)
      if (seenText.has(dedupKey)) continue
      seenText.add(dedupKey)
      const neighbors = params.includeNeighbors !== false
        ? loadNeighbors(db, String(auth.row.threadId), Number(auth.row.sourceRowid), currentInstanceId, thread.projectId ?? null, model, params.taskIds)
        : undefined
      results.push({
        id: String(auth.row.id),
        kind: 'message',
        threadId: String(auth.row.threadId),
        threadTitle: String(auth.row.threadTitle ?? ''),
        projectId: auth.row.projectId == null ? null : String(auth.row.projectId),
        role: String(auth.row.role),
        createdAt: String(auth.row.createdAt),
        text: text.slice(0, 1600),
        excerpt: text.slice(0, 320),
        score: Number(cand.score.toFixed(5)),
        channels: [...cand.channels],
        sourceMessageIds: [String(auth.row.id)],
        neighbors
      })
    } else if (cand.kind === 'segment') {
      const auth = liveAuthorizeSegment(db, cand.objectId, currentInstanceId, thread.projectId ?? null, model, params.taskIds)
      if (!auth.ok || !auth.row) continue
      const text = `${auth.row.topic}：${auth.row.brief}`
      const dedupKey = 'seg:' + auth.row.segmentId
      if (seenText.has(dedupKey)) continue
      seenText.add(dedupKey)
      results.push({
        id: String(auth.row.segmentId),
        kind: 'segment',
        threadId: String(auth.row.threadId),
        threadTitle: String(auth.row.threadTitle ?? ''),
        projectId: auth.row.projectId == null ? null : String(auth.row.projectId),
        role: 'summary',
        createdAt: String(auth.row.createdAt),
        text: text.slice(0, 1600),
        excerpt: String(auth.row.brief).slice(0, 320),
        score: Number(cand.score.toFixed(5)),
        channels: [...cand.channels],
        sourceMessageIds: [String(auth.row.fromMessageId), String(auth.row.throughMessageId)]
      })
    } else if (cand.kind === 'memory' && cand.extra) {
      const hit = cand.extra
      // Live re-authorization after any async embedding/plugin step so forgotten/revoked records never leak.
      const baseRecordId = String(hit.id).split('@v')[0]
      const liveRec = one(db, `
        SELECT r.id, r.project_id, r.task_id, r.forgotten, r.revision
        FROM records r JOIN record_revisions v ON v.record_id=r.id AND v.rev=?
        JOIN record_revisions latest ON latest.record_id=r.id AND latest.rev=r.revision
        WHERE r.id=? AND r.forgotten=0 AND (r.project_id IS NULL OR ${sharedRecordSql('r', 'v')})
          AND NOT (coalesce(json_extract(latest.snapshot,'$.extra.memory'),0)=1 AND
            coalesce(json_extract(latest.snapshot,'$.status'),'active')='archived')
          AND (? OR (coalesce(json_extract(v.snapshot,'$.status'),'active')='active'
            AND json_extract(v.snapshot,'$.supersededBy') IS NULL
            AND coalesce(json_extract(v.snapshot,'$.validUntil'),'9999')>?))
      `, Number(hit.revision ?? 1), baseRecordId, Number(Boolean(hit.historical)), new Date(params.nowMs ?? Date.now()).toISOString())
      if (!liveRec || liveRec.project_id !== (hit.projectId ?? null) ||
          (liveRec.task_id && params.taskIds && !params.taskIds.includes(liveRec.task_id)) ||
          (!hit.historical && Number(liveRec.revision) !== Number(hit.revision ?? 1))) continue
      const body = String(hit.body ?? '')
      const dedupKey = 'mem:' + hit.id
      if (seenText.has(dedupKey)) continue
      seenText.add(dedupKey)
      results.push({
        id: String(hit.id),
        kind: 'memory',
        threadId: hit.extra?.threadId ?? null,
        projectId: hit.projectId == null ? null : String(hit.projectId),
        createdAt: String(hit.updatedAt),
        text: body.slice(0, 1200),
        excerpt: body.slice(0, 320),
        score: Number(cand.score.toFixed(5)),
        channels: [...cand.channels],
        factKey: hit.factKey ?? null,
        revision: Number(hit.revision ?? 1),
        historical: Boolean(hit.historical),
        authority: hit.authority,
        sourceId: hit.sourceId ?? null,
        sourceMessageIds: hit.extra?.messageId ? [String(hit.extra.messageId)] : undefined
      })
    } else if (cand.kind === 'source' && cand.extra) {
      if (model && !model.shareAttachments) continue
      const hit = cand.extra
      const liveSrc = one(db, `
        SELECT id FROM sources s WHERE s.id=? AND (
          (? IS NOT NULL AND ? IN (SELECT value FROM json_each(s.acl,'$.projects')))
          OR (? IS NULL AND json_array_length(s.acl,'$.projects')=0 AND json_array_length(s.acl,'$.endpoints')=0)
        )
      `, hit.id, hit.projectId, hit.projectId, hit.projectId)
      if (!liveSrc) continue
      const dedupKey = 'src:' + hit.id
      if (seenText.has(dedupKey)) continue
      seenText.add(dedupKey)
      results.push({
        id: String(hit.id),
        kind: 'source',
        threadId: null,
        projectId: hit.projectId == null ? null : String(hit.projectId),
        createdAt: String(hit.updatedAt),
        text: String(hit.body ?? '').slice(0, 1200),
        excerpt: String(hit.body ?? '').slice(0, 320),
        score: Number(cand.score.toFixed(5)),
        channels: [...cand.channels],
        authority: 'external_source',
        sourceId: String(hit.id)
      })
    } else if (cand.kind === 'entry' && cand.extra) {
      const hit = cand.extra
      const liveEntry = one(db, `
        SELECT e.id FROM collection_entries e
        JOIN space_collections sc ON sc.id=e.collection_id
        JOIN spaces sp ON sp.id=sc.space_id
        WHERE e.id=? AND sp.project_id IS ?
      `, hit.id, hit.projectId)
      if (!liveEntry) continue
      const dedupKey = 'entry:' + hit.id
      if (seenText.has(dedupKey)) continue
      seenText.add(dedupKey)
      results.push({
        id: String(hit.id),
        kind: 'entry',
        threadId: null,
        projectId: hit.projectId == null ? null : String(hit.projectId),
        createdAt: String(hit.updatedAt),
        text: String(hit.body ?? '').slice(0, 1200),
        excerpt: String(hit.body ?? '').slice(0, 320),
        score: Number(cand.score.toFixed(5)),
        channels: [...cand.channels],
        factKey: hit.factKey ?? null,
        revision: Number(hit.revision ?? 1),
        collectionId: hit.collectionId
      })
    }
  }

  return { demand, query, expandedTerms, timeFilter, semanticEnabled, ftsEnabled, items: results }
}
