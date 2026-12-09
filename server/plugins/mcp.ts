import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport, UnauthorizedError, type Tool } from '@modelcontextprotocol/client'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Agent } from 'undici'
import type { Core } from '../chat/tools.ts'
import { fail, required } from '../db/primitives.ts'
import { homeApi } from '../home/index.ts'
import { browserLaunchOptions, browserOrigin, browserTools, browserVersion, browserWrites, checkBrowserArgs, openBrowserMcp, resetPersistentBrowserProfile } from './browser-mcp.ts'
import { addressAllowed, checkedAddresses, networkUrl, type NetworkProxy } from './http.ts'
import { parseTool, toolEntry, type RegisteredTool } from './registry.ts'

type Kind='browser'|'github'|'context7'|'stdio'|'http'
type CachedMcpCatalog={tools:Tool[];version?:string;name?:string;cachedAt:string}
type Profile={id:string;kind:Kind;enabled:boolean;tools:string[];projectId?:string;keyEnv?:string;
  endpoint?:string;command?:string;args?:string[];origins?:string[];writeOrigin?:string;repositories?:string[];
  persistent?:boolean;profileName?:string;downloadDir?:string;
  allowBackground?:boolean;allowSubbots?:boolean;autoApproveReads?:boolean;idleTimeoutMs?:number;
  backgroundReadContracts?:Record<string,string>;
  cachedCatalog?:CachedMcpCatalog}
export type McpProfiles=Record<string,Profile>
type Options={testOrigin?:string;dataDir?:string;idleTimeoutMs?:number;getWebProxy?:()=>NetworkProxy}
type Session={client:Client;browser?:Awaited<ReturnType<typeof openBrowserMcp>>;
  closed:boolean;lastUse:number;busy:boolean;inFlight:number;ready:Promise<void>;close():Promise<void>}
type Catalog={tools:Tool[];version?:string;name?:string}
const githubTools=new Set(['get_file_contents','get_commit','list_commits','list_issues','issue_read','list_pull_requests','pull_request_read'])
const presets={
  'mcp-browser':{kind:'browser',name:'Playwright MCP',source:'https://github.com/microsoft/playwright-mcp',version:browserVersion},
  'mcp-github':{kind:'github',name:'GitHub MCP',source:'https://github.com/github/github-mcp-server',version:'托管服务'},
  'mcp-context7':{kind:'context7',name:'Context7 MCP',source:'https://github.com/upstash/context7',version:'托管服务'}
} as const
const endpoints={github:'https://api.githubcopilot.com/mcp/',context7:'https://mcp.context7.com/mcp'} as const
const keyRefs={github:'MAOQIU_MCP_KEY_GITHUB',context7:'MAOQIU_MCP_KEY_CONTEXT7'}
const maxWireBytes=4*1024*1024
const idPattern=/^mcp-[a-z][a-z0-9-]{0,18}$/
const namePattern=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/
const repoPattern=/^[a-z0-9][a-z0-9-]{0,38}\/[-a-z0-9_.]{1,100}$/i
const own=<K extends object>(value:K,key:PropertyKey)=>Object.hasOwn(value,key)
const preset=(id:string)=>own(presets,id)?presets[id as keyof typeof presets]:undefined
const keyFor=(profile:Profile)=>profile.keyEnv??(profile.kind==='github'||profile.kind==='context7'?keyRefs[profile.kind]:undefined)
const tokenFor=(profile:Profile)=>{const key=keyFor(profile);return key&&process.env[key]?.trim()||undefined}
const scopedName=(id:string,name:string)=>id.replaceAll('-','_')+'__'+name.toLowerCase().replace(/[.-]/g,'_')
const authStatus=(error:unknown)=>error instanceof UnauthorizedError||(error as {status?:number})?.status===401||error instanceof SdkError&&
  error.code===SdkErrorCode.ClientHttpAuthentication

function endpoint(profile:Profile,options:Options){
  const target=profile.kind==='github'||profile.kind==='context7'?endpoints[profile.kind]:profile.endpoint!
  const url=URL.parse(target)
  if(url?.origin===options.testOrigin&&url&&!url.username&&!url.password&&!url.search&&!url.hash)return url
  const safe=networkUrl(target,'api')
  const host=safe.hostname.replace(/^\[|\]$/g,'')
  if(isIP(host)&&!addressAllowed(host,'api'))fail('MCP 网络目标超出授权范围',403)
  if(safe.search||url?.hash)fail('MCP 端点不能包含凭据查询参数或片段')
  return safe
}

