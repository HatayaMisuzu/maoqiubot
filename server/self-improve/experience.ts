import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, must, now, one, required } from '../db/index.ts'
import type { PluginHost } from '../plugins/host.ts'
import { readText } from '../plugins/files.ts'

export type ExperienceOutcome = 'success' | 'failure' | 'mixed'
export type ExperienceStage = 'clue' | 'candidate' | 'trial' | 'adopted' | 'reverted' | 'archived'

export type ExperienceTrialMetrics = {
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  improved?: boolean
  reason?: string
  pluginId?: string
  skillName?: string
  mergedExisting?: boolean
  pluginDigest?: string
  previousDigest?: string | null
  adoptedAt?: string
  revertedAt?: string
}

export type ExperienceRecord = {
  id: string
  scope: string
  projectId: string | null
  fingerprint: string | null
  title: string
  summary: string
  condition: string
  outcome: ExperienceOutcome
  stage: ExperienceStage
  sourceRef: string | null
  skillId: string | null
  trialMetrics: ExperienceTrialMetrics
  usageCount: number
  verifiedCount: number
  createdAt: string
  updatedAt: string
}

const validOutcomes = new Set<ExperienceOutcome>(['success', 'failure', 'mixed'])
const validStages = new Set<ExperienceStage>(['clue', 'candidate', 'trial', 'adopted', 'reverted', 'archived'])

