import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { codexNativeEnvironment } from '../../contracts/codex-local.ts'

export type ChatAttachment={id:string,name:string,contentType:string,data:string}
export type ChatToolDefinition={name:string,description:string,parameters:object}
export type ProtocolReplayData={
  protocol:'openai-compatible'|'openai-responses'|'anthropic'|'gemini'
  model?:string
  assistantMessage?:Record<string,unknown>
  items?:unknown[]
  blocks?:unknown[]
  parts?:unknown[]
}
export type ToolCall={
  id:string
  name:string
  arguments:string
  assistant?:unknown
  replay?:ProtocolReplayData
  batchId?:string
  batchIndex?:number
  batchSize?:number
}
export type ToolExchange={call:ToolCall;result:unknown}
export type HistoryMessage={role:'user'|'assistant';text:string}
export type Generation={
  signal?:AbortSignal;tools?:ChatToolDefinition[];delta?:(text:string)=>void;plain?:boolean;
  exchanges?:ToolExchange[];systemOverride?:string;decisionMode?:'goal';timeoutMs?:number;maxRetries?:number;beforeRetry?:(error:unknown)=>void;
  recoverInvalidToolArguments?:boolean;
  persona?:string;historyMessages?:HistoryMessage[];cacheKey?:string
}
export type ChatProvider={
  name:string
  generate(prompt:string,attachments:ChatAttachment[],options?:Generation):Promise<unknown>
}

export function codexChatArgs(schemaPath:string,outputPath:string,imageFiles:string[]=[]){
  const args=['exec','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--color','never','--output-schema',schemaPath,'-o',outputPath]
  for(const file of imageFiles)args.push('-i',file)
  args.push('-')
  return args
}

export const codexChat:ChatProvider={
  name:'本机 Codex',
  async generate(prompt,attachments,options){
    options?.signal?.throwIfAborted()
    const dir=mkdtempSync(join(tmpdir(),'maoqiu-chat-'))
    try {
      const schemaPath=fileURLToPath(new URL(options?.decisionMode==='goal'?'./goal-decision.json':'./decision.json',import.meta.url))
      const imageFiles:string[]=[]
      for(const [index,a] of attachments.entries()){
        if(['image/png','image/jpeg','image/webp'].includes(a.contentType)){
          const file=join(dir,'image-'+index+'.'+a.contentType.split('/')[1])
          writeFileSync(file,Buffer.from(a.data,'base64'),{mode:0o600})
          imageFiles.push(file)
        }
      }
      const args=codexChatArgs(schemaPath,join(dir,'result.json'),imageFiles)
      await new Promise<void>((resolve,reject)=>{
        const effectiveTimeout=Math.max(5000,Math.min(1_800_000,options?.timeoutMs??300_000))
        const child=spawn(process.env.MAOQIU_CHAT_CODEX||'codex',args,{cwd:dir,env:codexNativeEnvironment(process.env),stdio:['pipe','ignore','pipe'],windowsHide:true,timeout:effectiveTimeout,signal:options?.signal})
        let diagnostic=''
        child.stderr.setEncoding('utf8').on('data',x=>{diagnostic=(diagnostic+x).slice(-1500)})
        child.once('error',()=>{
          // Node reports AbortError as soon as the signal kills the child.
          // Wait for close before removing the child's files.
          if(!options?.signal?.aborted)reject(new Error('无法启动主聊 Codex，请核对本机安装路径'))
        })
        child.once('close',(code,signal)=>{
          if(options?.signal?.aborted){reject(options.signal.reason);return}
          if(code===0){resolve();return}
          let detail='主聊模型未返回结果，请检查 Codex 状态后重新发送'
          if(/401|unauthorized/i.test(diagnostic))detail='主聊认证失败，请核对本机 Codex 登录状态'
          else if(/429|rate limit|usage limit|quota/i.test(diagnostic))detail='本机 Codex 报告限流或额度不足'
          else if(/403|forbidden/i.test(diagnostic))detail='本机 Codex 账号或网络策略拒绝请求'
          else if(/timed? ?out|stream disconnected|connection (?:closed|reset)|failed to send/i.test(diagnostic))detail='本机 Codex 服务连接中断或等待超时'
          else if(signal&&!options?.signal?.aborted)detail='本机 Codex 进程在超时前未返回'
          reject(new Error(detail))
        })
        child.stdin.on('error',()=>{})
        child.stdin.end(prompt)
      })
      try{return JSON.parse(readFileSync(join(dir,'result.json'),'utf8'))}
      catch{throw Error('主聊模型返回的结果无法读取')}
    }finally{rmSync(dir,{recursive:true,force:true})}
  }
}
export const webResearchInstruction=' 用户有公开检索意图时，可按意图改写关键词、用来源语言查询、顺着真实链接阅读并针对证据缺口再次检索。只有当前请求能启动或继续研究。仅发送公共查询词，保留公开背景，勿向搜索服务发送凭据、私人对话、身份信息、项目资料或附件。优先核对原始来源并区分已核实内容和待查项。'
