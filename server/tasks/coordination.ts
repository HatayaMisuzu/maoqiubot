import type { DatabaseSync } from 'node:sqlite'
import type { Actor } from '../../contracts/node.ts'
import type { StructuredBotMessage } from '../subbots/events.ts'
import { changed, one } from '../db/primitives.ts'
import { projectInactive } from '../home/lifecycle.ts'
import { botAudience, getTask, getThread, latestRun, message, user } from './thread-store.ts'

export function queueCoordination(db:DatabaseSync,task:any,messageId:string,type:string){
  if (task.brief?.managed || projectInactive(db,task.projectId)) return false
  // When a task is owned by an active Goal, the Goal Engine is the single progression owner
  // to avoid duplicate/conflicting autonomous actions from coordinationWorker.
  if(typeof task.brief?.goalId==='string'){
    const activeGoal=one(db,"SELECT 1 FROM goals WHERE id=? AND status NOT IN ('completed','cancelled','failed')",task.brief.goalId)
    if(activeGoal)return false
  }
  const scope=task.brief.coordination
  if(!scope||scope.mode==='off'||scope.paused||task.originThreadId===task.workThreadId||type==='progress')return false
  if(!['question','blocked','request','handoff','delivery','completed','failed','input_required','user_override','supervision'].includes(type))return false
  const origin=getThread(db,task.originThreadId)
  if(origin.instanceId!=='main')return false
  const inserted=db.prepare("INSERT OR IGNORE INTO chat_jobs(threadId,messageId,status,kind) VALUES(?,?,'queued','coordination')")
    .run(origin.id,messageId)
  if(inserted.changes)changed(db,'chat',{threadId:origin.id,messageId,status:'coordination_queued',taskId:task.id})
  return Boolean(inserted.changes)
}

export function queueStructuredCoordination(db: DatabaseSync, report: StructuredBotMessage) {
  if (!report.taskId) return false
  const task = getTask(db, report.taskId)
  if (!task.brief.coordination || task.brief.coordination.paused || task.brief.coordination.mode === 'off' ||
      task.originThreadId === task.workThreadId || task.projectId !== report.projectId ||
      (report.teamId && !one(db, "SELECT 1 FROM bot_teams WHERE id=? AND status='active'", report.teamId))) return false
  const runId = report.runId ?? latestRun(db, task.workThreadId)?.id
  if (!runId || !one(db, 'SELECT 1 FROM runs WHERE id=? AND taskId=?', runId, task.id)) return false
  const sender: Actor = report.senderKind === 'owner' ? user : { kind: report.senderKind, id: report.senderBotId }
  const sourceId = message(db, task.workThreadId, 'system', 'communication', report.body,
    { runId, type: report.kind, botMessageId: report.id, teamId: report.teamId }, [], task.id,
    { sender, recipient: botAudience('main'), type: report.kind, visibility: 'bot_internal' })
  return queueCoordination(db, task, sourceId, report.kind)
}