function hydrateExperience(row: any): ExperienceRecord {
  let trialMetrics: ExperienceTrialMetrics = {}
  try {
    trialMetrics = row.trialMetricsJson ? JSON.parse(String(row.trialMetricsJson)) : {}
  } catch {}
  return {
    id: String(row.id),
    scope: String(row.scope),
    projectId: row.projectId == null ? null : String(row.projectId),
    fingerprint: row.fingerprint == null ? null : String(row.fingerprint),
    title: String(row.title),
    summary: String(row.summary),
    condition: String(row.condition ?? ''),
    outcome: row.outcome as ExperienceOutcome,
    stage: row.stage as ExperienceStage,
    sourceRef: row.sourceRef == null ? null : String(row.sourceRef),
    skillId: row.skillId == null ? null : String(row.skillId),
    trialMetrics,
    usageCount: Number(row.usageCount ?? 0),
    verifiedCount: Number(row.verifiedCount ?? 0),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

function normalizeSlug(input: string, fallback: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  if (ascii && /^[a-z][a-z0-9-]*$/.test(ascii)) return ascii
  if (ascii && /^[0-9]/.test(ascii)) return `exp-${ascii}`.slice(0, 32)
  return fallback
}

function buildExperienceScope(scope?: string, projectId?: string | null): { scope: string; projectId: string | null } {
  const cleanProjectId = projectId && projectId.trim() ? projectId.trim() : null
  if (cleanProjectId) {
    // Project-scoped experience stays isolated in its own project until explicitly promoted to global.
    return { scope: `project:${cleanProjectId}`, projectId: cleanProjectId }
  }
  if (scope && scope.startsWith('project:')) {
    const pid = scope.slice('project:'.length).trim()
    if (!pid) fail('项目范围经验必须提供有效的 projectId')
    return { scope: `project:${pid}`, projectId: pid }
  }
  return { scope: 'global', projectId: null }
}

export function getExperience(db: DatabaseSync, experienceId: string): ExperienceRecord {
  const row = must(db, 'SELECT * FROM experience_records WHERE id=?', experienceId)
  return hydrateExperience(row)
}

export function recordExperience(
  db: DatabaseSync,
  input: {
    scope?: string
    projectId?: string | null
    fingerprint?: string | null
    title: string
    summary: string
    condition?: string
    outcome?: ExperienceOutcome
    stage?: ExperienceStage
    sourceRef?: string | null
  }
): { experience: ExperienceRecord; created: boolean } {
  const resolved = buildExperienceScope(input.scope, input.projectId)
  if (resolved.projectId) {
    must(db, 'SELECT id FROM projects WHERE id=?', resolved.projectId)
  }
  const title = required(input.title, '经验标题').slice(0, 160)
  const summary = required(input.summary, '经验内容').slice(0, 2400)
  const condition = typeof input.condition === 'string' ? input.condition.trim().slice(0, 600) : ''
  const outcome: ExperienceOutcome = input.outcome && validOutcomes.has(input.outcome) ? input.outcome : 'success'
  const stage: ExperienceStage = input.stage && validStages.has(input.stage) ? input.stage : 'clue'
  const sourceRef = typeof input.sourceRef === 'string' && input.sourceRef.trim() ? input.sourceRef.trim().slice(0, 240) : null
  const fingerprint = typeof input.fingerprint === 'string' && input.fingerprint.trim()
    ? input.fingerprint.trim().toLowerCase().slice(0, 160)
    : null
  const ts = now()

  if (fingerprint) {
    const existing = one(
      db,
      'SELECT * FROM experience_records WHERE scope=? AND fingerprint=? ORDER BY updatedAt DESC LIMIT 1',
      resolved.scope,
      fingerprint
    )
    if (existing) {
      db.prepare(`
        UPDATE experience_records
        SET title=?, summary=?, condition=?, outcome=?, sourceRef=COALESCE(?, sourceRef),
            usageCount=usageCount+1, updatedAt=?
        WHERE id=?
      `).run(title, summary, condition || String(existing.condition ?? ''), outcome, sourceRef, ts, existing.id)
      changed(db, 'experience', { id: String(existing.id), action: 'updated', scope: resolved.scope })
      return { experience: getExperience(db, String(existing.id)), created: false }
    }
  }

  const expId = id()
  db.prepare(`
    INSERT INTO experience_records(
      id, scope, projectId, fingerprint, title, summary, condition, outcome, stage,
      sourceRef, skillId, trialMetricsJson, usageCount, verifiedCount, createdAt, updatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'{}',1,0,?,?)
  `).run(expId, resolved.scope, resolved.projectId, fingerprint, title, summary, condition, outcome, stage, sourceRef, ts, ts)
  changed(db, 'experience', { id: expId, action: 'created', scope: resolved.scope })
  return { experience: getExperience(db, expId), created: true }
}

/**
 * Strictly enforces project boundary isolation:
 * - When projectId is specified, returns ONLY experiences belonging to that project,
 *   plus optionally verified global experiences (never experiences from other projects).
 * - When projectId is null/omitted, returns ONLY global experiences unless scope='all_owner' is explicitly requested.
 */
export function listExperiences(
  db: DatabaseSync,
  opts: {
    projectId?: string | null
    includeGlobal?: boolean
    stages?: ExperienceStage[]
    query?: string
    limit?: number
  } = {}
): ExperienceRecord[] {
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 40))
  const stages = Array.isArray(opts.stages) && opts.stages.length
    ? opts.stages.filter(s => validStages.has(s))
    : null
  const params: any[] = []
  let where = ''
  if (opts.projectId) {
    const projScope = `project:${opts.projectId}`
    if (opts.includeGlobal !== false) {
      where = `(scope=? OR (scope='global' AND stage IN ('trial','adopted')))`
      params.push(projScope)
    } else {
      where = 'scope=?'
      params.push(projScope)
    }
  } else {
    where = `scope='global'`
  }
  if (stages && stages.length) {
    where += ` AND stage IN (${stages.map(() => '?').join(',')})`
    params.push(...stages)
  }
  const rows = db.prepare(`
    SELECT * FROM experience_records
    WHERE ${where}
    ORDER BY
      CASE stage WHEN 'adopted' THEN 0 WHEN 'trial' THEN 1 WHEN 'candidate' THEN 2 WHEN 'clue' THEN 3 ELSE 4 END,
      verifiedCount DESC, updatedAt DESC
    LIMIT ?
  `).all(...params, limit) as any[]

  let items = rows.map(hydrateExperience)
  const q = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : ''
  if (q) {
    const terms = q.split(/[^\p{L}\p{N}_-]+/u).filter(t => t.length > 1)
    items = items.filter(item => {
      const hay = `${item.title} ${item.summary} ${item.condition}`.toLowerCase()
      return !terms.length ? hay.includes(q) : terms.some(t => hay.includes(t))
    })
  }
  return items
}

