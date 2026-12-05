import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, unpack } from '../db/index.ts'
import { control, delegate, getThread, reviewDelivery } from '../tasks/index.ts'
import { pauseGoal, resumeGoal, stopGoal } from '../goals/index.ts'
import { checkDelivery } from '../chat/delivery.ts'
import { chatPolicy } from '../chat/tools/shared.ts'
import { modelSettings } from '../chat/model-settings.ts'
import type { PluginHost } from '../plugins/host.ts'
import { chooseModelHubRoute, recordHubVerifiedRun, reserveHubRun } from './model-hub.ts'
import { body, instant, option, str, strings, whole } from './inputs.ts'
import { calculationCriterion, canAutoVerify, evaluateWorkAcceptance, parseWorkAcceptanceChecks, workEvidenceBlocker,
  workAcceptanceScope, type WorkAcceptanceCheck } from './acceptance.ts'

type Step = { id: string, title: string, dependsOn: string[], executor: string, acceptance: string,
  state: 'todo' | 'doing' | 'verified' | 'cancelled', evidence: string }
type Plan = { title: string, objective: string, notes: string, next: string, steps: Step[], criteria: string[],
  dependsOn: string[], kind: 'task' | 'memo' | 'idea', complexity: 'routine' | 'complex' | 'critical',
  taskType: string, capabilities: string[], constraints: string[], instanceId: string,
  routeId: string, maxCalls: number, contextTokens: number, allowPaid: boolean,
  requiredTools?: string[],
  acceptanceChecks: WorkAcceptanceCheck[],
  automation?: { instances: string[] | null, verify: boolean, archive?: boolean, recover?: boolean, lastRecoveryEvidence?: string } }
type Item = {
  id: string, projectId: string | null, originThreadId: string, taskId: string | null, goalId: string | null,
  disposition: 'open' | 'paused' | 'archived' | 'cancelled', authorized: number, revision: number, priority: number,
  details: Plan, waitReason: string | null, notBefore: string | null, updatedAt: string
}

function getItem(db: DatabaseSync, projectId: string | null, key: string): Item {
  return unpack(must(db, 'SELECT * FROM workboard_items WHERE id=? AND projectId IS ?', key, projectId), ['details'])
}

function validateDeps(graph: Map<string, string[]>, root: string) {
  const visiting = new Set<string>(), visited = new Set<string>()
  function visit(key: string) {
    if (visited.has(key)) return
    if (visiting.has(key)) fail('依赖存在循环', 409)
    const dependencies = graph.get(key)
    if (!dependencies) fail('依赖不存在或不在同一范围', 403)
    visiting.add(key)
    for (const dep of dependencies) visit(dep)
    visiting.delete(key)
    visited.add(key)
  }
  visit(root)
}

