import { createHash } from 'node:crypto'
import { isAbsolute, normalize, relative, resolve, win32, posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { NativeCommandResult } from '../../contracts/node.ts'
import { fail, one, unpack } from '../db/primitives.ts'
import { checkDelivery } from '../chat/delivery.ts'
import { allowedRoot, localFiles } from '../chat/files.ts'
import { chatPolicy } from '../chat/policy.ts'
import { goalRunSource } from '../tasks/index.ts'
import type { VerifiedAchievement, UnverifiedClaim } from './handoff.ts'

type Comparison = '<' | '<=' | '=' | '>=' | '>'
export type AcceptanceCheck = { criterion: string } & (
  { kind: 'test'; command: string } |
  { kind: 'file'; path: string } |
  { kind: 'metric'; command: string; metric: string; operator: Comparison; value: number } |
  { kind: 'model' }
)
export type AcceptanceResult = {
  criterion: string
  status: 'pending' | 'verified' | 'owner_confirmed' | 'model_assessed'
  met: boolean
  refId?: string
  observed?: number
  rationale?: string
}

export type EvidenceCandidate = Pick<VerifiedAchievement, 'evidenceKind' | 'refId'> & Partial<VerifiedAchievement>
type EvidenceScope = { iterationId?: string }
type FileObservation = { absolutePath: string; relativePath: string | null; digest: string }
type OwnerCheck = { criterion?: string; met?: boolean; evidence?: string }
type EvidenceDetails = {
  sequence?: number
  sourceOrder?: number
  command?: NativeCommandResult
  files?: FileObservation[]
  ownerReview?: { refId: string; checks: OwnerCheck[] }
  supportsCompletion?: boolean
}
type VerifiedDetail = { evidence: VerifiedAchievement; details: EvidenceDetails }
type EvidenceVerification = { verified: VerifiedAchievement[]; unverified: UnverifiedClaim[]; details: VerifiedDetail[] }

const evidenceKinds = new Set(['task_receipt', 'delivery_check', 'test_exit', 'home_record', 'file_read', 'tool_receipt'])
const metricName = /^[A-Za-z_][\w.-]{0,79}$/
const comparisons = new Set(['<', '<=', '=', '>=', '>'])
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function parseGoalAcceptanceChecks(raw: unknown, criteria: string[]): AcceptanceCheck[] {
  if (!Array.isArray(raw) || raw.length > 20) fail('自动验收规则须为至多 20 项的数组')
  const seen = new Set<string>()
  return raw.map(rule => {
    const criterion = typeof rule?.criterion === 'string' ? rule.criterion.trim() : ''
    if (!criteria.includes(criterion) || seen.has(criterion)) fail('自动验收规则须对应一条不同的原始验收条件')
    seen.add(criterion)
    if (rule.kind === 'model') return { criterion, kind: 'model' }
    if (rule.kind === 'file') {
      const path = typeof rule.path === 'string' ? rule.path.trim() : ''
      if (!path || path.length > 600 || /[\x00-\x1F]/.test(path) || path.split(/[\\/]+/).includes('..')) fail('文件验收规则需要明确的文件路径')
      return { criterion, kind: 'file', path }
    }
    const command = typeof rule.command === 'string' ? rule.command.trim() : ''
    if (!command || command.length > 2000 || /[\x00-\x1F]/.test(command)) fail('测试或指标验收规则需要明确的原生命令')
    if (rule.kind === 'test') return { criterion, kind: 'test', command }
    if (rule.kind === 'metric' && typeof rule.metric === 'string' && metricName.test(rule.metric) &&
        comparisons.has(rule.operator) && typeof rule.value === 'number' && Number.isFinite(rule.value)) {
      return { criterion, kind: 'metric', command, metric: rule.metric, operator: rule.operator, value: rule.value }
    }
    return fail('自动验收规则类型、指标名称、比较符或阈值无效')
  })
}

export function goalFileSnapshot(result: any) {
  if (typeof result?.root === 'string' && typeof result.path === 'string' && typeof result.digest === 'string') {
    return { root: result.root, path: result.path, digest: result.digest }
  }
}

function goalIteration(db: DatabaseSync, goal: any, iterationId: string, revision: number, scope: EvidenceScope) {
  const iteration = one(db, 'SELECT id, status, goalRevision FROM goal_iterations WHERE id=? AND goalId=?', iterationId, goal.id)
  if (!iteration || Number(iteration.goalRevision) !== revision || revision > Number(goal.revision) ||
      ['queued', 'cancelled'].includes(String(iteration.status))) return false
  return iteration.status !== 'running' || (iteration.id === scope.iterationId && revision === Number(goal.revision))
}

function scopedRun(db: DatabaseSync, goal: any, taskId: string, runId?: string) {
  const task = unpack(one(db, 'SELECT * FROM tasks WHERE id=? AND projectId IS ?', taskId, goal.projectId ?? null), ['brief'])
  if (!task || task.brief?.goalId !== goal.id || ![goal.workThreadId, goal.originThreadId].includes(task.originThreadId) ||
      (goal.allowedInstances?.length && !goal.allowedInstances.includes(task.instanceId))) return null
  const workThread = one(db, 'SELECT id FROM threads WHERE id=? AND projectId IS ? AND instanceId=? AND state NOT IN (\'deleted\',\'purged\')',
    task.workThreadId, goal.projectId ?? null, task.instanceId)
  if (!workThread) return null
  const run = runId
    ? one(db, 'SELECT *,rowid AS runSequence FROM runs WHERE id=? AND taskId=? AND threadId=? AND instanceId=?', runId, task.id, task.workThreadId, task.instanceId)
    : one(db, 'SELECT *,rowid AS runSequence FROM runs WHERE taskId=? AND threadId=? AND instanceId=? ORDER BY rowid DESC LIMIT 1', task.id, task.workThreadId, task.instanceId)
  return run?.status === 'completed' ? { task, run } : null
}

function owningRun(db: DatabaseSync, goal: any, refId: string) {
  const run = one(db, 'SELECT taskId FROM runs WHERE id=?', refId)
  return run?.taskId ? scopedRun(db, goal, String(run.taskId), refId) : scopedRun(db, goal, refId)
}

function authorizedDelegation(db: DatabaseSync, goal: any, task: any, run: any, scope: EvidenceScope) {
  if (goal.management?.adopted && task.originThreadId === goal.originThreadId && task.brief.adoptedRunId === run.id &&
      goal.management.assignments.some((a: any) => a.taskId === task.id && a.runId === run.id)) return true
  if (task.originThreadId !== goal.workThreadId) return false
  const source = goalRunSource(db, task.id, run.id)
  return source?.goalId === goal.id && source.threadId === goal.workThreadId &&
    goalIteration(db, goal, source.iterationId, Number(source.goalRevision), scope)
}

function knownDelegation(db: DatabaseSync, goal: any, task: any, run: any, scope: EvidenceScope) {
  // A pre-v13 linked run can still contribute historical task and owner-review evidence.
  return authorizedDelegation(db, goal, task, run, scope) || !goalRunSource(db, task.id)
}

export function collectGoalRunEvidence(db: DatabaseSync, goal: any, taskId: string, runId?: string): EvidenceCandidate[] {
  const source = scopedRun(db, goal, taskId, runId)
  if (!source) return []
  const { task, run } = source
  const evidence: EvidenceCandidate[] = [{ evidenceKind: 'task_receipt', refId: String(run.id) }]
  const commandReceipts = db.prepare(`SELECT id FROM messages WHERE taskId=? AND threadId=? AND kind='activity'
    AND json_extract(data,'$.runId')=? AND json_extract(data,'$.nativeCommandEventKey') IS NOT NULL ORDER BY rowid DESC LIMIT 30`)
    .all(task.id, run.threadId, run.id)
  evidence.push(...commandReceipts.reverse().map(receipt => ({ evidenceKind: 'test_exit' as const, refId: String(receipt.id) })))
  const hasDelivery = one(db, `SELECT id FROM messages WHERE taskId=? AND threadId=? AND json_extract(data,'$.runId')=?
    AND (kind IN ('artifact','review') OR json_type(data,'$.paths')='array' OR json_type(data,'$.delivery.paths')='array'
      OR json_type(data,'$.attachmentIds')='array' OR json_array_length(refs)>0) LIMIT 1`, task.id, run.threadId, run.id)
    || one(db, "SELECT id FROM deliverables WHERE taskId=? AND runId=? AND status='verified' LIMIT 1", task.id, run.id)
  if (hasDelivery) evidence.push({ evidenceKind: 'delivery_check', refId: String(run.id) })
  return evidence
}

function workspacePath(path: unknown) {
  if (typeof path !== 'string' || !path) return null
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) return win32.normalize(path).toLowerCase()
  if (posix.isAbsolute(path)) return posix.normalize(path)
  return null
}

