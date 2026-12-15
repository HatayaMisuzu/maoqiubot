import type { DatabaseSync } from 'node:sqlite'
import { now, one } from '../db/primitives.ts'
import { hasHistoryFts } from '../db/nextgen.ts'
import { effectiveDataSharing } from '../chat/principal.ts'
import { selectedModel } from '../chat/model-settings.ts'
import { requestEmbeddings } from '../chat/compatible.ts'
import { contextSettings } from './settings.ts'
import type { PluginHost } from '../plugins/host.ts'
import { localMessageScope, readableSegmentScope, shareScopeAllowed, type ContextSegmentRecord } from './segments.ts'
import { assertSubbotScopeAllowed, isInternalBotInstance, resolveSubbotModel } from '../subbots/index.ts'

const secretPattern = /(?:password|api[-_ ]?key|access token|private key|密码|密钥|令牌|私钥|\b(?:sk|ghp|xoxb|AIza)[-_][a-z0-9_-]{12,})/i

export function isIndexableMessage(row: any, db?: DatabaseSync): boolean {
  if (!row) return false
  if (row.instanceId !== 'main' && (!db || !isInternalBotInstance(db, String(row.instanceId)))) return false
  if (!['active', 'archived'].includes(String(row.threadState ?? 'active'))) return false
  if (!['message', 'task_update'].includes(String(row.kind))) return false
  const text = String(row.text ?? '').trim()
  if (!text) return false
  let data: any = {}
  try { data = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data ?? {}) } catch {}
  if ((data?.communication?.visibility ?? 'user_visible') !== 'user_visible') return false
  if (data?.communication?.type === 'automation_notice') return false
  return true
}

function hasMessageAttachments(row: any): number {
  try {
    const refs = typeof row.refs === 'string' ? JSON.parse(row.refs || '[]') : (row.refs ?? [])
    const data = typeof row.data === 'string' ? JSON.parse(row.data || '{}') : (row.data ?? {})
    if ((Array.isArray(refs) && refs.length > 0) || (Array.isArray(data.attachmentIds) && data.attachmentIds.length > 0)) return 1
  } catch {}
  return 0
}

