import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required } from '../db/index.ts'
import { assertSubbotScopeAllowed, isSubbotId, subbotAdapterKey } from './index.ts'
import { authoritativeProjectSpecs } from './specs.ts'

export type TeamStatus = 'active' | 'paused' | 'archived'
export type BotMessageKind =
  | 'assign'
  | 'progress'
  | 'question'
  | 'reply'
  | 'handoff'
  | 'blocked'
  | 'delivery'
  | 'review'
  | 'completed'
  | 'user_override'
  | 'supervision'

const validMessageKinds = new Set<BotMessageKind>([
  'assign', 'progress', 'question', 'reply', 'handoff', 'blocked',
  'delivery', 'review', 'completed', 'user_override', 'supervision'
])
const wakeKinds = new Set<BotMessageKind>(['assign', 'question', 'handoff', 'reply', 'review', 'user_override'])
const maxMessageDepth = 6

export type BotTeamMember = {
  teamId: string
  botId: string
  botName: string
  botCategory: 'main' | 'subbot' | 'agent' | 'api'
  role: string
  responsibilities: string
  canDirectCommunicate: boolean
  addedAt: string
}

export type BotTeam = {
  id: string
  name: string
  projectId: string
  description: string
  leadBotId: string
  status: TeamStatus
  revision: number
  createdBy: 'owner' | 'main_bot'
  createdAt: string
  updatedAt: string
  members: BotTeamMember[]
}

function assertMemberAuthorizedForProject(db: DatabaseSync, projectId: string, botId: string) {
  if (botId === 'main') return
  const inst = one(db, 'SELECT id, adapterKey FROM instances WHERE id=?', botId)
  if (!inst) fail(`成员 Bot「${botId}」不存在`, 404)
  if (inst.adapterKey === subbotAdapterKey) {
    assertSubbotScopeAllowed(db, botId, projectId, true)
    return
  }
  const bound = one(db, 'SELECT 1 FROM project_workspaces WHERE projectId=? AND instanceId=?', projectId, botId)
  if (!bound) fail(`外接 Agent Bot「${botId}」尚未绑定到该项目工作区`, 403)
  const settings = one(db, 'SELECT enabled, allowDelegate, allowedProjects FROM bot_settings WHERE instanceId=?', botId) as any
  if (settings) {
    if (!settings.enabled) fail(`Bot「${botId}」已停用`, 409)
    if (settings.allowedProjects) {
      const allowed = JSON.parse(String(settings.allowedProjects)) as string[]
      if (!allowed.includes(projectId)) fail(`Bot「${botId}」未获准参与该项目`, 403)
    }
  }
}

function hydrateTeam(db: DatabaseSync, row: any): BotTeam {
  const members = db.prepare(`
    SELECT m.*,
      CASE WHEN m.botId='main' THEN '毛球'
           ELSE COALESCE((SELECT displayName FROM bot_settings WHERE instanceId=m.botId), i.name, m.botId) END AS botName,
      CASE WHEN m.botId='main' THEN 'main'
           WHEN i.adapterKey='subbot' THEN 'subbot'
           WHEN i.adapterKey='model-api' THEN 'api'
           ELSE 'agent' END AS botCategory
    FROM bot_team_members m
    LEFT JOIN instances i ON i.id=m.botId
    WHERE m.teamId=?
    ORDER BY (m.botId=?) DESC, m.addedAt ASC, m.botId ASC
  `).all(row.id, row.leadBotId) as any[]
  return {
    id: String(row.id),
    name: String(row.name),
    projectId: String(row.projectId),
    description: String(row.description ?? ''),
    leadBotId: String(row.leadBotId ?? 'main'),
    status: row.status as TeamStatus,
    revision: Number(row.revision ?? 1),
    createdBy: row.createdBy === 'main_bot' ? 'main_bot' : 'owner',
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    members: members.map(m => ({
      teamId: String(m.teamId),
      botId: String(m.botId),
      botName: String(m.botName),
      botCategory: m.botCategory as BotTeamMember['botCategory'],
      role: String(m.role ?? ''),
      responsibilities: String(m.responsibilities ?? ''),
      canDirectCommunicate: Boolean(m.canDirectCommunicate),
      addedAt: String(m.addedAt)
    }))
  }
}

export function getTeam(db: DatabaseSync, teamId: string): BotTeam {
  const row = must(db, 'SELECT * FROM bot_teams WHERE id=?', teamId)
  return hydrateTeam(db, row)
}