function verified(kind: VerifiedAchievement['evidenceKind'], refId: string, summary: string, verifiedAt: string,
  key: string, version: unknown, details: EvidenceDetails, exitCode?: number): VerifiedDetail {
  return { evidence: { evidenceKind: kind, refId, summary, verifiedAt,
    progressKey: hash(key), version: hash(version), sourceOrder: details.sourceOrder ?? details.sequence,
    ...(exitCode === undefined ? {} : { exitCode }) }, details }
}

function commandEvidence(db: DatabaseSync, goal: any, refId: string, scope: EvidenceScope): VerifiedDetail | null {
  const receipt = unpack(one(db, 'SELECT *,rowid AS sequence FROM messages WHERE id=? AND kind IN (\'activity\',\'artifact\')', refId), ['data'])
  const runId = receipt?.data?.runId
  const source = typeof runId === 'string' ? owningRun(db, goal, runId) : null
  if (!source || source.run.id !== runId || receipt.threadId !== source.run.threadId ||
      !knownDelegation(db, goal, source.task, source.run, scope)) return null
  const { task, run } = source
  if (receipt.kind === 'artifact') {
    // Preserve scoped legacy receipts for history. An untyped exit code does not identify a test.
    if (!['assistant', 'work_bot'].includes(receipt.role) || (receipt.taskId && receipt.taskId !== task.id) ||
        (receipt.data.exitCode ?? receipt.data.testExitCode) !== 0) return null
    return verified('test_exit', refId, `工作任务 ${String(task.id).slice(0, 8)} 的旧版退出码回执`, receipt.createdAt,
      `legacy-exit:${run.id}`, 0, { sequence: Number(receipt.sequence) }, 0)
  }
  const instance = one(db, "SELECT nodeId,workspaceRef FROM instances WHERE id=? AND adapterKey='codex'", run.instanceId)
  const execution: NativeCommandResult | undefined = receipt.data.commandResult
  const cwd = workspacePath(execution?.cwd)
  const eventKey = receipt.data.nativeCommandEventKey
  if (!instance || receipt.taskId !== task.id || receipt.role !== 'assistant' ||
      receipt.data.communication?.sender?.kind !== 'work_bot' || receipt.data.communication.sender.id !== run.instanceId ||
      typeof eventKey !== 'string' || typeof execution?.command !== 'string' || !Number.isSafeInteger(execution.exitCode) ||
      !execution.metrics || typeof execution.metrics !== 'object' || Array.isArray(execution.metrics) ||
      !cwd || cwd !== workspacePath(instance.workspaceRef) || cwd !== workspacePath(task.brief.workspaceRef) ||
      !authorizedDelegation(db, goal, task, run, scope) ||
      !one(db, 'SELECT 1 FROM node_events WHERE nodeId=? AND runId=? AND eventKey=?', instance.nodeId, run.id, eventKey)) return null
  return verified('test_exit', refId, `原生命令退出码 ${execution.exitCode} · ${execution.command.slice(0, 320)}`, receipt.createdAt,
    `command:${cwd}:${execution.command}`, [execution.exitCode, Object.entries(execution.metrics).sort()],
    { command: execution, sequence: Number(receipt.sequence), supportsCompletion: execution.exitCode === 0 }, execution.exitCode)
}

