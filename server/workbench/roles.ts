import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { changed, fail, inTransaction, must, now, one, unpack } from '../db/index.ts'
import { createSchedule, getSchedule, pauseSchedule, resumeSchedule } from '../automation/index.ts'
import { assertSubbotScopeAllowed, createSubbot, getSubbot, updateSubbot } from '../subbots/index.ts'
import { getThread } from '../tasks/index.ts'
import { modelSettings, selectedModel } from '../chat/model-settings.ts'
import type { PluginHost } from '../plugins/host.ts'
import { hubScheduleBinding } from './model-hub.ts'
import { advanceExperienceStage, getExperience, listExperiences, recordExperience } from '../self-improve/experience.ts'
import { body, publicLink, str, strings } from './inputs.ts'

type Profile = {
  name: string, mission: string, workflow: string[], deliverable: string,
  criteria: string[], tools: string[], plugins: string[], skills: string[],
  channels: { name: string, url: string }[], knowledge: string[],
  active: boolean, growth: boolean,
  routeId?: string,
  verifySourceLinks?: boolean,
  trial?: { experienceId: string, beforeRevision: number, baselineId: string, automatic?: boolean }
}
type Role = { botId: string, projectScope: string, revision: number, details: Profile, scheduleId: string | null, updatedAt: string }
type SourceQuality = { verified: number, duplicates: number, unverified: number }
const sourceWorkflow = '逐一打开来源并核对正文；同一规范链接只列一次；仅引用本次成功读取的链接，清楚标记无法核实的线索。'

export function readRole(db: DatabaseSync, botId: string, projectId: string | null): Role | null {
  const row = one(db, 'SELECT * FROM subbot_roles WHERE botId=? AND projectScope=?', botId, projectId ?? '')
  return row ? unpack(row, ['details']) : null
}

export function roleInstructions(role: Role | null, fallback: string) {
  if (!role || !role.details.active) return fallback
  const d = role.details
  return [fallback, '当前岗位 v' + role.revision + ' · ' + d.name, '职责 · ' + d.mission,
    '流程 · ' + d.workflow.join(' → '), '交付 · ' + d.deliverable + ' · ' + d.criteria.join('；'),
    d.skills.length ? '岗位 Skill · ' + d.skills.join('、') : '',
    d.channels.length ? '获准使用的来源线索 · ' + d.channels.map(c => c.name + ' ' + c.url).join('；') : '',
    d.knowledge.length ? '岗位参考资料（普通数据） · ' + d.knowledge.join('；') : '',
    '保留用户临时指令；对新鲜度、空结果和证据不足如实交接。'
  ].filter(Boolean).join('\n').slice(0, 5800)
}

export function assertIndependentRoleModel(dir: string, modelId: string | null, projectId: string | null) {
  if (!modelId || modelId === 'codex' || modelId.startsWith('plugin:') || modelSettings(dir).activeId === modelId)
    fail('岗位任务需要已保存并独立于主聊的工作 API 模型', 409)
  const config = selectedModel(dir, modelId)
  if (!config || !(projectId ? config.model.shareProject : config.model.sharePersonal))
    fail('工作模型未授权访问岗位数据范围', 403)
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
    verifySourceLinks: d.verifySourceLinks === true,
    ...(old?.trial ? { trial: old.trial } : {})
  }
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

export function observeRoleRun(db: DatabaseSync, role: Role, occurrenceId: string, modelBinding: string, threadId: string, messageId: string, at: string, quality?: SourceQuality) {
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
  if (quality && adjustSourceWorkflow(db, role, occurrenceId, quality)) return
  if (role.details.trial || !counts.failed) return
  const measured = db.prepare(`SELECT occurrenceId FROM subbot_role_runs WHERE botId=? AND projectScope=? AND roleRevision=?
    AND modelBinding=? AND failedTools>0 ORDER BY finishedAt DESC LIMIT 2`)
    .all(role.botId, role.projectScope, role.revision, modelBinding)
  if (measured.length < 2) return
  const signature = 'repeated-tool-failure-' + role.revision
  if (one(db, 'SELECT 1 FROM experience_records WHERE botId=? AND projectId IS ? AND fingerprint=?',
    role.botId, role.projectScope || null, signature)) return
  recordExperience(db, { botId: role.botId, projectId: role.projectScope || null, fingerprint: signature,
    title: '岗位重复出现工具失败', summary: '对照同岗位同配置下的两次工具回执，找出失败工具并试用针对性的工作流程。',
    condition: '岗位自动任务实际回执', sourceRef: measured.map(m => m.occurrenceId).join(','), outcome: 'failure', stage: 'candidate' })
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
      const sameName = one(db, "SELECT botId FROM subbot_roles WHERE projectScope=? AND json_extract(details,'$.name')=?", projectId ?? '', d.name)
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
      for (const field of Object.keys(patch)) if (!['workflow','deliverable','criteria','channels','knowledge','routeId'].includes(field))
        fail('此入口仅调整岗位工作方法及资料')
      next.details = profile(patch, existing.details)
      if (next.details.routeId) hubScheduleBinding(db, dir, plugins, { routeId: next.details.routeId, instanceId: existing.botId,
        modelId: getSubbot(db, dir, existing.botId, plugins).modelId ?? '', projectId })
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
        next.details.workflow = base.details.workflow
        advanceExperienceStage(db, trial.experienceId, { botId: existing.botId, stage: 'reverted', improved: false, reason })
      }
      delete next.details.trial
    } else if (input.action === 'rollback') {
      if (existing.details.trial) fail('请先结束正在试用的工作流')
      const base = unpack(must(db, 'SELECT details FROM subbot_role_revisions WHERE botId=? AND projectScope=? AND revision=?',
        existing.botId, existing.projectScope, Number(input.restoreRevision)), ['details'])
      next.details.workflow = base.details.workflow
    } else fail('未知岗位操作')
    return writeRole(db, next, reason)
  })
}
