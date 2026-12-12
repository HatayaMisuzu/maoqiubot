import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstatSync,mkdirSync,readFileSync,rmSync } from 'node:fs'
import { basename,isAbsolute,join } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type {
  PluginCapability,PluginConditionChecker,PluginContext,PluginEmbeddingProvider,PluginEmittedEvent,
  PluginEvent,PluginEventAdapter,PluginManifest,PluginModule,PluginProvider,PluginRetriever,PluginSummarizer,ToolDefinition
} from '../../contracts/plugin.ts'
import type { Core } from '../chat/tools.ts'
import { readLocal,writeLocal } from '../chat/model-settings.ts'
import { fail,id,required } from '../db/primitives.ts'
import { declarativeTool } from './api-tool.ts'
import { fingerprint,packagePath,readText,relativePath,skillMetadata,tree,writeTree,zipTree } from './files.ts'
import { pluginManifest } from './manifest.ts'
import { mcpHost, type McpProfiles } from './mcp.ts'
import { toolEntry,validateSchema } from './registry.ts'
import type { RegisteredTool } from './registry.ts'
import { createPluginSandbox } from './sandbox-client.ts'
import { zipSync } from 'fflate'
import { assertControlledBackend,controlledBackendTools,invokeControlledBackend,type ControlledTool } from './controlled-backend.ts'

type Package={folder:string;digest:string;manifest:PluginManifest;source:string;projectId?:string}
export type PluginRuntimeState='disabled'|'stopped'|'starting'|'running'|'idle'|'error'
export type PluginBackgroundGrant={
  id:string;principalKind:'system'|'subbot'|'any';projectId:string|null;digest:string;
  tools:string[];autoApproveReads?:boolean;allowExternalCode?:boolean;grantedAt:string;expiresAt?:string
}
type CachedToolMeta={name:string;description:string;parameters:object;risk:'read'|'confirm';network?:'network.public'|'network.api'}
type CachedCatalog={
  digest:string;configHash:string;manifestVersion:string;
  tools:CachedToolMeta[];skills:string[];hasTest:boolean;
  keepResident:boolean;residentReason?:string;cachedAt:string
}
type Entry={
  current?:Package;pending?:Package;previous?:Package;enabled:boolean;explicitlyDisabled?:boolean;
  trusted?:string;config:Record<string,unknown>;
  catalogCache?:CachedCatalog;backgroundGrants?:PluginBackgroundGrant[];idleTimeoutMs?:number
}
type State={revision:number;entries:Record<string,Entry>;mcp?:McpProfiles}
type Skill=ReturnType<typeof skillMetadata>&{id:string;root:string;projectId?:string;source:string;version:string}
type Handler=(event:PluginEvent)=>void|Promise<void>
type RuntimeMetrics={
  startCount:number;invokeCount:number;failCount:number;
  lastInvokeAt:number|null;lastStartMs:number|null;lastDurationMs:number|null
}
type Live={manifest:PluginManifest;tools:Map<string,RegisteredTool<Core>>;skills:Map<string,Skill>;
  providers:Map<string,PluginProvider>;
  summarizers:Map<string,PluginSummarizer>;
  embeddingProviders:Map<string,PluginEmbeddingProvider>;
  retrievers:Map<string,PluginRetriever>;
  conditionCheckers:Map<string,PluginConditionChecker>;
  eventAdapters:Map<string,PluginEventAdapter>;
  handlers:Map<PluginEvent['type'],Set<Handler>>;projectId:string|null;stop?:()=>void|Promise<void>;
  test?:PluginModule['test'];calls:number;acceptingCalls:boolean;
  hasWorker:boolean;keepResident:boolean;residentReason?:string;
  toolMetas:CachedToolMeta[];skillRels:string[];lastActivityAt:number}
type Dormant={manifest:PluginManifest;pkg:Package;tools:Map<string,RegisteredTool<Core>>;skills:Map<string,Skill>;
  projectId:string|null;cache:CachedCatalog}
const stateFile='plugins.json'
const identifier=/^[a-z][a-z0-9-]{0,39}$/
const exportedName=/^[a-z][a-z0-9_]{0,31}$/
const uuid=/^[a-f0-9-]{36}$/
const checkSyntax=promisify(execFile)
const bundled={web:fileURLToPath(new URL('../../plugins/web/',import.meta.url))}
const network=new Set<PluginCapability>(['network.public','network.api'])
const residentCapabilities=new Set<PluginCapability>(['events','event_adapters','providers','summarizers','embeddings','retrievers','condition_checkers'])
const hashConfig=(cfg:Record<string,unknown>)=>createHash('sha256').update(JSON.stringify(cfg??{})).digest('hex').slice(0,16)

async function lifecycle<T>(work:()=>T|Promise<T>){
  let timer:ReturnType<typeof setTimeout>|undefined
  try{
    return await Promise.race([Promise.resolve().then(work),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error('插件生命周期超时')),5000)
    })])
  }finally{clearTimeout(timer)}
}

function explain(error:unknown){
  if((error as {status?:number}).status)return (error as Error).message
  return '扩展加载或校验失败，请检查入口文件、依赖和宿主版本'
}
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)

