import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {relative} from 'node:path'
import {Native} from './base.ts'
import {endReportChunk,reportChunk} from './reports.ts'
import type {Run,Input,Adapter} from '../types.ts'
import type {ModelOption,ModelState,NativeAction,NativeSession} from '../../contracts/node.ts'

type AcpModelState=ModelState & {configId?:string;effortConfigId?:string;modelConfirmed?:boolean;effortConfirmed?:boolean}

function modelOption(id:string,name:unknown,group?:string):ModelOption {
  // DSH uses a JSON tuple for provider-qualified models. Keep its wire value intact.
  let provider=group
  if(id.startsWith('[')){
    try{
      const pair:unknown=JSON.parse(id)
      if(Array.isArray(pair) && pair.length===2 && pair.every(part=>typeof part==='string')){
        provider=pair[0]
        name=typeof name==='string'&&name?name:pair[1]
      }
    }catch{}
  }
  const label=typeof name==='string'&&name?name:id
  return {id,label:provider?`${label} · ${provider}`:label}
}

function choices(options:any[],group?:string):ModelOption[]{
  return options.flatMap(item=>Array.isArray(item?.options)?choices(item.options,typeof item.name==='string'?item.name:group):
    typeof item?.value==='string'&&item.value?[modelOption(item.value,item.name,group)]:[])
}

function readEffortOption(configOptions:unknown):{effortConfigId?:string;currentEffort?:string|null;effortOptions?:string[]}{
  if(!Array.isArray(configOptions))return {}
  const opt=configOptions.find((v:any)=>
    v?.type==='select' && typeof v.id==='string' &&
    (v.category==='reasoning' || v.category==='effort' || v.category==='thought_level' || ['reasoning_effort','effort','reasoning','thinking_effort','thinking_level','thought_level'].includes(v.id)))
  if(!opt)return {}
  const opts=Array.isArray(opt.options)?choices(opt.options).map(c=>c.id):[]
  return {
    effortConfigId:opt.id,
    currentEffort:typeof opt.currentValue==='string'?opt.currentValue:null,
    effortOptions:opts
  }
}

function readModels(result:any):AcpModelState|undefined {
  const configOptions=result?.configOptions
  const effort=readEffortOption(configOptions)
  const option=Array.isArray(configOptions)?configOptions.find((v:any)=>
    v?.type==='select' && typeof v.id==='string' && (v.category==='model'||v.id==='model')):undefined
  if(option)return {configId:option.id,current:typeof option.currentValue==='string'?option.currentValue:null,
    options:Array.isArray(option.options)?choices(option.options):[],modelConfirmed:typeof option.currentValue==='string',...effort,
    effortConfirmed:typeof effort.currentEffort==='string'}
  const legacy=result?.models
  if(Array.isArray(legacy?.availableModels))return {current:typeof legacy.currentModelId==='string'?legacy.currentModelId:null,
    options:legacy.availableModels.flatMap((m:any)=>typeof m?.modelId==='string'&&m.modelId?[modelOption(m.modelId,m.name)]:[]),modelConfirmed:typeof legacy.currentModelId==='string',...effort,
    effortConfirmed:typeof effort.currentEffort==='string'}
  // An explicitly replaced config with no model selector clears the cached options.
  if(Array.isArray(configOptions))return {current:null,options:[],modelConfirmed:false,...effort,effortConfirmed:typeof effort.currentEffort==='string'}
}

