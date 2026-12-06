import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, normalizeFactKey, now, one, required } from '../db/primitives.ts'
import { assertSubbotScopeAllowed } from './index.ts'

export type BotMemoryKind = 'fact' | 'experience' | 'preference' | 'todo' | 'handoff'
const validKinds = new Set<BotMemoryKind>(['fact', 'experience', 'preference', 'todo', 'handoff'])
const secretPattern = /(?:password|api[-_ ]?key|access token|private key|密码|密钥|令牌|私钥|\b(?:sk|ghp|xoxb|AIza)[-_][a-z0-9_-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i

export type BotMemoryRecord = {
  id: string
  botId: string
  scopeType: 'personal' | 'project'
  projectId: string | null
  kind: BotMemoryKind
  factKey: string | null
  body: string
  sourceRef: string | null
  revision: number
  createdAt: string
  updatedAt: string
}

function hydrateMemory(row: any): BotMemoryRecord {
  return {
    id: String(row.id),
    botId: String(row.botId),
    scopeType: row.scopeType as 'personal' | 'project',
    projectId: row.projectId == null ? null : String(row.projectId),
    kind: row.kind as BotMemoryKind,
    factKey: row.factKey == null ? null : String(row.factKey),
    body: String(row.body),
    sourceRef: row.sourceRef == null ? null : String(row.sourceRef),
    revision: Number(row.revision ?? 1),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

export function listBotMemories(
  db: DatabaseSync,
  botId: string,
  opts: { scopeType?: 'personal' | 'project'; projectId?: string | null; hasProjectFilter?: boolean; query?: string; limit?: number } = {}
): BotMemoryRecord[] {
  must(db, 'SELECT id FROM subbots WHERE id=?', botId)
  const limit = Math.max(1, Math.min(200, opts.limit ?? 60))
  const q = (opts.query ?? '').trim().toLowerCase()
  const params: any[] = [botId]
  let filterSql = ''
  if (opts.scopeType) {
    filterSql += ' AND scopeType=?'
    params.push(opts.scopeType)
  }
  if (opts.hasProjectFilter) {
    if (opts.projectId == null) {
      filterSql += " AND scopeType='personal' AND projectId IS NULL"
    } else {
      filterSql += " AND scopeType='project' AND projectId=?"
      params.push(opts.projectId)
    }
  }
  if (q) {
    filterSql += " AND (instr(lower(body), ?) > 0 OR instr(lower(COALESCE(factKey, '')), ?) > 0)"
    params.push(q, q)
  }
  params.push(limit)
  const rows = db.prepare(`
    SELECT * FROM bot_memories
    WHERE botId=? AND forgotten=0${filterSql}
    ORDER BY updatedAt DESC, id DESC
    LIMIT ?
  `).all(...params) as any[]
  return rows.map(hydrateMemory)
}

export function recallBotMemories(
  db: DatabaseSync,
  botId: string,
  projectId: string | null,
  queryText: string,
  limit = 8
): BotMemoryRecord[] {
  if (!one(db, 'SELECT 1 FROM subbots WHERE id=?', botId)) return []
  const scopeType = projectId ? 'project' : 'personal'
  const all = db.prepare(`
    SELECT * FROM bot_memories
    WHERE botId=? AND scopeType=? AND projectId IS ? AND forgotten=0
    ORDER BY updatedAt DESC, id DESC
    LIMIT 120
  `).all(botId, scopeType, projectId) as any[]
  if (!all.length) return []
  const words = queryText.toLowerCase().slice(0, 600).match(/\p{Script=Han}+|[\w.-]{2,}/gu) ?? []
  const terms = [...new Set(words.flatMap(word => {
    const chars = Array.from(word)
    if (!/\p{Script=Han}/u.test(word) || chars.length <= 2) return [word]
    return chars.flatMap((_, i) => [chars.slice(i, i + 3).join(''), chars.slice(i, i + 2).join('')]).filter(t => t.length >= 2)
  }))].slice(0, 32)
  if (!terms.length) return all.slice(0, Math.min(limit, 5)).map(hydrateMemory)
  const scored = all.map(row => {
    const hay = String(row.body ?? '').toLowerCase()
    const key = String(row.factKey ?? '').toLowerCase()
    let score = row.kind === 'handoff' || row.kind === 'todo' ? 1 : 0
    for (const term of terms) {
      if (key && key.includes(term)) score += 4
      else if (hay.includes(term)) score += 2
    }
    return { row, score }
  })
  scored.sort((a, b) => b.score - a.score || String(b.row.updatedAt).localeCompare(String(a.row.updatedAt)))
  return scored.slice(0, limit).map(item => hydrateMemory(item.row))
}

export function saveBotMemory(
  db: DatabaseSync,
  botId: string,
  b: any,
  opts: { projectId?: string | null; sourceRef?: string | null; skipScopeCheck?: boolean } = {}
): BotMemoryRecord {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('工作记忆参数须为对象')
  const projectId = b.projectId !== undefined ? (b.projectId || null) : (opts.projectId ?? null)
  if (!opts.skipScopeCheck) {
    assertSubbotScopeAllowed(db, botId, projectId, false)
  } else {
    must(db, 'SELECT id FROM subbots WHERE id=?', botId)
  }
  const scopeType: 'personal' | 'project' = projectId ? 'project' : 'personal'
  const kind = (b.kind ?? 'fact') as BotMemoryKind
  if (!validKinds.has(kind)) fail('工作记忆类型须为 fact、experience、preference、todo 或 handoff')
  const body = required(b.body, '工作记忆正文').slice(0, 4000)
  if (secretPattern.test(body)) fail('工作记忆不能保存密码、密钥、令牌等敏感凭据', 400)
  const factKey = b.factKey != null && String(b.factKey).trim()
    ? normalizeFactKey(String(b.factKey)).slice(0, 120)
    : null
  const sourceRef = b.sourceRef != null ? String(b.sourceRef).slice(0, 160) : (opts.sourceRef ?? null)

  return inTransaction(db, () => {
    const ts = now()
    // Upsert by (botId, scopeType, projectId, kind, factKey) when factKey is given
    if (factKey) {
      const existing = one(db, `
        SELECT * FROM bot_memories
        WHERE botId=? AND scopeType=? AND projectId IS ? AND kind=? AND factKey=? AND forgotten=0
        LIMIT 1
      `, botId, scopeType, projectId, kind, factKey)
      if (existing) {
        const nextRev = Number(existing.revision) + 1
        db.prepare('UPDATE bot_memories SET body=?, sourceRef=?, revision=?, updatedAt=? WHERE id=?')
          .run(body, sourceRef ?? existing.sourceRef, nextRev, ts, existing.id)
        db.prepare('INSERT INTO bot_memory_revisions(memoryId, rev, kind, factKey, body, createdAt) VALUES(?,?,?,?,?,?)')
          .run(existing.id, nextRev, kind, factKey, body, ts)
        changed(db, 'subbot_memory', { botId, memoryId: existing.id, projectId, action: 'updated' })
        return hydrateMemory(must(db, 'SELECT * FROM bot_memories WHERE id=?', existing.id))
      }
    }
    const memoryId = 'bmem-' + id().replaceAll('-', '').slice(0, 16)
    db.prepare(`
      INSERT INTO bot_memories(id, botId, scopeType, projectId, kind, factKey, body, sourceRef, revision, forgotten, createdAt, updatedAt)
      VALUES(?,?,?,?,?,?,?,?,1,0,?,?)
    `).run(memoryId, botId, scopeType, projectId, kind, factKey, body, sourceRef, ts, ts)
    db.prepare('INSERT INTO bot_memory_revisions(memoryId, rev, kind, factKey, body, createdAt) VALUES(?,1,?,?,?,?)')
      .run(memoryId, kind, factKey, body, ts)
    changed(db, 'subbot_memory', { botId, memoryId, projectId, action: 'created' })
    return hydrateMemory(must(db, 'SELECT * FROM bot_memories WHERE id=?', memoryId))
  })
}

export function updateBotMemory(
  db: DatabaseSync,
  botId: string,
  memoryId: string,
  b: any,
  scopedProjectId?: string | null
): BotMemoryRecord {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('更新工作记忆须为对象')
  return inTransaction(db, () => {
    const existing = hydrateMemory(must(db, 'SELECT * FROM bot_memories WHERE id=? AND botId=? AND forgotten=0', memoryId, botId))
    if (scopedProjectId !== undefined && existing.projectId !== scopedProjectId) {
      fail('无法修改其他项目范围的工作记忆', 403)
    }
    if (b.expectedRevision !== undefined && Number(b.expectedRevision) !== existing.revision) {
      throw Object.assign(new Error('工作记忆版本已变化，请刷新后再修改'), { status: 409, current: existing })
    }
    const kind = b.kind !== undefined ? (b.kind as BotMemoryKind) : existing.kind
    if (!validKinds.has(kind)) fail('无效的工作记忆类型')
    const body = b.body !== undefined ? required(b.body, '工作记忆正文').slice(0, 4000) : existing.body
    if (secretPattern.test(body)) fail('工作记忆不能保存密码、密钥、令牌等敏感凭据', 400)
    const factKey = b.factKey !== undefined
      ? (b.factKey == null || !String(b.factKey).trim() ? null : normalizeFactKey(String(b.factKey)).slice(0, 120))
      : existing.factKey
    const nextRev = existing.revision + 1
    const ts = now()
    db.prepare('UPDATE bot_memories SET kind=?, factKey=?, body=?, revision=?, updatedAt=? WHERE id=?')
      .run(kind, factKey, body, nextRev, ts, memoryId)
    db.prepare('INSERT INTO bot_memory_revisions(memoryId, rev, kind, factKey, body, createdAt) VALUES(?,?,?,?,?,?)')
      .run(memoryId, nextRev, kind, factKey, body, ts)
    changed(db, 'subbot_memory', { botId, memoryId, projectId: existing.projectId, action: 'updated' })
    return hydrateMemory(must(db, 'SELECT * FROM bot_memories WHERE id=?', memoryId))
  })
}

export function forgetBotMemory(
  db: DatabaseSync,
  botId: string,
  memoryId: string,
  expectedRevision?: number,
  scopedProjectId?: string | null
) {
  return inTransaction(db, () => {
    const existing = hydrateMemory(must(db, 'SELECT * FROM bot_memories WHERE id=? AND botId=? AND forgotten=0', memoryId, botId))
    if (scopedProjectId !== undefined && existing.projectId !== scopedProjectId) {
      fail('无法遗忘其他项目范围的工作记忆', 403)
    }
    if (expectedRevision !== undefined && Number(expectedRevision) !== existing.revision) {
      throw Object.assign(new Error('工作记忆版本已变化，请刷新后再遗忘'), { status: 409, current: existing })
    }
    db.prepare('UPDATE bot_memories SET forgotten=1, updatedAt=? WHERE id=?').run(now(), memoryId)
    changed(db, 'subbot_memory', { botId, memoryId, projectId: existing.projectId, action: 'forgotten' })
    return { id: memoryId, botId, forgotten: true }
  })
}
