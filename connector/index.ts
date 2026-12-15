import {existsSync,mkdirSync,readFileSync,writeFileSync,realpathSync} from 'node:fs'
import {basename,isAbsolute,resolve,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {accountRuntimeKey,agentCommand,agentHome,agentHomeVariable,agentRuntimeKey,agentRuntimeScope} from '../contracts/agent-runtime.ts'
import WebSocket from 'ws'
import {registry} from './adapters/index.ts'
import {runKeyedSerializedOperation} from './keyed-serialized-operations.ts'
import {Store,type ReceiptStatus} from './store.ts'
import {grantFiles} from './grant-files.ts'
import type {Command,Instance,Adapter,Run,Input,Capabilities} from './types.ts'

const configPath=process.argv[2]||'connector/config.example.json'
const config=JSON.parse(readFileSync(configPath,'utf8').replace(/^\uFEFF/,''))
const expectedScopes=new Map<string,string>(Object.entries(JSON.parse(process.env.MAOQIU_EXPECTED_AGENT_SCOPES||'{}')))
const token=process.env.NODE_TOKEN
if(!token) throw new Error('需要设置 NODE_TOKEN')
const url=new URL(process.env.MAOQIU_NODE_URL||config.url)
const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname)
const desktopGeneration=process.env.MAOQIU_CONNECTOR_GENERATION
if(!(url.protocol==='wss:' || url.protocol==='ws:' && loopback)) throw new Error('跨机连接需要 wss://')
const baseUrl=new URL('/api/v1/',url)
baseUrl.protocol=url.protocol==='wss:'?'https:':'http:'
const stateDir=resolve(config.stateDir)
mkdirSync(stateDir,{recursive:true,mode:0o700})
const store=new Store(join(stateDir,'connector.sqlite'))
type Entry={config:Instance,adapter?:Adapter,caps:Capabilities,runtimeScopeId?:string,error?:string,restart?:NodeJS.Timeout,
  generation:number,starting?:Promise<void>}
