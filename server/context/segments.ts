import type { DatabaseSync } from 'node:sqlite'
import { fail, id, now, one } from '../db/primitives.ts'
import { estimateValueTokens } from './budget.ts'

export const segmentSchemaVersion = 3

// Project tools run in an explicitly routed personal turn. The owner retains the
// conversation, but it is not personal material for retrieval or summarization.
// Older replies predate routedProject; use their host receipts as provenance.
export const localMessageScope = `json_extract(m.data,'$.routedProject') IS NULL
  AND json_extract(parent.data,'$.routedProject') IS NULL
  AND (t.projectId IS NOT NULL OR m.role<>'assistant' OR NOT EXISTS(
    SELECT 1 FROM messages receipt WHERE receipt.threadId=m.threadId AND receipt.kind='tool'
      AND receipt.rowid<m.rowid AND receipt.rowid>COALESCE(parent.rowid,0)
      AND json_extract(receipt.data,'$.replyTo')=json_extract(m.data,'$.replyTo')
      AND (json_extract(receipt.data,'$.projectId') IS NOT NULL OR json_extract(receipt.data,'$.result.projectId') IS NOT NULL
        OR json_extract(receipt.data,'$.tool') IN ('project_work_context','home_project_find'))
  ))
  AND COALESCE(json_extract(m.data,'$.communication.type'),'')<>'automation_notice'
  AND COALESCE(json_extract(m.data,'$.communication.visibility'),'user_visible')='user_visible'
  AND (m.taskId IS NULL OR EXISTS(SELECT 1 FROM tasks task WHERE task.id=m.taskId AND task.projectId IS t.projectId))
  AND (parent.taskId IS NULL OR EXISTS(SELECT 1 FROM tasks task WHERE task.id=parent.taskId AND task.projectId IS t.projectId))`

/** Older summaries predate filtering task-affinity and scheduler notices. */
export function historyRangeWithinScope(thread: string, project: string, from: string, through: string) {
  return `NOT EXISTS(
    SELECT 1 FROM messages source
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(source.data,'$.replyTo'),json_extract(source.data,'$.communication.replyTo'))
      AND parent.threadId=source.threadId
    WHERE source.threadId=${thread} AND source.rowid BETWEEN ${from} AND ${through}
      AND (COALESCE(json_extract(source.data,'$.communication.type'),'')='automation_notice'
        OR json_extract(source.data,'$.routedProject') IS NOT NULL
        OR (${project} IS NULL AND source.kind='tool' AND (json_extract(source.data,'$.projectId') IS NOT NULL
          OR json_extract(source.data,'$.result.projectId') IS NOT NULL
          OR json_extract(source.data,'$.tool') IN ('project_work_context','home_project_find')))
        OR (source.taskId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tasks task WHERE task.id=source.taskId AND task.projectId IS ${project}))
        OR (parent.taskId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tasks task WHERE task.id=parent.taskId AND task.projectId IS ${project})))
  )`
}

export const readableSegmentScope = `(s.schemaVersion>=3 OR ${historyRangeWithinScope('s.threadId','s.projectId','s.fromRowid','s.throughRowid')})`

export type SegmentItemKind =
  | 'user_explicit'
  | 'decision'
  | 'constraint'
  | 'important_fact'
  | 'tool_receipt'
  | 'work_bot_report'
  | 'model_inference'
  | 'unresolved'

export type SegmentItem = {
  kind: SegmentItemKind
  text: string
  sourceMessageIds: string[]
  observedAt: string
}

export type SegmentPayload = {
  topic: string
  brief: string
  userIntent: string
  decisions: string[]
  constraints: string[]
  importantFacts: string[]
  unresolvedQuestions: string[]
  taskRefs: string[]
  recentState: string
  items: SegmentItem[]
  level?: number
  mergedSegmentIds?: string[]
}

export type ContextSegmentRecord = SegmentPayload & {
  segmentId: string
  threadId: string
  projectId: string | null
  fromMessageId: string
  throughMessageId: string
  fromRowid: number
  throughRowid: number
  contextRevision: number
  resetVersion: number
  schemaVersion: number
  createdAt: string
  modelId: string | null
  shareScope: string
  tokenEstimate: number
  status: 'active' | 'superseded' | 'invalidated'
  level: number
  mergedSegmentIds: string[]
}

