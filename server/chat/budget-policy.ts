import { fail } from '../db/primitives.ts'
import { readLocal } from './model-settings.ts'
import { DEFAULT_TOOL_HARD_LIMIT } from './subbot-execution.ts'

export function toolPolicy(dir:string){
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
