import type { ChatCheckpoint } from './budget.ts'
import type { DatabaseSync } from 'node:sqlite'
import { one } from '../db/primitives.ts'
import { canRefreshReadReceipt, readReceiptRefreshMs, type ExecutionProgressState } from './execution-guard.ts'

type Receipt = {
  id: string
  ok: boolean
  result?: unknown
  error?: string
  errorCategory?: string
  hint?: string
  emptyResult?: boolean
  rejectedByUser?: boolean
  stateRevision?: string
  executedAt?: number
  webResult?: unknown
}

// Scope is rechecked by the caller before any receipt lookup. Include the last
// relevant change, even when a different chat updated the same material.
export function receiptRevision(db: DatabaseSync, tool: string, scope: string, progress: ExecutionProgressState) {
  const material = /^(home_|memory_|history_|bot_memory|project_|shared_)/.test(tool)
    ? one(db, "SELECT max(cursor) AS revision FROM events WHERE kind IN ('home','memory','project','shared_material','context')")?.revision
    : 0
  return [scope, progress.writeRevision, material].join(':')
}

function replay(progress: ExecutionProgressState, tool: string, prior: Receipt | null, retrySafe: boolean, revision: string, now: number) {
  if (prior && canRefreshReadReceipt(prior, { retrySafe, stateRevision: revision, now, refreshAfterMs: readReceiptRefreshMs(tool) })) return
  if (!prior && retrySafe) return
  progress.receiptReplays++
  progress.consecutiveEmptyOrReplay++
  progress.stepsWithoutProgress++
  const common = { tool, executed: false, replayed: true, duplicateReceipt: true, originalReceiptId: prior?.id }
  if (prior?.ok) return {
    ...common, ok: true as const, result: prior.result, emptyResult: prior.emptyResult === true,
    hint: retrySafe ? '该查询已返回原回执，请利用已有结果推进。' : '该操作已提交并返回原回执，切勿重复提交。'
  }
  progress.consecutiveSameError++
  return { ...common, ok: false as const, retryable: false, rejectedByUser: prior?.rejectedByUser,
    errorCategory: prior ? prior.errorCategory ?? 'execution_error' : 'uncertain_write',
    error: prior?.error ?? '无法核对旧操作的持久回执，未重复执行。请检查实际结果。',
    hint: prior?.hint ?? '请核对原操作或改用其他已授权路径。' }
}

export function chatReplay(db: DatabaseSync, threadId: string, replyTo: string, seen: Set<string>, signature: string,
  progress: ExecutionProgressState, tool: string, retrySafe: boolean, revision: string, webResult?: (value: any) => unknown) {
  if (!seen.has(signature)) {
    // Earlier subbot versions hashed raw JSON and cannot reconstruct canonical
    // arguments from the stored digest. Never assume an unmatched write is new.
    if (retrySafe || ![...seen].some(key => !key.startsWith('v2:'))) return
    const old = one(db, `SELECT 1 FROM messages WHERE threadId=? AND kind='tool'
      AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.tool')=?
      AND coalesce(json_extract(data,'$.fingerprint'),'') NOT LIKE 'v2:%' LIMIT 1`, threadId, replyTo, tool)
    if (!old) return
    return replay(progress, tool, null, false, revision, Date.now())
  }
  const row = one(db, `SELECT id, data FROM messages WHERE threadId=? AND kind='tool'
    AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.fingerprint')=?
    AND json_extract(data,'$.ok') IS NOT NULL ORDER BY rowid DESC LIMIT 1`, threadId, replyTo, signature)
  const prior: Receipt | null = row ? { ...JSON.parse(row.data), id: row.id } : null
  if (retrySafe && prior && !prior.ok && !prior.rejectedByUser &&
      !['unavailable_or_unconfigured','permission_denied','uncertain_write','rejected_by_user'].includes(prior.errorCategory ?? '')) {
    const failed = one(db, `SELECT count(*) AS n FROM messages WHERE threadId=? AND kind='tool'
      AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.fingerprint')=?
      AND json_extract(data,'$.ok')=0`, threadId, replyTo, signature)
    if (failed.n < 2) return
  }
  const outcome = replay(progress, tool, prior, retrySafe, revision, Date.now())
  if (outcome?.ok && prior && webResult && tool.startsWith('web__')) outcome.result = webResult(prior.webResult ?? prior.result)
  return outcome
}

// Background results stay in the turn. The database stores evidence and IDs,
// without duplicating file bodies in additional chat history.
export function backgroundReceipts(db: DatabaseSync, progress: ExecutionProgressState, clock: () => number) {
  const receipts = new Map<string, Receipt>()
  const revision = (tool: string) => receiptRevision(db, tool, 'system', progress)
  return {
    find(signature: string, tool: string, retrySafe: boolean) {
      const prior = receipts.get(signature)
      return prior && replay(progress, tool, prior, retrySafe, revision(tool), clock())
    },
    save(signature: string, tool: string, receipt: Receipt) {
      receipts.set(signature, { ...receipt, stateRevision: revision(tool), executedAt: clock() })
    }
  }
}

// Reconcile the exact dispatch step, including a previously approved write. A
// missing result cannot be recovered by re-running a side effect.
export function recoverInFlight(db: DatabaseSync, job: any, checkpoint: ChatCheckpoint) {
  const flight = JSON.parse(job.inFlight)
  const row = one(db, `SELECT id,data FROM messages WHERE threadId=? AND kind='tool'
    AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.fingerprint')=? AND json_extract(data,'$.step')=?
    AND json_extract(data,'$.ok') IS NOT NULL ORDER BY rowid DESC LIMIT 1`,
    job.threadId, job.messageId, flight.fingerprint, flight.step)
  if (!row) return false
  const data = JSON.parse(row.data)
  if (data.tool !== flight.tool || data.errorCategory === 'uncertain_write') return false
  const operation = job.operation && JSON.parse(job.operation)
  const clear = operation?.approved && operation.tool === flight.tool && operation.args === flight.args
  if (clear && data.operationId && data.operationId !== operation.id) return false
  checkpoint.steps = Math.max(checkpoint.steps, Number(flight.step) || 0)
  if (!checkpoint.seen.includes(flight.fingerprint)) checkpoint.seen.push(flight.fingerprint)
  const outcome = { tool: flight.tool, ok: data.ok === true, executed: false, replayed: true, originalReceiptId: row.id,
    ...(data.ok === true ? { result: data.result } : { error: data.error ?? '工具执行失败', errorCategory: data.errorCategory }) }
  if (flight.nativeCall) checkpoint.exchanges.push({ call: flight.nativeCall, result: outcome })
  else checkpoint.toolResults.push(outcome)
  checkpoint.consecutiveFailures = data.ok === true ? 0 : checkpoint.consecutiveFailures + 1
  if (flight.historySnapshots) {
    checkpoint.historySources ??= {}
    Object.assign(checkpoint.historySources, flight.historySnapshots)
  }
  db.prepare(`UPDATE chat_jobs SET status='queued',checkpoint=?,inFlight=NULL,
    operation=CASE WHEN ? THEN NULL ELSE operation END WHERE id=?`)
    .run(JSON.stringify(checkpoint), Number(Boolean(clear)), job.id)
  return true
}