export function listTeams(db: DatabaseSync, opts: { projectId?: string; includeArchived?: boolean } = {}): BotTeam[] {
  const statuses = opts.includeArchived ? ['active', 'paused', 'archived'] : ['active', 'paused']
  const placeholders = statuses.map(() => '?').join(',')
  const params: any[] = [...statuses]
  let projectSql = ''
  if (opts.projectId) {
    projectSql = ' AND projectId=?'
    params.push(opts.projectId)
  }
  const rows = db.prepare(`
    SELECT * FROM bot_teams
    WHERE status IN (${placeholders})${projectSql}
    ORDER BY (status='active') DESC, updatedAt DESC, id
  `).all(...params) as any[]
  return rows.map(row => hydrateTeam(db, row))
}

export function createTeam(
  db: DatabaseSync,
  b: any,
  opts: { actor?: 'owner' | 'main_bot' } = {}
): BotTeam {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('小组配置须为对象')
  const projectId = required(b.projectId, 'projectId')
  must(db, 'SELECT id FROM projects WHERE id=?', projectId)
  const name = required(b.name, '小组名称').slice(0, 100)
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 2000) : ''
  const leadBotId = typeof b.leadBotId === 'string' && b.leadBotId.trim() ? b.leadBotId.trim() : 'main'
  assertMemberAuthorizedForProject(db, projectId, leadBotId)

  const rawMembers = Array.isArray(b.members) ? b.members : []
  if (rawMembers.length > 20) fail('每个小组最多包含 20 名成员')
  const memberList: { botId: string; role: string; responsibilities: string; canDirectCommunicate: boolean }[] = []
  const seen = new Set<string>()
  for (const m of rawMembers) {
    const botId = typeof m === 'string' ? m.trim() : required(m?.botId, '成员 botId')
    if (seen.has(botId)) continue
    assertMemberAuthorizedForProject(db, projectId, botId)
    seen.add(botId)
    memberList.push({
      botId,
      role: typeof m === 'object' && typeof m.role === 'string' ? m.role.trim().slice(0, 120) : '',
      responsibilities: typeof m === 'object' && typeof m.responsibilities === 'string' ? m.responsibilities.trim().slice(0, 1000) : '',
      canDirectCommunicate: typeof m === 'object' && m.canDirectCommunicate === false ? false : true
    })
  }
  if (!seen.has(leadBotId)) {
    memberList.unshift({
      botId: leadBotId,
      role: leadBotId === 'main' ? '总协调与验收' : '组长',
      responsibilities: leadBotId === 'main' ? '任务分工、监督异常处理与交付验收' : '小组任务协调',
      canDirectCommunicate: true
    })
  }

  return inTransaction(db, () => {
    const teamId = 'team-' + id().replaceAll('-', '').slice(0, 16)
    const ts = now()
    db.prepare(`
      INSERT INTO bot_teams(id, name, projectId, description, leadBotId, status, revision, createdBy, createdAt, updatedAt)
      VALUES(?,?,?,?,?,'active',1,?,?,?)
    `).run(teamId, name, projectId, description, leadBotId, opts.actor ?? 'owner', ts, ts)
    const addMember = db.prepare(`
      INSERT INTO bot_team_members(teamId, botId, role, responsibilities, canDirectCommunicate, addedAt)
      VALUES(?,?,?,?,?,?)
    `)
    for (const m of memberList) {
      addMember.run(teamId, m.botId, m.role, m.responsibilities, Number(m.canDirectCommunicate), ts)
    }
    changed(db, 'team', { teamId, projectId, action: 'created' })
    return getTeam(db, teamId)
  })
}

