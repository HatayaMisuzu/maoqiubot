import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, must, now, one, required } from '../db/primitives.ts'
import type { PluginHost } from '../plugins/host.ts'
import { readText } from '../plugins/files.ts'

export type ExperienceOutcome = 'success' | 'failure' | 'mixed'
export type ExperienceStage = 'clue' | 'candidate' | 'trial' | 'adopted' | 'reverted' | 'archived'

export type ExperienceTrialMetrics = {
  exceptions?: string[]
  expiresAt?: string
  appliesToVersion?: string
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
  publishedFromId?: string
  originBotId?: string | null
  homeRecordId?: string | null
  adoptions?: {
    botId: string | null
    taskId: string | null
    runId: string | null
    outcome: 'helped' | 'neutral' | 'failed'
    note?: string
    at: string
  }[]
}

export type ExperienceRecord = {
  id: string
  botId: string | null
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
const secretLikePattern = /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,})/i

function extractSearchTerms(text: string): string[] {
  const lower = text.toLowerCase().trim()
  if (!lower) return []
  const rawTokens = lower.split(/[^\p{L}\p{N}_-]+/u).filter(t => t.length > 1)
  const terms = new Set<string>(rawTokens)
  // Add CJK 2-grams so Chinese natural-language queries match relevant experience entries cleanly.
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  for (const run of cjkRuns) {
    if (run.length <= 4) terms.add(run)
    for (let i = 0; i < run.length - 1; i++) {
      terms.add(run.slice(i, i + 2))
    }
  }
  return [...terms].slice(0, 48)
}

function scoreExperienceRelevance(exp: ExperienceRecord, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  const hay = `${exp.title} ${exp.summary} ${exp.condition}`.toLowerCase()
  if (hay.includes(q)) return 100
  const terms = extractSearchTerms(q)
  if (!terms.length) return 0
  let hits = 0
  for (const t of terms) {
    if (hay.includes(t)) hits++
  }
  return hits
}