export function advanceExperienceStage(
  db: DatabaseSync,
  experienceId: string,
  opts: {
    stage: ExperienceStage
    beforeMetrics?: Record<string, unknown>
    afterMetrics?: Record<string, unknown>
    improved?: boolean
    reason?: string
    promoteToGlobal?: boolean
  }
): ExperienceRecord {
  const current = getExperience(db, experienceId)
  if (!validStages.has(opts.stage)) fail('经验阶段无效')
  const ts = now()
  const metrics: ExperienceTrialMetrics = {
    ...current.trialMetrics,
    ...(opts.beforeMetrics ? { before: opts.beforeMetrics } : {}),
    ...(opts.afterMetrics ? { after: opts.afterMetrics } : {}),
    ...(typeof opts.improved === 'boolean' ? { improved: opts.improved } : {}),
    ...(opts.reason ? { reason: opts.reason.trim().slice(0, 600) } : {})
  }
  let nextScope = current.scope
  let nextProjectId = current.projectId
  let verifiedDelta = opts.improved === true ? 1 : 0
  // Promoting a project experience to global requires verified repeated value (or explicit promotion on verified adoption).
  if (opts.promoteToGlobal === true) {
    if (current.verifiedCount + verifiedDelta < 1 && opts.stage !== 'adopted') {
      fail('仅经验证有效的经验可提升为跨项目通用经验', 409)
    }
    nextScope = 'global'
    nextProjectId = null
  }
  db.prepare(`
    UPDATE experience_records
    SET scope=?, projectId=?, stage=?, trialMetricsJson=?, verifiedCount=verifiedCount+?, updatedAt=?
    WHERE id=?
  `).run(nextScope, nextProjectId, opts.stage, JSON.stringify(metrics), verifiedDelta, ts, experienceId)
  changed(db, 'experience', { id: experienceId, action: 'stage', stage: opts.stage, scope: nextScope })
  return getExperience(db, experienceId)
}

