import type { DB } from './common.ts'
import { invalidateThreadDerivedContext } from '../context/segments.ts'

// The same predicate protects project endpoints, retrieval and new run context.
export function sharedRecordSql(record='r',version='v'){
  const snapshot=`CASE WHEN linked.id=${record}.id THEN ${version}.snapshot ELSE latest.snapshot END`
  const dependsOn=(path:string,id:string,filter:string)=>`
    SELECT ${id} FROM dependencies d
    JOIN records linked ON linked.id=d.id AND linked.project_id IS ${record}.project_id
    JOIN record_revisions latest ON latest.record_id=linked.id AND latest.rev=linked.revision
    JOIN json_each(${snapshot},'${path}') ref
    WHERE ${filter} AND COALESCE(json_extract(${snapshot},'$.independentKnowledge'),0)<>1`
  const hasAsset=(table:'sources'|'attachments',id:string)=>`EXISTS(
    SELECT 1 FROM ${table} a, json_each(a.acl,'$.projects') access
    WHERE a.id=${id} AND access.value=${record}.project_id
  )`
  // Fast O(1) short-circuit for standalone records with no source and no refs;
  // full recursive CTE only executes when a record actually has dependencies or shareDerived=0.
  // UNION visits each ID once, including when record citations form a cycle.
  return `(
    (${record}.forgotten=0
      AND COALESCE(json_extract(${version}.snapshot,'$.shareDerived'),1)=1
      AND ${record}.source_id IS NULL
      AND COALESCE(json_array_length(${version}.snapshot,'$.refs'),0)=0
      AND COALESCE(json_array_length(${version}.snapshot,'$.extra.refs'),0)=0)
    OR NOT EXISTS (
    WITH RECURSIVE dependencies(id) AS (
      SELECT ${record}.id
      UNION ${dependsOn('$.refs','ref.value',"ref.type='text'")}
      UNION ${dependsOn('$.extra.refs',"json_extract(ref.value,'$.id')",
        "CASE WHEN ref.type='object' THEN json_extract(ref.value,'$.type')='record' ELSE 0 END")}
    )
    SELECT 1 FROM dependencies d
    LEFT JOIN records linked ON linked.id=d.id AND linked.project_id IS ${record}.project_id AND linked.forgotten=0
    LEFT JOIN record_revisions latest ON latest.record_id=linked.id AND latest.rev=linked.revision
    WHERE latest.snapshot IS NULL OR COALESCE(json_extract(${snapshot},'$.shareDerived'),1)<>1
      OR (COALESCE(json_extract(${snapshot},'$.independentKnowledge'),0)<>1 AND (
        (linked.source_id IS NOT NULL AND NOT ${hasAsset('sources','linked.source_id')})
        OR EXISTS(SELECT 1 FROM json_each(${snapshot},'$.extra.refs') ref
          WHERE CASE WHEN ref.type='object' THEN CASE json_extract(ref.value,'$.type')
            WHEN 'source' THEN NOT ${hasAsset('sources',"json_extract(ref.value,'$.id')")}
            WHEN 'attachment' THEN NOT ${hasAsset('attachments',"json_extract(ref.value,'$.id')")}
            ELSE 0 END ELSE 0 END)
      ))
  ))`
}

export function resetChatContext(db:DB,projectId:string|null){
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='thread_context_resets' AND type='table'").get())return
  const hasSubbots=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='subbots' AND type='table'").get())
  const internalFilter=hasSubbots?"(t.instanceId='main' OR t.instanceId IN (SELECT id FROM subbots))":"t.instanceId='main'"
  // Personal data can be referenced by a project or a pending model call.
  // Project results used temporarily in personal chat are never indexed, but
  // pending tool exchanges must also be invalidated if sharing is withdrawn.
  const affected=db.prepare(`SELECT t.id FROM threads t WHERE ${internalFilter} AND (
    t.projectId IS $project OR
    ($project IS NULL AND (
      ${hasSubbots?"t.instanceId IN (SELECT id FROM subbots WHERE json_extract(permissionsJson,'$.allowPersonalMemory')=1) OR":''}
      EXISTS(SELECT 1 FROM messages m WHERE m.threadId=t.id AND m.role='assistant' AND (
        EXISTS(SELECT 1 FROM json_each(m.data,'$.usedMemories') WHERE json_extract(value,'$.projectId') IS NULL)
        OR EXISTS(SELECT 1 FROM json_each(m.data,'$.recalledMaterials') WHERE json_extract(value,'$.projectId') IS NULL)))
      OR EXISTS(SELECT 1 FROM chat_jobs j WHERE j.threadId=t.id AND j.kind='user_turn' AND j.status IN ('working','budget_paused','awaiting_approval'))
    )) OR
    (t.projectId IS NULL AND EXISTS(SELECT 1 FROM chat_jobs j JOIN messages m ON m.threadId=j.threadId AND m.kind='tool'
       AND json_extract(m.data,'$.replyTo')=j.messageId
       WHERE j.threadId=t.id AND j.status NOT IN ('done','failed','cancelled')
         AND json_extract(m.data,'$.routedProject')=$project))
  )`).all({$project:projectId})
  const reset=db.prepare(`INSERT INTO thread_context_resets(threadId,throughMessageId)
    SELECT threadId,id FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT 1
    ON CONFLICT(threadId) DO UPDATE SET throughMessageId=excluded.throughMessageId,version=version+1`)
  const clear=db.prepare('DELETE FROM thread_summaries WHERE threadId=?')
  for (const {id} of affected) {
    reset.run(id)
    clear.run(id)
    invalidateThreadDerivedContext(db,String(id))
  }
}