const allowedItemKinds = new Set<SegmentItemKind>([
  'user_explicit', 'decision', 'constraint', 'important_fact',
  'tool_receipt', 'work_bot_report', 'model_inference', 'unresolved'
])

const secretPattern = /(?:sk|ghp|xoxb|AIza)[-_a-zA-Z0-9]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/

export function shareScopeFor(opts: { includeAttachments: boolean; includePersonal: boolean; includeProject: boolean }) {
  return `att:${opts.includeAttachments ? 1 : 0}|per:${opts.includePersonal ? 1 : 0}|prj:${opts.includeProject ? 1 : 0}`
}

export function shareScopeAllowed(
  segmentScope: string,
  viewer: { includeAttachments: boolean; includePersonal: boolean; includeProject: boolean }
) {
  if (segmentScope === 'full') return viewer.includeAttachments
  const parts = Object.fromEntries(segmentScope.split('|').map(pair => pair.split(':')))
  if (parts.att === '1' && !viewer.includeAttachments) return false
  if (parts.per === '1' && !viewer.includePersonal) return false
  if (parts.prj === '1' && !viewer.includeProject) return false
  return true
}

function cleanStrings(value: unknown, maxItems = 20, maxLen = 600): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim().slice(0, maxLen))
    .filter(v => !secretPattern.test(v))
    .slice(0, maxItems)
}

export function validateSegmentPayload(raw: unknown, allowedMessageIds: Set<string>, fallbackTimestamp: string): SegmentPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('压缩结果须为结构化 JSON 对象', 502)
  const r = raw as Record<string, unknown>
  const topic = typeof r.topic === 'string' && r.topic.trim() ? r.topic.trim().slice(0, 160) : ''
  const brief = typeof r.brief === 'string' && r.brief.trim() ? r.brief.trim().slice(0, 1800) : ''
  if (!topic || !brief) fail('压缩结果缺少有效的 topic 或 brief', 502)
  if (secretPattern.test(topic + ' ' + brief)) fail('压缩结果包含疑似敏感凭据，已拒绝写入', 409)
  const userIntent = typeof r.userIntent === 'string' ? r.userIntent.trim().slice(0, 600) : ''
  const recentState = typeof r.recentState === 'string' ? r.recentState.trim().slice(0, 600) : ''
  const decisions = cleanStrings(r.decisions)
  const constraints = cleanStrings(r.constraints)
  const importantFacts = cleanStrings(r.importantFacts)
  const unresolvedQuestions = cleanStrings(r.unresolvedQuestions)
  const taskRefs = cleanStrings(r.taskRefs, 20, 128)
  const rawItems = Array.isArray(r.items) ? r.items : []
  const items: SegmentItem[] = []
  for (const item of rawItems.slice(0, 40)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const kind = allowedItemKinds.has(entry.kind as SegmentItemKind) ? (entry.kind as SegmentItemKind) : 'important_fact'
    const text = typeof entry.text === 'string' ? entry.text.trim().slice(0, 600) : ''
    if (!text || secretPattern.test(text)) continue
    const sourceMessageIds = Array.isArray(entry.sourceMessageIds)
      ? entry.sourceMessageIds.filter((mid): mid is string => typeof mid === 'string' && allowedMessageIds.has(mid)).slice(0, 12)
      : []
    // Provenance rule: never allow model_inference or unsourced items to masquerade as user_explicit / constraint / decision.
    const safeKind: SegmentItemKind = !sourceMessageIds.length && ['user_explicit', 'constraint', 'decision', 'tool_receipt'].includes(kind)
      ? 'model_inference' : kind
    const observedAt = typeof entry.observedAt === 'string' && Number.isFinite(Date.parse(entry.observedAt))
      ? new Date(entry.observedAt).toISOString() : fallbackTimestamp
    items.push({ kind: safeKind, text, sourceMessageIds, observedAt })
  }
  return { topic, brief, userIntent, decisions, constraints, importantFacts, unresolvedQuestions, taskRefs, recentState, items }
}

