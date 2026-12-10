import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import type { DB, Principal } from './common.ts'
import { fail, now, one, parse, projectAccess, rows } from './common.ts'
import { sharedRecordSql } from './visibility.ts'

export type HomeExportOptions = {
  projectId?: string | null
  scope?: 'personal' | 'project' | 'all'
  includeHistory?: boolean
}

/**
 * Produce a portable, human- and machine-readable JSON sharing/handoff index of authorized MaoQiu Home assets.
 * Strictly enforces ACL boundaries and NEVER exports credentials, tokens, grants, private bot sessions, or *.local.json files.
 * NOTE: Contains attachment metadata and SHA-256 hashes only (NOT attachment binary blobs); it is NOT a standalone
 * disaster-recovery backup. Use the independent backup command (`npm run backup` / `MaoQiu.exe backup`) for full backup/restore.
 */
export function exportHomeArchive(db: DB, dataDir: string, p: Principal, opts: HomeExportOptions = {}) {
  const projectId = opts.projectId?.trim() || null
  const scope = opts.scope ?? (projectId ? 'project' : p.owner ? 'all' : 'project')
  if (projectId) projectAccess(db, p, projectId)
  if (scope === 'personal' && (!p.owner || projectId)) fail(403, '个人资料导出仅对所有者开放')
  if (scope === 'all' && !p.owner) fail(403, '全量导出仅对所有者开放')
  if (!p.owner && !projectId && p.projects.length === 0) fail(403, '缺少可导出的项目权限')

  const allowedProjects = p.owner
    ? (projectId ? [projectId] : scope === 'personal' ? [] : rows(db, 'SELECT id FROM projects ORDER BY created_at ASC').map(r => String(r.id)))
    : (projectId ? [projectId] : [...p.projects])
  const allowedSet = new Set(allowedProjects)
  const includePersonal = p.owner && (scope === 'personal' || scope === 'all')
  const includeHistory = opts.includeHistory !== false

  const projects = allowedProjects
    .map(pid => one(db, 'SELECT id, name, binding, space_id, created_at FROM projects WHERE id=?', pid))
    .filter(Boolean)
    .map(r => ({
      id: String(r.id),
      name: String(r.name),
      binding: parse(r.binding ?? 'null'),
      spaceId: String(r.space_id),
      createdAt: String(r.created_at)
    }))

  const spaceRows = rows(db, 'SELECT id, project_id, revision, structure FROM spaces ORDER BY id ASC').filter(s =>
    s.project_id == null ? includePersonal : allowedSet.has(String(s.project_id))
  )
  const spaces = spaceRows.map(s => {
    const structure = parse(s.structure)
    const revisions = includeHistory
      ? rows(db, 'SELECT revision, structure, created_at FROM space_revisions WHERE space_id=? ORDER BY revision ASC', s.id).map(rev => ({
          revision: Number(rev.revision),
          createdAt: String(rev.created_at),
          structure: parse(rev.structure)
        }))
      : []
    const colRows = rows(db, 'SELECT id FROM space_collections WHERE space_id=? ORDER BY id ASC', s.id)
    const collections = colRows.map(col => {
      const entries = rows(db, 'SELECT * FROM collection_entries WHERE collection_id=? ORDER BY created_at ASC, id ASC', col.id).map(e => ({
        id: String(e.id),
        revision: Number(e.revision),
        values: parse(e.value_json),
        sourceKey: e.source_key == null ? null : String(e.source_key),
        userEditedFields: (() => { try { return JSON.parse(String(e.user_edited_fields || '[]')) } catch { return [] } })(),
        updatedBy: e.updated_by == null ? null : String(e.updated_by),
        updatedOrigin: e.updated_origin == null ? null : String(e.updated_origin),
        createdAt: String(e.created_at),
        updatedAt: String(e.updated_at)
      }))
      return { id: String(col.id), entries }
    })
    return {
      id: String(s.id),
      projectId: s.project_id == null ? null : String(s.project_id),
      revision: Number(s.revision),
      structure,
      collections,
      ...(includeHistory ? { revisions } : {})
    }
  })

  const canExportAcl = (aclObj: { projects: string[]; endpoints: string[] }) => {
    const isPersonalAsset = aclObj.projects.length === 0 && aclObj.endpoints.length === 0
    if (isPersonalAsset) return includePersonal
    if (p.owner && scope === 'all') return true
    return aclObj.projects.some(pid => allowedSet.has(pid))
  }

  const sources = rows(db, 'SELECT * FROM sources ORDER BY created_at ASC, id ASC')
    .filter(a => canExportAcl(parse(a.acl)))
    .map(a => {
      const aclObj = parse(a.acl) as { projects: string[]; endpoints: string[] }
      return {
        id: String(a.id),
        title: String(a.title),
        text: String(a.text),
        url: a.url == null ? null : String(a.url),
        author: String(a.author),
        platform: String(a.platform),
        submitter: String(a.submitter),
        createdAt: String(a.created_at),
        attachmentIds: parse(a.attachment_ids) as string[],
        localRef: a.local_ref ? parse(a.local_ref) : null,
        projectIds: aclObj.projects.filter(pid => p.owner || allowedSet.has(pid))
      }
    })

  const attachmentsRoot = join(dataDir, 'attachments')
  const attachmentsRootReal = existsSync(attachmentsRoot) ? realpathSync(attachmentsRoot) : null
  const attachments = rows(db, 'SELECT * FROM attachments ORDER BY created_at ASC, id ASC')
    .filter(a => canExportAcl(parse(a.acl)))
    .map(a => {
      const aclObj = parse(a.acl) as { projects: string[]; endpoints: string[] }
      const attId = String(a.id)
      const safeId = basename(attId) === attId && /^[a-zA-Z0-9_-]+$/.test(attId)
      const filePath = safeId ? join(attachmentsRoot, attId) : ''
      let presentOnDisk = false
      let sha256: string | null = null
      if (safeId && attachmentsRootReal && existsSync(filePath)) {
        const lst = lstatSync(filePath)
        if (!lst.isSymbolicLink() && lst.isFile()) {
          const rel = relative(attachmentsRootReal, realpathSync(filePath))
          if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
            presentOnDisk = true
            sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex')
          }
        }
      }
      return {
        id: attId,
        name: String(a.name),
        contentType: String(a.mime),
        size: Number(a.bytes),
        createdAt: String(a.created_at),
        presentOnDisk,
        sha256,
        blobIncluded: false,
        projectIds: aclObj.projects.filter(pid => p.owner || allowedSet.has(pid))
      }
    })

  const recordRows = rows(
    db,
    `SELECT r.*, v.snapshot
     FROM records r JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
     WHERE r.forgotten=0 AND (? OR ${sharedRecordSql('r', 'v')})
     ORDER BY r.created_at ASC, r.id ASC`,
    Number(p.owner)
  ).filter(r => (r.project_id == null ? includePersonal : allowedSet.has(String(r.project_id))))

  const records = recordRows.map(r => {
    const snap = parse(r.snapshot)
    const history = includeHistory
      ? rows(
          db,
          `SELECT v.rev, v.snapshot, v.created_at
           FROM record_revisions v JOIN records r ON r.id=v.record_id
           WHERE r.id=? AND (? OR ${sharedRecordSql('r', 'v')})
           ORDER BY v.rev ASC`,
          r.id,
          Number(p.owner)
        ).map(h => ({ revision: Number(h.rev), createdAt: String(h.created_at), ...parse(h.snapshot) }))
      : undefined
    return {
      id: String(r.id),
      projectId: r.project_id == null ? null : String(r.project_id),
      taskId: r.task_id == null ? null : String(r.task_id),
      type: String(r.kind),
      author: String(r.author),
      submitter: String(r.submitter),
      sourceId: r.source_id == null ? null : String(r.source_id),
      revision: Number(r.revision),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      ...snap,
      ...(history ? { history } : {})
    }
  })

  const hasSpecs = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_specs'"))
  const projectSpecs = hasSpecs && allowedProjects.length
    ? rows(
        db,
        `SELECT * FROM project_specs WHERE projectId IN (SELECT value FROM json_each(?)) ORDER BY createdAt ASC, id ASC`,
        JSON.stringify(allowedProjects)
      ).map(s => ({
        id: String(s.id),
        projectId: String(s.projectId),
        category: String(s.category),
        title: String(s.title),
        body: String(s.body),
        status: String(s.status),
        version: Number(s.version),
        author: String(s.author),
        homeRecordId: s.homeRecordId == null ? null : String(s.homeRecordId),
        createdAt: String(s.createdAt),
        updatedAt: String(s.updatedAt)
      }))
    : []

  const hasExp = Boolean(one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='experience_records'"))
  const experiences = hasExp
    ? rows(
        db,
        `SELECT * FROM experience_records WHERE botId IS NULL ORDER BY createdAt ASC, id ASC`
      )
        .filter(e => (e.projectId == null ? includePersonal : allowedSet.has(String(e.projectId))))
        .map(e => ({
          id: String(e.id),
          scope: String(e.scope),
          projectId: e.projectId == null ? null : String(e.projectId),
          title: String(e.title),
          summary: String(e.summary),
          condition: String(e.condition ?? ''),
          outcome: String(e.outcome),
          stage: String(e.stage),
          sourceRef: e.sourceRef == null ? null : String(e.sourceRef),
          skillId: e.skillId == null ? null : String(e.skillId),
          usageCount: Number(e.usageCount ?? 0),
          verifiedCount: Number(e.verifiedCount ?? 0),
          createdAt: String(e.createdAt),
          updatedAt: String(e.updatedAt)
        }))
    : []

  return {
    format: 'maoqiu-home-export',
    exportKind: 'space_share_index',
    version: 1,
    exportedAt: now(),
    scope: projectId ? `project:${projectId}` : scope,
    excludedSecrets: true,
    includesAttachmentBlobs: false,
    disasterRecoveryCapable: false,
    notice: '此导出为空间分享与移交索引（JSON），仅含附件元数据与 SHA-256 摘要，不含附件本体文件，不能单独用于完整灾难恢复；完整灾难恢复请使用独立备份命令（npm run backup / MaoQiu.exe backup）。',
    counts: {
      projects: projects.length,
      spaces: spaces.length,
      sources: sources.length,
      attachments: attachments.length,
      records: records.length,
      projectSpecs: projectSpecs.length,
      experiences: experiences.length
    },
    projects,
    spaces,
    sources,
    attachments,
    records,
    projectSpecs,
    experiences
  }
}