export function updateTeam(db: DatabaseSync, teamId: string, b: any): BotTeam {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('小组更新参数须为对象')
  return inTransaction(db, () => {
    const current = getTeam(db, teamId)
    if (b.expectedRevision !== undefined && Number(b.expectedRevision) !== current.revision) {
      throw Object.assign(new Error('小组版本已变化，请刷新后再修改'), { status: 409, current })
    }
    const name = b.name !== undefined ? required(b.name, '小组名称').slice(0, 100) : current.name
    const description = b.description !== undefined
      ? (typeof b.description === 'string' ? b.description.trim().slice(0, 2000) : fail('小组说明须为文本'))
      : current.description
    const leadBotId = b.leadBotId !== undefined ? required(b.leadBotId, 'leadBotId') : current.leadBotId
    if (leadBotId !== current.leadBotId) assertMemberAuthorizedForProject(db, current.projectId, leadBotId)
    const status: TeamStatus = b.status !== undefined
      ? (['active', 'paused', 'archived'].includes(String(b.status)) ? b.status : fail('无效的小组状态'))
      : current.status
    const ts = now()

    db.prepare(`
      UPDATE bot_teams
      SET name=?, description=?, leadBotId=?, status=?, revision=revision+1, updatedAt=?
      WHERE id=?
    `).run(name, description, leadBotId, status, ts, teamId)

    if (Array.isArray(b.members)) {
      if (b.members.length > 20) fail('每个小组最多包含 20 名成员')
      const seen = new Set<string>()
      const nextMembers: { botId: string; role: string; responsibilities: string; canDirectCommunicate: boolean }[] = []
      for (const m of b.members) {
        const botId = typeof m === 'string' ? m.trim() : required(m?.botId, '成员 botId')
        if (seen.has(botId)) continue
        assertMemberAuthorizedForProject(db, current.projectId, botId)
        seen.add(botId)
        nextMembers.push({
          botId,
          role: typeof m === 'object' && typeof m.role === 'string' ? m.role.trim().slice(0, 120) : '',
          responsibilities: typeof m === 'object' && typeof m.responsibilities === 'string' ? m.responsibilities.trim().slice(0, 1000) : '',
          canDirectCommunicate: typeof m === 'object' && m.canDirectCommunicate === false ? false : true
        })
      }
      db.prepare('DELETE FROM bot_team_members WHERE teamId=?').run(teamId)
      const ins = db.prepare(`
        INSERT INTO bot_team_members(teamId, botId, role, responsibilities, canDirectCommunicate, addedAt)
        VALUES(?,?,?,?,?,?)
      `)
      for (const m of nextMembers) {
        ins.run(teamId, m.botId, m.role, m.responsibilities, Number(m.canDirectCommunicate), ts)
      }
    }

    changed(db, 'team', { teamId, projectId: current.projectId, action: 'updated', status })
    return getTeam(db, teamId)
  })
}

export function addTeamMember(db: DatabaseSync, teamId: string, b: any): BotTeam {
  const current = getTeam(db, teamId)
  if (current.status === 'archived') fail('已归档的小组无法添加成员', 409)
  const botId = required(b.botId, 'botId')
  assertMemberAuthorizedForProject(db, current.projectId, botId)
  const role = typeof b.role === 'string' ? b.role.trim().slice(0, 120) : ''
  const responsibilities = typeof b.responsibilities === 'string' ? b.responsibilities.trim().slice(0, 1000) : ''
  const canDirect = b.canDirectCommunicate !== false
  return inTransaction(db, () => {
    const ts = now()
    db.prepare(`
      INSERT INTO bot_team_members(teamId, botId, role, responsibilities, canDirectCommunicate, addedAt)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(teamId, botId) DO UPDATE SET
        role=excluded.role,
        responsibilities=excluded.responsibilities,
        canDirectCommunicate=excluded.canDirectCommunicate
    `).run(teamId, botId, role, responsibilities, Number(canDirect), ts)
    db.prepare('UPDATE bot_teams SET revision=revision+1, updatedAt=? WHERE id=?').run(ts, teamId)
    changed(db, 'team', { teamId, projectId: current.projectId, action: 'member_updated', botId })
    return getTeam(db, teamId)
  })
}

export function removeTeamMember(db: DatabaseSync, teamId: string, botId: string): BotTeam {
  const current = getTeam(db, teamId)
  return inTransaction(db, () => {
    db.prepare('DELETE FROM bot_team_members WHERE teamId=? AND botId=?').run(teamId, botId)
    db.prepare('UPDATE bot_teams SET revision=revision+1, updatedAt=? WHERE id=?').run(now(), teamId)
    changed(db, 'team', { teamId, projectId: current.projectId, action: 'member_removed', botId })
    return getTeam(db, teamId)
  })
}

// ─── Task Dependencies (simple acyclic predecessors) ─────────────────────────

function wouldCreateCycle(db: DatabaseSync, taskId: string, dependsOnTaskId: string): boolean {
  if (taskId === dependsOnTaskId) return true
  const visited = new Set<string>()
  const queue = [dependsOnTaskId]
  while (queue.length) {
    const cur = queue.shift()!
    if (cur === taskId) return true
    if (visited.has(cur)) continue
    visited.add(cur)
    const parents = db.prepare('SELECT dependsOnTaskId FROM task_dependencies WHERE taskId=?').all(cur) as any[]
    for (const p of parents) queue.push(String(p.dependsOnTaskId))
  }
  return false
}