function taskEvidence(db: DatabaseSync, dir: string, goal: any, candidate: EvidenceCandidate, scope: EvidenceScope): VerifiedDetail | null {
  const source = owningRun(db, goal, candidate.refId)
  if (!source || !knownDelegation(db, goal, source.task, source.run, scope)) return null
  const { task, run } = source
  const completed = String(run.id).slice(0, 8)
  if (candidate.evidenceKind !== 'delivery_check') {
    return verified('task_receipt', String(run.id), `工作任务 ${String(task.id).slice(0, 8)} 的运行 ${completed} 已完成`,
      String(run.createdAt), `task:${task.id}`, run.id, { sourceOrder: Number(run.runSequence), supportsCompletion: false })
  }
  const delivery = checkDelivery(db, dir, task, String(run.id), chatPolicy(dir).readRoots, false, true)
  const review = delivery.ownerReview ? unpack(one(db, 'SELECT id, createdAt, rowid AS sequence, data FROM messages WHERE id=?', delivery.ownerReview), ['data']) : null
  const ownerReview: EvidenceDetails['ownerReview'] = Array.isArray(review?.data?.checks)
    ? { refId: String(review.id), checks: review.data.checks.filter((item: unknown): item is OwnerCheck => !!item && typeof item === 'object') }
    : undefined
  const workspace = task.brief.workspaceRef
  const files = delivery.files.flatMap(file => {
    if (file.status !== 'readable' || !('digest' in file) || typeof file.digest !== 'string' || typeof workspace !== 'string') return []
    const absolutePath = resolve(workspace, file.path)
    return [{ absolutePath, relativePath: relative(workspace, absolutePath), digest: file.digest }]
  })
  const materials = delivery.materials.filter(item => item.status === 'available')
  const deliverables = delivery.deliverables.filter(item => item.status === 'verified')
  if (!files.length && !materials.length && !deliverables.length && !ownerReview) return null
  const snapshot = { files: files.map(file => [file.absolutePath, file.digest]).sort(),
    materials: materials.map(item => `${item.type}:${item.id}`).sort(),
    deliverables: deliverables.map(item => [String(item.id), String(item.verification?.sha256 ?? '')]).sort(),
    ownerReview: ownerReview?.checks.map(({ criterion, met }) => [criterion, met]) }
  const names = { files: snapshot.files.map(([path]) => path), materials: snapshot.materials,
    deliverables: deliverables.map(item => String(item.id)).sort(),
    criteria: ownerReview?.checks.map(({ criterion }) => criterion).sort() }
  return verified('delivery_check', String(run.id),
    `运行 ${completed} · ${files.length} 个可读成果，${materials.length} 条可访问引用，${deliverables.length} 份已核验交付物${ownerReview ? '，有所有者核对' : ''}`,
    String(review?.createdAt ?? run.createdAt), `delivery:${task.id}:${hash(names)}`, snapshot, {
      sequence: Number(review?.sequence ?? 0), sourceOrder: Number(run.runSequence), ownerReview,
      files: authorizedDelegation(db, goal, task, run, scope) ? files : [], supportsCompletion: true
    })
}