export function pluginHost(dir:string,options?:{testOrigin?:string;idleTimeoutMs?:number;maxExternalPlugins?:number}){
  const root=join(dir,'plugins','packages'),safe=process.env.MAOQIU_SAFE_PLUGINS==='1'
  const defaultIdleTimeoutMs=Math.max(100,options?.idleTimeoutMs??5*60_000)
  const maxExternalPlugins=Math.max(60,options?.maxExternalPlugins??250)
  mkdirSync(root,{recursive:true,mode:0o700})
  let state:State, configurationError:string|undefined
  try{
    state=readLocal<State>(dir,stateFile,{revision:0,entries:{}})
    if(!object(state.entries)||!Number.isSafeInteger(state.revision)||Object.values(state.entries).some(item=>!object(item)||!object(item.config))||
      state.mcp!==undefined&&(!object(state.mcp)||Object.values(state.mcp).some(item=>!object(item)||!Array.isArray(item.tools))))
      throw Error('invalid state')
  }
  catch{state={revision:0,entries:{}};configurationError='插件安装配置无法读取，已跳过加载'}
  const active=new Map<string,Live>(),dormant=new Map<string,Dormant>(),starting=new Map<string,Promise<Live>>(),errors=new Map<string,string>(),restart=new Set<string>()
  const replacing=new Set<string>()
  const metricsMap=new Map<string,RuntimeMetrics>()
  let closed=false
  const metricFor=(name:string):RuntimeMetrics=>{
    let m=metricsMap.get(name)
    if(!m){m={startCount:0,invokeCount:0,failCount:0,lastInvokeAt:null,lastStartMs:null,lastDurationMs:null};metricsMap.set(name,m)}
    return m
  }
  const adapterListeners=new Set<(source:string,event:PluginEmittedEvent)=>void>()
  const builtin=new Map<string,Package>()
  for(const [name,path] of Object.entries(bundled)){
    try{
      const manifest=pluginManifest(path)
      builtin.set(name,{folder:name,digest:fingerprint(tree(path)),source:'bundled',manifest})
    }catch(error){errors.set(name,explain(error))}
  }
  const registeredTools=new Map<string,RegisteredTool<Core>>()
  const packageRoot=(pkg:Package)=>{
    if(pkg.source==='bundled'&&Object.hasOwn(bundled,pkg.folder))return bundled[pkg.folder as keyof typeof bundled]
    if(!uuid.test(pkg.folder))fail('插件安装目录无效')
    return packagePath(root,pkg.folder)
  }
  // Only live, approved host modules contribute routes, chat tools and workers.
  // Rebuild with the tool catalogue on activation, replacement, sleep and close.
  const features = new Set<import('../../contracts/plugin.ts').WorkbenchFeature>()
  function snapshot(){
    features.clear()
    for (const [name, live] of active) {
      const item=entry(name), feature=item.current?.manifest.hostFeature
      if(feature && name===feature && live.acceptingCalls && item.enabled && item.current?.projectId==null) features.add(feature)
    }
    registeredTools.clear()
    for(const item of dormant.values())for(const [name,tool] of item.tools)registeredTools.set(name,tool)
    for(const item of active.values())for(const [name,tool] of item.tools)registeredTools.set(name,tool)
    for(const [name,tool] of mcp.tools)registeredTools.set(name,tool)
  }
  const mcp=mcpHost(()=>state.mcp??{},mcp=>{
    if(configurationError)fail(configurationError,409)
    const next={...state,mcp,revision:state.revision+1}
    writeLocal(dir,stateFile,next)
    state=next
  },snapshot,safe,{...options,dataDir:dir,idleTimeoutMs:defaultIdleTimeoutMs,getWebProxy:()=>{
    const config=entry('web').config
    return {proxy:config?.proxy==='direct'?'direct':'environment',proxyUrl:typeof config?.proxyUrl==='string'?config.proxyUrl:undefined}
  }})
  function save(name:string,value:Entry|undefined,changed=false){
    if(configurationError)fail(configurationError,409)
    const entries={...state.entries}
    if(value)entries[name]=value;else delete entries[name]
    const next={...state,entries,revision:state.revision+(changed?1:0)}
    writeLocal(dir,stateFile,next)
    state=next
  }
  function entry(name:string):Entry{
    const saved=Object.hasOwn(state.entries,name)?state.entries[name]:undefined
    const current=builtin.get(name)
    if(!saved){
      // Trusted built-in web plugin defaults to enabled on fresh installs (user explicit disable is persisted and respected).
      return {current,enabled:name==='web'&&Boolean(current),config:{}}
    }
    if(saved.current?.source==='bundled'||(name==='web'&&current&&!saved.current)){
      const effectiveEnabled=name==='web'&&saved.enabled===false&&saved.explicitlyDisabled!==true&&Object.keys(saved.config??{}).length===0
        ?true:saved.enabled
      return {...saved,current:current??saved.current,enabled:effectiveEnabled}
    }
    return saved
  }
  function hasValidBackgroundGrant(item:Entry,pkg:Package,toolName:string,c:Core,write=false):PluginBackgroundGrant|null{
    const grants=item.backgroundGrants
    if(!Array.isArray(grants)||!grants.length)return null
    const nowMs=Date.now()
    const projectId=c.thread.projectId??null
    for(const grant of grants){
      if(grant.digest!==pkg.digest)continue
      if(grant.expiresAt&&!(Date.parse(grant.expiresAt)>nowMs))continue
      if((write||grant.projectId!==null)&&grant.projectId!==projectId)continue
      if(!grant.tools.includes(toolName))continue
      if((pkg.manifest.entry||pkg.manifest.controlledBackend)&&pkg.source!=='bundled'&&grant.allowExternalCode!==true)continue
      if(c.actor==='system'&&(grant.principalKind==='system'||grant.principalKind==='any')){
        if(c.principal?.allowedToolsOverride&&!c.principal.allowedToolsOverride.has(toolName))continue
        return grant
      }
      if(c.actor==='subbot'&&(grant.principalKind==='subbot'||grant.principalKind==='any')){
        if(c.principal?.subbotPermissions?.allowedPlugins.includes(pkg.manifest.id))return grant
      }
    }
    return null
  }
  function isControlledRoutineWrite(manifest:PluginManifest,toolName:string){
    return manifest.controlledBackend===true&&controlledBackendTools(manifest.id).some(tool=>
      tool.name===toolName&&tool.risk==='confirm'&&tool.file==='write'&&tool.routine===true&&!tool.network)
  }
  function toolAllowedForContext(pkg:Package,manifest:PluginManifest,toolName:string,toolRisk:'read'|'confirm',toolNet:'network.public'|'network.api'|undefined,c:Core):boolean{
    const liveItem=entry(manifest.id)
    if(!liveItem.enabled||liveItem.current?.digest!==pkg.digest)return false
    if(c.actor==='subbot'){
      const grants=c.principal?.subbotPermissions
      if(!grants?.allowedPlugins.includes(manifest.id))return false
      if(toolNet&&(!grants.allowExternalShare||!c.model||!(c.thread.projectId?c.model.shareProject:c.model.sharePersonal)))return false
    }else if(c.actor==='system'){
      const bgWeb=c.principal?.backgroundAuth?.webSearch
      const isBundledWeb=pkg.source==='bundled'&&manifest.id==='web'
      if(isBundledWeb&&bgWeb?.enabled){
        if(c.principal?.executorKind==='subbot'){
          const grants=c.principal.subbotPermissions
          if(!grants?.allowedPlugins.includes('web')||!grants.allowExternalShare)return false
        }
      }else{
        const write=toolRisk==='confirm'
        const localName=toolName.slice(manifest.id.length+2)
        if(write&&(toolNet||!isControlledRoutineWrite(manifest,localName)))return false
        const bgGrant=hasValidBackgroundGrant(liveItem,pkg,toolName,c,write)
        if(!bgGrant||!c.principal?.backgroundAuth)return false
        if(!write&&bgGrant.autoApproveReads!==true)return false
        const permissions=c.principal.subbotPermissions
        if(c.principal.executorKind==='subbot'&&!permissions?.allowedPlugins.includes(manifest.id))return false
        if(toolNet&&(manifest.entry||!c.model||!(c.thread.projectId?c.model.shareProject:c.model.sharePersonal)||
          (c.principal.executorKind==='subbot'&&!permissions?.allowExternalShare)))return false
      }
    }else if(c.actor!=='user')return false
    return (!pkg.projectId||pkg.projectId===c.thread.projectId)&&
      (!c.model||toolNet==='network.public'||(c.thread.projectId?c.model.shareProject:c.model.sharePersonal))
  }
  function verifyPackage(pkg:Package){
    const path=packageRoot(pkg)
    if(fingerprint(tree(path))!==pkg.digest)fail('包内容已经改变，请重新导入并审查',409)
    return {path,manifest:pluginManifest(path)}
  }
  function residentInfo(manifest:PluginManifest,live?:Live):{keepResident:boolean;reason?:string}{
    const cap=manifest.capabilities.find(c=>residentCapabilities.has(c))
    if(cap)return {keepResident:true,reason:`声明常驻能力：${cap}`}
    if(live){
      if(live.handlers.size)return {keepResident:true,reason:'已注册事件监听器'}
      if(live.eventAdapters.size)return {keepResident:true,reason:'已注册事件适配器'}
      if(live.providers.size)return {keepResident:true,reason:'已注册模型提供方'}
      if(live.summarizers.size||live.embeddingProviders.size||live.retrievers.size||live.conditionCheckers.size){
        return {keepResident:true,reason:'已注册后台扩展服务'}
      }
    }
    return {keepResident:false}
  }
  function buildCatalogCache(pkg:Package,item:Entry,live:Live):CachedCatalog{
    const res=residentInfo(pkg.manifest,live)
    return {
      digest:pkg.digest,
      configHash:hashConfig(item.config),
      manifestVersion:pkg.manifest.version,
      tools:live.toolMetas,
      skills:live.skillRels,
      hasTest:typeof live.test==='function',
      keepResident:res.keepResident,
      ...(res.reason?{residentReason:res.reason}:{}),
      cachedAt:new Date().toISOString()
    }
  }
  function buildDormant(pkg:Package,cache:CachedCatalog):Dormant{
    const path=packageRoot(pkg)
    const manifest=pkg.manifest
    const namespace=manifest.id.replaceAll('-','_')+'__'
    const tools=new Map<string,RegisteredTool<Core>>()
    const skills=new Map<string,Skill>()
    for(const rel of cache.skills){
      try{
        const sRoot=packagePath(path,rel)
        const meta=skillMetadata(readText(sRoot,'SKILL.md',128000),rel)
        const sid=manifest.id+'/'+meta.name
        skills.set(sid,{...meta,id:sid,root:sRoot,projectId:pkg.projectId,source:pkg.source,version:manifest.version})
      }catch{}
    }
    for(const t of cache.tools){
      const fullName=namespace+t.name
      tools.set(fullName,Object.assign(toolEntry<Core>({
        name:fullName,
        description:t.description,
        parameters:t.parameters,
        async:true,
        controlledRoutineWrite:manifest.controlledBackend===true&&controlledBackendTools(manifest.id).some(tool=>tool.name===t.name&&tool.routine===true),
        confirm:t.risk==='confirm',
        allowed:c=>toolAllowedForContext(pkg,manifest,fullName,t.risk,t.network,c),
        execute:async(c,args)=>{
          const live=await ensureLive(manifest.id)
          const realTool=live.tools.get(fullName)
          if(!realTool||JSON.stringify(realTool.parameters)!==JSON.stringify(t.parameters)){
            fail('插件激活后工具定义与缓存不一致，目录已刷新，请重新读取 Schema 后调用',409)
          }
          if(!realTool.allowed?.(c))fail('当前未授权该工具或资料范围',403)
          return await realTool.execute(c,args)
        }
      }),{pluginId:manifest.id,risk:t.risk,lazy:true}))
    }
    return {manifest,pkg,tools,skills,projectId:pkg.projectId??null,cache}
  }
  async function ensureLive(name:string):Promise<Live>{
    if(replacing.has(name))fail('插件正在更新，请稍后重试',409)
    const existing=active.get(name)
    if(existing&&existing.acceptingCalls)return existing
    const inflight=starting.get(name)
    if(inflight)return inflight
    const task=(async()=>{
      const item=entry(name)
      if(!item.enabled||!item.current)fail('插件未启用或未安装',409)
      const pkg=item.current.source==='bundled'?builtin.get(name):item.current
      if(!pkg)fail('随应用安装的插件缺失',409)
      for(const dep of pkg.manifest.requires??[]){
        await ensureLive(dep)
      }
      const started=Date.now()
      const live=await prepare(pkg,item)
      const m=metricFor(name)
      m.startCount++
      m.lastStartMs=Date.now()-started
      if(entry(name).enabled&&entry(name).current?.digest===pkg.digest){
        dormant.delete(name)
        active.set(name,live)
        errors.delete(name)
        const nextCache=buildCatalogCache(pkg,item,live)
        if(pkg.source!=='bundled'&&JSON.stringify(item.catalogCache?.tools??null)!==JSON.stringify(nextCache.tools)){
          try{save(name,{...item,catalogCache:nextCache},false)}catch{}
        }
        snapshot()
        return live
      }
      try{await lifecycle(()=>live.stop?.())}catch{}
      fail('插件状态在启动期间发生变化，请重试',409)
    })()
    starting.set(name,task)
    try{return await task}finally{starting.delete(name)}
  }
  async function prepare(pkg:Package,item:Entry):Promise<Live>{
    const {path,manifest}=verifyPackage(pkg)
    if(pkg.source!=='bundled'&&safe)fail('安全模式暂停外部扩展',409)
    if((manifest.entry||manifest.controlledBackend)&&pkg.source!=='bundled'&&item.trusted!==pkg.digest)fail('此版本的本机代码需要所有者信任',403)
    for(const dependency of manifest.requires??[]){
      if(!active.has(dependency))fail('缺少已启用的插件依赖：'+dependency,409)
      if(dependsOn(dependency,manifest.id))fail('插件依赖形成循环',409)
    }
    if(manifest.configSchema&&!validateSchema(manifest.configSchema)(item.config))fail('插件配置不符合清单')
    const live:Live={manifest,tools:new Map(),skills:new Map(),providers:new Map(),summarizers:new Map(),
      embeddingProviders:new Map(),retrievers:new Map(),conditionCheckers:new Map(),eventAdapters:new Map(),
      handlers:new Map(),projectId:pkg.projectId??null,calls:0,acceptingCalls:true,
      hasWorker:Boolean(manifest.entry&&pkg.source!=='bundled'),keepResident:false,toolMetas:[],skillRels:[],lastActivityAt:Date.now()}
    const withLiveCall=async<T>(work:()=>T|Promise<T>):Promise<T>=>{
      if(!live.acceptingCalls)fail('插件正在更新，请稍后重试',409)
      live.calls++
      live.lastActivityAt=Date.now()
      const m=metricFor(manifest.id)
      m.invokeCount++
      m.lastInvokeAt=live.lastActivityAt
      const started=Date.now()
      try{
        const out=await work()
        m.lastDurationMs=Date.now()-started
        live.lastActivityAt=Date.now()
        return out
      }catch(err){
        m.failCount++
        m.lastDurationMs=Date.now()-started
        throw err
      }finally{live.calls--}
    }
    const namespace=manifest.id.replaceAll('-','_')+'__'
    const backendAbort=new AbortController()
    const nativeTools=new Map<string,ControlledTool>()
    const permitted=(cap:PluginCapability)=>{
      if(!manifest.capabilities.includes(cap))fail('插件未声明能力：'+cap,403)
    }
    const globalContribution=(cap:PluginCapability)=>{
      permitted(cap)
      // These contracts have no project scope at their invocation boundary.
      // Match providers: project packages must not enter a global registry.
      if(pkg.projectId)fail('项目范围插件不能注册全局扩展能力：'+cap,403)
    }
    let accepting=true
    const add=<T>(map:Map<string,T>,name:string,value:T)=>{
      if(!accepting||map.has(name))fail('插件注册重复名称或已退出激活阶段')
      map.set(name,value)
      return ()=>{map.delete(name);if(active.get(manifest.id)===live)snapshot()}
    }
    const context:PluginContext={
      config:Object.freeze(structuredClone(item.config)),
      dataDir:join(dir,'plugins','data',manifest.id),
      registerTool(tool:ToolDefinition){
        permitted('tools')
        if(!exportedName.test(tool.name)||!['read','confirm'].includes(tool.risk))fail('插件工具名称或风险级别无效')
        if(tool.network){if(!network.has(tool.network))fail('插件工具网络能力无效');permitted(tool.network)}
        const name=namespace+tool.name
        if(name.length>64||registeredTools.has(name)&&!active.get(manifest.id)?.tools.has(name)&&!dormant.get(manifest.id)?.tools.has(name))fail('插件工具名称过长或冲突')
        live.toolMetas.push({name:tool.name,description:tool.description,parameters:tool.parameters,risk:tool.risk,...(tool.network?{network:tool.network}:{})})
        return add(live.tools,name,Object.assign(toolEntry<Core>({name,description:tool.description,parameters:tool.parameters,async:true,
          controlledRoutineWrite:nativeTools.get(tool.name)?.routine===true,
          confirm:tool.risk==='confirm',
          allowed:c=>toolAllowedForContext(pkg,manifest,name,tool.risk,tool.network,c),
          execute:async(c,args)=>withLiveCall(()=>nativeTools.has(tool.name)?invokeControlledBackend(nativeTools.get(tool.name)!,{
            core:c,packageRoot:path,config:context.config,pluginId:manifest.id,
            signal:AbortSignal.any([c.signal,backendAbort.signal]),
            assertAuthorized:()=>{
              if(!live.acceptingCalls||!toolAllowedForContext(pkg,manifest,name,tool.risk,tool.network,c))fail('插件或当前主体授权已撤销',403)
              verifyPackage(pkg)
            }
          },args):tool.execute(args,{actor:c.actor,executorId:c.principal?.executorId??(c.actor==='user'?'main':c.actor),
            threadId:c.thread.id,messageId:c.current.id,projectId:c.thread.projectId,
            taskId:c.coordination?.taskId??c.thread.taskId??undefined,runId:c.coordination?.runId,
            signal:c.signal,maxResultBytes:7500,requestText:c.current.text,authorizedDestinations:[...(c.webDestinations??[])],
            ...(c.actor==='system'&&c.principal?.backgroundAuth?.webSearch?.enabled?{backgroundWebAuth:{
              enabled:true,
              sourceKind:c.principal.backgroundAuth.sourceKind,
              sourceId:c.principal.backgroundAuth.sourceId,
              topic:c.principal.backgroundAuth.webSearch.topic,
              allowedDomains:c.principal.backgroundAuth.webSearch.allowedDomains,
              seedUrls:c.principal.backgroundAuth.webSearch.seedUrls
            }}:{})}))}),{pluginId:manifest.id,risk:tool.risk}))
      },
      registerProvider(provider){
        permitted('providers')
        if(pkg.projectId||!exportedName.test(provider.id)||typeof provider.generate!=='function')fail('插件模型提供方配置无效')
        const name='plugin:'+namespace+provider.id
        return add(live.providers,name,{...provider,id:name,generate:request=>withLiveCall(()=>provider.generate(request))})
      },
      registerSkill({path:rel}){
        permitted('skills')
        const root=packagePath(path,rel)
        const meta=skillMetadata(readText(root,'SKILL.md',128000),rel)
        const name=manifest.id+'/'+meta.name
        live.skillRels.push(rel)
        return add(live.skills,name,{...meta,id:name,root,projectId:pkg.projectId,source:pkg.source,version:manifest.version})
      },
      on(type,handler){
        globalContribution('events')
        if(!accepting||!['tool.finished','task.communication','task.delivery'].includes(type))fail('该事件不可订阅')
        const handlers=live.handlers.get(type)??new Set<Handler>()
        const guarded:Handler=event=>live.acceptingCalls?withLiveCall(()=>handler(event)):undefined
        handlers.add(guarded);live.handlers.set(type,handlers)
        return ()=>{handlers.delete(guarded)}
      },
      registerSummarizer(summarizer:PluginSummarizer){
        globalContribution('summarizers')
        if(!exportedName.test(summarizer.id)||typeof summarizer.summarize!=='function')fail('插件摘要器配置无效')
        const name='plugin:'+namespace+summarizer.id
        return add(live.summarizers,name,{...summarizer,id:name,summarize:input=>withLiveCall(()=>summarizer.summarize(input))})
      },
      registerEmbeddingProvider(provider:PluginEmbeddingProvider){
        globalContribution('embeddings')
        if(!exportedName.test(provider.id)||typeof provider.embed!=='function'||typeof provider.model!=='string'||!provider.model.trim())
          fail('插件 Embedding 提供方配置无效')
        const name='plugin:'+namespace+provider.id
        return add(live.embeddingProviders,name,{...provider,id:name,embed:input=>withLiveCall(()=>provider.embed(input))})
      },
      registerRetriever(retriever:PluginRetriever){
        permitted('retrievers')
        if(!exportedName.test(retriever.id)||typeof retriever.retrieve!=='function')fail('插件检索扩展配置无效')
        const name='plugin:'+namespace+retriever.id
        return add(live.retrievers,name,{...retriever,id:name,retrieve:input=>{
          // Re-check the scope at invocation time as well as when the host
          // enumerates retrievers. A retained wrapper must not forward a
          // different project's query after its original scope was selected.
          if(live.projectId!==null&&input.projectId!==live.projectId)
            fail('项目范围插件不能检索其他项目或个人范围',403)
          return withLiveCall(()=>retriever.retrieve(input))
        }})
      },
      registerConditionChecker(checker:PluginConditionChecker){
        globalContribution('condition_checkers')
        if(!exportedName.test(checker.id)||typeof checker.check!=='function')fail('插件条件检查器配置无效')
        const name='plugin:'+namespace+checker.id
        return add(live.conditionCheckers,name,{...checker,id:name,check:input=>withLiveCall(()=>checker.check(input))})
      },
      registerEventAdapter(adapter:PluginEventAdapter){
        globalContribution('event_adapters')
        if(!exportedName.test(adapter.id)||!Array.isArray(adapter.eventTypes)||!adapter.eventTypes.length)fail('插件事件适配器配置无效')
        const name='plugin:'+namespace+adapter.id
        const allowedTypes=new Set(adapter.eventTypes.filter(t=>typeof t==='string'&&t.length>0&&t.length<=80))
        const wrapped:PluginEventAdapter={...adapter,id:name,eventTypes:[...allowedTypes]}
        const dispose=add(live.eventAdapters,name,wrapped)
        if(typeof adapter.start==='function'){
          const emit=(event:PluginEmittedEvent)=>{
            if(!live.acceptingCalls||!event||typeof event.type!=='string'||typeof event.eventId!=='string')return
            if(!allowedTypes.has(event.type))return
            const sanitized:PluginEmittedEvent={
              type:event.type,eventId:event.eventId.slice(0,160),
              projectId:typeof event.projectId==='string'?event.projectId:null,
              taskId:typeof event.taskId==='string'?event.taskId:null,
              summary:typeof event.summary==='string'?event.summary.slice(0,600):undefined,
              data:event.data&&typeof event.data==='object'&&!Array.isArray(event.data)?structuredClone(event.data):undefined
            }
            for(const listener of adapterListeners){
              try{listener(name,Object.freeze(sanitized))}catch{}
            }
          }
          void Promise.resolve().then(()=>adapter.start!(emit)).catch(()=>errors.set(manifest.id,'插件事件适配器启动失败'))
        }
        return ()=>{
          dispose()
          if(typeof adapter.stop==='function')void Promise.resolve().then(()=>adapter.stop!()).catch(()=>{})
        }
      }
    }
    try{
      for(const rel of manifest.skills??[])context.registerSkill({path:rel})
      for(const tool of manifest.httpTools??[])context.registerTool(declarativeTool(tool))
      if(manifest.controlledBackend){
        assertControlledBackend(manifest.id,path)
        for(const tool of controlledBackendTools(manifest.id)){
          nativeTools.set(tool.name,tool)
          context.registerTool({...tool,execute:()=>{throw Error('受控工具不能脱离宿主上下文执行')}})
        }
      }
      if(manifest.entry){
        mkdirSync(context.dataDir,{recursive:true,mode:0o700})
        const entryPath=packagePath(path,manifest.entry!)
        if(pkg.source==='bundled'){
          const mod=await lifecycle(()=>import(pathToFileURL(entryPath).href)) as PluginModule
          if(typeof mod.activate!=='function')fail('插件代码缺少 activate()')
          live.stop=mod.deactivate
          if(mod.test){
            const test=mod.test
            live.test=(config,input,signal)=>withLiveCall(()=>test(config,input,signal))
          }
          await lifecycle(()=>mod.activate(context))
        }else{
          const sandbox=createPluginSandbox()
          live.stop=()=>sandbox.stop()
          const {registrations,hasTest}=await lifecycle(()=>sandbox.activate({entryPath,config:item.config,dataDir:context.dataDir}))
          const disposers=new Map<string,()=>void>()
          const adapterEmitters=new Map<string,(event:PluginEmittedEvent)=>void>()
          let hasStartableAdapters=false
          for(const reg of registrations){
            let dispose:(()=>void)|undefined
            switch(reg.kind){
              case 'tool':{
                if(!reg.hasExecute)fail('插件工具缺少执行函数')
                dispose=context.registerTool({
                  name:reg.name,description:reg.description,parameters:reg.parameters,risk:reg.risk,network:reg.network,
                  execute:(args,toolCtx)=>{
                    const {signal,...rest}=toolCtx
                    return sandbox.invoke('tool',reg.key,{args,ctx:rest},signal)
                  }
                })
                break
              }
              case 'provider':{
                if(!reg.hasGenerate)fail('插件模型提供方配置无效')
                dispose=context.registerProvider({
                  id:reg.id,name:reg.name,
                  generate:input=>{
                    const {signal,...rest}=input
                    return sandbox.invoke('provider',reg.key,rest,signal)
                  }
                })
                break
              }
              case 'skill':{
                dispose=context.registerSkill({path:reg.path})
                break
              }
              case 'event':{
                dispose=context.on(reg.eventType,event=>{sandbox.publishEvent(reg.key,event)})
                break
              }
              case 'summarizer':{
                if(!reg.hasSummarize)fail('插件摘要器配置无效')
                dispose=context.registerSummarizer!({
                  id:reg.id,name:reg.name,
                  summarize:input=>{
                    const {signal,...rest}=input
                    return sandbox.invoke('summarizer',reg.key,rest,signal)
                  }
                })
                break
              }
              case 'embedding':{
                if(!reg.hasEmbed)fail('插件 Embedding 提供方配置无效')
                dispose=context.registerEmbeddingProvider!({
                  id:reg.id,name:reg.name,model:reg.model,version:reg.version,
                  embed:input=>{
                    const {signal,...rest}=input
                    return sandbox.invoke('embedding',reg.key,rest,signal)
                  }
                })
                break
              }
              case 'retriever':{
                if(!reg.hasRetrieve)fail('插件检索扩展配置无效')
                dispose=context.registerRetriever!({
                  id:reg.id,name:reg.name,
                  retrieve:input=>{
                    const {signal,...rest}=input
                    return sandbox.invoke('retriever',reg.key,rest,signal)
                  }
                })
                break
              }
              case 'checker':{
                if(!reg.hasCheck)fail('插件条件检查器配置无效')
                dispose=context.registerConditionChecker!({
                  id:reg.id,name:reg.name,description:reg.description,
                  check:input=>{
                    const {signal,...rest}=input
                    return sandbox.invoke('checker',reg.key,rest,signal)
                  }
                })
                break
              }
              case 'adapter':{
                if(reg.hasStart)hasStartableAdapters=true
                dispose=context.registerEventAdapter!({
                  id:reg.id,name:reg.name,eventTypes:reg.eventTypes,
                  start:reg.hasStart?(emit=>{adapterEmitters.set(reg.key,emit)}):undefined
                })
                break
              }
            }
            if(dispose)disposers.set(`${reg.kind}:${reg.key}`,dispose)
          }
          sandbox.onAdapterEvent((key,event)=>{
            if(active.get(manifest.id)!==live)return
            adapterEmitters.get(key)?.(event)
          })
          sandbox.onDispose((kind,key)=>{
            if(active.get(manifest.id)!==live)return
            disposers.get(`${kind}:${key}`)?.()
          })
          sandbox.onError(message=>{
            if(active.get(manifest.id)!==live)return
            errors.set(manifest.id,message)
          })
          sandbox.onExit(info=>{
            if(info.expected||active.get(manifest.id)!==live)return
            live.acceptingCalls=false
            active.delete(manifest.id)
            errors.set(manifest.id,info.reason)
            snapshot()
          })
          if(hasStartableAdapters){
            // Wait one microtask so registerEventAdapter's async start() populates adapterEmitters.
            await Promise.resolve()
            await lifecycle(()=>sandbox.startAdapters())
          }
          if(hasTest){
            live.test=(config,input,signal)=>withLiveCall(()=>sandbox.invoke('test','test',{config,input},signal))
          }
        }
      }
      const res=residentInfo(manifest,live)
      live.keepResident=res.keepResident
      live.residentReason=res.reason
      return live
    }catch(e){
      try{await lifecycle(()=>live.stop?.())}catch{if(manifest.entry&&pkg.source!=='bundled')restart.add(manifest.id)}
      throw e
    }
    finally{
      accepting=false
      const stop=live.stop
      live.stop=async()=>{
        backendAbort.abort()
        await stop?.()
        const deadline=Date.now()+3500
        while(live.calls>0&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20))
        if(live.calls>0)fail('受控调用尚未确认退出，请核对运行状态',409)
      }
    }
  }
  function dependsOn(name:string,target:string,seen=new Set<string>()):boolean{
    if(name===target)return true
    if(seen.has(name))return false
    seen.add(name)
    const reqs=active.get(name)?.manifest.requires??dormant.get(name)?.manifest.requires??[]
    return reqs.some(d=>dependsOn(d,target,seen))
  }
  async function hibernatePlugin(name:string){
    if(replacing.has(name))return false
    const live=active.get(name)
    if(!live||!live.hasWorker||live.keepResident||live.calls>0)return false
    if([...active.keys()].some(other=>other!==name&&dependsOn(other,name)))return false
    const item=entry(name)
    if(!item.enabled||!item.current)return false
    const cache=buildCatalogCache(item.current,item,live)
    if(cache.keepResident)return false
    live.acceptingCalls=false
    if(live.calls>0){live.acceptingCalls=true;return false}
    active.delete(name)
    dormant.set(name,buildDormant(item.current,cache))
    snapshot()
    try{await lifecycle(()=>live.stop?.())}catch{restart.add(name)}
    return true
  }
  const idleSweep=setInterval(()=>{
    if(closed)return
    const nowMs=Date.now()
    for(const [name,live] of [...active.entries()]){
      if(!live.hasWorker||live.keepResident||live.calls>0)continue
      const item=entry(name)
      const limit=Math.max(100,item.idleTimeoutMs??defaultIdleTimeoutMs)
      if(nowMs-live.lastActivityAt>=limit){
        void hibernatePlugin(name).catch(()=>{})
      }
    }
  },Math.min(30_000,Math.max(80,Math.floor(defaultIdleTimeoutMs/2))))
  idleSweep.unref()
  async function replace(name:string,item:Entry,prepareNext?:()=>Promise<Live>){
    replacing.add(name)
    try{
      await starting.get(name)?.catch(()=>{})
      await replaceLive(name,item,prepareNext)
    }finally{replacing.delete(name)}
  }
  async function replaceLive(name:string,item:Entry,prepareNext?:()=>Promise<Live>){
    const old=active.get(name)
    if(old){
      old.acceptingCalls=false
      const deadline=Date.now()+2000
      while(old.calls>0&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20))
      if(old.calls&&!prepareNext){
        // Force-stop hung worker when disabling/uninstalling so a stuck call cannot lock plugin management forever.
        try{await lifecycle(()=>old.stop?.())}catch{restart.add(name)}
      }else if(old.calls){
        old.acceptingCalls=true
        fail('插件仍有在途调用，请稍后重试',409)
      }
    }
    let live:Live|undefined
    try{
      const started=Date.now()
      live=await prepareNext?.()
      if(live){
        const m=metricFor(name)
        m.startCount++
        m.lastStartMs=Date.now()-started
      }
      const nextItem=live&&item.current&&item.current.source!=='bundled'
        ?{...item,catalogCache:buildCatalogCache(item.current,item,live)}
        :item
      save(name,nextItem,true)
    }catch(e){
      if(old)old.acceptingCalls=true
      try{await lifecycle(()=>live?.stop?.())}catch{}
      throw e
    }
    dormant.delete(name)
    if(live)active.set(name,live);else active.delete(name)
    snapshot()
    if(old){
      for(const adapter of old.eventAdapters.values()){
        if(typeof adapter.stop==='function')try{await lifecycle(()=>adapter.stop!())}catch{}
      }
      try{await lifecycle(()=>old.stop?.())}catch{restart.add(name)}
    }
    errors.delete(name)
  }
  const ready=(async()=>{
    const names=new Set([...builtin.keys(),...Object.keys(state.entries)])
    const queued=new Map([...names].filter(name=>entry(name).enabled).map(name=>[name,entry(name)]))
    while(queued.size){
      const selected=[...queued].find(([,item])=>!item.current?.manifest.requires?.some(dep=>queued.has(dep)))
      if(!selected){for(const name of queued.keys())errors.set(name,'插件依赖形成循环');break}
      const [name,item]=selected
      queued.delete(name)
      if(!item.current)continue
      const pkg=item.current.source==='bundled'?builtin.get(name):item.current
      if(!pkg){errors.set(name,'随应用安装的插件缺失');continue}
      // Lazy startup for external JS tool plugins with verified matching catalogCache (0 eager worker processes!)
      const cache=item.catalogCache
      const canLazy=pkg.source!=='bundled'&&Boolean(pkg.manifest.entry)&&!safe&&
        item.trusted===pkg.digest&&
        Boolean(cache&&cache.digest===pkg.digest&&cache.configHash===hashConfig(item.config)&&!cache.keepResident)
      if(canLazy&&cache){
        try{
          verifyPackage(pkg)
          dormant.set(name,buildDormant(pkg,cache))
          snapshot()
          continue
        }catch(e){errors.set(name,explain(e));continue}
      }
      try{
        const started=Date.now()
        const live=await prepare(pkg,item)
        const m=metricFor(name)
        m.startCount++
        m.lastStartMs=Date.now()-started
        active.set(name,live)
        if(pkg.source!=='bundled'&&pkg.manifest.entry){
          const nextCache=buildCatalogCache(pkg,item,live)
          if(JSON.stringify(item.catalogCache?.tools??null)!==JSON.stringify(nextCache.tools)){
            try{save(name,{...item,catalogCache:nextCache},false)}catch{}
          }
        }
        snapshot()
      }
      catch(e){errors.set(name,explain(e))}
    }
    mcp.start()
  })()
  let tail:Promise<unknown>=ready
  function exclusive<T>(fn:()=>Promise<T>|T){
    const result=tail.then(fn)
    tail=result.catch(()=>{})
    return result
  }
  const stage=(files:Map<string,Buffer>,source:string,projectId?:string,expectedId?:string)=>{
    const folder=id(),path=join(root,folder)
    try{
      writeTree(path,files)
      const manifest=pluginManifest(path)
      if(expectedId&&manifest.id!==expectedId)fail('修订不能更换插件 ID',409)
      if(builtin.has(manifest.id)||manifest.id.startsWith('mcp-')&&!Object.hasOwn(state.entries,manifest.id))
        fail('此插件 ID 由随应用安装的插件保留')
      if(!Object.hasOwn(state.entries,manifest.id)&&Object.keys(state.entries).length>=maxExternalPlugins)fail(`最多管理 ${maxExternalPlugins} 个外部插件`)
      const pkg={folder,digest:fingerprint(tree(path)),manifest,source,projectId}
      const previous=entry(manifest.id)
      if([previous.current,previous.pending].some(existing=>existing&&(existing.projectId??null)!==(projectId??null)))
        fail('此插件 ID 已在其他范围登记',403)
      if(source==='creator'&&!expectedId&&previous.pending)fail('已有待审草稿，请基于当前草稿版本修订',409)
      save(manifest.id,{...previous,pending:pkg})
      clean(previous.pending)
      return {id:manifest.id,digest:pkg.digest,version:manifest.version}
    }catch(e){rmSync(path,{recursive:true,force:true});throw e}
  }
  function clean(pkg?:Package){
    if(pkg&&pkg.source!=='bundled'&&uuid.test(pkg.folder)){
      try{rmSync(join(root,pkg.folder),{recursive:true,force:true})}catch{}
    }
  }
  function webDiagnostics(){
    const item=entry('web')
    const live=active.get('web')
    const cfg=(item.config??{}) as {provider?:string;endpoint?:string;keyEnv?:string}
    const provider=cfg.provider==='brave'||cfg.provider==='searxng'?cfg.provider:null
    const keyEnv=provider==='brave'?(cfg.keyEnv||'MAOQIU_PLUGIN_KEY_BRAVE'):null
    const hasKey=Boolean(keyEnv&&process.env[keyEnv]?.trim())
    const endpointConfigured=Boolean(provider==='searxng'&&typeof cfg.endpoint==='string'&&cfg.endpoint.trim())
    const providerConfigured=provider==='brave'?hasKey:provider==='searxng'?endpointConfigured:false
    const readReady=Boolean(item.enabled&&live&&live.tools.has('web__read'))
    const searchReady=Boolean(readReady&&providerConfigured&&live?.tools.has('web__search'))
    let searchBlockedReason:string|null=null
    let nextAction:string|null=null
    if(!item.enabled){
      searchBlockedReason=item.explicitlyDisabled?'内置 Web 插件已被用户显式停用':'内置 Web 插件当前未启用'
      nextAction=item.explicitlyDisabled?'尊重用户停用决定；如需联网请由用户显式重新启用内置 Web 插件。':'请启用内置 Web 插件。'
    }else if(!live){
      searchBlockedReason=errors.get('web')??'内置 Web 插件尚未就绪'
      nextAction='请检查内置 Web 插件状态与错误诊断。'
    }else if(!provider){
      searchBlockedReason='内置 Web 插件已启用但尚未配置搜索 provider（Brave Search 或 SearXNG）；公开读页（web__read）仍可对已知获准 URL 独立使用'
      nextAction='请在插件设置中配置 Brave Search（设置 MAOQIU_PLUGIN_KEY_BRAVE）或已允许的 SearXNG 端点；在此之前可先推进不依赖搜索的工作。'
    }else if(provider==='brave'&&!hasKey){
      searchBlockedReason=`Brave Search 缺少密钥环境变量 ${keyEnv}`
      nextAction=`请配置环境变量 ${keyEnv} 或切换至已允许的 SearXNG 端点。`
    }else if(provider==='searxng'&&!endpointConfigured){
      searchBlockedReason='SearXNG 搜索缺少 endpoint 地址'
      nextAction='请在插件设置中填写可用的 SearXNG HTTPS/局域网端点。'
    }
    const runtimeState:PluginRuntimeState=!item.enabled?'disabled':errors.has('web')?'error':live?'running':'stopped'
    return {
      installed:builtin.has('web'),
      enabled:item.enabled,
      explicitlyDisabled:item.explicitlyDisabled===true,
      loaded:Boolean(live),
      runtimeState,
      provider,
      providerConfigured,
      keyEnv,
      hasKey,
      endpointConfigured,
      readReady,
      searchReady,
      searchBlockedReason,
      nextAction
    }
  }
  function list(){
    const ids=new Set([...builtin.keys(),...Object.keys(state.entries),...errors.keys()])
    const mcpServers=mcp.list().filter(item=>!ids.has(item.id))
    let runningWorkers=0, idlePlugins=0
    const plugins=[...ids].map(name=>{
      const item=entry(name),live=active.get(name),idle=dormant.get(name)
      const summarize=(pkg?:Package)=>pkg&&({manifest:pkg.manifest,source:pkg.source,digest:pkg.digest,projectId:pkg.projectId})
      const runtimeState:PluginRuntimeState=!item.enabled?'disabled':errors.has(name)?'error':starting.has(name)?'starting':live?'running':idle?'idle':'stopped'
      if(live?.hasWorker)runningWorkers++
      if(idle)idlePlugins++
      const toolKeys=[...(live?.tools.keys()??idle?.tools.keys()??[])]
      const skillKeys=[...(live?.skills.keys()??idle?.skills.keys()??[])]
      const res=live?{keepResident:live.keepResident,reason:live.residentReason}:idle?{keepResident:false,reason:undefined}:item.current?residentInfo(item.current.manifest):{keepResident:false,reason:undefined}
      return {id:name,enabled:item.enabled,explicitlyDisabled:item.explicitlyDisabled===true,loaded:Boolean(live||idle),runtimeState,
        workerActive:Boolean(live?.hasWorker),keepResident:res.keepResident,residentReason:res.reason,
        metrics:metricFor(name),backgroundGrants:item.backgroundGrants??[],
        selectors:{
          ...(item.current?{current:item.current.manifest.version}:{}),
          ...(item.pending?{pending:item.pending.manifest.version}:{}),
          ...(item.previous?{previous:item.previous.manifest.version}:{})
        },
        error:errors.get(name),restartRequired:restart.has(name),
        config:item.config,current:summarize(item.current),pending:summarize(item.pending),previous:summarize(item.previous),
        tools:toolKeys,skills:skillKeys,providers:[...(live?.providers.keys()??[])],
        summarizers:[...(live?.summarizers.keys()??[])],embeddings:[...(live?.embeddingProviders.keys()??[])],
        retrievers:[...(live?.retrievers.keys()??[])],conditionCheckers:[...(live?.conditionCheckers.keys()??[])],
        eventAdapters:[...(live?.eventAdapters.keys()??[])],
        events:[...(live?.handlers.keys()??[])],testAvailable:typeof live?.test==='function'||Boolean(idle?.cache.hasTest),mcp:false,subbotAssignable:true}
    })
    for(const server of mcpServers)if(server.config){
      const manifest:PluginManifest={id:server.id,name:server.name,version:server.version??'未知',hostApi:1,description:'通过 MCP 协议调用已授权工具。',
        capabilities:['mcp.bridge','tools',...(server.network?['network.api' as const]:[])]}
      if(server.activeSessions>0)runningWorkers+=server.activeSessions
      else if(server.runtimeState==='idle')idlePlugins++
      plugins.push({id:server.id,enabled:server.enabled,explicitlyDisabled:false,loaded:server.loaded,runtimeState:server.runtimeState as PluginRuntimeState,
        workerActive:server.activeSessions>0,keepResident:false,residentReason:undefined,
        metrics:metricFor(server.id),backgroundGrants:[],selectors:{current:manifest.version},
        error:server.error,restartRequired:false,config:{},
        current:{manifest,source:server.source,digest:'',projectId:server.config.projectId},pending:undefined,previous:undefined,
        tools:server.loaded?server.tools.filter(tool=>tool.granted).map(tool=>tool.id):[],skills:[],providers:[],summarizers:[],embeddings:[],
        retrievers:[],conditionCheckers:[],eventAdapters:[],events:[],testAvailable:true,mcp:true,subbotAssignable:!server.ownerOnly})
    }
    return {
      safe,configurationError,plugins,mcpServers,
      summary:{
        totalPlugins:plugins.length,
        enabledPlugins:plugins.filter(p=>p.enabled).length,
        runningWorkers,
        idlePlugins,
        totalRegisteredTools:registeredTools.size,
        webDiagnostics:webDiagnostics()
      }
    }
  }
  async function manage(body:any,signal:AbortSignal,ownerMcp=false){
    return exclusive(async()=>{
      signal.throwIfAborted()
      if(typeof body.action==='string'&&body.action.startsWith('mcp_')){
        if(!ownerMcp)fail('只有本机所有者才能管理 MCP 配置',403)
        if(typeof body.id==='string'&&Object.hasOwn(state.entries,body.id))fail('该插件 ID 已由普通扩展使用',409)
        return mcp.manage(body,signal)
      }
      if(['activate','rollback'].includes(body.action)&&body.expectedRevision!==undefined&&
        (!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision!==state.revision))
        fail('插件授权发生变化，请重新审查并确认',409)
      if(body.action==='stage'){
        if(body.github){
          const repo=required(body.github,'GitHub 仓库'),commit=required(body.commit,'Git commit')
          if(!/^[\w.-]+\/[\w.-]+$/.test(repo)||!/^([a-f0-9]{40})$/i.test(commit))fail('请输入 GitHub owner/repo 和完整 commit ID')
          const url='https://codeload.github.com/'+repo+'/zip/'+commit
          const response=await fetch(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(20000)])})
            .catch(()=>fail('无法连接 GitHub 固定提交的下载服务',502))
          if(response.status!==200||!response.body){
            await response.body?.cancel()
            fail('无法取得指定的 GitHub commit（HTTP '+response.status+'）',502)
          }
          const reader=response.body.getReader(),chunks:Uint8Array[]=[]
          let size=0
          try{
            for(;;){
              const data=await reader.read()
              if(data.done)break
              size+=data.value.length
              if(size>8*1024*1024)fail('插件压缩包超过 8 MiB')
              chunks.push(data.value)
            }
          }finally{await reader.cancel().catch(()=>{})}
          return stage(zipTree(Buffer.concat(chunks)),repo+'@'+commit,body.projectId)
        }
        const path=required(body.path,'本机源路径')
        if(!isAbsolute(path)||path.startsWith('\\\\')||/^\/\//.test(path))fail('请输入本机绝对路径')
        if(lstatSync(path).isSymbolicLink())fail('导入路径不能是链接')
        const stat=lstatSync(path)
        let files:Map<string,Buffer>
        if(stat.isFile()&&/\.zip$/i.test(path)&&stat.size<=8*1024*1024)files=zipTree(readFileSync(path))
        else if(stat.isDirectory())files=tree(path)
        else fail('请选择插件目录或 8 MiB 以内的 ZIP 文件')
        if(!files.has('plugin.json')){
          if(!stat.isDirectory())fail('Skill 导入请选择含 SKILL.md 的目录')
          if(files.has('SKILL.md')){
            const name=basename(path),meta=skillMetadata(files.get('SKILL.md')!.toString('utf8'),name)
            files=new Map([...files].map(([file,bytes])=>[name+'/'+file,bytes]))
            files.set('plugin.json',Buffer.from(JSON.stringify({id:name,name,version:'1.0.0',hostApi:1,
              description:meta.description.slice(0,400),capabilities:['skills'],skills:[name]})))
          }else{
            const pi=JSON.parse(files.get('package.json')?.toString('utf8')??'null')
            if(!Array.isArray(pi?.pi?.skills)||!pi.pi.skills.length)fail('找不到插件清单或 Pi 标准 Skill 声明')
            const skills:string[]=pi.pi.skills.flatMap((item:string)=>{
              const rel=relativePath(item.replace(/^\.\//,'').replace(/\/$/,''))
              return [...files.keys()].filter(file=>file===rel+'/SKILL.md'||file.startsWith(rel+'/')&&file.endsWith('/SKILL.md'))
                .map(file=>file.slice(0,-'/SKILL.md'.length))
            })
            const name=required(body.id,'Skill 包 ID')
            if(!skills.length)fail('没有找到 Pi 声明的 Skill 目录')
            files=new Map([...files].filter(([file])=>skills.some(skill=>file.startsWith(skill+'/'))))
            files.set('plugin.json',Buffer.from(JSON.stringify({id:name,name,version:'1.0.0',hostApi:1,
              description:'从 Pi 包导入的标准 Skill',capabilities:['skills'],skills:[...new Set(skills)]})))
          }
        }
        return stage(files,'local:'+basename(path),body.projectId)
      }
      if(body.action==='stageManifest'){
        if(!object(body.manifest)||body.manifest.entry)fail('声明式编辑只接受无代码插件清单')
        return stage(new Map([['plugin.json',Buffer.from(JSON.stringify(body.manifest,null,2))]]),'local:declarative',body.projectId)
      }
      const name=required(body.id,'插件 ID')
      if(!identifier.test(name))fail('插件 ID 无效')
      const item=entry(name)
      switch(body.action){
        case 'revise':{
          const base=item.pending??item.current
          if(!base||base.digest!==body.baseDigest)fail('插件基准版本已改变，请重新读取差异',409)
          const files=tree(verifyPackage(base).path)
          if(!Array.isArray(body.files)||body.files.length>100)fail('修订文件最多 100 个')
          let total=0
          const touched=new Set<string>()
          for(const change of body.files){
            if(!object(change)||typeof change.path!=='string'||typeof change.content!=='string')fail('修订文件须包含相对路径和文本内容')
            const path=relativePath(change.path),bytes=Buffer.from(change.content,'utf8')
            if(touched.has(path))fail('同一修订中不能重复变更文件')
            touched.add(path)
            total+=bytes.length
            if(total>8*1024*1024||bytes.includes(0))fail('修订内容超过 8 MiB 或包含二进制数据')
            files.set(path,bytes)
          }
          if(body.remove!==undefined){
            if(!Array.isArray(body.remove)||body.remove.length>100)fail('删除文件最多 100 个')
            for(const value of body.remove){
              const path=relativePath(value)
              if(path==='plugin.json')fail('不能删除插件清单')
              if(touched.has(path))fail('同一文件不能同时更新和删除')
              touched.add(path)
              files.delete(path)
            }
          }
          if(body.manifest!==undefined){
            if(!object(body.manifest)||body.manifest.id!==name||body.manifest.entry!==base.manifest.entry)
              fail('修订清单不能改变插件 ID 或代码入口')
            files.set('plugin.json',Buffer.from(JSON.stringify(body.manifest,null,2)))
          }
          if(files.size>256||[...files.values()].reduce((size,bytes)=>size+bytes.length,0)>8*1024*1024)
            fail('修订后的插件最多 256 个文件且不超过 8 MiB')
          return stage(files,base.source,base.projectId,name)
        }
        case 'review': return review(item,body.version)
        case 'test':{
          let plugin=active.get(name)
          if(body.digest&&body.digest!==item.current?.digest)fail('插件已更新，请重新选择测试版本',409)
          if(!plugin&&dormant.has(name))plugin=await ensureLive(name)
          if(!plugin?.test||!object(body.input))fail('此插件没有可用的连接测试',409)
          return plugin.test(Object.freeze(structuredClone(item.config)),body.input,signal)
        }
        case 'source':{
          const pkg=packageVersion(item,body.version)
          if(!pkg||body.digest!==pkg.digest)fail('包内容已经改变，请重新审查',409)
          return {text:readText(verifyPackage(pkg).path,required(body.path,'源文件'),256000)}
        }
        case 'export':{
          const pkg=packageVersion(item,body.version)
          if(!pkg)fail('插件未找到',404)
          return {filename:name+'-'+pkg.manifest.version+'.zip',
            data:Buffer.from(zipSync(Object.fromEntries(tree(verifyPackage(pkg).path)))).toString('base64')}
        }
        case 'validate': return validate(item.pending??item.current)
        case 'activate':{
          const pkg=item.pending??item.current
          if(!pkg||body.digest!==pkg.digest)fail('插件版本已改变，请重新审查',409)
          if((pkg.manifest.entry||pkg.manifest.controlledBackend)&&pkg.source!=='bundled'&&body.trustCode!==true&&item.trusted!==pkg.digest)
            fail('启用本机代码须确认该版本的执行权限',403)
          if(pkg.manifest.capabilities.some(cap=>network.has(cap))&&body.allowNetwork!==true)
            fail('请确认此版本的网络能力',403)
          // Drop stale background grants when package digest changes (never silently transfer old grants across versions!)
          const validGrants=(item.backgroundGrants??[]).filter(g=>g.digest===pkg.digest)
          const next:Entry={...item,current:pkg,previous:item.pending?item.current:item.previous,pending:undefined,
            enabled:true,explicitlyDisabled:false,trusted:pkg.source!=='bundled'&&(pkg.manifest.entry||pkg.manifest.controlledBackend)?pkg.digest:undefined,
            backgroundGrants:validGrants,
            ...(typeof body.idleTimeoutMs==='number'&&Number.isSafeInteger(body.idleTimeoutMs)&&body.idleTimeoutMs>=100?{idleTimeoutMs:body.idleTimeoutMs}:{})}
          try{await replace(name,next,()=>prepare(pkg,next))}catch(e){errors.set(name,explain(e));fail(explain(e),409)}
          if(item.pending)clean(item.previous)
          break
        }
        case 'rollback':{
          const pkg=item.previous
          if(!pkg||body.digest!==pkg.digest)fail('请选择并审查要回滚的版本',409)
          if((pkg.manifest.entry||pkg.manifest.controlledBackend)&&body.trustCode!==true)fail('回滚代码版本须重新确认运行权限',403)
          if(pkg.manifest.capabilities.some(cap=>network.has(cap))&&body.allowNetwork!==true)fail('请确认此版本的网络能力',403)
          const validGrants=(item.backgroundGrants??[]).filter(g=>g.digest===pkg.digest)
          const next:Entry={...item,current:pkg,previous:item.current,enabled:true,explicitlyDisabled:false,
            trusted:(pkg.manifest.entry||pkg.manifest.controlledBackend)?pkg.digest:undefined,backgroundGrants:validGrants,catalogCache:undefined}
          await replace(name,next,()=>prepare(pkg,next));break
        }
        case 'configure':{
          if(!item.current||!object(body.config))fail('插件配置须为对象')
          const current=item.current
          const next:Entry={...item,config:structuredClone(body.config),catalogCache:undefined}
          if(hashConfig(item.config)!==hashConfig(next.config))next.backgroundGrants=[]
          if(item.current.manifest.configSchema&&!validateSchema(item.current.manifest.configSchema)(next.config))fail('插件配置不符合清单')
          const networkConfig=current.source!=='bundled'&&item.current.manifest.capabilities.some(cap=>network.has(cap))&&
            JSON.stringify(item.config)!==JSON.stringify(next.config)
          if(item.enabled&&networkConfig&&body.allowNetwork!==true)fail('请确认更新后的网络配置',403)
          if(item.enabled)await replace(name,next,()=>prepare(current,next));else save(name,next)
          break
        }
        case 'grant_background':{
          if(!item.current||!item.enabled)fail('请先启用该插件再配置后台预授权',409)
          const pkg=item.current
          if(body.digest&&body.digest!==pkg.digest)fail('插件版本摘要不匹配，请重新核对',409)
          if((pkg.manifest.entry||pkg.manifest.controlledBackend)&&pkg.source!=='bundled'&&body.allowExternalCode!==true){
            fail('外部代码插件默认不开放无人值守后台执行，须所有者显式确认 allowExternalCode',403)
          }
          const tools:string[]=Array.isArray(body.tools)&&body.tools.length
            ?body.tools.filter((t:unknown):t is string=>typeof t==='string'&&t.trim().length>0)
            :fail('请明确指定需要预授权的工具名称')
          const catalog=active.get(name)?.toolMetas??dormant.get(name)?.cache.tools??[]
          const namespace=name.replaceAll('-','_')+'__'
          if(!tools.length||tools.some(tool=>!catalog.some(meta=>namespace+meta.name===tool&&
            (meta.risk==='read'&&(!meta.network||!pkg.manifest.entry)||!meta.network&&isControlledRoutineWrite(pkg.manifest,meta.name)))))
            fail('请选择已审查的具体只读工具或受控新文件工具；外部写入和高风险操作须交互执行',403)
          const principalKind=['system','subbot','any'].includes(String(body.principalKind))
            ?(String(body.principalKind) as 'system'|'subbot'|'any'):'system'
          const projectId=typeof body.projectId==='string'&&body.projectId.trim()?body.projectId.trim():null
          if(pkg.projectId&&pkg.projectId!==projectId)fail('后台授权项目必须与扩展安装范围一致',403)
          if(body.expiresAt!==undefined&&(typeof body.expiresAt!=='string'||!(Date.parse(body.expiresAt)>Date.now())))
            fail('后台授权到期时间须为将来的有效时间')
          const grant:PluginBackgroundGrant={
            id:id(),
            principalKind,
            projectId,
            digest:pkg.digest,
            tools:[...new Set<string>(tools)],
            autoApproveReads:body.autoApproveReads!==false,
            allowExternalCode:body.allowExternalCode===true,
            grantedAt:new Date().toISOString(),
            ...(typeof body.expiresAt==='string'&&body.expiresAt.trim()?{expiresAt:body.expiresAt.trim()}:{})
          }
          const nextGrants=[...(item.backgroundGrants??[]).filter(g=>g.digest===pkg.digest),grant].slice(-20)
          save(name,{...item,backgroundGrants:nextGrants},true)
          snapshot()
          break
        }
        case 'revoke_background':{
          const grantId=typeof body.grantId==='string'?body.grantId:null
          const nextGrants=grantId?(item.backgroundGrants??[]).filter(g=>g.id!==grantId):[]
          save(name,{...item,backgroundGrants:nextGrants},true)
          snapshot()
          break
        }
        case 'disable':
        case 'uninstall':{
          if(body.digest&&body.digest!==item.current?.digest)fail('插件已更新，请重新选择版本',409)
          if([...active.keys(),...dormant.keys()].some(other=>other!==name&&dependsOn(other,name)))fail('请先停用依赖此插件的扩展',409)
          if(body.action==='uninstall'&&builtin.has(name))fail('随应用安装的插件可停用',409)
          await replace(name,{...item,enabled:false,explicitlyDisabled:true})
          if(body.action==='uninstall'){save(name,undefined);clean(item.current);clean(item.pending);clean(item.previous)}
          break
        }
        default:fail('插件操作无效')
      }
      return list()
    })
  }
  function packageVersion(item:Entry,version:unknown){
    return version==='previous'?item.previous:version==='current'?item.current:item.pending??item.current
  }
  function review(item:Entry,version?:unknown){
    const pending=packageVersion(item,version)
    if(!pending)fail('插件未找到',404)
    const after=tree(verifyPackage(pending).path)
    const before=item.current&&item.current!==pending?tree(verifyPackage(item.current).path):new Map<string,Buffer>()
    const files=[...new Set([...before.keys(),...after.keys()])].filter(name=>!before.get(name)?.equals(after.get(name)??Buffer.alloc(0))||!after.has(name))
      .map(name=>({path:name,before:preview(before.get(name)),after:preview(after.get(name))}))
    return {digest:pending.digest,manifest:pending.manifest,source:pending.source,
      addedCapabilities:pending.manifest.capabilities.filter(c=>!item.current?.manifest.capabilities.includes(c)),files}
  }
  function preview(bytes?:Buffer){
    return !bytes?null:bytes.includes(0)?'(二进制 '+bytes.length+' 字节)':bytes.subarray(0,12000).toString('utf8')
  }
  async function validate(pkg?:Package){
    if(!pkg)fail('插件未找到',404)
    const {path,manifest}=verifyPackage(pkg)
    const files=[...tree(path).keys()]
    for(const file of files.filter(f=>/\.(?:[cm]?js|ts)$/.test(f))){
      try{
        await checkSyntax(process.execPath,['--check',packagePath(path,file)],{
          timeout:5000,windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}})
      }catch{fail('语法检查失败：'+file)}
    }
    for(const skill of manifest.skills??[])skillMetadata(readText(packagePath(path,skill),'SKILL.md',128000),skill)
    return {id:manifest.id,digest:pkg.digest,files,checks:['plugin.json','JSON Schema','JavaScript / TypeScript 语法','SKILL.md'],executed:false}
  }
  async function close(){
    closed=true
    clearInterval(idleSweep)
    const closingMcp=mcp.close()
    const stops=[...active.values()].map(item=>{
      item.acceptingCalls=false
      return Promise.resolve().then(()=>item.stop?.()).catch(()=>{})
    })
    active.clear()
    dormant.clear()
    snapshot()
    await Promise.all([closingMcp,...stops])
  }
  return {ready,manage,list,tools:registeredTools,closeMcp:mcp.close,close,webDiagnostics,hibernatePlugin,ensureLive,
    hasFeature(name: import('../../contracts/plugin.ts').WorkbenchFeature) {
      return !closed&&!safe&&features.has(name)&&active.get(name)?.acceptingCalls===true
    },
    stageDraft(files:Map<string,Buffer>,signal:AbortSignal,projectId?:string){
      return exclusive(()=>{signal.throwIfAborted();return stage(files,'creator',projectId)})
    },
    validateDraft(name:string,projectId:string|null){
      const pkg=entry(name).pending
      if(!pkg||(pkg.projectId??null)!==projectId)fail('当前范围内没有该草稿',404)
      return validate(pkg)
    },
    get revision(){return state.revision},
    provider(key:string){for(const plugin of active.values()){const match=plugin.providers.get(key);if(match)return match}},
    providers(){return [...active.values()].flatMap(plugin=>[...plugin.providers.values()])},
    summarizer(key:string){for(const plugin of active.values()){const match=plugin.summarizers.get(key);if(match)return match}},
    summarizers(){return [...active.values()].flatMap(plugin=>[...plugin.summarizers.values()])},
    embeddingProvider(key:string){for(const plugin of active.values()){const match=plugin.embeddingProviders.get(key);if(match)return match}},
    embeddingProviders(){return [...active.values()].flatMap(plugin=>[...plugin.embeddingProviders.values()])},
    retrievers(projectId?:string|null){
      const scope=projectId??null
      return [...active.values()]
        .filter(plugin=>plugin.projectId===null||plugin.projectId===scope)
        .flatMap(plugin=>[...plugin.retrievers.values()])
    },
    conditionChecker(key:string){for(const plugin of active.values()){const match=plugin.conditionCheckers.get(key);if(match)return match}},
    conditionCheckers(){return [...active.values()].flatMap(plugin=>[...plugin.conditionCheckers.values()])},
    eventAdapter(key:string){for(const plugin of active.values()){const match=plugin.eventAdapters.get(key);if(match)return match}},
    eventAdapters(){return [...active.values()].flatMap(plugin=>[...plugin.eventAdapters.values()])},
    onAdapterEvent(listener:(source:string,event:PluginEmittedEvent)=>void){
      adapterListeners.add(listener)
      return ()=>{adapterListeners.delete(listener)}
    },
    skills(projectId?:string|null){
      return [...active.values(),...dormant.values()].flatMap(plugin=>[...plugin.skills.values()]).filter(skill=>!skill.projectId||skill.projectId===projectId)
    },
    publish(event:PluginEvent){
      for(const plugin of active.values())for(const fn of plugin.handlers.get(event.type)??[]){
        void Promise.resolve().then(()=>fn(Object.freeze({...event}))).catch(()=>errors.set(plugin.manifest.id,'插件事件处理失败'))
      }
    }
  }
}
export type PluginHost=ReturnType<typeof pluginHost>
