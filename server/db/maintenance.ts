import type { DatabaseSync } from 'node:sqlite'
import { inTransaction } from './primitives.ts'

export function pruneDatabaseTables(
  db: DatabaseSync,
  { maxEvents = 5000, maxRequests = 5000, cutoffIso = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString() } = {}
) {
  if (![maxEvents, maxRequests].every(limit => Number.isSafeInteger(limit) && limit >= 0)) {
    throw Error('数据库记录保留数量须为非负整数')
  }
  inTransaction(db, () => {
    db.prepare(
      `DELETE FROM events WHERE cursor <= (
      SELECT cursor FROM events ORDER BY cursor DESC LIMIT 1 OFFSET ?
    )`
    ).run(Math.max(1, maxEvents))
    db.prepare('DELETE FROM requests WHERE createdAt < ?').run(cutoffIso)
    db.prepare(
      `DELETE FROM requests WHERE rowid IN (
      SELECT rowid FROM requests ORDER BY createdAt DESC, rowid DESC LIMIT -1 OFFSET ?
    )`
    ).run(maxRequests)
  })
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  } catch {}
}