const optional = (value: unknown, caption: string, max = 1600) => value == null || value === '' ? '' : str(value, caption, max)
function parsePlan(input: Record<string, any>, owner: boolean, old?: Plan): Plan {
  const d = { ...old, ...input }
  const criteria = strings(d.criteria, '验收条件')
  if (d.steps !== undefined && (!Array.isArray(d.steps) || d.steps.length > 30)) fail('步骤须为有效列表')
  const steps: Step[] = (d.steps ?? []).map((raw: unknown) => {
    const s = body(raw, '步骤')
    const { id: key = id(), state = 'todo' } = s
    const evidence = optional(s.evidence, '步骤依据', 900)
    const prior = old?.steps.find(x => x.id === key)
    const stepState = option(state, ['todo', 'doing', 'verified', 'cancelled'], '步骤状态')
    if (stepState === 'verified' && (!evidence || !owner && (prior?.state !== state || prior?.evidence !== evidence)))
      fail('标记步骤已核对须由用户提供真实依据', 403)
    if (stepState === 'cancelled' && !evidence) fail('取消步骤须填写原因')
    return { id: str(key, '步骤 ID', 100), title: str(s.title, '步骤标题', 180),
      dependsOn: strings(s.dependsOn, '步骤依赖'), executor: optional(s.executor, '执行者', 120),
      acceptance: optional(s.acceptance, '步骤验收条件', 450), state: stepState, evidence }
  })
  const graph = new Map(steps.map(s => [s.id, s.dependsOn]))
  if (graph.size !== steps.length) fail('步骤 ID 重复')
  for (const s of steps) validateDeps(graph, s.id)
  return {
    title: str(d.title, '事项标题', 200), objective: optional(d.objective, '执行目标', 3800),
    notes: optional(d.notes, '备注'), next: optional(d.next, '下一步', 750), steps,
    criteria, acceptanceChecks: parseWorkAcceptanceChecks(d.acceptanceChecks, criteria), dependsOn: strings(d.dependsOn, '事项依赖'),
    kind: option(d.kind ?? 'task', ['task', 'memo', 'idea'], '事项类型'),
    complexity: option(d.complexity ?? 'routine', ['routine', 'complex', 'critical'], '任务复杂度'),
    taskType: optional(d.taskType, '任务类型', 60), capabilities: strings(d.capabilities, '所需能力', 12, 70),
    requiredTools: strings(d.requiredTools, '必要工具', 30, 120),
    constraints: strings(d.constraints, '执行限制'), instanceId: optional(d.instanceId, '指定执行者', 160),
    routeId: optional(d.routeId, '指定资源组合', 160),
    maxCalls: whole(d.maxCalls ?? 8, '任务调用预算', 1, 1000),
    contextTokens: whole(d.contextTokens ?? 0, '任务上下文需求', 0, 2_000_000),
    allowPaid: owner ? d.allowPaid === true : old?.allowPaid === true
  }
}

function preservesAuthorization(old: Plan, next: Plan) {
  if (next.allowPaid && !old.allowPaid || next.maxCalls > old.maxCalls) return false
  const execution = (d: Plan) => [d.objective, d.next, d.criteria, d.dependsOn, d.kind, d.complexity, d.taskType,
    d.capabilities, d.requiredTools ?? [], d.constraints, d.instanceId, d.routeId, d.contextTokens, d.acceptanceChecks ?? [],
    d.steps.map(s => [s.id, s.title, s.dependsOn, s.executor, s.acceptance, s.state === 'cancelled'])]
  return JSON.stringify(execution(old)) === JSON.stringify(execution(next))
}

function taskSummary(db: DatabaseSync, item: Item) {
  const task = item.taskId && one(db, 'SELECT id,status,instanceId,workThreadId FROM tasks WHERE id=? AND projectId IS ?', item.taskId, item.projectId)
  const goal = item.goalId && one(db, 'SELECT id,status,executorBotId,workThreadId FROM goals WHERE id=? AND projectId IS ?', item.goalId, item.projectId)
  const run = task && one(db, 'SELECT id,status,createdAt,nativeRunId,instanceId FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1', item.taskId)
  const linked = task || goal || null
  const active = run && ['queued', 'running', 'waiting_input', 'dispatching', 'cancelling', 'uncertain'].includes(String(run.status))
  const display = item.disposition === 'cancelled' && active ? run.status :
    item.disposition === 'paused' && active ? 'pausing' : item.disposition !== 'open' ? item.disposition : linked?.status ??
    (item.waitReason || item.notBefore && Date.parse(item.notBefore) > Date.now() ? 'waiting' : 'todo')
  return {
    ...item, state: display, task: task || null, goal: goal || null, run: run || null,
    progress: { verified: item.details.steps.filter(s => s.state === 'verified').length,
      total: item.details.steps.filter(s => s.state !== 'cancelled').length },
    nextStep: item.details.steps.find(s => (s.state === 'todo' || s.state === 'doing') &&
      s.dependsOn.every(dep => item.details.steps.some(x => x.id === dep && (x.state === 'verified' || x.state === 'cancelled')))) ?? null
  }
}