export function getTaskDependencies(db: DatabaseSync, taskId: string) {
  const dependsOn = db.prepare(`
    SELECT d.dependsOnTaskId AS id, t.goal, t.status, t.instanceId, d.createdAt
    FROM task_dependencies d JOIN tasks t ON t.id=d.dependsOnTaskId
    WHERE d.taskId=? ORDER BY d.createdAt ASC
  `).all(taskId)
  const dependents = db.prepare(`
    SELECT d.taskId AS id, t.goal, t.status, t.instanceId, d.createdAt
    FROM task_dependencies d JOIN tasks t ON t.id=d.taskId
    WHERE d.dependsOnTaskId=? ORDER BY d.createdAt ASC
  `).all(taskId)
  return { dependsOn, dependents }
}

export function setTaskDependencies(db: DatabaseSync, taskId: string, dependsOnTaskIds: string[]) {
  if (!Array.isArray(dependsOnTaskIds) || dependsOnTaskIds.length > 10) {
    fail('依赖任务列表最多包含 10 个前置任务')
  }
  const unique = [...new Set(dependsOnTaskIds.map(v => required(v, '前置任务 ID')))]
  const task = must(db, 'SELECT id, projectId, status FROM tasks WHERE id=?', taskId)
  const ts = now()
  let hasUnmet = false
  let failedDep: string | null = null

  return inTransaction(db, () => {
    for (const depId of unique) {
      const dep = must(db, 'SELECT id, projectId, status FROM tasks WHERE id=?', depId)
      if (dep.projectId !== task.projectId) fail('依赖任务必须属于同一项目或范围', 403)
      if (wouldCreateCycle(db, taskId, depId)) fail('检测到循环依赖，已拒绝设置', 409)
      db.prepare('INSERT OR IGNORE INTO task_dependencies(taskId, dependsOnTaskId, createdAt) VALUES(?,?,?)')
        .run(taskId, depId, ts)
      if (['failed', 'cancelled', 'blocked'].includes(String(dep.status))) failedDep = depId
      else if (!['completed', 'verified'].includes(String(dep.status))) hasUnmet = true
    }

    if (failedDep) {
      db.prepare("UPDATE tasks SET status='blocked' WHERE id=? AND status IN ('queued','waiting_dependency')").run(taskId)
      db.prepare("UPDATE runs SET status='blocked' WHERE taskId=? AND status='queued'").run(taskId)
      db.prepare("UPDATE commands SET status='held', detail=? WHERE taskId=? AND status='queued'")
        .run(`前置依赖任务 ${failedDep} 已失败或终止`, taskId)
    } else if (hasUnmet) {
      db.prepare("UPDATE tasks SET status='waiting_dependency' WHERE id=? AND status='queued'").run(taskId)
      db.prepare("UPDATE commands SET status='waiting_dep', detail='等待前置依赖任务完成' WHERE taskId=? AND kind='run' AND status='queued'")
        .run(taskId)
    }
    return { taskId, dependsOn: unique, waitingDependency: hasUnmet, blockedBy: failedDep }
  })
}

export function onTaskStatusChangedForDependencies(
  db: DatabaseSync,
  completedTaskId: string,
  newStatus: string
): { unblockedTaskIds: string[]; blockedTaskIds: string[] } {
  if (!one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_dependencies'")) {
    return { unblockedTaskIds: [], blockedTaskIds: [] }
  }
  const dependents = db.prepare(`
    SELECT t.id, t.projectId, t.teamId, t.instanceId, t.status, t.originThreadId, t.workThreadId
    FROM task_dependencies d JOIN tasks t ON t.id=d.taskId
    WHERE d.dependsOnTaskId=? AND t.status='waiting_dependency'
  `).all(completedTaskId) as any[]
  if (!dependents.length) return { unblockedTaskIds: [], blockedTaskIds: [] }

  const unblockedTaskIds: string[] = []
  const blockedTaskIds: string[] = []

  for (const depTask of dependents) {
    if (['failed', 'cancelled', 'blocked'].includes(newStatus)) {
      db.prepare("UPDATE tasks SET status='blocked' WHERE id=? AND status='waiting_dependency'").run(depTask.id)
      db.prepare("UPDATE runs SET status='blocked' WHERE taskId=? AND status='queued'").run(depTask.id)
      db.prepare("UPDATE commands SET status='held', detail=? WHERE taskId=? AND status='waiting_dep'")
        .run(`上游依赖任务 ${completedTaskId} 变为 ${newStatus}`, depTask.id)
      blockedTaskIds.push(String(depTask.id))
      recordBotMessageDirect(db, {
        projectId: depTask.projectId,
        teamId: depTask.teamId,
        taskId: depTask.id,
        senderBotId: 'system',
        senderKind: 'system',
        recipientBotId: 'main',
        kind: 'blocked',
        body: `任务「${depTask.id}」因上游依赖任务「${completedTaskId}」状态变为 ${newStatus} 而阻塞，需要毛球决定后续处理。`,
        dedupKey: `dep-block:${depTask.id}:${completedTaskId}:${newStatus}`
      })
      changed(db, 'run', { taskId: depTask.id, threadId: depTask.workThreadId, status: 'blocked' })
      continue
    }

    if (['completed', 'verified'].includes(newStatus)) {
      const remainingUnmet = Number(one(db, `
        SELECT count(*) AS n FROM task_dependencies d
        JOIN tasks up ON up.id=d.dependsOnTaskId
        WHERE d.taskId=? AND up.status NOT IN ('completed','verified')
      `, depTask.id)?.n ?? 0)
      if (remainingUnmet === 0) {
        db.prepare("UPDATE tasks SET status='queued' WHERE id=? AND status='waiting_dependency'").run(depTask.id)
        db.prepare("UPDATE commands SET status='queued', detail=NULL WHERE taskId=? AND status='waiting_dep'").run(depTask.id)
        unblockedTaskIds.push(String(depTask.id))
        recordBotMessageDirect(db, {
          projectId: depTask.projectId,
          teamId: depTask.teamId,
          taskId: depTask.id,
          senderBotId: 'system',
          senderKind: 'system',
          recipientBotId: String(depTask.instanceId),
          kind: 'assign',
          body: `前置依赖任务「${completedTaskId}」已完成，任务「${depTask.id}」已解除等待并进入执行队列。`,
          dedupKey: `dep-unblock:${depTask.id}:${completedTaskId}`
        })
        changed(db, 'run', { taskId: depTask.id, threadId: depTask.workThreadId, status: 'queued' })
      }
    }
  }

  return { unblockedTaskIds, blockedTaskIds }
}

