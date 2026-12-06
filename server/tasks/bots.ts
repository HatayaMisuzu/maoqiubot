import type {DatabaseSync} from 'node:sqlite'
import { fail, must, now, one, changed, required } from '../db/primitives.ts'
import {selectedModel} from '../chat/model-settings.ts'
import type {PluginHost} from '../plugins/host.ts'
import {assertSubbotScopeAllowed, getSubbot, subbotAdapterKey} from '../subbots/index.ts'

export type BotAction='direct'|'delegate'
export type BotCategory='main'|'agent'|'api'|'subbot'

export const apiBotNode='@model-api'
export function registerApiBot(db:DatabaseSync,dir:string,body:any){
  const modelId=required(body.modelId,'模型 ID')
  const config=selectedModel(dir,modelId)
  if(!config)fail('请选择已保存的外部模型配置')
  const instanceId='api-'+modelId
  const result=db.prepare(`INSERT OR IGNORE INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId)
    VALUES(?,?,?,'model-api','','["run","cancel"]',?,1,'{"contextOwner":"workbench","nativeActions":[]}',?)`)
    .run(instanceId,apiBotNode,config.model.name,now(),modelId)
  const bot=must(db,'SELECT id,name FROM instances WHERE id=? AND nodeId=?',instanceId,apiBotNode)
  if(result.changes)saveBotSettings(db,instanceId,{allowDelegate:false})
  changed(db,'instance',{instanceId})
  return bot
}

export function initBotSchema(db:DatabaseSync){
  const instanceColumns=db.prepare('PRAGMA table_info(instances)').all()
  if(!instanceColumns.some((column:any)=>column.name==='runtimeScopeId'))db.exec('ALTER TABLE instances ADD COLUMN runtimeScopeId TEXT')
  db.exec(`CREATE TABLE IF NOT EXISTS bot_settings(
    instanceId TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
    displayName TEXT,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    allowDirect INTEGER NOT NULL DEFAULT 1 CHECK(allowDirect IN (0,1)),
    allowDelegate INTEGER NOT NULL DEFAULT 1 CHECK(allowDelegate IN (0,1)),
    allowedProjects TEXT,
    updatedAt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_threads(
    taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    relation TEXT NOT NULL CHECK(relation IN ('origin','work','direct')),
    createdAt TEXT NOT NULL,
    PRIMARY KEY(taskId,threadId)
  );
  CREATE INDEX IF NOT EXISTS task_threads_by_thread ON task_threads(threadId,createdAt DESC);
  INSERT OR IGNORE INTO task_threads(taskId,threadId,relation,createdAt)
    SELECT id,originThreadId,CASE WHEN originThreadId=workThreadId THEN 'direct' ELSE 'origin' END,createdAt
    FROM tasks WHERE originThreadId IS NOT NULL;
  INSERT OR IGNORE INTO task_threads(taskId,threadId,relation,createdAt)
    SELECT id,workThreadId,CASE WHEN originThreadId=workThreadId THEN 'direct' ELSE 'work' END,createdAt
    FROM tasks WHERE workThreadId IS NOT NULL;`)
}

function settings(db:DatabaseSync,instanceId:string){
  const instance=must(db,'SELECT id,name FROM instances WHERE id=?',instanceId)
  const saved=db.prepare('SELECT * FROM bot_settings WHERE instanceId=?').get(instanceId) as any
  return {
    instanceId,
    name:saved?.displayName??instance.name,
    description:saved?.description??'',
    enabled:saved?Boolean(saved.enabled):true,
    allowDirect:saved?Boolean(saved.allowDirect):true,
    allowDelegate:saved?Boolean(saved.allowDelegate):true,
    allowedProjects:saved?.allowedProjects?JSON.parse(saved.allowedProjects) as string[]:null,
    updatedAt:saved?.updatedAt??null
  }
}

export function botSettings(db:DatabaseSync,instanceId:string){
  return settings(db,instanceId)
}

export function botCategoryFor(adapterKey:unknown):BotCategory{
  if(adapterKey===subbotAdapterKey)return 'subbot'
  if(adapterKey==='model-api')return 'api'
  return 'agent'
}