function receipt(db: DatabaseSync, item: Item) {
  const context = taskSummary(db, item)
  const logs = context.run && context.task ? db.prepare(`SELECT id,kind,substr(text,1,1500) AS text,createdAt
    FROM messages WHERE taskId=? AND threadId=? AND json_extract(data,'$.runId')=?
    AND kind IN ('artifact','review','recovery','task_update','message','tool') ORDER BY rowid DESC LIMIT 18`)
    .all(item.taskId, context.task.workThreadId, context.run.id) : []
  return { ...context, receipts: logs, edits: db.prepare(`SELECT revision,actor,reason,createdAt,details FROM workboard_edits
    WHERE itemId=? ORDER BY revision DESC LIMIT 30`).all(item.id).map(r => unpack(r, ['details'])) }
}

function recordEdit(db: DatabaseSync, item: Item, actor: string, reason: string) {
  db.prepare('INSERT INTO workboard_edits VALUES(?,?,?,?,?,?)')
    .run(item.id, item.revision, actor, reason, JSON.stringify({
      ...item.details, priority: item.priority, notBefore: item.notBefore,
      authorized: Boolean(item.authorized), disposition: item.disposition, taskId: item.taskId, goalId: item.goalId
    }), item.updatedAt)
  changed(db, 'workboard', { itemId: item.id, projectId: item.projectId })
}

function links(db: DatabaseSync, projectId: string | null, taskId: unknown, goalId: unknown) {
  if (taskId && goalId) fail('请选择任务或目标作为主关联')
  if (taskId && !one(db, 'SELECT 1 FROM tasks WHERE id=? AND projectId IS ?', str(taskId, '任务 ID'), projectId))
    fail('任务不在本范围', 403)
  if (goalId && !one(db, 'SELECT 1 FROM goals WHERE id=? AND projectId IS ?', str(goalId, '目标 ID'), projectId))
    fail('目标不在本范围', 403)
  return { taskId: taskId ? String(taskId) : null, goalId: goalId ? String(goalId) : null }
}

function dispatch(db: DatabaseSync, dir: string, plugins: PluginHost, item: Item, at: number, manual?: string, allowedInstances?: ReadonlySet<string>) {
  const d = item.details
  if (!chatPolicy(dir).task) return { reason: '当前授权策略已关闭任务派发' }
  if (item.taskId || item.goalId || item.disposition !== 'open' || d.kind !== 'task') return { reason: '事项已关联运行或未开放派发' }
  if (!d.objective || !d.criteria.length) return { reason: '等待确认执行目标和验收条件' }
  if (item.notBefore && Date.parse(item.notBefore) > at) return { reason: '尚未到检查时间' }
  for (const dep of d.dependsOn) {
    const predecessor = taskSummary(db, getItem(db, item.projectId, dep))
    if ((predecessor.task || predecessor.goal)?.status !== 'completed') return { reason: '等待前置事项通过验收 · ' + predecessor.details.title }
  }
  const registered = manual && one(db, `SELECT 1 FROM model_hub_routes WHERE projectId IS ?
    AND json_extract(details,'$.instanceId')=? LIMIT 1`, item.projectId, manual)
  const managed = plugins.hasFeature('model-hub') && (!manual || registered)
    ? chooseModelHubRoute(db, dir, { ...d, projectId: item.projectId, routeId: d.routeId || undefined,
      instanceId: manual || d.instanceId || undefined, allowedInstances }, at, plugins) : null
  const candidate = managed?.selected
  if ((!manual || managed) && !candidate) return { reason: !managed ? '等待模型资源中心启用，亦可由用户手动派发' :
    managed.excluded.length ? managed.excluded.map(x => x.name + ' · ' + x.reason).join('；').slice(0, 750) : '当前范围暂无合适的工作资源' }
  if (manual === 'main') fail('请选择已授权的独立工作执行者')
  if (manual && !candidate) {
    const worker = must(db, `SELECT i.adapterKey,i.profileId,s.modelMode,s.modelId FROM instances i
      LEFT JOIN subbots s ON s.id=i.id WHERE i.id=?`, manual)
    const activeId = modelSettings(dir).activeId
    if (worker.adapterKey === 'subbot' && (worker.modelMode !== 'explicit' || worker.modelId === activeId) ||
        worker.adapterKey === 'model-api' && worker.profileId === activeId)
      fail('执行者继承或使用当前主聊模型，请先绑定独立的工作模型', 409)
  }
  const source = getThread(db, item.originThreadId)
  if (source.projectId !== item.projectId || source.instanceId !== 'main' || source.state === 'deleted')
    return { reason: '原始主聊会话已不可用' }
  const plan = d.steps.filter(s => s.state !== 'cancelled' && s.state !== 'verified')
    .map(s => [s.title, s.acceptance ? '验收 ' + s.acceptance : ''].filter(Boolean).join(' · ')).slice(0, 12)
  const result = delegate(db, dir, {
    ...candidate?.params, instanceId: manual ?? candidate!.route.details.instanceId, originThreadId: item.originThreadId,
    projectId: item.projectId, goal: d.objective, doneWhen: d.criteria, constraints: [
      ...d.constraints, ...(candidate?.route.details.restrictions ? [candidate.route.details.restrictions] : []),
      ...(d.acceptanceChecks?.length ? ['客观验收规则（须产生实际工具、文件或原生命令回执） · ' + JSON.stringify(d.acceptanceChecks)] : []),
      ...(d.next ? ['下一步 · ' + d.next] : []), ...(plan.length ? ['剩余计划 · ' + plan.join('；').slice(0, 2500)] : [])
    ], priority: item.priority, coordination: 'off', routeReason: candidate?.reason ?? '用户手动选择',
  })
  if (candidate) reserveHubRun(db, result.runId, candidate, at, !manual && item.authorized === 1)
  db.prepare('UPDATE workboard_items SET taskId=?,waitReason=NULL,revision=revision+1,updatedAt=? WHERE id=?')
    .run(result.taskId, now(), item.id)
  const next = getItem(db, item.projectId, item.id)
  recordEdit(db, next, manual ? 'owner' : 'host', candidate?.reason ?? '用户手动选择工作执行者')
  return { result, item: taskSummary(db, next) }
}

