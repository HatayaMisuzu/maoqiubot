import type { DatabaseSync } from 'node:sqlite'
import { fail, must, one, owner, required, changed } from '../db/index.ts'
import { getTask, taskView, taskCommunications, delegate, control, reconcileRun, sendInput, getThread,
  nativeSessionCatalogTarget,importNativeSession,selectModel } from '../tasks/index.ts'
import { homeApi } from '../home/index.ts'
import type { Principal } from '../home/common.ts'
import type { ChatToolDefinition } from './provider.ts'
import { readLocal, writeLocal, updateModelSettings } from './model-settings.ts'
import type { ModelConfig } from './model-settings.ts'
import { persona, savePersona } from './persona.ts'
import { allowedRoot, localFiles, workspaceDirectory } from './files.ts'
import type { ToolEntry, RegisteredTool } from '../plugins/registry.ts'
import { parseTool, toolEntry } from '../plugins/registry.ts'
import { readText,relativePath } from '../plugins/files.ts'
import type { PluginHost } from '../plugins/host.ts'
import type { NativeHistory,NativeSession,NativeUsage } from '../../contracts/node.ts'
import { calculate,dailyAction } from './daily.ts'
import { projectWorkspaces } from '../tasks/workspaces.ts'
import { botSettings, listBots, routingBots, saveBotSettings, tasksForThread } from '../tasks/bots.ts'
import { registerApiBot } from '../tasks/api-bots.ts'
import { agentMonitor } from '../tasks/agent-monitor.ts'
import { basename } from 'node:path'
import { offerMemory,saveUserMemory } from './memory.ts'
import { checkDelivery } from './delivery.ts'
import { createThread } from '../tasks/index.ts'
import { historySearch,historyRead,shareThread,nativeLifecycle,threadLifecycle } from '../sessions.ts'
import { budgetOverride, continueBudget } from './budget.ts'
import type { HistorySource } from './budget.ts'
import { cancelSchedule, createSchedule, deleteSchedule, getSchedule, listOccurrences, listSchedules, pauseSchedule, resumeSchedule, updateSchedule } from '../automation/index.ts'
import { createGoal, deleteGoal, getGoal, listGoals, pauseGoal, resumeGoal, stopGoal, updateGoal } from '../goals/index.ts'
import { contextSettings, saveContextSettings } from '../context/settings.ts'
import { contextStatus } from '../context/compaction.ts'
import { dreamingStatus } from '../context/dreaming.ts'
import {
  applyOptimizationProposal, createOptimizationProposal, diagnoseWorkbench,
  dismissOptimizationProposal, listOptimizations, revertOptimizationProposal,
  unifiedWorkbenchConfig, updateModelSafeParams
} from '../self-improve/index.ts'
import type { ExecutionPrincipal } from './principal.ts'
import {
  canPreauthorizeFactCoordination, checkMainBotSubbotAuthorization, createSubbot, forbiddenSubbotTools, getSubbot, listSubbots,
  normalizeSubbotManagementPolicy, subbotImpact, subbotLifecycle, subbotManagementPolicy, updateSubbot,
  type SubbotManagementPolicy
} from '../subbots/index.ts'
import { createProjectSpec, getProjectSpec, listProjectSpecs, updateProjectSpec } from '../subbots/specs.ts'
import { forgetBotMemory, listBotMemories, saveBotMemory, updateBotMemory } from '../subbots/memories.ts'
import {
  addTeamMember, createTeam, getTeam, listBotMessages, listTeams, removeTeamMember,
  sendBotMessage, supervisionOverview, updateTeam
} from '../subbots/teams.ts'
import {
  createDeliverable, getDeliverable, listDeliverables, updateDeliverable, verifyDeliverableOnDisk
} from '../deliverables/index.ts'
import { convertDocument, readDocument } from '../deliverables/documents.ts'
import { localFilesEdit, localFilesSearch, processStructuredData } from './data-tools.ts'

export type DesktopBridge={
  status():unknown; restart():Promise<unknown>; save(settings:unknown):unknown;
  openAgentManager?(instanceId?:string):Promise<unknown>;
  worktreeSource?(instance:{id:string;workspaceRef:string;adapterKey:string}):string|undefined;
  openPath(path:string):Promise<string>; notify?(body:string):void;
}
export type ToolServices={desktop?:DesktopBridge;listSessions?(inst:any,cursor:string|null,projectId:string|null):Promise<{items:NativeSession[];nextCursor:string|null}>;
  readUsage?(instanceId:string):Promise<NativeUsage>;
  readNativeHistory?(thread:any,before?:string):Promise<NativeHistory>;
  compactThread?(threadId:string,signal?:AbortSignal):Promise<unknown>;
  rebuildContextIndex?(threadId:string,embeddings:boolean,signal?:AbortSignal):Promise<unknown>;
  runDreaming?(opts:{threadId?:string;projectId?:string|null;signal?:AbortSignal}):Promise<unknown>;
  testModel?(modelId:string,signal?:AbortSignal):Promise<unknown>;
  discoverModelIds?(modelId:string,signal?:AbortSignal):Promise<unknown>;
  probeModelCapability?(modelId:string,capability:string,signal?:AbortSignal):Promise<unknown>}

type Policy={task:boolean;memory:boolean;homeContent:boolean;homeSpace:boolean;personalInProject:boolean;readRoots:string[];writeRoots:string[];
  pluginCreator?:boolean;desktop?:boolean;memoryCandidates?:boolean;routineWrites?:boolean;routineRouting?:boolean;projectDirectories?:boolean;toolBudget?:number;toolHardLimit?:number;
  subbotManagement?:SubbotManagementPolicy}
const policyFile='chat-policy.json'
export const chatPolicy=(dir:string)=>{
  const raw=readLocal<Policy>(dir,policyFile,{
    task:true,memory:true,homeContent:false,homeSpace:false,personalInProject:false,readRoots:[],writeRoots:[]
  })
  return {...raw,subbotManagement:subbotManagementPolicy(dir)}
}
export function saveChatPolicy(dir:string,b:any){
  const p=chatPolicy(dir)
  for(const key of ['task','memory','homeContent','homeSpace','personalInProject','pluginCreator','desktop','memoryCandidates','routineWrites','routineRouting','projectDirectories'] as const){
    if(b[key]===undefined)continue
    if(typeof b[key]!=='boolean')fail('工具授权须为布尔值')
    p[key]=b[key]
  }
  for(const key of ['readRoots','writeRoots'] as const){
    if(b[key]===undefined)continue
    if(!Array.isArray(b[key])||b[key].length>10)fail('每组最多配置十个资料目录')
    p[key]=[...new Set<string>(b[key].map((v:unknown)=>allowedRoot(required(v,'资料目录'),dir)))]
  }
  for(const [key,min,max] of [['toolBudget',5,100],['toolHardLimit',10,100]] as const){
    if(b[key]===undefined)continue
    if(!Number.isSafeInteger(b[key])||b[key]<min||b[key]>max)fail(key+' 须为 '+min+' 到 '+max+' 的整数')
    p[key]=b[key]
  }
  if((p.toolBudget??10)>(p.toolHardLimit??100))fail('软工具预算不能高于硬上限')
  if(b.subbotManagement!==undefined){
    p.subbotManagement=normalizeSubbotManagementPolicy(b.subbotManagement,p.subbotManagement)
  }
  writeLocal(dir,policyFile,p)
  return p
}
export type Core={db:DatabaseSync;dir:string;thread:any;current:any;model?:Pick<ModelConfig,'shareProject'|'sharePersonal'|'shareAttachments'>;
  allowedInstances:any[];materials:any[];attachmentIds:string[];signal:AbortSignal;actor:'user'|'work_bot'|'system'|'subbot';
  principal?:ExecutionPrincipal;
  onWakeSubbot?:(subbotId:string,msg:any)=>boolean|void;
  discoveredTools?:Set<string>;
  /** Immutable scope retained by system turns while tool routing changes the working view. */
  backgroundProjectId?:string|null; backgroundAllowedInstanceIds?:ReadonlySet<string>;
  captureFileDigest?:boolean;
  historyVersions?:Map<string,HistorySource>;
  coordination?:{taskId:string;runId:string};
  plugins?:PluginHost;webDestinations?:Set<string>;webSources?:Map<string,{url:string;title:string;retrievedAt:string;body?:string}>}
  & ToolServices
const projectRouteTools=new Set(['bot_list','bot_get','bot_sessions','bot_native_catalog','bot_native_import','bot_open_topic','bot_history','bot_fork_session',
  'task_list','task_progress','task_communications','task_check_delivery','task_delegate','task_control','bot_send_message'])
type Shape='string'|'integer'|'array'|'boolean'|'object'
type Tool=ToolEntry<Core>&{
  group?:keyof Pick<Policy,'task'|'memory'|'homeContent'|'homeSpace'|'desktop'>;
  project?:boolean;file?:'read'|'write';
  public?:boolean; creator?:boolean;
}
function define(name:string,description:string,shape:Record<string,Shape>,required:string[],opts:Omit<Tool,keyof ChatToolDefinition>):Tool{
  if(projectRouteTools.has(name))shape={...shape,projectId:'string'}
  const parameters={type:'object',properties:Object.fromEntries(Object.entries(shape).map(([k,type])=>[k,{type,
    ...(type==='array'?{items:{},maxItems:30}:{})}])),required,additionalProperties:false}
  return {name,description,parameters,...opts}
}
function home(c:Core,method:string,path:string,body:object={},query:Record<string,string>={},asOwner=false){
  const project=c.thread.projectId
  const principal:Principal=asOwner||!project?owner:{id:c.principal?.executorId??'main',owner:false,projects:[project]}
  const result=homeApi(c.db,{method,path,body,dataDir:c.dir,principal,query:new URLSearchParams(query)})
  if(result===undefined)fail('资料工具接口不存在',404)
  if(method!=='GET'&&(!('mode' in body)||body.mode!=='preview'))changed(c.db,'home',{path,projectId:project})
  return result
}
const isSubbot=(c:Core)=>c.principal?.executorKind==='subbot'||c.actor==='subbot'
const scopeId=(c:Core):string|null=>c.thread.projectId??null
const canShareScope=(c:Core)=>!c.model||(scopeId(c)?c.model.shareProject:c.model.sharePersonal)
const canShareDocuments=(c:Core)=>canShareScope(c)&&c.model?.shareAttachments!==false
const executorId=(c:Core)=>c.principal?.executorId??(c.actor==='user'?'main':c.actor)
const directOwner=(c:Core)=>c.backgroundProjectId===undefined && c.actor==='user' &&
  (!c.principal || (c.principal.initiator==='owner' && c.principal.executorKind==='main_bot' && c.principal.instructionOrigin==='user_direct'))
