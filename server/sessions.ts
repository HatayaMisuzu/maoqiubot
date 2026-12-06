import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, must, now, one, required, unpack } from './db/primitives.ts'
import { assertBotAllowed } from './tasks/bots.ts'
import { assertNativeBindingScope, createThread, getThread, homeRead, message, messages, queueNativeBindingRelease } from './tasks/index.ts'
import { modelSettings, selectedModel, type ModelConfig } from './chat/model-settings.ts'
import { invalidateThreadDerivedContext, listActiveSegments } from './context/segments.ts'
import { deleteIndexEntry, rebuildHistoryIndex } from './context/index-store.ts'
import { hasHistoryFts } from './db/nextgen.ts'
import { extractQueryTerms } from './context/retrieval.ts'
import { getSubbot, isInternalBotInstance, resolveSubbotModel, subbotAdapterKey } from './subbots/index.ts'
import { authoritativeProjectSpecs } from './subbots/specs.ts'
import { getDeliverable } from './deliverables/index.ts'
import { effectiveDataSharing } from './chat/principal.ts'

type Sharing = Pick<ModelConfig,'shareProject'|'sharePersonal'|'shareAttachments'> | undefined
const readable = (state:string) => state==='active' || state==='archived'
const visibleMessage = `m.kind IN ('message','task_update') AND COALESCE(json_extract(m.data,'$.communication.visibility'),'user_visible')='user_visible'`
const messageInThreadScope = `(m.taskId IS NULL OR EXISTS(SELECT 1 FROM tasks task WHERE task.id=m.taskId
  AND task.projectId IS (SELECT projectId FROM threads WHERE id=m.threadId)))`
const afterReset = `COALESCE((SELECT anchor.rowid FROM thread_context_resets reset JOIN messages anchor ON anchor.id=reset.throughMessageId
  WHERE reset.threadId=m.threadId),0)`
const historyRows = `FROM messages m JOIN threads t ON t.id=m.threadId
  LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=m.threadId
  WHERE t.state IN ('active','archived') AND t.instanceId=? AND ${visibleMessage} AND ${messageInThreadScope}
  AND (parent.taskId IS NULL OR EXISTS(SELECT 1 FROM tasks task WHERE task.id=parent.taskId AND task.projectId IS t.projectId))
  AND COALESCE(parent.kind,'')<>'deleted_message' AND m.rowid>${afterReset} AND COALESCE(parent.rowid,m.rowid)>${afterReset}`

function integer(value:unknown, fallback:number, max:number, min=1){
  const number=Number(value??fallback)
  if(!Number.isSafeInteger(number)||number<min||number>max)fail('分页参数超出范围')
  return number
}

export function mainThread(db:DatabaseSync){
  return must(db,"SELECT * FROM threads WHERE kind='main'")
}

export function listThreads(db:DatabaseSync,query:URLSearchParams){
  const state=query.get('state')??'active'
  if(!['active','deleted','archived','purged'].includes(state))fail('未知会话状态')
  const instance=query.get('instanceId')
  const title=(query.get('q')??'').trim()
  if(title.length>120)fail('会话检索词最多 120 字符')
  const project=query.get('projectId')||null
  // Legacy callers without pagination expect the full list.
  const limit=query.has('limit')?integer(query.get('limit'),50,200):-1
  return db.prepare(`SELECT t.* FROM threads t WHERE state=? AND (? IS NULL OR instanceId=?)
    AND (?=0 OR projectId IS ?) AND instr(lower(COALESCE(title,'')),lower(?))>0
    AND (?<>'purged' OR (t.kind='native' AND t.sessionId IS NOT NULL AND COALESCE(t.nativeReleased,0)=0))
    AND NOT EXISTS(SELECT 1 FROM task_drafts d WHERE d.threadId=t.id)
    ORDER BY (kind='main') DESC,lastActivity DESC,t.id LIMIT ? OFFSET ?`)
    .all(state,instance,instance,Number(query.has('projectId')),project,title,state,limit,integer(query.get('offset'),0,Number.MAX_SAFE_INTEGER,0))
}

function historyScope(db:DatabaseSync,thread:any,model:Sharing){
  if(!readable(thread.state)||!isInternalBotInstance(db,String(thread.instanceId)))fail('无法读取此会话历史',403)
  if(model && !(thread.projectId?model.shareProject:model.sharePersonal))fail('当前模型未获准读取此范围的历史',403)
}

// Assistant text and summaries may derive from earlier attachments without a direct reference.
const modelHistoryFilter = `AND (? OR (m.role='user' AND COALESCE(json_array_length(m.refs),0)=0 AND COALESCE(json_array_length(m.data,'$.attachmentIds'),0)=0
  AND COALESCE(json_array_length(parent.refs),0)=0 AND COALESCE(json_array_length(parent.data,'$.attachmentIds'),0)=0))`