export function hydrateSegment(row: any): ContextSegmentRecord {
  const payload = JSON.parse(String(row.payload || '{}')) as Partial<SegmentPayload>
  const level = typeof payload.level === 'number' && Number.isSafeInteger(payload.level) && payload.level >= 1 ? payload.level : 1
  const mergedSegmentIds = Array.isArray(payload.mergedSegmentIds)
    ? payload.mergedSegmentIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : []
  return {
    segmentId: String(row.segmentId),
    threadId: String(row.threadId),
    projectId: row.projectId == null ? null : String(row.projectId),
    fromMessageId: String(row.fromMessageId),
    throughMessageId: String(row.throughMessageId),
    fromRowid: Number(row.fromRowid),
    throughRowid: Number(row.throughRowid),
    contextRevision: Number(row.contextRevision),
    resetVersion: Number(row.resetVersion),
    schemaVersion: Number(row.schemaVersion ?? 1),
    createdAt: String(row.createdAt),
    modelId: row.modelId == null ? null : String(row.modelId),
    shareScope: String(row.shareScope ?? 'full'),
    tokenEstimate: Number(row.tokenEstimate ?? 0),
    status: row.status,
    topic: String(row.topic ?? payload.topic ?? ''),
    brief: String(row.brief ?? payload.brief ?? ''),
    userIntent: String(payload.userIntent ?? ''),
    decisions: Array.isArray(payload.decisions) ? payload.decisions : [],
    constraints: Array.isArray(payload.constraints) ? payload.constraints : [],
    importantFacts: Array.isArray(payload.importantFacts) ? payload.importantFacts : [],
    unresolvedQuestions: Array.isArray(payload.unresolvedQuestions) ? payload.unresolvedQuestions : [],
    taskRefs: Array.isArray(payload.taskRefs) ? payload.taskRefs : [],
    recentState: String(payload.recentState ?? ''),
    items: Array.isArray(payload.items) ? payload.items : [],
    level,
    mergedSegmentIds
  }
}

function deduplicateCoveredSegments(segments: ContextSegmentRecord[]): ContextSegmentRecord[] {
  if (segments.length <= 1) return segments
  // Prefer wider higher-level segments when older overlapping slices exist.
  const ordered = [...segments].sort((a, b) =>
    a.fromRowid - b.fromRowid || b.throughRowid - a.throughRowid || b.level - a.level
  )
  const kept: ContextSegmentRecord[] = []
  for (const seg of ordered) {
    const prev = kept.at(-1)
    if (prev && seg.fromRowid >= prev.fromRowid && seg.throughRowid <= prev.throughRowid) {
      continue
    }
    kept.push(seg)
  }
  return kept.sort((a, b) => a.throughRowid - b.throughRowid || a.fromRowid - b.fromRowid)
}

export function latestActiveSegmentRowid(
  db: DatabaseSync,
  threadId: string,
  resetVersion: number,
  resetRowid: number
): number {
  const row = one(db, `
    SELECT MAX(throughRowid) AS maxRowid FROM context_segments s
    WHERE threadId=? AND status='active' AND resetVersion=? AND fromRowid>? AND ${readableSegmentScope}
  `, threadId, resetVersion, resetRowid)
  return Number(row?.maxRowid ?? 0)
}

export function listActiveSegments(
  db: DatabaseSync,
  threadId: string,
  resetVersion: number,
  resetRowid: number,
  viewer?: { includeAttachments: boolean; includePersonal: boolean; includeProject: boolean },
  limit = 200
): ContextSegmentRecord[] {
  // Always read the newest active segments via throughRowid DESC (uses index) then restore chronological order.
  const rows = db.prepare(`
    SELECT * FROM context_segments s
    WHERE threadId=? AND status='active' AND resetVersion=? AND fromRowid>? AND ${readableSegmentScope}
    ORDER BY throughRowid DESC LIMIT ?
  `).all(threadId, resetVersion, resetRowid, limit).reverse()
  const segments = deduplicateCoveredSegments(rows.map(hydrateSegment))
  if (!viewer) return segments
  return segments.filter(s => shareScopeAllowed(s.shareScope, viewer))
}

