import type { DatabaseSync } from 'node:sqlite'
import { fail, must, one } from './db/primitives.ts'
import { getThread } from './tasks/thread-store.ts'
import { homeRead } from './home/read.ts'
import { modelSettings, selectedModel, type ModelConfig } from './chat/model-settings.ts'
import { getSubbot, resolveSubbotModel, subbotAdapterKey } from './subbots/index.ts'
import { authoritativeProjectSpecs } from './subbots/specs.ts'
import { getDeliverable } from './deliverables/index.ts'
import { effectiveDataSharing } from './chat/principal.ts'

export type Sharing = Pick<ModelConfig,'shareProject'|'sharePersonal'|'shareAttachments'> | undefined
function modelSharing(dir:string):Sharing{
  const active=modelSettings(dir).activeId
  if(active.startsWith('plugin:'))return {sharePersonal:false,shareProject:false,shareAttachments:false}
  return selectedModel(dir)?.model
}
export function targetSharing(db:DatabaseSync,dir:string,target:any):Sharing{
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

export type SharedItem={id:string;role:string;text:string;createdAt:string;attachments:{id:string;name:string}[]}
export function checkSnapshot(db:DatabaseSync,dir:string,target:any,items:SharedItem[],sourceProjectId:string|null){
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

export type HandoffEvidenceRef = { type: 'record' | 'attachment' | 'source' | 'deliverable'; id: string }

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