export function historySearch(db:DatabaseSync,current:any,model:Sharing,args:any){
  historyScope(db,current,model)
  const q=required(args.query,'搜索片段')
  if(q.length>512)fail('搜索片段过长')
  const limit=integer(args.limit,20,100)
  const exactItems=db.prepare(`SELECT m.id,m.threadId,t.title,m.createdAt,m.role,
    substr(m.text,max(1,instr(lower(m.text),lower(?))-100),600) AS text
    ${historyRows} AND t.projectId IS ? AND instr(lower(m.text),lower(?))>0 ${modelHistoryFilter}
    ORDER BY m.rowid DESC LIMIT ?`).all(q,current.instanceId,current.projectId,q,Number(model?.shareAttachments!==false),limit) as any[]
  if(exactItems.length>=limit)return {items:exactItems}
  const seen=new Set(exactItems.map(item=>String(item.id)))
  const terms=extractQueryTerms(q).slice(0,16)
  if(terms.length&&hasHistoryFts(db)){
    const ftsTerms=terms.filter(term=>Array.from(term).length>=3)
    if(ftsTerms.length){
      try{
        const matchExpr=ftsTerms.map(t=>'"'+t.replaceAll('"','""')+'"').join(' OR ')
        const candidates=db.prepare(`SELECT e.objectId FROM history_fts
          JOIN history_index_entries e ON e.key=history_fts.rowid
          JOIN threads t ON t.id=e.threadId
          WHERE history_fts MATCH ? AND e.kind='message' AND t.instanceId=? AND e.projectId IS ?
          ORDER BY bm25(history_fts) ASC, e.sourceRowid DESC LIMIT ?`).all(matchExpr,current.instanceId,current.projectId,limit*2) as any[]
        for(const cand of candidates){
          if(exactItems.length>=limit)break
          const mid=String(cand.objectId)
          if(seen.has(mid))continue
          const verified=one(db,`SELECT m.id,m.threadId,t.title,m.createdAt,m.role,substr(m.text,1,600) AS text
            ${historyRows} AND t.projectId IS ? AND m.id=? ${modelHistoryFilter}`,current.instanceId,current.projectId,mid,Number(model?.shareAttachments!==false))
          if(verified){seen.add(mid);exactItems.push(verified)}
        }
      }catch{}
    }
  }
  return {items:exactItems}
}
export function historyRead(db:DatabaseSync,current:any,model:Sharing,args:any){
  historyScope(db,current,model)
  const target=getThread(db,required(args.threadId,'会话 ID'))
  if(!readable(target.state)||target.projectId!==current.projectId||target.instanceId!==current.instanceId)fail('会话不在可读范围',403)
  if(args.summary){
    const reset=one(db,`SELECT m.rowid AS seq, r.version FROM thread_context_resets r JOIN messages m ON m.id=r.throughMessageId WHERE r.threadId=?`,target.id)??{seq:0,version:0}
    const summary=model?.shareAttachments===false?null:one(db,`SELECT s.body,s.throughMessageId,s.updatedAt FROM thread_summaries s
      JOIN messages m ON m.id=s.throughMessageId WHERE s.threadId=? AND m.rowid>${afterReset}`,target.id)
    const segments=listActiveSegments(db,target.id,Number(reset.version??0),Number(reset.seq??0),{
      includeAttachments:model?.shareAttachments!==false,
      includePersonal:model?.sharePersonal!==false,
      includeProject:model?.shareProject!==false
    },200).map(s=>({segmentId:s.segmentId,level:s.level,fromMessageId:s.fromMessageId,throughMessageId:s.throughMessageId,topic:s.topic,brief:s.brief,createdAt:s.createdAt}))
    return {threadId:target.id,summary:summary??null,segments}
  }
  const cursor=args.before?must(db,'SELECT rowid AS n FROM messages WHERE id=? AND threadId=?',required(args.before,'游标'),target.id).n:Number.MAX_SAFE_INTEGER
  const limit=integer(args.limit,20,100)
  const rows=db.prepare(`SELECT m.id,m.createdAt,m.role,m.text ${historyRows} AND t.id=? AND m.rowid<? ${modelHistoryFilter}
    ORDER BY m.rowid DESC LIMIT ?`).all(current.instanceId,target.id,cursor,Number(model?.shareAttachments!==false),limit+1)
  const items=rows.slice(0,limit).reverse()
  return {threadId:target.id,items,nextBefore:rows.length>limit?items[0].id:null}
}

function modelSharing(dir:string):Sharing{
  const active=modelSettings(dir).activeId
  if(active.startsWith('plugin:'))return {sharePersonal:false,shareProject:false,shareAttachments:false}
  return selectedModel(dir)?.model
}
function targetSharing(db:DatabaseSync,dir:string,target:any):Sharing{
  if(target.instanceId==='main')return modelSharing(dir)
  const inst=must(db,'SELECT adapterKey,profileId FROM instances WHERE id=?',target.instanceId)
  if(inst.adapterKey===subbotAdapterKey){
    const sub=getSubbot(db,dir,String(target.instanceId))
    const resolved=resolveSubbotModel(dir,sub)
    return effectiveDataSharing({
      provider:!resolved.available?'unknown':(resolved.protocol==='codex'||resolved.protocol==='codex_cli')?'codex':resolved.protocol==='plugin'?'plugin':'configured',
      model:resolved.config?.model,permissions:sub.permissions
    })
  }
  return inst.adapterKey==='model-api'?selectedModel(dir,inst.profileId)?.model:undefined
}

type SharedItem={id:string;role:string;text:string;createdAt:string;attachments:{id:string;name:string}[]}
function checkSnapshot(db:DatabaseSync,dir:string,target:any,items:SharedItem[],sourceProjectId:string|null){
  const model=targetSharing(db,dir,target)
  if(model && !(target.projectId?model.shareProject:model.sharePersonal))fail('目标模型未获准读取此范围的资料',403)
  if(model && !(sourceProjectId?model.shareProject:model.sharePersonal))fail('目标模型未获准读取来源范围的资料',403)
  for(const item of items){
    for(const attachment of item.attachments){
      if(model?.shareAttachments===false)fail('目标模型未获准读取附件',403)
      const asset=homeRead(db,dir,'/attachments/'+encodeURIComponent(attachment.id),target.projectId,'meta=1')
      if(!target.projectId&&(asset.projectIds?.length||asset.endpointIds?.length))fail('附件尚未授权给个人范围',403)
    }
  }
}

