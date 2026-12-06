import type { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { must, one, unpack } from '../db/primitives.ts'
import { homeRead, latestRun } from '../tasks/index.ts'
import { allowedRoot, localFiles } from './files.ts'
import { verifyDeliverableOnDisk } from '../deliverables/index.ts'

function within(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function checkDelivery(
  db: DatabaseSync,
  dir: string,
  task: any,
  runId?: string,
  roots: string[] = [],
  includeExcerpt = false,
  includeDigest = false
) {
  const run = runId
    ? must(db, 'SELECT id,status,instanceId FROM runs WHERE id=? AND taskId=?', runId, task.id)
    : latestRun(db, task.workThreadId)
  const receipts = run
    ? db
        .prepare(
          `SELECT id,kind,data,refs FROM messages WHERE threadId=? AND json_extract(data,'$.runId')=?
    AND (kind IN ('artifact','completed','failed') OR json_extract(data,'$.type') IN ('handoff','delivery'))
    ORDER BY rowid DESC LIMIT 20`
        )
        .all(task.workThreadId, run.id)
        .map(r => unpack(r, ['data', 'refs']))
    : []
  const paths = new Map<string, string>()
  const links = new Map<string, { type: string; id: string }>()
  for (const receipt of receipts) {
    const { data, refs } = receipt
    const reported = data.delivery?.paths ?? data.paths
    for (const path of [
      receipt.kind === 'artifact' ? data.path : undefined,
      ...(Array.isArray(reported) ? reported.slice(0, 15) : [])
    ]) {
      if (typeof path === 'string' && path.length <= 600 && !paths.has(path) && paths.size < 12) paths.set(path, receipt.id)
    }
    for (const ref of [
      ...(Array.isArray(refs) ? refs : []),
      ...(Array.isArray(data.attachmentIds) ? data.attachmentIds.map((id: string) => ({ type: 'attachment', id })) : [])
    ]) {
      if (typeof ref?.id === 'string' && ['attachment', 'source', 'record'].includes(ref.type) && links.size < 10) {
        links.set(ref.type + ':' + ref.id, ref)
      }
    }
  }
  const instance = run && one(db, 'SELECT nodeId,workspaceRef FROM instances WHERE id=?', run.instanceId)
  const workspace =
    instance?.nodeId === 'local' && instance.workspaceRef === task.brief.workspaceRef && isAbsolute(instance.workspaceRef)
      ? resolve(instance.workspaceRef)
      : null
  const localRoots = workspace
    ? roots.flatMap(root => {
        try {
          return [allowedRoot(root, dir)]
        } catch {
          return []
        }
      })
    : []
  const files = [...paths].map(([path, receiptId]) => {
    if (workspace) {
      const target = resolve(workspace, path)
      for (const root of localRoots) {
        if (!within(workspace, target) || !within(root, target)) continue
        try {
          const file = localFiles(root, relative(root, target), 'archive', undefined, includeDigest)
          if (!('text' in file) || typeof file.text !== 'string' || !file.text.trim()) continue
          return {
            path,
            receiptId,
            status: 'readable',
            bytes: file.bytes,
            ...(file.digest ? { digest: file.digest } : {}),
            ...(includeExcerpt ? { excerpt: file.text.slice(0, 500) } : {})
          }
        } catch {}
      }
    }
    return { path, receiptId, status: 'unverified' }
  })
  const materials = [...links.values()].map(({ type, id }) => {
    try {
      const item = homeRead(db, dir, '/' + type + 's/' + encodeURIComponent(id), task.projectId, 'meta=1')
      if (
        !item ||
        (type === 'record'
          ? item.projectId !== task.projectId
          : task.projectId
            ? !item.projectIds?.includes(task.projectId)
            : item.projectIds?.length || item.endpointIds?.length)
      ) {
        return { type, id, status: 'unverified' }
      }
      if (type === 'attachment') {
        const stored = lstatSync(join(dir, 'attachments', item.id))
        if (!stored.isFile() || stored.size <= 0 || stored.size !== item.size) return { type, id, status: 'unverified' }
      }
      return { type, id, status: 'available', title: item.name ?? item.title, bytes: item.size }
    } catch {
      return { type, id, status: 'unverified' }
    }
  })
  const deliverables = run
    ? db
        .prepare(
          `SELECT id,title,format FROM deliverables WHERE taskId=? AND runId=? AND projectId IS ?
    AND status='verified' ORDER BY rowid DESC LIMIT 12`
        )
        .all(task.id, run.id, task.projectId)
        .map(({ id, title, format }) => {
          try {
            const check = verifyDeliverableOnDisk(db, dir, String(id))
            const verified = check.ok && check.verification?.sha256 === check.liveVerification.sha256
            return { id, title, format, status: verified ? 'verified' : 'unverified', verification: check.liveVerification }
          } catch {
            return { id, title, format, status: 'unverified' }
          }
        })
    : []
  return {
    taskId: task.id,
    runId: run?.id ?? null,
    runStatus: run?.status ?? null,
    reportIds: receipts.filter(r => r.kind !== 'artifact').map(r => r.id),
    files,
    materials,
    deliverables,
    criteria: task.brief.doneWhen ?? [],
    ownerReview: run
      ? (one(
          db,
          `SELECT id FROM messages WHERE threadId=? AND taskId=?
      AND role='user' AND kind='review' AND json_extract(data,'$.runId')=? ORDER BY rowid DESC LIMIT 1`,
          task.workThreadId,
          task.id,
          run.id
        )?.id ?? null)
      : null
  }
}

export type SubbotAcceptanceResult = {
  status: 'completed' | 'awaiting_review' | 'partial' | 'blocked' | 'failed'
  verificationMode: 'objective' | 'model_review' | 'user_review' | 'none'
  delivery: ReturnType<typeof checkDelivery>
  objectiveSatisfied: boolean
  missingRequirements: string[]
  reportSuppressedOrTimedOut: boolean
  deterministicSummary?: string
}

const EXTERNAL_ACTION_PATTERN =
  /(发送邮件|对外发布|公开提交|提交表单|推送远程|外部发送|发布到|\b(publish|submit form|send email|post to|deploy)\b)/i

export function evaluateSubbotTaskAcceptance(
  db: DatabaseSync,
  dir: string,
  task: any,
  runId: string,
  options: { text?: string; reportTimedOut?: boolean; authRevoked?: boolean; cancelled?: boolean; roots?: string[] } = {}
): SubbotAcceptanceResult {
  const text = String(options.text ?? '')
  const reportTimedOut = options.reportTimedOut === true
  const delivery = checkDelivery(db, dir, task, runId, options.roots ?? [])

  if (options.cancelled) {
    return {
      status: 'failed',
      verificationMode: 'none',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: ['任务已取消'],
      reportSuppressedOrTimedOut: reportTimedOut
    }
  }
  if (options.authRevoked) {
    return {
      status: 'blocked',
      verificationMode: 'none',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: ['执行期间授权已撤销或变化'],
      reportSuppressedOrTimedOut: reportTimedOut
    }
  }

  // 1. Unanswered question/blocked message always keeps task blocked.
  if (
    one(
      db,
      `SELECT 1 FROM bot_messages b WHERE b.taskId=? AND b.runId=? AND b.senderBotId=? AND b.recipientBotId='main'
    AND b.kind IN ('question','blocked') AND NOT EXISTS(SELECT 1 FROM bot_messages a WHERE a.replyTo=b.id AND a.kind='reply') LIMIT 1`,
      task.id,
      runId,
      task.instanceId
    )
  ) {
    return {
      status: 'blocked',
      verificationMode: 'none',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: ['存在未答复的协调问题或阻塞事项'],
      reportSuppressedOrTimedOut: reportTimedOut
    }
  }

  // 2. Spec drift check: outdated project spec must never auto-complete.
  const specOutdated =
    Number(one(db, "SELECT COALESCE(json_extract(supervisionState,'$.specOutdated'), 0) AS v FROM tasks WHERE id=?", task.id)?.v ?? 0) === 1
  if (specOutdated) {
    return {
      status: 'awaiting_review',
      verificationMode: 'user_review',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: ['项目权威规范已更新，须按新版本重新核对'],
      reportSuppressedOrTimedOut: reportTimedOut
    }
  }

  // 3. Unrecovered failed side effects or unsettled async side effects prevent objective completion.
  const failedEffect = one(
    db,
    `SELECT 1 FROM messages failed WHERE failed.taskId=? AND failed.kind='tool'
    AND json_extract(failed.data,'$.runId')=? AND json_extract(failed.data,'$.ok')=0
    AND json_extract(failed.data,'$.tool') IN ('deliverable_create','deliverable_update','document_convert','document_render',
      'local_files_write','local_files_edit','home_record_save','home_record_update','bot_message_send')
    AND NOT EXISTS(SELECT 1 FROM messages recovery WHERE recovery.rowid>failed.rowid AND recovery.taskId=failed.taskId
      AND json_extract(recovery.data,'$.runId')=? AND json_extract(recovery.data,'$.tool')=json_extract(failed.data,'$.tool')
      AND json_extract(recovery.data,'$.fingerprint')=json_extract(failed.data,'$.fingerprint')
      AND json_extract(recovery.data,'$.ok')=1) LIMIT 1`,
    task.id,
    runId,
    runId
  )
  const unsettledAsync = one(
    db,
    `SELECT 1 FROM messages started WHERE started.taskId=? AND json_extract(started.data,'$.runId')=?
    AND json_extract(started.data,'$.started')=1 AND json_extract(started.data,'$.ok') IS NULL
    AND NOT EXISTS(SELECT 1 FROM messages settled WHERE settled.rowid>started.rowid AND settled.taskId=started.taskId
      AND json_extract(settled.data,'$.runId')=? AND json_extract(settled.data,'$.fingerprint')=json_extract(started.data,'$.fingerprint')
      AND json_extract(settled.data,'$.ok') IS NOT NULL) LIMIT 1`,
    task.id,
    runId,
    runId
  )
  if (failedEffect || unsettledAsync) {
    return {
      status: 'partial',
      verificationMode: 'objective',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: [failedEffect ? '存在未恢复的写入或协作副作用失败' : '存在结果未明的异步工具操作'],
      reportSuppressedOrTimedOut: reportTimedOut
    }
  }

  // 4. Objective deliverable / artifact verification bound to this exact (taskId, runId).
  const goalText = String(task.goal ?? '')
  const requestedFormat = goalText.match(/\b(docx|pdf|xlsx|pptx|markdown)\b/i)?.[1]?.toLowerCase()
  const fileTask = /(文件|交付物|\bfiles?\b|\bartifacts?\b)/i.test(goalText) || Boolean(requestedFormat)
  const requestsArtifact =
    fileTask && /(生成|创建|写入|保存|导出|转换为|交付|\b(create|generate|write|save|export|convert|deliver)\b)/i.test(goalText)
  const requiresExternalAction = EXTERNAL_ACTION_PATTERN.test(goalText)
  const expectedFormat = requestedFormat === 'markdown' ? 'md' : requestedFormat
  const matchedDeliverables = delivery.deliverables.filter(
    item => item.status === 'verified' && (!expectedFormat || item.format === expectedFormat)
  )
  const verifiedDeliverableOk = !requestsArtifact || matchedDeliverables.length > 0
  const hasManualCriteria = Array.isArray(task.brief?.doneWhen) && task.brief.doneWhen.length > 0 && !delivery.ownerReview
  const hasEmptyFinalText = !text.trim() || text === '（本轮已完成执行，无补充文本）'

  // 5. Explicit manual/subjective doneWhen always waits for review.
  if (hasManualCriteria) {
    return {
      status: 'awaiting_review',
      verificationMode: 'user_review',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: ['存在待验收条件，需人工或授权审阅确认'],
      reportSuppressedOrTimedOut: reportTimedOut || hasEmptyFinalText
    }
  }

  // 6. Objective artifact requirement missing.
  if (requestsArtifact && !verifiedDeliverableOk) {
    return {
      status: reportTimedOut ? 'failed' : 'awaiting_review',
      verificationMode: 'objective',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: [`缺少本轮已核验的${expectedFormat ? ' ' + expectedFormat.toUpperCase() : ''} 交付物`],
      reportSuppressedOrTimedOut: reportTimedOut || hasEmptyFinalText
    }
  }

  // 7. Report timed out or empty final text: only complete when objective artifact checks are fully satisfied
  //    AND no external send/publish obligation remains.
  if (reportTimedOut || hasEmptyFinalText) {
    if (requestsArtifact && verifiedDeliverableOk && matchedDeliverables.length > 0 && !requiresExternalAction) {
      const summaryItems = matchedDeliverables
        .slice(0, 3)
        .map(item => {
          const bytes = item.verification?.bytes ?? 0
          const digest = item.verification?.sha256 ? String(item.verification.sha256).slice(0, 12) : 'verified'
          return `《${item.title}》（${String(item.format).toUpperCase()} · ${bytes} 字节 · SHA-256 ${digest}）`
        })
        .join('、')
      const note = reportTimedOut
        ? '最终模型文字汇报超时，但宿主已客观核验本轮全部必需交付物，按客观验收结果生成确定性完成回执。'
        : '模型未附带额外文字说明，宿主已客观核验本轮全部必需交付物并确认完成。'
      return {
        status: 'completed',
        verificationMode: 'objective',
        delivery,
        objectiveSatisfied: true,
        missingRequirements: [],
        reportSuppressedOrTimedOut: true,
        deterministicSummary: `宿主客观验收通过：${summaryItems}。${note}`
      }
    }
    return {
      status: reportTimedOut ? 'failed' : 'partial',
      verificationMode: requestsArtifact ? 'objective' : 'none',
      delivery,
      objectiveSatisfied: false,
      missingRequirements: [
        requiresExternalAction
          ? '任务包含对外发送或发布要求，不能仅凭文件产物判定完成'
          : reportTimedOut
            ? '最终汇报超时且缺少可自动判定完成的客观验收规则'
            : '模型返回空回复且缺少可自动判定完成的客观验收规则'
      ],
      reportSuppressedOrTimedOut: true
    }
  }

  return {
    status: 'completed',
    verificationMode: requestsArtifact ? 'objective' : 'none',
    delivery,
    objectiveSatisfied: true,
    missingRequirements: [],
    reportSuppressedOrTimedOut: false
  }
}

export function subbotTaskCompletionStatus(db: DatabaseSync, dir: string, task: any, runId: string, text: string) {
  return evaluateSubbotTaskAcceptance(db, dir, task, runId, { text }).status
}