function recordEvidence(db: DatabaseSync, goal: any, refId: string, scope: EvidenceScope): VerifiedDetail | null {
  const record = unpack(one(db, `SELECT r.id, r.kind, r.created_at, initial.snapshot AS initial, current.snapshot AS current
    FROM records r JOIN record_revisions initial ON initial.record_id=r.id AND initial.rev=1
    JOIN record_revisions current ON current.record_id=r.id AND current.rev=r.revision
    WHERE r.id=? AND r.project_id IS ? AND r.forgotten=0`, refId, goal.projectId ?? null), ['initial', 'current'])
  const trail = record?.initial?.extra
  if (trail?.threadId !== goal.workThreadId || typeof trail.messageId !== 'string') return null
  const source = one(db, `SELECT i.id, i.goalRevision FROM goal_iterations i JOIN chat_jobs j ON j.id=i.chatJobId
    WHERE j.messageId=? AND j.threadId=? AND j.kind='goal_turn' AND i.goalId=?`, trail.messageId, goal.workThreadId, goal.id)
  if (!source || !goalIteration(db, goal, String(source.id), Number(source.goalRevision), scope)) return null
  const content = String(record.current?.body ?? '').trim()
  if (!content) return null
  const snapshot = [record.kind, content.replace(/\s+/gu, ' ')]
  return verified('home_record', refId, '工具 home_record_save 返回可核对回执', String(record.created_at),
    `record:${hash(snapshot)}`, snapshot, { supportsCompletion: true })
}

