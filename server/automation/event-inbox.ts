import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { id, inTransaction, one, unpack } from '../db/index.ts'

export type InboxScopeKind = 'schedule' | 'goal'

export type InboxEventInput = {
  scopeKind: InboxScopeKind
  scopeId: string
  source: string
  eventType: string
  eventId: string
  /** Optional coalesce key for replaceable state events (e.g. file snapshot changes). */
  coalesceKey?: string
  replaceable?: boolean
  projectId?: string | null
  payload?: Record<string, unknown>
  nowIso?: string
}

export type InboxEventRecord = {
  id: string
  scopeKind: InboxScopeKind
  scopeId: string
  source: string
  eventType: string
  eventId: string
  eventKey: string
  projectId: string | null
  payload: Record<string, unknown>
  status: 'pending' | 'claimed' | 'acked' | 'discarded'
  claimedBy: string | null
  claimedAt: string | null
  settledAt: string | null
  settleReason: string | null
  createdAt: string
}

function hydrateInboxRow(row: any): InboxEventRecord {
  return unpack(row, ['payload']) as InboxEventRecord
}

export function buildInboxEventKey(source: string, eventType: string, eventId: string, scopeKey?: string): string {
  const raw = `${source}:${eventType}:${eventId}${scopeKey ? ':' + scopeKey : ''}`
  return raw.length <= 200 ? raw : `${source}:${eventType}:sha256:${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`
}

/**
 * Transactional Inbox enqueue:
 * - Duplicate identical event keys are idempotent (never double-processed).
 * - Distinct events (e.g. Issue #1 and Issue #2) are both preserved even while worker is busy.
 * - Replaceable state events (same coalesceKey) update an existing pending entry in place rather than piling duplicates.
 */
export function enqueueInboxEvent(db: DatabaseSync, input: InboxEventInput): {
  record: InboxEventRecord
  inserted: boolean
  replaced: boolean
} {
  const at = input.nowIso ?? new Date().toISOString()
  const payloadJson = JSON.stringify(input.payload ?? {})
  const eventKey = input.replaceable && input.coalesceKey
    ? `replaceable:${input.coalesceKey}`
    : buildInboxEventKey(input.source, input.eventType, input.eventId, input.projectId ?? undefined)

  return inTransaction(db, () => {
    if (input.replaceable && input.coalesceKey) {
      const existingPending = one(
        db,
        `SELECT * FROM automation_event_inbox
         WHERE scopeKind=? AND scopeId=? AND source=? AND eventKey=? AND status='pending'`,
        input.scopeKind, input.scopeId, input.source, eventKey
      )
      if (existingPending) {
        db.prepare('UPDATE automation_event_inbox SET eventId=?, payload=?, createdAt=? WHERE id=?')
          .run(input.eventId, payloadJson, at, existingPending.id)
        const updated = one(db, 'SELECT * FROM automation_event_inbox WHERE id=?', existingPending.id)
        return { record: hydrateInboxRow(updated), inserted: false, replaced: true }
      }
      // If a prior replaceable key was already acked/claimed, archive its key so new state can be queued cleanly
      db.prepare(`
        UPDATE automation_event_inbox
        SET eventKey = eventKey || '@settled:' || id
        WHERE scopeKind=? AND scopeId=? AND source=? AND eventKey=? AND status<>'pending'
      `).run(input.scopeKind, input.scopeId, input.source, eventKey)
    }

    const rowId = id()
    const res = db.prepare(`
      INSERT OR IGNORE INTO automation_event_inbox(
        id, scopeKind, scopeId, source, eventType, eventId, eventKey, projectId, payload, status, createdAt
      ) VALUES(?,?,?,?,?,?,?,?,?,'pending',?)
    `).run(rowId, input.scopeKind, input.scopeId, input.source, input.eventType, input.eventId, eventKey, input.projectId ?? null, payloadJson, at)

    if (res.changes > 0) {
      const saved = one(db, 'SELECT * FROM automation_event_inbox WHERE id=?', rowId)
      return { record: hydrateInboxRow(saved), inserted: true, replaced: false }
    }
    const existing = one(
      db,
      'SELECT * FROM automation_event_inbox WHERE scopeKind=? AND scopeId=? AND source=? AND eventKey=?',
      input.scopeKind, input.scopeId, input.source, eventKey
    )
    return { record: hydrateInboxRow(existing), inserted: false, replaced: false }
  })
}

export function claimPendingInboxEvents(
  db: DatabaseSync,
  scopeKind: InboxScopeKind,
  scopeId: string,
  claimerId: string,
  limit = 10,
  nowIso = new Date().toISOString()
): InboxEventRecord[] {
  const bounded = Math.max(1, Math.min(50, limit))
  return inTransaction(db, () => {
    const rows = db.prepare(`
      SELECT id FROM automation_event_inbox
      WHERE scopeKind=? AND scopeId=? AND status='pending'
      ORDER BY createdAt ASC, rowid ASC
      LIMIT ?
    `).all(scopeKind, scopeId, bounded) as { id: string }[]
    if (!rows.length) return []
    const claimStmt = db.prepare(`
      UPDATE automation_event_inbox
      SET status='claimed', claimedBy=?, claimedAt=?
      WHERE id=? AND status='pending'
    `)
    for (const r of rows) claimStmt.run(claimerId, nowIso, r.id)
    const claimed = db.prepare(`
      SELECT * FROM automation_event_inbox
      WHERE claimedBy=? AND status='claimed'
      ORDER BY createdAt ASC, rowid ASC
    `).all(claimerId)
    return claimed.map(hydrateInboxRow)
  })
}

export function settleInboxEvents(
  db: DatabaseSync,
  claimerId: string,
  status: 'acked' | 'discarded',
  reason?: string,
  nowIso = new Date().toISOString()
): number {
  return Number(db.prepare(`
    UPDATE automation_event_inbox
    SET status=?, settledAt=?, settleReason=?
    WHERE claimedBy=? AND status='claimed'
  `).run(status, nowIso, reason ? reason.slice(0, 400) : null, claimerId).changes)
}

export function releaseClaimedInboxEvents(db: DatabaseSync, claimerId?: string): number {
  if (claimerId) {
    return Number(db.prepare(`
      UPDATE automation_event_inbox
      SET status='pending', claimedBy=NULL, claimedAt=NULL
      WHERE claimedBy=? AND status='claimed'
    `).run(claimerId).changes)
  }
  return Number(db.prepare(`
    UPDATE automation_event_inbox
    SET status='pending', claimedBy=NULL, claimedAt=NULL
    WHERE status='claimed'
  `).run().changes)
}

export function countPendingInboxEvents(db: DatabaseSync, scopeKind: InboxScopeKind, scopeId: string): number {
  return Number(one(db, "SELECT count(*) AS n FROM automation_event_inbox WHERE scopeKind=? AND scopeId=? AND status='pending'", scopeKind, scopeId)?.n ?? 0)
}

export function listInboxEvents(db: DatabaseSync, scopeKind: InboxScopeKind, scopeId: string, limit = 30): InboxEventRecord[] {
  return db.prepare(`
    SELECT * FROM automation_event_inbox
    WHERE scopeKind=? AND scopeId=?
    ORDER BY createdAt DESC, rowid DESC
    LIMIT ?
  `).all(scopeKind, scopeId, Math.max(1, Math.min(100, limit))).map(hydrateInboxRow)
}
