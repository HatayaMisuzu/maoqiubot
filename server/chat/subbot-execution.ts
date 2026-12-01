import type { DatabaseSync } from 'node:sqlite'
import type { SubbotPermissions } from './principal.ts'

type Occupancy = { bots: Set<string>; threads: Set<string> }
const occupancy = new WeakMap<DatabaseSync, Occupancy>()

export function subbotExecuting(db: DatabaseSync, botId: string): boolean {
  return occupancy.get(db)?.bots.has(botId) ?? false
}

/** The two workers use one synchronous claim before issuing any async operations. */
export function claimSubbotExecution(db: DatabaseSync, botId: string, threadId: string, limit: number): (() => void) | null {
  let active = occupancy.get(db)
  if (!active) {
    active = { bots: new Set(), threads: new Set() }
    occupancy.set(db, active)
  }
  if (active.bots.size >= limit || active.bots.has(botId) || active.threads.has(threadId)) return null
  const claimed = active
  claimed.bots.add(botId)
  claimed.threads.add(threadId)
  return () => {
    claimed.bots.delete(botId)
    claimed.threads.delete(threadId)
  }
}

// Preserve task priority on ordinary dispatch, but let an older ready item
// claim the next free slot even if a different worker is polled first.
export function agedSubbotWork(db: DatabaseSync) {
  const cutoff = new Date(Date.now() - 10_000).toISOString()
  const rows = db.prepare(`
    SELECT id, bot, type FROM (
    SELECT CAST(j.id AS TEXT) AS id,
      CASE WHEN j.kind='subbot_turn' THEN t.instanceId ELSE json_extract(j.payload,'$.executorBotId') END AS bot,
      'job' AS type, m.createdAt
    FROM chat_jobs j JOIN messages m ON m.id=j.messageId JOIN threads t ON t.id=j.threadId
    WHERE j.status='queued' AND j.kind IN ('subbot_turn','automation_turn','goal_turn') AND m.createdAt<=?
    UNION ALL
    SELECT c.id, c.instanceId AS bot, 'command' AS type, c.createdAt
    FROM commands c JOIN subbots s ON s.id=c.instanceId JOIN runs r ON r.id=c.runId
    LEFT JOIN tasks task ON task.id=c.taskId
    WHERE c.status='queued' AND c.kind='run' AND r.status='queued'
      AND COALESCE(task.status,'queued')<>'waiting_dependency' AND c.createdAt<=?
    )
    ORDER BY createdAt, type, id
  `).all(cutoff, cutoff) as { id: string; bot: string | null; type: 'job' | 'command' }[]
  const firstByBot = new Map<string, string>()
  for (const row of rows) {
    if (!row.bot || row.bot === 'main' || subbotExecuting(db, row.bot) || firstByBot.has(row.bot)) continue
    firstByBot.set(row.bot, `${row.type}:${row.id}`)
  }
  return firstByBot
}

export function effectiveSubbotBudget(limits: { toolSteps: number; modelCalls: number; durationMs: number },
  policy: { toolHardLimit?: number }, permissions?: SubbotPermissions | null) {
  return {
    toolSteps: Math.min(limits.toolSteps, policy.toolHardLimit ?? 100,
      permissions?.maxSteps ?? Infinity, permissions?.maxToolCalls ?? Infinity),
    modelCalls: Math.min(limits.modelCalls, permissions ? permissions.maxSteps + 1 : Infinity),
    durationMs: Math.min(limits.durationMs, permissions?.maxDurationMs ?? Infinity)
  }
}