export function listBots(db:DatabaseSync,dataDir?:string,plugins?:PluginHost){
  const hasSubbots=Boolean(one(db,"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='subbots'"))
  return db.prepare('SELECT id,name,adapterKey,workspaceRef,profileId,nodeId,online,lastSeen,availableActions,capabilities FROM instances ORDER BY name,id')
    .all().flatMap((row:any)=>{
      const botCategory=botCategoryFor(row.adapterKey)
      let online=Boolean(row.online)
      const capabilities=JSON.parse(row.capabilities||'{}')
      let subbot:any=undefined
      if(botCategory==='subbot'&&hasSubbots){
        const meta=one(db,'SELECT lifecycleState FROM subbots WHERE id=?',row.id)
        if(!meta||meta.lifecycleState==='deleted')return []
        if(dataDir){
          subbot=getSubbot(db,dataDir,String(row.id),plugins)
          online=subbot.lifecycleState==='active'&&Boolean(subbot.resolvedModel?.available)
          if(subbot.lifecycleState==='active'&&subbot.resolvedModel&&!subbot.resolvedModel.available){
            capabilities.error=subbot.resolvedModel.reason??'模型不可用'
          }
        }else{
          online=meta.lifecycleState==='active'
        }
      }
      if(row.nodeId==='@model-api'&&dataDir){
        let ready=false
        try{ready=Boolean(selectedModel(dataDir,String(row.profileId)))}catch{ready=false}
        if(!ready){
          online=false
          capabilities.error='绑定的模型配置已失效或已停用'
        }
      }
      return [{
        ...row,
        botCategory,
        online,
        availableActions:JSON.parse(row.availableActions||'[]'),
        capabilities,
        settings:settings(db,String(row.id)),
        ...(subbot?{subbot}:{})
      }]
    })
}

export function saveBotSettings(db:DatabaseSync,instanceId:string,body:any){
  must(db,'SELECT id FROM instances WHERE id=?',instanceId)
  if(!body||typeof body!=='object'||Array.isArray(body))fail('Bot 设置须为对象')
  const current=settings(db,instanceId)
  if(body.name!==undefined&&typeof body.name!=='string')fail('Bot 名称须为文本')
  if(body.description!==undefined&&typeof body.description!=='string')fail('Bot 描述须为文本')
  const name=body.name===undefined?current.name:body.name.trim()
  const description=body.description===undefined?current.description:body.description.trim()
  if(name.length<1||name.length>120)fail('Bot 名称须为 1 到 120 个字符')
  if(description.length>4000)fail('Bot 描述不能超过 4000 个字符')
  const flag=(key:string,value:boolean)=>body[key]===undefined?value:
    typeof body[key]==='boolean'?body[key]:fail(key+' 须为布尔值')
  let allowedProjects=current.allowedProjects
  if(body.allowedProjects!==undefined){
    if(body.allowedProjects===null)allowedProjects=null
    else if(Array.isArray(body.allowedProjects)&&body.allowedProjects.length<=500&&body.allowedProjects.every((id:any)=>typeof id==='string'&&id.length>0&&id.length<=128))
      allowedProjects=[...new Set<string>(body.allowedProjects)]
    else fail('允许项目须为项目 ID 数组或 null')
    if(allowedProjects&&allowedProjects.some((id:string)=>!db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)))
      fail('允许项目列表包含不存在的项目',404)
  }
  const next={name,description,enabled:flag('enabled',current.enabled),allowDirect:flag('allowDirect',current.allowDirect),
    allowDelegate:flag('allowDelegate',current.allowDelegate),allowedProjects}
  db.prepare(`INSERT INTO bot_settings(instanceId,displayName,description,enabled,allowDirect,allowDelegate,allowedProjects,updatedAt)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(instanceId) DO UPDATE SET displayName=excluded.displayName,description=excluded.description,
    enabled=excluded.enabled,allowDirect=excluded.allowDirect,allowDelegate=excluded.allowDelegate,
    allowedProjects=excluded.allowedProjects,updatedAt=excluded.updatedAt`)
    .run(instanceId,next.name,next.description,Number(next.enabled),Number(next.allowDirect),Number(next.allowDelegate),
      next.allowedProjects===null?null:JSON.stringify(next.allowedProjects),now())
  return settings(db,instanceId)
}