function scopedDelivery(c:Core,id:string){
  const item=getDeliverable(c.db,id)
  if(item.projectId!==scopeId(c)||(!item.projectId&&isSubbot(c)&&item.botId!==c.principal?.executorId))
    fail('交付物不属于当前获准的范围',403)
  return item
}
const trail=(c:Core)=>({threadId:c.thread.id,messageId:c.current.id})
function scopedTask(c:Core,id:string){
  if(c.coordination&&c.coordination.taskId!==id)fail('协调只允许检查当前任务',403)
  const task=getTask(c.db,id)
  if(task.projectId!==c.thread.projectId||!task.projectId&&!tasksForThread(c.db,c.thread.id).some((item:any)=>item.id===task.id))
    fail('任务不在当前话题或项目范围内',403)
  return task
}
function progress(c:Core,id:string){
  const task=scopedTask(c,id),{run,commands,review}=taskView(c.db,task.id)
  const updates=c.db.prepare(`SELECT id,kind,text,createdAt FROM messages WHERE threadId=? AND role<>'user' AND text<>''
    AND (? IS NULL OR json_extract(data,'$.runId')=? OR kind='review') ORDER BY rowid DESC LIMIT 8`)
    .all(task.workThreadId,run?.id??null,run?.id??null).map(v=>({...v,text:String(v.text).slice(0,500)}))
  return {task:{id:task.id,goal:task.goal,status:task.status,workThreadId:task.workThreadId,instanceId:task.instanceId},
    run,commands:commands.slice(-12).map(({id,kind,status,detail}:any)=>({id,kind,status,detail})),updates,review}
}
function recordForScope(c:Core,id:string,asOwner=false){
  const record=home(c,'GET','/records/'+encodeURIComponent(id),{}, {},asOwner)
  if(record.projectId!==c.thread.projectId)fail('记录不在当前范围内',403)
  return record
}
const scopeQuery=(c:Core):Record<string,string>=>c.thread.projectId?{projectId:c.thread.projectId}:{scope:'personal'}
const idPath=(v:unknown)=>encodeURIComponent(required(v,'标识'))
const tools:Tool[]=[
  define('home_project_directory','把授权根目录下的现有目录登记为逻辑项目；明确要求全新软件时可新建子目录。返回实际可复用实例。',{
    name:'string',directory:'string',root:'integer',createDirectory:'boolean'},['name','directory','root'],{
    group:'homeContent',confirm:true,allowed:c=>!c.thread.projectId&&c.actor==='user'&&(!c.model||c.model.shareProject&&c.model.shareAttachments),
    execute:(c,a)=>{
      const p=chatPolicy(c.dir),create=a.createDirectory===true
      if(create&&!p.projectDirectories)fail('尚未授权新建项目目录',403)
      const root=(create?p.writeRoots:p.readRoots)[a.root]
      if(!root)fail('资料目录不在授权范围',403)
      const name=required(a.name,'项目名称')
      const base=allowedRoot(root,c.dir),directory=required(a.directory,'子目录')
      const existing=one(c.db,'SELECT id,binding FROM projects WHERE name=?',name)
      // Validate against an existing project before creating anything on disk.
      if(existing){
        const verified=workspaceDirectory(base,directory,false)
        const binding=JSON.parse(existing.binding??'null')
        if(binding?.localDirectory!==verified.path)fail('已有同名项目，请核对其目录',409)
        return {projectId:existing.id,workspaceRef:verified.path,created:false}
      }
      const ws=workspaceDirectory(base,directory,create)
      const mapped=one(c.db,`SELECT p.id FROM projects p WHERE json_extract(p.binding,'$.localDirectory')=?
        OR EXISTS(SELECT 1 FROM project_workspaces w JOIN instances i ON i.id=w.instanceId
        WHERE w.projectId=p.id AND i.nodeId='local' AND i.workspaceRef=?) LIMIT 1`,ws.path,ws.path)
      const project=mapped??home(c,'POST','/projects',{name,binding:{localDirectory:ws.path,nodeId:'local'}},{},true)
      const candidates=listBots(c.db,c.dir).filter(bot=>bot.nodeId==='local'&&bot.workspaceRef===ws.path&&bot.settings.enabled&&bot.settings.allowDelegate&&
        (!bot.settings.allowedProjects||bot.settings.allowedProjects.includes(project.id))).map(bot=>bot.id)
      return {projectId:project.id,workspaceRef:ws.path,directoryCreated:ws.created,registeredInstances:candidates}
    }}),
  define('home_workspace_register','把已登记实例的现有工作区关联到项目，复用原目录。只建立路由映射。',{projectId:'string',instanceId:'string',workspaceRef:'string'},['projectId','instanceId','workspaceRef'],{
    group:'task',confirm:true,allowed:c=>c.actor==='user'&&(!c.model||c.model.shareProject),execute:(c,a)=>{
      const projectId=required(a.projectId,'项目')
      if(c.thread.projectId&&c.thread.projectId!==projectId)fail('无法修改其他项目的映射',403)
      const bot=listBots(c.db,c.dir).find(b=>b.id===a.instanceId)
      if(!bot?.settings.enabled||!bot.settings.allowDelegate||bot.workspaceRef!==a.workspaceRef||
        bot.settings.allowedProjects&&!bot.settings.allowedProjects.includes(projectId))fail('实例不在此项目可映射范围',403)
      const existing=one(c.db,'SELECT 1 FROM project_workspaces WHERE projectId=? AND instanceId=?',projectId,bot.id)
      return projectWorkspaces(c.db,projectId,existing?'GET':'POST',{instanceId:bot.id,workspaceRef:bot.workspaceRef})
    }}),
  define('home_project_find','搜索已有项目及其已登记的 Bot 工作区。可按项目名或工作区片段查找；优先在已有项目继续。',{query:'string'},[],{
    group:'task',allowed:c=>c.actor==='user'&&(!c.model||c.model.shareProject),execute:(c,a)=>{
      const q=String(a.query??'').trim()
      return c.db.prepare(`SELECT DISTINCT p.id,p.name FROM projects p LEFT JOIN project_workspaces w ON w.projectId=p.id
        LEFT JOIN instances i ON i.id=w.instanceId WHERE (? IS NULL OR p.id=?)
        AND (instr(lower(p.name),lower(?))>0 OR instr(lower(i.workspaceRef),lower(?))>0)
        ORDER BY p.name,p.id LIMIT 60`).all(c.thread.projectId,c.thread.projectId,q,q).map(p=>({...p,bots:routingBots(c.db,String(p.id),c.dir)}))
    }}),
  define('bot_workspace_discover','查询已配置实例的真实工作目录、节点、profile 与映射的项目。不会创建目录或执行原生命令。',{query:'string'},[],{
    group:'task',allowed:c=>c.actor==='user'&&(!c.model||c.model.shareProject),execute:(c,a)=>{
      const q=String(a.query??'').trim().toLowerCase()
      const bots=c.thread.projectId?routingBots(c.db,c.thread.projectId,c.dir):listBots(c.db,c.dir).filter(b=>b.settings.enabled&&b.settings.allowDelegate)
      return bots.filter(b=>b.workspaceRef&&[b.name,b.workspaceRef,b.id].some(x=>String(x).toLowerCase().includes(q)))
        .slice(0,60).map(b=>({instanceId:b.id,nodeId:b.nodeId,workspaceRef:b.workspaceRef,profileId:b.profileId,
          projects:c.db.prepare('SELECT p.id,p.name FROM projects p JOIN project_workspaces w ON w.projectId=p.id WHERE w.instanceId=? AND (? IS NULL OR p.id=?)')
            .all(b.id,c.thread.projectId,c.thread.projectId)}))
    }}),
  define('bot_list','查看本话题可用工作 Bot 的当前在线和能力',{},[],{execute:c=>c.allowedInstances}),
  define('bot_get','查看一个已注册工作 Bot 的能力、工作区与连接状态',{instanceId:'string'},['instanceId'],{execute:(c,a)=>{
    if(!c.allowedInstances.some(i=>i.id===a.instanceId))fail('实例不在当前授权范围',403)
    const bot=c.allowedInstances.find(i=>i.id===a.instanceId)
    const raw=must(c.db,'SELECT capabilities FROM instances WHERE id=?',a.instanceId)
    return {...bot,capabilities:JSON.parse(raw.capabilities||'{}')}
  }}),
  define('bot_usage','按需查询当前范围内工作 Bot 的官方额度窗口及更新时间。不可用时返回未知。',{instanceId:'string'},['instanceId'],{
    async:true,execute:async(c,a)=>{
      botAllowed(c,a.instanceId)
      const usage=await c.readUsage?.(a.instanceId)
      botAllowed(c,a.instanceId)
      return usage??{source:null,fetchedAt:null,windows:[]}
    }}),
  define('bot_sessions','按最近活动列出本范围的工作话题，可按名称片段查找或分页',{instanceId:'string',query:'string',offset:'integer'},['instanceId'],{execute:(c,a)=>{
    if(!c.allowedInstances.some(i=>i.id===a.instanceId))fail('实例不在当前授权范围',403)
    return c.db.prepare(`SELECT id AS threadId,title,sessionId,taskId,createdAt,lastActivity,source,state,
      (SELECT status FROM runs r WHERE r.threadId=t.id ORDER BY r.rowid DESC LIMIT 1) AS latestRunStatus
      FROM threads t WHERE instanceId=? AND projectId IS ? AND state IN ('active','archived') AND instr(lower(COALESCE(title,'')),lower(?))>0
      AND NOT EXISTS(SELECT 1 FROM task_drafts d WHERE d.threadId=t.id)
      ORDER BY lastActivity DESC,id LIMIT 25 OFFSET ?`).all(a.instanceId,c.thread.projectId,String(a.query??''),Math.max(0,a.offset??0))
  }}),
  define('bot_native_catalog','读取当前工作区连接器实际提供的原生会话目录',{instanceId:'string',cursor:'string'},['instanceId'],{
    async:true,execute:(c,a)=>{
      botAllowed(c,a.instanceId)
      if(!c.listSessions)fail('原生连接器不可用',409)
      if(a.cursor?.length>2000)fail('原生会话游标无效')
      return c.listSessions(nativeSessionCatalogTarget(c.db,a.instanceId,c.thread.projectId),a.cursor??null,c.thread.projectId)
    }}),
  define('bot_native_import','导入核对过的原生会话以便后续续接',{instanceId:'string',sessionId:'string',title:'string'},['instanceId','sessionId'],{
    group:'task',confirm:true,execute:(c,a)=>{
      botAllowed(c,a.instanceId)
      return importNativeSession(c.db,c.dir,a.instanceId,{...a,projectId:c.thread.projectId})
    }}),
  define('bot_thread_model','选择当前工作话题下一轮使用的原生模型',{threadId:'string',modelId:'string'},['threadId','modelId'],{
    group:'task',confirm:true,execute:(c,a)=>selectModel(c.db,workThread(c,a.threadId),a.modelId)}),
  define('bot_workspaces','查看、绑定或解除当前项目的执行工作区及资料授权',{
    action:'string',instanceId:'string',workspaceRef:'string',allowAgentAccess:'boolean',agentPermission:'string'},['action'],{
      group:'task',project:true,confirm:a=>a.action!=='list',execute:(c,a)=>{
        const method=({list:'GET',bind:'POST',unbind:'DELETE'} as Record<string,string>)[a.action]
        if(!['GET','POST','DELETE'].includes(method))fail('工作区操作无效')
        return projectWorkspaces(c.db,c.thread.projectId,method,a)
      }}),
  define('bot_desktop_status','查看桌面管理的连接器及工作 Bot 配置',{},[],{
    group:'desktop',allowed:c=>!c.thread.projectId,execute:c=>desktop(c).status()}),
  define('bot_desktop_save','在桌面保存经过校验的 Codex、DSH 或 Hermes 实例配置（支持 configurationHome 与 codexProviderMode）',{settings:'object'},['settings'],{
    group:'desktop',allowed:c=>!c.thread.projectId,confirm:true,execute:(c,a)=>desktop(c).save(a.settings)}),
  define('bot_desktop_reconnect','重启本机连接器以载入设置。存在在途运行时由桌面服务拒绝。',{},[],{
    group:'desktop',allowed:c=>!c.thread.projectId,confirm:true,async:true,execute:c=>desktop(c).restart()}),
  define('bot_open_topic','查找当前范围内可打开的工作话题',{threadId:'string'},['threadId'],{
    execute:(c,a)=>{const thread=workThread(c,a.threadId);return {workThreadId:thread.id,title:thread.title}}
  }),
  define('bot_history','只读读取当前授权范围内绑定原生会话的历史。返回原生用户与 Bot 消息，不包含工作台内部交接提示',{threadId:'string',before:'string'},['threadId'],{
    group:'task',async:true,execute:async(c,a)=>{
      if(c.model?.shareAttachments===false)fail('当前模型未获准读取可能包含附件内容的原生历史',403)
      if(!c.readNativeHistory)fail('原生历史读取服务不可用',409)
      const thread=workThread(c,a.threadId)
      const page=await c.readNativeHistory(thread,a.before)
      const privatePrompts=new Set<string>(c.db.prepare(`SELECT text FROM messages WHERE threadId=? AND kind IN ('brief','communication')
        AND json_extract(data,'$.communication.visibility')='bot_internal'`).all(thread.id).map((row:any)=>String(row.text)))
      const privatePath=/(?:[A-Za-z]:\\|\/)(?:[^\s"'<>]+[\\/])*(?:\.env(?:\.[^\s"'<>]+)?|\.credentials(?:\.[^\s"'<>]+)?|chat-model-keys\.json|[^\s"'<>]*(?:secret|credential|token|api[-_]?key|password)[^\s"'<>]*)(?:[^\s"'<>]*)/giu
      const visible=page.items.filter(item=>!item.text.startsWith('工作台通信 ')&&!item.text.includes('本次运行拥有项目 ')&&
        !item.text.includes('向小毛球报告：node ')&&![...privatePrompts].some(prompt=>prompt&&item.text.includes(prompt)))
      const latestAssistant=new Set(visible.filter(item=>item.role==='assistant').slice(-8).map(item=>item.id))
      const items=visible.filter(item=>item.role!=='assistant'||latestAssistant.has(item.id))
        .map(item=>({...item,text:item.text.replace(privatePath,'[本机凭据路径已隐藏]')}))
      return {threadId:thread.id,scope:'当前项目原生会话',source:'连接器只读历史',items,nextBefore:page.nextBefore}
    }}),
  define('bot_fork_session','在指定原生会话分支，创建独立原生会话并返回排队回执',{threadId:'string',title:'string'},['threadId'],{
    group:'task',execute:(c,a)=>{
      const thread=workThread(c,a.threadId)
      return nativeLifecycle(c.db,c.dir,thread,'fork',a.title,'main_bot')
    }}),
  define('history_search','在当前项目或个人范围内搜索小毛球主聊和侧聊历史',{query:'string',limit:'integer'},['query'],{
    execute:(c,a)=>{
      if(c.thread.projectId&&chatPolicy(c.dir).personalInProject&&c.model&&!c.model.sharePersonal)
        fail('当前模型未获准读取包含个人资料的项目聊天历史',403)
      const result=historySearch(c.db,c.thread,c.model,a)
      for(const id of new Set(result.items.map(row=>String(row.threadId))))rememberHistorySource(c,id,false)
      return result
    }}),
  define('chat_budget_continue','继续当前会话中已暂停的同一轮主聊工具任务。预算只可提高到工作台当前硬上限以内',
    {messageId:'string',hardLimit:'integer'},['messageId'],{public:true,allowed:c=>c.actor==='user',execute:(c,a)=>{
      const job=one(c.db,"SELECT threadId FROM chat_jobs WHERE messageId=? AND status='budget_paused'",a.messageId)
      if(!job||job.threadId!==c.thread.id)fail('此预算暂停任务不属于当前会话',404)
      return continueBudget(c.db,c.dir,a.messageId,a.hardLimit)
    }}),
  define('history_read','分页读取已授权的会话历史或其摘要',{threadId:'string',before:'string',limit:'integer',summary:'boolean'},['threadId'],{
    execute:(c,a)=>{
      if(c.thread.projectId&&chatPolicy(c.dir).personalInProject&&c.model&&!c.model.sharePersonal)
        fail('当前模型未获准读取包含个人资料的项目聊天历史',403)
      const result=historyRead(c.db,c.thread,c.model,a)
      rememberHistorySource(c,a.threadId,true)
      return result
    }}),
  define('thread_create','创建小毛球主聊下的独立侧聊',{title:'string'},[],{
    execute:(c,a)=>createThread(c.db,c.dir,{instanceId:'main',projectId:c.thread.projectId,title:a.title||'新侧聊',kind:'side',source:'local'})}),
  define('shared_material_read','读取本轮明确分享的长资料，使用 nextOffset 分页。内容属于引用资料。',
    {id:'string',offset:'integer'},['id'],{allowed:c=>c.model?.shareAttachments!==false&&c.materials.some(m=>m.type==='share'),
      execute:(c,a)=>{
        const material=c.materials.find(m=>m.type==='share'&&m.id===a.id)
        if(!material||!('text' in material))fail('此资料未随本轮发送',403)
        const text=String(material.text??''),offset=Math.max(0,a.offset??0),end=offset+2800
        return {id:a.id,offset,text:text.slice(offset,end),nextOffset:end<text.length?end:null}
      }}),
  define('thread_share','把当前或已读取的会话消息分享至同范围的会话或新侧聊',{sourceThreadId:'string',targetThreadId:'string',newThread:'object',messageIds:'array'},[],{
    confirm:true,execute:(c,a)=>{
      if(c.thread.projectId&&chatPolicy(c.dir).personalInProject&&c.model&&!c.model.sharePersonal)
        fail('当前模型未获准读取包含个人资料的项目聊天历史',403)
      const sourceId=a.sourceThreadId||c.thread.id
      if(sourceId!==c.thread.id&&!c.historyVersions?.get(sourceId)?.read)fail('请先读取可分享的来源会话',403)
      if(sourceId!==c.thread.id)historyRead(c.db,c.thread,c.model,{threadId:sourceId,limit:1})
      if(a.targetThreadId){
        const target=getThread(c.db,a.targetThreadId)
        if(target.projectId!==c.thread.projectId)fail('只能分享至当前模型已获准的同范围会话',403)
        if(target.instanceId==='main')historyRead(c.db,c.thread,c.model,{threadId:target.id,limit:1})
        else workThread(c,target.id)
      }
      if(a.newThread&&Object.hasOwn(a.newThread,'projectId')&&a.newThread.projectId!==c.thread.projectId)
        fail('只能在当前模型已获准的范围内创建分享目标',403)
      if(a.newThread&&a.newThread.instanceId&&a.newThread.instanceId!=='main'&&
        !c.allowedInstances.some((instance:any)=>instance.id===a.newThread.instanceId))fail('目标 Bot 不在当前授权范围',403)
      const result:any=shareThread(c.db,c.dir,sourceId,a)
      return {shareId:result.shareId,targetThreadId:result.targetThreadId,count:result.items.length}
    }}),
  define('task_list','列出当前项目或话题的工作任务',{},[],{execute:c=>{
    const linked=tasksForThread(c.db,c.thread.id).filter((task:any)=>task.projectId===c.thread.projectId)
    const scoped=c.thread.projectId?c.db.prepare('SELECT * FROM tasks WHERE projectId=? ORDER BY rowid DESC LIMIT 100').all(c.thread.projectId):linked
    const all=new Map<string,any>()
    for(const task of [...scoped,...linked] as any[])all.set(String(task.id),task)
    return [...all.values()].sort((a,b)=>String(b.createdAt??'').localeCompare(String(a.createdAt??''))).slice(0,30)
      .map(({id,goal,instanceId,status,workThreadId}:any)=>({id,goal,instanceId,status,workThreadId}))
  }}),
  define('task_progress','读取某个任务的真实运行、动作回执、最近消息与验收',{taskId:'string'},['taskId'],{execute:(c,a)=>progress(c,a.taskId)}),
  define('task_communications','读取当前任务的澄清、回复、交接和交付消息',{taskId:'string'},['taskId'],
    {execute:(c,a)=>{scopedTask(c,a.taskId);return taskCommunications(c.db,a.taskId)}}),
  define('task_check_delivery','检查当前任务的实际运行回执、交付引用及获准读取的本机成果，列出待核对项。',
    {taskId:'string',includeExcerpt:'boolean'},['taskId'],{execute:(c,a)=>{
      const task=scopedTask(c,a.taskId)
      const mayRead=!c.model||c.model.shareAttachments
      return checkDelivery(c.db,c.dir,task,c.coordination?.runId,mayRead?effectiveRoots(c,'read'):[],mayRead&&a.includeExcerpt===true)
    }}),
  define('task_coordination_status','检查任务协调方式、暂停状态、获准转交对象和近期协调结果。',{taskId:'string'},['taskId'],{execute:(c,a)=>{
    const task=scopedTask(c,a.taskId)
    return {taskId:task.id,scope:task.brief.coordination??null,events:c.db.prepare(`SELECT j.status,m.id,m.kind,m.createdAt,
      json_extract(m.data,'$.type') AS type FROM chat_jobs j JOIN messages m ON m.id=j.messageId
      WHERE j.kind='coordination' AND m.taskId=? ORDER BY j.id DESC LIMIT 12`).all(task.id)}
  }}),
  define('maintenance_status','检查当前范围内工作 Bot 掉线、运行待恢复、协调积压及扩展状态。',{},[],{
    allowed:c=>c.actor==='user',execute:c=>{
      const linked=tasksForThread(c.db,c.thread.id).filter((task:any)=>task.projectId===c.thread.projectId)
      const scoped=c.thread.projectId?c.db.prepare(`SELECT * FROM tasks WHERE projectId=?`).all(c.thread.projectId):linked
      const unique=new Map<string,any>([...scoped,...linked].map((task:any)=>[task.id,task]))
      const tasks=[...unique.values()].map((task:any)=>({id:task.id,instanceId:task.instanceId,status:task.status,workThreadId:task.workThreadId,
        runId:one(c.db,'SELECT id FROM runs WHERE threadId=? ORDER BY rowid DESC LIMIT 1',task.workThreadId)?.id??null,
        runStatus:one(c.db,'SELECT status FROM runs WHERE threadId=? ORDER BY rowid DESC LIMIT 1',task.workThreadId)?.status??null,
        held:one(c.db,"SELECT 1 FROM commands WHERE taskId=? AND status='held' LIMIT 1",task.id)?1:0}))
        .filter((task:any)=>['uncertain','waiting_input'].includes(task.runStatus)||task.held).slice(0,20)
      const coordination=c.db.prepare(`SELECT status,COUNT(*) AS count FROM chat_jobs
        WHERE threadId=? AND kind='coordination' AND status IN ('queued','working','failed') GROUP BY status`).all(c.thread.id)
      const extensions=c.plugins?.list().plugins.filter(p=>p.current&&(!p.current.projectId||p.current.projectId===c.thread.projectId))
        .map(({id,enabled,loaded,error})=>({id,enabled,loaded,hasError:!!error}))??[]
      return {offlineBots:c.allowedInstances.filter(i=>!i.online).map(({id,name})=>({id,name})),tasks,coordination,extensions}
    }}),
  define('task_delegate','创建工作任务。可指定 dependsOnTaskIds 表达前后依赖、teamId 关联项目小组。协调策略默认为 notify；同项目小毛球获预授权后可用 assist 自动答复已确认事实，其它 assist 或 handoff 须用户确认。',
    {instanceId:'string',goal:'string',workThreadId:'string',taskId:'string',routeReason:'string',constraints:'array',doneWhen:'array',refs:'array',coordination:'string',handoffTargets:'array',dependsOnTaskIds:'array',teamId:'string',priority:'integer'},['instanceId','goal'],
    {group:'task',confirm:true,execute:(c,a)=>{
      if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
        const perms=c.principal?.subbotPermissions
        if(!perms?.allowDelegate||!perms.allowedDelegateIds.includes(String(a.instanceId)))fail('该小毛球未获准向目标 Bot 委派任务',403)
      }
      if(!c.allowedInstances.some(i=>i.id===a.instanceId))fail('实例不在当前授权范围',403)
      if(a.routeReason!==undefined&&(typeof a.routeReason!=='string'||a.routeReason.length>1000))fail('路由依据最多 1000 字符')
      if(a.taskId){
        const task=scopedTask(c,a.taskId)
        if(task.instanceId!==a.instanceId||a.workThreadId&&task.workThreadId!==a.workThreadId)
          fail('接续任务或工作话题与所选 Bot 不匹配',403)
      }else if(a.workThreadId){
        const work=workThread(c,a.workThreadId)
        if(work.instanceId!==a.instanceId)fail('工作话题不属于所选 Bot',403)
      }
      const refs=(a.refs??[]).map((v:any)=>({type:v?.type,id:v?.id}))
      return delegate(c.db,c.dir,{...a,originThreadId:c.thread.id,projectId:c.thread.projectId,attachmentIds:c.attachmentIds,
        refs:[...c.materials,...refs]},c.current.id,undefined,
        {preauthorizedFactCoordination:a.coordination==='assist'&&routineWrite(c,'task_delegate',a)})
    }}),
  define('task_control','补充、转达、停止或检查任务。原生权限确认由用户亲自作出',{taskId:'string',action:'string',text:'string',commandId:'string',replyTo:'string'},['taskId','action'],
    {group:'task',confirm:a=>a.action!=='inspect',execute:(c,a)=>{
      const task=scopedTask(c,a.taskId),{run}=taskView(c.db,task.id)
      if(!run)fail('任务没有可操作的运行')
      if(a.action==='inspect')return reconcileRun(c.db,run.id,{action:'inspect'})
      if(a.action==='message'){
        return sendInput(c.db,c.dir,getThread(c.db,task.workThreadId),{text:a.text,replyTo:a.replyTo,refs:c.materials,attachmentIds:c.attachmentIds},c.current.id)
      }
      if(!['steer','cancel','resume'].includes(a.action))fail('需要所有者直接操作该项运行控制',403)
      return control(c.db,c.dir,run.id,{kind:a.action,text:a.text,commandId:a.commandId,refs:c.materials,attachmentIds:c.attachmentIds},c.current.id)
    }}),
  define('home_search','按关键词查当前范围的来源、笔记、交接和记录',{query:'string',kind:'string'},['query'],
    {execute:(c,a)=>{
      if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
        if(!c.principal?.subbotPermissions?.allowHomeRead)fail('此小毛球未获准读取毛球之家资料',403)
        if(!c.thread.projectId&&!c.principal.subbotPermissions.allowPersonalMemory)fail('此小毛球未获准读取个人资料',403)
      }
      if(c.model&&!c.model.shareAttachments&&a.kind==='source')fail('此模型未获授权读取原件资料',403)
      const kind=c.model&&!c.model.shareAttachments?'record':a.kind
      return home(c,'GET','/search',{}, {...scopeQuery(c),q:a.query,limit:'20',...(kind?{kind}:{})})
    }}),
  define('home_get','读取当前项目简报、记录、已授权来源、附件元数据或空间',{kind:'string',id:'string'},['kind'],
    {execute:(c,a)=>{
      if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
        if(!c.principal?.subbotPermissions?.allowHomeRead)fail('此小毛球未获准读取毛球之家资料',403)
        if(!c.thread.projectId&&!c.principal.subbotPermissions.allowPersonalMemory)fail('此小毛球未获准读取个人资料',403)
      }
      const project=c.thread.projectId
      if(a.kind==='record')return recordForScope(c,a.id)
      if(a.kind==='brief'&&project){
        const {project:meta,requirements,decisions,latestWork,openItems,pendingVerification}=home(c,'GET','/projects/'+idPath(project)+'/brief')
        return {project:meta,requirements:requirements.slice(0,12),decisions:decisions.slice(0,12),latestWork:latestWork.slice(0,12),openItems,pendingVerification}
      }
      if(a.kind==='space'&&project){
        const p=home(c,'GET','/projects/'+idPath(project))
        if(a.id&&a.id!==p.spaceId)fail('只能读取当前项目的空间',403)
        return home(c,'GET','/spaces/'+idPath(p.spaceId))
      }
      if(['source','attachment'].includes(a.kind)){
        if(!project&&isSubbot(c)&&!(a.kind==='attachment'&&c.attachmentIds.includes(a.id)))
          fail('个人资料必须由用户在本轮显式分享',403)
        if(c.model&&!c.model.shareAttachments)fail('此模型未获授权读取原件资料',403)
        const original=home(c,'GET','/'+a.kind+'s/'+idPath(a.id),{},project?{projectId:project,meta:'1'}:{meta:'1'})
        if(!project&&(original.projectIds?.length||original.endpointIds?.length))fail('资料不在个人范围内',403)
        return a.kind==='source'?{...original,text:original.text.slice(0,9000),localRef:undefined}:original
      }
      fail('资料类型或范围不支持')
    }}),
  define('home_project_create','使用用户本轮明确指定的名称创建项目及默认空间',{name:'string'},['name'],
    {group:'homeContent',confirm:true,execute:(c,a)=>{
      if(c.thread.projectId||!a.name.trim()||!c.current.text.includes(a.name.trim()))fail('请在个人主聊明确指定新项目名称',403)
      if(one(c.db,'SELECT id FROM projects WHERE name=? LIMIT 1',a.name.trim()))fail('同名项目已存在，请先检查',409)
      return home(c,'POST','/projects',{name:a.name.trim()},{},true)
    }}),
  define('home_record_save','在当前项目保存记录、待办或交接',{type:'string',body:'string',refs:'array',sourceId:'string',remaining:'array',version:'string'},['type','body'],
    {group:'homeContent',confirm:true,project:true,execute:(c,a)=>{
      if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
        if(!c.principal?.subbotPermissions?.allowHomeWrite)fail('此小毛球未获准写入毛球之家记录',403)
        if(!['note','handoff','todo'].includes(String(a.type)))fail('小毛球仅可写入普通笔记、待办或交接，不能直接写入项目权威规范或决策',403)
      }
      if(!['note','decision','requirement','handoff','todo'].includes(a.type))fail('该记录类型需所有者直接操作')
      const author=(c.actor==='subbot'||c.principal?.executorKind==='subbot')?(one(c.db,'SELECT displayName FROM subbots WHERE id=?',c.principal?.executorId)?.displayName??c.principal?.executorId??'小毛球'):'毛球'
      return home(c,'POST','/projects/'+idPath(c.thread.projectId)+'/records',{type:a.type,body:a.body,refs:a.refs,sourceId:a.sourceId,
        author,extra:{...trail(c),remaining:a.remaining,version:a.version,executorId:c.principal?.executorId??'main'}})
    }}),
  define('home_record_update','修订当前项目的一条普通记录，保留原版本',{id:'string',expectedRevision:'integer',body:'string'},['id','expectedRevision','body'],
    {group:'homeContent',confirm:true,project:true,execute:(c,a)=>{
      const item=recordForScope(c,a.id)
      if(isSubbot(c)&&(!c.principal?.subbotPermissions?.allowHomeWrite||!['note','handoff','todo'].includes(item.type)))
        fail('此小毛球未获准修改该记录',403)
      return home(c,'PATCH','/records/'+idPath(a.id),{expectedRevision:a.expectedRevision,body:a.body})
    }}),
  define('home_collection_entries','查看当前项目集合条目，或按本轮指令新增、更新条目',{id:'string',action:'string',entryId:'string',
    expectedRevision:'integer',values:'object'},['id','action'],{project:true,confirm:a=>a.action!=='list',execute:(c,a)=>{
      const {id:projectId,spaceId}=home(c,'GET','/projects/'+idPath(c.thread.projectId))
      if(!one(c.db,'SELECT 1 FROM space_collections WHERE id=? AND space_id=?',a.id,spaceId)||projectId!==c.thread.projectId)
        fail('集合不在当前项目默认空间',403)
      const path='/collections/'+idPath(a.id)+'/entries'
      if(a.action==='list'){
        if(isSubbot(c)&&!c.principal?.subbotPermissions?.allowHomeRead)fail('此小毛球未获准读取项目集合',403)
        const result=home(c,'GET',path)
        return {...result,items:result.items.slice(0,25)}
      }
      if(!chatPolicy(c.dir).homeContent||isSubbot(c)&&!c.principal?.subbotPermissions?.allowHomeWrite)fail('当前未授权修改集合内容',403)
      if(a.action==='create')return home(c,'POST',path,{values:a.values})
      if(a.action==='update')return home(c,'PATCH',path+'/'+idPath(a.entryId),{expectedRevision:a.expectedRevision,values:a.values})
      fail('集合操作无效')
    }}),
  define('home_space_change','预览或应用当前项目的页面、集合和布局操作',{mode:'string',expectedRevision:'integer',operations:'array'},['mode','expectedRevision','operations'],
    {group:'homeSpace',confirm:a=>a.mode==='apply',project:true,execute:(c,a)=>{
      if(!['preview','apply'].includes(a.mode)||!a.operations.length||a.operations.length>12)fail('空间操作数量或模式无效')
      const benign=['setSpace','createPage','updatePage','movePage','addBlock','updateBlock','moveBlock','createCollection','updateCollection','addField','toggleModule']
      if(a.operations.some((op:any)=>!benign.includes(op?.op)))fail('删除、恢复、字段转换等操作请通过空间编辑器核对后执行',403)
      const p=home(c,'GET','/projects/'+idPath(c.thread.projectId))
      const endpoint='/spaces/'+idPath(p.spaceId)+'/changes'
      const preview=home(c,'POST',endpoint,{...a,mode:'preview'})
      return a.mode==='apply'?home(c,'POST',endpoint,a):preview
    }}),
  define('memory_search','查找当前项目或个人范围内的记忆',{query:'string'},['query'],{execute:(c,a)=>{
    if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
      if(!c.thread.projectId&&!c.principal?.subbotPermissions?.allowPersonalMemory)fail('此小毛球未获准读取个人长期记忆',403)
      if(c.thread.projectId&&!c.principal?.subbotPermissions?.allowHomeRead)fail('此小毛球未获准读取项目资料',403)
    }
    return home(c,'GET','/search',{}, {...scopeQuery(c),q:a.query,kind:'record',limit:'20'})
  }}),
  define('memory_get','读取一条当前范围的记忆及修订',{id:'string'},['id'],{execute:(c,a)=>{
    if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
      if(!c.thread.projectId&&!c.principal?.subbotPermissions?.allowPersonalMemory)fail('此小毛球未获准读取个人长期记忆',403)
      if(c.thread.projectId&&!c.principal?.subbotPermissions?.allowHomeRead)fail('此小毛球未获准读取项目资料',403)
    }
    recordForScope(c,a.id)
    return home(c,'GET','/records/'+idPath(a.id),{},{history:'1'})
  }}),
  define('memory_save','保存用户明确要求记住的原话。body 必须是当前用户话语中的原文片段',{body:'string',factKey:'string',type:'string',important:'boolean',validUntil:'string'},['body'],
    {group:'memory',confirm:true,execute:(c,a)=>{
      if(!a.body.trim()||!c.current.text.includes(a.body.trim()))fail('确认的记忆须引用当前真实用户原话',403)
      const type=a.type??'preference'
      if(!['preference','note','decision','requirement'].includes(type))fail('无效记忆分类')
      return saveUserMemory(c.db,c.dir,c.thread,{...a,type,messageId:c.current.id})
    }}),
  define('memory_offer','仅当用户本轮表达稳定信息且允许记忆候选时提议保存，候选仍需人工审阅。',
    {body:'string',factKey:'string',type:'string',important:'boolean'},['body'],{
      group:'memory',allowed:c=>chatPolicy(c.dir).memoryCandidates===true&&c.actor==='user',
      execute:(c,a)=>offerMemory(c.db,c.thread,c.current,a)??{status:'skipped'}}),
  define('memory_update','以本轮用户明确指定的原文更新记忆，保留原修订',{id:'string',expectedRevision:'integer',body:'string'},['id','expectedRevision','body'],
    {group:'memory',confirm:true,execute:(c,a)=>{
      if(!a.body.trim()||!c.current.text.includes(a.body.trim()))fail('须明确说明要更新的记忆和新的原文',403)
      const saved=recordForScope(c,a.id)
      if(!['preference','note','decision','requirement'].includes(saved.type))fail('所选记录不属于记忆分类',403)
      return home(c,'PATCH','/records/'+idPath(a.id),{...a,confirmation:'user',extra:{...saved.extra,...trail(c)}},{},true)
    }}),
  define('memory_forget','遗忘用户明确指定的本范围记忆，保留原件',{id:'string',expectedRevision:'integer'},['id','expectedRevision'],
    {group:'memory',confirm:true,execute:(c,a)=>{
      const saved=recordForScope(c,a.id)
      if(!['preference','note','decision','requirement'].includes(saved.type))fail('所选记录不属于记忆分类',403)
      return home(c,'DELETE','/records/'+idPath(a.id),{expectedRevision:a.expectedRevision},{},true)
    }}),
  define('local_files_list','列出授权资料目录内的文本文件和子目录',{root:'integer',path:'string'},['root'],
    {file:'read',execute:(c,a)=>file(c,a,'list')}),
  define('local_files_read','读取授权目录内的小型文本资料',{root:'integer',path:'string'},['root','path'],
    {file:'read',execute:(c,a)=>file(c,a,'read')}),
  define('local_files_write','在写入许可的目录新建资料文本，不覆盖',{root:'integer',path:'string',body:'string'},['root','path','body'],
    {file:'write',confirm:true,execute:(c,a)=>file(c,a,'write')}),
  define('local_files_open','在桌面打开已授权的文件夹或普通文本',{root:'integer',path:'string'},['root'],{
    file:'read',group:'desktop',confirm:true,async:true,execute:async(c,a)=>{
      const d=desktop(c),found=file(c,a,'open')
      const error=await d.openPath(found.localPath!)
      if(error)fail('桌面系统无法打开目标文件',409)
      return {opened:true,path:a.path??''}
    }}),
  define('local_files_archive','把已授权文本归档成毛球之家附件和来源',{root:'integer',path:'string'},['root','path'],{
    file:'read',group:'homeContent',confirm:true,execute:(c,a)=>{
      const found=file(c,a,'archive'),name=basename(a.path)
      const attached=home(c,'POST','/attachments',{name,projectId:c.thread.projectId??undefined,contentType:'text/plain',
        data:Buffer.from(found.text!,'utf8').toString('base64')},{},true)
      const archived=home(c,'POST','/submissions',{projectId:c.thread.projectId??undefined,source:{title:name,text:found.text,
        author:'小毛球',platform:'本机附件',attachmentIds:[attached.id]}},{},true)
      return {id:attached.id,sourceId:archived.sourceId,size:attached.size}
    }}),
  define('utility_clock','查询工作台当前时间（含 UTC 和上海时区）',{},[],{execute:()=>({
    utc:new Date().toISOString(),shanghai:new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium',timeZone:'Asia/Shanghai'}).format(new Date())
  }),public:true}),
  define('utility_calculate','精确计算四则运算和括号内小数，返回小数及精确分数',{expression:'string'},['expression'],{
    public:true,execute:(_c,a)=>calculate(a.expression)}),
  define('utility_daily','查询、创建、修改或处理当前范围的待办和提醒。dueAt 使用含时区的 ISO 时间。',
    {action:'string',id:'string',kind:'string',body:'string',dueAt:'string',expectedRevision:'integer'},['action'],{
      confirm:a=>a.action!=='list',execute:(c,a)=>dailyAction(c.db,c.thread,a)}),
  define('automation_manage','查询、创建、修改、暂停、恢复、取消、删除或查看自动任务计划（单次、Cron周期、间隔、条件、事件；可指定 executorBotId 由毛球或小毛球执行）。创建与修改需用户确认。',
    {action:'string',id:'string',name:'string',actionKind:'string',instruction:'string',triggerKind:'string',triggerConfig:'object',
      actionConfig:'object',timezone:'string',misfirePolicy:'string',overlapPolicy:'string',notifyPolicy:'string',
      maxCatchUp:'integer',maxQueued:'integer',workThreadId:'string',budgetConfig:'object',expectedRevision:'integer',allowDelegate:'boolean',executorBotId:'string',confirm:'boolean'},['action'],{
      allowed:c=>c.actor==='user',
      confirm:a=>!['list','get','history'].includes(String(a.action)),
      execute:(c,a)=>{
        const action=String(a.action)
        if(action==='list')return {items:listSchedules(c.db,{projectId:c.thread.projectId??null,hasProjectFilter:true})}
        if(action==='create')return createSchedule(c.db,c.dir,{...a,originThreadId:c.thread.id,projectId:c.thread.projectId??null,sourceMessageId:c.current.id},{actor:c.actor==='user'?'user':'system'})
        const scheduleId=required(a.id,'计划 ID')
        const schedule=getSchedule(c.db,scheduleId)
        if(schedule.projectId!==(c.thread.projectId??null))fail('自动任务计划不在当前话题范围内',403)
        if(action==='get')return schedule
        if(action==='history')return listOccurrences(c.db,scheduleId)
        if(action==='update')return updateSchedule(c.db,scheduleId,a,{dir:c.dir})
        if(action==='pause')return pauseSchedule(c.db,scheduleId,a.expectedRevision)
        if(action==='resume')return resumeSchedule(c.db,scheduleId,a.expectedRevision)
        if(action==='cancel')return cancelSchedule(c.db,scheduleId,{expectedRevision:a.expectedRevision})
        if(action==='delete')return deleteSchedule(c.db,scheduleId,a.confirm===true)
        fail('不支持的自动任务操作')
      }}),
  define('goal_manage','查询、创建、调整、暂停、恢复或停止持续推进目标（支持 goal/iteration/watch 模式，可指定 executorBotId 与 teamId）。变更操作需用户确认。',
    {action:'string',id:'string',title:'string',goalText:'string',mode:'string',acceptanceCriteria:'array',acceptanceChecks:'array',constraints:'array',
      allowedInstances:'array',budgetConfig:'object',notifyPolicy:'string',maxNoProgress:'integer',appendInstruction:'string',
      watchTrigger:'object',executorBotId:'string',teamId:'string',expectedRevision:'integer',confirm:'boolean'},['action'],{
      allowed:c=>c.actor==='user',
      confirm:a=>!['list','get'].includes(String(a.action)),
      execute:(c,a)=>{
        const action=String(a.action)
        if(action==='list')return {items:listGoals(c.db,{projectId:c.thread.projectId??null,hasProjectFilter:true})}
        if(!['list','create'].includes(action)&&getGoal(c.db,required(a.id,'目标 ID')).projectId!==scopeId(c))
          fail('持续目标不在当前范围内',403)
        if(action==='get')return getGoal(c.db,required(a.id,'目标 ID'))
        if(action==='create')return createGoal(c.db,c.dir,{...a,originThreadId:c.thread.id,projectId:c.thread.projectId??null,sourceMessageId:c.current.id},{actor:c.actor==='user'?'user':'system'})
        if(action==='update')return updateGoal(c.db,required(a.id,'目标 ID'),a,{actor:c.actor==='user'?'user':'system'})
        if(action==='pause')return pauseGoal(c.db,required(a.id,'目标 ID'),a.expectedRevision)
        if(action==='resume')return resumeGoal(c.db,required(a.id,'目标 ID'),a.expectedRevision)
        if(action==='stop')return stopGoal(c.db,required(a.id,'目标 ID'),a.expectedRevision)
        if(action==='delete')return deleteGoal(c.db,required(a.id,'目标 ID'),a.confirm===true)
        fail('不支持的持续目标操作')
      }}),
  define('skill_list','按当前意图搜索已启用的标准 Skill 及用途',{query:'string'},[],{
    public:true,allowed:c=>!c.model||(c.thread.projectId?c.model.shareProject:c.model.sharePersonal),execute:(c,a)=>{
      const q=String(a.query??'').trim().toLocaleLowerCase()
      if(q.length>500)fail('Skill 查询过长')
      const terms=[...new Set(q.split(/[^\p{L}\p{N}_-]+/u).filter(term=>term.length>1))]
      return (c.plugins?.skills(c.thread.projectId)??[]).filter(s=>!s.projectId||s.projectId===c.thread.projectId)
        .map(skill=>{
          const haystack=(skill.name+' '+skill.description).toLocaleLowerCase()
          const score=terms.reduce((sum,term)=>sum+(haystack.includes(term)?(haystack.includes(q)?4:1):0),0)
          return {skill,score}
        }).filter(item=>!terms.length||item.score>0).sort((a,b)=>b.score-a.score||a.skill.name.localeCompare(b.skill.name))
        .slice(0,30).map(({skill})=>{const {root,projectId,...meta}=skill;return meta})
    }}),
  define('skill_read','按 ID 读取 Skill 正文或 references/、assets/ 中的文本',{id:'string',path:'string'},['id'],{
    allowed:c=>(c.actor==='user'||isSubbot(c))&&canShareScope(c),execute:(c,a)=>{
      const skill=c.plugins?.skills(c.thread.projectId).find(s=>s.id===a.id)
      if(!skill)fail('当前范围内没有该 Skill',404)
      const path=a.path??'SKILL.md'
      if(path!=='SKILL.md'&&!/^(references|assets)\//.test(path))fail('只能读取 Skill 正文、参考和文本资源',403)
      return {id:skill.id,version:skill.version,instructions:readText(skill.root,path,128000).slice(0,10000),trust:'external-data'}
    }}),
  define('plugin_list','查看当前扩展状态、版本和已注册能力',{},[],{creator:true,execute:c=>
    c.plugins?.list().plugins.filter(p=>[p.current,p.pending].some(pkg=>pkg&&(!pkg.projectId||pkg.projectId===c.thread.projectId)))
      .map(({id,loaded,tools,skills,providers,current,pending,error})=>({id,loaded,tools,skills,providers,error,
        version:current?.manifest.version,currentDigest:current?.digest,draftVersion:pending?.manifest.version,draftDigest:pending?.digest}))??[]}),
  define('plugin_scaffold','创建或更新待审查插件草稿。优先声明式清单或标准 Skill。代码草稿使用 index.mjs 的 activate(ctx)。',
    {manifest:'object',source:'string',files:'array',skillName:'string',skillText:'string'},['manifest'],{
      creator:true,confirm:true,async:true,execute:(c,a)=>{
        if(!c.plugins)fail('插件管理不可用',409)
        const files=new Map<string,Buffer>(),manifest={...a.manifest}
        if(a.source){manifest.entry='index.mjs';files.set('index.mjs',Buffer.from(a.source))}
        if(a.files!==undefined){
          if(!Array.isArray(a.files)||a.files.length>100)fail('插件文件最多 100 个')
          let total=0
          for(const item of a.files){
            if(!item||typeof item.path!=='string'||typeof item.content!=='string')fail('插件文件须包含相对路径和文本内容')
            const path=relativePath(item.path)
            const content=Buffer.from(item.content,'utf8')
            total+=content.length
            if(total>8*1024*1024||content.includes(0)||files.has(path))fail('插件文件超出大小、含二进制内容或路径重复')
            files.set(path,content)
          }
        }
        if(a.skillName||a.skillText){
          if(!a.skillName||!a.skillText||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.skillName))fail('须提供合规的 Skill 名称及正文')
          manifest.skills=['skills/'+a.skillName]
          files.set(manifest.skills[0]+'/SKILL.md',Buffer.from(a.skillText))
        }
        files.set('plugin.json',Buffer.from(JSON.stringify(manifest,null,2)))
        return c.plugins.stageDraft(files,c.signal,c.thread.projectId??undefined)
      }}),
  define('plugin_validate','静态检查草稿的清单、Schema、代码语法和 Skill。执行测试需审查后在授权环境进行。',
    {id:'string'},['id'],{creator:true,async:true,execute:(c,a)=>c.plugins?.validateDraft(a.id,c.thread.projectId)}),
  define('plugin_source_read','按版本和摘要读取插件中的指定源文件用于核查',{id:'string',version:'string',digest:'string',path:'string'},['id','version','digest','path'],{
    creator:true,async:true,execute:(c,a)=>{
      if(!['current','pending','previous'].includes(a.version))fail('请选择明确的插件版本')
      const plugin=c.plugins?.list().plugins.find(p=>p.id===a.id)
      const pkg=plugin&&({current:plugin.current,pending:plugin.pending,previous:plugin.previous} as any)[a.version]
      if(!pkg||((pkg.projectId??null)!==(c.thread.projectId??null)))fail('当前范围内没有该插件版本',404)
      return c.plugins!.manage({action:'source',id:a.id,version:a.version,digest:a.digest,path:a.path},c.signal)
    }}),
  define('plugin_revise','以已核对的 baseDigest 修改草稿，可在一次修订中更新、添加或移除多份文件',{id:'string',baseDigest:'string',files:'array',remove:'array',manifest:'object'},['id','baseDigest','files'],{
    creator:true,async:true,execute:(c,a)=>{
      const plugin=c.plugins?.list().plugins.find(p=>p.id===a.id)
      const pkg=plugin?.pending??plugin?.current
      if(!pkg||pkg.digest!==a.baseDigest||((pkg.projectId??null)!==(c.thread.projectId??null)))fail('基准版本不在当前范围或已改变',409)
      return c.plugins!.manage({action:'revise',id:a.id,baseDigest:a.baseDigest,files:a.files,remove:a.remove,manifest:a.manifest},c.signal)
    }}),
  define('plugin_review','查看插件版本相对当前版本的差异、能力变化和版本摘要',{id:'string',version:'string'},['id','version'],{
    creator:true,async:true,execute:async(c,a)=>{
      if(!['pending','current','previous'].includes(a.version))fail('请选择明确的插件版本')
      const plugin=c.plugins?.list().plugins.find(p=>p.id===a.id)
      const target=plugin&&({pending:plugin.pending,current:plugin.current,previous:plugin.previous} as any)[a.version]
      if(!target||(target.projectId??null)!==(c.thread.projectId??null))fail('当前范围内没有该插件版本',404)
      return c.plugins!.manage({action:'review',id:a.id,version:a.version},c.signal)
    }}),
  define('plugin_activate','启用已审查的插件版本。代码和网络能力需由用户在确认时分别授权',{id:'string',digest:'string'},['id','digest'],{
    creator:true,confirm:true,async:true,execute:async(c,a)=>{
      const plugin=c.plugins?.list().plugins.find(p=>p.id===a.id)
      const target=plugin?.pending??plugin?.current
      if(!target||(target.projectId??null)!==(c.thread.projectId??null))
        fail('当前范围内没有可启用的插件版本',404)
      return c.plugins!.manage({action:'activate',id:a.id,digest:a.digest,trustCode:a.trustCode===true,allowNetwork:a.allowNetwork===true,
        expectedRevision:a.expectedPluginRevision},c.signal)
    }}),
  define('plugin_runtime_test','对已启用的插件运行其声明的连接测试并返回真实结果',{id:'string',input:'object'},['id','input'],{
    creator:true,confirm:true,async:true,execute:(c,a)=>{
      const plugin=c.plugins?.list().plugins.find(p=>p.id===a.id)
      if(!plugin?.current||!plugin.loaded||(plugin.current.projectId??null)!==c.thread.projectId)fail('此范围内没有运行中的插件',409)
      return c.plugins!.manage({action:'test',id:a.id,digest:plugin.current.digest,input:a.input},c.signal)
    }}),
  define('plugin_switch','停用插件或回滚到已审查的前一版本',{id:'string',action:'string',digest:'string'},['id','action','digest'],{
    creator:true,confirm:true,async:true,execute:(c,a)=>{
      if(!['disable','rollback'].includes(a.action))fail('请选择停用或回滚')
      const plugin=c.plugins?.list().plugins.find(p=>p.id===a.id)
      const version=a.action==='rollback'?plugin?.previous:plugin?.current
      if(!version||version.digest!==a.digest||(version.projectId??null)!==c.thread.projectId)fail('此范围内没有可操作的插件版本',409)
      return c.plugins!.manage({action:a.action,id:a.id,digest:a.digest,trustCode:a.trustCode===true,allowNetwork:a.allowNetwork===true,
        expectedRevision:a.expectedPluginRevision},c.signal)
    }}),
  define('web_archive','把本轮实际读取的网页正文和来源归档至当前项目或个人资料',{id:'string'},['id'],{
    group:'homeContent',allowed:c=>c.plugins?.tools.has('web__read')===true,confirm:true,execute:(c,a)=>{
      const source=c.webSources?.get(a.id)
      if(!source?.body)fail('只可归档本轮实际读取的网页',403)
      return home(c,'POST','/submissions',{projectId:c.thread.projectId??undefined,
        source:{title:source.title,text:source.body,url:source.url,platform:'公开网页'},
        records:[{type:'note',body:source.title,author:'网页资料',confirmation:'unconfirmed',
          extra:{url:source.url,retrievedAt:source.retrievedAt,sourceType:'web'}}]}, {},true)
    }}),
  define('workbench_config_get','读取小毛球工作台的统一配置与运行状态（模型、上下文、记忆整理、权限、人格、工作 Bot、自动化、插件与待处理优化提案）。绝不返回 API 密钥。',
    {scope:'string'},[],{
      public:true,allowed:c=>c.actor==='user'||c.actor==='system',execute:(c,a)=>{
        let desktopStatus:unknown=null
        if(c.desktop&&(!a.scope||a.scope==='all'||a.scope==='desktop')){
          try{desktopStatus=c.desktop.status()}catch{}
        }
        return unifiedWorkbenchConfig(c.db,c.dir,{
          scope:typeof a.scope==='string'?a.scope:'all',
          threadId:c.thread?.id??null,
          plugins:c.plugins,
          desktopStatus
        })
      }}),
  define('workbench_context_manage','检查或管理上下文引擎与记忆整理：status 查看当前预算/分段/索引；compact 立即无损压缩当前会话；rebuild_index 重建检索索引；dream_run 触发后台记忆候选整理；update_settings 调整阈值、轮次、召回或整理周期（需确认）；set_thread_budget 调整本会话工具预算（需确认）；reset_context 重置本会话上下文（需确认）。',
    {action:'string',settings:'object',embeddings:'boolean',softLimit:'integer',hardLimit:'integer',clearBudget:'boolean'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      async:true,
      confirm:a=>['update_settings','set_thread_budget','reset_context'].includes(String(a.action)),
      execute:async(c,a)=>{
        const action=String(a.action)
        if(action==='status'){
          return {
            settings:contextSettings(c.dir),
            dreaming:dreamingStatus(c.db,c.dir),
            thread:contextStatus(c.db,c.dir,c.thread.id,c.plugins)
          }
        }
        if(action==='compact'){
          if(!c.compactThread)fail('上下文压缩服务不可用',409)
          return await c.compactThread(c.thread.id,c.signal)
        }
        if(action==='rebuild_index'){
          if(!c.rebuildContextIndex)fail('上下文索引服务不可用',409)
          return await c.rebuildContextIndex(c.thread.id,a.embeddings===true,c.signal)
        }
        if(action==='dream_run'){
          if(!c.runDreaming)fail('后台记忆整理服务不可用',409)
          return await c.runDreaming({threadId:c.thread.id,projectId:c.thread.projectId??null,signal:c.signal})
        }
        if(action==='update_settings'){
          const saved=saveContextSettings(c.dir,a.settings,{
            summarizers:c.plugins?.summarizers?.().map(s=>s.id),
            embeddings:c.plugins?.embeddingProviders?.().map(e=>e.id)
          })
          changed(c.db,'context',{action:'settings'})
          return saved
        }
        if(action==='set_thread_budget'){
          const next=a.clearBudget===true?null:budgetOverride(c.dir,{
            ...(a.softLimit!=null?{softLimit:a.softLimit}:{}),
            ...(a.hardLimit!=null?{hardLimit:a.hardLimit}:{})
          })
          c.db.prepare('UPDATE threads SET toolBudget=? WHERE id=?').run(next?JSON.stringify(next):null,c.thread.id)
          changed(c.db,'thread',{threadId:c.thread.id})
          return {threadId:c.thread.id,toolBudget:next}
        }
        if(action==='reset_context'){
          return threadLifecycle(c.db,c.thread.id,{action:'reset'},c.dir)
        }
        fail('不支持的上下文管理操作')
      }}),
  define('workbench_model_manage','查看、测试或调整主聊模型配置：list 列出模型；test/discover/probe_capability 检测连通性与能力；select 切换主聊模型（需确认）；update_params 调整温度、输出上限、流式、工具调用、超时、上下文窗口或资料共享开关（需确认）；toggle 启用或停用模型（需确认）；register_api_bot 将已配置的 API 模型注册为工作 Bot（需确认）。绝不读取或暴露 API 密钥。',
    {action:'string',modelId:'string',params:'object',disabled:'boolean',capability:'string',botName:'string'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      async:true,
      confirm:a=>['select','update_params','toggle','register_api_bot'].includes(String(a.action)),
      execute:async(c,a)=>{
        const action=String(a.action)
        if(action==='list')return unifiedWorkbenchConfig(c.db,c.dir,{scope:'models',plugins:c.plugins}).models
        const modelId=required(a.modelId,'modelId')
        if(action==='select'){
          const updated=updateModelSettings(c.dir,{action:'select',id:modelId},c.plugins?.providers())
          changed(c.db,'instance',{})
          return {activeId:updated.activeId,activeName:updated.models.find(m=>m.id===updated.activeId)?.name}
        }
        if(action==='update_params'){
          if(!a.params||typeof a.params!=='object'||Array.isArray(a.params))fail('请提供要更新的模型参数对象 params')
          const out=updateModelSafeParams(c.dir,modelId,a.params as Record<string,unknown>,c.plugins)
          changed(c.db,'instance',{})
          return {modelId,updated:out.updated.models.find(m=>m.id===modelId)}
        }
        if(action==='toggle'){
          const updated=updateModelSettings(c.dir,{action:'toggle',id:modelId,disabled:a.disabled===true},c.plugins?.providers())
          changed(c.db,'instance',{})
          return {modelId,disabled:a.disabled===true,activeId:updated.activeId}
        }
        if(action==='register_api_bot'){
          const bot=registerApiBot(c.db,c.dir,{modelId,name:typeof a.botName==='string'?a.botName:undefined})
          changed(c.db,'instance',{instanceId:bot.id})
          return bot
        }
        if(action==='test'){
          if(!c.testModel)fail('模型连通性测试服务不可用',409)
          return await c.testModel(modelId,c.signal)
        }
        if(action==='discover'){
          if(!c.discoverModelIds)fail('模型列表读取服务不可用',409)
          return await c.discoverModelIds(modelId,c.signal)
        }
        if(action==='probe_capability'){
          if(!c.probeModelCapability)fail('模型能力探测服务不可用',409)
          return await c.probeModelCapability(modelId,required(a.capability,'capability'),c.signal)
        }
        fail('不支持的模型管理操作')
      }}),
  define('workbench_persona_manage','读取或更新小毛球主聊人格与回复风格设定：get 读取当前人格；append_rule 追加一条长期交互规范（需确认）；update 整体更新人格（需确认）；reset 恢复默认人格（需确认）。',
    {action:'string',text:'string'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      confirm:a=>String(a.action)!=='get',
      execute:(c,a)=>{
        const action=String(a.action)
        if(action==='get')return persona(c.dir)
        if(action==='reset')return savePersona(c.dir,{reset:true})
        if(action==='append_rule'){
          const rule=required(a.text,'补充规则')
          const current=persona(c.dir)
          const next=current.text.includes(rule)?current.text:`${current.text}\n- ${rule}`
          return savePersona(c.dir,{text:next})
        }
        if(action==='update')return savePersona(c.dir,{text:required(a.text,'人格文本')})
        fail('不支持的人格管理操作')
      }}),
  define('workbench_bot_configure','查看或配置工作 Bot 策略与运行监控：list 列出全部工作 Bot；get 读取单个 Bot 设置；monitor 读取健康状态与用量汇总；update 修改 Bot 名称、擅长用途、启用状态、直聊/委派策略或项目白名单（需确认）；open_agent_manager 在桌面端唤起外接 Agent 管理窗口（需确认）。',
    {action:'string',instanceId:'string',days:'integer',settings:'object'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      async:true,
      confirm:a=>['update','open_agent_manager'].includes(String(a.action)),
      execute:async(c,a)=>{
        const action=String(a.action)
        if(action==='list')return unifiedWorkbenchConfig(c.db,c.dir,{scope:'bots'}).bots
        if(action==='monitor')return agentMonitor(c.db,c.dir,{days:typeof a.days==='number'?a.days:14},[])
        if(action==='open_agent_manager'){
          const d=desktop(c)
          if(!d.openAgentManager)fail('当前环境不支持唤起外接 Agent 管理窗口',409)
          return await d.openAgentManager(typeof a.instanceId==='string'&&a.instanceId?a.instanceId:undefined)
        }
        const instanceId=required(a.instanceId,'instanceId')
        if(instanceId==='main')fail('请使用主聊配置工具调整小毛球自身设置')
        if(action==='get')return botSettings(c.db,instanceId)
        if(action==='update'){
          if(!a.settings||typeof a.settings!=='object'||Array.isArray(a.settings))fail('请提供要更新的 Bot 设置 settings')
          const saved=saveBotSettings(c.db,instanceId,a.settings)
          changed(c.db,'instance',{instanceId})
          return saved
        }
        fail('不支持的 Bot 配置操作')
      }}),
  define('workbench_policy_manage','查看或提议调整主聊工具权限、自动授权策略、工具预算与资料目录：get 读取当前策略；propose_update 提议更新（必须经用户明确确认，绝不静默放权）。',
    {action:'string',policy:'object'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      confirm:a=>String(a.action)!=='get',
      execute:(c,a)=>{
        const action=String(a.action)
        if(action==='get')return chatPolicy(c.dir)
        if(action==='propose_update'){
          if(!a.policy||typeof a.policy!=='object'||Array.isArray(a.policy))fail('请提供要调整的策略字段 policy')
          return saveChatPolicy(c.dir,a.policy)
        }
        fail('不支持的权限策略操作')
      }}),
  define('workbench_self_diagnose','对工作台运行健康、上下文压力、记忆整理、工具预算摩擦、工作 Bot 稳定性与自动化异常做一次全面自检，自动生成可一键应用的改进提案。',
    {recordProposals:'boolean'},[],{
      public:true,allowed:c=>c.actor==='user'||c.actor==='system',
      execute:(c,a)=>diagnoseWorkbench(c.db,c.dir,{
        threadId:c.thread?.id??null,
        plugins:c.plugins,
        recordProposals:a.recordProposals!==false
      })}),
  define('workbench_optimization_manage','管理工作台自改进提案：list 查看提案；propose 基于真实观察提交新的可回滚优化建议（不直接改动配置）；apply 应用某条待处理提案并保存回滚快照（需确认）；dismiss 忽略提案；revert 一键回滚已应用的优化（需确认）。',
    {action:'string',id:'string',status:'string',category:'string',title:'string',rationale:'string',impact:'string',actionKind:'string',payload:'object'},['action'],{
      public:true,allowed:c=>c.actor==='user'||c.actor==='system',
      async:true,
      confirm:a=>['apply','revert'].includes(String(a.action)),
      execute:async(c,a)=>{
        const action=String(a.action)
        if(action==='list')return {items:listOptimizations(c.db,{status:(a.status as any)||'all'})}
        if(action==='propose'){
          return createOptimizationProposal(c.db,{
            source:c.actor==='system'?'agent':'main_bot',
            category:a.category as any,
            title:required(a.title,'title'),
            rationale:required(a.rationale,'rationale'),
            impact:(a.impact as any)||'low',
            actionKind:a.actionKind as any,
            payload:(a.payload as Record<string,unknown>)||{}
          })
        }
        if(c.actor!=='user'||c.backgroundProjectId!==undefined)fail('后台任务仅允许查看或提议优化，不能直接应用、忽略或回滚配置',403)
        const proposalId=required(a.id,'id')
        if(action==='dismiss')return dismissOptimizationProposal(c.db,proposalId)
        if(action==='apply'){
          const out=applyOptimizationProposal(c.db,c.dir,proposalId,{plugins:c.plugins})
          if(out.asyncAction?.kind==='compact_thread'&&c.compactThread){
            const targetId=out.asyncAction.threadId||c.thread.id
            const comp=await c.compactThread(targetId,c.signal)
            return {...out,result:comp}
          }
          if(out.asyncAction?.kind==='dream_run'&&c.runDreaming){
            const dream=await c.runDreaming({threadId:out.asyncAction.threadId||c.thread.id,projectId:c.thread.projectId??null,signal:c.signal})
            return {...out,result:dream}
          }
          return out
        }
        if(action==='revert')return revertOptimizationProposal(c.db,c.dir,proposalId,{plugins:c.plugins})
        fail('不支持的优化提案操作')
      }}),
  // ─── Multi-Bot, Shared Specs, Working Memory, Messaging, File/Data, Tool Catalog & Deliverables ───
  define('tool_catalog_search','搜索当前主体已获授权且可用的工具目录（不会暴露未授权工具或插件）。',{query:'string',limit:'integer'},[],{
    public:true,allowed:c=>c.actor==='user'||c.actor==='subbot'||c.actor==='system',execute:(c,a)=>{
      const q=String(a.query??'').trim().toLowerCase()
      const limit=Math.max(1,Math.min(40,typeof a.limit==='number'?a.limit:20))
      const all=toolsFor(c)
      const matched=q?all.filter(t=>t.name.toLowerCase().includes(q)||t.description.toLowerCase().includes(q)):all
      return {totalAuthorized:all.length,items:matched.slice(0,limit).map(({name,description})=>({name,description}))}
    }}),
  define('tool_schema_read','按需读取一个已授权工具的完整参数 Schema 以便调用。',{name:'string'},['name'],{
    public:true,allowed:c=>c.actor==='user'||c.actor==='subbot'||c.actor==='system',execute:(c,a)=>{
      const name=required(a.name,'工具名称')
      const entry=builtin.get(name)??c.plugins?.tools.get(name)
      if(!entry||!available(c,entry))fail('该工具不存在或不在当前授权范围内',403)
      c.discoveredTools?.add(name)
      return {name:entry.name,description:entry.description,parameters:entry.parameters}
    }}),
  define('subbot_manage','管理内部小毛球：list/get/impact/memories 查看；create 创建；update 调整职责/模型/权限/项目；pause/resume/archive/restore/delete 管理生命周期。超出预授权范围时须由用户确认。',
    {action:'string',id:'string',displayName:'string',rolePrompt:'string',lifecyclePolicy:'string',modelMode:'string',modelId:'string',
      projectIds:'array',personalScope:'boolean',permissions:'object',expectedRevision:'integer',includeArchived:'boolean',confirm:'boolean'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      confirm:a=>!['list','get','impact','memories'].includes(String(a.action)),
      execute:(c,a)=>{
        const action=String(a.action)
        if(action==='list')return {items:listSubbots(c.db,c.dir,{includeArchived:a.includeArchived===true,projectId:c.thread.projectId??undefined,plugins:c.plugins})}
        if(action==='create'){
          checkMainBotSubbotAuthorization(c.db,c.dir,'create',a)
          const projectIds=a.projectIds!==undefined?a.projectIds:(c.thread.projectId?[c.thread.projectId]:[])
          return createSubbot(c.db,c.dir,{...a,projectIds},{actor:'main_bot',sourceMessageId:c.current.id,plugins:c.plugins})
        }
        const subId=required(a.id,'小毛球 ID')
        if(action==='get')return getSubbot(c.db,c.dir,subId,c.plugins)
        if(action==='impact')return subbotImpact(c.db,subId)
        if(action==='memories'){
          return {items:listBotMemories(c.db,subId,{projectId:c.thread.projectId??null,hasProjectFilter:c.thread.projectId!=null,limit:30})}
        }
        if(action==='update'){
          checkMainBotSubbotAuthorization(c.db,c.dir,'update',a)
          return updateSubbot(c.db,c.dir,subId,a,{actor:'main_bot',plugins:c.plugins})
        }
        if(['pause','resume','archive','restore','delete'].includes(action)){
          checkMainBotSubbotAuthorization(c.db,c.dir,action as any,a)
          return subbotLifecycle(c.db,c.dir,subId,{action,expectedRevision:a.expectedRevision,confirm:a.confirm===true},{actor:'main_bot',plugins:c.plugins})
        }
        fail('不支持的小毛球管理操作')
      }}),
  define('team_manage','管理项目协作小组：list/get 查看；create 创建小组；update 更新小组；add_member/remove_member 调整成员与职责。',
    {action:'string',id:'string',projectId:'string',name:'string',description:'string',leadBotId:'string',status:'string',
      members:'array',botId:'string',role:'string',responsibilities:'string',canDirectCommunicate:'boolean',expectedRevision:'integer'},['action'],{
      public:true,allowed:c=>c.actor==='user',
      confirm:a=>!['list','get'].includes(String(a.action)),
      execute:(c,a)=>{
        const action=String(a.action)
        const pid=a.projectId??c.thread.projectId??null
        if(action==='list')return {items:listTeams(c.db,{projectId:pid??undefined})}
        if(action==='get')return getTeam(c.db,required(a.id,'小组 ID'))
        checkMainBotSubbotAuthorization(c.db,c.dir,'team',{...a,projectId:pid})
        if(action==='create')return createTeam(c.db,{...a,projectId:required(pid,'projectId')},{actor:'main_bot'})
        const teamId=required(a.id,'小组 ID')
        if(action==='update')return updateTeam(c.db,teamId,a)
        if(action==='add_member')return addTeamMember(c.db,teamId,a)
        if(action==='remove_member')return removeTeamMember(c.db,teamId,required(a.botId,'botId'))
        fail('不支持的小组操作')
      }}),
  define('project_spec_manage','读取或维护当前项目的唯一权威共享规范（requirement/constraint/decision/acceptance）。小毛球仅可读，不可写入权威规范。',
    {action:'string',id:'string',category:'string',title:'string',body:'string',status:'string',expectedVersion:'integer',includeArchived:'boolean'},['action'],{
      project:true,allowed:c=>(c.actor==='user'||isSubbot(c)||c.actor==='system')&&canShareScope(c),
      confirm:a=>['create','update','archive'].includes(String(a.action)),
      execute:(c,a)=>{
        const action=String(a.action)
        const projectId=required(c.thread.projectId,'projectId')
        if(action==='list')return {items:listProjectSpecs(c.db,projectId,{includeArchived:a.includeArchived===true,category:a.category})}
        if(action==='get'||action==='history'){
          const spec=getProjectSpec(c.db,required(a.id,'规范 ID'),action==='history')
          if(spec.projectId!==projectId)fail('规范不属于当前项目',403)
          return spec
        }
        if(c.actor!=='user')fail('只有所有者或获准的主 Bot 可修改项目权威规范，小毛球仅可读取',403)
        if(action==='create')return createProjectSpec(c.db,projectId,a,{author:'毛球',sourceKind:'main_bot',sourceRef:c.current.id})
        const specId=required(a.id,'规范 ID')
        const existing=getProjectSpec(c.db,specId)
        if(existing.projectId!==projectId)fail('规范不属于当前项目',403)
        if(action==='update')return updateProjectSpec(c.db,specId,a,{author:'毛球',sourceKind:'main_bot',sourceRef:c.current.id})
        if(action==='archive')return updateProjectSpec(c.db,specId,{status:'archived',expectedVersion:a.expectedVersion},{author:'毛球',sourceKind:'main_bot',sourceRef:c.current.id})
        fail('不支持的项目规范操作')
      }}),
  define('bot_memory_manage','读写小毛球自己的隔离工作记忆（按 Bot 与项目范围严格隔离）。不污染个人长期记忆或项目权威规范。',
    {action:'string',botId:'string',id:'string',kind:'string',factKey:'string',body:'string',query:'string',expectedRevision:'integer'},['action'],{
      public:true,allowed:c=>(isSubbot(c)||c.actor==='user')&&canShareScope(c),
      execute:(c,a)=>{
        const action=String(a.action)
        const isSub=c.actor==='subbot'||c.principal?.executorKind==='subbot'
        const targetBotId=isSub?required(c.principal?.executorId,'executorId'):required(a.botId,'botId')
        if(isSub&&a.botId&&a.botId!==targetBotId)fail('小毛球只能访问自己的工作记忆，禁止跨 Bot 读取',403)
        const scopeProject=c.thread.projectId??null
        if(action==='list'||action==='search'){
          return {items:listBotMemories(c.db,targetBotId,{projectId:scopeProject,hasProjectFilter:true,query:a.query})}
        }
        if(!isSub)fail('主 Bot 仅可通过此工具读取小毛球工作记忆，写入由对应小毛球或所有者在界面完成',403)
        if(action==='save')return saveBotMemory(c.db,targetBotId,a,{projectId:scopeProject,sourceRef:c.current.id})
        if(action==='update')return updateBotMemory(c.db,targetBotId,required(a.id,'记忆 ID'),a,scopeProject)
        if(action==='forget')return forgetBotMemory(c.db,targetBotId,required(a.id,'记忆 ID'),a.expectedRevision,scopeProject)
        fail('不支持的工作记忆操作')
      }}),
  define('bot_message_send','向毛球或同一活跃项目小组内的成员 Bot 发送结构化协作消息（支持 assign/progress/question/reply/handoff/blocked/delivery/review/completed）。内部消息不能提升权限。',
    {recipientBotId:'string',kind:'string',body:'string',teamId:'string',taskId:'string',replyTo:'string',dedupKey:'string',refs:'array',wakeRecipient:'boolean'},['recipientBotId','kind','body'],{
      allowed:c=>c.actor==='user'||c.actor==='subbot'||c.actor==='system',
      execute:(c,a)=>{
        const sender=isSubbot(c)
          ? {id:required(c.principal?.executorId,'executorId'),kind:'subbot' as const}
          : {id:'main',kind:'main_bot' as const}
        return sendBotMessage(c.db,{
          ...a,
          projectId:c.thread.projectId??null,
          taskId:a.taskId??c.principal?.taskId??c.thread.taskId??null,
          runId:c.principal?.runId??null,
          teamId:a.teamId??c.principal?.teamId??null
        },sender,{onWakeSubbot:c.onWakeSubbot,causedBy:c.current.data?.botMessageId})
      }}),
  define('bot_messages_list','查询当前项目、小组或任务的 Bot 间协作通信与监督记录。',{teamId:'string',taskId:'string',limit:'integer'},[],{
    allowed:canShareScope,
    execute:(c,a)=>{
      if(a.teamId!==undefined){
        const team=getTeam(c.db,required(a.teamId,'小组 ID'))
        if(team.projectId!==scopeId(c)||(isSubbot(c)&&!team.members.some(m=>m.botId===c.principal?.executorId)))
          fail('小组不属于当前获准的范围',403)
      }
      if(a.taskId!==undefined)scopedTask(c,required(a.taskId,'任务 ID'))
      return {items:listBotMessages(c.db,{projectId:scopeId(c),teamId:a.teamId,taskId:a.taskId,botId:isSubbot(c)?c.principal?.executorId:undefined,limit:a.limit})}
    }}),
  define('supervision_overview','读取当前范围的监督总览。主聊在获准范围内可指定项目，所有者可明确请求全局。',{projectId:'string',global:'boolean'},[],{
    public:true,allowed:canShareScope,
    execute:(c,a)=>{
      const ownScope=scopeId(c)
      const projectId=a.projectId===undefined?ownScope:required(a.projectId,'项目 ID')
      if(a.global===true){
        if(a.projectId!==undefined||!directOwner(c)||c.model&&(!c.model.shareProject||!c.model.sharePersonal))
          fail('全局监督须由所有者在已授权的主聊执行',403)
        return supervisionOverview(c.db)
      }
      if(projectId!==ownScope&&(!directOwner(c)||ownScope!==null||c.model?.shareProject===false))
        fail('指定项目不属于当前获准的范围',403)
      if(projectId&&!one(c.db,'SELECT 1 FROM projects WHERE id=?',projectId))fail('项目不存在',404)
      return supervisionOverview(c.db,projectId,isSubbot(c)?c.principal?.executorId:undefined)
    }}),
  define('local_files_search','在授权可读目录中按文件名或正文检索文件。可选固定字符串或正则、行号和有限上下文。',{root:'integer',path:'string',query:'string',limit:'integer',mode:'string',regex:'boolean',context:'integer'},['root'],{
    file:'read',async:true,execute:(c,a)=>{
      const roots=effectiveRoots(c,'read')
      const root=roots[a.root]
      if(!root)fail('没有授权该资料目录',403)
      return localFilesSearch(allowedRoot(root,c.dir),a.path??'',a.query??'',a.limit??30,{
        mode:a.mode,regex:a.regex,context:a.context,signal:c.signal,dataDir:c.dir
      })
    }}),
  define('local_files_edit','在授权可写目录内对文本/数据文件进行原子局部替换（replace）、追加（append）或覆盖（overwrite）。',
    {root:'integer',path:'string',mode:'string',find:'string',replace:'string',body:'string',replaceAll:'boolean'},['root','path','mode'],{
      file:'write',confirm:true,execute:(c,a)=>{
        const roots=effectiveRoots(c,'write')
        const root=roots[a.root]
        if(!root)fail('没有授权该可写目录',403)
        return localFilesEdit(allowedRoot(root,c.dir),required(a.path,'path'),{
          mode:a.mode as any,find:a.find,replace:a.replace,body:a.body,replaceAll:a.replaceAll===true
        })
      }}),
  define('data_process','在进程内安全解析、筛选、排序、分组和汇总 CSV/TSV/JSON 结构化数据（支持直接传入 data 或从授权只读目录读取 root+path），无 shell 权限。',
    {format:'string',data:'string',root:'integer',path:'string',filter:'object',groupBy:'string',aggregate:'object',sortBy:'object',limit:'integer'},[],{
      public:true,allowed:c=>c.actor==='user'||c.actor==='subbot'||c.actor==='system',
      execute:(c,a)=>{
        let raw=typeof a.data==='string'?a.data:''
        let fmt=a.format as 'csv'|'tsv'|'json'|undefined
        if(!raw&&a.path!==undefined){
          const roots=effectiveRoots(c,'read')
          const root=roots[a.root??0]
          if(!root)fail('没有授权该资料目录',403)
          const loaded=localFiles(allowedRoot(root,c.dir),required(a.path,'path'),'read') as any
          raw=String(loaded?.text??'')
          if(!fmt){
            const lower=String(a.path).toLowerCase()
            fmt=lower.endsWith('.json')?'json':lower.endsWith('.tsv')?'tsv':'csv'
          }
        }
        return processStructuredData({...a,format:fmt??'csv',data:raw} as any)
      }}),
  define('document_read','读取获准的文档。可指定附件、交付物，或授权目录编号和相对路径。通过 offset 和 limit 分页。',
    {attachmentId:'string',deliverableId:'string',root:'integer',path:'string',offset:'integer',limit:'integer'},[],{
      allowed:canShareDocuments,async:true,
      execute:(c,a)=>readDocument(c.db,c.dir,a,{
        projectId:scopeId(c),botId:executorId(c),attachmentIds:c.attachmentIds,
        readRoots:effectiveRoots(c,'read'),signal:c.signal
      })}),
  define('document_convert','将获准的文档转换为指定格式的受控附件并校验产物。可指定附件、交付物，或授权目录编号和相对路径。',
    {attachmentId:'string',deliverableId:'string',root:'integer',path:'string',format:'string',title:'string'},['format'],{
      allowed:canShareDocuments,async:true,
      execute:(c,a)=>convertDocument(c.db,c.dir,a,{
        projectId:scopeId(c),botId:executorId(c),attachmentIds:c.attachmentIds,
        readRoots:effectiveRoots(c,'read'),taskId:c.principal?.taskId??c.thread.taskId??null,
        runId:c.principal?.runId??null,signal:c.signal
      })}),
  define('deliverable_create','生成真实并经过结构校验的交付文件（md/docx/pdf/xlsx），归档为受控附件并可选写入授权目录。',
    {format:'string',title:'string',filename:'string',content:'string',sheets:'array',sourceRefs:'array',taskId:'string',localPath:'string',writeRootIndex:'integer'},['format','title'],{
      allowed:c=>c.actor==='user'||c.actor==='subbot'||c.actor==='system',
      confirm:a=>Boolean(a.localPath),
      execute:(c,a)=>{
        if(a.taskId!==undefined){
          const task=scopedTask(c,required(a.taskId,'任务 ID'))
          if(c.principal?.runId&&task.id!==c.principal?.taskId)fail('交付物只能关联当前运行对应的任务',403)
        }
        return createDeliverable(c.db,c.dir,a,{
        botId:executorId(c),
        projectId:c.thread.projectId??null,
        taskId:a.taskId??c.principal?.taskId??c.thread.taskId??null,
        runId:c.principal?.runId??null,
        authorizedWriteRoots:effectiveRoots(c,'write')
      })}}),
  define('deliverable_update','基于版本校验更新已有交付物（支持 expectedVersion 乐观锁防止多 Bot 互相覆盖）。',
    {id:'string',expectedVersion:'integer',title:'string',filename:'string',content:'string',sheets:'array',sourceRefs:'array',localPath:'string',writeRootIndex:'integer',patches:'array',restoreVersion:'integer'},['id'],{
      allowed:canShareDocuments,
      confirm:a=>Boolean(a.localPath),
      execute:(c,a)=>{
        const item=scopedDelivery(c,required(a.id,'交付物 ID'))
        return updateDeliverable(c.db,c.dir,item.id,a,{
        botId:executorId(c),
        projectId:c.thread.projectId??null,
        authorizedWriteRoots:effectiveRoots(c,'write')
      })}}),
  define('deliverable_verify','重新从磁盘和附件读取交付物，校验哈希、格式结构及可读内容。',{id:'string'},['id'],{
    public:true,allowed:c=>canShareScope(c)&&c.model?.shareAttachments!==false,
    execute:(c,a)=>{
      const item=scopedDelivery(c,required(a.id,'交付物 ID'))
      return verifyDeliverableOnDisk(c.db,c.dir,item.id)
    }}),
  define('deliverable_list','列出当前范围或任务已生成的交付物及校验状态。',{taskId:'string',limit:'integer'},[],{
    public:true,allowed:c=>canShareScope(c)&&c.model?.shareAttachments!==false,
    execute:(c,a)=>{
      if(a.taskId!==undefined)scopedTask(c,required(a.taskId,'任务 ID'))
      return {items:listDeliverables(c.db,{projectId:scopeId(c),hasProjectFilter:true,taskId:a.taskId,
        botId:scopeId(c)===null&&isSubbot(c)?c.principal?.executorId:undefined,limit:a.limit})}
    }}),
]
function desktop(c:Core){
  if(!c.desktop)fail('此工作台没有桌面宿主',409)
  return c.desktop
}
function rememberHistorySource(c:Core,id:string,read:boolean){
  const source=getThread(c.db,id)
  const reset=one(c.db,'SELECT version FROM thread_context_resets WHERE threadId=?',source.id)
  c.historyVersions??=new Map()
  c.historyVersions.set(id,{contextRevision:Number(source.contextRevision??0),resetVersion:Number(reset?.version??0),
    state:source.state,read:read||c.historyVersions.get(id)?.read===true})
}
function botAllowed(c:Core,id:string){
  if(!c.allowedInstances.some(i=>i.id===id))fail('实例不在当前授权范围',403)
}
function workThread(c:Core,id:string){
  const thread=getThread(c.db,id)
  if(thread.instanceId==='main'||thread.projectId!==c.thread.projectId)fail('工作话题不在当前范围',403)
  botAllowed(c,thread.instanceId)
  return thread
}
function effectiveRoots(c:Core,kind:'read'|'write'):string[]{
  const p=chatPolicy(c.dir)
  const ownerRoots=kind==='write'?p.writeRoots:p.readRoots
  if(c.actor==='subbot'||c.principal?.executorKind==='subbot'){
    const perms=c.principal?.subbotPermissions
    if(!perms)return []
    const subRoots=kind==='write'?perms.writeRoots:perms.readRoots
    const ownerSet=new Set(ownerRoots)
    return subRoots.filter(r=>ownerSet.has(r))
  }
  return ownerRoots
}
function file(c:Core,a:any,operation:'list'|'read'|'write'|'open'|'archive'){
  const roots=effectiveRoots(c,operation==='write'?'write':'read'),root=roots[a.root]
  if(!root)fail('没有授权该资料目录',403)
  try{return localFiles(allowedRoot(root,c.dir),a.path??'',operation,a.body,Boolean(c.captureFileDigest&&operation==='read'))}
  catch(e){if((e as {status?:number}).status)throw e;fail('本机文件不可用、不可读取或同名文件已存在',409)}
}
function subbotLiveAuthorized(c:Core,strict=false):boolean{
  if(c.principal?.executorKind!=='subbot'||!c.principal.subbotPermissions)return false
  const row=one(c.db,'SELECT lifecycleState,revision,projectIdsJson,personalScope FROM subbots WHERE id=?',c.principal.executorId) as any
  if(!row||row.lifecycleState!=='active'){
    if(strict)fail('小毛球已暂停、归档或删除，已拒绝工具调用',403)
    return false
  }
  if(c.principal.subbotRevision!==undefined&&Number(row.revision)!==c.principal.subbotRevision){
    if(strict)fail('小毛球权限或配置已在途中变化，已立即拦截后续工具访问',409)
    return false
  }
  const projectId=scopeId(c)
  if(c.principal.projectId!==projectId||c.thread.instanceId!==undefined&&c.thread.instanceId!==c.principal.executorId){
    if(strict)fail('小毛球执行主体与话题范围不一致',403)
    return false
  }
  if(projectId===null){
    if(!row.personalScope){
      if(strict)fail('小毛球未获准在个人范围访问',403)
      return false
    }
  }else{
    let pids:string[]=[]
    try{pids=JSON.parse(String(row.projectIdsJson||'[]'))}catch{}
    if(!pids.includes(projectId)){
      if(strict)fail('小毛球未获准访问该项目',403)
      return false
    }
  }
  return true
}
function subbotEntryAuthorized(c:Core,entry:RegisteredTool<Core>):boolean{
  const perms=c.principal?.subbotPermissions
  if(!perms||forbiddenSubbotTools.has(entry.name))return false
  if(c.principal?.allowedToolsOverride&&!c.principal.allowedToolsOverride.has(entry.name))return false
  const pluginId=(entry as RegisteredTool<Core>&{pluginId?:string}).pluginId
  if(pluginId)return perms.allowedPlugins.includes(pluginId)
  return perms.allowedTools.includes(entry.name)
}
function enabled(c:Core,t:Tool,policy:Policy){
  const roots=t.file?effectiveRoots(c,t.file):null
  return (!t.group||policy[t.group])&&(!t.project||c.thread.projectId)&&(!t.creator||policy.pluginCreator&&c.actor==='user')&&
    (!c.model||!c.thread.projectId||c.model.shareProject||t.public)&&
    (!t.file||(!c.model||c.model.shareAttachments)&&(roots?.length??0)>0)&&
    (!c.model||c.thread.projectId||c.model.sharePersonal||Boolean(t.file)||t.public)&&t.allowed?.(c)!==false
}
const builtin=new Map<string,RegisteredTool<Core>>(tools.map(tool=>[tool.name,toolEntry({...tool,allowed:(c:Core)=>enabled(c,tool,chatPolicy(c.dir))})]))
const coordinationTools=new Set(['task_progress','task_communications','task_check_delivery','task_coordination_status','utility_calculate','utility_clock'])
const available=(c:Core,entry:RegisteredTool<Core>):boolean=>{
  if(isSubbot(c)){
    return subbotLiveAuthorized(c,false)&&subbotEntryAuthorized(c,entry)&&entry.allowed?.(c)!==false
  }
  return (c.actor==='user'||!!c.coordination&&coordinationTools.has(entry.name))&&entry.allowed?.(c)!==false
}
export function toolsFor(c:Core):ChatToolDefinition[]{
  return [...builtin.values(),...(c.plugins?.tools.values()??[])].filter(t=>available(c,t))
    .map(({name,description,parameters})=>({name,description,parameters}))
}
const coreDiscoveryToolNames=new Set([
  'tool_catalog_search','tool_schema_read','utility_clock','utility_calculate',
  'bot_memory_manage','project_spec_manage','bot_message_send','bot_messages_list',
  'task_list','task_progress','task_delegate','task_control','subbot_manage','team_manage',
  'supervision_overview','home_search','home_get','deliverable_create','deliverable_verify','document_read'
])
export function selectActiveTools(c:Core,maxDirect=28):ChatToolDefinition[]{
  const all=toolsFor(c)
  if(all.length<=maxDirect)return all
  const selected=all.filter(t=>coreDiscoveryToolNames.has(t.name)||c.discoveredTools?.has(t.name))
  for(const t of all){
    if(selected.length>=maxDirect)break
    if(!selected.some(x=>x.name===t.name))selected.push(t)
  }
  return selected
}
const subbotDirectGrantedTools=new Set([
  'local_files_write','local_files_edit','home_record_save','home_record_update',
  'home_collection_entries','task_delegate','task_control','deliverable_create','deliverable_update'
])
export function toolCall(c:Core,name:string,raw:string,pluginAuthorization?:{digest:string;trustCode:boolean;allowNetwork:boolean;pluginRevision?:number}){
  if(c.actor==='subbot'||c.principal?.executorKind==='subbot')subbotLiveAuthorized(c,true)
  const entry=builtin.get(name)??c.plugins?.tools.get(name)
  if(!entry||!available(c,entry))fail('当前未授权该工具或资料范围',403)
  const args=parseTool(entry,raw)
  if(projectRouteTools.has(name)&&args.projectId!=null){
    const projectId=required(args.projectId,'项目 ID')
    // A background turn may never upgrade its durable scope by routing through
    // a project.  User-initiated chat has no background scope and keeps its
    // existing routing behaviour.
    if(c.backgroundProjectId!==undefined&&projectId!==c.backgroundProjectId)
      fail('后台任务不能切换项目范围',403)
    // Repeating the current project keeps the existing execution principal and scope.
    if(c.actor!=='user'&&projectId!==scopeId(c)||c.model&&!c.model.shareProject||c.thread.projectId&&c.thread.projectId!==projectId)fail('当前模型或会话未获准路由到该项目',403)
    if(!one(c.db,'SELECT 1 FROM projects WHERE id=?',projectId))fail('路由项目不存在',404)
    if(!c.thread.projectId){
      let routed=routingBots(c.db,projectId,c.dir,c.plugins)
      if(c.backgroundAllowedInstanceIds)
        routed=routed.filter(instance=>c.backgroundAllowedInstanceIds!.has(String(instance.id)))
      c={...c,thread:{...c.thread,projectId},allowedInstances:routed,materials:[],attachmentIds:[]}
    }
  }
  let needsConfirmation=typeof entry.confirm==='function'?entry.confirm(args):entry.confirm===true
  // Pre-authorized Maoqiu subbot/team management skips per-call confirmation within bounds
  if(c.actor==='user'&&needsConfirmation&&(name==='subbot_manage'||name==='team_manage')){
    const act=name==='team_manage'?'team':String(args.action)
    if(['create','update','pause','resume','archive','restore','delete','team'].includes(act)){
      const auth=checkMainBotSubbotAuthorization(c.db,c.dir,act as any,{...args,projectId:args.projectId??c.thread.projectId})
      if(auth.preAuthorized)needsConfirmation=false
    }
  }
  let confirm=needsConfirmation&&!routineWrite(c,name,args)
  if(c.actor==='subbot'){
    if(confirm&&subbotDirectGrantedTools.has(name)){
      confirm=false
    }else if(confirm&&c.principal?.instructionOrigin!=='user_direct'){
      fail('这项操作超出小毛球自主授权范围，须由所有者或毛球明确确认',403)
    }
  }else if(c.actor==='system'&&c.principal?.executorKind==='subbot'){
    // Allow background system turns executed by a subbot to inspect confirm and apply their explicit allowlist without spoofing actor='user'.
  }else if(confirm&&c.actor!=='user'){
    fail('这项操作须由真实用户发起并确认',403)
  }
  const risk=(entry as RegisteredTool<Core>&{risk?:string}).risk
  const retrySafe=risk==='read'||!needsConfirmation&&!routineWrite(c,name,args)
  const authorizedPluginAction=name==='plugin_activate'||name==='plugin_switch'&&args.action==='rollback'
  if(pluginAuthorization&&(!authorizedPluginAction||pluginAuthorization.digest!==args.digest))
    fail('插件授权与待执行版本不匹配',409)
  return {confirm,async:entry.async===true,retrySafe,execute:()=>{
    c.signal?.throwIfAborted()
    if(isSubbot(c))subbotLiveAuthorized(c,true)
    if(!available(c,entry))fail('当前未授权该工具或资料范围',403)
    return entry.execute(c,pluginAuthorization
      ?{...args,trustCode:pluginAuthorization.trustCode,allowNetwork:pluginAuthorization.allowNetwork,
        expectedPluginRevision:pluginAuthorization.pluginRevision}:args)
  }}
}
function routineWrite(c:Core,name:string,args:Record<string,unknown>){
  if(c.actor!=='user')return false
  const policy=chatPolicy(c.dir)
  if(name==='task_delegate'&&policy.task&&args.coordination==='assist'&&!args.taskId&&!args.workThreadId&&
    (!args.handoffTargets||Array.isArray(args.handoffTargets)&&args.handoffTargets.length===0)&&
    canPreauthorizeFactCoordination(c.db,c.dir,c.thread.projectId??null,String(args.instanceId)))return true
  if(policy.routineRouting&&policy.task){
    if(name==='task_delegate'&&[undefined,'off','notify'].includes(args.coordination as any)&&!args.handoffTargets)return true
    if(name==='task_control'&&['message','steer'].includes(String(args.action)))return true
    if(name==='bot_native_import')return true
  }
  if(!policy.routineWrites)return false
  if(name==='home_record_save')return ['note','todo'].includes(String(args.type))&&!args.sourceId&&!args.refs
  if(name==='home_collection_entries')return args.action==='create'
  if(name!=='utility_daily')return false
  if(args.action==='create')return args.kind==='todo'
  return args.action==='complete'&&typeof args.id==='string'&&args.body===undefined&&args.dueAt===undefined&&
    !!one(c.db,"SELECT 1 FROM daily_items WHERE id=? AND projectId IS ? AND kind='todo' AND state='open'",args.id,c.thread.projectId)
}
