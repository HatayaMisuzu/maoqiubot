import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, inTransaction, must, one, required } from '../db/primitives.ts'
import { message } from '../tasks/index.ts'
import type { ToolCall, ToolExchange } from './provider.ts'
import { readLocal } from './model-settings.ts'
import type { ChatCheckpoint } from './budget.ts'
import { ensureExecutionProgress } from './execution-guard.ts'

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60_000
export const HIGH_RISK_APPROVAL_TTL_MS = 10 * 60_000

const HIGH_RISK_APPROVAL_TOOLS = new Set([
  'plugin_activate',
  'plugin_switch',
  'plugin_scaffold',
  'plugin_runtime_test',
  'workbench_policy_manage',
  'workbench_optimization_manage',
  'bot_desktop_save',
  'bot_desktop_reconnect',
  'memory_forget',
  'home_project_directory',
  'home_workspace_register',
  'bot_workspaces'
])

export function isHighRiskApprovalTool(tool: string, args?: Record<string, unknown>): boolean {
  if (HIGH_RISK_APPROVAL_TOOLS.has(tool)) return true
  if (tool === 'workbench_model_manage') return !['list', 'test', 'discover', 'probe_capability'].includes(String(args?.action))
  if (tool === 'agent_model_manage') return ['apply', 'rollback', 'update_defaults'].includes(String(args?.action)) ||
    args?.action === 'route' && args.allowLocalSwitch === true ||
    ['select', 'reset'].includes(String(args?.action)) && ['thread', 'instance'].includes(String(args?.scope))
  if (tool === 'utility_daily' && args?.action === 'delete') return true
  if (tool === 'subbot_manage' && args?.action === 'delete') return true
  if (tool === 'automation_manage' && args?.action === 'delete') return true
  if (tool === 'goal_manage' && args?.action === 'delete') return true
  if (tool === 'workbench_context_manage' && args?.action === 'reset_context') return true
  if (tool.startsWith('mcp__') || tool.includes('__')) return true
  return false
}

export function approvalTtlForTool(tool: string, policy?: { approvalTtlMs?: number }, args?: Record<string, unknown>): number {
  const configured = typeof policy?.approvalTtlMs === 'number' && Number.isSafeInteger(policy.approvalTtlMs)
    ? Math.max(60_000, Math.min(86_400_000, policy.approvalTtlMs))
    : DEFAULT_APPROVAL_TTL_MS
  if (isHighRiskApprovalTool(tool, args)) {
    return Math.min(configured, HIGH_RISK_APPROVAL_TTL_MS)
  }
  return configured
}

export function approvalReasonForTool(tool: string, args: Record<string, unknown>): string {
  if (tool === 'plugin_activate' || tool === 'plugin_switch') return '涉及插件代码版本激活或回退，需核对 SHA-256 摘要与网络/代码信任。'
  if (tool === 'plugin_scaffold' || tool === 'plugin_runtime_test') return '涉及新建或执行扩展插件代码。'
  if (tool === 'workbench_policy_manage' || tool === 'workbench_model_manage' || tool === 'workbench_optimization_manage') {
    return '涉及工作台权限边界、模型数据外传或全局配置修改。'
  }
  if (tool === 'local_files_write' || tool === 'local_files_edit' || tool === 'deliverable_create' || tool === 'deliverable_update') {
    return '涉及向本机授权目录写入或修改文件。'
  }
  if (tool === 'subbot_manage' || tool === 'team_manage') {
    return '涉及小毛球或协作小组管理，当前操作超出已开启的自主协作预授权范围。'
  }
  if (tool === 'task_delegate' || tool === 'task_control') {
    return '涉及任务委派或运行控制，当前操作不在例行协作豁免范围内。'
  }
  if (tool === 'automation_manage' || tool === 'goal_manage') {
    return '涉及后台定时计划或持续目标的创建、修改或删除。'
  }
  if (tool === 'memory_forget' || tool === 'memory_save' || tool === 'memory_update') {
    return '涉及长期个人记忆的新增、修改或遗忘。'
  }
  if (tool === 'thread_share') return '涉及将历史上下文分享至目标话题。'
  if (tool === 'project_spec_manage') return '涉及修改项目权威共享规范，将影响项目内所有协作者。'
  if (tool === 'utility_daily' && args.action === 'delete') return '涉及删除待办或提醒记录。'
  return '该操作会产生持久状态变更或外部影响，需所有者核对后执行。'
}

export function approvalTurnScopeKey(tool: string, projectId: string | null, executorId: string): string {
  return `${executorId}|${projectId ?? 'personal'}|${tool}`
}

