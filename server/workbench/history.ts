import type { DatabaseSync } from 'node:sqlite'

type Sample = {
  routeId:string, taskType:string, version:string, adapter:string, currency:string, unit:string,
  unitCost:number|null, tokens:number|null, calls:number, missing:number, tools:number, successes:number,
  duration:number|null, first:boolean, accepted:boolean
}

export function summarizeHistory(rows: Sample[]) {
  const groups = new Map<string, Sample[]>()
  for (const row of rows) {
    const key = JSON.stringify([row.routeId,row.taskType,row.version,row.adapter,row.currency,row.unit])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  return [...groups.values()].map(group => {
    const { routeId, taskType, version, adapter, currency, unit } = group[0]
    const sum = (get:(r:Sample)=>number) => group.reduce((n,r)=>n+get(r),0)
    const firstAttempts = sum(r=>Number(r.first))
    const passed = sum(r=>Number(r.accepted))
    const units = (r:Sample) => unit === 'runs' ? 1 : unit === 'calls' ? r.calls : r.tokens
    const unknown = group.some(r=>r.unitCost == null || !currency || units(r)==null || (unit !== 'runs' && (!r.calls || r.missing)))
    const knownCost = unknown ? null : Number(sum(r=>units(r)! * r.unitCost!).toPrecision(12))
    return { routeId, taskType, version, adapter, currency, unit, firstAttempts, firstPassed:sum(r=>Number(r.first && r.accepted)),
      rework:group.length-firstAttempts, passed, calls:sum(r=>r.calls), missing:sum(r=>r.missing),
      tools:sum(r=>r.tools), successes:sum(r=>r.successes), timedRuns:sum(r=>Number(r.duration!=null)),
      elapsedMs:sum(r=>r.duration??0), knownCost, costPerPass:knownCost!=null && passed ? knownCost/passed : null }
  })
}

// Advisory only. Never score a route before its live eligibility checks.
export function historyBonus(row: ReturnType<typeof summarizeHistory>[number]) {
  return row.firstAttempts < 5 ? 0 : Math.round(8 * (row.firstPassed / row.firstAttempts - 0.5))
}

export function routeHistory(db: DatabaseSync, projectId:string|null, ids:string[]) {
  if (!ids.length) return []
  const rows = db.prepare(`SELECT h.routeId,h.reason,h.reservedAt,r.id,r.threadId,
    NOT EXISTS(SELECT 1 FROM runs older WHERE older.taskId=r.taskId AND older.rowid<r.rowid) AS first,
    (SELECT json_extract(data,'$.status') FROM messages WHERE taskId=r.taskId AND kind='review'
      AND json_extract(data,'$.runId')=r.id ORDER BY rowid LIMIT 1) AS verdict,
    (SELECT max(createdAt) FROM messages WHERE threadId=r.threadId AND kind IN ('completed','failed','blocked','cancelled')
      AND json_extract(data,'$.runId')=r.id) AS ended,
    count(c.ordinal) AS calls,sum(c.totalTokens) AS tokens,count(c.ordinal)-count(c.totalTokens) AS missing,
    (SELECT count(*) FROM messages WHERE threadId=r.threadId AND kind='tool' AND json_extract(data,'$.runId')=r.id
      AND json_extract(data,'$.executed')=1) AS tools,
    (SELECT count(*) FROM messages WHERE threadId=r.threadId AND kind='tool' AND json_extract(data,'$.runId')=r.id
      AND json_extract(data,'$.executed')=1 AND json_extract(data,'$.ok')=1) AS successes
    FROM model_hub_runs h JOIN runs r ON r.id=h.runId JOIN tasks t ON t.id=r.taskId
    LEFT JOIN model_hub_calls c ON c.runId=r.id
    WHERE t.projectId IS ? AND h.routeId IN (SELECT value FROM json_each(?)) AND json_type(h.reason,'$.usageBasis')='object'
      AND r.status IN ('failed','completed','blocked','cancelled') GROUP BY r.id
    HAVING verdict IS NOT NULL OR r.status <> 'completed'`).all(projectId, JSON.stringify(ids))
  return summarizeHistory(rows.map(row=>({
    ...JSON.parse(String(row.reason)).usageBasis, routeId:row.routeId, first:Boolean(row.first), accepted:row.verdict==='completed',
    duration:row.ended ? Math.max(0,Date.parse(String(row.ended))-Number(row.reservedAt)) : null,
    calls:row.calls, tokens:row.tokens, missing:row.missing, tools:row.tools, successes:row.successes
  })))
}
