import {randomUUID} from 'node:crypto'
import {Rpc} from '../rpc.ts'
import type {Instance,Run} from '../types.ts'

export abstract class Native {
  instance: Instance
  rpc: Rpc
  sessions=new Set<string>()
  active=new Map<string,Run>()
  requests=new Map<string,{
    run:Run,text:string,options:{id:string,label:string}[],choices:string[],
    reply:(choice:string)=>Promise<void>,shown:boolean,answering:boolean
  }>()
  constructor(instance:Instance) {
    this.instance=instance
    this.rpc=new Rpc(instance)
    this.rpc.on('incoming',msg=>{
      try {this.incoming(msg)} catch(error) {
        if(msg.id != null && !this.rpc.closed) this.rpc.send({id:msg.id,error:{code:-32603,message:'无法处理原生请求'}})
        console.error('原生消息处理失败',String(error))
      }
    })
  }
  abstract incoming(msg:any):void
  onDisconnect(handler:(error:Error)=>void) {this.rpc.once('closed',handler)}
  ask(run:Run,text:string,options:{id:string,label:string}[],reply:(choice:string)=>Promise<void>) {
    const requestId=randomUUID()
    const choices=options.map(x=>x.id)
    this.requests.set(requestId,{run,text,options,choices,reply,shown:false,answering:false})
    this.showRequest(run)
  }
  private showRequest(run:Run) {
    const next=[...this.requests].find(([,request])=>request.run===run)
    if(!next||next[1].shown)return
    const [requestId,request]=next
    request.shown=true
    run.emit('input_required',{requestId,text:request.text,options:request.options,choices:request.choices})
  }
  async answer(run:Run,id:string,choice:string) {
    const pending=this.requests.get(id)
    if(!pending || pending.run !== run || !pending.shown || pending.answering || !pending.choices.includes(choice))
      throw Object.assign(new Error('请求已过期或选项无效'),{code:-32602})
    pending.answering=true
    try { await pending.reply(choice) }
    finally { this.requests.delete(id);this.showRequest(run) }
  }
  finish(run:Run) {
    this.active.delete(run.sessionId)
    for(const [id,pending] of this.requests) if(pending.run===run) this.requests.delete(id)
  }
  close() {this.rpc.close()}
}
