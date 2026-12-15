import type { DatabaseSync } from 'node:sqlite'
import { fail, one } from '../db/primitives.ts'

// Only suspended projects carry a restore snapshot. Existing rows stay active.
export function initProjectLifecycle(db: DatabaseSync) {
  if (!db.prepare('PRAGMA table_info(projects)').all().some(c => c.name === 'lifecycle')) {
    db.exec('ALTER TABLE projects ADD COLUMN lifecycle TEXT')
  }
}

export function projectInactive(db: DatabaseSync, projectId?: string | null) {
  return Boolean(projectId && one(db, 'SELECT 1 FROM projects WHERE id=? AND lifecycle IS NOT NULL', projectId))
}

export function assertProjectActive(db: DatabaseSync, projectId?: string | null) {
  if (projectInactive(db, projectId)) fail('项目已暂停或封存，请由用户明确重新启动项目', 409)
}

export function pendingProjectWork(db: DatabaseSync, projectId: string) {
  return db.prepare(`SELECT r.id, r.status, 'run' AS kind, r.threadId, NULL AS scheduleId FROM runs r JOIN threads t ON t.id=r.threadId
    WHERE t.projectId=? AND r.status IN ('queued','running','waiting_input','dispatching','cancelling','uncertain')
    UNION ALL
    SELECT o.id, o.status, 'occurrence', NULL, s.id FROM automation_occurrences o JOIN automation_schedules s ON s.id=o.scheduleId
    WHERE s.projectId=? AND o.status IN ('queued','running','awaiting_approval','uncertain')`).all(projectId, projectId)
}
