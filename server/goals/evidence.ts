import type { DatabaseSync } from 'node:sqlite'
import { one } from '../db/index.ts'
import { checkDelivery } from '../chat/delivery.ts'
import { taskView, getTask } from '../tasks/index.ts'
import { chatPolicy } from '../chat/tools.ts'
import type { VerifiedAchievement, UnverifiedClaim } from './handoff.ts'

type EvidenceCandidate = VerifiedAchievement & { details?: unknown }

const evidenceKinds = new Set(['task_receipt', 'delivery_check', 'test_exit', 'home_record', 'file_read', 'tool_receipt'])

function criterionSatisfied(criterion: string, details: any): boolean {
  // A real file or successful run proves that object exists, but does not
  // establish an arbitrary natural-language requirement. Each requirement
  // needs an exact owner check; keywords such as "test" or "file" cannot
  // turn one result into proof for every similarly worded requirement.
  return details?.ownerReview?.checks?.some((check: any) =>
    check?.criterion === criterion && check?.met === true && typeof check?.evidence === 'string' && check.evidence.trim())
    ?? false
}

function validateOne(db: DatabaseSync, goal: any, candidate: EvidenceCandidate): { evidence?: VerifiedAchievement; details?: any; reason?: string } {
  if (!candidate || typeof candidate.refId !== 'string' || !candidate.refId.trim() || !evidenceKinds.has(candidate.evidenceKind)) {
    return { reason: '证据引用格式或种类无效' }
  }
  const refId = candidate.refId.trim()
  const now = new Date().toISOString()
  if (candidate.evidenceKind === 'test_exit') {
    // A model-supplied exitCode or arbitrary run ID is not a test result. Test
    // evidence must name a real artifact receipt tied to a completed run.
    const artifact = one(db, "SELECT id,threadId,data FROM messages WHERE id=? AND kind='artifact'", refId)
    if (!artifact || String(artifact.threadId) !== String(goal.workThreadId)) return { reason: '测试产物回执不存在或不属于当前目标话题' }
    let data: any = {}
    try { data = JSON.parse(String(artifact.data || '{}')) } catch {}
    const runId = String(data.runId ?? '')
    const run = runId ? one(db, 'SELECT id,status,taskId FROM runs WHERE id=?', runId) : null
    if (!run || String(run.status) !== 'completed' || Number(data.exitCode ?? data.testExitCode) !== 0)
      return { reason: '没有与成功运行关联的零退出码测试产物回执' }
    const task = run.taskId ? one(db, 'SELECT * FROM tasks WHERE id=?', run.taskId) : null
    if (!task || String(getTask(db, String(task.id)).brief?.goalId ?? '') !== String(goal.id) ||
      String(task.projectId ?? '') !== String(goal.projectId ?? '')) return { reason: '测试运行不属于当前目标或项目' }
    return { evidence: { ...candidate, refId: String(artifact.id), verifiedAt: candidate.verifiedAt || now },
      details: { runStatus: run.status, exitCode: 0, taskId: task.id } }
  }
  if (candidate.evidenceKind === 'task_receipt' || candidate.evidenceKind === 'delivery_check') {
    const taskRow = one(db, 'SELECT * FROM tasks WHERE id=?', refId)
    const runRow = one(db, 'SELECT id,status,taskId FROM runs WHERE id=?', refId)
    const task = taskRow ?? (runRow?.taskId ? one(db, 'SELECT * FROM tasks WHERE id=?', runRow.taskId) : null)
    if (!task) return { reason: '任务或运行不存在' }
    const parsedTask = getTask(db, String(task.id))
    if (String(parsedTask.brief?.goalId ?? '') !== String(goal.id) || String(task.projectId ?? '') !== String(goal.projectId ?? '')) {
      return { reason: '任务不属于当前目标或项目' }
    }
    const view = taskView(db, String(task.id))
    const run = runRow ?? view.run
    if (!run || String(run.status) !== 'completed') return { reason: '任务运行尚未真实完成' }
    if (candidate.evidenceKind === 'delivery_check') {
      return { evidence: { ...candidate, refId: String(task.id), verifiedAt: candidate.verifiedAt || now }, details: { runId: run.id, runStatus: run.status } }
    }
    return { evidence: { ...candidate, refId: String(run.id), verifiedAt: candidate.verifiedAt || now }, details: { runStatus: run.status, taskId: task.id } }
  }
  if (candidate.evidenceKind === 'home_record') {
    const record = one(db, 'SELECT id,project_id,forgotten FROM records WHERE id=?', refId)
    if (!record || Number(record.forgotten) === 1 || String(record.project_id ?? '') !== String(goal.projectId ?? '')) return { reason: '毛球之家记录不存在或不属于当前项目' }
    return { evidence: { ...candidate, verifiedAt: candidate.verifiedAt || now }, details: record }
  }
  const message = one(db, 'SELECT id,threadId,data,kind FROM messages WHERE id=?', refId)
  if (!message || String(message.threadId) !== String(goal.workThreadId) || !['tool', 'message', 'artifact'].includes(String(message.kind))) return { reason: '工具或文件回执不存在或不属于当前目标话题' }
  let data: any = {}
  try { data = JSON.parse(String(message.data || '{}')) } catch {}
  if (data.goalId !== goal.id || data.ok === false) return { reason: '工具回执未由当前目标成功产生' }
  return { evidence: { ...candidate, verifiedAt: candidate.verifiedAt || now }, details: data }
}

export function verifyGoalEvidence(db: DatabaseSync, dir: string, goal: any, candidates: EvidenceCandidate[]): { verified: VerifiedAchievement[]; unverified: UnverifiedClaim[]; details: any[] } {
  const verified: VerifiedAchievement[] = []
  const unverified: UnverifiedClaim[] = []
  const details: any[] = []
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const result = validateOne(db, goal, candidate)
    if (result.evidence?.evidenceKind === 'delivery_check' && result.details) {
      const task = getTask(db, String(result.evidence.refId))
      const runId = String(result.details.runId ?? '')
      result.details = checkDelivery(db, dir, task, runId || undefined, chatPolicy(dir).readRoots, true)
      if (result.details.ownerReview) {
        const review = one(db, "SELECT id,role,kind,data FROM messages WHERE id=?", result.details.ownerReview)
        let reviewData: any = {}
        try { reviewData = JSON.parse(String(review?.data ?? '{}')) } catch {}
        result.details.ownerReview = review?.role === 'user' && review.kind === 'review'
          ? { checks: Array.isArray(reviewData.checks) ? reviewData.checks : [] }
          : null
      }
      if (!result.details.files.some((file: any) => file.status === 'readable') && !result.details.materials.some((item: any) => item.status === 'available') && !result.details.ownerReview) {
        result.evidence = undefined
        result.reason = '没有可读成果、可访问引用或所有者验收记录'
      }
    }
    if (result.evidence) { verified.push(result.evidence); details.push({ evidence: result.evidence, details: result.details }) }
    else unverified.push({ summary: `${candidate?.summary ?? '模型提供的证据'}：${result.reason ?? '无法核对'}`, source: 'model', observedAt: new Date().toISOString() })
  }
  return { verified, unverified, details }
}

export function evidenceCoversCriteria(criteria: string[], verified: VerifiedAchievement[], details: any[]): boolean {
  if (!verified.length) return false
  return criteria.every(criterion => details.some(result => criterionSatisfied(criterion, result.details)))
}
