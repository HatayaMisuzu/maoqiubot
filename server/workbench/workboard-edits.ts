import type { DatabaseSync } from 'node:sqlite'
import { changed, now, unpack } from '../db/primitives.ts'
import type { Item } from './workboard.ts'

export function recordEdit(db: DatabaseSync, item: Item, actor: string, reason: string) {
  db.prepare('INSERT INTO workboard_edits VALUES(?,?,?,?,?,?)')
    .run(item.id, item.revision, actor, reason, JSON.stringify({
      ...item.details, priority: item.priority, notBefore: item.notBefore,
      authorized: Boolean(item.authorized), disposition: item.disposition, taskId: item.taskId, goalId: item.goalId
    }), item.updatedAt)
  changed(db, 'workboard', { itemId: item.id, projectId: item.projectId })
}

export function stopBoardItems(db: DatabaseSync, projectId: string | null, projectWide: boolean,
  tasks: Set<string>, goals: Set<string>, mode: 'stop' | 'pause', reason: string) {
  const rows = db.prepare(`UPDATE workboard_items SET disposition=?,authorized=CASE WHEN ? THEN 0 ELSE authorized END,
    revision=revision+1,updatedAt=? WHERE projectId IS ? AND (disposition='open' OR (? AND disposition='paused'))
    AND (taskId IN (SELECT value FROM json_each(?)) OR goalId IN (SELECT value FROM json_each(?)) OR (? AND authorized=1))
    AND NOT EXISTS(SELECT 1 FROM tasks WHERE id=workboard_items.taskId AND status='completed')
    AND NOT EXISTS(SELECT 1 FROM goals WHERE id=workboard_items.goalId AND status='completed') RETURNING *`)
    .all(mode === 'pause' ? 'paused' : 'cancelled', Number(mode === 'stop'), now(), projectId, Number(mode === 'stop'),
      JSON.stringify([...tasks]), JSON.stringify([...goals]), Number(projectWide))
  for (const row of rows) recordEdit(db, unpack(row, ['details']), 'owner', reason)
  return rows.map(row => String(row.id))
}