export function assertBotAllowed(db:DatabaseSync,instanceId:string,action:BotAction,projectId:string|null){
  const inst=one(db,'SELECT adapterKey FROM instances WHERE id=?',instanceId)
  if(inst?.adapterKey===subbotAdapterKey){
    assertSubbotScopeAllowed(db,instanceId,projectId,true)
    const configured=settings(db,instanceId)
    if(!configured.enabled)fail('此小毛球当前未启用',409)
    if(action==='direct'&&!configured.allowDirect)fail('此小毛球当前不允许用户直聊',409)
    if(action==='delegate'&&!configured.allowDelegate)fail('此小毛球当前不允许派发任务',409)
    return configured
  }
  const configured=settings(db,instanceId)
  if(!configured.enabled)fail('此 Bot 已停用',409)
  if(action==='direct'&&!configured.allowDirect)fail('此 Bot 当前不允许用户直聊',409)
  if(action==='delegate'&&!configured.allowDelegate)fail('此 Bot 当前不允许毛球委派任务',409)
  assertBotProjectAllowed(db,instanceId,projectId)
  return configured
}

export function assertBotProjectAllowed(db:DatabaseSync,instanceId:string,projectId:string|null){
  const inst=one(db,'SELECT adapterKey FROM instances WHERE id=?',instanceId)
  if(inst?.adapterKey===subbotAdapterKey){
    assertSubbotScopeAllowed(db,instanceId,projectId,false)
    return settings(db,instanceId)
  }
  const configured=settings(db,instanceId)
  if(configured.allowedProjects&&(!projectId||!configured.allowedProjects.includes(projectId)))
    fail('此 Bot 未获准用于该项目或个人范围',403)
  return configured
}

export function tasksForThread(db:DatabaseSync,threadId:string){
  return db.prepare(`SELECT t.*,x.relation FROM task_threads x JOIN tasks t ON t.id=x.taskId
    WHERE x.threadId=? ORDER BY t.createdAt DESC,t.id`).all(threadId)
}

export function routingBots(db:DatabaseSync,projectId:string|null,dataDir?:string,plugins?:PluginHost){
  const mapped=projectId?new Set(db.prepare('SELECT instanceId FROM project_workspaces WHERE projectId=?')
    .all(projectId).map(row=>row.instanceId)):null
  return listBots(db,dataDir,plugins).filter(bot=>{
    const s=bot.settings
    if(bot.botCategory==='subbot'){
      if(!bot.subbot)return s.enabled&&s.allowDelegate
      if(bot.subbot.lifecycleState!=='active'||!s.enabled||!s.allowDelegate)return false
      return projectId?bot.subbot.projectIds.includes(projectId):bot.subbot.personalScope
    }
    return s.enabled&&s.allowDelegate&&(!mapped||mapped.has(bot.id))&&(!s.allowedProjects||projectId&&s.allowedProjects.includes(projectId))
  }).map(({id,adapterKey,botCategory,name,nodeId,profileId,workspaceRef,online,availableActions,capabilities,settings,subbot})=>({
    id,name:settings.name||name,description:settings.description,adapterKey,botCategory,nodeId,profileId,workspaceRef,online,availableActions,
    capabilities:{resume:capabilities.resume,sessionList:capabilities.sessionList,nativeHistory:capabilities.nativeHistory,
      nativeActions:capabilities.nativeActions??[],contextOwner:capabilities.contextOwner,internalRuntime:capabilities.internalRuntime===true,
      tools:capabilities.tools===true,modelCount:capabilities.models?.length??0},
    activeRuns:db.prepare("SELECT count(*) n FROM runs WHERE instanceId=? AND status IN ('queued','running','waiting_input','cancelling','uncertain')").get(id)?.n,
    allowedProjects:settings.allowedProjects,allowDelegate:settings.allowDelegate,
    ...(subbot?{rolePrompt:subbot.rolePrompt.slice(0,500),modelMode:subbot.modelMode,resolvedModel:subbot.resolvedModel,lifecyclePolicy:subbot.lifecyclePolicy}:{})
  }))
}