function continueWork(db: DatabaseSync, dir: string, plugins: PluginHost, item: Item, input: Record<string, any>, automatic = false) {
  if (!chatPolicy(dir).task || !item.taskId || item.disposition !== 'open') fail('此事项当前无法续接', 409)
  const task = must(db, 'SELECT id,status,instanceId,workThreadId FROM tasks WHERE id=? AND projectId IS ?', item.taskId, item.projectId)
  const previous = must(db, `SELECT r.id,r.status,m.routeId,m.binding FROM runs r
    LEFT JOIN model_hub_runs m ON m.runId=r.id WHERE r.taskId=? AND r.threadId=? ORDER BY r.rowid DESC LIMIT 1`,
    task.id, task.workThreadId)
  if (input.runId !== previous.id) fail('原任务运行已变化，请刷新', 409)
  if (!['failed', 'cancelled', 'partial'].includes(String(task.status))) fail('请先核对失败、部分通过或已取消的原运行', 409)
  if (previous.status === 'uncertain') fail('任务送达待核对，不能重复运行', 409)
  const at = Date.now()
  const origin = getThread(db, item.originThreadId)
  if (origin.instanceId !== 'main' || origin.projectId !== item.projectId || origin.state === 'deleted')
    fail('原始主聊会话已不可用', 409)
  const goal = str(input.reason, '本次续接应补做的工作', 1900)
  let selected: ReturnType<typeof chooseModelHubRoute>['selected'] = null
  if (previous.routeId) {
    if (!plugins.hasFeature('model-hub')) fail('请先启用模型资源中心', 409)
    const consumed = Number(must(db, `SELECT count(*) AS n FROM model_hub_calls c JOIN runs r ON r.id=c.runId WHERE r.taskId=?`, task.id).n)
    const remaining = item.details.maxCalls - consumed
    if (automatic && remaining <= 0) fail('本任务已用尽授权调用预算，等待调整资源或预算', 409)
    const choice = chooseModelHubRoute(db, dir, { ...item.details, ...(automatic ? { maxCalls: remaining } : {}),
      projectId: item.projectId, routeId: String(previous.routeId), instanceId: String(task.instanceId), previousRunId: String(previous.id),
      ...(automatic && item.details.automation?.instances ? { allowedInstances: new Set(item.details.automation.instances) } : {}) }, at, plugins)
    selected = choice.selected
    if (!selected) fail(choice.excluded[0]?.reason ?? '原工作组合不可用', 409)
    if (selected.binding !== previous.binding) fail('原工作会话的模型绑定已变化，请先核对现场', 409)
  } else return { reason: '请在原工作会话中续接手动派发的任务' }
  const result = delegate(db, dir, { ...selected.params, originThreadId: item.originThreadId, projectId: item.projectId,
    instanceId: task.instanceId, taskId: task.id, goal, coordination: 'off', routeReason: selected.reason })
  reserveHubRun(db, result.runId, selected, at, automatic)
  db.prepare('UPDATE workboard_items SET waitReason=NULL,revision=revision+1,updatedAt=? WHERE id=?').run(now(), item.id)
  const next = getItem(db, item.projectId, item.id)
  recordEdit(db, next, automatic ? 'host' : 'owner', '续接原工作会话 · ' + goal)
  return { result, item: taskSummary(db, next) }
}