export function shareThread(db:DatabaseSync,dir:string,sourceId:string,args:any,ownerTransfer=false){
  const source=getThread(db,sourceId)
  if(!readable(source.state))fail('来源会话已删除',410)
  if(Boolean(args.targetThreadId)===Boolean(args.newThread))fail('请选择一个分享目标')
  const draft=args.newThread
  const target=draft?{instanceId:required(draft.instanceId??'main','Bot ID'),projectId:Object.hasOwn(draft,'projectId')?draft.projectId:source.projectId,state:'active'}:
    getThread(db,required(args.targetThreadId,'目标会话 ID'))
  if(target.state!=='active'||target.id===source.id)fail('请选择其他活跃会话',409)
  const crossProject=target.projectId!==source.projectId
  if(crossProject&&(!ownerTransfer||!args.preview&&args.confirmCrossProject!==true))
    fail('跨范围分享须由本机所有者核对目标并明确确认',403)
  const selected=args.messageIds
  if(selected!==undefined&&(!Array.isArray(selected)||!selected.length||selected.some(id=>typeof id!=='string')||new Set(selected).size!==selected.length))
    fail('请选择有效且不重复的消息')
  const rows=db.prepare(`SELECT m.* FROM messages m WHERE m.threadId=? AND ${visibleMessage} AND ${messageInThreadScope}
    AND m.rowid>${afterReset} AND NOT EXISTS(SELECT 1 FROM messages parent WHERE parent.threadId=m.threadId
      AND parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo'))
      AND (parent.rowid<=${afterReset} OR parent.kind='deleted_message' OR (parent.taskId IS NOT NULL AND NOT EXISTS(
        SELECT 1 FROM tasks task WHERE task.id=parent.taskId AND task.projectId IS (SELECT projectId FROM threads WHERE id=m.threadId)))))
    AND (? IS NULL OR m.id IN(SELECT value FROM json_each(?))) ORDER BY m.rowid`).iterate(sourceId,selected?1:null,JSON.stringify(selected??[]))
  const items:SharedItem[]=[]
  const model=targetSharing(db,dir,target)
  let size=0
  for(const row of rows){
    const m=unpack(row,['refs','data'])
    if(crossProject&&m.role!=='user')continue
    // Material snapshots can contain private paths and earlier shares. Only send ordinary chat text and authorized attachments.
    if((m.refs??[]).some((ref:any)=>ref.type!=='attachment'))continue
    if(model?.shareAttachments===false && m.role!=='user')continue
    const ids=new Set<string>([...(m.data?.attachmentIds??[]),...(m.refs??[]).map((r:any)=>r.id)])
    const attachments=[...ids].map(id=>({id,name:homeRead(db,dir,'/attachments/'+encodeURIComponent(id),source.projectId,'meta=1').name}))
    size+=Buffer.byteLength(m.text??'','utf8')
    if(size>2*1024*1024)fail('所选原文超过 2 MiB，请缩小范围',413)
    items.push({id:m.id,role:m.role,text:m.text,createdAt:m.createdAt,attachments})
  }
  if(!items.length||selected&&items.length!==selected.length)fail('所选消息包含无法分享或已重置的内容',403)
  checkSnapshot(db,dir,target,items,source.projectId)
  const sourceResetVersion=Number(one(db,'SELECT version FROM thread_context_resets WHERE threadId=?',source.id)?.version??0)
  const result={sourceThreadId:source.id,sourceProjectId:source.projectId,sourceTitle:source.title,
    sourceResetVersion,sourceContextRevision:Number(source.contextRevision??0),
    targetThreadId:target.id??null,crossProject,items}
  if(args.preview===true)return result
  if(draft)result.targetThreadId=createThread(db,dir,{instanceId:target.instanceId,projectId:target.projectId,title:draft.title??source.title}).id
  const shareId=message(db,result.targetThreadId,'system','shared_context','来自「'+source.title+'」的 '+items.length+' 条分享资料',result)
  db.prepare('INSERT INTO thread_shares(messageId,targetThreadId) VALUES(?,?)').run(shareId,result.targetThreadId)
  return {...result,shareId}
}

export type HandoffEvidenceRef = { type: 'record' | 'attachment' | 'source' | 'deliverable'; id: string }

function sanitizeHandoffLines(raw: unknown, maxItems = 15, maxLen = 600): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim().slice(0, maxLen))
    .slice(0, maxItems)
}

function assertHandoffNoSecrets(text: string) {
  if (/(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{24,})/i.test(text)) {
    fail('交接内容疑似包含密钥或凭据，已阻止发送', 403)
  }
}

