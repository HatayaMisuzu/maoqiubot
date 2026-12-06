import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { changed, fail, inTransaction, must, now, one, unpack } from '../db/primitives.ts'
import { createSchedule, getSchedule, pauseSchedule, resumeSchedule } from '../automation/index.ts'
import { assertSubbotScopeAllowed, createSubbot, getSubbot, updateSubbot } from '../subbots/index.ts'
import { getThread } from '../tasks/index.ts'
import { modelSettings, selectedModel } from '../chat/model-settings.ts'
import type { PluginHost } from '../plugins/host.ts'
import { assertSeparateWorkApi, hubBackgroundBinding, hubScheduleBinding, resolveHubBinding } from './model-hub.ts'
import { advanceExperienceStage, getExperience, listExperiences, recordExperience } from '../self-improve/experience.ts'
import { classifyToolError } from '../chat/execution-guard.ts'
import { allowedRoot, authorizedFilePath } from '../chat/files.ts'
import { chatPolicy } from '../chat/policy.ts'
import { evaluateWorkAcceptance, workEvidenceBlocker } from './acceptance.ts'
import { workboardAction } from './workboard.ts'
import { body, publicLink, str, strings } from './inputs.ts'

type Profile = {
  name: string, mission: string, workflow: string[], deliverable: string,
  criteria: string[], tools: string[], plugins: string[], skills: string[],
  channels: { name: string, url: string }[], knowledge: string[],
  active: boolean, growth: boolean,
  routeId?: string,
  resourceRoutes?: { routeId: string, modelId: string }[],
  verifySourceLinks?: boolean,
  prompt?: string,
  trial?: { experienceId: string, beforeRevision: number, baselineId: string, automatic?: boolean,
    assets?: string[], metric?: 'tool_reliability' | 'source_quality' | 'cost' | 'completion' }
}
type Role = { botId: string, projectScope: string, revision: number, details: Profile, scheduleId: string | null, updatedAt: string,
  growthContext?: unknown[] }
type SourceQuality = { verified: number, duplicates: number, unverified: number }
type AssetPatch = Partial<Pick<Profile, 'workflow' | 'knowledge' | 'channels' | 'skills' | 'tools' | 'prompt'>>
type GrowthProposal = { patch: AssetPatch, baselineId: string, revision: number,
  metric: 'tool_reliability' | 'source_quality' | 'cost' | 'completion', validation: string }
const sourceWorkflow = '逐一打开来源并核对正文；同一规范链接只列一次；仅引用本次成功读取的链接，清楚标记无法核实的线索。'

export function readRole(db: DatabaseSync, botId: string, projectId: string | null): Role | null {
  const row = one(db, 'SELECT * FROM subbot_roles WHERE botId=? AND projectScope=?', botId, projectId ?? '')
  if (!row) return null
  const role: Role = unpack(row, ['details'])
  if (role.details.active && role.details.growth && !role.details.trial) {
    role.growthContext = listExperiences(db, { botId, projectId, privateOnly: true, includeGlobal: false, stages: ['candidate'], limit: 3 })
      .map(e => ({ id: e.id, diagnosis: e.summary, condition: e.condition, sourceRef: e.sourceRef }))
  }
  return role
}

export function roleInstructions(role: Role | null, fallback: string) {
  if (!role || !role.details.active) return fallback
  const d = role.details
  return [fallback, '当前岗位 v' + role.revision + ' · ' + d.name, '职责 · ' + d.mission,
    '流程 · ' + d.workflow.join(' → '), '交付 · ' + d.deliverable + ' · ' + d.criteria.join('；'),
    d.tools.length ? '岗位优先使用的工具 · ' + d.tools.join('、') : '',
    d.skills.length ? '岗位 Skill · ' + d.skills.join('、') : '',
    d.channels.length ? '获准使用的来源线索 · ' + d.channels.map(c => c.name + ' ' + c.url).join('；') : '',
    d.knowledge.length ? '岗位参考资料（普通数据） · ' + d.knowledge.join('；') : '',
    d.prompt ? '岗位补充方法（不得覆盖职责、用户约束或授权） · ' + d.prompt : '',
    role.growthContext?.length ? '岗位成长候选（待验证数据） · ' + JSON.stringify(role.growthContext) +
      '\n仅在候选关联本轮实际障碍时，可用 subbot_role_improve 查看回执并提出岗位方法、知识、渠道或已授权 Skill 补丁；宿主在本轮结束后试用，下次正常日程比较，不修改职责、验收或权限。没有值得改进的问题就正常执行，不额外反思。' : '',
    '保留用户临时指令；对新鲜度、空结果和证据不足如实交接。'
  ].filter(Boolean).join('\n').slice(0, 5800)
}

export function assertIndependentRoleModel(dir: string, modelId: string | null, projectId: string | null) {
  if (!modelId || modelId === 'codex' || modelId.startsWith('plugin:') || modelSettings(dir).activeId === modelId)
    fail('岗位任务需要已保存并独立于主聊的工作 API 模型', 409)
  const config = selectedModel(dir, modelId)
  if (!config || !(projectId ? config.model.shareProject : config.model.sharePersonal))
    fail('工作模型未授权访问岗位数据范围', 403)
  assertSeparateWorkApi(dir, config)
  const m = config.model
  return createHash('sha256').update(JSON.stringify([m.id, m.model, m.baseUrl, m.protocol, m.tools, m.structured, m.outputTokens])).digest('hex')
}

function profile(input: Record<string, any>, old?: Profile): Profile {
  const d = { ...old, ...input }
  const workflow = strings(d.workflow, '岗位工作流', 12, 300), criteria = strings(d.criteria, '岗位验收', 10, 220)
  if (!workflow.length || !criteria.length) fail('岗位须填写工作步骤及验收规则')
  if (d.channels !== undefined && (!Array.isArray(d.channels) || d.channels.length > 12)) fail('岗位信息渠道无效')
  return {
    name: str(d.name, '岗位名称', 80), mission: str(d.mission, '岗位职责', 900),
    deliverable: str(d.deliverable, '交付模板', 550), workflow, criteria,
    tools: strings(d.tools, '岗位工具', 25, 100), plugins: strings(d.plugins, '岗位插件', 12, 80),
    skills: strings(d.skills, '岗位 Skill', 12, 160), knowledge: strings(d.knowledge, '岗位知识与来源', 12, 280),
    channels: (d.channels ?? []).map((ch: unknown) => {
      const c = body(ch, '岗位渠道')
      return { name: str(c.name, '来源名', 80), url: publicLink(c.url) }
    }),
    active: old?.active ?? true, growth: old?.growth ?? d.growth !== false,
    ...(d.routeId ? { routeId: str(d.routeId, '岗位工作组合', 160) } : {}),
    ...(d.resourceRoutes !== undefined ? { resourceRoutes: resourceRoutes(d.resourceRoutes) } : {}),
    verifySourceLinks: d.verifySourceLinks === true,
    ...(d.prompt ? { prompt: str(d.prompt, '岗位补充方法', 900) } : {}),
    ...(old?.trial ? { trial: old.trial } : {})
  }
}

