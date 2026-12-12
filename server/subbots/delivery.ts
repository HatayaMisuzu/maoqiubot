import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, inTransaction } from '../db/primitives.ts'
import { queueStructuredNativeInput } from '../tasks/index.ts'
import { hydrateBotMessage, type StructuredBotMessage } from './events.ts'
import { canBotsCommunicate, structuredNativeTarget, subbotDeliveryTarget } from './teams.ts'

export function dispatchPendingBotMessages(
  db: DatabaseSync,
  dir: string,
  wakeSubbot: (subbotId: string, msg: StructuredBotMessage) => boolean | void,
  allowSubbots = true
) {
  const pending = db.prepare(`SELECT j.id AS jobId,j.threadId,b.* FROM chat_jobs j JOIN bot_messages b ON b.id=j.messageId
    WHERE j.kind='bot_delivery' AND j.status='queued' ORDER BY j.id LIMIT 20`).all()
  for (const row of pending) {
    const msg = hydrateBotMessage(row)
    const isSubbot = Boolean(subbotDeliveryTarget(db, msg))
    if (isSubbot && !allowSubbots) continue
    try {
      inTransaction(db, () => {
        const allowed = canBotsCommunicate(db, { id: msg.senderBotId, kind: msg.senderKind }, msg.recipientBotId, msg.projectId, msg.teamId)
        if (!allowed.allowed) fail(allowed.reason ?? '通信授权已撤销', 403)
        if (isSubbot) {
          if (wakeSubbot(msg.recipientBotId, msg) === false) fail('目标小毛球未接受协作唤醒', 409)
          db.prepare("UPDATE bot_messages SET status='acknowledged' WHERE id=?").run(msg.id)
        } else {
          const target = structuredNativeTarget(db, msg)
          if (!target || String(target.workThreadId) !== row.threadId) fail('外接 Bot 离线或协作会话已变化', 409)
          queueStructuredNativeInput(db, dir, msg, String(target.workThreadId))
        }
        db.prepare("UPDATE chat_jobs SET status='done' WHERE id=?").run(row.jobId)
      })
    } catch (error) {
      inTransaction(db, () => {
        db.prepare("UPDATE chat_jobs SET status='failed', payload=? WHERE id=?")
          .run(JSON.stringify({ error: (error as Error).message }), row.jobId)
        db.prepare("UPDATE bot_messages SET status='rejected' WHERE id=?").run(msg.id)
        changed(db, 'bot_message', { messageId: msg.id, projectId: msg.projectId, delivery: 'failed' })
      })
    }
  }
}