export function workboardAction(db: DatabaseSync, dir: string, plugins: PluginHost | undefined, threadId: string,
  input: Record<string, any>, actor: 'owner' | 'main', allowed?: ReadonlySet<string>) {
  if (!plugins?.hasFeature('workboard')) fail('请在插件管理中启用任务与计划中心', 409)
  const thread = getThread(db, threadId)
  if (thread.instanceId !== 'main' || thread.state === 'deleted') fail('请选择有效的主聊会话', 403)
  const projectId: string | null = thread.projectId ?? null
  if (input.action === 'list') return { items: db.prepare(`SELECT * FROM workboard_items WHERE projectId IS ?
    AND (? OR disposition<>'archived') ORDER BY priority DESC,updatedAt DESC LIMIT 150`).all(projectId, Number(input.includeArchived === true))
    .map(r => taskSummary(db, unpack(r, ['details']))) }
  const existing = input.id ? getItem(db, projectId, str(input.id, '事项 ID')) : null
  if (input.action === 'get') {
    if (!existing) fail('请选择事项')
    return receipt(db, existing)
  }
  return inTransaction(db, () => {
    if (existing && input.expectedRevision !== existing.revision) fail('计划已更新，请刷新后重试', 409)
    if (input.action === 'dispatch') {
      if (!existing) fail('请选择事项')
      const manual = optional(input.instanceId, '执行者 ID', 160)
      if (actor === 'main' && (manual && !allowed?.has(manual) || !manual && existing.details.instanceId && !allowed?.has(existing.details.instanceId)))
        fail('执行者不在当前授权范围', 403)
      return dispatch(db, dir, plugins, existing, Date.now(), manual || undefined, actor === 'main' ? allowed ?? new Set() : allowed)
    }
    if (input.action === 'continue') {
      if (!existing || actor !== 'owner') fail('须由用户核对并续接原运行', 403)
      return continueWork(db, dir, plugins, existing, input)
    }
    if (input.action === 'review') {
      if (actor !== 'owner' || !existing?.taskId) fail('须由用户审核实际任务', 403)
      const result = reviewDelivery(db, existing.taskId, input.details)
      return { result, item: taskSummary(db, existing) }
    }
    if (input.action === 'check') {
      if (!existing?.taskId) fail('请选择已派发的事项')
      const task = unpack(must(db, 'SELECT * FROM tasks WHERE id=?', existing.taskId), ['brief'])
      const result = must(db, 'SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1', task.id)
      return checkDelivery(db, dir, task, result.id, [])
    }
    if (!['create', 'update', 'pause', 'resume', 'cancel', 'archive', 'authorize', 'revoke'].includes(input.action))
      fail('未知任务板操作')
    if (!existing && input.action !== 'create') fail('请选择事项')
    if (existing && input.action === 'create') fail('事项已存在')
    const details = parsePlan(body(input.details ?? {}, '计划'), actor === 'owner', existing?.details)
    const key = existing?.id ?? id()
    const graph = new Map<string, string[]>(db.prepare('SELECT id,details FROM workboard_items WHERE projectId IS ?').all(projectId)
      .map(r => [String(r.id), JSON.parse(String(r.details)).dependsOn]))
    graph.set(key, details.dependsOn)
    validateDeps(graph, key)
    const related = links(db, projectId, input.taskId ?? existing?.taskId, input.goalId ?? existing?.goalId)
    if (existing && (existing.taskId && existing.taskId !== related.taskId || existing.goalId && existing.goalId !== related.goalId))
      fail('事项已绑定原执行现场，无法用其他运行覆盖', 409)
    if ((related.taskId || related.goalId) && one(db, `SELECT id FROM workboard_items WHERE id<>? AND
       (taskId=? OR goalId=?)`, key, related.taskId, related.goalId)) fail('此运行已关联另一事项', 409)
    const disposition = ({ pause: 'paused', resume: 'open', cancel: 'cancelled', archive: 'archived' } as const)
      [input.action as 'pause' | 'resume' | 'cancel' | 'archive'] ?? existing?.disposition ?? 'open'
    if (existing?.goalId) {
      const goal = must(db, 'SELECT status,revision FROM goals WHERE id=?', existing.goalId)
      if (input.action === 'pause' && ['active', 'running', 'waiting', 'waiting_event', 'waiting_time'].includes(goal.status))
        pauseGoal(db, existing.goalId, goal.revision, '用户暂停任务板事项')
      if (input.action === 'resume' && goal.status === 'paused') resumeGoal(db, existing.goalId, goal.revision, Date.now(), { dir, plugins })
      if (input.action === 'cancel' && !['completed', 'stopped', 'cancelled'].includes(goal.status))
        stopGoal(db, existing.goalId, goal.revision, '用户取消任务板事项')
    }
    if (existing?.taskId && input.action === 'cancel') {
      const run = one(db, 'SELECT id,status FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1', existing.taskId)
      if (run && ['queued', 'running', 'waiting_input', 'dispatching', 'uncertain'].includes(String(run.status)))
        control(db, dir, String(run.id), { kind: 'cancel' })
    }
    const granted = input.action === 'authorize'
    if (granted && (details.kind !== 'task' || related.taskId || related.goalId || !details.objective || !details.criteria.length))
      fail('只能授权目标及验收条件明确的未派发任务')
    const linkedNow = related.taskId !== (existing?.taskId ?? null) || related.goalId !== (existing?.goalId ?? null)
    const authorized = Number(granted || Boolean(existing?.authorized && preservesAuthorization(existing.details, details) &&
      !linkedNow && !['revoke', 'cancel', 'archive'].includes(input.action)))
    if (granted) {
      const verify = input.autoVerify === true
      if (verify && (!canAutoVerify(details.criteria, details.acceptanceChecks) ||
          details.steps.some(step => step.state !== 'cancelled' && !details.criteria.includes(step.acceptance))))
        fail('自动验收须为每项条件及步骤指定可核对的计算、文件、交付物、来源、工具结果或命令规则')
      details.automation = { instances: actor === 'owner' ? null : [...(allowed ?? [])].filter(x => x !== 'main'), verify,
        archive: verify && input.autoArchive === true, recover: verify && input.autoRecover === true }
    } else if (authorized) details.automation = existing?.details.automation
    if (actor === 'main' && details.instanceId && !allowed?.has(details.instanceId)) fail('执行者不在当前授权范围', 403)
    if (actor === 'main' && authorized && details.allowPaid) fail('新增付费授权须由用户在任务板直接设置', 403)
    const payload = JSON.stringify(details)
    const notBefore = input.notBefore === undefined ? existing?.notBefore ?? null : instant(input.notBefore, '下次检查时间')
    const priority = whole(input.priority ?? existing?.priority ?? 0, '优先级', -10, 10)
    db.prepare(`INSERT INTO workboard_items(id,projectId,originThreadId,taskId,goalId,disposition,authorized,priority,details,notBefore,updatedAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET taskId=excluded.taskId,goalId=excluded.goalId,
      disposition=excluded.disposition,authorized=excluded.authorized,priority=excluded.priority,details=excluded.details,
      notBefore=excluded.notBefore,updatedAt=excluded.updatedAt,revision=revision+1,waitReason=NULL`)
      .run(key, projectId, threadId, related.taskId, related.goalId, disposition, authorized, priority, payload, notBefore, now())
    const item = getItem(db, projectId, key)
    recordEdit(db, item, actor, optional(input.reason, '变更说明', 600) || ({ create: '新建事项', update: '调整计划',
      pause: '暂停新执行', resume: '恢复事项', authorize: '授权托管', revoke: '撤销托管', cancel: '取消事项', archive: '归档事项' })[String(input.action)]!)
    return taskSummary(db, item)
  })
}

