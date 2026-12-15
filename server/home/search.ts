import { expiredEntry, fail, iso, projectAccess, one, now, parse } from './common.ts'
import type { Context, DB } from './common.ts'
import { sharedRecordSql } from './visibility.ts'

const recordBodyExpr = "COALESCE(json_extract(v.snapshot,'$.factKey'),'') || ' ' || COALESCE(json_extract(v.snapshot,'$.extra.title'),'') || ' ' || COALESCE(json_extract(v.snapshot,'$.body'),'')"
const sourceBodyExpr = "s.title || ' ' || s.text || ' ' || s.author || ' ' || s.platform"
const entryBodyExpr = "COALESCE(e.source_key,'') || ' ' || e.value_json"
const attachmentBodyExpr = "a.name || ' ' || a.mime"

function installArchiveSearchTriggers(db: DB) {
  db.exec(`
    DROP TRIGGER IF EXISTS search_source_insert;
    DROP TRIGGER IF EXISTS search_source_update;
    DROP TRIGGER IF EXISTS search_source_delete;
    DROP TRIGGER IF EXISTS search_record_insert;
    DROP TRIGGER IF EXISTS search_record_update;
    DROP TRIGGER IF EXISTS search_record_revision;
    DROP TRIGGER IF EXISTS search_record_delete;
    DROP TRIGGER IF EXISTS search_entry_insert;
    DROP TRIGGER IF EXISTS search_entry_update;
    DROP TRIGGER IF EXISTS search_entry_delete;
    DROP TRIGGER IF EXISTS search_attachment_insert;
    DROP TRIGGER IF EXISTS search_attachment_update;
    DROP TRIGGER IF EXISTS search_attachment_delete;

    CREATE TRIGGER search_source_insert AFTER INSERT ON sources BEGIN
      INSERT OR IGNORE INTO archive_search_keys(kind,objectId) VALUES('source',new.id);
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='source' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT key, new.title || ' ' || new.text || ' ' || new.author || ' ' || new.platform
        FROM archive_search_keys WHERE kind='source' AND objectId=new.id;
    END;
    CREATE TRIGGER search_source_update AFTER UPDATE OF title,text,author,platform ON sources BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='source' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT key, new.title || ' ' || new.text || ' ' || new.author || ' ' || new.platform
        FROM archive_search_keys WHERE kind='source' AND objectId=new.id;
    END;
    CREATE TRIGGER search_source_delete AFTER DELETE ON sources BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='source' AND objectId=old.id);
      DELETE FROM archive_search_keys WHERE kind='source' AND objectId=old.id;
    END;

    CREATE TRIGGER search_record_insert AFTER INSERT ON records BEGIN
      INSERT OR IGNORE INTO archive_search_keys(kind,objectId) VALUES('record',new.id);
    END;
    CREATE TRIGGER search_record_update AFTER UPDATE OF forgotten,revision ON records
      WHEN old.forgotten<>new.forgotten OR old.revision<>new.revision BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='record' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT k.key, ${recordBodyExpr}
        FROM record_revisions v
        JOIN archive_search_keys k ON k.kind='record' AND k.objectId=new.id
        WHERE v.record_id=new.id AND v.rev=new.revision AND new.forgotten=0;
    END;
    CREATE TRIGGER search_record_revision AFTER INSERT ON record_revisions BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='record' AND objectId=new.record_id);
      INSERT INTO archive_search(rowid,body)
        SELECT k.key, COALESCE(json_extract(new.snapshot,'$.factKey'),'') || ' ' || COALESCE(json_extract(new.snapshot,'$.extra.title'),'') || ' ' || COALESCE(json_extract(new.snapshot,'$.body'),'')
        FROM records r
        JOIN archive_search_keys k ON k.kind='record' AND k.objectId=r.id
        WHERE r.id=new.record_id AND r.revision=new.rev AND r.forgotten=0;
    END;
    CREATE TRIGGER search_record_delete AFTER DELETE ON records BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='record' AND objectId=old.id);
      DELETE FROM archive_search_keys WHERE kind='record' AND objectId=old.id;
    END;

    CREATE TRIGGER search_entry_insert AFTER INSERT ON collection_entries BEGIN
      INSERT OR IGNORE INTO archive_search_keys(kind,objectId) VALUES('entry',new.id);
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='entry' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT key, COALESCE(new.source_key,'') || ' ' || new.value_json
        FROM archive_search_keys WHERE kind='entry' AND objectId=new.id;
    END;
    CREATE TRIGGER search_entry_update AFTER UPDATE OF value_json,source_key ON collection_entries BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='entry' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT key, COALESCE(new.source_key,'') || ' ' || new.value_json
        FROM archive_search_keys WHERE kind='entry' AND objectId=new.id;
    END;
    CREATE TRIGGER search_entry_delete AFTER DELETE ON collection_entries BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='entry' AND objectId=old.id);
      DELETE FROM archive_search_keys WHERE kind='entry' AND objectId=old.id;
    END;

    CREATE TRIGGER search_attachment_insert AFTER INSERT ON attachments BEGIN
      INSERT OR IGNORE INTO archive_search_keys(kind,objectId) VALUES('attachment',new.id);
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='attachment' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT key, new.name || ' ' || new.mime
        FROM archive_search_keys WHERE kind='attachment' AND objectId=new.id;
    END;
    CREATE TRIGGER search_attachment_update AFTER UPDATE OF name,mime ON attachments BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='attachment' AND objectId=new.id);
      INSERT INTO archive_search(rowid,body)
        SELECT key, new.name || ' ' || new.mime
        FROM archive_search_keys WHERE kind='attachment' AND objectId=new.id;
    END;
    CREATE TRIGGER search_attachment_delete AFTER DELETE ON attachments BEGIN
      DELETE FROM archive_search WHERE rowid=(SELECT key FROM archive_search_keys WHERE kind='attachment' AND objectId=old.id);
      DELETE FROM archive_search_keys WHERE kind='attachment' AND objectId=old.id;
    END;
  `)
}

export function initSearch(db: DB) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_project_updated ON records(project_id,updated_at) WHERE forgotten=0;
    CREATE INDEX IF NOT EXISTS records_project_kind_updated ON records(project_id,kind,updated_at) WHERE forgotten=0;
    CREATE INDEX IF NOT EXISTS sources_created ON sources(created_at);
    CREATE INDEX IF NOT EXISTS sources_platform_created ON sources(platform,created_at);
    CREATE INDEX IF NOT EXISTS records_source ON records(source_id);
  `)
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS archive_search USING fts5(body, tokenize='trigram')")
  } catch (e) {
    if (/no such module: fts5|no such tokenizer: trigram/i.test((e as Error).message)) return
    throw e
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_search_keys(key INTEGER PRIMARY KEY,kind TEXT NOT NULL,objectId TEXT NOT NULL,UNIQUE(kind,objectId));
  `)
  rebuildArchiveSearch(db)
}

