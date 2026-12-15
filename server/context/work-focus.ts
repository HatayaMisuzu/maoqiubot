import type { DatabaseSync } from 'node:sqlite'
import { classifyRecallDemand, extractQueryTerms } from './retrieval.ts'

// Focus narrows what is read. It never authorizes a write or changes a thread's owner.
export function workFocus(
  db: DatabaseSync,
  thread: any,
  input: {
    taskId?: string
    goalId?: string
    workThreadId?: string
    query?: string
    overview?: boolean
    lookup?: boolean
  }
) {
  const query = String(input.query ?? '')
    .trim()
    .toLowerCase()
  const explicit = !!(input.taskId || input.goalId || input.workThreadId)
  const demand = classifyRecallDemand(query, Boolean(thread.projectId))
  const terms = extractQueryTerms(query).filter(term => query.includes(term))
  const matches =
    !explicit && !input.lookup && !thread.taskId && demand === 'none'
      ? []
      : db
          .prepare(
            `
    WITH work AS (
      SELECT 'task' AS kind, id, goal AS title, status, workThreadId, originThreadId, createdAt AS updatedAt
      FROM tasks WHERE projectId IS $project AND ($project IS NOT NULL OR originThreadId=$thread)
      UNION ALL
      SELECT 'goal', id, title, status, workThreadId, originThreadId, updatedAt FROM goals
      WHERE projectId IS $project AND ($project IS NOT NULL OR originThreadId=$thread)
      UNION ALL
      SELECT 'schedule', id, name, state, workThreadId, originThreadId, updatedAt FROM automation_schedules
      WHERE $lookup AND projectId IS $project AND state<>'cancelled' AND actionKind<>'goal_wake'
    ), ranked AS (
      SELECT kind, id, substr(title,1,120) AS title, status, workThreadId, updatedAt,
        CASE WHEN $explicit OR $overview THEN 1
          WHEN instr($query, lower(id)) OR instr($query, lower(workThreadId)) THEN 10000
          WHEN id=$bound OR workThreadId=$thread THEN 9000
          WHEN length(title)>=2 AND instr($query, lower(title)) THEN 8000
          ELSE COALESCE((SELECT max(length(value)) FROM json_each($terms)
            WHERE instr(lower(title),value)>0),0) END AS relevance
      FROM work
      WHERE ($task IS NULL OR (kind='task' AND id=$task))
        AND ($goal IS NULL OR (kind='goal' AND id=$goal))
        AND ($work IS NULL OR workThreadId=$work)
    )
    SELECT * FROM ranked WHERE relevance>0 OR ($lookup AND $query='')
    ORDER BY relevance DESC, updatedAt DESC LIMIT 32
  `
          )
          .all({
            $project: thread.projectId ?? null,
            $thread: thread.id,
            $query: query,
            $lookup: Number(!!input.lookup),
            $task: input.taskId ?? null,
            $goal: input.goalId ?? null,
            $work: input.workThreadId ?? null,
            $explicit: Number(explicit),
            $overview: Number(!!input.overview),
            $bound: thread.taskId ?? null,
            $terms: JSON.stringify(terms)
          })
  const candidates = matches.filter(m => m.relevance === matches[0].relevance)
  const needsSelection = candidates.length > 1 && !input.overview
  const selected = needsSelection ? [] : candidates
  const taskIds = selected.filter(m => m.kind === 'task').map(m => String(m.id))
  const goalIds = selected.filter(m => m.kind === 'goal').map(m => String(m.id))
  const scheduleIds = selected.filter(m => m.kind === 'schedule').map(m => String(m.id))
  if (goalIds.length && !input.overview) {
    const linked = db
      .prepare(
        `SELECT id FROM tasks WHERE projectId IS ? AND json_extract(brief,'$.goalId') IN
      (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 12`
      )
      .all(thread.projectId ?? null, JSON.stringify(goalIds))
    taskIds.push(...linked.map(t => String(t.id)))
    const wake = db.prepare(`SELECT scheduleId FROM goals WHERE projectId IS ? AND scheduleId IS NOT NULL
      AND id IN (SELECT value FROM json_each(?))`).all(thread.projectId ?? null,JSON.stringify(goalIds))
    scheduleIds.push(...wake.map(g=>String(g.scheduleId)))
  }
  return {
    taskIds,
    goalIds,
    scheduleIds,
    needsSelection,
    candidates: needsSelection ? candidates.slice(0, 8) : [],
    workThreadId: selected.length === 1 ? selected[0].workThreadId : null
  }
}

export function withDependencies(db: DatabaseSync, projectId: string | null, taskIds: string[]) {
  if (!taskIds.length) return []
  const parents = db
    .prepare(
      `SELECT DISTINCT t.id FROM task_dependencies d JOIN tasks t ON t.id=d.dependsOnTaskId
    JOIN tasks child ON child.id=d.taskId AND child.projectId IS t.projectId
    WHERE t.projectId IS ? AND child.id IN (SELECT value FROM json_each(?))`
    )
    .all(projectId, JSON.stringify(taskIds))
  return [...new Set([...taskIds, ...parents.map(t => String(t.id))])]
}
