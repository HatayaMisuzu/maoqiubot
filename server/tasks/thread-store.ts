import type { DatabaseSync } from 'node:sqlite'
import type { Actor, Audience, Communication } from '../../contracts/node.ts'
import { id, now, fail, changed, must, one, unpack } from '../db/primitives.ts'
import { indexMessage } from '../context/index-store.ts'
import { isInternalBotInstance, isSubbotId } from '../subbots/index.ts'

export const getThread = (db: DatabaseSync, key: string) => must(db,'SELECT * FROM threads WHERE id=?',key)
export const latestRun = (db: DatabaseSync,key:string) => unpack(one(db,`SELECT r.*,
  EXISTS(SELECT 1 FROM commands c WHERE c.runId=r.id AND c.kind='prepare') AS modelSetup,
  (SELECT data FROM messages m WHERE r.status='cancelled' AND m.threadId=r.threadId AND m.kind='recovery'
    AND json_extract(m.data,'$.runId')=r.id ORDER BY rowid DESC LIMIT 1) AS recovery
  FROM runs r WHERE threadId=? AND (r.status NOT IN ('completed','failed','cancelled','blocked') OR NOT EXISTS(
    SELECT 1 FROM commands c WHERE c.runId=r.id AND json_extract(c.payload,'$.nativeOperation.action') IS NOT NULL))
    ORDER BY r.rowid DESC LIMIT 1`,key),['pendingRequest','recovery'])
export const getTask = (db: DatabaseSync,key:string) => unpack(must(db,'SELECT * FROM tasks WHERE id=?',key),['brief'])
export const user:Actor={kind:'user',id:'owner'}
export const mainBot:Actor={kind:'main_bot',id:'main'}
export const system:Actor={kind:'system',id:'workbench'}
export const userAudience:Audience={kind:'user',id:'owner'}
export const botAudience=(id:string):Audience=>({kind:'bot',id})
type MessageIdentity=Partial<Communication>
export function message(db:DatabaseSync,threadId:string,role:string,kind:string,text:string,data:any={},refs:any[]=[],taskId:string|null=null,identity:MessageIdentity={}) {
  const key=id()
  const thread=getThread(db,threadId)
  const sender:Actor=identity.sender??(role==='user'?user:role==='assistant'?
    thread.instanceId==='main'?mainBot:isSubbotId(db,String(thread.instanceId))?{kind:'subbot',id:thread.instanceId}:{kind:'work_bot',id:thread.instanceId}:kind==='tool'?{kind:'tool',id:thread.instanceId}:system)
  const recipient=identity.recipient??(role==='user'?botAudience(thread.instanceId):userAudience)
  const communication:Communication={sender,recipient,type:identity.type??kind,visibility:identity.visibility??'user_visible',
    replyTo:identity.replyTo??data.replyTo,sourceMessageId:identity.sourceMessageId,messageId:key,taskId,
    threadId,projectId:thread.projectId,runId:identity.runId??data.runId}
  db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)').run(key,threadId,role,kind,text,taskId,JSON.stringify(refs),JSON.stringify({...data,communication}),now())
  if(isInternalBotInstance(db,String(thread.instanceId))&&['message','task_update'].includes(kind))indexMessage(db,key)
  changed(db,'message',{threadId,messageId:key,taskId})
  return key
}
export const messages = (db:DatabaseSync,key:string) => db.prepare('SELECT * FROM messages WHERE threadId=? ORDER BY rowid').all(key).map(x=>unpack(x,['refs','data']))
export function messagePage(db:DatabaseSync,key:string,before:string|null,size:string|null){
  const limit=Number(size??60)
  if(!Number.isInteger(limit)||limit<1||limit>150)fail('消息分页 limit 须为 1 到 150 的整数')
  const boundary=before?one(db,'SELECT rowid AS at FROM messages WHERE threadId=? AND id=?',key,before):null
  if(before&&!boundary)fail('该话题的消息游标不存在',404)
  const found=boundary
    ?db.prepare('SELECT * FROM messages WHERE threadId=? AND rowid<? ORDER BY rowid DESC LIMIT ?').all(key,boundary.at,limit+1)
    :db.prepare('SELECT * FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT ?').all(key,limit+1)
  const page=found.slice(0,limit).reverse().map(x=>unpack(x,['refs','data']))
  return {messages:page,nextBefore:found.length>limit?page[0].id:null}
}
export function hasRunArtifacts(db:DatabaseSync,threadId:string,runId:string){
  return !!one(db,"SELECT 1 FROM messages WHERE threadId=? AND kind='artifact' AND json_extract(data,'$.runId')=? LIMIT 1",threadId,runId)
}