function resourceRoutes(input: unknown): { routeId: string, modelId: string }[] {
  if (!Array.isArray(input) || input.length > 10) fail('岗位候选资源须为至多十个已授权工作组合')
  const seen = new Set<string>()
  return input.map(value => {
    const entry = body(value, '岗位候选资源')
    const routeId = str(entry.routeId, '岗位候选组合 ID', 160), modelId = str(entry.modelId, '岗位候选模型 ID', 128)
    if (seen.has(routeId)) fail('岗位候选组合不能重复')
    seen.add(routeId)
    return { routeId, modelId }
  })
}

function assertRoleResource(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  projectId: string | null, details: Profile, choice: { routeId: string, modelId: string }, at = Date.now()) {
  assertIndependentRoleModel(dir, choice.modelId, projectId)
  const route = unpack(must(db, 'SELECT * FROM model_hub_routes WHERE id=? AND projectId IS ?', choice.routeId, projectId), ['details'])
  if (route.details.modelRef !== choice.modelId || route.details.providerId ||
      route.details.taskTypes.length && !route.details.taskTypes.includes('schedule')) fail('候选组合未授权用于本岗位日程', 403)
  const { config } = resolveHubBinding(db, dir, route, true, plugins)
  hubScheduleBinding(db, dir, plugins, { routeId: route.id, instanceId: route.details.instanceId, modelId: choice.modelId, projectId }, at)
  if (!config || (details.tools.length || details.growth) && !config.tools && !config.structured)
    fail('岗位候选 API 模型不能执行岗位需要的工具或结构化决策', 409)
}

/** Keep role identity and authorization stable; select only between occurrences. */
export function roleResourceBinding(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, role: Role, at: number) {
  const choices = role.details.resourceRoutes
  if (!choices?.length) return null
  const projectId = role.projectScope || null
  const allowedRouteIds = choices.filter(choice => {
    try { assertRoleResource(db, dir, plugins, projectId, role.details, choice, at); return true }
    catch (error) { if (!(error as { status?: number }).status) throw error; return false }
  }).map(choice => choice.routeId)
  return hubBackgroundBinding(db, dir, plugins, { projectId, taskType: 'schedule', allowedRouteIds }, at)
}

function writeRole(db: DatabaseSync, role: Role, reason: string) {
  const data = JSON.stringify(role.details)
  db.prepare(`INSERT INTO subbot_roles VALUES(?,?,?,?,?,?) ON CONFLICT(botId,projectScope)
    DO UPDATE SET revision=excluded.revision,details=excluded.details,scheduleId=excluded.scheduleId,updatedAt=excluded.updatedAt`)
    .run(role.botId, role.projectScope, role.revision, data, role.scheduleId, role.updatedAt)
  db.prepare('INSERT INTO subbot_role_revisions VALUES(?,?,?,?,?,?)')
    .run(role.botId, role.projectScope, role.revision, data, reason, role.updatedAt)
  changed(db, 'subbot', { subbotId: role.botId, projectId: role.projectScope || null, action: 'role_updated' })
  return role
}

function trialMeasurement(db: DatabaseSync, role: Role, occurrenceId: string) {
  return must(db, `SELECT s.*,o.status,o.modelCallsUsed,o.usageJson,o.scheduleId
    FROM subbot_role_runs s JOIN automation_occurrences o ON o.id=s.occurrenceId
    WHERE s.occurrenceId=? AND s.botId=? AND s.projectScope=? AND o.scheduleId=?`,
  occurrenceId, role.botId, role.projectScope, role.scheduleId)
}

function measurement(row: Record<string, any>) {
  return { occurrenceId: row.occurrenceId, revision: row.roleRevision, status: row.status, failedTools: row.failedTools,
    successfulTools: row.successfulTools, modelCalls: row.modelCallsUsed, usage: JSON.parse(row.usageJson ?? 'null'),
    sourceQuality: JSON.parse(row.qualityJson ?? 'null') as SourceQuality | null }
}