export class Acp extends Native implements Adapter {
  protected readonly expectedAgent?:string
  protected readonly verifySessionScope:boolean=false
  protected readonly sessionSetupTimeout:number=30_000
  resume=false
  load=false
  images=false
  sessionList=false
  nativeActions:NativeAction[]=[]
  accepted=new Set<string>()
  messages=new Map<string,string>()
  private modelState=new Map<string,AcpModelState>()
  private opening=0
  private openingModels=new Map<string,AcpModelState>()
  private cancelBeforePrompt=new Set<string>()
  private selectingModel=new Map<string,Run>()
  private modelPermissions=new Map<string,number|string>()
  private toolTitles=new WeakMap<Run,Map<string,string>>()
  private cacheModels(sessionId:string,state:AcpModelState){
    this.modelState.set(sessionId,state)
    const run=this.active.get(sessionId)
    if(run)this.reportModels(run)
  }
  reportModels(run:Run){
    run.emit('model_state',{sessionId:run.sessionId,...this.describeModels(run.sessionId)})
  }
  describeModels(sessionId:string):ModelState{
    const model=this.modelState.get(sessionId)
    const modelConfirmed=model?.modelConfirmed===true
    const effortConfirmed=model?.effortConfirmed===true
    return {
      current:model?.current??null,
      currentEffort:model?.currentEffort??null,
      options:model?.options??[],
      effortOptions:model?.effortOptions??[],
      stage:modelConfirmed?'confirmed':model?.current?'accepted':'requested',
      confirmed:Boolean(modelConfirmed&&(!model?.currentEffort||effortConfirmed)),
      modelConfirmed,
      effortConfirmed
    }
  }
  flush(run:Run) {
    endReportChunk(run)
    const text=this.messages.get(run.command.runId)
    if(text) run.emit('message',{text})
    this.messages.delete(run.command.runId)
  }
  async probe() {
    const hello=await this.rpc.request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'xiaomaoqiu',version:'1.0.0'}})
    if(hello.protocolVersion!==1) throw new Error('不支持此 ACP 协议版本')
    if(this.expectedAgent && hello.agentInfo?.name!==this.expectedAgent)throw Error('ACP 握手返回了另一种 Agent')
    const caps=hello.agentCapabilities||{}
    this.images=!!caps.promptCapabilities?.image
    this.sessionList=!!caps.sessionCapabilities?.list
    this.resume=!this.verifySessionScope&&!!caps.sessionCapabilities?.resume
    this.load=!!caps.loadSession&&(!this.verifySessionScope||this.sessionList)
    this.nativeActions=(['fork','delete'] as const).filter(action=>!!caps.sessionCapabilities?.[action])
    if(this.verifySessionScope&&!this.sessionList)this.nativeActions=[]
    return {availableActions:['run','prepare','cancel','answer'],sessionList:this.sessionList,nativeActions:this.nativeActions,
      sessionImport:this.sessionList&&(this.resume||this.load),resume:this.resume||this.load,history:false,version:hello.agentInfo?.version}
  }
  async listSessions(cursor?:string):Promise<{items:NativeSession[];nextCursor:string|null}>{
    if(!this.sessionList)throw Error('ACP 未声明会话目录能力')
    const page=await this.rpc.request('session/list',{cwd:this.instance.workspaceRef,cursor},5000)
    if(!Array.isArray(page.sessions))throw Error('ACP 会话目录回执无效')
    const items=page.sessions.filter((s:any)=>typeof s.sessionId==='string'&&typeof s.cwd==='string'&&relative(this.instance.workspaceRef,s.cwd)==='')
      .map((s:any)=>({id:s.sessionId,title:String(s.title||'ACP 会话').slice(0,140),updatedAt:Math.floor((Date.parse(s.updatedAt)||0)/1000),active:this.active.has(s.sessionId)}))
    return {items,nextCursor:typeof page.nextCursor==='string'?page.nextCursor:null}
  }
  async importSession(sessionId:string){
    if(!this.resume&&!this.load)throw Error('ACP 未声明原生续接能力')
    await this.requireListedSession(sessionId)
    return this.attach(sessionId)
  }
  private async requireListedSession(sessionId:string){
    let cursor:string|undefined
    const seen=new Set<string>()
    do{
      const page=await this.listSessions(cursor)
      if(page.items.some(s=>s.id===sessionId))return
      cursor=page.nextCursor??undefined
      if(cursor&&seen.has(cursor))throw Error('ACP 目录返回重复游标')
      if(cursor)seen.add(cursor)
    }while(cursor&&seen.size<=100)
    throw Error('在该实例已核对的目录页中未找到此会话')
  }
  async sessionAction(action:NativeAction,sessionId:string){
    if(!this.nativeActions.includes(action)||this.active.has(sessionId))throw Error('ACP 未授权此操作或会话正在运行')
    if(this.verifySessionScope)await this.requireListedSession(sessionId)
    if(action==='delete'){
      await this.rpc.request('session/delete',{sessionId})
      this.sessions.delete(sessionId)
      return sessionId
    }
    const result=await this.rpc.request('session/fork',{sessionId,cwd:this.instance.workspaceRef,mcpServers:[]},this.sessionSetupTimeout)
    if(typeof result?.sessionId!=='string'||!result.sessionId||result.sessionId===sessionId)throw Error('ACP 分支回执不匹配')
    this.sessions.add(result.sessionId)
    const state=readModels(result)
    if(state)this.cacheModels(result.sessionId,state)
    return result.sessionId as string
  }
  async open(sessionId?:string) {
    if(sessionId && this.verifySessionScope && !this.sessions.has(sessionId))await this.requireListedSession(sessionId)
    return this.attach(sessionId)
  }
  private async attach(sessionId?:string) {
    if(sessionId && this.sessions.has(sessionId)) return sessionId
    this.opening++
    try {
      const params={cwd:this.instance.workspaceRef,mcpServers:[]}
      let result
      if(sessionId) {
        if(!this.resume && !this.load) throw new Error('该 ACP 实例未宣布可恢复会话')
        result=await this.rpc.request(this.resume?'session/resume':'session/load',{sessionId,...params},this.sessionSetupTimeout)
        if(this.verifySessionScope && (!result || typeof result!=='object' || Array.isArray(result)))throw Error('ACP 未确认加载已有会话')
        if(result?.sessionId && result.sessionId!==sessionId)throw Error('ACP 返回另一会话 ID')
      } else {
        result=await this.rpc.request('session/new',params,this.sessionSetupTimeout)
        sessionId=result?.sessionId
      }
      if(typeof sessionId!=='string'||!sessionId) throw new Error('ACP 未返回会话 ID')
      const state=readModels(result)??this.openingModels.get(sessionId)
      if(state)this.cacheModels(sessionId,state)
      this.openingModels.delete(sessionId)
      this.sessions.add(sessionId)
      return sessionId
    } finally {
      this.opening--
      if(!this.opening)this.openingModels.clear()
    }
  }
  confirm(run:Run) {
    if(this.accepted.has(run.command.runId)) return
    this.accepted.add(run.command.runId)
    run.emit('accepted',{sessionId:run.sessionId})
  }
  async setModel(sessionId:string,selected:string) {
    const model=this.modelState.get(sessionId)
    if(selected===model?.current)return
    if(!model?.options?.some(m=>m.id===selected))throw Error('当前 ACP 会话未提供所选模型')
    // A native model switch can pause for user approval.
    const timeout=this.selectingModel.has(sessionId)?120_000:30_000
    if(model.configId){
      const result=await this.rpc.request('session/set_config_option',{sessionId,configId:model.configId,value:selected},timeout)
      const state=readModels(result)
      if(state)this.cacheModels(sessionId,state)
      if(this.modelState.get(sessionId)?.current!==selected)throw Error('原生 Agent 未确认选择')
    }else{
      await this.rpc.request('session/set_model',{sessionId,modelId:selected},timeout)
      // Legacy session/set_model only proves acceptance unless a config_option_update confirms it!
      this.modelState.set(sessionId,{...model,current:selected,modelConfirmed:false})
    }
  }
  async setEffort(sessionId:string,selectedEffort:string) {
    const model=this.modelState.get(sessionId)
    if(selectedEffort===model?.currentEffort)return
    if(!model?.effortConfigId||!model.effortOptions?.length)throw Error('当前 ACP 会话未声明推理强度选项，无法应用推理强度')
    if(!model.effortOptions.includes(selectedEffort))throw Error('当前 ACP 会话不支持所选推理强度：'+selectedEffort)
    const timeout=this.selectingModel.has(sessionId)?120_000:30_000
    const result=await this.rpc.request('session/set_config_option',{sessionId,configId:model.effortConfigId,value:selectedEffort},timeout)
    const state=readModels(result)
    if(state)this.cacheModels(sessionId,state)
    if(this.modelState.get(sessionId)?.currentEffort!==selectedEffort)throw Error('原生 Agent 未确认推理强度选择')
  }
  async run(run:Run,input:Input) {
    this.reportModels(run)
    try {
      const selected=run.command.payload.modelId
      const selectedEffort=run.command.payload.reasoningEffort
      if((selected||selectedEffort)&&!this.cancelBeforePrompt.has(run.command.runId)){
        this.selectingModel.set(run.sessionId,run)
        try{
          if(selected){
            await this.setModel(run.sessionId,selected)
            if(this.describeModels(run.sessionId).current!==selected)throw Error('原生会话已更新模型')
          }
          if(selectedEffort){
            await this.setEffort(run.sessionId,selectedEffort)
            if(this.describeModels(run.sessionId).currentEffort!==selectedEffort)throw Error('原生会话已更新推理强度')
          }
        }catch(err){
          this.reportModels(run)
          if(!this.cancelBeforePrompt.has(run.command.runId))
            throw Object.assign(new Error('未开始运行，模型或推理强度切换失败：'+(err as Error).message),{code:-32602})
        }finally{
          this.selectingModel.delete(run.sessionId)
          if(this.modelPermissions.has(run.sessionId))void this.dismissModelPermission(run.sessionId).catch(()=>{})
        }
        this.reportModels(run)
      }
      if(this.cancelBeforePrompt.delete(run.command.runId)){
        run.emit('cancelled',{text:'提示尚未发送时运行已取消',sessionId:run.sessionId})
        return
      }
      const prompt:any[]=[{type:'text',text:input.text}]
      if(input.context)prompt.push({type:'text',text:input.context})
      for(const file of input.files) {
        if(this.images && file.mime.startsWith('image/'))
          prompt.push({type:'image',mimeType:file.mime,data:readFileSync(file.path).toString('base64')})
        else prompt.push({type:'resource_link',name:file.name,uri:pathToFileURL(file.path).href,mimeType:file.mime})
      }
      this.active.set(run.sessionId,run)
      const result=await this.rpc.request('session/prompt',{sessionId:run.sessionId,prompt},0,()=>{
        run.emit('activity',{sessionId:run.sessionId,controlReady:true,text:'已写入原生 ACP 提示'})
      })
      this.confirm(run)
      this.flush(run)
      const kind=result.stopReason==='cancelled'?'cancelled':result.stopReason==='end_turn'?'completed':'blocked'
      run.emit(kind,{text:kind==='completed'?'':result.stopReason,stopReason:result.stopReason,sessionId:run.sessionId})
    } finally {
      this.flush(run)
      this.accepted.delete(run.command.runId)
      this.cancelBeforePrompt.delete(run.command.runId)
      this.finish(run)
    }
  }
  incoming(msg:any) {
    const p=msg.params||{}
    const run=this.active.get(p.sessionId)
    if(msg.method==='session/update' && p.update?.sessionUpdate==='config_option_update' && typeof p.sessionId==='string'){
      const state=readModels(p.update)
      // RPC replies and notifications can arrive in one stdio read. Apply snapshots in wire order.
      if(state)queueMicrotask(()=>{
        if(this.sessions.has(p.sessionId))this.cacheModels(p.sessionId,state)
        else if(this.opening)this.openingModels.set(p.sessionId,state)
      })
      return
    }
    if(msg.method==='session/request_permission' && msg.id!=null) {
      const selection=this.selectingModel.get(p.sessionId)
      const target=run||selection
      if(!target){
        this.rpc.send({id:msg.id,error:{code:-32601,message:'No workbench run owns this permission request'}})
        return
      }
      if(this.cancelBeforePrompt.has(target.command.runId) || this.modelPermissions.has(p.sessionId)){
        this.rpc.send({id:msg.id,result:{outcome:{outcome:'cancelled'}}})
        return
      }
      if(run){
        this.confirm(run)
        this.flush(run)
      }else{
        this.modelPermissions.set(p.sessionId,msg.id)
        target.emit('activity',{sessionId:target.sessionId,controlReady:true,text:'等待确认原生模型切换'})
      }
      const knownTitle=run&&this.toolTitles.get(run)?.get(p.toolCall?.toolCallId)
      const title=p.toolCall?.title||knownTitle||this.instance.name+' 请求授权'
      this.ask(target,String(title).slice(0,500),(p.options||[]).map((x:any)=>({id:x.optionId,label:x.name})),
        async choice=>{
          if(selection && !this.modelPermissions.delete(p.sessionId))throw Error('模型切换授权已撤销')
          await this.rpc.write({id:msg.id,result:{outcome:{outcome:'selected',optionId:choice}}})
        })
    } else if(msg.method==='session/update' && run && p.update) {
      const u=p.update
      if(u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') {
        this.confirm(run)
        reportChunk(run,u.content.text)
        this.messages.set(run.command.runId,(this.messages.get(run.command.runId)||'')+u.content.text)
      } else if(['tool_call','tool_call_update'].includes(u.sessionUpdate)) {
        this.confirm(run)
        this.flush(run)
        if(typeof u.toolCallId==='string'&&typeof u.title==='string'&&u.title.trim()){
          let titles=this.toolTitles.get(run)
          if(!titles){titles=new Map();this.toolTitles.set(run,titles)}
          titles.set(u.toolCallId,u.title)
        }
        run.emit('activity',{text:u.title||u.toolCallId,itemId:u.toolCallId,status:u.status,stage:u.sessionUpdate})
      }
    } else if(msg.id!=null) this.rpc.send({id:msg.id,error:{code:-32601,message:'Unsupported client method'}})
  }
  async cancel(run:Run) {
    if(!this.active.has(run.sessionId)){
      this.cancelBeforePrompt.add(run.command.runId)
      await this.dismissModelPermission(run.sessionId)
      return
    }
    await this.rpc.write({method:'session/cancel',params:{sessionId:run.sessionId}})
  }
  private async dismissModelPermission(sessionId:string){
    const id=this.modelPermissions.get(sessionId)
    if(id==null)return
    this.modelPermissions.delete(sessionId)
    await this.rpc.write({id,result:{outcome:{outcome:'cancelled'}}})
  }
}