// ─── Structured Bot-to-Bot / Team Messaging ──────────────────────────────────

function recordBotMessageDirect(
  db: DatabaseSync,
  msg: {
    projectId?: string | null
    teamId?: string | null
    taskId?: string | null
    runId?: string | null
    senderBotId: string
    senderKind: 'owner' | 'main_bot' | 'subbot' | 'work_bot' | 'system'
    recipientBotId: string
    kind: BotMessageKind
    body: string
    refs?: unknown[]
    replyTo?: string | null
    dedupKey?: string | null
    depth?: number
  }
) {
  if (msg.dedupKey) {
    const existing = one(db, 'SELECT * FROM bot_messages WHERE dedupKey=?', msg.dedupKey)
    if (existing) return hydrateBotMessage(existing)
  }
  const mid = 'bmsg-' + id().replaceAll('-', '').slice(0, 16)
  const ts = now()
  db.prepare(`
    INSERT INTO bot_messages(
      id, projectId, teamId, taskId, runId, senderBotId, senderKind, recipientBotId,
      kind, body, refsJson, replyTo, dedupKey, depth, status, createdAt
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'delivered',?)
  `).run(
    mid,
    msg.projectId ?? null,
    msg.teamId ?? null,
    msg.taskId ?? null,
    msg.runId ?? null,
    msg.senderBotId,
    msg.senderKind,
    msg.recipientBotId,
    msg.kind,
    msg.body.slice(0, 6000),
    JSON.stringify(msg.refs ?? []),
    msg.replyTo ?? null,
    msg.dedupKey ?? null,
    msg.depth ?? 0,
    ts
  )
  changed(db, 'bot_message', {
    messageId: mid,
    projectId: msg.projectId ?? null,
    teamId: msg.teamId ?? null,
    taskId: msg.taskId ?? null,
    senderBotId: msg.senderBotId,
    recipientBotId: msg.recipientBotId,
    kind: msg.kind
  })
  return hydrateBotMessage(must(db, 'SELECT * FROM bot_messages WHERE id=?', mid))
}

function hydrateBotMessage(row: any) {
  let refs: unknown[] = []
  try { refs = JSON.parse(String(row.refsJson || '[]')) } catch {}
  return {
    id: String(row.id),
    projectId: row.projectId == null ? null : String(row.projectId),
    teamId: row.teamId == null ? null : String(row.teamId),
    taskId: row.taskId == null ? null : String(row.taskId),
    runId: row.runId == null ? null : String(row.runId),
    senderBotId: String(row.senderBotId),
    senderKind: String(row.senderKind),
    recipientBotId: String(row.recipientBotId),
    kind: row.kind as BotMessageKind,
    body: String(row.body),
    refs,
    replyTo: row.replyTo == null ? null : String(row.replyTo),
    dedupKey: row.dedupKey == null ? null : String(row.dedupKey),
    depth: Number(row.depth ?? 0),
    status: String(row.status),
    createdAt: String(row.createdAt)
  }
}

