import type { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { must, one, unpack } from '../db/index.ts'
import { homeRead, latestRun } from '../tasks/index.ts'
import { allowedRoot, localFiles } from './files.ts'
import { verifyDeliverableOnDisk } from '../deliverables/index.ts'

function within(root:string,path:string){
  const rel=relative(root,path)
  return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)
}

export function checkDelivery(db:DatabaseSync,dir:string,task:any,runId?:string,roots:string[]=[],includeExcerpt=false,includeDigest=false){
  const run=runId?must(db,'SELECT id,status,instanceId FROM runs WHERE id=? AND taskId=?',runId,task.id):latestRun(db,task.workThreadId)
  const receipts=run?db.prepare(`SELECT id,kind,data,refs FROM messages WHERE threadId=? AND json_extract(data,'$.runId')=?
    AND (kind IN ('artifact','completed','failed') OR json_extract(data,'$.type') IN ('handoff','delivery'))
    ORDER BY rowid DESC LIMIT 20`).all(task.workThreadId,run.id).map(r=>unpack(r,['data','refs'])):[]
  const paths=new Map<string,string>()
  const links=new Map<string,{type:string;id:string}>()
  for(const receipt of receipts){
    const {data,refs}=receipt
    const reported=data.delivery?.paths??data.paths
    for(const path of [receipt.kind==='artifact'?data.path:undefined,...(Array.isArray(reported)?reported.slice(0,15):[])]){
      if(typeof path==='string'&&path.length<=600&&!paths.has(path)&&paths.size<12)paths.set(path,receipt.id)
    }
    for(const ref of [...(Array.isArray(refs)?refs:[]),
      ...(Array.isArray(data.attachmentIds)?data.attachmentIds.map((id:string)=>({type:'attachment',id})):[])]){
      if(typeof ref?.id==='string'&&['attachment','source','record'].includes(ref.type)&&links.size<10)links.set(ref.type+':'+ref.id,ref)
    }
  }
  const instance=run&&one(db,'SELECT nodeId,workspaceRef FROM instances WHERE id=?',run.instanceId)
  const workspace=instance?.nodeId==='local'&&instance.workspaceRef===task.brief.workspaceRef&&isAbsolute(instance.workspaceRef)
    ?resolve(instance.workspaceRef):null
  const localRoots=workspace?roots.flatMap(root=>{
    try{return [allowedRoot(root,dir)]}catch{return []}
  }):[]
  const files=[...paths].map(([path,receiptId])=>{
    if(workspace){
      const target=resolve(workspace,path)
      for(const root of localRoots){
        if(!within(workspace,target)||!within(root,target))continue
        try{
          const file=localFiles(root,relative(root,target),'archive',undefined,includeDigest)
          if(!('text' in file)||typeof file.text!=='string'||!file.text.trim())continue
          return {path,receiptId,status:'readable',bytes:file.bytes,...(file.digest?{digest:file.digest}:{}),
            ...(includeExcerpt?{excerpt:file.text.slice(0,500)}:{})}
        }catch{}
      }
    }
    return {path,receiptId,status:'unverified'}
  })
  const materials=[...links.values()].map(({type,id})=>{
    try{
      const item=homeRead(db,dir,'/'+type+'s/'+encodeURIComponent(id),task.projectId,'meta=1')
      if(!item||(type==='record'?item.projectId!==task.projectId:
        task.projectId?!item.projectIds?.includes(task.projectId):item.projectIds?.length||item.endpointIds?.length))return {type,id,status:'unverified'}
      if(type==='attachment'){
        const stored=lstatSync(join(dir,'attachments',item.id))
        if(!stored.isFile()||stored.size<=0||stored.size!==item.size)return {type,id,status:'unverified'}
      }
      return {type,id,status:'available',title:item.name??item.title,bytes:item.size}
    }catch{return {type,id,status:'unverified'}}
  })
  const deliverables=run?db.prepare(`SELECT id,title,format FROM deliverables WHERE taskId=? AND runId=? AND projectId IS ?
    AND status='verified' ORDER BY rowid DESC LIMIT 12`).all(task.id,run.id,task.projectId).map(({id,title,format})=>{
    try {
      const check=verifyDeliverableOnDisk(db,dir,String(id))
      const verified=check.ok&&check.verification?.sha256===check.liveVerification.sha256
      return {id,title,format,status:verified?'verified':'unverified',verification:check.liveVerification}
    } catch {return {id,title,format,status:'unverified'}}
  }):[]
  return {taskId:task.id,runId:run?.id??null,runStatus:run?.status??null,
    reportIds:receipts.filter(r=>r.kind!=='artifact').map(r=>r.id),
    files,materials,deliverables,criteria:task.brief.doneWhen??[],ownerReview:run?one(db,`SELECT id FROM messages WHERE threadId=? AND taskId=?
      AND role='user' AND kind='review' AND json_extract(data,'$.runId')=? ORDER BY rowid DESC LIMIT 1`,task.workThreadId,task.id,run.id)?.id??null:null}
}

export function subbotTaskCompletionStatus(db:DatabaseSync,dir:string,task:any,runId:string,text:string){
  if(one(db,`SELECT 1 FROM bot_messages b WHERE b.taskId=? AND b.runId=? AND b.senderBotId=? AND b.recipientBotId='main'
    AND b.kind IN ('question','blocked') AND NOT EXISTS(SELECT 1 FROM bot_messages a WHERE a.replyTo=b.id AND a.kind='reply') LIMIT 1`,
    task.id,runId,task.instanceId))return 'blocked'
  if(!text.trim()||text==='（本轮已完成执行，无补充文本）')return 'partial'
  if(task.brief.doneWhen?.length)return 'awaiting_review'
  const requestedFormat=String(task.goal).match(/\b(docx|pdf|xlsx|pptx|markdown)\b/i)?.[1]?.toLowerCase()
  const fileTask=/(文件|交付物|\bfiles?\b|\bartifacts?\b)/i.test(task.goal)||Boolean(requestedFormat)
  const requestsArtifact=fileTask&&/(生成|创建|写入|保存|导出|转换为|交付|\b(create|generate|write|save|export|convert|deliver)\b)/i.test(task.goal)
  const failedEffect=one(db,`SELECT 1 FROM messages failed WHERE failed.taskId=? AND failed.kind='tool'
    AND json_extract(failed.data,'$.runId')=? AND json_extract(failed.data,'$.ok')=0
    AND json_extract(failed.data,'$.tool') IN ('deliverable_create','deliverable_update','document_convert','document_render',
      'local_files_write','local_files_edit','home_record_save','home_record_update','bot_message_send')
    AND NOT EXISTS(SELECT 1 FROM messages recovery WHERE recovery.rowid>failed.rowid AND recovery.taskId=failed.taskId
      AND json_extract(recovery.data,'$.runId')=? AND json_extract(recovery.data,'$.tool')=json_extract(failed.data,'$.tool')
      AND json_extract(recovery.data,'$.fingerprint')=json_extract(failed.data,'$.fingerprint')
      AND json_extract(recovery.data,'$.ok')=1) LIMIT 1`,task.id,runId,runId)
  if(failedEffect)return 'partial'
  if(requestsArtifact){
    const check=checkDelivery(db,dir,task,runId)
    const format=requestedFormat==='markdown'?'md':requestedFormat
    if(!check.deliverables.some(item=>item.status==='verified'&&(!format||item.format===format)))return 'awaiting_review'
  }
  return 'completed'
}