export function observeRoleRun(db: DatabaseSync, role: Role, occurrenceId: string, modelBinding: string, threadId: string, messageId: string, at: string,
  quality: SourceQuality | undefined, dir: string, plugins?: PluginHost) {
  const counts = must(db, `SELECT count(CASE WHEN json_extract(data,'$.ok')=0 THEN 1 END) AS failed,
    count(CASE WHEN json_extract(data,'$.ok')=1 THEN 1 END) AS successful
    FROM messages WHERE threadId=? AND kind='tool' AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.automation')=1`,
  threadId, messageId)
  db.prepare(`INSERT OR IGNORE INTO subbot_role_runs(occurrenceId,botId,projectScope,roleRevision,modelBinding,failedTools,successfulTools,finishedAt,qualityJson)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(occurrenceId, role.botId, role.projectScope, role.revision, modelBinding, counts.failed, counts.successful, at,
      quality ? JSON.stringify(quality) : null)
  const current = readRole(db, role.botId, role.projectScope || null)
  if (!current?.details.growth || current.revision !== role.revision) return
  if (role.details.trial?.assets) { finishAssetTrial(db, dir, plugins, role, occurrenceId); return }
  if (!role.details.trial && startAssetTrial(db, dir, plugins, role, occurrenceId)) return
  if (quality && adjustSourceWorkflow(db, role, occurrenceId, quality)) return
  if (!role.details.trial) observeQualityAndCost(db, role, occurrenceId)
  if (role.details.trial || !counts.failed) return
  const measured = db.prepare(`SELECT occurrenceId FROM subbot_role_runs WHERE botId=? AND projectScope=? AND roleRevision=?
    AND modelBinding=? AND failedTools>0 ORDER BY finishedAt DESC LIMIT 2`)
    .all(role.botId, role.projectScope, role.revision, modelBinding)
  if (measured.length < 2) return
  const failures = db.prepare(`SELECT DISTINCT json_extract(data,'$.tool') AS tool,json_extract(data,'$.error') AS error
    FROM messages WHERE threadId=? AND kind='tool' AND json_extract(data,'$.replyTo')=?
      AND json_extract(data,'$.automation')=1 AND json_extract(data,'$.ok')=0`).all(threadId, messageId)
  const signature = 'repeated-tool-failure-' + role.revision
  if (one(db, 'SELECT 1 FROM experience_records WHERE botId=? AND projectId IS ? AND fingerprint=?',
    role.botId, role.projectScope || null, signature)) return
  recordExperience(db, { botId: role.botId, projectId: role.projectScope || null, fingerprint: signature,
    title: '岗位重复出现工具失败', summary: '同岗位同配置存在重复失败，需基于实际错误调整适合的专业资产：' +
      failures.map(f => {
        const error = classifyToolError(String(f.tool), new Error(String(f.error)))
        return String(f.tool) + ' · ' + error.category + ' · ' + error.hint
      }).join('；').slice(0, 2000),
    condition: '岗位自动任务实际回执', sourceRef: measured.map(m => m.occurrenceId).join(','), outcome: 'failure', stage: 'candidate' })
}

function observeQualityAndCost(db: DatabaseSync, role: Role, occurrenceId: string) {
  const current = trialMeasurement(db, role, occurrenceId)
  const prior = db.prepare(`SELECT s.*,o.status,o.modelCallsUsed,o.usageJson FROM subbot_role_runs s
    JOIN automation_occurrences o ON o.id=s.occurrenceId WHERE s.botId=? AND s.projectScope=?
    AND s.roleRevision=? AND s.modelBinding=? AND s.occurrenceId<>? ORDER BY s.finishedAt DESC LIMIT 5`)
    .all(role.botId, role.projectScope, role.revision, current.modelBinding, occurrenceId)
  const failed = current.status === 'failed' && prior.some(row => row.status === 'failed')
  const comparable = prior.filter(row => row.status === 'completed' && row.successfulTools === current.successfulTools &&
    row.failedTools === current.failedTools)
  const calls = comparable.map(row => Number(row.modelCallsUsed))
  const costly = current.status === 'completed' && comparable.length >= 3 && Number(current.modelCallsUsed) > Math.max(...calls)
  if (!failed && !costly) return
  const kind = failed ? 'acceptance' : 'cost'
  const signature = 'role-' + kind + '-' + role.revision
  if (one(db, 'SELECT 1 FROM experience_records WHERE botId=? AND projectId IS ? AND fingerprint=?',
    role.botId, role.projectScope || null, signature)) return
  recordExperience(db, { botId: role.botId, projectId: role.projectScope || null, fingerprint: signature,
    title: failed ? '岗位交付反复未通过宿主验收' : '岗位请求量偏离同配置可比运行',
    summary: failed ? '查看真实日程验收回执，诊断缺失成果、来源或渠道，提出岗位资产补丁并保留既定验收规则。' :
      `本次 ${current.modelCallsUsed} 次模型请求，高于最近 ${comparable.length} 个同岗位同模型同工具成果数量的已完成运行（${calls.join('、')} 次）；先核对工作量与质量，必要时试用资产改进。`,
    condition: '同岗位同配置的真实已结束运行；不是模型自评', sourceRef: occurrenceId,
    outcome: failed ? 'failure' : 'mixed', stage: 'candidate' })
}

function checkAdoptionAccess(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, role: Role, patch: AssetPatch) {
  const tools = patch.tools?.filter(tool => !role.details.tools.includes(tool)) ?? []
  const skills = patch.skills?.filter(skill => !role.details.skills.includes(skill)) ?? []
  if (!tools.length && !skills.length) return
  const projectId = role.projectScope || null
  if (!role.scheduleId) fail('新的岗位工具和 Skill 需要已授权的日程用于试用', 403)
  const schedule = getSchedule(db, role.scheduleId)
  const bot = getSubbot(db, dir, role.botId, plugins)
  const allows = (tool: string) => {
    if (!schedule.authScope?.allowedTools?.includes(tool)) return false
    const entry = plugins?.tools.get(tool) as { pluginId?: string } | undefined
    if (entry?.pluginId) return bot.permissions.allowedPlugins.includes(entry.pluginId)
    return !tool.includes('__') && bot.permissions.allowedTools.includes(tool)
  }
  if (tools.some(tool => !allows(tool))) fail('候选工具未安装启用或超出岗位及日程现有授权', 403)
  const availableSkills = new Set(plugins?.skills(projectId).map(skill => skill.id))
  if (skills.length && (!allows('skill_read') || skills.some(skill => !availableSkills.has(skill) ||
    !bot.permissions.allowedPlugins.includes(skill.split('/')[0]))))
    fail('候选 Skill 未启用或超出岗位及日程现有授权', 403)
}

function assetPatch(db: DatabaseSync, dir: string, input: unknown, role: Role, plugins?: PluginHost): AssetPatch {
  const patch = body(input, '岗位资产补丁')
  if (!Object.keys(patch).length || Object.keys(patch).some(key => !['workflow','knowledge','channels','skills','tools','prompt'].includes(key)))
    fail('成长仅能修改工作方法、知识、渠道、已授权工具和 Skill 或补充提示', 403)
  const parsed = profile(patch, role.details)
  checkAdoptionAccess(db, dir, plugins, role, { tools: parsed.tools, skills: parsed.skills })
  const next: AssetPatch = {}
  for (const key of Object.keys(patch) as (keyof AssetPatch)[]) {
    if (JSON.stringify(parsed[key]) !== JSON.stringify(role.details[key])) Object.assign(next, { [key]: parsed[key] })
  }
  if (!Object.keys(next).length) fail('资产补丁没有实际变化')
  return next
}

function proposalOf(row: Record<string, any>): GrowthProposal | undefined {
  try { return JSON.parse(String(row.trialMetricsJson || '{}')).roleProposal } catch { return undefined }
}

type Development = { itemId: string, baselineId: string, revision: number, patchPath: string, patchCriterion: string }
type GrowthExecution = { dir: string, allowedInstances: ReadonlySet<string>, allowDelegate: boolean }

function developmentPatch(db: DatabaseSync, dir: string, role: Role, development: Development, plugins?: PluginHost) {
  if (development.revision !== role.revision) fail('专业改进对应的岗位版本已变化', 409)
  const item = unpack(must(db, 'SELECT * FROM workboard_items WHERE id=? AND projectId IS ?',
    development.itemId, role.projectScope || null), ['details'])
  const task = item.taskId && unpack(one(db, 'SELECT * FROM tasks WHERE id=? AND projectId IS ?',
    item.taskId, role.projectScope || null), ['brief', 'supervisionState'])
  const run = task && one(db, 'SELECT * FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1', task.id)
  const reviewed = run && one(db, `SELECT data FROM messages WHERE taskId=? AND kind='review' AND role='system'
    AND json_extract(data,'$.runId')=? AND json_extract(data,'$.source')='host'
    AND json_extract(data,'$.status')='completed' ORDER BY rowid DESC LIMIT 1`, task.id, run.id)
  const acceptedChecks = reviewed ? unpack(reviewed, ['data']).data.checks : null
  if (!item.authorized || item.disposition !== 'archived' || task?.status !== 'completed' || run?.status !== 'completed' ||
      !Array.isArray(acceptedChecks))
    fail('专业改进尚未通过宿主客观验收，不能进入岗位试用', 409)
  if (workEvidenceBlocker(db, task, String(run.id))) fail('专业改进仍有未核对的实际阻塞', 409)
  const checks = evaluateWorkAcceptance(db, dir, task, run, item.details.criteria, item.details.acceptanceChecks)
  if (checks.some(check => !check.met)) fail('专业改进实际产物已不能通过原验收', 409)
  const workspace = one(db, "SELECT workspaceRef FROM instances WHERE id=? AND nodeId='local'", task.instanceId)?.workspaceRef
  if (typeof workspace !== 'string' || workspace !== task.brief.workspaceRef || !isAbsolute(workspace))
    fail('当前宿主无法读取此专业改进的实际工作区', 409)
  const absolute = resolve(workspace, development.patchPath)
  for (const configuredRoot of chatPolicy(dir).readRoots) {
    const root = allowedRoot(configuredRoot, dir), path = relative(root, absolute)
    if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) continue
    const file = authorizedFilePath(root, path)
    if (!statSync(file).isFile() || statSync(file).size > 65536) fail('岗位补丁须为至多 64 KiB 的实际 JSON 文件', 409)
    const bytes = readFileSync(file), digest = createHash('sha256').update(bytes).digest('hex')
    if (!checks.find(check => check.criterion === development.patchCriterion)?.evidence.includes(digest) ||
        !acceptedChecks.find((check: { criterion: string, met: boolean, evidence: string }) =>
          check.criterion === development.patchCriterion && check.met)?.evidence.includes(digest))
      fail('岗位补丁与本次验收的实际文件不一致', 409)
    let patch: unknown
    try { patch = JSON.parse(bytes.toString('utf8')) } catch { return fail('专业改进的岗位补丁不是合法 JSON', 409) }
    return { patch: assetPatch(db, dir, patch, role, plugins), taskId: task.id, runId: run.id, digest }
  }
  return fail('专业改进文件不在宿主已授权读取目录中', 403)
}

/** The worker can propose methods for its own role; the host applies them only after the current run ends. */
export function roleGrowthAction(db: DatabaseSync, plugins: PluginHost | undefined, botId: string,
  projectId: string | null, input: Record<string, any>, execution?: GrowthExecution) {
  const role = readRole(db, botId, projectId)
  if (!role?.details.active || !role.details.growth || !role.scheduleId) fail('当前岗位未启用持续成长', 409)
  if (input.action === 'inspect') {
    const rows = db.prepare(`SELECT s.*,o.status,o.modelCallsUsed,o.usageJson,o.scheduleId,o.error,o.startedAt,o.finishedAt
      FROM subbot_role_runs s JOIN automation_occurrences o ON o.id=s.occurrenceId
      WHERE s.botId=? AND s.projectScope=? ORDER BY s.finishedAt DESC LIMIT 5`).all(botId, role.projectScope)
    return { revision: role.revision, assets: { workflow: role.details.workflow, knowledge: role.details.knowledge,
      channels: role.details.channels, skills: role.details.skills, prompt: role.details.prompt }, candidates: role.growthContext,
      runs: rows.map(row => ({ ...measurement(row), error: row.error ? '运行未完成；请根据下列工具回执诊断' : null,
        tools: roleToolReceipts(db, role, String(row.occurrenceId)).map(receipt => {
          const diagnosis = receipt.ok === 0 ? classifyToolError(String(receipt.tool), new Error(String(receipt.error ?? '执行失败'))) : null
          return { tool: receipt.tool, ok: receipt.ok === 1, ...(diagnosis ? { category: diagnosis.category, diagnosis: diagnosis.hint } : {}) }
        }) })), development: db.prepare(`SELECT id,trialMetricsJson FROM experience_records WHERE botId=? AND projectId IS ?
          AND json_extract(trialMetricsJson,'$.roleDevelopment.itemId') IS NOT NULL ORDER BY updatedAt DESC LIMIT 5`)
        .all(botId, projectId).map(row => {
          const development = JSON.parse(String(row.trialMetricsJson)).roleDevelopment
          return { experienceId: row.id, ...development,
            item: one(db, `SELECT w.disposition,w.taskId,w.waitReason,t.status FROM workboard_items w LEFT JOIN tasks t ON t.id=w.taskId
              WHERE w.id=? AND w.projectId IS ?`, development.itemId, projectId) }
        }) }
  }
  if (!['propose','delegate'].includes(input.action)) fail('未知岗位成长操作')
  if (role.details.trial || input.expectedRevision !== role.revision) fail('岗位已有试用或版本已变化', 409)
  const experience = getExperience(db, str(input.experienceId, '经验候选'))
  if (experience.botId !== botId || experience.projectId !== projectId || experience.stage !== 'candidate')
    fail('只能改进当前岗位的真实候选', 403)
  const baseline = trialMeasurement(db, role, str(input.baselineId, '基线运行'))
  if (baseline.roleRevision !== role.revision || !['completed','failed'].includes(baseline.status))
    fail('基线必须是当前岗位版本的已结束真实运行', 409)
  const metric = input.metric ?? 'tool_reliability'
  if (!['tool_reliability','source_quality','cost','completion'].includes(metric)) fail('请选择可由宿主核对的试用指标')
  const quality = measurement(baseline).sourceQuality
  if (metric === 'tool_reliability' && !baseline.failedTools ||
      metric === 'source_quality' && (!quality || quality.verified > 0 && !quality.duplicates && !quality.unverified) ||
      metric === 'cost' && (baseline.status !== 'completed' || !baseline.successfulTools) ||
      metric === 'completion' && baseline.status !== 'failed')
    fail('基线没有该指标的真实问题或可比成果', 409)
  const prior = JSON.parse(String(must(db, 'SELECT trialMetricsJson FROM experience_records WHERE id=?', experience.id).trialMetricsJson || '{}'))
  if (input.action === 'delegate') {
    if (!execution?.allowDelegate) fail('当前岗位运行未获专业任务委派授权', 403)
    const bot = getSubbot(db, execution.dir, botId, plugins), schedule = getSchedule(db, role.scheduleId)
    if (!bot.permissions.allowDelegate || !schedule.authScope?.allowDelegate || schedule.state !== 'active')
      fail('岗位 Bot 或日程未授权委派，或日程已经暂停', 403)
    const allowed = new Set(bot.permissions.allowedDelegateIds.filter(id => execution.allowedInstances.has(id) && id !== 'main' && id !== botId))
    if (!allowed.size) fail('当前岗位没有已授权且可用的专业工作实例', 409)
    if (!plugins?.hasFeature('model-hub')) fail('请先启用模型资源中心', 409)
    if (prior.roleDevelopment) return { experienceId: experience.id, development: prior.roleDevelopment,
      item: workboardAction(db, execution.dir, plugins, schedule.originThreadId,
        { action: 'get', id: prior.roleDevelopment.itemId }, 'main', allowed), reused: true }
    const task = body(input.task, '专业改进任务'), patchPath = str(input.patchPath, '岗位 JSON 补丁路径', 500)
    if (isAbsolute(patchPath) || !patchPath.endsWith('.json') || patchPath.split(/[\\/]+/).includes('..')) fail('岗位补丁须在专业任务工作区内', 403)
    const patchCriterion = '岗位专业资产补丁实际文件通过核验'
    return inTransaction(db, () => {
      const item = workboardAction(db, execution.dir, plugins, schedule.originThreadId, { action: 'create', details: {
        ...task, kind: 'task', complexity: task.complexity ?? 'complex', taskType: 'role_development', allowPaid: false,
        title: task.title ?? '岗位专业改进 · ' + role.details.name,
        objective: str(task.objective, '专业改进目标', 3000) + '\n为岗位「' + role.details.name + '」的实证问题产生改进；候选 ' + experience.id,
        criteria: [...strings(task.criteria, '专业改进验收条件'), patchCriterion],
        acceptanceChecks: [...(Array.isArray(task.acceptanceChecks) ? task.acceptanceChecks : []),
          { criterion: patchCriterion, kind: 'file', path: patchPath }],
        constraints: [...strings(task.constraints, '专业改进限制'), '仅改进本岗位方法或工具；不得改变职责、权限、验收或部署核心改动。',
          '保留实际开发、测试和产物回执；将岗位资产补丁写入工作区 ' + patchPath + '（JSON 对象），不自动安装或提升 Skill。',
          '岗位职责 · ' + role.details.mission, '实证诊断 · ' + experience.summary.slice(0, 1200)]
      } }, 'main', allowed)
      if (!('id' in item) || !('revision' in item)) fail('专业改进任务没有建立可授权的工作项', 409)
      const authorized = workboardAction(db, execution.dir, plugins, schedule.originThreadId, { action: 'authorize',
        id: item.id, expectedRevision: item.revision, autoVerify: true, autoArchive: true,
        reason: '岗位已授权专业改进 · ' + botId + ' · 候选 ' + experience.id }, 'main', allowed)
      const development: Development = { itemId: item.id, baselineId: baseline.occurrenceId, revision: role.revision, patchPath, patchCriterion }
      db.prepare('UPDATE experience_records SET trialMetricsJson=?,updatedAt=? WHERE id=?')
        .run(JSON.stringify({ ...prior, roleDevelopment: development }), now(), experience.id)
      changed(db, 'experience', { id: experience.id, action: 'role_development' })
      return { experienceId: experience.id, development, item: authorized }
    })
  }
  if (prior.roleDevelopment && prior.roleDevelopment.baselineId !== baseline.occurrenceId) fail('专业改进与原实证基线不匹配', 409)
  const developed = prior.roleDevelopment ? execution && developmentPatch(db, execution.dir, role, prior.roleDevelopment, plugins) : null
  if (prior.roleDevelopment && !developed) fail('读取专业改进产物需要当前岗位执行现场', 403)
  if (!execution) fail('岗位试用需要当前执行授权', 403)
  const proposal: GrowthProposal = { patch: developed?.patch ?? assetPatch(db, execution.dir, input.patch, role, plugins), baselineId: baseline.occurrenceId,
    revision: role.revision, metric, validation: str(input.validation, '试用目标及验证条件', 600) }
  db.prepare('UPDATE experience_records SET trialMetricsJson=?,updatedAt=? WHERE id=?')
    .run(JSON.stringify({ ...prior, roleProposal: proposal }), now(), experience.id)
  changed(db, 'experience', { id: experience.id, action: 'role_proposal' })
  return { experienceId: experience.id, state: 'candidate', applyAfterCurrentRun: true, proposal }
}

function roleToolReceipts(db: DatabaseSync, role: Role, occurrenceId: string) {
  const occurrence = must(db, `SELECT o.id,o.chatJobId,j.threadId,j.messageId FROM automation_occurrences o
    JOIN chat_jobs j ON j.id=o.chatJobId WHERE o.id=? AND o.scheduleId=?`, occurrenceId, role.scheduleId)
  return db.prepare(`SELECT id,json_extract(data,'$.tool') AS tool,json_extract(data,'$.ok') AS ok,
    json_extract(data,'$.error') AS error,json_extract(data,'$.skillId') AS skillId FROM messages WHERE threadId=? AND kind='tool'
    AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.automation')=1`).all(occurrence.threadId, occurrence.messageId)
}

function startAssetTrial(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, role: Role, occurrenceId: string) {
  const rows = db.prepare(`SELECT * FROM experience_records WHERE botId=? AND projectId IS ? AND stage='candidate'
    ORDER BY updatedAt`).all(role.botId, role.projectScope || null)
  for (const row of rows) {
    const proposal = proposalOf(row)
    if (!proposal || proposal.revision !== role.revision) continue
    const baseline = trialMeasurement(db, role, proposal.baselineId)
    const current = trialMeasurement(db, role, occurrenceId)
    if (baseline.modelBinding !== current.modelBinding) continue
    try { checkAdoptionAccess(db, dir, plugins, role, proposal.patch) }
    catch (error) { if ((error as { status?: number }).status === 403) continue; throw error }
    const next = { ...role, revision: role.revision + 1, updatedAt: now(), details: {
      ...role.details, ...proposal.patch, trial: { experienceId: String(row.id), beforeRevision: role.revision,
        baselineId: proposal.baselineId, automatic: true, assets: Object.keys(proposal.patch), metric: proposal.metric }
    } }
    advanceExperienceStage(db, String(row.id), { botId: role.botId, stage: 'trial',
      beforeMetrics: measurement(baseline), reason: proposal.validation })
    writeRole(db, next, '按实际岗位障碍试用专业资产 · ' + Object.keys(proposal.patch).join('、'))
    return true
  }
  return false
}

function restoreAssets(db: DatabaseSync, role: Role, keys: string[], revision: number) {
  const base = unpack(must(db, 'SELECT details FROM subbot_role_revisions WHERE botId=? AND projectScope=? AND revision=?',
    role.botId, role.projectScope, revision), ['details'])
  for (const key of keys) {
    if (base.details[key] === undefined) delete (role.details as Record<string, unknown>)[key]
    else Object.assign(role.details, { [key]: base.details[key] })
  }
}

function finishAssetTrial(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, role: Role, occurrenceId: string) {
  const trial = role.details.trial!
  const before = trialMeasurement(db, role, trial.baselineId), after = trialMeasurement(db, role, occurrenceId)
  const baseline = measurement(before), current = measurement(after)
  const beforeTools = roleToolReceipts(db, role, trial.baselineId), afterTools = roleToolReceipts(db, role, occurrenceId)
  const passed = new Set(afterTools.filter(t => t.ok === 1 && t.tool !== 'subbot_role_improve').map(t => t.tool))
  const preserved = beforeTools.filter(t => t.ok === 1 && t.tool !== 'subbot_role_improve').every(t => passed.has(t.tool))
  const noQualityRegression = !baseline.sourceQuality || Boolean(current.sourceQuality &&
    current.sourceQuality.verified >= baseline.sourceQuality.verified && current.sourceQuality.duplicates <= baseline.sourceQuality.duplicates &&
    current.sourceQuality.unverified <= baseline.sourceQuality.unverified)
  const comparable = before.modelBinding === after.modelBinding && after.roleRevision === role.revision && after.status === 'completed'
  const original: Profile = unpack(must(db, 'SELECT details FROM subbot_role_revisions WHERE botId=? AND projectScope=? AND revision=?',
    role.botId, role.projectScope, trial.beforeRevision), ['details']).details
  const addedTools = role.details.tools.filter(tool => !original.tools.includes(tool))
  const addedSkills = role.details.skills.filter(skill => !original.skills.includes(skill))
  let applied = addedTools.every(tool => passed.has(tool)) && addedSkills.every(skill =>
    afterTools.some(receipt => receipt.tool === 'skill_read' && receipt.ok === 1 && receipt.skillId === skill))
  try { checkAdoptionAccess(db, dir, plugins, { ...role, details: original }, role.details) }
  catch (error) { if ((error as { status?: number }).status !== 403) throw error; applied = false }
  let improved = applied && comparable && preserved && noQualityRegression && after.failedTools === 0 && passed.size > 0
  if (trial.metric === 'source_quality') improved = improved && Boolean(current.sourceQuality && baseline.sourceQuality &&
    current.sourceQuality.verified >= Math.max(1, baseline.sourceQuality.verified) && !current.sourceQuality.duplicates && !current.sourceQuality.unverified)
  else if (trial.metric === 'cost') improved = improved && (after.modelCallsUsed < before.modelCallsUsed ||
    Boolean(baseline.usage?.totalTokens && current.usage?.totalTokens && current.usage.totalTokens < baseline.usage.totalTokens))
  else if (trial.metric === 'completion') improved = improved && before.status === 'failed'
  else improved = improved && before.failedTools > after.failedTools &&
    (addedTools.length > 0 || beforeTools.filter(t => t.ok === 0).every(t => passed.has(t.tool)))
  const reason = improved ? '同岗位同模型真实回执证明目标改善，原成功工具及来源质量保留' :
    '试用未取得可比的目标改善或质量下降，恢复修改前的专业资产'
  const next: Role = { ...role, revision: role.revision + 1, updatedAt: now(), details: { ...role.details } }
  if (!improved) restoreAssets(db, next, trial.assets!, trial.beforeRevision)
  delete next.details.trial
  advanceExperienceStage(db, trial.experienceId, { botId: role.botId, stage: improved ? 'adopted' : 'reverted',
    improved, afterMetrics: current, reason })
  writeRole(db, next, reason)
}

function adjustSourceWorkflow(db: DatabaseSync, role: Role, occurrenceId: string, quality: SourceQuality) {
  const { trial, workflow } = role.details
  const projectId = role.projectScope || null
  const next = { ...role, updatedAt: now(), revision: role.revision + 1, details: { ...role.details } }
  if (trial?.automatic) {
    const before = trialMeasurement(db, role, trial.baselineId)
    const after = trialMeasurement(db, role, occurrenceId)
    const baseline = measurement(before).sourceQuality
    const improved = baseline && before.modelBinding === after.modelBinding && after.status === 'completed' &&
      quality.verified >= baseline.verified && !quality.duplicates && !quality.unverified &&
      after.modelCallsUsed <= before.modelCallsUsed
    const reason = improved ? '同岗位同模型试用，保留来源覆盖并消除重复或未核实引用，模型请求未增加' :
      '试用缺少可比的来源质量改善，已恢复上一版流程'
    if (!improved) {
      const base = unpack(must(db, 'SELECT details FROM subbot_role_revisions WHERE botId=? AND projectScope=? AND revision=?',
        role.botId, role.projectScope, trial.beforeRevision), ['details'])
      next.details.workflow = base.details.workflow
    }
    advanceExperienceStage(db, trial.experienceId, { botId: role.botId, stage: improved ? 'adopted' : 'reverted',
      improved: Boolean(improved), afterMetrics: measurement(after), reason })
    delete next.details.trial
    writeRole(db, next, reason)
    return true
  }
  if (trial || !quality.verified || !quality.duplicates && !quality.unverified || workflow.includes(sourceWorkflow) || workflow.length >= 12)
    return false
  const signature = 'source-review-' + createHash('sha256').update(JSON.stringify(workflow)).digest('hex')
  if (one(db, 'SELECT 1 FROM experience_records WHERE botId=? AND projectId IS ? AND fingerprint=?', role.botId, projectId, signature))
    return false
  const baseline = trialMeasurement(db, role, occurrenceId)
  const { experience } = recordExperience(db, { botId: role.botId, projectId, fingerprint: signature, title: '岗位来源引用质量',
    summary: sourceWorkflow, condition: '宿主发现当前报告包含重复或未经正文核对的来源', sourceRef: occurrenceId,
    outcome: 'mixed', stage: 'candidate' })
  advanceExperienceStage(db, experience.id, { botId: role.botId, stage: 'trial', beforeMetrics: measurement(baseline), reason: sourceWorkflow })
  next.details.workflow = [...workflow, sourceWorkflow]
  next.details.trial = { experienceId: experience.id, beforeRevision: role.revision, baselineId: occurrenceId, automatic: true }
  writeRole(db, next, '下次正常日程试用来源去重和核对流程')
  return true
}

export function subbotRoleAction(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, threadId: string, input: Record<string, any>, actor: 'owner' | 'main', sourceMessageId?: string) {
  const thread = getThread(db, threadId)
  if (thread.instanceId !== 'main' || thread.state === 'deleted') fail('请选择当前范围的主聊', 403)
  const projectId: string | null = thread.projectId ?? null
  return inTransaction(db, () => {
    const existing = input.botId ? readRole(db, str(input.botId, '小毛球'), projectId) : null
    if (input.botId) assertSubbotScopeAllowed(db, input.botId, projectId, false)
    if (input.action === 'get') {
      if (!existing) return { role: null, experiences: [], runs: [] }
      const schedule = existing.scheduleId ? one(db, 'SELECT id,state,nextRunAt,workThreadId FROM automation_schedules WHERE id=?', existing.scheduleId) : null
      const runs = db.prepare(`SELECT s.*,o.status,o.modelCallsUsed,o.usageJson FROM subbot_role_runs s
        JOIN automation_occurrences o ON o.id=s.occurrenceId WHERE botId=? AND projectScope=? ORDER BY s.finishedAt DESC LIMIT 20`)
        .all(existing.botId, existing.projectScope).map(measurement)
      const history = db.prepare(`SELECT revision,reason,createdAt,details FROM subbot_role_revisions
        WHERE botId=? AND projectScope=? ORDER BY revision DESC LIMIT 30`).all(existing.botId, existing.projectScope).map(r => unpack(r, ['details']))
      return { role: existing, schedule, experiences: listExperiences(db, { botId: existing.botId, projectId, privateOnly: true, includeGlobal: false }), runs, history }
    }
    if (input.action === 'create') {
      if (existing) fail('小毛球已有本范围岗位，请更新原岗位', 409)
      const d = profile(body(input.details, '岗位配置'))
      const sameName = one(
        db,
        `SELECT r.botId FROM subbot_roles r
         JOIN subbots s ON s.id=r.botId
         WHERE r.projectScope=? AND json_extract(r.details,'$.name')=? AND s.lifecycleState<>'deleted'`,
        projectId ?? '',
        d.name
      )
      if (sameName) fail('已有同名岗位，请复用 ' + sameName.botId, 409)
      const modelId = str(input.modelId, '工作模型 ID', 128)
      assertIndependentRoleModel(dir, modelId, projectId)
      const allowedSkills = new Set(plugins?.skills(projectId).map(s => s.id) ?? [])
      if (d.skills.some(skill => !allowedSkills.has(skill))) fail('岗位引用了不可用的 Skill', 409)
      const permission = { allowedTools: d.tools.filter(t => !t.includes('__')), allowedPlugins: d.plugins, allowDelegate: false }
      const bot = input.botId
        ? updateSubbot(db, dir, input.botId, { expectedRevision: input.expectedBotRevision ?? fail('复用小毛球须核对配置版本'),
          lifecyclePolicy: 'persistent', modelMode: 'explicit', modelId }, { plugins })
        : createSubbot(db, dir, { displayName: d.name, rolePrompt: d.mission, lifecyclePolicy: 'persistent',
          modelMode: 'explicit', modelId, projectIds: projectId ? [projectId] : [], personalScope: !projectId, permissions: permission },
        { actor: actor === 'owner' ? 'owner' : 'main_bot', plugins, sourceMessageId })
      const live = getSubbot(db, dir, bot.id, plugins)
      if (d.routeId) hubScheduleBinding(db, dir, plugins, { routeId: d.routeId, instanceId: bot.id, modelId, projectId })
      for (const choice of d.resourceRoutes ?? []) assertRoleResource(db, dir, plugins, projectId, d, choice)
      if (permission.allowedTools.some(t => !live.permissions.allowedTools.includes(t)) ||
          d.plugins.some(p => !live.permissions.allowedPlugins.includes(p)) ||
          d.tools.some(t => t.includes('__') && !d.plugins.some(p => t.startsWith(p.replaceAll('-', '_') + '__'))))
        fail('岗位工具或插件未在小毛球实际授权范围内', 403)
      let scheduleId: string | null = null
      if (input.schedule) {
        const s = body(input.schedule, '岗位日程')
        const webSearch = d.tools.some(t => t.startsWith('web__')) ? {
          enabled: true, topic: d.mission, ...(s.webDomains ? { allowedDomains: s.webDomains } : {}),
          ...(s.seedUrls ? { seedUrls: s.seedUrls } : {})
        } : undefined
        const schedule = createSchedule(db, dir, { name: d.name, instruction: d.mission,
          originThreadId: threadId, projectId, executorBotId: bot.id, modelId, sourceMessageId,
          allowedTools: d.tools, webSearch, actionKind: 'agent_turn', triggerKind: s.triggerKind,
          triggerConfig: body(s.triggerConfig, '触发设置'), timezone: s.timezone ?? 'Asia/Shanghai',
          notifyPolicy: s.notifyPolicy ?? 'on_complete', ...(s.budgetConfig ? { budgetConfig: s.budgetConfig } : {}) }, { plugins })
        scheduleId = schedule.id
      }
      const role = writeRole(db, { botId: bot.id, projectScope: projectId ?? '', revision: 1, details: d, scheduleId, updatedAt: now() }, '岗位初始化')
      return { role, bot: live, schedule: scheduleId ? getSchedule(db, scheduleId) : null }
    }
    if (!existing) fail('未找到本范围的岗位', 404)
    if (input.expectedRevision !== existing.revision) fail('岗位已更新，请刷新后重试', 409)
    if (input.action === 'feedback') {
      const summary = str(input.feedback, '岗位反馈', 1600)
      return recordExperience(db, { botId: existing.botId, projectId, title: str(input.title, '反馈标题', 160),
        summary, sourceRef: sourceMessageId ?? null, outcome: 'mixed', stage: existing.details.growth ? 'candidate' : 'clue' })
    }
    const next: Role = { ...existing, revision: existing.revision + 1, updatedAt: now(), details: { ...existing.details } }
    const reason = str(input.reason ?? input.action, '岗位变更原因', 500)
    if (input.action === 'pause' || input.action === 'resume') {
      next.details.active = input.action === 'resume'
      if (existing.scheduleId && one(db, 'SELECT 1 FROM automation_schedules WHERE id=?', existing.scheduleId)) {
        const s = getSchedule(db, existing.scheduleId)
        if (!next.details.active && s.state === 'active') pauseSchedule(db, s.id, s.revision, reason)
        if (next.details.active && s.state === 'paused') resumeSchedule(db, s.id, s.revision, Date.now(), { dir, plugins })
      }
    } else if (input.action === 'growth') {
      if (typeof input.enabled !== 'boolean' || existing.details.trial) fail('请先结束试用，再调整岗位成长设置')
      next.details.growth = input.enabled
    } else if (input.action === 'update') {
      if (existing.details.trial) fail('请先结束正在进行的试用')
      const patch = body(input.details, '岗位修改')
      // Tools, scope, model and dates are governed by the existing Bot and Automation authorization surfaces.
      for (const field of Object.keys(patch)) if (!['workflow','deliverable','criteria','channels','knowledge','routeId','resourceRoutes'].includes(field))
        fail('此入口仅调整岗位工作方法及资料')
      next.details = profile(patch, existing.details)
      if (next.details.routeId) hubScheduleBinding(db, dir, plugins, { routeId: next.details.routeId, instanceId: existing.botId,
        modelId: getSubbot(db, dir, existing.botId, plugins).modelId ?? '', projectId })
      for (const choice of next.details.resourceRoutes ?? []) assertRoleResource(db, dir, plugins, projectId, next.details, choice)
    } else if (input.action === 'trial') {
      if (!existing.details.active || !existing.details.growth || existing.details.trial) fail('岗位当前不能开始新试用', 409)
      const experience = getExperience(db, str(input.experienceId, '经验候选 ID'))
      if (experience.botId !== existing.botId || experience.projectId !== projectId || experience.stage !== 'candidate')
        fail('经验候选不在本岗位', 403)
      const baseline = trialMeasurement(db, existing, str(input.baselineId, '基线运行 ID'))
      if (!['completed','failed','budget_paused'].includes(baseline.status) || baseline.roleRevision !== existing.revision || !baseline.failedTools)
        fail('基线须是当前岗位版本且有可复核工具失败的已结束运行', 409)
      const workflow = strings(input.workflow, '试用工作流', 12, 300)
      if (!workflow.length || JSON.stringify(workflow) === JSON.stringify(existing.details.workflow)) fail('请指定针对实际障碍的新步骤')
      next.details.workflow = workflow
      next.details.trial = { experienceId: experience.id, beforeRevision: existing.revision, baselineId: baseline.occurrenceId }
      advanceExperienceStage(db, experience.id, { botId: existing.botId, stage: 'trial', beforeMetrics: measurement(baseline), reason })
    } else if (input.action === 'adopt' || input.action === 'revert') {
      const trial = existing.details.trial
      if (!trial) fail('当前岗位没有待处理试用', 409)
      if (input.action === 'adopt') {
        const baseline = trialMeasurement(db, existing, trial.baselineId)
        const after = trialMeasurement(db, existing, str(input.occurrenceId, '试用运行 ID'))
        if (after.roleRevision !== existing.revision || after.modelBinding !== baseline.modelBinding || after.status !== 'completed' ||
            after.failedTools >= baseline.failedTools || after.successfulTools < Math.max(1, baseline.successfulTools) ||
            after.modelCallsUsed > baseline.modelCallsUsed)
          fail('可比回执尚未达到采纳条件，请继续观察或撤回', 409)
        advanceExperienceStage(db, trial.experienceId, { botId: existing.botId, stage: 'adopted', improved: true,
          afterMetrics: measurement(after), reason })
      } else {
        const base = unpack(must(db, 'SELECT details FROM subbot_role_revisions WHERE botId=? AND projectScope=? AND revision=?',
          existing.botId, existing.projectScope, trial.beforeRevision), ['details'])
        if (trial.assets) restoreAssets(db, next, trial.assets, trial.beforeRevision)
        else next.details.workflow = base.details.workflow
        advanceExperienceStage(db, trial.experienceId, { botId: existing.botId, stage: 'reverted', improved: false, reason })
      }
      delete next.details.trial
    } else if (input.action === 'rollback') {
      if (existing.details.trial) fail('请先结束正在试用的工作流')
      const base = unpack(must(db, 'SELECT details FROM subbot_role_revisions WHERE botId=? AND projectScope=? AND revision=?',
        existing.botId, existing.projectScope, Number(input.restoreRevision)), ['details'])
      for (const key of ['workflow','knowledge','channels','skills','prompt'] as const) {
        if (base.details[key] === undefined) delete next.details[key]
        else Object.assign(next.details, { [key]: base.details[key] })
      }
    } else fail('未知岗位操作')
    return writeRole(db, next, reason)
  })
}