function toolEvidence(db: DatabaseSync, dir: string, goal: any, candidate: EvidenceCandidate, scope: EvidenceScope): VerifiedDetail | null {
  const refId = candidate.refId
  const receipt = unpack(one(db, "SELECT *,rowid AS sequence FROM messages WHERE id=? AND threadId=? AND role='system' AND kind='tool'", refId, goal.workThreadId), ['data'])
  const data = receipt?.data
  if (!data || data.ok !== true || data.goalId !== goal.id ||
      !goalIteration(db, goal, data.iterationId ?? '', Number(data.goalRevision), scope)) return null
  if (candidate.evidenceKind === 'file_read' && data.tool === 'local_files_read') {
    const file = data.file, roots = chatPolicy(dir).readRoots
    if (typeof file?.path !== 'string' || !roots.includes(file.root)) return null
    try {
      const root = allowedRoot(file.root, dir)
      const result = localFiles(root, file.path, 'read', undefined, true)
      const snapshot = goalFileSnapshot(result)
      if (!snapshot || snapshot.digest !== file.digest) return null
      const absolutePath = resolve(root, file.path)
      return verified('file_read', refId, `已读取 ${file.path}`, receipt.createdAt, `file:${workspacePath(absolutePath)}`, snapshot.digest, {
        files: [{ absolutePath, relativePath: roots.length === 1 ? relative(root, absolutePath) : null, digest: snapshot.digest }],
        sequence: Number(receipt.sequence), supportsCompletion: true
      })
    } catch { return null }
  }
  if (candidate.evidenceKind === 'tool_receipt' && data.tool === 'task_progress' && typeof data.runId === 'string') {
    return taskEvidence(db, dir, goal, { evidenceKind: 'task_receipt', refId: data.runId }, scope)
  }
  return null
}

export function verifyGoalEvidence(db: DatabaseSync, dir: string, goal: any, candidates: EvidenceCandidate[], scope: EvidenceScope = {}): EvidenceVerification {
  const details: VerifiedDetail[] = []
  const unverified: UnverifiedClaim[] = []
  const seen = new Set<string>()
  const observedAt = new Date().toISOString()
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const refId = typeof candidate?.refId === 'string' ? candidate.refId.trim() : ''
    const kind = candidate?.evidenceKind
    let outcome: VerifiedDetail | null = null
    if (refId && refId.length <= 160 && evidenceKinds.has(kind)) {
      const identity = `${kind}:${refId}`
      if (seen.has(identity)) continue
      seen.add(identity)
      const normalized = { evidenceKind: kind, refId }
      if (kind === 'test_exit') outcome = commandEvidence(db, goal, refId, scope)
      else if (kind === 'task_receipt' || kind === 'delivery_check') outcome = taskEvidence(db, dir, goal, normalized, scope)
      else if (kind === 'home_record') outcome = recordEvidence(db, goal, refId, scope)
      else outcome = toolEvidence(db, dir, goal, normalized, scope)
    }
    if (outcome) details.push(outcome)
    else if (candidate?.summary) unverified.push({ summary: `${String(candidate.summary).slice(0, 540)}：缺少与当前目标匹配的真实回执`, source: 'model', observedAt })
  }
  return { verified: details.map(item => item.evidence), unverified, details }
}

