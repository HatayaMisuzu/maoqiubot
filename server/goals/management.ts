import type { DatabaseSync } from 'node:sqlite'
import { fail, must, one, unpack } from '../db/primitives.ts'
import { body, option, str, strings, whole } from '../workbench/inputs.ts'
import { reviewDelivery } from '../tasks/index.ts'
import { collectGoalRunEvidence, evaluateGoalAcceptance, verifyGoalEvidence } from './evidence.ts'
import { authoritativeProjectSpecs } from '../subbots/specs.ts'

type Assignment = {
  id: string, instanceId: string, objective: string, stage: number, dependsOn: string[], deliverable: string,
  taskType?: string, capabilities?: string[], requiredTools?: string[], writeScope: string, path?: string, targetVersion?: string, taskId?: string, runId?: string, workThreadId?: string
}
export type Management = {
  endpoint: string, exclusions: string[], materials: string[], checkpoints: { decision: string, impact: string }[],
  exception?: string, stage: number, assignments: Assignment[], decision?: string, repair?: string,
  specVersion?: string, adopted?: boolean, released?: boolean
}

function overlap(a: string, b: string) {
  const norm = (s: string) => s.toLowerCase().replaceAll('\\','/').replace(/\/+$/, '') + '/'
  return a !== 'readonly' && b !== 'readonly' && (a === '*' || b === '*' || norm(a).startsWith(norm(b)) || norm(b).startsWith(norm(a)))
}

export function parseManagement(db: DatabaseSync, raw: unknown, projectId: string | null, allowed: string[], taskId?: string): Management {
  const plan = body(raw, '本次托管')
  const endpoint = str(plan.endpoint, '授权终点', 500)
  const exception = plan.exception == null ? undefined : option(plan.exception, ['greenfield','research','user_stages'], '增加检查点的原因')
  const points = plan.checkpoints ?? []
  if (!Array.isArray(points) || points.length > (exception ? 19 : 2)) fail('普通托管至多两个中途检查点，额外阶段须说明例外原因')
  const checkpoints = points.map(p => ({ decision: str(p?.decision, '待判断事项', 400), impact: str(p?.impact, '对下阶段的影响', 400) }))
  const inputs = plan.assignments ?? []
  if (!Array.isArray(inputs) || inputs.length > 20 || (taskId ? inputs.length || checkpoints.length : !inputs.length))
    fail('请按依赖顺序列出实际分工，接管在途任务时只指定原任务')
  const assignments: Assignment[] = []
  for (const item of inputs) {
    const a = body(item, '分工')
    const id = str(a.id, '分工编号', 80)
    const instanceId = a.instanceId ? str(a.instanceId, '指定执行者', 128) : (allowed.length === 1 ? allowed[0]! : '')
    if (!allowed.length || (instanceId && !allowed.includes(instanceId)) || instanceId === 'main') fail('分工执行者未明确授权', 403)
    const stage = whole(a.stage ?? 0, '阶段', 0, checkpoints.length)
    const dependsOn = strings(a.dependsOn, '前置分工', 10, 80)
    const writeScope = a.writeScope == null ? '*' : str(a.writeScope, '写入范围', 300)
    if (writeScope.split(/[\\/]/).some(part => ['.','..'].includes(part))) fail('写入范围须为规范路径')
    const predecessors = new Set(dependsOn)
    for (const dep of [...assignments].reverse()) if (predecessors.has(dep.id)) {
      if (dep.stage > stage) fail('前置成果不能来自未来阶段')
      for (const parent of dep.dependsOn) predecessors.add(parent)
    }
    if (dependsOn.some(key => !assignments.some(d => d.id === key))) fail('先列前置分工，禁止循环依赖')
    for (const other of assignments) {
      if (other.id === id) fail('分工编号重复')
      if (stage === other.stage && !predecessors.has(other.id) && overlap(writeScope, other.writeScope))
        fail('并行写入范围重叠，请拆分目录、指定 readonly 或声明前置依赖')
    }
    const path = a.path == null ? undefined : str(a.path, '产物相对路径', 500)
    if (path && (/^([\\/]|[a-z]:)/i.test(path) || path.split(/[\\/]/).includes('..'))) fail('产物须在工作区内')
    assignments.push({ id, instanceId, stage, writeScope, dependsOn, path,
      ...(a.taskType ? {taskType:str(a.taskType,'工作类型',60)} : {}),
      ...(a.capabilities ? {capabilities:strings(a.capabilities,'所需能力',12,70)} : {}),
      ...(a.requiredTools ? {requiredTools:strings(a.requiredTools,'必要工具',30,120)} : {}),
      ...(a.targetVersion ? {targetVersion:str(a.targetVersion,'目标版本',100)} : {}),
      objective: str(a.objective, '本次分工', 2000), deliverable: str(a.deliverable, '预期产物', 450) })
  }
  for (let i = 0; !taskId && i <= checkpoints.length; i++)
    if (!assignments.some(a => a.stage === i)) fail('每个阶段须有真实分工')
  return { endpoint, exception, checkpoints, assignments, stage: 0,
    materials: strings(plan.materials, '已授权资料索引', 10, 300), exclusions: strings(plan.exclusions, '排除项', 10, 300),
    specVersion: projectId ? authoritativeProjectSpecs(db, projectId).versionDigest : undefined }
}

export function managementBinding(goal: any) {
  const plan: Management = goal.management
  return { goalId: goal.id, revision: goal.revision, stage: plan.stage, endpoint: plan.checkpoints[plan.stage]?.decision ?? plan.endpoint }
}