async function httpTransport(profile:Profile,options:Options){
  const url=endpoint(profile,options),secret=tokenFor(profile),abort=new AbortController()
  if(profile.kind==='github'&&!secret)fail('GitHub MCP 等待所有者提供只读凭据',401)
  const addresses=url.origin===options.testOrigin?[{address:url.hostname,family:4}]:await checkedAddresses(url,'api')
  const agent=new Agent({connect:{timeout:7500,lookup(host,opts,callback){
    if(host!==url.hostname)return callback(Error('MCP 连接目标已改变'),'')
    const match=addresses.filter(a=>!opts.family||opts.family===a.family)
    if(!match.length){callback(Error('MCP 找不到允许的 DNS 地址'),'');return}
    if(opts.all)callback(null,match)
    else callback(null,match[0].address,match[0].family)
  }}})
  const transport=new StreamableHTTPClientTransport(url,{
    authProvider:secret?{token:async()=>secret}:undefined,
    requestInit:{redirect:'error',headers:profile.kind==='github'?{'X-MCP-Readonly':'true','X-MCP-Toolsets':'repos,issues,pull_requests'}:{}},
    reconnectionOptions:{initialReconnectionDelay:500,maxReconnectionDelay:1000,reconnectionDelayGrowFactor:2,maxRetries:1},
    async fetch(input,init){
      const target=new URL(input instanceof Request?input.url:String(input))
      if(target.href!==url.href)throw Error('MCP 网络目标超出授权范围')
      const signal=AbortSignal.any([abort.signal,...(init?.signal?[init.signal]:[])])
      const response=await fetch(input,{...init,signal,redirect:'error',dispatcher:agent} as RequestInit)
      if(!response.body)return response
      let size=0
      const body=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({transform(bytes,output){
        size+=bytes.byteLength
        if(size>maxWireBytes){output.error(Error('MCP 响应超过 4 MiB'));return}
        output.enqueue(bytes)
      }}))
      return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers})
    }
  })
  return {transport,async close(){
    abort.abort()
    await agent.destroy().catch(()=>{})
  }}
}

async function stdioTransport(profile:Profile){
  const command=await realpath(profile.command!).catch(()=>fail('本机 MCP 可执行文件不存在',409))
  if(isUnc(command)||!(await stat(command)).isFile()||process.platform==='win32'&&!/\.exe$/i.test(command))
    fail('本机 MCP 需要本机原生可执行文件',409)
  await access(command).catch(()=>fail('本机 MCP 可执行文件无法读取',409))
  const cwd=await mkdtemp(join(tmpdir(),'maoqiu-mcp-'))
  const env=getDefaultEnvironment()
  delete env.NODE_OPTIONS
  if(process.versions.electron&&command.toLowerCase()===process.execPath.toLowerCase())env.ELECTRON_RUN_AS_NODE='1'
  return {transport:new StdioClientTransport({command,args:profile.args,cwd,env,stderr:'ignore',maxBufferSize:maxWireBytes}),
    async close(){if(dirname(cwd)===tmpdir())await rm(cwd,{recursive:true,force:true,maxRetries:2}).catch(()=>{})}}
}

function isUnc(value:string){return /^[\\/]{2}/.test(value)}
function strings(value:unknown,label:string,max=40){
  if(!Array.isArray(value)||value.length>max||value.some(x=>typeof x!=='string'||!x.trim()||x.length>1500||/[\r\n\0]/.test(x)))
    fail(label+'须是有限的文本数组')
  return [...new Set(value as string[])]
}

function toolRole(profile:Profile,tool:Tool){
  if(profile.kind!=='context7')return null
  const props=tool.inputSchema.properties
  if(!props?.query)return null
  if(props.libraryName&&!props.libraryId)return 'resolve'
  if(props.libraryId&&!props.libraryName)return 'docs'
  return null
}

function eligible(profile:Profile,tool:Tool){
  if(!namePattern.test(tool.name)||scopedName(profile.id,tool.name).length>64||JSON.stringify(tool.inputSchema).length>24_000)return false
  if(profile.kind==='browser')return browserTools.has(tool.name)
  if(profile.kind==='github')return githubTools.has(tool.name)
  if(profile.kind==='context7')return !!toolRole(profile,tool)
  return true
}