export function createExplicitHandoff(db: DatabaseSync, dir: string, sourceId: string, args: any, ownerTransfer = false) {
  const source = getThread(db, sourceId)
  if (!readable(source.state)) fail('来源会话已删除', 410)
  if (Boolean(args.targetThreadId) === Boolean(args.newThread)) fail('请选择一个交接目标会话或新建目标会话')
  const draft = args.newThread
  const target = draft
    ? {
        id: null as string | null,
        instanceId: required(draft.instanceId ?? 'main', 'Bot ID'),
        projectId: Object.hasOwn(draft, 'projectId') ? draft.projectId : source.projectId,
        state: 'active'
      }
    : getThread(db, required(args.targetThreadId, '目标会话 ID'))
  if (target.state !== 'active' || target.id === source.id) fail('请选择其他活跃会话', 409)
  const crossProject = target.projectId !== source.projectId
  if (crossProject && (!ownerTransfer || args.confirmCrossProject !== true)) {
    fail('跨项目交接须由本机所有者明确确认，禁止自动跨项目传递', 403)
  }
  const progress = required(args.progress ?? args.summary, '当前进度').slice(0, 2000)
  const completed = sanitizeHandoffLines(args.completed)
  const unresolved = sanitizeHandoffLines(args.unresolved)
  const acceptanceCriteria = sanitizeHandoffLines(args.acceptanceCriteria ?? args.doneWhen)
  const constraints = sanitizeHandoffLines(args.constraints)
  assertHandoffNoSecrets([progress, ...completed, ...unresolved, ...acceptanceCriteria, ...constraints].join('\n'))

  const targetModel = targetSharing(db, dir, target)
  if (targetModel && !(target.projectId ? targetModel.shareProject : targetModel.sharePersonal)) {
    fail('目标模型或小毛球未获准读取此范围的交接资料', 403)
  }
  if (targetModel && !(source.projectId ? targetModel.shareProject : targetModel.sharePersonal)) {
    fail('目标模型或小毛球未获准读取来源范围的交接资料', 403)
  }

  const evidenceRefs: HandoffEvidenceRef[] = []
  const attachmentIds: string[] = []
  if (Array.isArray(args.evidenceRefs)) {
    for (const rawRef of args.evidenceRefs.slice(0, 15)) {
      if (!rawRef || typeof rawRef !== 'object' || !['record', 'attachment', 'source', 'deliverable'].includes(String(rawRef.type))) {
        fail('交接证据引用类型无效')
      }
      const refId = required(rawRef.id, '证据引用 ID')
      if (rawRef.type === 'deliverable') {
        const deliv = getDeliverable(db, refId)
        if (deliv.projectId !== target.projectId) fail('交付物不属于目标项目范围', 403)
        if (targetModel?.shareAttachments === false) fail('目标模型未获准读取附件与交付物引用', 403)
        evidenceRefs.push({ type: 'deliverable', id: refId })
      } else {
        if (rawRef.type === 'attachment' && targetModel?.shareAttachments === false) {
          fail('目标模型未获准读取附件引用', 403)
        }
        const asset = homeRead(db, dir, '/' + rawRef.type + 's/' + encodeURIComponent(refId), target.projectId, 'meta=1')
        const inScope = rawRef.type === 'record'
          ? asset.projectId === target.projectId
          : target.projectId
            ? asset.projectIds?.includes(target.projectId)
            : !asset.projectIds?.length && !asset.endpointIds?.length
        if (!inScope) fail('交接证据引用不属于目标授权范围', 403)
        if (rawRef.type === 'attachment') attachmentIds.push(refId)
        evidenceRefs.push({ type: rawRef.type, id: refId })
      }
    }
  }

  const specSnap = target.projectId ? authoritativeProjectSpecs(db, String(target.projectId)) : null
  const sourceResetVersion = Number(one(db, 'SELECT version FROM thread_context_resets WHERE threadId=?', source.id)?.version ?? 0)
  const dedupKey = typeof args.dedupKey === 'string' && args.dedupKey.trim()
    ? args.dedupKey.trim().slice(0, 160)
    : createHash('sha256').update(JSON.stringify([
        source.id, target.id ?? draft?.title ?? '', target.instanceId, progress, completed, unresolved, evidenceRefs
      ])).digest('hex')

  const resolvedTargetId = draft
    ? createThread(db, dir, {
        instanceId: target.instanceId,
        projectId: target.projectId,
        title: draft.title ?? `交接 · ${source.title}`.slice(0, 80)
      }).id
    : String(target.id)

  const existing = one(db, `
    SELECT s.messageId, m.data FROM thread_shares s JOIN messages m ON m.id=s.messageId
    WHERE s.targetThreadId=? AND m.kind='shared_context'
      AND json_extract(m.data,'$.kind')='explicit_handoff'
      AND json_extract(m.data,'$.dedupKey')=?
    ORDER BY m.rowid DESC LIMIT 1
  `, resolvedTargetId, dedupKey)
  if (existing) {
    const prev = JSON.parse(String(existing.data))
    return { ...prev, handoffId: String(existing.messageId), shareId: String(existing.messageId), deduplicated: true, ack: 'duplicate' }
  }

  const packet = {
    kind: 'explicit_handoff' as const,
    dedupKey,
    sourceThreadId: source.id,
    sourceProjectId: source.projectId,
    sourceTitle: source.title,
    sourceBotId: String(source.instanceId ?? 'main'),
    targetThreadId: resolvedTargetId,
    targetBotId: String(target.instanceId),
    projectId: target.projectId ?? null,
    taskId: typeof args.taskId === 'string' ? args.taskId : (source.taskId ?? null),
    goalId: typeof args.goalId === 'string' ? args.goalId : null,
    progress,
    completed,
    unresolved,
    acceptanceCriteria,
    evidenceRefs,
    attachmentIds,
    specVersionDigest: specSnap?.versionDigest ?? null,
    constraints,
    crossProject,
    sourceContextRevision: Number(source.contextRevision ?? 0),
    sourceResetVersion,
    createdAt: now()
  }
  const summaryText = `来自「${source.title}」的结构化交接：${progress.slice(0, 200)}`
  const shareId = message(db, resolvedTargetId, 'system', 'shared_context', summaryText, packet)
  db.prepare('INSERT INTO thread_shares(messageId,targetThreadId) VALUES(?,?)').run(shareId, resolvedTargetId)
  return { ...packet, handoffId: shareId, shareId, deduplicated: false, ack: 'received' }
}