export function upgradeHomeSearchIndex(db: DB) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_project_kind_updated ON records(project_id,kind,updated_at) WHERE forgotten=0;
    CREATE INDEX IF NOT EXISTS entries_collection_updated ON collection_entries(collection_id,updated_at);
  `)
  const hasFts = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE name='archive_search'"))
  if (!hasFts) {
    try {
      db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS archive_search USING fts5(body, tokenize='trigram')")
      db.exec('CREATE TABLE IF NOT EXISTS archive_search_keys(key INTEGER PRIMARY KEY,kind TEXT NOT NULL,objectId TEXT NOT NULL,UNIQUE(kind,objectId))')
    } catch (e) {
      if (/no such module: fts5|no such tokenizer: trigram/i.test((e as Error).message)) return
      throw e
    }
  }
  rebuildArchiveSearch(db)
}

function rebuildArchiveSearch(db: DB) {
  db.exec(`
    DELETE FROM archive_search;
    DELETE FROM archive_search_keys;
    INSERT INTO archive_search_keys(kind,objectId)
      SELECT 'source',id FROM sources
      UNION ALL SELECT 'record',id FROM records
      UNION ALL SELECT 'entry',id FROM collection_entries
      UNION ALL SELECT 'attachment',id FROM attachments;
    INSERT INTO archive_search(rowid,body)
      SELECT k.key, ${sourceBodyExpr}
      FROM sources s JOIN archive_search_keys k ON k.kind='source' AND k.objectId=s.id;
    INSERT INTO archive_search(rowid,body)
      SELECT k.key, ${recordBodyExpr}
      FROM records r
      JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
      JOIN archive_search_keys k ON k.kind='record' AND k.objectId=r.id
      WHERE r.forgotten=0;
    INSERT INTO archive_search(rowid,body)
      SELECT k.key, ${entryBodyExpr}
      FROM collection_entries e
      JOIN archive_search_keys k ON k.kind='entry' AND k.objectId=e.id;
    INSERT INTO archive_search(rowid,body)
      SELECT k.key, ${attachmentBodyExpr}
      FROM attachments a
      JOIN archive_search_keys k ON k.kind='attachment' AND k.objectId=a.id;
  `)
  installArchiveSearchTriggers(db)
}

export function extractHomeQueryTerms(query: string): string[] {
  const clean = query.toLowerCase().slice(0, 500)
  const words = clean.match(/\p{Script=Han}+|[\w.-]{2,}/gu) ?? []
  const stop = new Set(['什么', '怎么', '我们', '一下', '这个', '那个', '是不是', '可以', '请问', '帮我', 'the', 'and', 'for', 'with', 'that', 'this', 'what', 'about'])
  const out = new Set<string>()
  for (const word of words) {
    if (stop.has(word)) continue
    out.add(word)
    const chars = Array.from(word)
    if (/\p{Script=Han}/u.test(word) && chars.length > 2) {
      for (let i = 0; i < chars.length; i++) {
        if (i + 3 <= chars.length) {
          const g3 = chars.slice(i, i + 3).join('')
          if (!stop.has(g3)) out.add(g3)
        }
        if (i + 2 <= chars.length) {
          const g2 = chars.slice(i, i + 2).join('')
          if (!stop.has(g2)) out.add(g2)
        }
      }
    }
  }
  return [...out].filter(t => t.length >= 2).slice(0, 32)
}

function buildFtsMatchExpression(query: string, terms: string[]): string | null {
  const ftsTokens = new Set<string>()
  for (const t of terms) {
    if (Array.from(t).length >= 3) ftsTokens.add(t)
  }
  const trimmed = query.trim().toLowerCase()
  if (!ftsTokens.size && Array.from(trimmed).length >= 3) {
    ftsTokens.add(trimmed)
  }
  if (!ftsTokens.size) return null
  return [...ftsTokens].slice(0, 14).map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR ')
}

function summarizeEntryValues(rawJson: unknown): string {
  try {
    const obj = parse(rawJson)
    if (!obj || typeof obj !== 'object') return String(rawJson ?? '').slice(0, 240)
    const parts: string[] = []
    if (obj.title != null && String(obj.title).trim()) parts.push(String(obj.title).trim())
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'title' || v == null || String(v).trim() === '') continue
      parts.push(`${k}: ${String(v).trim()}`)
      if (parts.join(' · ').length >= 220) break
    }
    return parts.join(' · ').slice(0, 240)
  } catch {
    return String(rawJson ?? '').slice(0, 240)
  }
}

function normalizeKey(s: string) {
  return s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

function isConfirmedRecord(snap: any, submitter: string): boolean {
  return ['owner', 'server'].includes(String(snap?.confirmationBy ?? submitter)) &&
    ['user', 'confirmed', 'observed'].includes(String(snap?.confirmation))
}

function computeAuthority(snap: any, submitter: string, sourceId: string | null): string {
  const by = String(snap?.confirmationBy ?? submitter)
  if (by === 'owner' && ['user', 'confirmed'].includes(String(snap?.confirmation))) return 'owner_confirmed'
  if (by === 'server' && ['observed', 'confirmed'].includes(String(snap?.confirmation))) return 'system_evidence'
  if (snap?.sourceType === 'external_source' || sourceId) return 'external_source'
  if (snap?.confirmation === 'inferred' || snap?.sourceType === 'inferred') return 'inferred'
  return 'unverified'
}

function computeStatus(snap: any, at: string, isHistoricalRev = false): 'current' | 'expired' | 'upcoming' | 'superseded' | 'archived' | 'historical' {
  if (isHistoricalRev) return 'historical'
  if (snap?.status === 'archived') return 'archived'
  if (snap?.status === 'superseded' || snap?.supersededBy) return 'superseded'
  if (snap?.validUntil && String(snap.validUntil) <= at) return 'expired'
  if (snap?.validFrom && String(snap.validFrom) > at) return 'upcoming'
  return 'current'
}

type Cursor = [number, string, string, string] | { offset: number }
const fallbackConnections = new WeakSet<DB>()
function readCursor(value: string | null): Cursor | null {
  if (!value) return null
  try {
    if (value.length > 512 || !/^[\w-]+$/.test(value)) throw Error()
    const fields = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (Array.isArray(fields) && fields.length === 4 && [0, 1].includes(fields[0]) && fields.slice(1).every(x => typeof x === 'string')) {
      return fields as [number, string, string, string]
    }
    if (fields && typeof fields === 'object' && !Array.isArray(fields) && Number.isSafeInteger(fields.offset) && fields.offset >= 0) {
      return { offset: fields.offset }
    }
    throw Error()
  } catch { fail(400, '检索游标无效') }
}

function ensureSearchFold(db: DB) {
  if (!fallbackConnections.has(db)) {
    db.function('search_fold', { deterministic: true }, v => String(v ?? '').toLowerCase())
    fallbackConnections.add(db)
  }
}

export function search(db: DB, ctx: Context) {
  const { principal: p, query: q } = ctx
  const project = q.get('projectId')
  const query = (q.get('q') ?? '').trim()
  if (project) projectAccess(db, p, project)
  if (query.length > 500 || query.includes('\0')) fail(400, '检索词须在 500 字符以内')
  const explicit = [...new Set([...q.getAll('ref'), ...q.getAll('id')])]
  if (explicit.length > 100 || explicit.some(ref => ref.length > 128)) fail(400, '检索引用过多或无效')
  const requested = Number(q.get('limit') ?? 50)
  if (!Number.isSafeInteger(requested) || requested < 1) fail(400, 'limit 须为正整数')
  const limit = Math.min(requested, 100)
  const cursor = readCursor(q.get('cursor'))
  const kindParam = q.get('kind')
  const scope = q.get('scope')
  const recordType = q.get('recordType')?.trim() || q.get('type')?.trim() || null
  const spaceIdFilter = q.get('spaceId')?.trim() || null
  const collectionIdFilter = q.get('collectionId')?.trim() || null
  const statusFilter = q.get('status')?.trim() || (q.get('includeHistory') === '1' ? 'historical' : 'current')
  const sortMode = q.get('sort')?.trim() || (query ? 'relevance' : 'recent')
  const includeEntries = q.get('includeEntries') === '1'

  if (kindParam && !['record', 'source', 'entry', 'attachment', 'all'].includes(kindParam)) fail(400, '未知检索类型')
  if (!['current', 'expired', 'superseded', 'archived', 'historical', 'all'].includes(statusFilter)) fail(400, '未知状态筛选')
  if (!['recent', 'relevance'].includes(sortMode)) fail(400, '未知排序方式')
  if (scope && (scope !== 'personal' || project || !p.owner)) fail(403, '个人资料仅对所有者开放')

  const wantRecords = !kindParam || kindParam === 'record' || kindParam === 'all'
  const wantSources = !kindParam || kindParam === 'source' || kindParam === 'all'
  const wantEntries = kindParam === 'entry' || kindParam === 'all' || includeEntries || Boolean(spaceIdFilter || collectionIdFilter)
  const wantAttachments = kindParam === 'attachment' || kindParam === 'all'

  const fromIso = iso(q.get('from'), 'from')
  const toIso = iso(q.get('to'), 'to')
  const sourceFilter = q.get('sourceId')
  const platformFilter = q.get('platform')
  const currentIso = now()
  const terms = query ? extractHomeQueryTerms(query) : []
  const hasFts = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE name='archive_search'"))
  const ftsExpr = hasFts && query ? buildFtsMatchExpression(query, terms) : null
  // Only fall back to full-table scan when query has NO 3+ char FTS token at all (e.g. a 2-char CJK query).
  const rawTokens = query ? (query.toLowerCase().match(/\p{Script=Han}+|[\w.-]{2,}/gu) ?? []) : []
  const hasIndependentShortToken = rawTokens.some(t => Array.from(t).length < 3) || (query.length > 0 && Array.from(query).length < 3)
  const useFtsOnly = Boolean(ftsExpr) && !hasIndependentShortToken
  ensureSearchFold(db)

  const matchedIdsByKind = new Map<string, Set<string>>()
  if (ftsExpr) {
    try {
      const ftsRows = db.prepare(`
        SELECT k.kind, k.objectId
        FROM archive_search
        JOIN archive_search_keys k ON k.key=archive_search.rowid
        WHERE archive_search MATCH ?
        LIMIT 800
      `).all(ftsExpr) as { kind: string; objectId: string }[]
      for (const row of ftsRows) {
        let bucket = matchedIdsByKind.get(row.kind)
        if (!bucket) { bucket = new Set(); matchedIdsByKind.set(row.kind, bucket) }
        bucket.add(String(row.objectId))
      }
    } catch {
      // Fall back to substring matching below
    }
  }
  const lowerQuery = query.toLowerCase()
  const queryClauses = lowerQuery.split(/\s+/).filter(Boolean)
  const matchesQuery = (text: string, id: string, kind: string): number => {
    if (!query) return 1
    if (explicit.includes(id)) return 100
    const low = text.toLowerCase()
    if (queryClauses.length <= 1) {
      if (!low.includes(lowerQuery)) return 0
      return 30 + (matchedIdsByKind.get(kind)?.has(id) ? 4 : 0)
    }
    // Multi-word queries require all whitespace-separated clauses (AND semantics) so unrelated partial matches never trigger false positives.
    if (!queryClauses.every(clause => low.includes(clause))) return 0
    let score = 20 + queryClauses.length * 6
    if (low.includes(lowerQuery)) score += 16
    if (matchedIdsByKind.get(kind)?.has(id)) score += 4
    return score
  }

  const hits: any[] = []
  const projectsJson = JSON.stringify(p.projects)
  const explicitJson = JSON.stringify(explicit)
  const ownerNum = Number(p.owner)
  const personalNum = Number(scope === 'personal')
  const endpointId = p.runPermission ? null : p.id

  // 1. Records (current + optional expired/superseded/archived + optional historical revisions)
  if (wantRecords) {
    const ftsRecIds = matchedIdsByKind.get('record')
    const recIdsJson = useFtsOnly && ftsRecIds ? JSON.stringify([...new Set([...ftsRecIds, ...explicit])]) : null
    const candidateSql = recIdsJson
      ? `JOIN (SELECT value AS id FROM json_each($recIds)) cand ON cand.id=r.id`
      : ''
    const statusWhere = statusFilter === 'current'
      ? `AND COALESCE(json_extract(v.snapshot,'$.status'),'active')='active'
         AND json_extract(v.snapshot,'$.supersededBy') IS NULL
         AND COALESCE(json_extract(v.snapshot,'$.validFrom'),'') <= $now
         AND COALESCE(json_extract(v.snapshot,'$.validUntil'),'9999') > $now`
      : ''
    const textWhere = (!recIdsJson && query && !terms.length)
      ? `AND (r.id IN (SELECT value FROM json_each($explicit)) OR instr(search_fold(${recordBodyExpr}), $qLower) > 0)`
      : ''
    const recRows = db.prepare(`
      WITH allowed_projects AS (SELECT value AS id FROM json_each($projects))
      SELECT r.id, r.project_id, r.kind AS type, r.submitter, r.source_id, r.revision, r.updated_at, v.snapshot,
             s.id AS visibleSourceId, s.platform AS sourcePlatform
      FROM records r
      ${candidateSql}
      JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
      LEFT JOIN sources s ON s.id=r.source_id AND (r.project_id IS NULL OR r.project_id IN (SELECT value FROM json_each(s.acl,'$.projects')))
      WHERE r.forgotten=0
        AND ($owner OR r.project_id IN allowed_projects)
        AND ($owner OR ${sharedRecordSql('r', 'v')})
        AND ($project IS NULL OR r.project_id=$project)
        AND (NOT $personal OR r.project_id IS NULL)
        AND ($recordType IS NULL OR r.kind=$recordType)
        AND ($from IS NULL OR r.updated_at >= $from)
        AND ($to IS NULL OR r.updated_at <= $to)
        AND ($source IS NULL OR s.id=$source)
        AND ($platform IS NULL OR s.platform=$platform)
        ${statusWhere}
        ${textWhere}
    `).all({
      $projects: projectsJson,
      $owner: ownerNum,
      $project: project,
      $personal: personalNum,
      $recordType: recordType,
      $from: fromIso,
      $to: toIso,
      $source: sourceFilter,
      $platform: platformFilter,
      ...(statusFilter === 'current' ? { $now: currentIso } : {}),
      ...(recIdsJson ? { $recIds: recIdsJson } : {}),
      ...((!recIdsJson && query && !terms.length) ? { $explicit: explicitJson, $qLower: lowerQuery } : {})
    }) as any[]

    for (const row of recRows) {
      const snap = parse(row.snapshot)
      const st = computeStatus(snap, currentIso, false)
      if (statusFilter !== 'all' && statusFilter !== 'historical' && st !== statusFilter) continue
      const body = String(snap.body ?? '')
      const factKey = snap.factKey ? String(snap.factKey) : null
      const haystack = `${factKey ?? ''} ${snap.extra?.title ?? ''} ${body}`
      let score = matchesQuery(haystack, String(row.id), 'record')
      if (query && score <= 0) continue
      if (factKey && query && (factKey.toLowerCase().includes(lowerQuery) || terms.some(t => factKey.toLowerCase().includes(t)))) {
        score += 14
      }
      const conf = isConfirmedRecord(snap, String(row.submitter))
      if (conf) score += 8
      if (snap.extra?.important) score += 4
      if (st !== 'current') score = Math.max(1, score - 12)
      const pinned = explicit.includes(String(row.id)) ? 1 : 0
      hits.push({
        id: String(row.id),
        kind: 'record',
        type: String(row.type),
        summary: body.slice(0, 240),
        sourceId: row.visibleSourceId ? String(row.visibleSourceId) : null,
        at: String(row.updated_at),
        revision: Number(row.revision),
        projectId: row.project_id ? String(row.project_id) : null,
        status: st,
        confirmation: conf ? String(snap.confirmation) : (['user', 'confirmed', 'observed'].includes(String(snap.confirmation)) ? 'unconfirmed' : String(snap.confirmation ?? 'unconfirmed')),
        authority: computeAuthority(snap, String(row.submitter), row.visibleSourceId ? String(row.visibleSourceId) : null),
        ...(factKey ? { factKey } : {}),
        ...(snap.validUntil ? { validUntil: String(snap.validUntil) } : {}),
        ...(snap.verifiedAt ? { verifiedAt: String(snap.verifiedAt) } : {}),
        pinned,
        score,
        href: '/api/v1/records/' + row.id
      })
    }

    // Optional historical revision search (strictly enforcing sharedRecordSql('r', 'v') per revision!)
    if (statusFilter === 'historical') {
      const histRows = db.prepare(`
        WITH allowed_projects AS (SELECT value AS id FROM json_each($projects))
        SELECT r.id, r.project_id, r.kind AS type, r.submitter, r.source_id, v.rev, v.created_at, v.snapshot,
               s.id AS visibleSourceId
        FROM records r
        JOIN record_revisions v ON v.record_id=r.id AND v.rev < r.revision
        LEFT JOIN sources s ON s.id=r.source_id AND (r.project_id IS NULL OR r.project_id IN (SELECT value FROM json_each(s.acl,'$.projects')))
        WHERE r.forgotten=0
          AND ($owner OR r.project_id IN allowed_projects)
          AND ($owner OR ${sharedRecordSql('r', 'v')})
          AND ($project IS NULL OR r.project_id=$project)
          AND (NOT $personal OR r.project_id IS NULL)
          AND ($recordType IS NULL OR r.kind=$recordType)
          AND ($from IS NULL OR v.created_at >= $from)
          AND ($to IS NULL OR v.created_at <= $to)
          AND ($source IS NULL OR s.id=$source)
          AND ($platform IS NULL OR s.platform=$platform)
        ORDER BY v.created_at DESC LIMIT 300
      `).all({
        $projects: projectsJson,
        $owner: ownerNum,
        $project: project,
        $personal: personalNum,
        $recordType: recordType,
        $from: fromIso,
        $to: toIso,
        $source: sourceFilter,
        $platform: platformFilter
      }) as any[]
      for (const row of histRows) {
        const snap = parse(row.snapshot)
        const body = String(snap.body ?? '')
        const factKey = snap.factKey ? String(snap.factKey) : null
        const haystack = `${factKey ?? ''} ${body}`
        const score = matchesQuery(haystack, String(row.id), 'record')
        if (query && score <= 0) continue
        hits.push({
          id: String(row.id),
          kind: 'record',
          type: String(row.type),
          summary: body.slice(0, 240),
          sourceId: row.visibleSourceId ? String(row.visibleSourceId) : null,
          at: String(row.created_at),
          revision: Number(row.rev),
          historical: true,
          projectId: row.project_id ? String(row.project_id) : null,
          status: 'historical',
          authority: computeAuthority(snap, String(row.submitter), row.visibleSourceId ? String(row.visibleSourceId) : null),
          ...(factKey ? { factKey } : {}),
          pinned: 0,
          score: Math.max(1, score - 10),
          href: '/api/v1/records/' + row.id + '?history=1'
        })
      }
    }
  }

  // 2. Sources
  if (wantSources && !recordType && !['expired', 'superseded', 'archived'].includes(statusFilter)) {
    const ftsSrcIds = matchedIdsByKind.get('source')
    const srcIdsJson = useFtsOnly && ftsSrcIds ? JSON.stringify([...new Set([...ftsSrcIds, ...explicit])]) : null
    const candidateSql = srcIdsJson
      ? `JOIN (SELECT value AS id FROM json_each($srcIds)) cand ON cand.id=s.id`
      : ''
    const srcRows = db.prepare(`
      WITH allowed_projects AS (SELECT value AS id FROM json_each($projects))
      SELECT s.id, s.title, s.text, s.author, s.platform, s.created_at, s.acl
      FROM sources s
      ${candidateSql}
      WHERE ($owner OR EXISTS(SELECT 1 FROM json_each(s.acl,'$.projects') WHERE value IN allowed_projects)
             OR ($endpoint IS NOT NULL AND $endpoint IN (SELECT value FROM json_each(s.acl,'$.endpoints'))))
        AND ($project IS NULL OR $project IN (SELECT value FROM json_each(s.acl,'$.projects')))
        AND (NOT $personal OR (json_array_length(s.acl,'$.projects')=0 AND json_array_length(s.acl,'$.endpoints')=0))
        AND ($from IS NULL OR s.created_at >= $from)
        AND ($to IS NULL OR s.created_at <= $to)
        AND ($source IS NULL OR s.id=$source)
        AND ($platform IS NULL OR s.platform=$platform)
    `).all({
      $projects: projectsJson,
      $owner: ownerNum,
      $endpoint: endpointId,
      $project: project,
      $personal: personalNum,
      $from: fromIso,
      $to: toIso,
      $source: sourceFilter,
      $platform: platformFilter,
      ...(srcIdsJson ? { $srcIds: srcIdsJson } : {})
    }) as any[]

    for (const row of srcRows) {
      const body = `${row.title} ${row.text}`
      const score = matchesQuery(`${body} ${row.author} ${row.platform}`, String(row.id), 'source')
      if (query && score <= 0) continue
      const pinned = explicit.includes(String(row.id)) ? 1 : 0
      hits.push({
        id: String(row.id),
        kind: 'source',
        summary: body.slice(0, 240),
        title: String(row.title),
        platform: String(row.platform),
        sourceId: String(row.id),
        at: String(row.created_at),
        status: 'current',
        authority: 'external_source',
        pinned,
        score: score + 3,
        href: '/api/v1/sources/' + row.id
      })
    }
  }

  // 3. Collection entries (when requested via kind=entry|all, includeEntries=1, spaceId, or collectionId)
  if (wantEntries && !recordType && !sourceFilter && !platformFilter) {
    const ftsEntryIds = matchedIdsByKind.get('entry')
    const entryIdsJson = useFtsOnly && ftsEntryIds ? JSON.stringify([...new Set([...ftsEntryIds, ...explicit])]) : null
    const candidateSql = entryIdsJson
      ? `JOIN (SELECT value AS id FROM json_each($entryIds)) cand ON cand.id=e.id`
      : ''
    const entryRows = db.prepare(`
      WITH allowed_projects AS (SELECT value AS id FROM json_each($projects))
      SELECT e.id, e.collection_id, e.value_json, e.revision, e.updated_at, e.source_key, e.updated_by, e.updated_origin,
             sc.space_id, sp.project_id
      FROM collection_entries e
      ${candidateSql}
      JOIN space_collections sc ON sc.id=e.collection_id
      JOIN spaces sp ON sp.id=sc.space_id
      WHERE ($owner OR sp.project_id IN allowed_projects)
        AND ($project IS NULL OR sp.project_id=$project)
        AND (NOT $personal OR sp.project_id IS NULL)
        AND ($spaceId IS NULL OR sc.space_id=$spaceId)
        AND ($collectionId IS NULL OR e.collection_id=$collectionId)
        AND ($from IS NULL OR e.updated_at >= $from)
        AND ($to IS NULL OR e.updated_at <= $to)
    `).all({
      $projects: projectsJson,
      $owner: ownerNum,
      $project: project,
      $personal: personalNum,
      $spaceId: spaceIdFilter,
      $collectionId: collectionIdFilter,
      $from: fromIso,
      $to: toIso,
      ...(entryIdsJson ? { $entryIds: entryIdsJson } : {})
    }) as any[]

    for (const row of entryRows) {
      const status = expiredEntry(parse(row.value_json), currentIso) ? 'expired' : 'current'
      if (!['all', 'historical', status].includes(statusFilter)) continue
      const hay = `${row.source_key ?? ''} ${row.value_json}`
      const score = matchesQuery(hay, String(row.id), 'entry')
      if (query && score <= 0) continue
      const pinned = explicit.includes(String(row.id)) ? 1 : 0
      hits.push({
        id: String(row.id),
        kind: 'entry',
        summary: summarizeEntryValues(row.value_json),
        sourceId: null,
        at: String(row.updated_at),
        revision: Number(row.revision),
        spaceId: String(row.space_id),
        collectionId: String(row.collection_id),
        projectId: row.project_id ? String(row.project_id) : null,
        ...(row.source_key ? { sourceKey: String(row.source_key) } : {}),
        ...(row.updated_origin ? { updatedOrigin: String(row.updated_origin) } : {}),
        status,
        pinned,
        score: score + 2,
        href: `/api/v1/collections/${row.collection_id}/entries`
      })
    }
  }

  // 4. Attachments metadata (when requested via kind=attachment|all)
  if (wantAttachments && !recordType && !sourceFilter && !platformFilter) {
    const ftsAttIds = matchedIdsByKind.get('attachment')
    const attIdsJson = useFtsOnly && ftsAttIds ? JSON.stringify([...new Set([...ftsAttIds, ...explicit])]) : null
    const candidateSql = attIdsJson
      ? `JOIN (SELECT value AS id FROM json_each($attIds)) cand ON cand.id=a.id`
      : ''
    const attRows = db.prepare(`
      WITH allowed_projects AS (SELECT value AS id FROM json_each($projects))
      SELECT a.id, a.name, a.mime, a.bytes, a.created_at
      FROM attachments a
      ${candidateSql}
      WHERE ($owner OR EXISTS(SELECT 1 FROM json_each(a.acl,'$.projects') WHERE value IN allowed_projects)
             OR ($endpoint IS NOT NULL AND $endpoint IN (SELECT value FROM json_each(a.acl,'$.endpoints'))))
        AND ($project IS NULL OR $project IN (SELECT value FROM json_each(a.acl,'$.projects')))
        AND (NOT $personal OR (json_array_length(a.acl,'$.projects')=0 AND json_array_length(a.acl,'$.endpoints')=0))
        AND ($from IS NULL OR a.created_at >= $from)
        AND ($to IS NULL OR a.created_at <= $to)
    `).all({
      $projects: projectsJson,
      $owner: ownerNum,
      $endpoint: endpointId,
      $project: project,
      $personal: personalNum,
      $from: fromIso,
      $to: toIso,
      ...(attIdsJson ? { $attIds: attIdsJson } : {})
    }) as any[]

    for (const row of attRows) {
      const score = matchesQuery(`${row.name} ${row.mime}`, String(row.id), 'attachment')
      if (query && score <= 0) continue
      const pinned = explicit.includes(String(row.id)) ? 1 : 0
      hits.push({
        id: String(row.id),
        kind: 'attachment',
        summary: `${row.name} (${row.mime}, ${row.bytes} B)`,
        name: String(row.name),
        contentType: String(row.mime),
        size: Number(row.bytes),
        sourceId: null,
        at: String(row.created_at),
        status: 'current',
        pinned,
        score: score + 1,
        href: '/api/v1/attachments/' + row.id + '?meta=1'
      })
    }
  }

  // Sort hits
  if (sortMode === 'relevance' && query) {
    hits.sort((a, b) =>
      b.pinned - a.pinned ||
      b.score - a.score ||
      b.at.localeCompare(a.at) ||
      b.kind.localeCompare(a.kind) ||
      b.id.localeCompare(a.id)
    )
    const offset = cursor && !Array.isArray(cursor) ? cursor.offset : 0
    const slice = hits.slice(offset, offset + limit)
    const hasMore = offset + slice.length < hits.length
    return {
      items: slice.map(({ pinned: _p, score: _s, ...item }) => item),
      total: hits.length,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({ offset: offset + slice.length })).toString('base64url') : null
    }
  }

  // Recent keyset sort (backward-compatible cursor)
  hits.sort((a, b) =>
    b.pinned - a.pinned ||
    b.at.localeCompare(a.at) ||
    b.kind.localeCompare(a.kind) ||
    b.id.localeCompare(a.id)
  )
  let filtered = hits
  if (cursor && Array.isArray(cursor)) {
    const [cPin, cAt, cKind, cId] = cursor
    filtered = hits.filter(item => {
      if (item.pinned !== cPin) return item.pinned < cPin
      if (item.at !== cAt) return item.at < cAt
      if (item.kind !== cKind) return item.kind < cKind
      return item.id < cId
    })
  }
  const page = filtered.slice(0, limit)
  const last = filtered.length > limit ? page[limit - 1] : null
  return {
    items: page.map(({ pinned: _p, score: _s, ...item }) => item),
    total: hits.length,
    nextCursor: last ? Buffer.from(JSON.stringify([last.pinned, last.at, last.kind, last.id])).toString('base64url') : null
  }
}

export type HomeKnowledgeHit = {
  id: string
  kind: 'record' | 'source' | 'entry'
  recordType?: string
  projectId: string | null
  body: string
  factKey: string | null
  revision: number
  updatedAt: string
  score: number
  confirmed: boolean
  authority: string
  historical?: boolean
  sourceId: string | null
  collectionId?: string
  extra?: Record<string, any>
}

/**
 * Unified, ACL-enforced, FTS5-backed Home knowledge retrieval for context engine & internal tools.
 * Replaces recent-N-only scanning so old-but-valid records, sources, and collection entries remain discoverable at scale.
 */
export function queryHomeKnowledge(
  db: DB,
  opts: {
    scopes: (string | null)[]
    query: string
    terms?: string[]
    includeSources?: boolean
    includeEntries?: boolean
    includeHistorical?: boolean
    nowIso?: string
    limit?: number
  }
): HomeKnowledgeHit[] {
  const scopes = [...new Set(opts.scopes)]
  if (!scopes.length) return []
  const query = opts.query.trim()
  const terms = (opts.terms?.length ? opts.terms : extractHomeQueryTerms(query)).map(t => t.toLowerCase())
  if (!terms.length && !query) return []
  const currentIso = opts.nowIso ?? now()
  const limit = Math.max(1, Math.min(40, opts.limit ?? 16))
  const lowerQuery = query.toLowerCase()

  const hasFts = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE name='archive_search'"))
  const ftsExpr = hasFts ? buildFtsMatchExpression(query, terms) : null
  const rawTokens = query.toLowerCase().match(/\p{Script=Han}+|[\w.-]{2,}/gu) ?? []
  const shortTerms = rawTokens.filter(t => Array.from(t).length < 3)
  const ftsMatched = new Map<string, Set<string>>()
  if (ftsExpr) {
    try {
      const ftsRows = db.prepare(`
        SELECT k.kind, k.objectId
        FROM archive_search
        JOIN archive_search_keys k ON k.key=archive_search.rowid
        WHERE archive_search MATCH ?
        LIMIT 600
      `).all(ftsExpr) as { kind: string; objectId: string }[]
      for (const row of ftsRows) {
        let bucket = ftsMatched.get(row.kind)
        if (!bucket) { bucket = new Set(); ftsMatched.set(row.kind, bucket) }
        bucket.add(String(row.objectId))
      }
    } catch {}
  }

  const hits: HomeKnowledgeHit[] = []
  const scoreText = (hay: string, factKey?: string | null): number => {
    const low = hay.toLowerCase()
    const keyLow = (factKey ?? '').toLowerCase()
    let s = 0
    if (lowerQuery.length >= 2 && low.includes(lowerQuery)) s += 16
    for (const t of terms) {
      if (keyLow && keyLow.includes(t)) s += 5
      else if (low.includes(t)) s += t.length >= 3 ? 2.5 : 1.2
    }
    return s
  }

  for (const scopeProject of scopes) {
    // 1. Records via FTS5 candidates + short-term/factKey fallback (no recent-120 blind spot!)
    const ftsRecSet = ftsMatched.get('record')
    let recRows: any[] = []
    if (ftsExpr && !shortTerms.length) {
      if (ftsRecSet && ftsRecSet.size > 0) {
        recRows = db.prepare(`
          SELECT r.id, r.project_id, r.kind, r.revision, r.updated_at, r.submitter, r.source_id, v.snapshot
          FROM (SELECT value AS id FROM json_each(?)) cand
          JOIN records r ON r.id=cand.id
          JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
          WHERE r.project_id IS ? AND r.forgotten=0
            AND r.kind IN ('preference','decision','requirement','note','conclusion','experience','handoff')
            AND (? IS NULL OR ${sharedRecordSql('r', 'v')})
            AND COALESCE(json_extract(v.snapshot,'$.status'),'active')='active'
            AND json_extract(v.snapshot,'$.supersededBy') IS NULL
            AND COALESCE(json_extract(v.snapshot,'$.validFrom'),'') <= ?
            AND COALESCE(json_extract(v.snapshot,'$.validUntil'),'9999') > ?
        `).all(JSON.stringify([...ftsRecSet]), scopeProject, scopeProject, currentIso, currentIso) as any[]
      }
    } else {
      // Combine FTS5 hits (if any) + SQLite substring scan for short CJK/English terms across ALL valid records
      const ftsIdsJson = JSON.stringify([...(ftsRecSet ?? [])])
      const shortJson = JSON.stringify(shortTerms.length ? shortTerms : terms.slice(0, 12))
      recRows = db.prepare(`
        WITH fts_ids AS (SELECT value AS id FROM json_each($ftsIds)),
             short_terms AS (SELECT value AS t FROM json_each($shortTerms))
        SELECT r.id, r.project_id, r.kind, r.revision, r.updated_at, r.submitter, r.source_id, v.snapshot
        FROM records r
        JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
        WHERE r.project_id IS $project AND r.forgotten=0
          AND r.kind IN ('preference','decision','requirement','note','conclusion','experience','handoff')
          AND COALESCE(json_extract(v.snapshot,'$.status'),'active')='active'
          AND json_extract(v.snapshot,'$.supersededBy') IS NULL
          AND COALESCE(json_extract(v.snapshot,'$.validFrom'),'') <= $now
          AND COALESCE(json_extract(v.snapshot,'$.validUntil'),'9999') > $now
          AND (r.id IN fts_ids OR EXISTS(
            SELECT 1 FROM short_terms WHERE instr(lower(${recordBodyExpr}), t) > 0
          ))
          AND ($project IS NULL OR ${sharedRecordSql('r', 'v')})
        LIMIT 300
      `).all({ $ftsIds: ftsIdsJson, $shortTerms: shortJson, $project: scopeProject, $now: currentIso }) as any[]
    }

    // Deduplicate competing factKeys in favor of confirmed > latest
    const rawRecHits: HomeKnowledgeHit[] = []
    for (const r of recRows) {
      const snap = parse(r.snapshot)
      const body = String(snap.body ?? '')
      const factKey = snap.factKey ? String(snap.factKey) : null
      const rel = scoreText(`${snap.extra?.title ?? ''} ${body}`, factKey)
      if (rel <= 0) continue
      const conf = isConfirmedRecord(snap, String(r.submitter))
      const bonus = (conf ? 6 : 0) + (snap.extra?.important ? 3 : 0) + (r.kind === 'experience' ? 2 : 0)
      rawRecHits.push({
        id: String(r.id),
        kind: 'record',
        recordType: String(r.kind),
        projectId: r.project_id == null ? null : String(r.project_id),
        body,
        factKey,
        revision: Number(r.revision ?? 1),
        updatedAt: String(r.updated_at),
        score: rel + bonus,
        confirmed: conf,
        authority: computeAuthority(snap, String(r.submitter), r.source_id ? String(r.source_id) : null),
        sourceId: r.source_id ? String(r.source_id) : null,
        extra: snap.extra ?? {}
      })
    }

    // Enforce factKey winner against ALL live records for each matched factKey so an unconfirmed/older match never beats a confirmed winner
    const winnerCache = new Map<string, string>()
    for (const item of rawRecHits) {
      if (item.factKey) {
        const key = `${item.projectId ?? ''}\0${item.recordType}\0${normalizeKey(item.factKey)}`
        if (!winnerCache.has(key)) {
          const alts = db.prepare(`
            SELECT r.id, r.submitter, r.updated_at, v.snapshot
            FROM records r JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
            WHERE r.project_id IS ? AND r.kind=? AND r.forgotten=0
              AND COALESCE(json_extract(v.snapshot,'$.status'),'active')='active'
              AND json_extract(v.snapshot,'$.supersededBy') IS NULL
              AND COALESCE(json_extract(v.snapshot,'$.validFrom'),'') <= ?
              AND COALESCE(json_extract(v.snapshot,'$.validUntil'),'9999') > ?
              AND (? IS NULL OR ${sharedRecordSql('r', 'v')})
          `).all(scopeProject, item.recordType ?? null, currentIso, currentIso, scopeProject) as any[]
          const matchingAlts = alts
            .map(a => ({ id: String(a.id), snap: parse(a.snapshot), submitter: String(a.submitter), updatedAt: String(a.updated_at) }))
            .filter(a => a.snap.factKey && normalizeKey(String(a.snap.factKey)) === normalizeKey(item.factKey!))
            .sort((a, b) => Number(isConfirmedRecord(b.snap, b.submitter)) - Number(isConfirmedRecord(a.snap, a.submitter)) || b.updatedAt.localeCompare(a.updatedAt))
          winnerCache.set(key, matchingAlts[0]?.id ?? item.id)
        }
        if (winnerCache.get(key) !== item.id) continue
      }
      hits.push(item)
    }

    // Optional historical revisions (even if text only existed in an earlier revision!)
    if (opts.includeHistorical) {
      const histRows = db.prepare(`
        WITH terms AS (SELECT value AS t FROM json_each($terms))
        SELECT r.id, r.project_id, r.kind, r.submitter, r.source_id, v.rev, v.created_at, v.snapshot
        FROM records r
        JOIN record_revisions v ON v.record_id=r.id AND v.rev < r.revision
        WHERE r.project_id IS $project AND r.forgotten=0
          AND r.kind IN ('preference','decision','requirement','note','conclusion','experience','handoff')
          AND ($project IS NULL OR ${sharedRecordSql('r', 'v')})
          AND EXISTS(SELECT 1 FROM terms WHERE instr(lower(COALESCE(json_extract(v.snapshot,'$.factKey'),'') || ' ' || COALESCE(json_extract(v.snapshot,'$.body'),'')), t) > 0)
        ORDER BY v.created_at DESC LIMIT 40
      `).all({ $terms: JSON.stringify(terms.slice(0, 16)), $project: scopeProject }) as any[]
      for (const hr of histRows) {
        const snap = parse(hr.snapshot)
        const body = String(snap.body ?? '')
        const factKey = snap.factKey ? String(snap.factKey) : null
        const rel = scoreText(body, factKey)
        if (rel <= 0) continue
        hits.push({
          id: `${hr.id}@v${hr.rev}`,
          kind: 'record',
          recordType: String(hr.kind),
          projectId: hr.project_id == null ? null : String(hr.project_id),
          body,
          factKey,
          revision: Number(hr.rev),
          updatedAt: String(hr.created_at),
          score: rel,
          confirmed: isConfirmedRecord(snap, String(hr.submitter)),
          authority: computeAuthority(snap, String(hr.submitter), hr.source_id ? String(hr.source_id) : null),
          historical: true,
          sourceId: hr.source_id ? String(hr.source_id) : null,
          extra: snap.extra ?? {}
        })
      }
    }

    // 2. Authorized Sources (when shareAttachments permits)
    if (opts.includeSources) {
      const ftsSrcSet = ftsMatched.get('source')
      const srcIdsJson = JSON.stringify([...(ftsSrcSet ?? [])])
      const shortJson = JSON.stringify(shortTerms.length ? shortTerms : terms.slice(0, 12))
      const srcRows = db.prepare(`
        WITH fts_ids AS (SELECT value AS id FROM json_each($ftsIds)),
             short_terms AS (SELECT value AS t FROM json_each($shortTerms))
        SELECT s.id, s.title, s.text, s.platform, s.created_at
        FROM sources s
        WHERE (
          ($project IS NOT NULL AND $project IN (SELECT value FROM json_each(s.acl,'$.projects')))
          OR ($project IS NULL AND json_array_length(s.acl,'$.projects')=0 AND json_array_length(s.acl,'$.endpoints')=0)
        )
        AND (s.id IN fts_ids OR EXISTS(SELECT 1 FROM short_terms WHERE instr(lower(${sourceBodyExpr}), t) > 0))
        LIMIT 80
      `).all({ $ftsIds: srcIdsJson, $shortTerms: shortJson, $project: scopeProject }) as any[]
      for (const s of srcRows) {
        const text = `${s.title}：${String(s.text ?? '').slice(0, 1000)}`
        const rel = scoreText(`${s.title} ${s.text} ${s.platform}`)
        if (rel <= 0) continue
        hits.push({
          id: String(s.id),
          kind: 'source',
          projectId: scopeProject,
          body: text,
          factKey: null,
          revision: 1,
          updatedAt: String(s.created_at),
          score: rel + 2,
          confirmed: false,
          authority: 'external_source',
          sourceId: String(s.id)
        })
      }
    }

    // 3. Space Collection Entries
    if (opts.includeEntries) {
      const ftsEntrySet = ftsMatched.get('entry')
      const entryIdsJson = JSON.stringify([...(ftsEntrySet ?? [])])
      const shortJson = JSON.stringify(shortTerms.length ? shortTerms : terms.slice(0, 12))
      const entryRows = db.prepare(`
        WITH fts_ids AS (SELECT value AS id FROM json_each($ftsIds)),
             short_terms AS (SELECT value AS t FROM json_each($shortTerms))
        SELECT e.id, e.collection_id, e.value_json, e.revision, e.updated_at, e.source_key
        FROM collection_entries e
        JOIN space_collections sc ON sc.id=e.collection_id
        JOIN spaces sp ON sp.id=sc.space_id
        WHERE sp.project_id IS $project
          AND (e.id IN fts_ids OR EXISTS(SELECT 1 FROM short_terms WHERE instr(lower(${entryBodyExpr}), t) > 0))
        LIMIT 80
      `).all({ $ftsIds: entryIdsJson, $shortTerms: shortJson, $project: scopeProject }) as any[]
      for (const e of entryRows) {
        if (expiredEntry(parse(e.value_json), currentIso)) continue
        const summary = summarizeEntryValues(e.value_json)
        const rel = scoreText(`${e.source_key ?? ''} ${e.value_json}`)
        if (rel <= 0) continue
        hits.push({
          id: String(e.id),
          kind: 'entry',
          projectId: scopeProject,
          body: summary,
          factKey: e.source_key ? String(e.source_key) : null,
          revision: Number(e.revision ?? 1),
          updatedAt: String(e.updated_at),
          score: rel + 1.5,
          confirmed: false,
          authority: 'external_source',
          sourceId: null,
          collectionId: String(e.collection_id)
        })
      }
    }
  }

  hits.sort((a, b) =>
    Number(Boolean(a.historical)) - Number(Boolean(b.historical)) ||
    b.score - a.score ||
    Number(b.confirmed) - Number(a.confirmed) ||
    b.updatedAt.localeCompare(a.updatedAt)
  )
  return hits.slice(0, limit)
}

export function memoryCandidates(db: DB, projectId: string | null, words: string[]) {
  const terms = words.map(word => word.toLowerCase())
  if (!terms.length) return []
  const fts = terms.filter(term => Array.from(term).length >= 3)
  const indexed = fts.length && one(db, "SELECT 1 FROM sqlite_schema WHERE name='archive_search'")
  const eligible = `r.project_id IS $project AND r.forgotten=0
    AND r.kind IN ('note','preference','decision','requirement','conclusion','experience')
    AND ($project IS NULL OR ${sharedRecordSql()})
    AND COALESCE(json_extract(v.snapshot,'$.status'),'active')='active'
    AND json_extract(v.snapshot,'$.supersededBy') IS NULL
    AND COALESCE(json_extract(v.snapshot,'$.validFrom'),'') <= $now
    AND COALESCE(json_extract(v.snapshot,'$.validUntil'),'9999') > $now`
  const confirmed = `(COALESCE(json_extract(v.snapshot,'$.confirmationBy'),r.submitter) IN ('owner','server')
    AND json_extract(v.snapshot,'$.confirmation') IN ('user','confirmed','observed'))`
  const matches = indexed
    ? `SELECT k.objectId FROM archive_search JOIN archive_search_keys k ON k.key=archive_search.rowid
       WHERE k.kind='record' AND archive_search MATCH $fts`
    : 'SELECT NULL WHERE 0'
  const score = `SELECT sum(CASE WHEN instr(lower(COALESCE(json_extract(v.snapshot,'$.factKey'),'')),value)>0 THEN 4
    WHEN instr(lower(json_extract(v.snapshot,'$.body')),value)>0 THEN 1 ELSE 0 END) FROM terms`
  const bind = {
    $project: projectId,
    $now: now(),
    $terms: JSON.stringify(terms),
    ...(indexed ? { $fts: fts.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR ') } : {})
  }
  return db.prepare(`WITH terms AS (SELECT value FROM json_each($terms)), fts AS (${matches}),
    ranked AS (SELECT r.*, v.snapshot,(${score}) AS score,${confirmed} AS trusted
      FROM records r JOIN record_revisions v ON r.id=v.record_id AND r.revision=v.rev
      WHERE ${eligible} ${indexed ? `AND (r.id IN fts OR EXISTS(SELECT 1 FROM terms WHERE
        length(value)<3 AND instr(lower(json_extract(v.snapshot,'$.body')),value)>0
        OR instr(lower(COALESCE(json_extract(v.snapshot,'$.factKey'),'')),value)>0))` : ''})
    SELECT * FROM ranked WHERE score>0
    ORDER BY trusted DESC,COALESCE(json_extract(snapshot,'$.extra.important'),0) DESC,score DESC,updated_at DESC,id DESC LIMIT 80`).all(bind)
}
