import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required } from '../db/primitives.ts'
import { resetChatContext } from '../home/visibility.ts'
import { recordBotTaskEvent } from './events.ts'

export type SpecCategory = 'requirement' | 'constraint' | 'decision' | 'acceptance'
export type SpecStatus = 'active' | 'superseded' | 'archived'
export type SpecSourceKind = 'owner' | 'main_bot' | 'home_record' | 'chat_message'

const validCategories = new Set<SpecCategory>(['requirement', 'constraint', 'decision', 'acceptance'])
const validStatuses = new Set<SpecStatus>(['active', 'superseded', 'archived'])
const validSourceKinds = new Set<SpecSourceKind>(['owner', 'main_bot', 'home_record', 'chat_message'])

export type ProjectSpec = {
  id: string
  projectId: string
  category: SpecCategory
  title: string
  body: string
  status: SpecStatus
  version: number
  author: string
  sourceKind: SpecSourceKind
  sourceRef: string | null
  homeRecordId: string | null
  createdAt: string
  updatedAt: string
}

export type ProjectSpecSnapshot = {
  projectId: string
  versionDigest: string
  specs: {
    id: string
    category: SpecCategory
    title: string
    body: string
    version: number
    author: string
    updatedAt: string
  }[]
  versions: { id: string; version: number }[]
}

