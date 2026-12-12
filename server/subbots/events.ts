import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { changed, id, must, now, one } from '../db/primitives.ts'
import { queueStructuredCoordination } from '../tasks/coordination.ts'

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

export const supervisionKinds = new Set<BotMessageKind>(['question', 'blocked', 'handoff', 'delivery', 'completed', 'user_override', 'supervision'])
export type BotSender = { id: string; kind: 'owner' | 'main_bot' | 'subbot' | 'work_bot' | 'system' }

type MessageScope = {
  senderBotId: string; senderKind: BotSender['kind']; recipientBotId: string
  projectId?: string | null; teamId?: string | null; taskId?: string | null; runId?: string | null
}

export function messageScope(msg: MessageScope) {
  return JSON.stringify([msg.senderKind,msg.senderBotId,msg.recipientBotId,
    msg.projectId??null,msg.teamId??null,msg.taskId??null,msg.runId??null])
}

export function scopedDedupEntry(db: DatabaseSync, key: string, scope: MessageScope) {
  const identity=messageScope(scope)
  let candidate=key
  for(let attempt=0;;attempt++){
    const existing=one(db,'SELECT * FROM bot_messages WHERE dedupKey=?',candidate)
    if(!existing||messageScope(hydrateBotMessage(existing))===identity)return {key:candidate,existing}
    candidate='scope:'+createHash('sha256').update(JSON.stringify([key,identity,attempt])).digest('hex')
  }
}

export function recordBotMessageDirect(
  db: DatabaseSync,
  msg: MessageScope & {
    kind: BotMessageKind
    body: string
    refs?: unknown[]
    replyTo?: string | null
    dedupKey?: string | null
    depth?: number
    notifyMain?: boolean
  }
) {
  const dedup=msg.dedupKey?scopedDedupEntry(db,msg.dedupKey,msg):null
  if(dedup?.existing)return hydrateBotMessage(dedup.existing)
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
    dedup?.key ?? null,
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
  const recorded = hydrateBotMessage(must(db, 'SELECT * FROM bot_messages WHERE id=?', mid))
  if (msg.notifyMain !== false && recorded.recipientBotId === 'main' && supervisionKinds.has(recorded.kind)) {
    queueStructuredCoordination(db, recorded)
  }
  return recorded
}

export type StructuredBotMessage = ReturnType<typeof hydrateBotMessage>

export function hydrateBotMessage(row: any) {
  let refs: unknown[] = []
  try { refs = JSON.parse(String(row.refsJson || '[]')) } catch {}
  return {
    id: String(row.id),
    projectId: row.projectId == null ? null : String(row.projectId),
    teamId: row.teamId == null ? null : String(row.teamId),
    taskId: row.taskId == null ? null : String(row.taskId),
    runId: row.runId == null ? null : String(row.runId),
    senderBotId: String(row.senderBotId),
    senderKind: row.senderKind as BotSender['kind'],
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

export function recordBotTaskEvent(db: DatabaseSync, event: {
  taskId: string; runId: string; kind: 'blocked' | 'delivery' | 'supervision'; body: string; source?: 'system' | 'subbot'
}) {
  const task = must(db, 'SELECT id,projectId,teamId,instanceId FROM tasks WHERE id=?', event.taskId)
  must(db, 'SELECT id FROM runs WHERE id=? AND taskId=? AND instanceId=?', event.runId, task.id, task.instanceId)
  const hasRequest=event.kind==='blocked'&&one(db,`SELECT 1 FROM bot_messages WHERE taskId=? AND runId=? AND senderBotId=?
    AND recipientBotId='main' AND kind IN ('question','blocked') LIMIT 1`,task.id,event.runId,task.instanceId)
  return recordBotMessageDirect(db, {
    projectId: task.projectId, teamId: task.teamId, taskId: task.id, runId: event.runId,
    senderBotId: event.source === 'subbot' ? task.instanceId : 'system', senderKind: event.source ?? 'system',
    recipientBotId: 'main', kind: event.kind, body: event.body,
    notifyMain: !hasRequest,
    dedupKey: `task-event:${event.kind}:${event.runId}:${createHash('sha256').update(event.body).digest('hex')}`
  })
}