function buildSkillMarkdown(input: {
  skillName: string
  title: string
  summary: string
  condition: string
  sourceRef?: string | null
  existingMarkdown?: string | null
}): string {
  const section = [
    `## ${input.title}`,
    input.condition ? `- **适用条件**：${input.condition}` : null,
    `- **实践要点**：${input.summary}`,
    input.sourceRef ? `- **来源回执**：${input.sourceRef}` : null
  ].filter(Boolean).join('\n')

  if (input.existingMarkdown && input.existingMarkdown.trim()) {
    const trimmed = input.existingMarkdown.trimEnd()
    if (trimmed.includes(`## ${input.title}`)) {
      return `${trimmed}\n\n### 修订补充\n${section}\n`
    }
    return `${trimmed}\n\n${section}\n`
  }

  const desc = `${input.title}${input.condition ? `（${input.condition.slice(0, 80)}）` : ''}`.replace(/[\r\n"]+/g, ' ').slice(0, 180)
  return `---\nname: ${input.skillName}\ndescription: "${desc}"\n---\n\n# ${input.title}\n\n> 辅助工作方法（不提升任何工具权限，不覆盖用户当前明确指示）。\n\n${section}\n`
}

/**
 * Hermes Curator-inspired Skill consolidation using Maoqiu's native pluginHost:
 * 1. Searches existing active non-bundled Skills in the same scope first; if matched, revises/merges into it
 *    (preserving `previous` version in pluginHost for one-click rollback).
 * 2. Otherwise creates a Skill-only plugin package (`capabilities: ['skills']`, zero code entry, zero tool escalation).
 * 3. Skill text stays `trust: 'external-data'` and strictly obeys project isolation (`projectId`).
 */
export async function adoptExperienceToSkill(
  db: DatabaseSync,
  plugins: PluginHost,
  experienceId: string,
  opts: {
    targetSkillId?: string
    skillName?: string
    pluginId?: string
    signal?: AbortSignal
  } = {}
): Promise<{
  experience: ExperienceRecord
  skillId: string
  pluginId: string
  mergedExisting: boolean
}> {
  const exp = getExperience(db, experienceId)
  const signal = opts.signal ?? new AbortController().signal
  const scopeProjectId = exp.projectId ?? null
  const availableSkills = plugins.skills(scopeProjectId).filter(s =>
    s.source !== 'bundled' && (s.projectId ?? null) === scopeProjectId
  )
  const pluginList = plugins.list().plugins

  // 1. Prefer merging into an explicitly targeted or matching existing editable Skill in the same scope.
  let matchedSkill = opts.targetSkillId
    ? availableSkills.find(s => s.id === opts.targetSkillId)
    : undefined
  if (!matchedSkill && opts.skillName) {
    matchedSkill = availableSkills.find(s => s.name === opts.skillName)
  }
  if (!matchedSkill && availableSkills.length) {
    const titleWords = exp.title.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(w => w.length > 1)
    matchedSkill = availableSkills.find(s => {
      const hay = `${s.name} ${s.description}`.toLowerCase()
      return titleWords.length > 0 && titleWords.filter(w => hay.includes(w)).length >= Math.min(2, titleWords.length)
    })
  }

  let skillId: string
  let pluginId: string
  let mergedExisting = false
  let pluginDigest = ''
  let previousDigest: string | null = null

  if (matchedSkill) {
    pluginId = matchedSkill.id.split('/')[0]
    const entry = pluginList.find(p => p.id === pluginId)
    const currentPkg = entry?.current
    if (!currentPkg || currentPkg.manifest.entry || currentPkg.manifest.capabilities.some(c => c !== 'skills')) {
      fail('仅允许向纯 Skill 扩展包合并经验，禁止改动代码或权限型插件', 403)
    }
    const skillRelDir = (currentPkg.manifest.skills ?? []).find(rel => {
      try {
        return rel.endsWith('/' + matchedSkill!.name) || rel === matchedSkill!.name
      } catch { return false }
    }) ?? `skills/${matchedSkill.name}`
    const existingText = readText(matchedSkill.root, 'SKILL.md', 128000)
    const updatedMd = buildSkillMarkdown({
      skillName: matchedSkill.name,
      title: exp.title,
      summary: exp.summary,
      condition: exp.condition,
      sourceRef: exp.sourceRef,
      existingMarkdown: existingText
    })
    const bumpedVersion = bumpPatchVersion(currentPkg.manifest.version)
    previousDigest = currentPkg.digest
    const revised: any = await plugins.manage({
      action: 'revise',
      id: pluginId,
      baseDigest: currentPkg.digest,
      manifest: { ...currentPkg.manifest, version: bumpedVersion },
      files: [{ path: `${skillRelDir}/SKILL.md`, content: updatedMd }]
    }, signal)
    const pendingDigest = revised.digest ?? plugins.list().plugins.find(p => p.id === pluginId)?.pending?.digest
    if (!pendingDigest) fail('修订 Skill 草稿失败', 500)
    await plugins.manage({ action: 'activate', id: pluginId, digest: pendingDigest }, signal)
    pluginDigest = pendingDigest
    skillId = matchedSkill.id
    mergedExisting = true
  } else {
    const shortId = exp.id.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase() || 'exp'
    const skillName = normalizeSlug(opts.skillName || exp.title, `exp-${shortId}`)
    pluginId = normalizeSlug(opts.pluginId || `exp-${skillName}`, `exp-${shortId}`).slice(0, 38)
    // Ensure pluginId does not collide with an unrelated existing plugin
    if (pluginList.some(p => p.id === pluginId)) {
      pluginId = `exp-${shortId}-${skillName}`.slice(0, 38).replace(/-+$/, '')
    }
    const skillPath = `skills/${skillName}`
    const md = buildSkillMarkdown({
      skillName,
      title: exp.title,
      summary: exp.summary,
      condition: exp.condition,
      sourceRef: exp.sourceRef
    })
    const manifest = {
      id: pluginId,
      name: `经验技能：${exp.title.slice(0, 48)}`,
      version: '1.0.0',
      hostApi: 1,
      description: `由已验证经验沉淀的辅助工作方法（${exp.scope}）。`.slice(0, 200),
      capabilities: ['skills'],
      skills: [skillPath]
    }
    const files = new Map<string, Buffer>([
      ['plugin.json', Buffer.from(JSON.stringify(manifest, null, 2))],
      [`${skillPath}/SKILL.md`, Buffer.from(md)]
    ])
    const staged: any = await plugins.stageDraft(files, signal, scopeProjectId ?? undefined)
    const digest = staged?.digest ?? plugins.list().plugins.find(p => p.id === pluginId)?.pending?.digest
    if (!digest) fail('创建 Skill 草稿失败', 500)
    await plugins.manage({ action: 'activate', id: pluginId, digest }, signal)
    pluginDigest = digest
    skillId = `${pluginId}/${skillName}`
    mergedExisting = false
  }

  const ts = now()
  const nextMetrics: ExperienceTrialMetrics = {
    ...exp.trialMetrics,
    pluginId,
    skillName: skillId.split('/')[1],
    mergedExisting,
    pluginDigest,
    previousDigest,
    adoptedAt: ts
  }
  db.prepare(`
    UPDATE experience_records
    SET stage='adopted', skillId=?, trialMetricsJson=?, verifiedCount=verifiedCount+1, updatedAt=?
    WHERE id=?
  `).run(skillId, JSON.stringify(nextMetrics), ts, experienceId)
  changed(db, 'experience', { id: experienceId, action: 'adopted', skillId, mergedExisting })

  return {
    experience: getExperience(db, experienceId),
    skillId,
    pluginId,
    mergedExisting
  }
}

export async function revertExperienceSkill(
  db: DatabaseSync,
  plugins: PluginHost,
  experienceId: string,
  opts: { reason?: string; signal?: AbortSignal } = {}
): Promise<{ experience: ExperienceRecord; action: 'rollback' | 'disable' | 'none' }> {
  const exp = getExperience(db, experienceId)
  const signal = opts.signal ?? new AbortController().signal
  const pluginId = exp.trialMetrics.pluginId || (exp.skillId ? exp.skillId.split('/')[0] : null)
  let action: 'rollback' | 'disable' | 'none' = 'none'

  if (pluginId) {
    const entry = plugins.list().plugins.find(p => p.id === pluginId)
    if (entry) {
      if (exp.trialMetrics.mergedExisting && entry.previous?.digest) {
        await plugins.manage({ action: 'rollback', id: pluginId, digest: entry.previous.digest }, signal)
        action = 'rollback'
      } else if (entry.enabled) {
        await plugins.manage({ action: 'disable', id: pluginId, digest: entry.current?.digest }, signal)
        action = 'disable'
      }
    }
  }

  const ts = now()
  const nextMetrics: ExperienceTrialMetrics = {
    ...exp.trialMetrics,
    revertedAt: ts,
    ...(opts.reason ? { reason: opts.reason.trim().slice(0, 600) } : {})
  }
  db.prepare(`
    UPDATE experience_records
    SET stage='reverted', trialMetricsJson=?, updatedAt=?
    WHERE id=?
  `).run(JSON.stringify(nextMetrics), ts, experienceId)
  changed(db, 'experience', { id: experienceId, action: 'reverted', revertAction: action })

  return { experience: getExperience(db, experienceId), action }
}

function bumpPatchVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || '1.0.0'))
  if (!match) return '1.0.1'
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}