export function managedRuns(db: DatabaseSync, goal: any) {
  const plan: Management = goal.management
  return plan.assignments.filter(a => a.taskId).map(a => {
    const run = must(db, "SELECT r.id, r.status, r.taskId, t.status AS taskStatus FROM tasks t JOIN runs r ON t.id=r.taskId " +
      "AND t.workThreadId=r.threadId AND t.instanceId=r.instanceId WHERE t.id=? AND r.id=? AND t.projectId IS ? AND t.originThreadId=? " +
      "AND t.instanceId=? AND json_extract(t.brief,'$.goalId')=? AND r.rowid=(SELECT max(rowid) FROM runs WHERE taskId=t.id)",
      a.taskId, a.runId, goal.projectId, plan.adopted ? goal.originThreadId : goal.workThreadId, a.instanceId, goal.id)
    return { assignment: a, ...run, active: !['completed','failed','cancelled','blocked'].includes(run.status) }
  })
}

export function managedStage(db: DatabaseSync, dir: string, goal: any) {
  const plan: Management = goal.management
  if (plan.released) fail('已交还控制权', 409)
  if (goal.projectId && plan.specVersion !== authoritativeProjectSpecs(db, goal.projectId).versionDigest)
    fail('项目规范已变化，请先核对新规范并更新委托', 409)
  const runs = managedRuns(db, goal)
  const live = runs.find(r => r.active)
  if (live) return { live, ready: [], evidence: [], gaps: [] }
  const valid = new Set<string>()
  const gaps: string[] = []
  const evidence = runs.flatMap(r => {
    const a: Assignment = r.assignment
    const refs = collectGoalRunEvidence(db, goal, r.taskId, r.id)
    const verified = verifyGoalEvidence(db, dir, goal, refs)
    const rule = { criterion: a.deliverable, kind: 'file', path: a.path }
    const file = a.path && evaluateGoalAcceptance({ acceptanceCriteria: [a.deliverable], acceptanceChecks: [rule] }, verified, []).passed
    const owner = verified.details.some(d => d.details.ownerReview?.checks.some(check => check.met === true)) && r.taskStatus === 'completed'
    const checks = goal.acceptanceChecks.filter((c:any) => c.criterion === a.deliverable && ['test','metric'].includes(c.kind))
    const command = checks.length && evaluateGoalAcceptance({acceptanceCriteria:[a.deliverable],acceptanceChecks:checks},verified,[]).passed
    const artifact = verified.details.some(d => d.details.supportsCompletion && d.evidence.evidenceKind === 'delivery_check')
    if (r.status === 'completed' && r.taskStatus !== 'partial' && (owner || (a.path ? file : checks.length ? command : artifact))) {
      if ((file || command) && r.taskStatus === 'awaiting_review' && !plan.adopted)
        reviewDelivery(db, r.taskId, { runId: r.id, checks: [{ criterion: a.deliverable, met: true, evidence: file ? '已从本次运行核对可读文件 ' + a.path : '已核对原生命令 ' + checks[0].command }] }, 'host')
      if (r.taskStatus === 'completed' || file || command) valid.add(a.id)
    } else gaps.push(a.id + ' · ' + r.status + ' · 未核实 ' + a.deliverable)
    return refs
  })
  const ready = plan.assignments.filter(a => a.stage === plan.stage && !a.taskId && a.dependsOn.every(key => valid.has(key)))
  if (!ready.length) for (const a of plan.assignments.filter(a => a.stage === plan.stage && !a.taskId))
    gaps.push(a.id + ' · 前置成果未通过核对，请提供对应文件或所有者验收')
  return { live: null, ready, evidence, gaps }
}

export function assignmentArgs(goal: any, a: Assignment, repair?: string) {
  const plan: Management = goal.management
  const deps = plan.assignments.filter(d => a.dependsOn.includes(d.id))
  return {
    instanceId: a.instanceId, ...(repair ? { taskId: a.taskId } : {}), coordination: 'off',
    goal: [a.objective, '总目标 ' + goal.goalText, '范围 ' + a.writeScope + '，保持范围外行为不变。先核对工作区、分支、版本、未提交改动及已完成操作。',
      ...plan.materials.map(s => '资料索引 ' + s), ...plan.exclusions.map(s => '排除 ' + s),
      ...deps.map(d => '已核实前置 ' + d.taskId + ' · ' + (d.path ?? d.deliverable)),
      ...goal.userNotes.map((n: any) => '用户修订 ' + n.text),
      plan.decision && '上阶段判断 ' + plan.decision, repair && '集中补缺，保留已通过成果 ' + repair,
      '预期产物 ' + a.deliverable + (a.path ? ' · ' + a.path : ''),
      '检查方法 ' + JSON.stringify(goal.acceptanceChecks.length ? goal.acceptanceChecks : goal.acceptanceCriteria),
      '本阶段终点 ' + managementBinding(goal).endpoint + '。做到终点并提供可核验的产物与检查结果。'].filter(Boolean).join('\n'),
    constraints: goal.constraints, doneWhen: [a.deliverable], dependsOnTaskIds: deps.map(d => d.taskId)
  }
}

export function saveManagement(db: DatabaseSync, goal: any) {
  const result = db.prepare('UPDATE goals SET management=? WHERE id=? AND revision=?').run(JSON.stringify(goal.management), goal.id, goal.revision)
  if (!result.changes) fail('委托版本已变化', 409)
}

export function currentManagement(db: DatabaseSync, goalId: string, revision: number) {
  const goal = unpack(one(db, "SELECT id, management, revision FROM goals WHERE id=? AND status='running' AND revision=?", goalId, revision), ['management'])
  if (!goal) fail('目标版本或授权已变化', 409)
  return goal.management ? managementBinding(goal) : undefined
}
