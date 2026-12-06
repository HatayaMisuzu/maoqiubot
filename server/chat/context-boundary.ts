import type { DatabaseSync } from 'node:sqlite'
import { one } from '../db/primitives.ts'

/**
 * Return the durable context boundary for a thread.  Both the interactive
 * worker and background system turns must use the same boundary; a missing
 * row is the initial (zero) boundary.
 */
export function contextReset(db: DatabaseSync, threadId: string): { sequence: number; version: number } {
  const row = one(db, `SELECT m.rowid AS sequence, r.version
    FROM thread_context_resets r
    JOIN messages m ON m.id=r.throughMessageId
    WHERE r.threadId=?`, threadId) as any
  return row ? { sequence: Number(row.sequence ?? 0), version: Number(row.version ?? 0) } : { sequence: 0, version: 0 }
}