export function pendingShareRefs(db:DatabaseSync,threadId:string){
  return db.prepare("SELECT 'share' AS type,messageId AS id FROM thread_shares WHERE targetThreadId=? AND sentWith IS NULL ORDER BY rowid")
    .all(threadId) as {type:'share',id:string}[]
}
export function readShareMaterial(db:DatabaseSync,dir:string,threadId:string,shareId:string){
  const row=must(db,`SELECT m.data FROM thread_shares s JOIN messages m ON m.id=s.messageId
    WHERE s.targetThreadId=? AND s.messageId=? AND m.kind='shared_context'`,threadId,shareId)
  const snapshot=JSON.parse(row.data),target=getThread(db,threadId)
  if(snapshot.kind==='explicit_handoff'){
    if(snapshot.sourceThreadId){
      const src=one(db,'SELECT state FROM threads WHERE id=?',snapshot.sourceThreadId)
      if(!src||['deleted','purged'].includes(String(src.state)))fail('来源会话已删除，该交接引用已失效',410)
      if(snapshot.sourceResetVersion!==undefined){
        const liveReset=Number(one(db,'SELECT version FROM thread_context_resets WHERE threadId=?',snapshot.sourceThreadId)?.version??0)
        if(liveReset!==Number(snapshot.sourceResetVersion))fail('来源会话已重置上下文，该交接引用已失效',410)
      }
    }
    const targetModel=targetSharing(db,dir,target)
    if(targetModel&&!(target.projectId?targetModel.shareProject:targetModel.sharePersonal))fail('目标模型未获准读取此交接资料',403)
    if(targetModel&&!(snapshot.sourceProjectId?targetModel.shareProject:targetModel.sharePersonal))fail('目标模型未获准读取来源范围的交接资料',403)
    const liveEvidence:HandoffEvidenceRef[]=[]
    const revokedRefs:{type:string;id:string;reason:string}[]=[]
    const validAttachmentIds:string[]=[]
    for(const ref of (snapshot.evidenceRefs??[]) as HandoffEvidenceRef[]){
      try{
        if(ref.type==='deliverable'){
          if(targetModel?.shareAttachments===false){revokedRefs.push({...ref,reason:'目标模型未获准读取交付物'});continue}
          const deliv=getDeliverable(db,ref.id)
          if(deliv.projectId!==target.projectId){revokedRefs.push({...ref,reason:'交付物范围已变更'});continue}
          liveEvidence.push(ref)
        }else{
          if(ref.type==='attachment'&&targetModel?.shareAttachments===false){revokedRefs.push({...ref,reason:'目标模型未获准读取附件'});continue}
          const asset=homeRead(db,dir,'/'+ref.type+'s/'+encodeURIComponent(ref.id),target.projectId,'meta=1')
          const inScope=ref.type==='record'
            ? asset.projectId===target.projectId && !asset.forgotten
            : target.projectId ? asset.projectIds?.includes(target.projectId) : !asset.projectIds?.length&&!asset.endpointIds?.length
          if(!inScope){revokedRefs.push({...ref,reason:'引用授权已撤回或超出范围'});continue}
          liveEvidence.push(ref)
          if(ref.type==='attachment')validAttachmentIds.push(ref.id)
        }
      }catch{
        revokedRefs.push({...ref,reason:'引用对象已删除、遗忘或不可访问'})
      }
    }
    const warnings:string[]=[]
    if(snapshot.specVersionDigest&&target.projectId){
      const liveDigest=authoritativeProjectSpecs(db,String(target.projectId)).versionDigest
      if(liveDigest!==snapshot.specVersionDigest)warnings.push(`项目权威规范已从 ${snapshot.specVersionDigest} 更新为 ${liveDigest}，请以最新规范为准。`)
    }
    if(revokedRefs.length)warnings.push(`有 ${revokedRefs.length} 条原交接证据引用已失效或被撤回，未向本次会话提供。`)
    return {
      type:'share',id:shareId,
      text:JSON.stringify({
        kind:'explicit_handoff',sourceThreadId:snapshot.sourceThreadId,sourceTitle:snapshot.sourceTitle,
        sourceBotId:snapshot.sourceBotId,progress:snapshot.progress,completed:snapshot.completed,
        unresolved:snapshot.unresolved,acceptanceCriteria:snapshot.acceptanceCriteria,
        constraints:snapshot.constraints,specVersionDigest:snapshot.specVersionDigest,
        evidenceRefs:liveEvidence,revokedRefs,warnings
      }),
      attachmentIds:validAttachmentIds
    }
  }
  checkSnapshot(db,dir,target,snapshot.items,snapshot.sourceProjectId??null)
  return {type:'share',id:shareId,text:JSON.stringify({sourceThreadId:snapshot.sourceThreadId,sourceTitle:snapshot.sourceTitle,items:snapshot.items}),
    attachmentIds:[...new Set<string>(snapshot.items.flatMap((item:SharedItem)=>item.attachments.map(a=>a.id)))]}
}
export function markSharesSent(db:DatabaseSync,threadId:string,refs:{type:string;id:string}[],messageId:string){
  const mark=db.prepare('UPDATE thread_shares SET sentWith=? WHERE targetThreadId=? AND messageId=? AND sentWith IS NULL')
  for(const ref of refs)if(ref.type==='share')mark.run(messageId,threadId,ref.id)
}

