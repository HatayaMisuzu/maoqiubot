import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { EventEmitter } from 'node:events'
import type {Instance} from './types.ts'
import {codexEnvironment,codexServiceArgs} from '../contracts/codex-local.ts'
import {resolveWindowsBatchLaunch} from './win-launcher.ts'

function officialCodex(instance:Instance){
  return instance.adapterKey==='codex' && instance.codexProviderMode!=='native'
}

export function agentEnvironment(instance:Instance){
  const source={...process.env,...instance.env}
  const env=officialCodex(instance)?codexEnvironment(source):source
  for(const key of Object.keys(env))if(/^(?:NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|MAOQIU_(?:EXPECTED_AGENT_SCOPES|CONNECTOR_GENERATION)$|(?:NODE|OWNER)_TOKEN$|MAOQIU_(?:MODEL|PLUGIN|MCP)_KEY_)/i.test(key))delete env[key]
  return env
}

// Both protocols use newline-delimited JSON-RPC over private stdio.
export class Rpc extends EventEmitter {
  process: ChildProcessWithoutNullStreams
  next = 0
  closed = false
  pending = new Map<number,{ok:(value:any)=>void, fail:(err:Error)=>void}>()
  private terminationTimer?: ReturnType<typeof setTimeout>
  constructor(instance: Instance) {
    super()
    const codex=instance.adapterKey==='codex'
    const hermes=instance.adapterKey==='hermes'
    const antigravity=instance.adapterKey==='antigravity'
    if(codex && instance.args.join(' ')!=='app-server') throw Error('Codex 实例只接受官方 app-server stdio 入口')
    if(codex && instance.codexProviderMode!==undefined && !['official','native'].includes(instance.codexProviderMode))
      throw Error('Codex 供应商模式无效')
    if(hermes && (instance.args.length!==1||instance.args[0]!=='acp'))throw Error('Hermes 实例只接受官方 acp stdio 入口')
    if(antigravity && (instance.args.length!==1||instance.args[0]!=='acp'))throw Error('Antigravity 实例只接受官方 acp stdio 入口')
    const env=agentEnvironment(instance)
    const args=codex?['app-server','--listen','stdio://',...(officialCodex(instance)?codexServiceArgs:[])]:instance.args
    const batch=process.platform==='win32'&&(instance.adapterKey==='dsh'||hermes||antigravity)&&/\.cmd$/i.test(instance.command)
    const launch=batch?resolveWindowsBatchLaunch(instance.command,args,env):{executable:instance.command,args,viaCmd:false}
    const spawnEnv=launch.extraEnv?{...env,...launch.extraEnv}:env
    this.process = spawn(launch.executable, launch.args, {
      cwd:instance.workspaceRef, env:spawnEnv, windowsHide:true, stdio:'pipe', shell:false,windowsVerbatimArguments:launch.viaCmd,
      // Own the POSIX process group so a transport failure also stops Agent
      // tools that outlive their immediate parent.
      detached:process.platform!=='win32'
    })
    this.process.stderr.resume()
    this.process.stdin.on('error', e => this.stop(e))
    this.process.once('error', e => this.stop(e))
    // `exit` can arrive before the last terminal JSON-RPC response has drained.
    this.process.once('close', (code,signal) => this.stop(new Error('原生进程已退出 '+(code ?? signal))))
    const lines = createInterface({input:this.process.stdout})
    lines.on('line', line => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if(!msg||typeof msg!=='object'||Array.isArray(msg))return
      if (typeof msg.method==='string') this.emit('incoming',msg)
      else if (this.pending.has(msg.id)) {
        const waiter = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if ('error' in msg && !('result' in msg) && Number.isInteger(msg.error?.code) && typeof msg.error?.message==='string')
          waiter.fail(Object.assign(new Error(msg.error.message),{code:msg.error.code}))
        else if ('result' in msg && !('error' in msg)) waiter.ok(msg.result)
        else waiter.fail(new Error('原生响应格式无效，无法核对请求结果'))
      }
    })
  }
  private terminateProcess() {
    // A broken stdio transport does not imply that the child exited.  Close
    // all pipes and terminate the process here as well as in the explicit
    // close() path, otherwise the connector can lose the only reference to a
    // still-running Agent and start a second one beside it.
    try { this.process.stdin.destroy() } catch {}
    try { this.process.stdout.destroy() } catch {}
    try { this.process.stderr.destroy() } catch {}
    const pid=this.process.pid
    if(!pid)return
    if(process.platform==='win32'){
      // Run tree termination before killing the parent: cmd.exe may otherwise
      // disappear before taskkill can discover its still-running descendants.
      if(this.process.exitCode===null && this.process.signalCode===null){
        const killer=spawn('taskkill',['/PID',String(pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})
        killer.once('error',()=>{try{this.process.kill()}catch{}})
        killer.unref()
      }
    }else{
      try { process.kill(-pid,'SIGTERM') } catch {}
    }
    if(!this.terminationTimer){
      this.terminationTimer=setTimeout(()=>{
        this.terminationTimer=undefined
        // The group may still have live tools after the Agent itself exited.
        if(process.platform!=='win32'){
          try { process.kill(-pid,'SIGKILL') } catch {}
        }else if(this.process.exitCode===null && this.process.signalCode===null){
          try { this.process.kill('SIGKILL') } catch {}
        }
      },1000)
      this.terminationTimer.unref()
    }
  }
  stop(err:Error) {
    if (this.closed) return
    this.closed = true
    for(const waiter of this.pending.values()) waiter.fail(err)
    this.pending.clear()
    this.terminateProcess()
    this.emit('closed',err)
  }
  send(msg:object,written?:(err?:Error|null)=>void) {
    if(this.closed) throw new Error('原生连接已关闭')
    this.process.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n',written)
  }
  write(msg:object) {
    return new Promise<void>((ok,fail)=>this.send(msg,error=>error?fail(error):ok()))
  }
  request(method:string,params:object,timeout=30000,submitted?:()=>void):Promise<any> {
    return new Promise((ok,fail) => {
      const id = ++this.next
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id)
        fail(new Error(method+' 等待原生响应超时'))
      },timeout) : undefined
      this.pending.set(id,{ok:v=>{clearTimeout(timer);ok(v)},fail:e=>{clearTimeout(timer);fail(e)}})
      const written=submitted?(error?:Error|null)=>{
        const pending=this.pending.get(id)
        if(!pending)return
        try {
          if(error)throw error
          submitted()
        }catch(e){this.pending.delete(id);pending.fail(e as Error)}
      }:undefined
      try {this.send({id,method,params},written)} catch(e) {clearTimeout(timer); this.pending.delete(id);fail(e)}
    })
  }
  close() {
    this.stop(new Error('原生连接已关闭'))
  }
}
