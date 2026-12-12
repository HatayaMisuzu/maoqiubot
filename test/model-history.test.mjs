import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeHistory, historyBonus } from '../server/workbench/history.ts'

test('同版同任务历史按首次验收统计，失败重做计费，缺失用量保留未知，低样本不调整排序', () => {
  const sample = {routeId:'r', taskType:'read', version:'v1', adapter:'subbot', currency:'CNY', unit:'tokens',
    unitCost:0.001, tokens:100, calls:1, missing:0, tools:2, successes:1, duration:25, first:true, accepted:true}
  const rows = Array.from({length:6},()=>({...sample}))
  rows[0].accepted=false
  rows.push({...sample,first:false},{...sample,version:'v2',tokens:null,missing:1})
  const [v1,v2]=summarizeHistory(rows)
  assert.deepEqual([v1.firstPassed,v1.firstAttempts,v1.rework,v1.knownCost,v1.passed],[5,6,1,0.7,6])
  assert.equal(v2.costPerPass,null)
  assert.equal(historyBonus(v2),0)
  assert.ok(historyBonus(v1)>0)
  assert.equal(summarizeHistory([sample,{...sample,currency:'USD'}]).length,2)
})