function hydrateSpec(row: any): ProjectSpec {
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    category: row.category as SpecCategory,
    title: String(row.title),
    body: String(row.body),
    status: row.status as SpecStatus,
    version: Number(row.version ?? 1),
    author: String(row.author),
    sourceKind: row.sourceKind as SpecSourceKind,
    sourceRef: row.sourceRef == null ? null : String(row.sourceRef),
    homeRecordId: row.homeRecordId == null ? null : String(row.homeRecordId),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

export function listProjectSpecs(
  db: DatabaseSync,
  projectId: string,
  opts: { includeArchived?: boolean; category?: string } = {}
): ProjectSpec[] {
  must(db, 'SELECT id FROM projects WHERE id=?', projectId)
  const statuses = opts.includeArchived ? ['active', 'superseded', 'archived'] : ['active']
  const placeholders = statuses.map(() => '?').join(',')
  const params: any[] = [projectId, ...statuses]
  let catSql = ''
  if (opts.category) {
    if (!validCategories.has(opts.category as SpecCategory)) fail('未知项目规范类别')
    catSql = ' AND category=?'
    params.push(opts.category)
  }
  const rows = db.prepare(`
    SELECT * FROM project_specs
    WHERE projectId=? AND status IN (${placeholders})${catSql}
    ORDER BY
      CASE category WHEN 'requirement' THEN 1 WHEN 'constraint' THEN 2 WHEN 'decision' THEN 3 ELSE 4 END,
      createdAt ASC, id ASC
  `).all(...params) as any[]
  return rows.map(hydrateSpec)
}

export function getProjectSpec(db: DatabaseSync, specId: string, includeHistory = false) {
  const spec = hydrateSpec(must(db, 'SELECT * FROM project_specs WHERE id=?', specId))
  if (!includeHistory) return spec
  const history = db.prepare(`
    SELECT version, category, title, body, status, author, sourceKind, sourceRef, createdAt
    FROM project_spec_revisions
    WHERE specId=?
    ORDER BY version DESC
  `).all(specId)
  return { ...spec, history }
}

export function authoritativeProjectSpecs(db: DatabaseSync, projectId: string): ProjectSpecSnapshot {
  if (!one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_specs'")) {
    return { projectId, versionDigest: 'empty', specs: [], versions: [] }
  }
  const rows = db.prepare(`
    SELECT id, category, title, body, version, author, updatedAt
    FROM project_specs
    WHERE projectId=? AND status='active'
    ORDER BY
      CASE category WHEN 'requirement' THEN 1 WHEN 'constraint' THEN 2 WHEN 'decision' THEN 3 ELSE 4 END,
      id ASC
  `).all(projectId) as any[]
  const specs = rows.map(r => ({
    id: String(r.id),
    category: r.category as SpecCategory,
    title: String(r.title),
    body: String(r.body),
    version: Number(r.version),
    author: String(r.author),
    updatedAt: String(r.updatedAt)
  }))
  const versions = specs.map(s => ({ id: s.id, version: s.version }))
  const versionDigest = specs.length
    ? createHash('sha256').update(JSON.stringify(versions)).digest('hex').slice(0, 16)
    : 'empty'
  return { projectId, versionDigest, specs, versions }
}

export function assertSpecsFitBudget(snapshot: ProjectSpecSnapshot, maxChars: number) {
  if (!snapshot.specs.length) return
  const encodedLen = JSON.stringify(snapshot).length
  if (encodedLen > maxChars) {
    fail(`项目权威规范总长度（${encodedLen} 字符）超出当前模型上下文预算（允许 ${maxChars} 字符），已阻塞发送以避免静默遗漏关键约束。请切换更大上下文模型或精简规范。`, 409)
  }
}

export function recordAppliedProjectSpecs(db: DatabaseSync, taskId: string, snapshot: ProjectSpecSnapshot) {
  const latest = authoritativeProjectSpecs(db, snapshot.projectId)
  const fresh = snapshot.versionDigest === latest.versionDigest
  db.prepare(`UPDATE tasks SET specSnapshot=?,supervisionState=CASE WHEN ? THEN
    json_remove(COALESCE(supervisionState,'{}'),'$.specOutdated','$.specOutdatedAt','$.specOutdatedReason','$.taskSpecDigest','$.latestSpecDigest')
    ELSE supervisionState END WHERE id=? AND projectId=?`)
    .run(JSON.stringify({versionDigest:snapshot.versionDigest,versions:snapshot.versions}),Number(fresh),taskId,snapshot.projectId)
}

function flagTasksWithOutdatedSpecs(db: DatabaseSync, projectId: string, latestDigest: string, reason: string) {
  const activeTasks = db.prepare(`
    SELECT id, instanceId, workThreadId, specSnapshot, supervisionState
    FROM tasks
    WHERE projectId=? AND status IN ('queued','running','waiting_input','waiting_dependency','partial','awaiting_review')
  `).all(projectId) as any[]
  const outdatedTaskIds: string[] = []
  for (const task of activeTasks) {
    let snap: any = null
    try { snap = task.specSnapshot ? JSON.parse(String(task.specSnapshot)) : null } catch {}
    if (snap && snap.versionDigest && snap.versionDigest !== latestDigest) {
      let sup: any = {}
      try { sup = task.supervisionState ? JSON.parse(String(task.supervisionState)) : {} } catch {}
      sup.specOutdated = true
      sup.specOutdatedAt = now()
      sup.specOutdatedReason = reason
      sup.taskSpecDigest = snap.versionDigest
      sup.latestSpecDigest = latestDigest
      db.prepare('UPDATE tasks SET supervisionState=? WHERE id=?').run(JSON.stringify(sup), task.id)
      const run = one(db, 'SELECT id FROM runs WHERE taskId=? AND instanceId=? ORDER BY rowid DESC LIMIT 1', task.id, task.instanceId)
      if (run) recordBotTaskEvent(db, { taskId: task.id, runId: run.id, kind: 'supervision',
        body: `${reason}。当前任务使用的版本 ${snap.versionDigest} 已过期，需要按最新规范核对。` })
      outdatedTaskIds.push(String(task.id))
    }
  }
  return outdatedTaskIds
}

function invalidateProjectSpecCaches(db: DatabaseSync, projectId: string) {
  // Invalidate derived summaries & segments for project threads (both main and subbots)
  // so stale summaries can never override updated authoritative specs.
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_summaries'")) {
    db.prepare('DELETE FROM thread_summaries WHERE threadId IN (SELECT id FROM threads WHERE projectId=?)').run(projectId)
  }
  if (one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='context_segments'")) {
    db.prepare("UPDATE context_segments SET status='invalidated' WHERE projectId=? AND status='active'").run(projectId)
  }
  resetChatContext(db, projectId)
}