export function advanceWorkboard(db: DatabaseSync, dir: string, plugins: PluginHost, at = Date.now()) {
  if (!plugins.hasFeature('workboard')) return null
  if (one(db, "SELECT 1 FROM chat_jobs WHERE status IN ('queued','working') AND kind IN ('user_turn','subbot_turn') LIMIT 1")) return null
  const reviews = db.prepare(`SELECT w.id,w.projectId FROM workboard_items w JOIN tasks t ON t.id=w.taskId
    WHERE w.authorized=1 AND w.disposition='open' AND t.status IN ('awaiting_review','partial')
      AND json_extract(w.details,'$.automation.verify')=1
      AND (w.waitReason IS NULL OR json_extract(w.details,'$.automation.recover')=1)
    ORDER BY w.priority DESC,w.updatedAt LIMIT 10`).all()
  for (const row of reviews) inTransaction(db, () => {
    const item = getItem(db, row.projectId as string | null, String(row.id))
    if (item.authorized && item.disposition === 'open') verifyRoutine(db, dir, plugins, item)
  })
  const rows = db.prepare(`SELECT id,projectId FROM workboard_items
    WHERE authorized=1 AND disposition='open' AND taskId IS NULL AND goalId IS NULL AND (notBefore IS NULL OR notBefore<=?)
    ORDER BY priority DESC,updatedAt,id`).all(new Date(at).toISOString())
  for (const row of rows) {
    let reason: string | undefined
    try {
      const attempt = inTransaction(db, () => {
        const item = getItem(db, row.projectId as string | null, String(row.id))
        if (!item.authorized) return null
        const scope = item.details.automation?.instances
        if (scope === undefined) {
          const original = one(db, "SELECT actor FROM workboard_edits WHERE itemId=? AND reason='授权托管' ORDER BY revision DESC LIMIT 1", item.id)
          if (original?.actor !== 'owner') return { reason: '旧版托管授权缺少可核对的实例范围，请重新授权' }
        }
        return dispatch(db, dir, plugins, item, at, undefined, scope ? new Set(scope) : undefined)
      })
      if (attempt?.result) return attempt.result
      reason = attempt?.reason
    } catch (e) { reason = (e as Error).message.slice(0, 500) }
    if (reason) {
      const result = db.prepare(`UPDATE workboard_items SET waitReason=? WHERE id=? AND taskId IS NULL AND
        authorized=1 AND disposition='open' AND waitReason IS NOT ?`).run(reason, row.id, reason)
      if (result.changes) changed(db, 'workboard', { itemId: row.id, projectId: row.projectId })
    }
  }
  return null
}