export type Operation = {
  id: string
  tool: string
  args: string
  stamp: string
  expires: number
  approved?: boolean
  expired?: boolean
  expiredAt?: number
  notifiedExpired?: boolean
  stale?: boolean
  staleReason?: string
  riskLevel?: 'low' | 'medium' | 'high'
  reason?: string
  approvalScope?: 'once' | 'turn_tool_scope'
  scopeKey?: string
  call?: ToolCall
  executorKind?: 'main_bot' | 'subbot'
  executorId?: string
  initiator?: string
  projectId?: string | null
  taskId?: string | null
  pluginRevision?: number
  objectRevision?: Record<string, number>
  pluginAuthorization?: { digest: string; trustCode: boolean; allowNetwork: boolean }
  continuation?: { steps: number; seen: string[]; toolResults: unknown[]; exchanges: ToolExchange[] }
}

export function captureObjectRevisions(db: DatabaseSync, tool: string, args: Record<string, unknown>, executorId?: string): Record<string, number> | undefined {
  const revs: Record<string, number> = {}
  if (tool === 'subbot_manage' && typeof args.id === 'string' && args.id) {
    const row = one(db, 'SELECT revision FROM subbots WHERE id=?', args.id)
    if (row) revs[`subbot:${args.id}`] = Number(row.revision ?? 0)
  }
  if (executorId && executorId !== 'main') {
    const row = one(db, 'SELECT revision FROM subbots WHERE id=?', executorId)
    if (row) revs[`subbot:${executorId}`] = Number(row.revision ?? 0)
  }
  if (tool === 'goal_manage' && typeof args.id === 'string' && args.id) {
    const row = one(db, 'SELECT revision FROM goals WHERE id=?', args.id)
    if (row) revs[`goal:${args.id}`] = Number(row.revision ?? 0)
  }
  if (tool === 'automation_manage' && typeof args.id === 'string' && args.id) {
    const row = one(db, 'SELECT revision FROM automation_schedules WHERE id=?', args.id)
    if (row) revs[`schedule:${args.id}`] = Number(row.revision ?? 0)
  }
  return Object.keys(revs).length ? revs : undefined
}

export function checkObjectRevisionMismatch(db: DatabaseSync, expected?: Record<string, number>): string | null {
  if (!expected) return null
  for (const [key, rev] of Object.entries(expected)) {
    const [kind, targetId] = key.split(':')
    if (!targetId) continue
    const table = kind === 'subbot' ? 'subbots' : kind === 'goal' ? 'goals' : kind === 'schedule' ? 'automation_schedules' : null
    if (!table) continue
    const row = one(db, `SELECT revision FROM ${table} WHERE id=?`, targetId)
    if (!row) return `关联对象 ${key} 已不存在`
    if (Number(row.revision ?? 0) !== Number(rev)) {
      return `关联对象 ${key} 版本已由 ${rev} 变更为 ${row.revision}`
    }
  }
  return null
}

export function proposeOperation(db: DatabaseSync, job: any, operation: Operation) {
  let parsedArgs: Record<string, unknown> = {}
  try { parsedArgs = JSON.parse(operation.args) } catch {}
  const highRisk = isHighRiskApprovalTool(operation.tool, parsedArgs)
  const objectRevision = operation.objectRevision ?? captureObjectRevisions(db, operation.tool, parsedArgs, operation.executorId)
  const enriched: Operation = {
    ...operation,
    riskLevel: operation.riskLevel ?? (highRisk ? 'high' : 'medium'),
    reason: operation.reason ?? approvalReasonForTool(operation.tool, parsedArgs),
    scopeKey: operation.scopeKey ?? approvalTurnScopeKey(operation.tool, operation.projectId ?? null, operation.executorId ?? 'main'),
    ...(objectRevision ? { objectRevision } : {})
  }
  db.prepare("UPDATE chat_jobs SET operation=?,status='awaiting_approval' WHERE id=?").run(JSON.stringify(enriched), job.id)
  changed(db, 'chat', { threadId: job.threadId, messageId: job.messageId, status: 'awaiting_approval' })
}