function upsertEntry(db: DatabaseSync, entry: {
  kind: 'message' | 'segment'
  objectId: string
  threadId: string
  projectId: string | null
  role: string | null
  createdAt: string
  sourceRowid: number
  contextRevision: number
  resetVersion: number
  hasAttachments: number
  visibility: string
  body: string
}): number {
  const fts = hasHistoryFts(db)
  const existing = one(db, 'SELECT key FROM history_index_entries WHERE kind=? AND objectId=?', entry.kind, entry.objectId)
  if (existing) {
    db.prepare(`
      UPDATE history_index_entries
      SET threadId=?, projectId=?, role=?, createdAt=?, sourceRowid=?, contextRevision=?,
          resetVersion=?, hasAttachments=?, visibility=?, body=?
      WHERE key=?
    `).run(
      entry.threadId, entry.projectId, entry.role, entry.createdAt, entry.sourceRowid,
      entry.contextRevision, entry.resetVersion, entry.hasAttachments, entry.visibility,
      entry.body, existing.key
    )
    if (fts) {
      db.prepare('DELETE FROM history_fts WHERE rowid=?').run(existing.key)
      db.prepare('INSERT INTO history_fts(rowid, body) VALUES(?, ?)').run(existing.key, entry.body)
    }
    return Number(existing.key)
  }
  const inserted = db.prepare(`
    INSERT INTO history_index_entries(
      kind, objectId, threadId, projectId, role, createdAt, sourceRowid,
      contextRevision, resetVersion, hasAttachments, visibility, body
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    entry.kind, entry.objectId, entry.threadId, entry.projectId, entry.role, entry.createdAt,
    entry.sourceRowid, entry.contextRevision, entry.resetVersion, entry.hasAttachments,
    entry.visibility, entry.body
  )
  const key = Number(inserted.lastInsertRowid)
  if (fts) db.prepare('INSERT INTO history_fts(rowid, body) VALUES(?, ?)').run(key, entry.body)
  return key
}

export function deleteIndexEntry(db: DatabaseSync, kind: 'message' | 'segment', objectId: string) {
  if (!one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_index_entries'")) return
  const existing = one(db, 'SELECT key FROM history_index_entries WHERE kind=? AND objectId=?', kind, objectId)
  if (!existing) return
  if (hasHistoryFts(db)) db.prepare('DELETE FROM history_fts WHERE rowid=?').run(existing.key)
  db.prepare('DELETE FROM history_index_entries WHERE key=?').run(existing.key)
}

export function indexMessage(db: DatabaseSync, messageId: string): number | null {
  if (!one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_index_entries'")) return null
  const row = one(db, `
    SELECT m.rowid AS sourceRowid, m.id, m.threadId, m.role, m.kind, m.text, m.refs, m.data, m.createdAt,
           t.instanceId, t.projectId, t.state AS threadState, t.contextRevision,
           COALESCE(r.version, 0) AS resetVersion,
           COALESCE((SELECT anchor.rowid FROM messages anchor WHERE anchor.id=r.throughMessageId), 0) AS resetRowid
    FROM messages m
    JOIN threads t ON t.id=m.threadId
    LEFT JOIN thread_context_resets r ON r.threadId=m.threadId
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=t.id
    WHERE m.id=? AND ${localMessageScope} AND COALESCE(parent.kind,'')<>'deleted_message'
      AND COALESCE(parent.rowid,m.rowid)>resetRowid
  `, messageId)
  if (!row || !isIndexableMessage(row, db) || Number(row.sourceRowid) <= Number(row.resetRowid)) {
    deleteIndexEntry(db, 'message', messageId)
    return null
  }
  return upsertEntry(db, {
    kind: 'message',
    objectId: String(row.id),
    threadId: String(row.threadId),
    projectId: row.projectId == null ? null : String(row.projectId),
    role: String(row.role ?? ''),
    createdAt: String(row.createdAt),
    sourceRowid: Number(row.sourceRowid),
    contextRevision: Number(row.contextRevision ?? 0),
    resetVersion: Number(row.resetVersion ?? 0),
    hasAttachments: hasMessageAttachments(row),
    visibility: 'user_visible',
    body: String(row.text)
  })
}

export function indexSegment(db: DatabaseSync, segment: ContextSegmentRecord): number | null {
  if (!one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_index_entries'")) return null
  if (segment.status !== 'active') {
    deleteIndexEntry(db, 'segment', segment.segmentId)
    return null
  }
  const textParts = [
    segment.topic,
    segment.brief,
    segment.userIntent,
    ...segment.decisions,
    ...segment.constraints,
    ...segment.importantFacts,
    ...segment.unresolvedQuestions,
    segment.recentState,
    ...segment.items.map(i => i.text)
  ].filter(Boolean)
  const hasAttachments = segment.shareScope.includes('att:1') || segment.shareScope === 'full' ? 1 : 0
  return upsertEntry(db, {
    kind: 'segment',
    objectId: segment.segmentId,
    threadId: segment.threadId,
    projectId: segment.projectId,
    role: 'summary',
    createdAt: segment.createdAt,
    sourceRowid: segment.throughRowid,
    contextRevision: segment.contextRevision,
    resetVersion: segment.resetVersion,
    hasAttachments,
    visibility: 'user_visible',
    body: textParts.join('\n')
  })
}

export function rebuildHistoryIndex(
  db: DatabaseSync,
  options: { threadId?: string; batchSize?: number; signal?: AbortSignal } = {}
): { indexedMessages: number; indexedSegments: number; cancelled: boolean; ftsEnabled: boolean } {
  const batchSize = Math.max(20, Math.min(500, options.batchSize ?? 120))
  const fts = hasHistoryFts(db)
  if (options.threadId) {
    const keys = db.prepare('SELECT key FROM history_index_entries WHERE threadId=?').all(options.threadId) as { key: number }[]
    if (fts) {
      const del = db.prepare('DELETE FROM history_fts WHERE rowid=?')
      for (const k of keys) del.run(k.key)
    }
    db.prepare('DELETE FROM history_index_entries WHERE threadId=?').run(options.threadId)
  } else {
    if (fts) db.exec('DELETE FROM history_fts')
    db.exec('DELETE FROM history_index_entries')
  }

  let indexedMessages = 0
  let lastRowid = 0
  for (;;) {
    if (options.signal?.aborted) return { indexedMessages, indexedSegments: 0, cancelled: true, ftsEnabled: fts }
    const rows = db.prepare(`
      SELECT m.rowid AS sourceRowid, m.id, m.threadId, m.role, m.kind, m.text, m.refs, m.data, m.createdAt,
             t.instanceId, t.projectId, t.state AS threadState, t.contextRevision,
             COALESCE(r.version, 0) AS resetVersion,
             COALESCE((SELECT anchor.rowid FROM messages anchor WHERE anchor.id=r.throughMessageId), 0) AS resetRowid
      FROM messages m
      JOIN threads t ON t.id=m.threadId
      LEFT JOIN thread_context_resets r ON r.threadId=m.threadId
      LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=t.id
      WHERE m.rowid>? AND (t.instanceId='main' OR t.instanceId IN (SELECT id FROM subbots)) AND t.state IN ('active','archived')
        AND ${localMessageScope} AND COALESCE(parent.kind,'')<>'deleted_message' AND COALESCE(parent.rowid,m.rowid)>resetRowid
        AND (? IS NULL OR m.threadId=?)
      ORDER BY m.rowid ASC LIMIT ?
    `).all(lastRowid, options.threadId ?? null, options.threadId ?? null, batchSize)
    if (!rows.length) break
    for (const row of rows) {
      lastRowid = Number(row.sourceRowid)
      if (!isIndexableMessage(row, db) || Number(row.sourceRowid) <= Number(row.resetRowid)) continue
      upsertEntry(db, {
        kind: 'message',
        objectId: String(row.id),
        threadId: String(row.threadId),
        projectId: row.projectId == null ? null : String(row.projectId),
        role: String(row.role ?? ''),
        createdAt: String(row.createdAt),
        sourceRowid: Number(row.sourceRowid),
        contextRevision: Number(row.contextRevision ?? 0),
        resetVersion: Number(row.resetVersion ?? 0),
        hasAttachments: hasMessageAttachments(row),
        visibility: 'user_visible',
        body: String(row.text)
      })
      indexedMessages++
    }
  }

  let indexedSegments = 0
  const segments = db.prepare(`
    SELECT s.* FROM context_segments s
    JOIN threads t ON t.id=s.threadId
    LEFT JOIN thread_context_resets r ON r.threadId=t.id
    WHERE s.status='active' AND (t.instanceId='main' OR t.instanceId IN (SELECT id FROM subbots)) AND t.state IN ('active','archived')
      AND s.projectId IS t.projectId AND s.contextRevision=t.contextRevision AND s.resetVersion=COALESCE(r.version,0) AND ${readableSegmentScope}
      AND (? IS NULL OR s.threadId=?)
  `).all(options.threadId ?? null, options.threadId ?? null)
  for (const row of segments) {
    if (options.signal?.aborted) return { indexedMessages, indexedSegments, cancelled: true, ftsEnabled: fts }
    const payload = JSON.parse(String(row.payload || '{}'))
    const textParts = [
      row.topic, row.brief, payload.userIntent,
      ...(payload.decisions ?? []), ...(payload.constraints ?? []),
      ...(payload.importantFacts ?? []), ...(payload.unresolvedQuestions ?? []),
      payload.recentState
    ].filter(Boolean)
    upsertEntry(db, {
      kind: 'segment',
      objectId: String(row.segmentId),
      threadId: String(row.threadId),
      projectId: row.projectId == null ? null : String(row.projectId),
      role: 'summary',
      createdAt: String(row.createdAt),
      sourceRowid: Number(row.throughRowid),
      contextRevision: Number(row.contextRevision),
      resetVersion: Number(row.resetVersion),
      hasAttachments: String(row.shareScope).includes('att:1') || row.shareScope === 'full' ? 1 : 0,
      visibility: 'user_visible',
      body: textParts.join('\n')
    })
    indexedSegments++
  }

  return { indexedMessages, indexedSegments, cancelled: false, ftsEnabled: fts }
}

export type EmbeddingBackend = {
  providerId: string
  model: string
  version: string
  plugin: boolean
  sharePersonal: boolean
  shareProject: boolean
  shareAttachments: boolean
  embed(texts: string[], signal?: AbortSignal): Promise<{ vectors: number[][]; dimensions: number }>
}

export function resolveEmbeddingBackend(dir: string, plugins?: PluginHost): EmbeddingBackend | null {
  const settings = contextSettings(dir)
  if (!settings.embeddingModelId) return null
  if (settings.embeddingModelId.startsWith('plugin:')) {
    const pluginEmb = plugins?.embeddingProvider?.(settings.embeddingModelId)
    if (!pluginEmb) return null
    return {
      providerId: pluginEmb.id,
      model: pluginEmb.model,
      version: pluginEmb.version ?? '1',
      plugin: true,
      sharePersonal: true,
      shareProject: true,
      shareAttachments: false,
      async embed(texts, signal) {
        const vectors = await pluginEmb.embed({ texts, signal })
        return { vectors, dimensions: vectors[0]?.length ?? 0 }
      }
    }
  }
  try {
    const config = selectedModel(dir, settings.embeddingModelId)
    if (!config) return null
    const modelName = settings.embeddingModelName || config.model.model
    return {
      providerId: config.model.id,
      model: modelName,
      version: settings.embeddingPath,
      plugin: false,
      sharePersonal: config.model.sharePersonal,
      shareProject: config.model.shareProject,
      shareAttachments: config.model.shareAttachments,
      async embed(texts, signal) {
        const snapshot = JSON.stringify(config)
        const ensureCurrent = () => {
          const liveSettings = contextSettings(dir)
          if (liveSettings.embeddingModelId !== settings.embeddingModelId ||
              liveSettings.embeddingModelName !== settings.embeddingModelName || liveSettings.embeddingPath !== settings.embeddingPath ||
              JSON.stringify(selectedModel(dir, config.model.id)) !== snapshot)
            throw new Error('向量模型配置或共享授权已变化')
        }
        ensureCurrent()
        const res = await requestEmbeddings(config, texts, { model: modelName, path: settings.embeddingPath, signal })
        signal?.throwIfAborted()
        ensureCurrent()
        return { vectors: res.vectors, dimensions: res.dimensions }
      }
    }
  } catch {
    return null
  }
}

export async function indexMissingEmbeddings(
  db: DatabaseSync,
  dir: string,
  options: { threadId?: string; projectId?: string | null; limit?: number; plugins?: PluginHost; signal?: AbortSignal } = {}
): Promise<{ enabled: boolean; indexed: number; skippedSensitive: number; error?: string }> {
  const backend = resolveEmbeddingBackend(dir, options.plugins)
  if (!backend) return { enabled: false, indexed: 0, skippedSensitive: 0 }
  const limit = Math.max(1, Math.min(64, options.limit ?? 24))
  const candidates = db.prepare(`
    SELECT e.key, e.projectId, e.hasAttachments, e.body, e.role, e.kind, t.instanceId, s.shareScope,
      COALESCE(json_array_length(parent.refs),0)+COALESCE(json_array_length(parent.data,'$.attachmentIds'),0) AS parentAttachments
    FROM history_index_entries e
    JOIN threads t ON t.id=e.threadId
    LEFT JOIN context_segments s ON e.kind='segment' AND s.segmentId=e.objectId
    LEFT JOIN messages m ON e.kind='message' AND m.id=e.objectId
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=t.id
    LEFT JOIN thread_context_resets r ON r.threadId=t.id
    LEFT JOIN messages anchor ON anchor.id=r.throughMessageId
    WHERE t.state IN ('active','archived') AND (t.instanceId='main' OR t.instanceId IN (SELECT id FROM subbots))
      AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.id=t.projectId AND p.lifecycle IS NOT NULL)
      AND e.projectId IS t.projectId AND e.contextRevision=COALESCE(t.contextRevision,0)
      AND e.resetVersion=COALESCE(r.version,0) AND e.sourceRowid>COALESCE(anchor.rowid,0)
      AND ((e.kind='segment' AND s.status='active' AND ${readableSegmentScope}) OR (e.kind='message' AND m.kind IN ('message','task_update')
        AND COALESCE(parent.kind,'')<>'deleted_message' AND COALESCE(parent.rowid,m.rowid)>COALESCE(anchor.rowid,0)
        AND ${localMessageScope}))
      AND (? OR e.projectId IS ?) AND (? IS NULL OR e.threadId=?)
      AND NOT EXISTS(
        SELECT 1 FROM history_embeddings v
        WHERE v.entryKey=e.key AND v.providerId=? AND v.model=? AND v.version=?
      )
    ORDER BY e.sourceRowid DESC LIMIT ?
  `).all(Number(options.projectId === undefined), options.projectId ?? null, options.threadId ?? null, options.threadId ?? null, backend.providerId, backend.model, backend.version, limit) as any[]

  const botGrants = new Map<string, ReturnType<typeof effectiveDataSharing> | null>()
  const getBotSharing = (row: any) => {
    const key = JSON.stringify([row.instanceId, row.projectId])
    if (!botGrants.has(key)) {
      try {
        const bot = assertSubbotScopeAllowed(db, row.instanceId, row.projectId ?? null, false)
        const model = resolveSubbotModel(dir, bot, options.plugins)
        botGrants.set(key, !model.available || backend.plugin ? null : effectiveDataSharing({
          provider: model.pluginModel ? 'plugin' : model.config ? 'configured' : 'codex',
          model: model.config?.model, permissions: bot.permissions
        }))
      } catch { botGrants.set(key, null) }
    }
    return botGrants.get(key)
  }
  const eligible: any[] = []
  let skippedSensitive = 0
  for (const row of candidates) {
    const isProject = row.projectId != null
    if (isProject && !backend.shareProject) continue
    if (!isProject && !backend.sharePersonal) continue
    const botSharing = row.instanceId === 'main' ? null : getBotSharing(row)
    if (row.instanceId !== 'main' && !(isProject ? botSharing?.shareProject : botSharing?.sharePersonal)) continue
    const includeAttachments = backend.shareAttachments && botSharing?.shareAttachments !== false
    const includePersonal = backend.sharePersonal && botSharing?.sharePersonal !== false
    const includeProject = backend.shareProject && botSharing?.shareProject !== false
    if (row.kind === 'message' && !includeAttachments && (row.hasAttachments || row.parentAttachments || row.role !== 'user')) continue
    if (row.kind === 'segment' && !shareScopeAllowed(String(row.shareScope), { includeAttachments, includePersonal, includeProject })) continue
    if (secretPattern.test(String(row.body))) {
      skippedSensitive++
      continue
    }
    eligible.push(row)
  }
  if (!eligible.length) return { enabled: true, indexed: 0, skippedSensitive }
  const abort = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal
  const compareGrants = () => {
    if (!db.isOpen) throw new Error('工作台已经关闭')
    for (const [key, before] of liveGrants) {
      const [instanceId, projectId] = JSON.parse(key)
      botGrants.delete(key)
      if (JSON.stringify(getBotSharing({ instanceId, projectId })) !== JSON.stringify(before))
        throw new Error('小毛球向量索引共享授权已变化')
    }
  }
  const liveGrants = new Map(botGrants)
  const verify = setInterval(() => {
    try { compareGrants() } catch (error) { abort.abort(error) }
  }, 250)
  verify.unref()
  try {
    signal.throwIfAborted()
    const res = await backend.embed(eligible.map(r => String(r.body).slice(0, 4000)), signal)
    signal.throwIfAborted()
    compareGrants()
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO history_embeddings(entryKey, providerId, model, dimensions, version, vector, updatedAt)
      VALUES(?,?,?,?,?,?,?)
    `)
    const at = now()
    for (let i = 0; i < eligible.length; i++) {
      stmt.run(eligible[i].key, backend.providerId, backend.model, res.dimensions, backend.version, JSON.stringify(res.vectors[i]), at)
    }
    return { enabled: true, indexed: eligible.length, skippedSensitive }
  } catch (e) {
    return { enabled: true, indexed: 0, skippedSensitive, error: (e as Error).message }
  } finally {
    clearInterval(verify)
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}