const instances=new Map<string,Entry>()
const running=new Map<string,{run:Run,adapter:Adapter}>()
const preparing=new Map<string,{command:Command,adapter:Adapter,cancelled:boolean,started:boolean}>()
const handling=new Set<string>()
const occupied=new Set<string>()
const workspaceTails=new Map<string,Promise<void>>()
const grantCleanups=new Set<()=>void>()
const credentials=grantFiles()
try{credentials.sweep()}catch{console.warn('连接器无法检查过期的临时凭据')}
let ws:WebSocket|undefined
let stopping=false
let atHandoff=false
let pendingFrames=0
function send(frame:object) {
  if(ws?.readyState===WebSocket.OPEN) ws.send(JSON.stringify(frame))
}
function receipt(commandId:string,status:ReceiptStatus,detail='') {
  store.status(commandId,status,detail)
  send({type:'receipt',commandId,status,detail})
}
function emit(c:Command,kind:string,data:any) {
  const event=store.emit(c,kind,data)
  if(event) send({type:'event',event})
}
async function input(c:Command):Promise<Input> {
  const files:Input['files']=[]
  for(const a of c.payload.attachments??c.payload.attachmentIds??[]) {
    const id=typeof a==='string'?a:a.id
    const address=new URL('attachments/'+encodeURIComponent(id),baseUrl)
    address.searchParams.set('commandId',c.id)
    const res=await fetch(address,{headers:{Authorization:'Bearer '+token,'X-Node-Id':config.nodeId},redirect:'error',signal:AbortSignal.timeout(30000)})
    if(!res.ok) throw new Error('附件下载失败 '+res.status)
    const file:any=await res.json()
    if(file.id!==id || typeof file.data!=='string') throw new Error('附件响应 ID 或内容无效')
    const bytes=Buffer.from(file.data,'base64')
    if(bytes.length!==file.size) throw new Error('附件大小不一致')
    const dir=join(stateDir,'attachments',createHash('sha256').update(id).digest('hex'))
    mkdirSync(dir,{recursive:true,mode:0o700})
    const name=basename(String(file.name)).replace(/[^\p{L}\p{N}_. -]/gu,'_').slice(0,120)||'file'
    const path=join(dir,'item-'+name)
    writeFileSync(path,bytes,{mode:0o600})
    files.push({id,name,path,mime:file.contentType||'application/octet-stream'})
  }
  const communication=c.payload.communication
  if(communication?.verbatim){
    const text=c.payload.inputText??String(c.payload.text??'')
    const context=String(c.payload.text??'').slice(text.length)+(c.payload.materials?.length?'\n显式引用\n'+JSON.stringify(c.payload.materials):'')
    return {text,context,files}
  }
  const prefix=communication&&communication.type!=='user_message'?'工作台通信 '+JSON.stringify({
    from:communication.sender,to:communication.recipient,type:communication.type,taskId:c.taskId,runId:c.runId,
    projectId:c.projectId??null,replyTo:communication.replyTo,sourceMessageId:communication.sourceMessageId,
    userOriginal:communication.sender.kind==='user'&&communication.type==='user_message'
  })+'\n\n':''
  const stage=communication?.managed
  const instruction=stage?'\n\n本次托管仅对当前运行有效，用户接管或本轮结束即失效，不影响后续直聊。约定终点：'+stage.endpoint+
    '。连续执行至该终点，不定时汇报、不为汇报停工。仅在有实质进展时可顺手单独输出一行 JSON，如 {"type":"progress","summary":"已完成检查","current":"继续修正"}。'+
    '额外发现用 notice。能继续的问题用 question 并继续其余工作，确实无法推进用 blocked 说明原因并结束本轮。仅在约定阶段结束时用 checkpoint，最终交付用 delivery，列出可核验的成果、风险、缺口。报告无需等待回复，格式不影响执行。':''
  return {text:prefix+String(c.payload.text??'')+instruction,files}
}
const helper=fileURLToPath(new URL('../scripts/project-api.ts',import.meta.url))
function grant(c:Command,i:Input) {
  if(c.payload.communication?.verbatim)return ()=>{}
  const access=c.payload.homeAccess
  const communication=c.payload.communicationAccess
  if(!access&&!communication) return ()=>{}
  const files=credentials.create()
  const dir=files.dir
  const path=join(dir,'project.json'),report=join(dir,'communication.json')
  const cleanup=()=>{
    grantCleanups.delete(cleanup)
    try{files.dispose()}catch{console.warn('连接器无法清理临时凭据，将在重启后重新检查')}
  }
  try {
    grantCleanups.add(cleanup)
    const credentials={baseUrl:baseUrl.href.replace(/\/$/,'')}
    if(access){
      files.write('project.json',{...credentials,token:access.token,projectId:access.projectId})
      const permission=access.permission??'read'
      i.text+='\n\n本次运行拥有项目 '+access.projectId+' 的资料权限（'+permission+'）。读取简报：node "'+helper+'" "'+path+'" GET /projects/'+encodeURIComponent(access.projectId)+'/brief 。请勿读取或输出凭据文件内容。'
    }
    if(communication)files.write('communication.json',{...credentials,token:communication.token})
    if(c.taskId&&c.payload.communication?.type!=='user_message')i.text+='\n向小毛球报告：node "'+helper+'" "'+(communication?report:path)+'" POST /runs/'+encodeURIComponent(c.runId)+
      '/communication <JSON> ，可选提交 kind（question、progress、notice、blocked、checkpoint、handoff、delivery 或 request）、text 和唯一 requestId。仅代表本次 Bot 汇报，不能视作用户验收。工作台会保留原生最终回复。接口不可用时无需重试或申请扩大权限。'
  } catch(e){cleanup();throw e}
  return cleanup
}
async function handle(c:Command) {
  if(!c.id || !c.instanceId || !c.runId || !c.threadId || !c.payload) throw new Error('节点命令缺少标识')
  let prior
  try{prior=store.command(c)}catch(e:any){
    const detail=String(e.message||e).slice(0,1000)
    if(e.code==='COMMAND_CONFLICT')send({type:'command_conflict',commandId:c.id,detail})
    else send({type:'receipt',commandId:c.id,status:'failed',detail:'连接器未能持久化原生命令'})
    return
  }
  if(prior) {send({type:'receipt',commandId:c.id,status:prior.status,detail:prior.detail});return}
  handling.add(c.id)
  const inst=instances.get(c.instanceId)
  let started=false
  let locked=false
  let cleanup=()=>{}
  try {
    receipt(c.id,'received')
    if(!inst?.adapter || !inst.caps.availableActions.includes(c.kind)) throw new Error('实例离线或不支持该操作')
    if(c.workspaceRef!==inst.config.workspaceRef || c.profileId!==inst.config.profileId) throw new Error('命令的工作区或 profile 与节点不一致')
    const adapter=inst.adapter
    const scopedCodex=inst.config.adapterKey==='codex'
    if(scopedCodex&&!c.runtimeScopeId||c.runtimeScopeId&&c.runtimeScopeId!==inst.runtimeScopeId)throw Error('原生命令的账号或供应商范围无法核对')
    if(c.kind==='run'||c.kind==='prepare') {
      if(preparing.has(c.runId)||running.has(c.runId))throw Error('运行已经排队或已启动')
      const pending={command:c,adapter,cancelled:false,started:false}
      preparing.set(c.runId,pending)
      const path=inst.config.workspaceRef
      const key=process.platform==='win32'?path.toLowerCase():path
      await runKeyedSerializedOperation(workspaceTails,key,async()=>{
        if(pending.cancelled)return
        if(stopping||inst.adapter!==adapter)throw Error('原生进程已断开，指令尚未发送')
        if(occupied.has(c.threadId)) throw new Error('话题正在处理上一轮输入')
        occupied.add(c.threadId);locked=true
        const runtimeKey=await checkedRuntime(inst,adapter,c.runtimeScopeId)
        if(pending.cancelled)return
        const bound=store.binding(c,inst.config.workspaceRef,runtimeKey,scopedCodex)
        if(c.payload.sessionId && c.payload.sessionId!==bound) throw new Error('请求不属于本节点绑定的会话')
        const incoming=c.kind==='prepare'?c.payload.importSessionId:undefined
        const op=c.kind==='prepare'?c.payload.nativeOperation:undefined
        if(op?.action==='release'){
          const busy=[...running.values()].some(value=>value.run.command.threadId===op.sourceThreadId)||
            [...preparing.values()].some(value=>value.command.threadId===op.sourceThreadId&&value.command.id!==c.id)
          if(!inst.caps.sessionList||op.sourceThreadId!==c.threadId||bound!==op.sourceSessionId||busy)
            throw Error('原生绑定的会话、范围或运行状态已变化')
          const event=store.release(c,inst.config.workspaceRef,runtimeKey,op.sourceSessionId,scopedCodex)
          send({type:'event',event})
          receipt(c.id,'done')
          return
        }
        if(op){
          if(!adapter.sessionAction||!inst.caps.nativeActions?.includes(op.action)||
            store.binding({...c,threadId:op.sourceThreadId},inst.config.workspaceRef,runtimeKey,scopedCodex)!==op.sourceSessionId||
            (op.action==='fork'?bound||op.sourceThreadId===c.threadId:bound!==op.sourceSessionId))throw Error('原生操作能力或来源绑定不匹配')
          started=true
          pending.started=true
          store.submit(c.id)
          emit(c,'accepted',op.action==='fork'?{}:{sessionId:op.sourceSessionId})
          const sessionId=await adapter.sessionAction(op.action,op.sourceSessionId)
          if(op.action==='fork')store.bind(c,inst.config.workspaceRef,sessionId,runtimeKey,scopedCodex)
          emit(c,'completed',{sessionId,nativeAction:op.action})
          receipt(c.id,'done')
          return
        }
        if(incoming&&(bound&&bound!==incoming||!inst.caps.sessionImport||!adapter.importSession))throw Error('当前绑定或原生协议无法导入此会话')
        pending.started=true
        store.submit(c.id)
        if(c.kind==='prepare')emit(c,'accepted',{})
        const sessionId=incoming&&!bound?await adapter.importSession!(incoming):await adapter.open(bound)
        if(stopping||inst.adapter!==adapter)throw Error('原生进程已断开，指令尚未发送')
        store.bind(c,inst.config.workspaceRef,sessionId,runtimeKey,scopedCodex)
        if(pending.cancelled)return
        const run:Run={command:c,sessionId,emit:(kind,data)=>emit(c,kind,data)}
        if(c.kind==='prepare'){
          run.emit('model_state',{sessionId,...adapter.describeModels?.(sessionId)})
          run.emit('completed',{sessionId})
        }else{
          const material=await input(c)
          if(pending.cancelled)return
          if(stopping||inst.adapter!==adapter) throw Error('原生进程已断开，输入尚未发送')
          if(scopedCodex)await checkedRuntime(inst,adapter,c.runtimeScopeId)
          if(pending.cancelled)return
          cleanup=grant(c,material)
          running.set(c.runId,{run,adapter})
          preparing.delete(c.runId)
          store.submit(c.id)
          started=true
          await adapter.run(run,material)
        }
      })
    } else {
      const pending=preparing.get(c.runId)
      if(c.kind==='cancel'&&pending?.adapter===adapter&&pending.command.threadId===c.threadId&&
        pending.command.instanceId===c.instanceId&&pending.command.projectId===c.projectId){
        if(pending.started)throw Error('原生准备操作已开始，无法安全撤销，请等待回执或核对节点状态')
        pending.cancelled=true
        emit(pending.command,'cancelled',{text:'排队中的原生操作已取消，尚未调用原生端'})
        receipt(pending.command.id,'done')
        receipt(c.id,'done')
        return
      }
      const target=running.get(c.runId),run=target?.run
      if(!run || target.adapter!==adapter || run.command.threadId!==c.threadId || run.command.instanceId!==c.instanceId ||
        (c.payload.sessionId!==run.sessionId && !(c.kind==='cancel'&&!c.payload.sessionId)) || c.projectId!==run.command.projectId ||
        (c.payload.nativeRunId && c.payload.nativeRunId!==run.nativeRunId)) throw new Error('该运行不再接收控制命令')
      const material=c.kind==='steer'?await input(c):undefined
      if(scopedCodex)await checkedRuntime(inst,adapter,c.runtimeScopeId)
      if(inst.adapter!==adapter || running.get(c.runId)!==target) throw Error('原运行已结束或已断开')
      store.submit(c.id)
      started=true
      switch(c.kind) {
        case 'steer': await adapter.steer!(run,material!); break
        case 'cancel': await adapter.cancel(run); break
        case 'answer': await adapter.answer(run,String(c.payload.requestId),String(c.payload.choice)); break
        default: throw new Error('未知命令')
      }
    }
    const result=store.saved(c.id)
    receipt(c.id,result?.status==='failed'?'failed':'done',result?.detail||'')
  } catch(e:any) {
    const result=store.saved(c.id)
    if(result?.status==='done'||result?.status==='failed'){
      receipt(c.id,result.status,result.detail||'')
      return
    }
    const detail=String(e.message||e).slice(0,1200)
    const uncertain=started && !Number.isInteger(e.code)
    if((c.kind==='run'||c.kind==='prepare') && !uncertain) emit(c,'failed',{text:detail})
    receipt(c.id,uncertain?'uncertain':'failed',detail)
  } finally {
    handling.delete(c.id)
    if(preparing.get(c.runId)?.command===c)preparing.delete(c.runId)
    if(locked) {running.delete(c.runId);occupied.delete(c.threadId)}
    cleanup()
  }
}
async function runtimeIdentity(inst:{config:Instance,adapter?:Adapter}) {
  const account=await inst.adapter?.identity?.()
  const runtimeKey=inst.config.runtimeKey??''
  return accountRuntimeKey(runtimeKey,account)
}
async function checkedRuntime(entry:Entry,adapter:Adapter,expected=entry.runtimeScopeId){
  const runtime=await runtimeIdentity({config:entry.config,adapter})
  if(stopping||entry.adapter!==adapter)throw Error('原生进程已断开，指令尚未发送')
  if(expected&&agentRuntimeScope(runtime)!==expected)throw Error('原生账号、供应商或 profile 已变化。请恢复原配置或使用新实例 ID')
  return runtime
}
async function recover(inst:Entry) {
  for(const row of store.pending(inst.config.id)) {
    if(handling.has(row.id))continue
    const c:Command=JSON.parse(row.body)
    if(row.submitted===0){
      const detail=c.kind==='prepare'?'连接中断，请重新读取会话模型':'原生进程中断，指令尚未发送'
      if(c.kind==='run'||c.kind==='prepare')emit(c,'failed',{text:detail,notDispatched:true})
      store.status(c.id,'failed',detail)
      continue
    }
    let verified=false
    try {
      const adapter=inst.adapter
      const scopedCodex=inst.config.adapterKey==='codex'
      if(c.kind==='run' && adapter?.inspect && (!scopedCodex||c.runtimeScopeId)){
        const runtime=await checkedRuntime(inst,adapter,c.runtimeScopeId)
        const sessionId=store.binding(c,inst.config.workspaceRef,runtime,scopedCodex)
        const saved=store.db.prepare('SELECT native FROM runs WHERE id=?').get(c.runId)
        if(sessionId && typeof saved?.native==='string')
          verified=await adapter.inspect({command:c,sessionId,nativeRunId:saved.native,emit:(kind,data)=>emit(c,kind,data)})
      }
    } catch {}
    if(!verified) store.status(c.id,'uncertain','原生进程中断，送达待核对')
  }
}
const offline=():Capabilities=>({availableActions:[],history:false,resume:false})
function retry(entry:Entry) {
  if(stopping||atHandoff||entry.restart)return
  entry.restart=setTimeout(()=>{
    entry.restart=undefined
    void startAdapter(entry,true)
  },2000)
}
async function startAdapter(entry:Entry,restarting=false) {
  if(stopping||atHandoff)return
  if(entry.starting)return entry.starting
  const generation=entry.generation+1
  entry.generation=generation
  const starting=startAdapterOnce(entry,restarting,generation)
  entry.starting=starting
  try{await starting}
  finally{if(entry.starting===starting)entry.starting=undefined}
}
async function startAdapterOnce(entry:Entry,restarting:boolean,generation:number) {
  if(stopping)return
  const instance=entry.config
  let adapter:Adapter|undefined
  let ready=false
  try {
    const registration=registry.get(instance.adapterKey)
    if(!registration)throw Error('未注册原生连接器：'+instance.adapterKey)
    if(registration.localOnly&&!loopback)throw Error('该原生账号只支持同机运行')
    if(isAbsolute(instance.command)&&!existsSync(instance.command))throw Error('找不到配置的 Agent 可执行程序')
    instance.workspaceRef=realpathSync(instance.workspaceRef)
    const key=agentHomeVariable(instance.adapterKey)!
    const home=agentHome(instance.adapterKey,instance.env)!
    instance.env={...instance.env,[key]:home}
    instance.runtimeKey=agentRuntimeKey(instance.profileId??'default',home,instance.command,instance.args)
    adapter=new registration.create(instance)
    entry.adapter=adapter
    adapter.onDisconnect(error=>{
      if(entry.generation!==generation||entry.adapter!==adapter)return
      entry.error=error.message
      entry.caps=offline()
      entry.adapter=undefined
      if(ready&&!stopping)ws?.terminate()
      if(ready||restarting)retry(entry)
    })
    const caps=await adapter.probe()
    entry.runtimeScopeId=agentRuntimeScope(await checkedRuntime(entry,adapter,expectedScopes.get(instance.id)??entry.runtimeScopeId))
    await recover(entry)
    if(stopping||entry.generation!==generation)return
    if(entry.adapter!==adapter)throw Error(entry.error??'原生进程已断开')
    entry.caps=caps
    entry.error=undefined
    ready=true
    if(restarting)ws?.terminate()
  } catch(e:any) {
    if(stopping||entry.generation!==generation){adapter?.close();return}
    entry.adapter=undefined
    entry.error=String(e.message)
    adapter?.close()
    await recover(entry)
    if(restarting)retry(entry)
  }
}
for(const instance of config.instances as Instance[]) {
  if(instances.has(instance.id)) throw new Error('实例 ID 重复')
  instance.workspaceRef=resolve(instance.workspaceRef)
  instance.profileId=instance.profileId??'default'
  instance.command=agentCommand(instance.adapterKey,instance.command)
  instances.set(instance.id,{config:instance,caps:offline(),generation:0})
}
function buildRegistration(entry:Entry){
  const {config:i,caps,error,adapter}=entry
  const runtimeScopeId=adapter&&entry.runtimeScopeId
  return {id:i.id,name:i.name,workspaceRef:i.workspaceRef,profileId:i.profileId,adapterKey:i.adapterKey,
    ...(runtimeScopeId?{runtimeScopeId}:{}),...caps,nativeBindingRelease:caps.sessionList===true,
    usage:typeof entry.adapter?.readUsage==='function'&&caps.usage!==false,error,online:!!runtimeScopeId&&!error}
}
async function reloadSingleInstance(instanceId:string,allowScopeChange=false){
  const entry=instances.get(instanceId)
  if(!entry)return {ok:false,error:'连接器未注册此实例'}
  const busy=[...running.values()].some(v=>v.run.command.instanceId===instanceId)||
    [...preparing.values()].some(v=>v.command.instanceId===instanceId)
  if(busy)return {ok:false,error:'实例正在运行任务，已推迟局部重载'}
  if(entry.restart){clearTimeout(entry.restart);entry.restart=undefined}
  try{
    const freshConfig=JSON.parse(readFileSync(configPath,'utf8').replace(/^\uFEFF/,''))
    const freshInst=Array.isArray(freshConfig?.instances)?freshConfig.instances.find((x:any)=>x&&x.id===instanceId):null
    if(freshInst&&freshInst.adapterKey===entry.config.adapterKey){
      entry.config.codexProviderMode=freshInst.codexProviderMode
      entry.config.env=freshInst.env
      if(Array.isArray(freshInst.args))entry.config.args=freshInst.args
      if(typeof freshInst.command==='string'&&freshInst.command)entry.config.command=agentCommand(entry.config.adapterKey,freshInst.command)
    }
  }catch{}
  const prevAdapter=entry.adapter
  const prevScope=entry.runtimeScopeId
  const prevExpected=expectedScopes.get(instanceId)
  entry.generation+=1
  entry.adapter=undefined
  entry.error=undefined
  // Only relax scope pin when the authorized apply flow explicitly allows a verified provider/mode change!
  if(allowScopeChange){
    entry.runtimeScopeId=undefined
    expectedScopes.delete(instanceId)
  }else if(prevScope){
    expectedScopes.set(instanceId,prevScope)
  }
  try{prevAdapter?.close()}catch{}
  await startAdapter(entry,false)
  const registration=buildRegistration(entry)
  if(!registration.online && allowScopeChange && prevExpected){
    expectedScopes.set(instanceId,prevExpected)
  }
  return {ok:Boolean(registration.online&&!entry.error),error:entry.error,registration}
}
function connect(){
  if(stopping) return
  ws=new WebSocket(url,{headers:{Authorization:'Bearer '+token,'X-Node-Id':config.nodeId,
    ...(loopback&&config.nodeId==='local'&&desktopGeneration?{'X-Maoqiu-Connector-Generation':desktopGeneration}:{})},
    maxPayload:4*1024*1024,handshakeTimeout:15000})
  ws.on('open',async()=>{
    const socket=ws
    const registrations=[...instances.values()].map(buildRegistration)
    if(ws!==socket||socket?.readyState!==WebSocket.OPEN)return
    send({type:'hello',nodeId:config.nodeId,receiptLookup:true,cancelBeforeStart:true,scopedCommands:true,nativeBindingProofs:loopback,instances:registrations})
    for(const row of store.db.prepare('SELECT event FROM outbox ORDER BY rowid').iterate()) send({type:'event',event:JSON.parse(String(row.event))})
    for(const row of store.db.prepare('SELECT c.id,c.status,c.detail FROM commands c LEFT JOIN receipt_acks a ON c.id=a.id WHERE c.status IS NOT a.status ORDER BY c.rowid').iterate()) send({type:'receipt',commandId:row.id,status:row.status,detail:row.detail})
  })
  ws.on('message',async bytes=>{
    pendingFrames++
    try{
      const frame=JSON.parse(bytes.toString())
      if(frame.type==='command') await handle(frame.command)
      else if(frame.type==='verify_native_bindings'&&loopback&&Array.isArray(frame.bindings)&&frame.bindings.length<=200){
        const bindings=frame.bindings.flatMap((proof:any)=>{
          if(!proof||typeof proof.instance!=='string'||typeof proof.thread!=='string'||typeof proof.workspace!=='string'||typeof proof.session!=='string'||
            instances.get(proof.instance)?.config.adapterKey!=='codex')return []
          const scope=store.bindingProof(proof.thread,proof.instance,proof.workspace,proof.session)
          return scope?[{thread:proof.thread,instance:proof.instance,workspace:proof.workspace,session:proof.session,scope}]:[]
        })
        if(bindings.length)send({type:'native_binding_proofs',bindings})
      }
      else if(frame.type==='read_history'&&typeof frame.id==='string'){
        const entry=instances.get(frame.instanceId),socket=ws
        try{
          const adapter=entry?.adapter
          if(!entry?.caps.nativeHistory||!adapter?.readHistory||entry.config.workspaceRef!==frame.workspaceRef||
            entry.config.profileId!==frame.profileId||!frame.sessionId)throw Error('原生历史绑定不匹配')
          const runtime=await checkedRuntime(entry,adapter,frame.runtimeScopeId||undefined)
          if(store.binding(frame,entry.config.workspaceRef,runtime,entry.config.adapterKey==='codex')!==frame.sessionId)throw Error('原生历史绑定不匹配')
          const page=await adapter.readHistory(frame.sessionId,frame.before)
          if(ws===socket)send({type:'history',id:frame.id,...page})
        }catch{if(ws===socket)send({type:'history',id:frame.id,error:true})}
      }
      else if(frame.type==='list_sessions'&&typeof frame.id==='string'){
        const entry=instances.get(frame.instanceId),adapter=entry?.adapter
        if(!entry?.caps.sessionList||!adapter?.listSessions||entry.config.workspaceRef!==frame.workspaceRef||entry.config.profileId!==frame.profileId){
          send({type:'sessions',id:frame.id,error:true});return
        }
        const socket=ws
        try{
          await checkedRuntime(entry,adapter,frame.runtimeScopeId||undefined)
          const result=await adapter.listSessions(frame.cursor)
          if(ws===socket)send({type:'sessions',id:frame.id,...result})
        }catch{if(ws===socket)send({type:'sessions',id:frame.id,error:true})}
      }
      else if(frame.type==='read_usage'&&typeof frame.id==='string'){
        const entry=instances.get(frame.instanceId),adapter=entry?.adapter,socket=ws
        try{
          if(!entry||!adapter?.readUsage||entry.config.workspaceRef!==frame.workspaceRef||entry.config.profileId!==frame.profileId)
            throw Error('原生额度范围不匹配')
          if(!frame.runtimeScopeId)throw Error('缺少原生额度账号范围')
          await checkedRuntime(entry,adapter,frame.runtimeScopeId)
          const items=await adapter.readUsage()
          if(ws===socket)send({type:'usage',id:frame.id,items})
        }catch{if(ws===socket)send({type:'usage',id:frame.id,error:true})}
      }
      else if(frame.type==='reload_instance'&&typeof frame.id==='string'&&typeof frame.instanceId==='string'){
        const socket=ws
        const result=await reloadSingleInstance(frame.instanceId,frame.allowScopeChange===true)
        if(ws===socket)send({type:'instance_reloaded',id:frame.id,...result})
      }
      else if(frame.type==='inspect_command'&&typeof frame.commandId==='string'){
        let saved=store.saved(frame.commandId)
        if(!saved){send({type:'receipt_missing',commandId:frame.commandId});return}
        const command:Command=JSON.parse(saved.body)
        const entry=instances.get(command.instanceId)
        if(saved.status==='uncertain'&&entry?.adapter&&!handling.has(command.id)){
          await recover(entry)
          saved=store.saved(command.id)!
        }
        for(const row of store.db.prepare("SELECT event FROM outbox WHERE json_extract(event,'$.commandId')=? ORDER BY rowid").all(command.id))
          send({type:'event',event:JSON.parse(String(row.event))})
        send({type:'receipt',commandId:command.id,status:saved.status,detail:saved.detail})
      }
      else if(frame.type==='ack' && typeof frame.key==='string') store.db.prepare('DELETE FROM outbox WHERE key=?').run(frame.key)
      else if(frame.type==='receipt_ack' && typeof frame.commandId==='string' && typeof frame.status==='string')
        store.db.prepare('INSERT OR REPLACE INTO receipt_acks SELECT id,status FROM commands WHERE id=? AND status=?').run(frame.commandId,frame.status)
    }catch(e){console.error('节点帧处理失败',String(e))}
    finally{pendingFrames--}
  })
  ws.on('error',e=>console.error('节点连接错误',e.message))
  ws.once('close',()=>{if(!stopping)setTimeout(connect,2000)})
}
function stop(){
  stopping=true
  ws?.close()
  for(const cleanup of grantCleanups)try{cleanup()}catch{}
  for(const entry of instances.values()){
    clearTimeout(entry.restart)
    entry.adapter?.close()
  }
}
process.once('SIGINT',stop)
process.once('SIGTERM',stop)
if(process.send)process.once('disconnect',stop)
const desktopPort=(process as NodeJS.Process & {parentPort?:{
  on(event:'message',listener:(message:{data:unknown})=>void):void
  postMessage(message:unknown):void
}}).parentPort
function stopFromHost(data: unknown, sendBlocked: () => void) {
  if(data!=='stop'&&data!=='quit')return
  if(data==='stop'&&(running.size||preparing.size||handling.size)){
    sendBlocked()
    return
  }
  stop()
  store.db.close()
  process.exit(0)
}
desktopPort?.on('message',({data})=>stopFromHost(data,()=>desktopPort.postMessage('stop-blocked')))
if(process.send)process.on('message',data=>{
  if(data==='handoff-resume'){
    atHandoff=false
    for(const entry of instances.values())if(!entry.adapter)retry(entry)
    return
  }
  if(typeof data==='string'&&data.startsWith('handoff-check:')){
    const busy=running.size||preparing.size||handling.size||pendingFrames||
      [...instances.values()].some(entry=>entry.starting)||
      store.db.prepare('SELECT 1 FROM outbox LIMIT 1').get()||
      store.db.prepare(`SELECT 1 FROM commands c LEFT JOIN receipt_acks a ON c.id=a.id
        WHERE c.status IS NOT a.status LIMIT 1`).get()
    // The host has paused dispatch. An offline socket does not block a drained local store.
    atHandoff=!busy
    process.send?.({handoff:data,ready:atHandoff})
    return
  }
  stopFromHost(data,()=>process.send?.('stop-blocked'))
})
await Promise.all([...instances.values()].map(entry=>startAdapter(entry)))
connect()