export function createProjectSpec(
  db: DatabaseSync,
  projectId: string,
  b: any,
  opts: { author: string; sourceKind: SpecSourceKind; sourceRef?: string | null; linkHomeRecord?: boolean }
) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('规范内容须为对象')
  must(db, 'SELECT id FROM projects WHERE id=?', projectId)
  const category = required(b.category, '规范类别') as SpecCategory
  if (!validCategories.has(category)) fail('规范类别须为 requirement、constraint、decision 或 acceptance')
  const title = required(b.title, '规范标题').slice(0, 160)
  const body = required(b.body, '规范正文').slice(0, 8000)
  const sourceKind = validSourceKinds.has(opts.sourceKind) ? opts.sourceKind : 'owner'
  const author = required(opts.author, 'author').slice(0, 80)

  return inTransaction(db, () => {
    const specId = 'spec-' + id().replaceAll('-', '').slice(0, 16)
    const ts = now()
    let homeRecordId: string | null = null
    if (opts.linkHomeRecord !== false) {
      const recordKind = category === 'decision' ? 'decision' : 'requirement'
      const rid = id()
      const snapshot = {
        body: `[${title}] ${body}`,
        extra: { specId, specCategory: category, specVersion: 1 },
        confirmation: sourceKind === 'owner' ? 'user' : 'confirmed',
        confirmationBy: sourceKind === 'owner' ? 'owner' : 'server',
        validFrom: null,
        validUntil: null,
        refs: [],
        factKey: 'spec:' + specId,
        shareDerived: true,
        independentKnowledge: false
      }
      db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,NULL,1,?,?,0)')
        .run(rid, projectId, null, recordKind, author, sourceKind === 'owner' ? 'owner' : 'server', ts, ts)
      db.prepare('INSERT INTO record_revisions VALUES(?,1,?,?)').run(rid, JSON.stringify(snapshot), ts)
      homeRecordId = rid
    }

    db.prepare(`
      INSERT INTO project_specs(
        id, projectId, category, title, body, status, version, author, sourceKind, sourceRef, homeRecordId, createdAt, updatedAt
      ) VALUES(?,?,?,?,?,'active',1,?,?,?,?,?,?)
    `).run(specId, projectId, category, title, body, author, sourceKind, opts.sourceRef ?? null, homeRecordId, ts, ts)

    db.prepare(`
      INSERT INTO project_spec_revisions(specId, version, category, title, body, status, author, sourceKind, sourceRef, createdAt)
      VALUES(?,1,?,?,?,'active',?,?,?,?)
    `).run(specId, category, title, body, author, sourceKind, opts.sourceRef ?? null, ts)

    invalidateProjectSpecCaches(db, projectId)
    const latest = authoritativeProjectSpecs(db, projectId)
    const affectedTaskIds = flagTasksWithOutdatedSpecs(db, projectId, latest.versionDigest, `新增项目规范「${title}」(v1)`)
    changed(db, 'project_spec', { projectId, specId, action: 'created', version: 1, versionDigest: latest.versionDigest, affectedTaskIds })
    changed(db, 'home', { path: `/projects/${projectId}/specs`, projectId })
    return { ...getProjectSpec(db, specId), versionDigest: latest.versionDigest, affectedTaskIds }
  })
}