function verifyRoutine(db: DatabaseSync, dir: string, plugins: PluginHost, item: Item) {
  const { task: summary, run } = taskSummary(db, item)
  if (!summary || !['awaiting_review', 'partial'].includes(String(summary.status)) || !run || run.status !== 'completed') return
  const task = unpack(must(db, 'SELECT * FROM tasks WHERE id=? AND projectId IS ?', summary.id, item.projectId), ['brief', 'supervisionState'])
  const wait = (reason: string) => {
    if (item.waitReason === reason) return
    db.prepare('UPDATE workboard_items SET waitReason=?,revision=revision+1,updatedAt=? WHERE id=?').run(reason, now(), item.id)
    recordEdit(db, getItem(db, item.projectId, item.id), 'host', reason)
  }
  const blocker = workEvidenceBlocker(db, task, String(run.id))
  if (blocker) { wait(blocker); return }
  const checks = evaluateWorkAcceptance(db, dir, task, run, item.details.criteria, item.details.acceptanceChecks ?? [])
  const review = () => {
    reviewDelivery(db, String(task.id), { runId: run.id, checks }, 'host')
    db.prepare(`UPDATE messages SET data=json_set(data,'$.workboardScope',?) WHERE id=(
      SELECT id FROM messages WHERE taskId=? AND threadId=? AND kind='review' AND role='system'
      AND json_extract(data,'$.runId')=? AND json_extract(data,'$.source')='host' ORDER BY rowid DESC LIMIT 1)`)
      .run(workAcceptanceScope(item.details), task.id, task.workThreadId, run.id)
  }
  if (!checks.length || checks.some(c => !c.met)) {
    if (item.details.automation?.recover && checks.length) {
      const signature = JSON.stringify(checks.map(check => [check.criterion, check.met]))
      // A completed execution with missing objective evidence is recoverable
      // even when every check failed and no tool itself threw a retryable
      // error. workEvidenceBlocker above has already stopped uncertain and
      // unrecovered write failures; persist the exact evidence signature so
      // an unchanged result cannot trigger an automatic loop.
      if (signature !== item.details.automation.lastRecoveryEvidence) {
        try {
          if (task.status === 'awaiting_review') review()
          continueWork(db, dir, plugins, item, { runId: run.id, reason: '保留原任务、工作区和已验证成果，只修复未通过项；不得重复已成功的写入或对外操作。' +
            checks.filter(check => !check.met).map(check => check.criterion + '：' + check.evidence).join('；').slice(0, 1500) }, true)
          const fresh = getItem(db, item.projectId, item.id)
          fresh.details.automation!.lastRecoveryEvidence = signature
          db.prepare('UPDATE workboard_items SET details=? WHERE id=?').run(JSON.stringify(fresh.details), item.id)
          return
        } catch (error) { wait((error as Error).message); return }
      }
    }
    wait(checks.filter(check => !check.met).map(check => check.evidence).join('；').slice(0, 500) || '本次运行缺少对应的验收回执，等待核对')
    return
  }
  try { review() }
  catch (e) {
    wait((e as Error).message)
    return
  }
  const details = item.details
  const verified = new Set<string>()
  for (let i = 0; i < details.steps.length; i++) for (const step of details.steps) {
    if (step.state === 'verified' || step.state === 'cancelled' || verified.has(step.id)) continue
    const check = checks.find(c => c.criterion === step.acceptance)
    if (check && step.dependsOn.every(key => details.steps.some(s => s.id === key && (s.state === 'verified' || s.state === 'cancelled')))) {
      step.state = 'verified'
      step.evidence = check.evidence
      verified.add(step.id)
    }
  }
  db.prepare(`UPDATE workboard_items SET details=?,waitReason=NULL,disposition=?,revision=revision+1,updatedAt=? WHERE id=?`)
    .run(JSON.stringify(details), details.automation?.archive ? 'archived' : 'open', now(), item.id)
  recordEdit(db, getItem(db, item.projectId, item.id), 'host', '本次运行的实际回执满足全部客观验收条件' + (details.automation?.archive ? '，按授权自动归档' : ''))
  if (item.details.criteria.every(calculationCriterion) || item.details.acceptanceChecks?.some(check => check.kind === 'tool'))
    recordHubVerifiedRun(db, dir, String(run.id), plugins, 'tools')
}