export function threadImpact(db:DatabaseSync,key:string){
  const thread=getThread(db,key)
  const tasks=db.prepare('SELECT t.id,t.status,t.workThreadId,l.relation FROM tasks t JOIN task_threads l ON l.taskId=t.id WHERE l.threadId=?').all(key)
  const runs=db.prepare('SELECT id,status FROM runs WHERE threadId=? OR taskId IN(SELECT taskId FROM task_threads WHERE threadId=?)').all(key,key)
  const jobs=db.prepare("SELECT id,status FROM chat_jobs WHERE threadId=? AND status IN ('queued','working','awaiting_approval','budget_paused')").all(key)
  const held=one(db,"SELECT count(*) AS n FROM commands WHERE threadId=? AND status IN ('held','waiting','uncertain','sent','queued','received') AND (status IN ('held','waiting','uncertain') OR runId IN(SELECT id FROM runs WHERE status NOT IN ('completed','failed','blocked','cancelled')))",key).n
  const shares=one(db,"SELECT COUNT(*) n FROM messages WHERE kind='shared_context' AND (threadId=? OR json_extract(data,'$.sourceThreadId')=?)",key,key).n
  const nativeRelease=thread.state==='purged'&&thread.kind==='native' ? one(db,`SELECT r.id AS runId,r.status
    FROM commands c JOIN runs r ON r.id=c.runId WHERE c.threadId=? AND c.kind='prepare'
    AND json_extract(c.payload,'$.nativeOperation.action')='release' ORDER BY c.rowid DESC LIMIT 1`,key) : undefined
  return {tasks,runs,jobs,shares,held,nativeRelease,canPurge:thread.kind!=='main'&&!jobs.length&&!held&&runs.every(r=>['completed','failed','blocked','cancelled'].includes(String(r.status))),
    scope:'仅清理本话题的工作台聊天缓存。任务、交付、来源以外的快照、长期记忆、导出及原生会话单独保留。'}
}

export function nativeLifecycle(db:DatabaseSync,dir:string,thread:any,action:'fork'|'archive'|'unarchive'|'delete',title?:string,actor='user'){
  const inst=must(db,'SELECT * FROM instances WHERE id=?',thread.instanceId)
  if(!thread.sessionId||!JSON.parse(inst.capabilities||'{}').nativeActions?.includes(action)){
    if(action==='fork'||action==='delete'||action==='unarchive'&&thread.nativeArchived)fail('此连接器未提供该原生会话操作',409)
    return null
  }
  if(!inst.online)fail('原生实例离线，无法同步此操作',409)
  assertNativeBindingScope(db,inst,thread)
  if(thread.nativeInvalid)fail('原生绑定已失效，可查看工作台已保存的记录',409)
  assertBotAllowed(db,inst.id,actor==='user'?'direct':'delegate',thread.projectId)
  const active=one(db,"SELECT id FROM runs WHERE threadId=? AND status NOT IN ('completed','failed','blocked','cancelled')",thread.id)
  if(active){
    if(action==='archive')return null
    fail('会话有未结束或待核对的运行',409)
  }
  const target=action==='fork'?createThread(db,dir,{instanceId:inst.id,projectId:thread.projectId,title:title||thread.title+' · 分支'}):thread
  const runId=id(),commandId=id(),created=now()
  db.prepare("INSERT INTO runs(id,threadId,instanceId,status,createdAt) VALUES(?,?,?,'queued',?)").run(runId,target.id,inst.id,created)
  const payload={nativeOperation:{action,sourceThreadId:thread.id,sourceSessionId:thread.sessionId},...(actor==='user'?{}:{communication:{sender:{kind:'main_bot',id:'main'}}})}
  db.prepare("INSERT INTO commands(id,threadId,runId,instanceId,kind,payload,status,createdAt) VALUES(?,?,?,?,'prepare',?,'queued',?)")
    .run(commandId,target.id,runId,inst.id,JSON.stringify(payload),created)
  changed(db,'thread',{threadId:target.id,instanceId:target.instanceId,runId})
  return {...target,runId,commandId,scope:'native_pending'}
}