function samePath(left: string, right: string) {
  const canonical = (value: string) => normalize(value.replace(/\\/g, '/'))
  return process.platform === 'win32'
    ? canonical(left).toLowerCase() === canonical(right).toLowerCase()
    : canonical(left) === canonical(right)
}

function compare(observed: number, operator: Comparison, value: number) {
  switch (operator) {
    case '<': return observed < value
    case '<=': return observed <= value
    case '=': return observed === value
    case '>=': return observed >= value
    case '>': return observed > value
  }
}

export function evaluateGoalAcceptance(goal: any, verification: EvidenceVerification, assessments: unknown, opts: { observation?: boolean } = {}) {
  const evidence = [...verification.details].sort((left, right) => (right.details.sequence ?? 0) - (left.details.sequence ?? 0))
  const checks = new Map<string, AcceptanceCheck>((Array.isArray(goal.acceptanceChecks) ? goal.acceptanceChecks : [])
    .map((check: AcceptanceCheck) => [check.criterion, check]))
  const oldResults: AcceptanceResult[] = Array.isArray(goal.acceptanceResults) ? goal.acceptanceResults : []
  const modelAssessments = (Array.isArray(assessments) ? assessments : []).slice(0, 20)
  const results: AcceptanceResult[] = (goal.acceptanceCriteria ?? []).map((criterion: string): AcceptanceResult => {
    const rule = checks.get(criterion)
    const pending: AcceptanceResult = { criterion, status: 'pending', met: false }
    if (!rule) {
      for (const item of evidence) {
        const review = item.details.ownerReview
        const matched = review?.checks.find(check => check?.criterion === criterion && typeof check.met === 'boolean' &&
          typeof check.evidence === 'string' && check.evidence.trim())
        if (review && matched && typeof matched.met === 'boolean' && typeof matched.evidence === 'string') {
          return { criterion, status: 'owner_confirmed', met: matched.met, refId: review.refId, rationale: matched.evidence.slice(0, 600) }
        }
      }
      return pending
    }
    if (rule.kind === 'model') {
      const model = modelAssessments.find(item => item?.criterion === criterion && typeof item.met === 'boolean' &&
        typeof item.rationale === 'string' && item.rationale.trim())
      if (model) return { criterion, status: 'model_assessed', met: model.met, rationale: model.rationale.trim().slice(0, 600) }
      return oldResults.find(item => item.criterion === criterion && item.status === 'model_assessed') ?? pending
    }
    if (rule.kind === 'file') {
      const pathIsAbsolute = isAbsolute(rule.path) || isAbsolute(rule.path.replace(/\\/g, '/'))
      const match = evidence.find(item => item.details.files?.some(file => {
        const received = pathIsAbsolute ? file.absolutePath : file.relativePath
        return received && samePath(rule.path, received)
      }))
      return match ? { criterion, status: 'verified', met: true, refId: match.evidence.refId } : pending
    }
    const match = evidence.find(item => item.details.command?.command === rule.command)
    const execution = match?.details.command
    if (!match || !execution) return pending
    const refId = match.evidence.refId
    if (rule.kind === 'test') return { criterion, status: 'verified', met: execution.exitCode === 0, refId, observed: execution.exitCode }
    if (execution.exitCode !== 0 || !Object.hasOwn(execution.metrics, rule.metric)) return pending
    const observed = execution.metrics[rule.metric]
    return { criterion, status: 'verified', met: compare(observed, rule.operator, rule.value), refId, observed }
  })
  const objective = evidence.some(item => item.details.supportsCompletion && item.evidence.evidenceKind !== 'task_receipt')
  const satisfied = results.length ? results.every(item => item.met) : objective || (goal.mode === 'watch' && opts.observation === true)
  return { results, passed: satisfied && (!goal.management || (objective && results.length > 0)) }
}

export function evidenceCoversCriteria(criteria: string[], verified: VerifiedAchievement[], details: VerifiedDetail[]): boolean {
  return evaluateGoalAcceptance({ acceptanceCriteria: criteria }, { verified, unverified: [], details }, undefined).passed
}