function hydrateExperience(row: any): ExperienceRecord {
  let trialMetrics: ExperienceTrialMetrics = {}
  try {
    trialMetrics = row.trialMetricsJson ? JSON.parse(String(row.trialMetricsJson)) : {}
  } catch {}
  return {
    id: String(row.id),
    botId: row.botId == null ? null : String(row.botId),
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
    botId?: string
    projectId?: string | null
    fingerprint?: string | null
    title: string
    summary: string
    condition?: string
    exceptions?: string[]
    expiresAt?: string
    appliesToVersion?: string
    outcome?: ExperienceOutcome
    stage?: ExperienceStage
    sourceRef?: string | null
  }
): { experience: ExperienceRecord; created: boolean } {
  const applicability: ExperienceTrialMetrics = {}
  if (input.exceptions !== undefined) {
    if (!Array.isArray(input.exceptions) || input.exceptions.length > 10) fail('例外范围须为列表')
    applicability.exceptions = input.exceptions.map(s => required(s, '例外范围').slice(0, 200))
  }
  if (input.expiresAt) {
    const end = Date.parse(input.expiresAt)
    if (!Number.isFinite(end)) fail('有效期无效')
    applicability.expiresAt = new Date(end).toISOString()
  }
  if (input.appliesToVersion) applicability.appliesToVersion = required(input.appliesToVersion, '适用版本').slice(0,120)
  if (secretLikePattern.test(JSON.stringify(applicability))) fail('经验不得包含凭据')
  const resolved = buildExperienceScope(input.scope, input.projectId)
  if (resolved.projectId) {
    must(db, 'SELECT id FROM projects WHERE id=?', resolved.projectId)
  }
  const title = required(input.title, '经验标题').slice(0, 160)
  const summary = required(input.summary, '经验内容').slice(0, 2400)
  const condition = typeof input.condition === 'string' ? input.condition.trim().slice(0, 600) : ''
  if (secretLikePattern.test(`${title}\n${summary}\n${condition}`)) {
    fail('经验记录不得包含 API 密钥、私钥或访问令牌等敏感凭据', 400)
  }
  const outcome: ExperienceOutcome = input.outcome && validOutcomes.has(input.outcome) ? input.outcome : 'success'
  const stage: ExperienceStage = input.stage && validStages.has(input.stage) ? input.stage : 'clue'
  const sourceRef = typeof input.sourceRef === 'string' && input.sourceRef.trim() ? input.sourceRef.trim().slice(0, 240) : null
  const fingerprint = typeof input.fingerprint === 'string' && input.fingerprint.trim()
    ? input.fingerprint.trim().toLowerCase().slice(0, 160)
    : null
  const ts = now()

  const existing = fingerprint
    ? one(
        db,
        'SELECT * FROM experience_records WHERE scope=? AND botId IS ? AND fingerprint=? ORDER BY updatedAt DESC LIMIT 1',
        resolved.scope,
        input.botId ?? null,
        fingerprint
      )
    : one(
        db,
        `SELECT * FROM experience_records WHERE scope=? AND botId IS ? AND lower(trim(title))=lower(trim(?)) AND stage NOT IN ('archived','reverted') ORDER BY updatedAt DESC LIMIT 1`,
        resolved.scope,
        input.botId ?? null,
        title
      )
  if (existing) {
    const prior = hydrateExperience(existing)
    // Model notes cannot overwrite a verified method or resurrect a retired one.
    if (['archived','reverted','adopted','trial'].includes(prior.stage) || prior.verifiedCount > 0)
      return { experience: prior, created: false }
    db.prepare(`
      UPDATE experience_records
      SET title=?, summary=?, condition=?, outcome=?, sourceRef=COALESCE(?, sourceRef),
          trialMetricsJson=?, usageCount=usageCount+1, updatedAt=?
      WHERE id=?
    `).run(title, summary, condition || String(existing.condition ?? ''), outcome, sourceRef, JSON.stringify({...prior.trialMetrics,...applicability}), ts, existing.id)
    changed(db, 'experience', { id: String(existing.id), action: 'updated', scope: resolved.scope })
    return { experience: getExperience(db, String(existing.id)), created: false }
  }

  const expId = id()
  db.prepare(`
    INSERT INTO experience_records(
      id, scope, projectId, fingerprint, title, summary, condition, outcome, stage,
      sourceRef, skillId, trialMetricsJson, usageCount, verifiedCount, createdAt, updatedAt, botId
    ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,1,0,?,?,?)
  `).run(expId, resolved.scope, resolved.projectId, fingerprint, title, summary, condition, outcome, stage, sourceRef, JSON.stringify(applicability), ts, ts, input.botId ?? null)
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
    botId?: string
    privateOnly?: boolean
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
      where = `(scope=? OR (scope='global' AND stage='adopted'))`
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
  if (opts.botId) {
    where += ` AND (${opts.privateOnly ? '' : 'botId IS NULL OR '}(botId=? AND projectId IS ?))`
    params.push(opts.botId, opts.projectId ?? null)
  } else where += ' AND botId IS NULL'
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
    items = items
      .map(item => ({ item, score: scoreExperienceRelevance(item, q) }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(x => x.item)
  }
  return items
}

export type RecalledExperienceSummary = {
  id: string
  scope: string
  title: string
  condition: string
  summary: string
  outcome: ExperienceOutcome
  stage: ExperienceStage
  verified: boolean
  statusLabel: string
  skillId: string | null
  sourceRef: string | null
  trust: 'external-data'
}

/**
 * Lightweight on-demand experience recall for normal chats, subbots, and background turns.
 * Strictly respects project isolation and clearly marks unverified clues/candidates vs verified/adopted methods.
 */
export function recallExperiencesForTask(
  db: DatabaseSync,
  opts: { projectId?: string | null; botId?: string; query?: string; includeGlobal?: boolean; limit?: number; version?:string; nowMs?:number } = {}
): RecalledExperienceSummary[] {
  const limit = Math.max(1, Math.min(8, Number(opts.limit) || 5))
  const candidates = listExperiences(db, {
    projectId: opts.projectId ?? null,
    botId: opts.botId,
    includeGlobal: opts.includeGlobal !== false,
    stages: ['adopted', 'trial', 'candidate', 'clue'],
    limit: 40
  })
  if (!candidates.length) return []
  const query = typeof opts.query === 'string' ? opts.query.trim() : ''
  const stageWeight: Record<ExperienceStage, number> = {
    adopted: 40,
    trial: 30,
    candidate: 15,
    clue: 5,
    reverted: -100,
    archived: -100
  }
  const ranked = candidates
    .map(exp => {
      const rel = query ? scoreExperienceRelevance(exp, query) : 1
      return { exp, rel, total: rel * 10 + stageWeight[exp.stage] + Math.min(20, exp.verifiedCount * 5) }
    })
    .filter(({exp,rel}) => {
      const m = exp.trialMetrics
      if (!query || !rel || (m.expiresAt && Date.parse(m.expiresAt) <= (opts.nowMs ?? Date.now()))) return false
      if (m.appliesToVersion && m.appliesToVersion !== opts.version) return false
      if (m.exceptions?.some(s => query.toLowerCase().includes(s.toLowerCase()))) return false
      return true
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, limit)
    .map(({ exp }) => {
      const verified = exp.stage === 'adopted' || exp.verifiedCount > 0
      return {
        id: exp.id,
        scope: exp.scope,
        title: exp.title,
        condition: exp.condition,
        exceptions: exp.trialMetrics.exceptions,
        summary: exp.summary.slice(0, 500),
        outcome: exp.outcome,
        stage: exp.stage,
        verified,
        statusLabel: exp.stage === 'adopted' ? exp.botId ? '已验证的岗位方法' : '已验证并合并至 Skill' : verified ? '已验证经验' : exp.stage === 'trial' ? '试用经验（尚未验证）' : '候选经验（尚未充分验证）',
        skillId: exp.skillId,
        sourceRef: exp.sourceRef,
        trust: 'external-data' as const
      }
    })
  return ranked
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
    botId?: string
  }
): ExperienceRecord {
  const current = getExperience(db, experienceId)
  if (current.botId && (opts.botId !== current.botId || opts.promoteToGlobal)) fail('岗位经验仅可在所属岗位范围调整', 403)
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
  if (exp.botId) fail('岗位经验通过所属岗位的试用流程采纳', 403)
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
  if (exp.botId) fail('岗位经验通过所属岗位的试用流程撤回', 403)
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

/**
 * Graduate a verified bot-private role experience or project experience into a shared project (or verified global)
 * experience asset without leaking private bot sessions or persona, and optionally link a Home experience record.
 */
export function publishExperienceToProject(
  db: DatabaseSync,
  experienceId: string,
  opts: {
    targetProjectId?: string | null
    promoteToGlobal?: boolean
    linkHomeRecord?: boolean
    author?: string
    confirmedByOwner?: boolean
  } = {}
): { experience: ExperienceRecord; homeRecordId: string | null; reused: boolean } {
  const source = getExperience(db, experienceId)
  if (['reverted', 'archived'].includes(source.stage)) {
    fail('已撤回或归档的经验不能发布为共享经验', 409)
  }
  const verified = source.stage === 'adopted' || source.verifiedCount > 0
  if (opts.promoteToGlobal && !verified) {
    fail('仅经验证有效的经验可发布为跨项目通用经验', 409)
  }
  const targetProjectId = opts.promoteToGlobal ? null : (opts.targetProjectId !== undefined ? opts.targetProjectId : source.projectId)
  if (targetProjectId) must(db, 'SELECT id FROM projects WHERE id=?', targetProjectId)
  const targetScope = targetProjectId ? `project:${targetProjectId}` : 'global'
  const ts = now()

  // Reuse if already published from this source into the same target scope
  const existing = one(
    db,
    `SELECT * FROM experience_records WHERE scope=? AND botId IS NULL
      AND (json_extract(trialMetricsJson,'$.publishedFromId')=? OR (fingerprint IS NOT NULL AND fingerprint=?))
     ORDER BY updatedAt DESC LIMIT 1`,
    targetScope,
    source.id,
    source.fingerprint ?? ''
  )
  let sharedId: string
  let reused = false
  const sharedStage: ExperienceStage = verified ? (source.stage === 'adopted' ? 'adopted' : 'trial') : 'candidate'

  if (existing) {
    sharedId = String(existing.id)
    reused = true
    const prevMetrics = (() => { try { return JSON.parse(String(existing.trialMetricsJson || '{}')) } catch { return {} } })()
    const nextMetrics: ExperienceTrialMetrics = {
      ...prevMetrics,
      publishedFromId: source.id,
      originBotId: source.botId
    }
    db.prepare(`
      UPDATE experience_records
      SET title=?, summary=?, condition=?, outcome=?, stage=?, sourceRef=COALESCE(?, sourceRef),
          trialMetricsJson=?, verifiedCount=MAX(verifiedCount, ?), updatedAt=?
      WHERE id=?
    `).run(
      source.title,
      source.summary,
      source.condition,
      source.outcome,
      sharedStage,
      source.sourceRef,
      JSON.stringify(nextMetrics),
      source.verifiedCount,
      ts,
      sharedId
    )
  } else {
    sharedId = id()
    const metrics: ExperienceTrialMetrics = {
      publishedFromId: source.id,
      originBotId: source.botId
    }
    db.prepare(`
      INSERT INTO experience_records(
        id, scope, projectId, fingerprint, title, summary, condition, outcome, stage,
        sourceRef, skillId, trialMetricsJson, usageCount, verifiedCount, createdAt, updatedAt, botId
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?, ?,1,?,?,?,NULL)
    `).run(
      sharedId,
      targetScope,
      targetProjectId,
      source.fingerprint ? `shared:${source.fingerprint}`.slice(0, 160) : null,
      source.title,
      source.summary,
      source.condition,
      source.outcome,
      sharedStage,
      source.sourceRef,
      source.skillId,
      JSON.stringify(metrics),
      source.verifiedCount,
      ts,
      ts
    )
  }

  let homeRecordId: string | null = null
  if (opts.linkHomeRecord !== false && one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='records'")) {
    const factKey = 'exp:' + sharedId
    const existingRec = one(
      db,
      `SELECT r.id, r.revision FROM records r JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
       WHERE r.project_id IS ? AND r.kind='experience' AND r.forgotten=0 AND json_extract(v.snapshot,'$.factKey')=?
       LIMIT 1`,
      targetProjectId,
      factKey
    )
    const bodyText = `[${source.title}] ${source.summary}${source.condition ? `\n适用条件：${source.condition}` : ''}`
    const snapshot = {
      body: bodyText,
      extra: {
        title: source.title,
        experienceId: sharedId,
        publishedFromId: source.id,
        originBotId: source.botId,
        condition: source.condition,
        outcome: source.outcome,
        stage: sharedStage,
        sourceRef: source.sourceRef
      },
      confirmation: opts.confirmedByOwner ? 'user' : (verified ? 'confirmed' : 'unconfirmed'),
      confirmationBy: opts.confirmedByOwner ? 'owner' : (verified ? 'server' : 'agent'),
      validFrom: null,
      validUntil: null,
      verifiedAt: verified ? ts : null,
      status: 'active',
      sourceType: verified ? 'system_evidence' : 'bot_claim',
      supersedes: null,
      supersededBy: null,
      refs: [],
      factKey,
      shareDerived: true,
      independentKnowledge: false
    }
    if (existingRec) {
      const nextRev = Number(existingRec.revision) + 1
      db.prepare('UPDATE records SET revision=?, updated_at=? WHERE id=?').run(nextRev, ts, existingRec.id)
      db.prepare('INSERT INTO record_revisions VALUES(?,?,?,?)').run(existingRec.id, nextRev, JSON.stringify(snapshot), ts)
      homeRecordId = String(existingRec.id)
    } else {
      const rid = id()
      db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,NULL,1,?,?,0)')
        .run(rid, targetProjectId, null, 'experience', opts.author ?? '工作台', opts.confirmedByOwner ? 'owner' : 'server', ts, ts)
      db.prepare('INSERT INTO record_revisions VALUES(?,1,?,?)').run(rid, JSON.stringify(snapshot), ts)
      homeRecordId = rid
    }
    const curMetrics = (() => {
      const row = one(db, 'SELECT trialMetricsJson FROM experience_records WHERE id=?', sharedId)
      try { return JSON.parse(String(row?.trialMetricsJson || '{}')) } catch { return {} }
    })()
    db.prepare('UPDATE experience_records SET trialMetricsJson=? WHERE id=?')
      .run(JSON.stringify({ ...curMetrics, homeRecordId }), sharedId)
  }

  changed(db, 'experience', { id: sharedId, action: 'published', scope: targetScope, fromId: source.id })
  return { experience: getExperience(db, sharedId), homeRecordId, reused }
}

/**
 * Record whether a subsequent task/bot adopted a retrieved experience and what real outcome it observed.
 * Does NOT auto-solidify a single unverified success into a mandatory rule.
 */
export function recordExperienceAdoption(
  db: DatabaseSync,
  experienceId: string,
  input: {
    botId?: string | null
    taskId?: string | null
    runId?: string | null
    outcome: 'helped' | 'neutral' | 'failed'
    note?: string
  }
): ExperienceRecord {
  const current = getExperience(db, experienceId)
  if (!['helped', 'neutral', 'failed'].includes(input.outcome)) {
    fail('采用结果 outcome 须为 helped、neutral 或 failed')
  }
  const ts = now()
  const priorAdoptions = Array.isArray(current.trialMetrics.adoptions) ? current.trialMetrics.adoptions : []
  const nextAdoptions = [
    ...priorAdoptions.slice(-19),
    {
      botId: input.botId ?? null,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      outcome: input.outcome,
      ...(typeof input.note === 'string' && input.note.trim() ? { note: input.note.trim().slice(0, 400) } : {}),
      at: ts
    }
  ]
  const verifiedDelta = input.outcome === 'helped' ? 1 : 0
  const nextMetrics: ExperienceTrialMetrics = { ...current.trialMetrics, adoptions: nextAdoptions }
  db.prepare(`
    UPDATE experience_records
    SET usageCount=usageCount+1, verifiedCount=verifiedCount+?, trialMetricsJson=?, updatedAt=?
    WHERE id=?
  `).run(verifiedDelta, JSON.stringify(nextMetrics), ts, experienceId)
  changed(db, 'experience', { id: experienceId, action: 'adopted_feedback', outcome: input.outcome })
  return getExperience(db, experienceId)
}

function bumpPatchVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || '1.0.0'))
  if (!match) return '1.0.1'
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}