export function threadLifecycle(db:DatabaseSync,key:string,b:any,dir=''){
  const thread=getThread(db,key)
  if(thread.state==='purged'&&b.action!=='releaseNative')fail('本地聊天缓存已永久清理',410)
  if(thread.kind==='main'&&['archive','delete','purge'].includes(b.action))fail('固定主会话无法归档或删除',409)
  const updateState=(state:string)=>db.prepare('UPDATE threads SET state=? WHERE id=?').run(state,key)
  if(one(db,`SELECT 1 FROM commands c JOIN runs r ON r.id=c.runId WHERE (c.threadId=? OR json_extract(c.payload,'$.nativeOperation.sourceThreadId')=?)
    AND json_extract(c.payload,'$.nativeOperation.action') IS NOT NULL AND r.status NOT IN ('completed','cancelled','failed','blocked')`,key,key))
    fail('原生会话操作仍在处理或等待核对',409)
  if(b.action==='releaseNative'){
    if(b.confirm!==true)fail('请确认只解除工作台绑定，原生客户端历史可能仍然存在',409)
    return queueNativeBindingRelease(db,thread,required(b.sessionId,'原生会话 ID'))
  }
  switch(b.action){
    case 'markInvalid': {
      if(thread.kind!=='native'||!thread.sessionId||b.sessionId!==thread.sessionId||b.confirm!==true||!threadImpact(db,key).canPurge)
        fail('须先核对原生会话、所有运行和送达状态',409)
      const reason=required(b.reason,'原生失效依据').slice(0,500)
      db.prepare("UPDATE threads SET nativeInvalid=?,state='archived' WHERE id=?").run(reason,key)
      break
    }
    case 'replaceNative': {
      const unverified=thread.kind==='native'&&thread.sessionId&&!thread.nativeRuntimeScopeId&&
        one(db,"SELECT 1 FROM instances WHERE id=? AND adapterKey='codex'",thread.instanceId)
      if(thread.kind!=='native'||(!thread.nativeInvalid&&!unverified)||!readable(thread.state)||!threadImpact(db,key).canPurge)
        fail('请先核对并标记旧绑定失效',409)
      assertBotAllowed(db,thread.instanceId,'direct',thread.projectId)
      const target=createThread(db,dir,{instanceId:thread.instanceId,projectId:thread.projectId,title:b.title||thread.title+' · 接续'})
      message(db,target.id,'system','activity','接续已失效的原生会话',{replacesThreadId:key,oldSessionId:thread.sessionId})
      message(db,key,'system','activity','已建立替代话题',{replacementThreadId:target.id})
      if(b.messageIds)shareThread(db,dir,key,{messageIds:b.messageIds,targetThreadId:target.id})
      return {...target,scope:'workbench',replacesThreadId:key}
    }
    case 'setMain': {
      const previous=mainThread(db)
      if(b.confirm!==true||b.previousMainId!==previous.id||thread.state!=='active'||thread.instanceId!=='main'||thread.projectId||thread.kind!=='side')
        fail('请核对原主会话并明确选择个人侧聊',409)
      db.prepare("UPDATE threads SET kind='side' WHERE id=?").run(previous.id)
      db.prepare("UPDATE threads SET kind='main',source='owner_selected' WHERE id=?").run(key)
      changed(db,'thread',{threadId:previous.id,instanceId:previous.instanceId,action:'setMain'})
      changed(db,'thread',{threadId:key,instanceId:thread.instanceId,action:'setMain'})
      break
    }
    case 'deleteNative':
      if(thread.state!=='deleted'||b.confirm!==true||b.sessionId!==thread.sessionId||thread.nativeInvalid||!threadImpact(db,key).canPurge)
        fail('请核对原生绑定、关联运行和删除范围并明确确认',409)
      return nativeLifecycle(db,dir,thread,'delete')
    case 'fork': {
      if(!readable(thread.state)||thread.instanceId==='main')fail('请选择可读取的原生会话',409)
      return nativeLifecycle(db,dir,thread,'fork',b.title)
    }
    case 'rename': {
      const title=required(b.title,'会话名称')
      if(title.length>120)fail('会话名称最多 120 个字符')
      if(!readable(thread.state))fail('请先恢复会话',409)
      db.prepare('UPDATE threads SET title=? WHERE id=?').run(title,key)
      break
    }
    case 'archive':
      if(!readable(thread.state))fail('请先恢复会话',409)
      if(thread.state==='active'&&thread.sessionId){
        const queued=nativeLifecycle(db,dir,thread,'archive')
        if(queued)return queued
      }
      updateState('archived')
      break
    case 'restore':
      if(thread.nativeArchived)return nativeLifecycle(db,dir,thread,'unarchive')
      updateState('active')
      if(isInternalBotInstance(db,String(thread.instanceId)))rebuildHistoryIndex(db,{threadId:key})
      break
    case 'delete':
      updateState('deleted')
      if(isInternalBotInstance(db,String(thread.instanceId)))invalidateThreadDerivedContext(db,key)
      break
    case 'purge': {
      if(thread.state!=='deleted'||b.confirm!==true)fail('请先移到最近删除，核对影响并明确确认清理',409)
      if(!threadImpact(db,key).canPurge)fail('尚有未结束、待核对或挂起的操作',409)
      invalidateThreadDerivedContext(db,key)
      db.prepare('DELETE FROM context_runs WHERE threadId=?').run(key)
      db.prepare('DELETE FROM thread_shares WHERE targetThreadId=?').run(key)
      db.prepare("DELETE FROM memory_candidates WHERE threadId=?").run(key)
      db.prepare("DELETE FROM thread_summaries WHERE threadId=?").run(key)
      db.prepare("UPDATE messages SET kind='deleted_message',text='',refs='[]',data='{}' WHERE threadId=?").run(key)
      db.prepare("UPDATE commands SET payload='{}',detail=NULL WHERE threadId=?").run(key)
      db.prepare("UPDATE chat_jobs SET operation=NULL,checkpoint=NULL,inFlight=NULL WHERE threadId=?").run(key)
      // Preserve request signatures so a retry can never execute a previously applied write again.
      db.prepare(`UPDATE requests SET result=json_object('status','previously_applied','threadId',?)
        WHERE json_extract(result,'$.targetThreadId')=? AND json_type(result,'$.items')='array'`).run(key,key)
      db.prepare("UPDATE threads SET state='purged',title='已清理会话',contextRevision=contextRevision+1 WHERE id=?").run(key)
      break
    }
    case 'reset': {
      if(!readable(thread.state)||!isInternalBotInstance(db,String(thread.instanceId)))fail('此会话不支持本地上下文重置',409)
      const last=one(db,'SELECT id FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT 1',key)
      if(last)db.prepare(`INSERT INTO thread_context_resets(threadId,throughMessageId) VALUES(?,?) ON CONFLICT(threadId)
        DO UPDATE SET throughMessageId=excluded.throughMessageId,version=version+1`).run(key,last.id)
      db.prepare('DELETE FROM thread_summaries WHERE threadId=?').run(key)
      db.prepare('DELETE FROM thread_shares WHERE targetThreadId=? AND sentWith IS NULL').run(key)
      invalidateThreadDerivedContext(db,key)
      break
    }
    case 'deleteMessage': {
      if(!readable(thread.state)||!isInternalBotInstance(db,String(thread.instanceId)))fail('只支持清理毛球或小毛球会话中的消息',409)
      const mid=required(b.messageId,'消息 ID')
      must(db,"SELECT id FROM messages WHERE threadId=? AND id=? AND kind IN ('message','shared_context','task_update')",key,mid)
      if(one(db,"SELECT id FROM chat_jobs WHERE messageId=? AND status IN ('working','queued','awaiting_approval','budget_paused')",mid))fail('请先停止这条消息的生成',409)
      db.prepare("UPDATE chat_jobs SET operation=NULL,checkpoint=NULL,inFlight=NULL WHERE messageId=?").run(mid)
      db.prepare('DELETE FROM thread_summaries WHERE threadId=?').run(key)
      db.prepare('DELETE FROM memory_candidates WHERE messageId=?').run(mid)
      db.prepare('DELETE FROM thread_shares WHERE messageId=?').run(mid)
      db.prepare(`UPDATE messages SET kind='deleted_message',text='',refs='[]',data='{}'
        WHERE threadId=? AND (id=? OR (kind='tool' AND json_extract(data,'$.replyTo')=?))`).run(key,mid,mid)
      db.prepare('UPDATE threads SET contextRevision=contextRevision+1 WHERE id=?').run(key)
      deleteIndexEntry(db,'message',mid)
      invalidateThreadDerivedContext(db,key)
      rebuildHistoryIndex(db,{threadId:key})
      break
    }
    case 'rewindMessage': {
      if(thread.state!=='active'||!isInternalBotInstance(db,String(thread.instanceId)))fail('仅支持在活跃的毛球或小毛球会话中撤销编辑',409)
      const mid=required(b.messageId,'消息 ID')
      const target=must(db,"SELECT rowid,id,text,refs,data FROM messages WHERE threadId=? AND id=? AND role='user' AND kind='message'",key,mid)
      const resetRow=one(db,'SELECT m.rowid AS r FROM thread_context_resets r JOIN messages m ON m.id=r.throughMessageId WHERE r.threadId=?',key)
      if(resetRow&&Number(target.rowid)<=Number(resetRow.r))fail('该消息位于上下文重置之前，无法撤销编辑',409)
      if(one(db,"SELECT id FROM chat_jobs WHERE threadId=? AND status IN ('working','queued','awaiting_approval','budget_paused') LIMIT 1",key))
        fail('请先停止当前正在生成的回复，再撤销编辑',409)
      const affected=db.prepare("SELECT id FROM messages WHERE threadId=? AND rowid>=? AND kind!='deleted_message'").all(key,target.rowid) as {id:string}[]
      for(const row of affected){
        db.prepare("UPDATE chat_jobs SET operation=NULL,checkpoint=NULL,inFlight=NULL WHERE messageId=?").run(row.id)
        db.prepare('DELETE FROM memory_candidates WHERE messageId=?').run(row.id)
        db.prepare('DELETE FROM thread_shares WHERE messageId=?').run(row.id)
        deleteIndexEntry(db,'message',row.id)
      }
      db.prepare('DELETE FROM thread_summaries WHERE threadId=?').run(key)
      db.prepare("UPDATE messages SET kind='deleted_message',text='',refs='[]',data='{}' WHERE threadId=? AND rowid>=? AND kind!='deleted_message'").run(key,target.rowid)
      db.prepare('UPDATE threads SET contextRevision=contextRevision+1 WHERE id=?').run(key)
      invalidateThreadDerivedContext(db,key)
      rebuildHistoryIndex(db,{threadId:key})
      let parsedRefs:unknown[]=[]
      try{parsedRefs=JSON.parse(String(target.refs||'[]'))}catch{}
      let parsedData:Record<string,unknown>={}
      try{parsedData=JSON.parse(String(target.data||'{}'))}catch{}
      changed(db,'thread',{threadId:key,instanceId:thread.instanceId,action:b.action})
      return {
        ...getThread(db,key),
        scope:'workbench',
        rewound:{
          messageId:mid,
          text:String(target.text||''),
          refs:Array.isArray(parsedRefs)?parsedRefs:[],
          attachmentIds:Array.isArray(parsedData.attachmentIds)?parsedData.attachmentIds:[],
          removedCount:affected.length
        }
      }
    }
    default:fail('未知会话操作')
  }
  changed(db,'thread',{threadId:key,instanceId:thread.instanceId,action:b.action})
  return {...getThread(db,key),scope:'workbench'}
}
export function exportThread(db:DatabaseSync,key:string){
  const thread=getThread(db,key)
  if(!readable(thread.state))fail('请先恢复会话',409)
  return {thread,scope:'workbench',messages:messages(db,key).filter(m=>m.kind!=='deleted_message'&&m.kind!=='tool'&&m.data?.communication?.visibility!=='bot_internal')
    .map(({id,role,kind,text,createdAt,data})=>({id,role,kind,text,createdAt,...(kind==='shared_context'?{items:data.items}:{})}))}
}
