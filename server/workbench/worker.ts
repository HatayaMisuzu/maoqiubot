import type { DatabaseSync } from 'node:sqlite'
import { eventWriteCount, one } from '../db/primitives.ts'

// events is written by the business transaction. Consume only committed rows on
// the host loop. A crash before acknowledgement simply rechecks live state.
export function workboardWorker(db: DatabaseSync, advance: (at: number) => unknown) {
  let nextScan = -Infinity
  let readThrough = -1
  let cursor = Number(one(db, "SELECT lastEventCursor FROM workboard_scans WHERE queue='events'")?.lastEventCursor ?? 0)
  return (at: number, manual = false) => {
    if (db.isTransaction) return
    const writes = eventWriteCount(db)
    if (!manual && readThrough === writes && at < nextScan) return
    const batch = db.prepare('SELECT cursor,kind FROM events WHERE cursor>? ORDER BY cursor LIMIT 100').all(cursor)
    const kinds = new Set(batch.map(row => String(row.kind)))
    const any = (...names: string[]) => names.some(name => kinds.has(name))
    const wake = new Set<string>()
    if (any('model_hub', 'model', 'instance', 'subbot')) {
      for (const key of ['authorization', 'resource', 'cooldown', 'budget']) wake.add(key)
    }
    if (any('presence', 'instance')) wake.add('offline')
    if (any('receipt', 'run', 'command')) wake.add('receipt')
    if (any('deliverable', 'home', 'run')) wake.add('review')
    if (any('run', 'goal', 'workboard')) wake.add('dependency')
    if (wake.size || manual || at >= nextScan || any('chat','project_spec')) {
      if (wake.size) db.prepare(`UPDATE workboard_items SET details=json_remove(details,'$.automation.wait.retryAt')
        WHERE authorized=1 AND disposition='open' AND json_extract(details,'$.automation.wait.retryAt') IS NOT NULL
        AND json_extract(details,'$.automation.wait.kind') IN (SELECT value FROM json_each(?))`).run(JSON.stringify([...wake]))
      const more = advance(at)
      // A full batch or deferred dispatch must keep progressing without external events.
      const due = one(db, `SELECT min(coalesce(json_extract(details,'$.automation.wait.retryAt'),
        CASE WHEN taskId IS NULL AND goalId IS NULL THEN coalesce(unixepoch(notBefore,'subsec')*1000,0) END)) AS due
        FROM workboard_items WHERE authorized=1 AND disposition='open'`)?.due
      nextScan = more ? at : Math.min(at + 30_000, Number(due ?? Infinity))
    }
    const last = batch.at(-1)
    if (last) {
      db.prepare(`INSERT INTO workboard_scans(queue,lastEventCursor) VALUES('events',?)
        ON CONFLICT(queue) DO UPDATE SET lastEventCursor=excluded.lastEventCursor`).run(last.cursor)
      cursor = Number(last.cursor)
    }
    readThrough = batch.length === 100 ? -1 : writes
  }
}