export function resolveOperation(db: DatabaseSync, b: any, dir?: string) {
  const messageId = required(b.messageId, 'messageId')
  if (typeof b.approved !== 'boolean') fail('请确认或拒绝这项操作')
  const job = must(db, "SELECT * FROM chat_jobs WHERE messageId=? AND status='awaiting_approval'", messageId)
  const operation = JSON.parse(job.operation) as Operation
  if (required(b.approvalId, 'approvalId') !== operation.id) fail('确认内容已改变，请重新查看', 409)
  const isExpired = Boolean(operation.expired || operation.expires < Date.now())
  if (b.approved) {
    const revMismatch = checkObjectRevisionMismatch(db, operation.objectRevision)
    if (revMismatch) {
      fail(`旧审批已失效（${revMismatch}），不会执行过期请求，请按最新状态重新评估`, 409)
    }
    if (isExpired && b.refresh !== true) {
      fail('该操作确认已过期，请重新核对参数后刷新确认，或取消本轮', 409)
    }
    const args = JSON.parse(operation.args) as Record<string, unknown>
    const requiresPluginAuthorization = operation.tool === 'plugin_activate' ||
      operation.tool === 'plugin_switch' && args.action === 'rollback'
    let pluginAuthorization: Operation['pluginAuthorization']
    if (requiresPluginAuthorization) {
      const submitted = b.pluginAuthorization
      if (!submitted || submitted.digest !== args.digest || typeof submitted.trustCode !== 'boolean' || typeof submitted.allowNetwork !== 'boolean')
        fail('插件授权须在查看版本摘要与差异后明确选择', 403)
      pluginAuthorization = { digest: submitted.digest, trustCode: submitted.trustCode, allowNetwork: submitted.allowNetwork }
    }
    const highRisk = isHighRiskApprovalTool(operation.tool, args)
    const policy = dir ? readLocal<{ approvalTtlMs?: number }>(dir, 'chat-policy.json', {}) : {}
    const nextExpires = isExpired
      ? Date.now() + approvalTtlForTool(operation.tool, policy, args)
      : operation.expires
    const requestedScope = b.scope === 'turn_tool_scope' && !highRisk ? 'turn_tool_scope' : 'once'
    const nextOp: Operation = {
      ...operation,
      approved: true,
      expired: false,
      expiredAt: undefined,
      expires: nextExpires,
      approvalScope: requestedScope,
      ...(pluginAuthorization ? { pluginAuthorization } : {})
    }
    db.prepare("UPDATE chat_jobs SET operation=?,status='queued' WHERE id=?")
      .run(JSON.stringify(nextOp), job.id)
    changed(db, 'chat', { threadId: job.threadId, messageId, status: 'queued' })
    return { messageId, status: 'queued', decision: 'approved', operationId: operation.id, tool: operation.tool }
  }

  // Rejecting an operation is NOT cancelling the entire task unless cancelTurn === true.
  const cancelTurn = b.cancelTurn === true
  const reasonText = typeof b.reason === 'string' && b.reason.trim()
    ? b.reason.trim().slice(0, 400)
    : '用户已拒绝本项操作'
  const signature = createHash('sha256').update(operation.tool + '\u0000' + operation.args).digest('hex')

  if (cancelTurn) {
    db.prepare("UPDATE chat_jobs SET operation=NULL,inFlight=NULL,status='cancelled' WHERE id=?").run(job.id)
    message(db, job.threadId, 'system', 'activity', `已拒绝这项操作并取消本轮任务（${reasonText}）`, {
      replyTo: messageId,
      rejectedOperation: operation.tool,
      approvalId: operation.id,
      cancelledTurn: true
    })
    changed(db, 'chat', { threadId: job.threadId, messageId, status: 'cancelled' })
    return { messageId, status: 'cancelled', decision: 'rejected_and_cancelled', operationId: operation.id, tool: operation.tool }
  }

  let checkpoint: ChatCheckpoint
  try {
    checkpoint = typeof job.checkpoint === 'string'
      ? JSON.parse(job.checkpoint)
      : {
          steps: operation.continuation?.steps ?? 0,
          seen: operation.continuation?.seen ?? [],
          toolResults: operation.continuation?.toolResults ?? [],
          exchanges: operation.continuation?.exchanges ?? [],
          softStepLimit: 25,
          hardStepLimit: 120,
          consecutiveFailures: 0
        }
  } catch {
    checkpoint = {
      steps: operation.continuation?.steps ?? 0,
      seen: operation.continuation?.seen ?? [],
      toolResults: operation.continuation?.toolResults ?? [],
      exchanges: operation.continuation?.exchanges ?? [],
      softStepLimit: 25,
      hardStepLimit: 120,
      consecutiveFailures: 0
    }
  }
  checkpoint.rejectedOperations = [
    ...(Array.isArray(checkpoint.rejectedOperations) ? checkpoint.rejectedOperations : []),
    {
      approvalId: operation.id,
      tool: operation.tool,
      fingerprint: signature,
      reason: reasonText,
      at: new Date().toISOString(),
      ...(operation.objectRevision ? { objectRevision: operation.objectRevision } : {})
    }
  ].slice(-30)
  if (!checkpoint.seen.includes(signature)) checkpoint.seen.push(signature)
  const progress = ensureExecutionProgress(checkpoint.progress)
  progress.blockedDependencies = [
    ...progress.blockedDependencies.filter(d => d.tool !== operation.tool),
    {
      capability: operation.tool,
      tool: operation.tool,
      reason: reasonText,
      nextAction: '该操作已被用户拒绝，请勿重复申请或绕过；如存在无需该操作的后续工作请继续推进，若整体目标完全依赖此操作则诚实汇报阻塞。',
      at: new Date().toISOString()
    }
  ].slice(-20)
  checkpoint.progress = progress

  const rejectionOutcome = {
    tool: operation.tool,
    ok: false,
    executed: false,
    replayed: false,
    rejectedByUser: true,
    errorCategory: 'rejected_by_user',
    retryable: false,
    error: `用户已拒绝操作 ${operation.tool}：${reasonText}`,
    hint: '不得再次执行、改写参数绕过或借其他 Bot 执行被拒绝的操作；请继续推进其他独立合法工作，或明确报告阻塞。'
  }
  if (operation.call) {
    checkpoint.exchanges = [...(checkpoint.exchanges ?? []), { call: operation.call, result: rejectionOutcome }]
  } else {
    checkpoint.toolResults = [...(checkpoint.toolResults ?? []), rejectionOutcome]
  }

  inTransaction(db, () => {
    db.prepare("UPDATE chat_jobs SET operation=NULL,inFlight=NULL,checkpoint=?,status='queued' WHERE id=?")
      .run(JSON.stringify(checkpoint), job.id)
    message(db, job.threadId, 'system', 'tool', `${operation.tool} · 已拒绝（${reasonText}）`, {
      replyTo: messageId,
      tool: operation.tool,
      fingerprint: signature,
      approvalId: operation.id,
      ok: false,
      executed: false,
      rejectedByUser: true,
      errorCategory: 'rejected_by_user',
      error: rejectionOutcome.error
    })
    message(db, job.threadId, 'system', 'activity', `已拒绝这项操作（${operation.tool}），本轮其余未依赖任务将继续推进。`, {
      replyTo: messageId,
      rejectedOperation: operation.tool,
      approvalId: operation.id
    })
  })
  changed(db, 'chat', { threadId: job.threadId, messageId, status: 'queued', decision: 'rejected' })
  return { messageId, status: 'queued', decision: 'rejected', operationId: operation.id, tool: operation.tool }
}

