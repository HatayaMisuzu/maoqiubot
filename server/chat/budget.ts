import type { DatabaseSync } from 'node:sqlite'
import { fail,must,transaction } from '../db/primitives.ts'
import { readLocal } from './model-settings.ts'
import { message } from '../tasks/index.ts'
import type { ToolCall, ToolExchange } from './provider.ts'
import { assertSubbotScopeAllowed } from '../subbots/index.ts'
import { DEFAULT_TOOL_HARD_LIMIT, describeBudgetSource, MAX_TOOL_HARD_LIMIT, resolveEffectiveBudget } from './subbot-execution.ts'

import type { ExecutionProgressState, RejectedOperationRecord } from './execution-guard.ts'
import { emptyExecutionProgress } from './execution-guard.ts'

export type HistorySource={contextRevision:number;resetVersion:number;state:string;read?:boolean}
export type PendingToolCall={tool:string;arguments:string;nativeCall?:ToolCall;invalidArguments?:boolean}
export type ChatCheckpoint={
  steps:number;seen:string[];toolResults:unknown[];exchanges:ToolExchange[];
  pendingCalls?:PendingToolCall[];
  softStepLimit:number;hardStepLimit:number;consecutiveFailures:number;authStamp?:string;
  historySources?:Record<string,HistorySource>;
  turnApprovedScopes?:string[];
  discoveredTools?:string[];
  rejectedOperations?:RejectedOperationRecord[];
  progress?:ExecutionProgressState
}

function toolPolicy(dir:string){
  return readLocal<{toolBudget?:number;toolHardLimit?:number}>(dir,'chat-policy.json',{})
}
export function budgetOverride(dir:string,value:any){
  if(value==null)return null
  const {toolHardLimit=DEFAULT_TOOL_HARD_LIMIT}=toolPolicy(dir)
  if(typeof value!=='object'||Array.isArray(value)||!Object.keys(value).length||Object.keys(value).some(key=>!['softLimit','hardLimit'].includes(key)))
    fail('工具预算须包含 softLimit 或 hardLimit')
  for(const limit of Object.values(value))
    if(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>toolHardLimit)fail('工具预算超出当前工作台允许范围')
  if(value.softLimit!==undefined&&value.hardLimit!==undefined&&value.softLimit>value.hardLimit)fail('起始工具预算不能高于硬限')
  return {softLimit:value.softLimit,hardLimit:value.hardLimit}
}
export function initialBudget(dir:string,threadValue:string|null,turnValue:any){
  const {toolBudget=10,toolHardLimit=DEFAULT_TOOL_HARD_LIMIT}=toolPolicy(dir)
  const thread=threadValue?JSON.parse(threadValue):null
  const hard=Math.min(toolHardLimit,turnValue?.hardLimit??thread?.hardLimit??toolHardLimit)
  return emptyCheckpoint(Math.min(hard,turnValue?.softLimit??thread?.softLimit??toolBudget),hard)
}

export function emptyCheckpoint(softStepLimit:number,hardStepLimit:number):ChatCheckpoint{
  return {
    steps:0,seen:[],toolResults:[],exchanges:[],softStepLimit,hardStepLimit,consecutiveFailures:0,
    discoveredTools:[],rejectedOperations:[],progress:emptyExecutionProgress()
  }
}

export function continueBudget(db:DatabaseSync,dir:string,messageId:string,hardLimit?:number){
  const work=()=>{
    const job=must(db,`SELECT j.*,t.instanceId,t.projectId FROM chat_jobs j JOIN threads t ON t.id=j.threadId
      WHERE j.messageId=? AND j.status='budget_paused' AND t.state='active'
        AND (j.kind='user_turn' OR (j.kind='subbot_turn' AND json_extract(j.payload,'$.instructionOrigin')='user_direct'))`,messageId)
    if(typeof job.checkpoint!=='string')fail('本轮没有可续行的工具记录',409)
    const checkpoint=JSON.parse(job.checkpoint) as ChatCheckpoint
    const policy=toolPolicy(dir)
    const permissions=job.kind==='subbot_turn' ? assertSubbotScopeAllowed(db,String(job.instanceId),job.projectId??null,false).permissions : null
    const resolved=resolveEffectiveBudget({toolSteps:MAX_TOOL_HARD_LIMIT,modelCalls:Infinity,durationMs:Infinity},policy,permissions)
    const ceiling=resolved.toolSteps
    const nextHard=hardLimit??Math.min(ceiling,checkpoint.hardStepLimit+10)
    if(!Number.isSafeInteger(nextHard)||nextHard<=checkpoint.steps||nextHard>ceiling||nextHard>MAX_TOOL_HARD_LIMIT)
      fail(`继续预算须高于已用次数且不超过当前工作台硬上限（上限 ${ceiling}，来源：${describeBudgetSource(resolved.sources.toolSteps)}）`,409)
    checkpoint.hardStepLimit=nextHard
    checkpoint.softStepLimit=Math.min(nextHard,Math.max(checkpoint.softStepLimit,Math.min(nextHard,checkpoint.steps+10)))
    db.prepare("UPDATE chat_jobs SET status='queued',checkpoint=?,inFlight=NULL WHERE id=?")
      .run(JSON.stringify(checkpoint),job.id)
    message(db,String(job.threadId),'system','activity','已继续同一轮工具任务。已完成操作与回执保持记录。',
      {replyTo:messageId,used:checkpoint.steps,hardLimit:nextHard,ceiling,effectiveSource:resolved.sources.toolSteps})
    return {jobId:job.id,messageId,used:checkpoint.steps,softLimit:checkpoint.softStepLimit,hardLimit:nextHard,ceiling,
      effectiveSource:resolved.sources.toolSteps,status:'queued'}
  }
  return db.isTransaction?work():transaction(db,work)
}