export function canBotsCommunicate(
  db: DatabaseSync,
  sender: { id: string; kind: 'owner' | 'main_bot' | 'subbot' | 'work_bot' | 'system' },
  recipientBotId: string,
  projectId: string | null,
  teamId: string | null
): { allowed: boolean; reason?: string; resolvedTeamId?: string | null } {
  if (sender.id === recipientBotId) {
    return { allowed: false, reason: '不能向自己发送 Bot 间通信消息' }
  }
  if (recipientBotId !== 'main') {
    const targetInst = one(db, 'SELECT id, adapterKey FROM instances WHERE id=?', recipientBotId)
    if (!targetInst) return { allowed: false, reason: `目标 Bot「${recipientBotId}」不存在` }
    if (targetInst.adapterKey === subbotAdapterKey) {
      const sub = one(db, 'SELECT lifecycleState, projectIdsJson, personalScope FROM subbots WHERE id=?', recipientBotId) as any
      if (!sub || sub.lifecycleState !== 'active') return { allowed: false, reason: '目标小毛球已暂停、归档或删除' }
      if (projectId) {
        const pids = JSON.parse(String(sub.projectIdsJson || '[]')) as string[]
        if (!pids.includes(projectId)) return { allowed: false, reason: '目标小毛球未获准访问该项目' }
      } else if (!sub.personalScope) {
        return { allowed: false, reason: '目标小毛球未获准在个人范围运行' }
      }
    }
  }

  if (sender.kind === 'owner' || sender.kind === 'main_bot' || sender.kind === 'system') {
    return { allowed: true, resolvedTeamId: teamId }
  }

  // Subbot or WorkBot messaging Main Bot is always permitted within their authorized scope
  if (recipientBotId === 'main') {
    return { allowed: true, resolvedTeamId: teamId }
  }

  // Peer-to-peer communication requires shared active team membership in the same project
  if (!projectId) {
    return { allowed: false, reason: 'Bot 间直接协作通信必须在明确项目的小组范围内进行' }
  }
  const sharedTeam = teamId
    ? one(db, `
        SELECT t.id FROM bot_teams t
        JOIN bot_team_members m1 ON m1.teamId=t.id AND m1.botId=? AND m1.canDirectCommunicate=1
        JOIN bot_team_members m2 ON m2.teamId=t.id AND m2.botId=? AND m2.canDirectCommunicate=1
        WHERE t.id=? AND t.projectId=? AND t.status='active'
      `, sender.id, recipientBotId, teamId, projectId)
    : one(db, `
        SELECT t.id FROM bot_teams t
        JOIN bot_team_members m1 ON m1.teamId=t.id AND m1.botId=? AND m1.canDirectCommunicate=1
        JOIN bot_team_members m2 ON m2.teamId=t.id AND m2.botId=? AND m2.canDirectCommunicate=1
        WHERE t.projectId=? AND t.status='active'
        ORDER BY t.updatedAt DESC LIMIT 1
      `, sender.id, recipientBotId, projectId)

  if (!sharedTeam) {
    return { allowed: false, reason: '发件与收件 Bot 不在同一活跃项目小组内或未开启组内直通权限' }
  }
  return { allowed: true, resolvedTeamId: String(sharedTeam.id) }
}