export function saveSegment(db: DatabaseSync, params: {
  threadId: string
  projectId: string | null
  fromMessageId: string
  throughMessageId: string
  fromRowid: number
  throughRowid: number
  contextRevision: number
  resetVersion: number
  modelId: string | null
  shareScope: string
  payload: SegmentPayload
}): ContextSegmentRecord {
  const segmentId = id()
  const createdAt = now()
  const tokenEstimate = estimateValueTokens(params.payload)
  // Find and supersede overlapping older segments in the same range, cleaning stale segment index entries.
  const overlapping = db.prepare(`
    SELECT segmentId FROM context_segments
    WHERE threadId=? AND status='active' AND fromRowid<=? AND throughRowid>=?
  `).all(params.threadId, params.throughRowid, params.fromRowid) as { segmentId: string }[]
  if (overlapping.length) {
    db.prepare(`
      UPDATE context_segments SET status='superseded'
      WHERE threadId=? AND status='active' AND fromRowid<=? AND throughRowid>=?
    `).run(params.threadId, params.throughRowid, params.fromRowid)
    if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_index_entries'")) {
      const hasFts = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE name='history_fts'"))
      const findEntry = db.prepare("SELECT key FROM history_index_entries WHERE kind='segment' AND objectId=?")
      const delEntry = db.prepare('DELETE FROM history_index_entries WHERE key=?')
      const delFts = hasFts ? db.prepare('DELETE FROM history_fts WHERE rowid=?') : null
      for (const old of overlapping) {
        const entry = findEntry.get(old.segmentId) as { key?: number } | undefined
        if (entry?.key != null) {
          if (delFts) delFts.run(entry.key)
          delEntry.run(entry.key)
        }
      }
    }
  }
  db.prepare(`
    INSERT INTO context_segments(
      segmentId, threadId, projectId, fromMessageId, throughMessageId,
      fromRowid, throughRowid, contextRevision, resetVersion, schemaVersion,
      modelId, shareScope, topic, brief, payload, tokenEstimate, status, createdAt
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?)
  `).run(
    segmentId, params.threadId, params.projectId, params.fromMessageId, params.throughMessageId,
    params.fromRowid, params.throughRowid, params.contextRevision, params.resetVersion, segmentSchemaVersion,
    params.modelId, params.shareScope, params.payload.topic, params.payload.brief,
    JSON.stringify(params.payload), tokenEstimate, createdAt
  )
  return hydrateSegment(one(db, 'SELECT * FROM context_segments WHERE segmentId=?', segmentId))
}

export function invalidateThreadDerivedContext(db: DatabaseSync, threadId: string) {
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='context_segments'")) {
    db.prepare("UPDATE context_segments SET status='invalidated' WHERE threadId=? AND status='active'").run(threadId)
  }
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='context_compaction_jobs'")) {
    db.prepare("UPDATE context_compaction_jobs SET status='stale', updatedAt=? WHERE threadId=? AND status IN ('queued','working')").run(now(), threadId)
  }
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='context_runs'")) {
    db.prepare('DELETE FROM context_runs WHERE threadId=?').run(threadId)
  }
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_candidates'")) {
    db.prepare("DELETE FROM memory_candidates WHERE threadId=? AND status='pending'").run(threadId)
  }
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_index_entries'")) {
    const keys = db.prepare('SELECT key FROM history_index_entries WHERE threadId=?').all(threadId) as { key: number }[]
    const hasFts = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE name='history_fts'"))
    if (hasFts) {
      const delFts = db.prepare('DELETE FROM history_fts WHERE rowid=?')
      for (const row of keys) delFts.run(row.key)
    }
    db.prepare('DELETE FROM history_index_entries WHERE threadId=?').run(threadId)
  }
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='goal_handoffs'")) {
    db.prepare(`
      UPDATE goal_handoffs SET invalidated=1
      WHERE invalidated=0 AND (
        goalId IN (SELECT id FROM goals WHERE originThreadId=? OR workThreadId=?)
        OR instr(refsJson, ?) > 0
      )
    `).run(threadId, threadId, threadId)
  }
}