function checkedArgs(profile:Profile,tool:Tool,args:Record<string,unknown>){
  if(profile.kind==='browser')checkBrowserArgs(tool.name,args,new Set(profile.origins))
  if(profile.kind==='github'){
    const {owner,repo}=args
    if(typeof owner!=='string'||typeof repo!=='string'||!profile.repositories?.includes(`${owner}/${repo}`.toLowerCase()))
      fail('GitHub 查询仅可访问已授权的仓库',403)
  }
  if(profile.kind==='context7'){
    const role=toolRole(profile,tool),library=role==='resolve'?args.libraryName:args.libraryId
    if(typeof library!=='string'||!/^[\w@./+-]{1,130}$/.test(library)||typeof args.query!=='string'||
      !args.query.trim()||args.query.length>500||/[\r\n]|```|bearer\s|(?:api[_-]?key|token|password)\s*[:=]|[a-z]:\\/i.test(args.query)||
      Object.keys(args).some(key=>!['libraryName','libraryId','query','language'].includes(key)))
      fail('Context7 仅允许库名和简短的技术查询',403)
    if(args.language!==undefined&&(typeof args.language!=='string'||!(/^[\w+.# -]{1,35}$/.test(args.language))))fail('语言参数无效')
  }
}

function allowed(profile:Profile,tool:Tool,c:Core){
  const name=tool.name
  const projectId=c.thread.projectId??null
  if(profile.projectId&&profile.projectId!==projectId||c.principal&&c.principal.projectId!==projectId)return false
  const scoped=scopedName(profile.id,name)
  if(c.actor==='system'){
    if(!profile.allowBackground||approvalFor(profile,tool)||profile.kind==='browser'&&profile.persistent)return false
    const bg=c.principal?.backgroundAuth
    if(!bg)return false
    if(c.principal?.allowedToolsOverride&&!c.principal.allowedToolsOverride.has(scoped))return false
    if(c.principal?.executorKind==='subbot'){
      const grants=c.principal.subbotPermissions
      if(!profile.allowSubbots||!grants?.allowedPlugins.includes(profile.id)||!grants.allowedTools.includes(scoped)||!grants.allowExternalShare)return false
    }
    if(c.model&&!(projectId?c.model.shareProject:c.model.sharePersonal))return false
    return name!=='browser_take_screenshot'
  }
  if(c.backgroundProjectId!==undefined||!['user','subbot'].includes(c.actor))return false
  const subbot=c.principal?.executorKind==='subbot'
  const grants=c.principal?.subbotPermissions
  if(subbot&&(!grants?.allowedPlugins.includes(profile.id)||!grants.allowedTools.includes(scoped)||!grants.allowExternalShare||
      c.principal?.allowedToolsOverride&&!c.principal.allowedToolsOverride.has(scoped)))return false
  if(c.actor==='subbot'&&!subbot||c.actor==='user'&&c.principal&&c.principal.executorKind!=='main_bot')return false
  if((profile.kind==='stdio'||profile.kind==='http')&&c.actor!=='user'&&!(subbot&&profile.allowSubbots===true))return false
  if(c.model&&!(projectId?c.model.shareProject:c.model.sharePersonal))return false
  return name!=='browser_take_screenshot'||(!c.model||c.model.shareAttachments)&&(c.actor==='user'||grants?.allowHomeWrite===true)
}

function output(profile:Profile,tool:Tool,result:Awaited<ReturnType<Client['callTool']>>,c?:Core){
  const secret=tokenFor(profile),trim=(s:string)=>{
    const clean=secret?s.replaceAll(secret,'[已隐藏]'):s
    return profile.kind==='browser'?clean.replace(/\[[^\]\r\n]+\]\([^\r\n)]*maoqiu-browser-[^\r\n)]*\)/g,'[本次浏览器会话的临时输出]'):clean
  }
  const content:Array<Record<string,unknown>>=[],attachments:string[]=[]
  let total=0,truncated=false
  for(const item of result.content??[]){
    if(item.type==='image'&&profile.kind==='browser'&&c&&!result.isError&&item.mimeType==='image/png'&&item.data.length<2*1024*1024&&attachments.length<2){
      const bytes=Buffer.from(item.data,'base64')
      if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))){
        const projectId=c.thread.projectId??null
        const att=homeApi(c.db,{method:'POST',path:'/attachments',query:new URLSearchParams(),dataDir:c.dir,
          principal:{id:c.principal?.executorId??'main',owner:c.actor==='user',projects:projectId?[projectId]:[]},
          body:{name:'browser-screenshot.png',contentType:'image/png',data:bytes.toString('base64'),projectId}})
        attachments.push(att.id)
      }
    }else if(item.type==='text'&&total<4200){
      const value=trim(item.text),text=value.slice(0,4200-total)
      total+=text.length
      if(text.length<value.length)truncated=true
      content.push({type:'text',text})
    }else truncated=true
  }
  let structured:unknown
  if(result.structuredContent){
    const value=trim(JSON.stringify(result.structuredContent))
    if(value.length<=2000)structured=JSON.parse(value)
    else truncated=true
  }
  const screenshotFailed=tool.name==='browser_take_screenshot'&&c&&attachments.length===0
  const error=result.isError?{code:'mcp_tool_error',message:'MCP 服务报告工具失败'}:
    screenshotFailed?{code:'mcp_screenshot_missing',message:'没有生成可保存的 PNG 截图'}:undefined
  return {summary:error?.message??'MCP 调用完成',source:profile.id,tool:tool.name,content,structured,truncated,attachments,error}
}

const mcpWriteHint=/(?:write|create|update|delete|remove|edit|post|put|patch|send|publish|exec|run_cmd|shell|submit|click|type|fill|upload|transfer|pay)/i
function declaresReadOnly(tool:Tool){
  const annotations=(tool as unknown as {annotations?:{readOnlyHint?:boolean;destructiveHint?:boolean}})?.annotations
  return annotations?.destructiveHint!==true&&annotations?.readOnlyHint===true&&!mcpWriteHint.test(tool.name)
}
function toolContract(tool:Tool){
  return createHash('sha256').update(JSON.stringify([tool.name,tool.description,tool.inputSchema,tool.annotations])).digest('hex')
}
function approvalFor(profile:Profile,tool:Tool){
  if(profile.kind==='browser')return browserWrites.has(tool.name)
  if(profile.kind==='http'||profile.kind==='stdio'){
    if(profile.autoApproveReads===true&&declaresReadOnly(tool)&&
      profile.backgroundReadContracts?.[tool.name]===toolContract(tool))return false
    return true
  }
  return false
}

export function mcpHost(read:()=>McpProfiles,save:(profiles:McpProfiles)=>void,onChange:()=>void,safe:boolean,options:Options={}){
  const tools=new Map<string,RegisteredTool<Core>>(),catalogs=new Map<string,Catalog>(),errors=new Map<string,string>()
  const sessions=new Map<string,Promise<Session>>(),generations=new Map<string,AbortController>()
  let stopped=false
  const defaultIdleTimeoutMs=Math.max(100,options.idleTimeoutMs??5*60_000)
  const activeSessionCount=(id:string)=>[...sessions.keys()].filter(k=>k.startsWith(id+':')).length
  const idleSweep=setInterval(()=>{
    if(stopped)return
    const profiles=read()
    const nowMs=Date.now()
    for(const [key,pending] of [...sessions.entries()]){
      const profileId=key.split(':')[0]
      const profile=profiles[profileId]
      const limit=Math.max(100,profile?.idleTimeoutMs??defaultIdleTimeoutMs)
      void pending.then(s=>{
        if(s&&!s.closed&&!s.busy&&s.inFlight===0&&nowMs-s.lastUse>=limit){
          if(sessions.get(key)===pending){
            sessions.delete(key)
            void s.close()
          }
        }
      }).catch(()=>{})
    }
  },Math.min(30_000,Math.max(100,Math.floor(defaultIdleTimeoutMs/2))))
  idleSweep.unref()
  const profileSignal=(id:string)=>{
    if(!generations.has(id))generations.set(id,new AbortController())
    return generations.get(id)!.signal
  }
  async function closeKey(key:string){
    const pending=sessions.get(key)
    sessions.delete(key)
    await pending?.then(s=>s.close()).catch(()=>{})
  }
  async function revoke(id:string){
    generations.get(id)?.abort()
    generations.delete(id)
    await Promise.all([...sessions.keys()].filter(key=>key.startsWith(id+':')).map(closeKey))
  }
  function showError(id:string,e:unknown){
    const message=authStatus(e)?'MCP 等待授权，请检查凭据':(e as {status?:number})?.status
      ?(e as Error).message:'MCP 连接或调用失败，请检查服务/浏览器并重试'
    errors.set(id,message)
    return message
  }
  function updateCatalog(profile:Profile,catalog:Catalog,signal:AbortSignal,persist=true){
    if(signal.aborted||stopped)return
    const names=new Set<string>()
    const choice=catalog.tools.filter(tool=>{
      if(!eligible(profile,tool))return false
      const name=scopedName(profile.id,tool.name)
      if(names.has(name))return false
      names.add(name)
      try{toolEntry({name,description:'',parameters:tool.inputSchema,execute(){}});return true}catch{return false}
    })
    catalogs.set(profile.id,{...catalog,tools:choice})
    if(persist){
      const all=read()
      if(all[profile.id]){
        const cachedCatalog:CachedMcpCatalog={tools:choice,version:catalog.version,name:catalog.name,cachedAt:new Date().toISOString()}
        if(JSON.stringify(all[profile.id].cachedCatalog?.tools??null)!==JSON.stringify(choice)){
          try{save({...all,[profile.id]:{...all[profile.id],cachedCatalog}})}catch{}
        }
      }
    }
    refreshTools()
  }
  function refreshTools(){
    tools.clear()
    for(const profile of Object.values(read())){
      if(!profile.enabled||stopped||safe)continue
      for(const tool of catalogs.get(profile.id)?.tools??[]){
        if(!profile.tools.includes(tool.name))continue
        const name=scopedName(profile.id,tool.name),confirm=approvalFor(profile,tool)
        const entry=toolEntry<Core>({name,description:`${preset(profile.id)?.name??'MCP'} · ${(tool.description??tool.name).slice(0,260)}`,
          parameters:tool.inputSchema,async:true,confirm,allowed:c=>allowed(profile,tool,c),
          execute:(c,args)=>{
            if(tools.get(name)!==entry||!allowed(profile,tool,c))fail('MCP 工具授权已撤回或更新',403)
            return invoke(profile,tool,args,c.signal,c)
          }})
        tools.set(name,Object.assign(entry,{pluginId:profile.id,risk:confirm?'confirm':'read'}))
      }
    }
    onChange()
  }

  const browserProfilesBase=options.dataDir?join(options.dataDir,'browser-profiles'):join(tmpdir(),'maoqiu-browser-profiles')
  const persistentProfileDir=(profile:Profile)=>{
    const clean=(profile.profileName||profile.id).replace(/[^a-zA-Z0-9_-]/g,'-').slice(0,48)||'default'
    return join(browserProfilesBase,clean)
  }

  async function connectSession(profile:Profile,key:string,signal:AbortSignal):Promise<Session>{
    signal.throwIfAborted()
    const browser=profile.kind==='browser'?
      await openBrowserMcp(
        new Set(profile.origins),
        profile.writeOrigin,
        options.testOrigin,
        profile.persistent?{profileDir:persistentProfileDir(profile),downloadDir:profile.downloadDir}:undefined,
        options.getWebProxy
      ):undefined
    const pipe=browser??(profile.kind==='stdio'?await stdioTransport(profile):await httpTransport(profile,options))
    const client=new Client({name:'maoqiu-workbench',version:'1.0.0'},{listChanged:{tools:{onChanged(error,definitions){
      if(!error&&definitions&&profile.kind!=='browser')updateCatalog(profile,{tools:definitions,version:client.getServerVersion()?.version,
        name:client.getServerVersion()?.name},signal)
    }}}})
    let cleanup:Promise<void>|undefined
    const session:Session={client,browser,closed:false,lastUse:Date.now(),busy:true,inFlight:0,ready:Promise.resolve(),close(){
      session.closed=true
      cleanup??=(async()=>{
        const transport=pipe.transport
        if(transport instanceof StreamableHTTPClientTransport&&transport.sessionId){
          const end=transport.terminateSession().catch(()=>{})
          await new Promise<void>(resolve=>{const timer=setTimeout(resolve,350);void end.then(()=>{clearTimeout(timer);resolve()})})
        }
        await client.close().catch(()=>{})
        await pipe.close().catch(()=>{})
      })()
      return cleanup
    }}
    client.onclose=()=>{if(!session.closed){sessions.delete(key);void session.close()}}
    session.ready=(async()=>{
      try{
        signal.throwIfAborted()
        await client.connect(pipe.transport,{signal,timeout:7500})
        const listed=await client.listTools(undefined,{signal,timeout:7500,cacheMode:'bypass'})
        const version=client.getServerVersion()
        updateCatalog(profile,{tools:listed.tools,version:version?.version,name:version?.name},signal)
        errors.delete(profile.id)
      }catch(e){await session.close();throw e}
      finally{session.lastUse=Date.now();session.busy=false}
    })()
    // Management and chat await the same connection. Avoid an unhandled rejection during shutdown.
    void session.ready.catch(()=>{})
    return session
  }
  async function sessionFor(profile:Profile,key:string,signal:AbortSignal){
    const victims=profile.kind==='browser'?[...sessions].filter(([id])=>id.startsWith(profile.id+':')&&id!==key):[]
    for(const [id,pending] of victims){
      const session=await pending.catch(()=>null)
      if(session&&!session.busy&&Date.now()-session.lastUse>10*60_000){sessions.delete(id);await session.close()}
    }
    let pending=sessions.get(key)
    if(!pending){
      if(profile.kind==='browser'&&victims.length>=6&&[...sessions.keys()].filter(id=>id.startsWith(profile.id+':')).length>=6)
        fail('浏览器隔离会话已满，请关闭标签会话或稍后重试',409)
      pending=connectSession(profile,key,signal)
      sessions.set(key,pending)
    }
    try{
      const session=await pending
      await session.ready
      return session
    }catch(e){if(sessions.get(key)===pending)sessions.delete(key);throw e}
  }
  async function invoke(profile:Profile,tool:Tool,args:Record<string,unknown>,caller:AbortSignal,c?:Core){
    checkedArgs(profile,tool,args)
    const started=Date.now(),revokeSignal=profileSignal(profile.id),signal=AbortSignal.any([caller,revokeSignal,AbortSignal.timeout(25_000)])
    const key=profile.id+':'+(profile.kind==='browser'?(profile.persistent?'persistent':(c?JSON.stringify([c.principal?.executorId??'main',c.thread.projectId??null,c.thread.id]):'test')):'service')
    let session:Session|undefined,reserved=false
    try{
      session=await sessionFor(profile,key,revokeSignal)
      session.inFlight++
      signal.throwIfAborted()
      const actual=catalogs.get(profile.id)?.tools.find(item=>item.name===tool.name)
      if(!actual||toolContract(actual)!==toolContract(tool)||c&&(!read()[profile.id]?.enabled||!read()[profile.id]?.tools.includes(tool.name)||!allowed(profile,actual,c)))
        fail('MCP 工具已更新或撤权，请重新查看目录',409)
      if(session.browser){
        if(session.busy)fail('当前浏览器会话有操作正在执行',409)
        session.busy=reserved=true
        session.browser.allowWrite(tool.name==='browser_click'&&!!profile.writeOrigin)
      }
      const result=await session.client.callTool({name:tool.name,arguments:args},{signal,timeout:20_000,toolDefinition:actual})
      signal.throwIfAborted()
      return {...output(profile,tool,result,c),durationMs:Date.now()-started}
    }catch(e){
      if((signal.aborted||!(e as {status?:number})?.status)&&session&&(!session.browser||reserved)){
        sessions.delete(key)
        await session.close()
      }
      if(caller.aborted)throw caller.reason
      if(revokeSignal.aborted)fail('MCP 工具已撤权，正在执行的调用已中止',409)
      if(signal.aborted||e instanceof SdkError&&e.code===SdkErrorCode.RequestTimeout)fail('MCP 调用超时',504)
      if((e as {status?:number})?.status)throw e
      fail(showError(profile.id,e),502)
    }finally{
      if(session){
        session.inFlight=Math.max(0,session.inFlight-1)
        session.lastUse=Date.now()
        if(reserved){session.busy=false;session.browser?.allowWrite(false)}
      }
    }
  }

  function normalize(body:any,current?:Profile):Profile{
    const id=required(body.id,'MCP 插件 ID')
    if(!idPattern.test(id))fail('MCP 插件 ID 须以 mcp- 开头并使用短字母或数字标识')
    const kind=preset(id)?.kind??body.kind
    if(!['browser','github','context7','stdio','http'].includes(kind)||!preset(id)&&!['stdio','http'].includes(kind))fail('MCP 类型无效')
    if(current&&current.kind!==kind)fail('更换连接类型需先卸载旧配置',409)
    const config:Profile={id,kind,enabled:current?.enabled??false,tools:strings(body.tools??[],'工具名称'),
      ...(body.allowBackground===true?{allowBackground:true}:{}),
      ...(body.allowSubbots===true?{allowSubbots:true}:{}),
      ...(body.autoApproveReads===true?{autoApproveReads:true}:{}),
      ...(typeof body.idleTimeoutMs==='number'&&Number.isSafeInteger(body.idleTimeoutMs)&&body.idleTimeoutMs>=100&&body.idleTimeoutMs<=3_600_000?{idleTimeoutMs:body.idleTimeoutMs}:{}),
      ...(current?.cachedCatalog?{cachedCatalog:current.cachedCatalog}:{})}
    if(config.tools.some(tool=>!namePattern.test(tool)))fail('MCP 工具名称无效')
    if(body.projectId)config.projectId=required(body.projectId,'项目 ID')
    if(body.keyEnv){
      if(typeof body.keyEnv!=='string'||!/^MAOQIU_MCP_KEY_[A-Z0-9_]{1,40}$/.test(body.keyEnv)||!['http','github','context7'].includes(kind))
        fail('只接受 MAOQIU_MCP_KEY_ 开头的环境变量引用')
      config.keyEnv=body.keyEnv
    }
    if(kind==='http'){
      config.endpoint=required(body.endpoint,'MCP HTTPS 端点')
      config.endpoint=endpoint(config,options).href
    }
    if(kind==='stdio'){
      config.command=required(body.command,'本机可执行文件')
      if(!isAbsolute(config.command)||isUnc(config.command)||/[\r\n\0]/.test(config.command))fail('请输入本机可执行文件的绝对路径')
      config.args=strings(body.args??[],'启动参数',24)
    }
    if(kind==='github'){
      config.repositories=strings(body.repositories??[],'GitHub 仓库').map(name=>name.toLowerCase())
      if(!config.repositories.length||config.repositories.some(name=>!repoPattern.test(name)))fail('请选择至少一个 owner/repo 格式的只读仓库')
    }
    if(kind==='browser'){
      config.origins=strings(body.origins??[],'浏览器站点',16).map(value=>browserOrigin(value,options.testOrigin))
      if(!config.origins.length)fail('请至少配置一个可浏览的 HTTPS 站点')
      if(body.writeOrigin){
        config.writeOrigin=browserOrigin(required(body.writeOrigin,'表单写入站点'),options.testOrigin)
        if(!config.origins.includes(config.writeOrigin))fail('表单写入站点须包含在允许的站点中')
      }
      if(body.persistent===true){
        config.persistent=true
        if(typeof body.profileName==='string'&&body.profileName.trim()){
          const pn=body.profileName.trim()
          if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/.test(pn))fail('浏览器持久化 profileName 仅支持字母、数字、下划线和短横线')
          config.profileName=pn
        }
        if(typeof body.downloadDir==='string'&&body.downloadDir.trim()){
          const dd=body.downloadDir.trim()
          if(!isAbsolute(dd)||isUnc(dd)||/[\r\n\0]/.test(dd))fail('下载目录须为本机绝对路径')
          config.downloadDir=dd
        }
      }
    }
    return config
  }
  async function inspect(profile:Profile,signal:AbortSignal){
    const key=profile.id+':'+(profile.kind==='browser'?(profile.persistent?'persistent':'test'):'service')
    const lifetime=profileSignal(profile.id)
    try{
      signal.throwIfAborted()
      await sessionFor(profile,key,AbortSignal.any([signal,lifetime]))
      signal.throwIfAborted()
      return catalogs.get(profile.id)
    }catch(e){fail(showError(profile.id,e),authStatus(e)?401:502)}
  }

  return {tools,
    list(){
      const profiles=read()
      return [...new Set([...Object.keys(presets),...Object.keys(profiles)])].map(id=>{
        const profile=profiles[id],listing=catalogs.get(id),info=preset(id)
        let dependency:string|undefined
        if(info?.kind==='browser')try{browserLaunchOptions()}catch(e){dependency=(e as Error).message}
        if(info?.kind==='github'&&!tokenFor(profile??{id,kind:'github',enabled:false,tools:[]}))dependency='等待配置 GitHub 只读凭据'
        const activeCount=activeSessionCount(id)
        const runtimeState=!profile?.enabled?'disabled':errors.has(id)?'error':activeCount>0?'running':listing?'idle':'stopped'
        return {id,name:info?.name??id,kind:info?.kind??profile.kind,source:info?.source??profile?.endpoint??'本机 stdio',
          version:listing?.version??info?.version,config:profile,installed:!!profile,enabled:profile?.enabled===true,
          loaded:!!profile?.enabled&&!!listing&&!safe,runtimeState,activeSessions:activeCount,
          allowBackground:profile?.allowBackground===true,allowSubbots:profile?.allowSubbots===true,
          network:(info?.kind??profile.kind)!=='stdio',
          ownerOnly:['stdio','http'].includes(info?.kind??profile.kind)&&profile?.allowSubbots!==true,error:errors.get(id),dependency,
          tools:(listing?.tools??[]).map(tool=>({name:tool.name,id:scopedName(id,tool.name),description:tool.description?.slice(0,260),
            parameters:tool.inputSchema,granted:profile?.tools.includes(tool.name),confirm:profile?approvalFor(profile,tool):false,
            eligibleRead:['stdio','http'].includes(profile?.kind??'')&&declaresReadOnly(tool),
            approvedRead:profile?.backgroundReadContracts?.[tool.name]===toolContract(tool)}))}
      })
    },
    async manage(body:any,signal:AbortSignal){
      if(stopped||safe)fail('安全模式或关闭期间，MCP 已暂停',409)
      const id=required(body.id,'MCP 插件 ID'),current=read()[id]
      if(!idPattern.test(id))fail('MCP 插件 ID 无效')
      if(body.action==='mcp_configure'){
        const next=normalize(body,current)
        if(!current&&Object.keys(read()).length>=18)fail('最多配置 18 个 MCP 服务')
        if(body.authorize!==true)fail('MCP 配置需要所有者授权',403)
        const listing=catalogs.get(id)
        if(next.tools.length&&listing&&next.tools.some(name=>!listing.tools.some(t=>t.name===name)))fail('请从实际发现的 MCP 工具中授权',403)
        const keepCatalog=current&&['kind','command','args','endpoint','keyEnv'].every(
          key=>JSON.stringify(current[key as keyof Profile])===JSON.stringify(next[key as keyof Profile]))
        const keepGrant=keepCatalog&&current.projectId===next.projectId
        if(!keepCatalog)delete next.cachedCatalog
        if(body.autoApproveReadTools!==undefined){
          const names=strings(body.autoApproveReadTools,'已审查的只读工具')
          if(names.length&&(!keepGrant||!listing||!next.autoApproveReads))fail('请先发现当前连接工具，再明确授权只读工具',409)
          next.backgroundReadContracts=Object.fromEntries(names.map(name=>{
            const tool=listing?.tools.find(item=>item.name===name)
            if(!tool||!next.tools.includes(name)||!declaresReadOnly(tool))fail('请选择已发现、已授权并确认为只读的 MCP 工具',403)
            return [name,toolContract(tool)]
          }))
        }else if(keepGrant&&next.autoApproveReads&&current.backgroundReadContracts){
          next.backgroundReadContracts=Object.fromEntries(Object.entries(current.backgroundReadContracts).filter(([name])=>next.tools.includes(name)))
        }
        save({...read(),[id]:next})
        if(!keepCatalog)catalogs.delete(id)
        refreshTools()
        await revoke(id)
        errors.delete(id)
        if(next.enabled){
          if(keepCatalog&&next.cachedCatalog?.tools?.length){
            updateCatalog(next,{tools:next.cachedCatalog.tools,version:next.cachedCatalog.version,name:next.cachedCatalog.name},profileSignal(id),false)
          }else{
            void inspect(next,profileSignal(id)).catch(()=>{})
          }
        }
        return {id,configured:true,enabled:next.enabled}
      }
      if(!current)fail('请先配置 MCP 服务',409)
      if(body.action==='mcp_test'){
        try{
          const listed=await inspect(current,signal)
          if(!body.tool)return {id,version:listed?.version,tools:listed?.tools,called:false}
          const tool=listed?.tools.find(tool=>tool.name===body.tool)
          if(!tool||!current.tools.includes(tool.name))fail('请先授权要测试的 MCP 工具',403)
          if(approvalFor(current,tool)&&current.kind==='browser')fail('互动测试请在聊天的确认流程中运行',403)
          if(approvalFor(current,tool)&&body.confirmed!==true)fail('此测试需要所有者确认实际调用',403)
          const entry=toolEntry({name:'test',description:'',parameters:tool.inputSchema,execute(){}})
          const args=parseTool(entry,JSON.stringify(body.arguments??{}))
          return {...await invoke(current,tool,args,signal),called:true}
        }finally{
          if(current.kind==='browser')await closeKey(id+':'+(current.persistent?'persistent':'test'))
          else if(!current.enabled)await revoke(id)
        }
      }
      if(body.action==='mcp_browser_reset_profile'){
        if(current.kind!=='browser')fail('仅浏览器 MCP 支持重置持久化配置',409)
        await revoke(id)
        const dir=persistentProfileDir(current)
        const res=await resetPersistentBrowserProfile(dir,browserProfilesBase)
        return {id,reset:true,...res}
      }
      if(!['mcp_enable','mcp_disable','mcp_uninstall'].includes(body.action))fail('未知 MCP 管理操作')
      const profiles={...read()}
      if(body.action==='mcp_enable'){
        if(!current.tools.length)fail('请先授权至少一个实际工具',409)
        const listing=await inspect(current,signal)
        if(!listing||current.tools.some(name=>!listing.tools.some(tool=>tool.name===name)))fail('部分工具已不可用，请重新发现并授权',409)
        profiles[id]={...current,enabled:true,cachedCatalog:{tools:listing.tools,version:listing.version,name:listing.name,cachedAt:new Date().toISOString()}}
      }else if(body.action==='mcp_disable')profiles[id]={...current,enabled:false}
      else{delete profiles[id];catalogs.delete(id);errors.delete(id)}
      save(profiles)
      refreshTools()
      if(body.action!=='mcp_enable')await revoke(id)
      else if(current.kind==='browser')await closeKey(id+':'+(current.persistent?'persistent':'test'))
      return {id,enabled:profiles[id]?.enabled??false,installed:!!profiles[id]}
    },
    start(){
      if(safe)return
      for(const profile of Object.values(read())){
        if(!profile.enabled)continue
        if(profile.cachedCatalog?.tools?.length){
          // Lazy catalog restore: discoverable immediately without eagerly spawning child processes.
          updateCatalog(profile,{tools:profile.cachedCatalog.tools,version:profile.cachedCatalog.version,name:profile.cachedCatalog.name},profileSignal(profile.id),false)
        }else{
          void inspect(profile,profileSignal(profile.id)).catch(()=>{})
        }
      }
    },
    async close(){
      stopped=true
      clearInterval(idleSweep)
      refreshTools()
      await Promise.all([...generations.keys()].map(revoke))
    }
  }
}