export function updateProjectSpec(
  db: DatabaseSync,
  specId: string,
  b: any,
  opts: { author: string; sourceKind?: SpecSourceKind; sourceRef?: string | null }
) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('规范更新参数须为对象')
  return inTransaction(db, () => {
    const current = hydrateSpec(must(db, 'SELECT * FROM project_specs WHERE id=?', specId))
    if (b.expectedVersion !== undefined && Number(b.expectedVersion) !== current.version) {
      throw Object.assign(new Error('项目规范版本已变化，请刷新后再修改'), { status: 409, current })
    }
    const category = b.category !== undefined ? (required(b.category, '规范类别') as SpecCategory) : current.category
    if (!validCategories.has(category)) fail('规范类别须为 requirement、constraint、decision 或 acceptance')
    const title = b.title !== undefined ? required(b.title, '规范标题').slice(0, 160) : current.title
    const body = b.body !== undefined ? required(b.body, '规范正文').slice(0, 8000) : current.body
    const status = b.status !== undefined ? (required(b.status, '规范状态') as SpecStatus) : current.status
    if (!validStatuses.has(status)) fail('规范状态须为 active、superseded 或 archived')
    const sourceKind = opts.sourceKind && validSourceKinds.has(opts.sourceKind) ? opts.sourceKind : current.sourceKind
    const sourceRef = opts.sourceRef !== undefined ? opts.sourceRef : current.sourceRef
    const author = required(opts.author, 'author').slice(0, 80)
    const nextVersion = current.version + 1
    const ts = now()

    db.prepare(`
      UPDATE project_specs
      SET category=?, title=?, body=?, status=?, version=?, author=?, sourceKind=?, sourceRef=?, updatedAt=?
      WHERE id=?
    `).run(category, title, body, status, nextVersion, author, sourceKind, sourceRef, ts, specId)

    db.prepare(`
      INSERT INTO project_spec_revisions(specId, version, category, title, body, status, author, sourceKind, sourceRef, createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(specId, nextVersion, category, title, body, status, author, sourceKind, sourceRef, ts)

    // Keep linked Home record synced
    if (current.homeRecordId) {
      const rec = one(db, 'SELECT id, revision, forgotten FROM records WHERE id=?', current.homeRecordId)
      if (rec && (!rec.forgotten || current.status !== 'active' && status === 'active')) {
        if (status !== 'active') {
          db.prepare('UPDATE records SET forgotten=1, updated_at=? WHERE id=?').run(ts, rec.id)
        } else {
          const recordKind = category === 'decision' ? 'decision' : 'requirement'
          const nextRev = Number(rec.revision) + 1
          const snapshot = {
            body: `[${title}] ${body}`,
            extra: { specId, specCategory: category, specVersion: nextVersion },
            confirmation: sourceKind === 'owner' ? 'user' : 'confirmed',
            confirmationBy: sourceKind === 'owner' ? 'owner' : 'server',
            validFrom: null,
            validUntil: null,
            refs: [],
            factKey: 'spec:' + specId,
            shareDerived: true,
            independentKnowledge: false
          }
          db.prepare('UPDATE records SET kind=?, revision=?, forgotten=0, updated_at=? WHERE id=?').run(recordKind, nextRev, ts, rec.id)
          db.prepare('INSERT INTO record_revisions VALUES(?,?,?,?)').run(rec.id, nextRev, JSON.stringify(snapshot), ts)
        }
      }
    }

    invalidateProjectSpecCaches(db, current.projectId)
    const latest = authoritativeProjectSpecs(db, current.projectId)
    const affectedTaskIds = flagTasksWithOutdatedSpecs(
      db,
      current.projectId,
      latest.versionDigest,
      `项目规范「${title}」已更新至 v${nextVersion}`
    )
    changed(db, 'project_spec', {
      projectId: current.projectId,
      specId,
      action: status === 'active' ? 'updated' : status,
      version: nextVersion,
      versionDigest: latest.versionDigest,
      affectedTaskIds
    })
    changed(db, 'home', { path: `/projects/${current.projectId}/specs`, projectId: current.projectId })
    return { ...getProjectSpec(db, specId), versionDigest: latest.versionDigest, affectedTaskIds }
  })
}