export function pendingChat(db: DatabaseSync, threadId: string) {
  const nowMs = Date.now()
  return db.prepare(`SELECT messageId,status,operation,checkpoint FROM chat_jobs WHERE threadId=?
    AND status IN ('queued','working','awaiting_approval','budget_paused') ORDER BY id`).all(threadId).map(({ messageId, status, operation, checkpoint }) => {
    const data = status === 'awaiting_approval' && typeof operation === 'string' ? JSON.parse(operation) as Operation : null
    const budget = status === 'budget_paused' && typeof checkpoint === 'string' ? JSON.parse(checkpoint) : null
    const parsedArgs = data ? JSON.parse(data.args) : undefined
    const highRisk = data ? isHighRiskApprovalTool(data.tool, parsedArgs) : false
    return {
      messageId,
      status,
      proposal: data ? {
        id: data.id,
        tool: data.tool,
        arguments: parsedArgs,
        expires: data.expires,
        expired: Boolean(data.expired || data.expires <= nowMs),
        riskLevel: data.riskLevel ?? (highRisk ? 'high' : 'medium'),
        reason: data.reason ?? approvalReasonForTool(data.tool, parsedArgs ?? {}),
        allowTurnScope: !highRisk,
        executorKind: data.executorKind ?? 'main_bot',
        executorId: data.executorId ?? 'main',
        initiator: data.initiator ?? 'owner'
      } : undefined,
      budget: budget ? { used: budget.steps, softLimit: budget.softStepLimit, hardLimit: budget.hardStepLimit } : undefined
    }
  })
}

export function expireApprovals(db: DatabaseSync) {
  const nowMs = Date.now()
  inTransaction(db, () => {
    const due = db.prepare(`
      SELECT id, threadId, messageId, operation FROM chat_jobs
      WHERE status='awaiting_approval'
        AND json_extract(operation,'$.expires')<=?
        AND COALESCE(json_extract(operation,'$.notifiedExpired'), 0)=0
    `).all(nowMs) as { id: number; threadId: string; messageId: string; operation: string }[]
    for (const row of due) {
      let op: Operation
      try { op = JSON.parse(row.operation) as Operation } catch { continue }
      op.expired = true
      op.expiredAt = nowMs
      op.notifiedExpired = true
      db.prepare("UPDATE chat_jobs SET operation=? WHERE id=? AND status='awaiting_approval'")
        .run(JSON.stringify(op), row.id)
      message(
        db,
        String(row.threadId),
        'system',
        'activity',
        '操作确认已过期，本轮已完成的进度与回执已保留。可重新核对并确认继续，或取消本轮。',
        { replyTo: row.messageId, approvalExpired: true, approvalId: op.id }
      )
      changed(db, 'chat', { threadId: row.threadId, messageId: row.messageId, status: 'awaiting_approval', expired: true })
    }
  })
}