export function sendBotMessage(
  db: DatabaseSync,
  b: any,
  sender: { id: string; kind: 'owner' | 'main_bot' | 'subbot' | 'work_bot' | 'system' },
  opts: {
    onWakeSubbot?: (recipientSubbotId: string, msg: ReturnType<typeof hydrateBotMessage>) => void
  } = {}
) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('通信消息参数须为对象')
  const recipientBotId = required(b.recipientBotId, 'recipientBotId')
  const kind = required(b.kind, 'kind') as BotMessageKind
  if (!validMessageKinds.has(kind)) fail('不支持的 Bot 通信类型：' + kind)
  const body = required(b.body ?? b.text, 'body').slice(0, 6000)
  const projectId = b.projectId == null || b.projectId === '' ? null : required(b.projectId, 'projectId')
  const teamId = b.teamId == null || b.teamId === '' ? null : required(b.teamId, 'teamId')
  const taskId = b.taskId == null || b.taskId === '' ? null : required(b.taskId, 'taskId')
  const runId = b.runId == null || b.runId === '' ? null : required(b.runId, 'runId')
  const replyTo = b.replyTo == null || b.replyTo === '' ? null : required(b.replyTo, 'replyTo')
  const dedupKey = b.dedupKey == null || b.dedupKey === '' ? null : required(b.dedupKey, 'dedupKey').slice(0, 160)
  const refs = Array.isArray(b.refs) ? b.refs.slice(0, 15) : []

  if (taskId) {
    const task = must(db, 'SELECT id, projectId FROM tasks WHERE id=?', taskId)
    if (projectId && task.projectId !== projectId) fail('消息任务与项目范围不匹配', 403)
  }

  const check = canBotsCommunicate(db, sender, recipientBotId, projectId, teamId)
  if (!check.allowed) fail(check.reason || '无权向该 Bot 发送通信消息', 403)

  if (dedupKey) {
    const existing = one(db, 'SELECT * FROM bot_messages WHERE dedupKey=?', dedupKey)
    if (existing) return { message: hydrateBotMessage(existing), deduplicated: true, wokeRecipient: false }
  }

  let depth = 0
  if (replyTo) {
    const parent = must(db, 'SELECT id, depth, projectId FROM bot_messages WHERE id=?', replyTo)
    if (parent.projectId !== projectId) fail('回复的消息不属于同一项目范围', 403)
    depth = Number(parent.depth ?? 0) + 1
    if (depth > maxMessageDepth) {
      // Prevent runaway ping-pong loops; escalate to main bot
      if (recipientBotId !== 'main') {
        recordBotMessageDirect(db, {
          projectId,
          teamId: check.resolvedTeamId ?? teamId,
          taskId,
          senderBotId: 'system',
          senderKind: 'system',
          recipientBotId: 'main',
          kind: 'supervision',
          body: `Bot「${sender.id}」与「${recipientBotId}」之间的往复通信已达深度上限（${maxMessageDepth} 跳），已停止自动唤醒，请毛球介入协调。`,
          replyTo
        })
      }
      fail(`Bot 间通信深度超过上限（${maxMessageDepth} 跳），已阻止继续往复唤醒`, 409)
    }
  }

  // Frequency guard: avoid rapid ping-pong loops between the same pair
  const recentWindow = new Date(Date.now() - 60_000).toISOString()
  const recentCount = Number(one(db, `
    SELECT count(*) AS n FROM bot_messages
    WHERE ((senderBotId=? AND recipientBotId=?) OR (senderBotId=? AND recipientBotId=?))
      AND createdAt >= ?
  `, sender.id, recipientBotId, recipientBotId, sender.id, recentWindow)?.n ?? 0)
  const rateLimited = sender.kind === 'subbot' && recentCount >= 10

  const created = recordBotMessageDirect(db, {
    projectId,
    teamId: check.resolvedTeamId ?? teamId,
    taskId,
    runId,
    senderBotId: sender.id,
    senderKind: sender.kind,
    recipientBotId,
    kind,
    body,
    refs,
    replyTo,
    dedupKey,
    depth
  })

  let wokeRecipient = false
  if (
    !rateLimited &&
    b.wakeRecipient !== false &&
    wakeKinds.has(kind) &&
    recipientBotId !== 'main' &&
    isSubbotId(db, recipientBotId) &&
    opts.onWakeSubbot
  ) {
    opts.onWakeSubbot(recipientBotId, created)
    wokeRecipient = true
  }

  // Escalate critical events to main bot supervision log if sent between peers
  if (['blocked', 'user_override'].includes(kind) && recipientBotId !== 'main') {
    recordBotMessageDirect(db, {
      projectId,
      teamId: check.resolvedTeamId ?? teamId,
      taskId,
      runId,
      senderBotId: sender.id,
      senderKind: sender.kind,
      recipientBotId: 'main',
      kind: 'supervision',
      body: `[${kind}] ${sender.id} -> ${recipientBotId}: ${body.slice(0, 800)}`,
      replyTo: created.id,
      depth
    })
  }

  return { message: created, deduplicated: false, wokeRecipient, rateLimited }
}

export function listBotMessages(
  db: DatabaseSync,
  filter: { projectId?: string | null; teamId?: string | null; taskId?: string | null; botId?: string | null; limit?: number } = {}
) {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 60))
  const clauses: string[] = ['1=1']
  const params: any[] = []
  if (filter.projectId) { clauses.push('projectId=?'); params.push(filter.projectId) }
  if (filter.teamId) { clauses.push('teamId=?'); params.push(filter.teamId) }
  if (filter.taskId) { clauses.push('taskId=?'); params.push(filter.taskId) }
  if (filter.botId) { clauses.push('(senderBotId=? OR recipientBotId=?)'); params.push(filter.botId, filter.botId) }
  params.push(limit)
  const rows = db.prepare(`
    SELECT * FROM bot_messages
    WHERE ${clauses.join(' AND ')}
    ORDER BY createdAt DESC, rowid DESC
    LIMIT ?
  `).all(...params) as any[]
  return rows.reverse().map(hydrateBotMessage)
}

export function recordUserOverrideNotice(
  db: DatabaseSync,
  opts: { subbotId: string; projectId: string | null; taskId?: string | null; threadId: string; userMessageId: string; text: string }
) {
  const dedupKey = `user-override:${opts.userMessageId}`
  const msg = recordBotMessageDirect(db, {
    projectId: opts.projectId,
    taskId: opts.taskId ?? null,
    senderBotId: 'owner',
    senderKind: 'owner',
    recipientBotId: 'main',
    kind: 'user_override',
    body: `用户直接向小毛球「${opts.subbotId}」发出指令（话题 ${opts.threadId}）：${opts.text.slice(0, 600)}`,
    dedupKey
  })
  if (opts.taskId) {
    const task = one(db, 'SELECT supervisionState FROM tasks WHERE id=?', opts.taskId)
    let sup: any = {}
    try { sup = task?.supervisionState ? JSON.parse(String(task.supervisionState)) : {} } catch {}
    sup.userOverride = { messageId: opts.userMessageId, at: now(), text: opts.text.slice(0, 500) }
    db.prepare('UPDATE tasks SET supervisionState=? WHERE id=?').run(JSON.stringify(sup), opts.taskId)
  }
  return msg
}

export function supervisionOverview(db: DatabaseSync, projectId: string | null = null) {
  const taskRows = db.prepare(`
    SELECT t.id, t.goal, t.instanceId, t.projectId, t.teamId, t.status, t.specSnapshot, t.supervisionState, t.workThreadId, t.createdAt,
      (SELECT r.status FROM runs r WHERE r.taskId=t.id ORDER BY r.rowid DESC LIMIT 1) AS runStatus,
      (SELECT r.id FROM runs r WHERE r.taskId=t.id ORDER BY r.rowid DESC LIMIT 1) AS runId
    FROM tasks t
    WHERE (? IS NULL OR t.projectId=?)
    ORDER BY t.rowid DESC LIMIT 80
  `).all(projectId, projectId) as any[]

  const latestSpecDigests = new Map<string, string>()
  const getDigest = (pid: string) => {
    if (!latestSpecDigests.has(pid)) latestSpecDigests.set(pid, authoritativeProjectSpecs(db, pid).versionDigest)
    return latestSpecDigests.get(pid)!
  }

  const tasks = taskRows.map(r => {
    let specSnapshot: any = null
    let supervisionState: any = null
    try { specSnapshot = r.specSnapshot ? JSON.parse(String(r.specSnapshot)) : null } catch {}
    try { supervisionState = r.supervisionState ? JSON.parse(String(r.supervisionState)) : null } catch {}
    const specOutdated = Boolean(
      r.projectId && specSnapshot?.versionDigest && specSnapshot.versionDigest !== getDigest(String(r.projectId))
    )
    const deps = getTaskDependencies(db, String(r.id))
    return {
      id: String(r.id),
      goal: String(r.goal),
      instanceId: String(r.instanceId),
      projectId: r.projectId == null ? null : String(r.projectId),
      teamId: r.teamId == null ? null : String(r.teamId),
      status: String(r.status),
      runId: r.runId == null ? null : String(r.runId),
      runStatus: r.runStatus == null ? null : String(r.runStatus),
      workThreadId: String(r.workThreadId),
      specOutdated,
      supervisionState,
      dependsOn: deps.dependsOn,
      dependents: deps.dependents,
      createdAt: String(r.createdAt)
    }
  })

  const alerts = listBotMessages(db, { projectId, limit: 30 }).filter(m =>
    ['blocked', 'delivery', 'user_override', 'supervision', 'question'].includes(m.kind)
  )

  const counts = {
    total: tasks.length,
    running: tasks.filter(t => ['running', 'queued'].includes(t.status)).length,
    waitingDependency: tasks.filter(t => t.status === 'waiting_dependency').length,
    blocked: tasks.filter(t => t.status === 'blocked').length,
    awaitingReview: tasks.filter(t => ['awaiting_review', 'partial'].includes(t.status)).length,
    uncertain: tasks.filter(t => t.status === 'uncertain' || t.runStatus === 'uncertain').length,
    completed: tasks.filter(t => ['completed', 'verified'].includes(t.status)).length,
    failed: tasks.filter(t => t.status === 'failed').length,
    specOutdated: tasks.filter(t => t.specOutdated).length
  }

  const teams = listTeams(db, { projectId: projectId ?? undefined })
  return { projectId, counts, teams, tasks, alerts }
}
