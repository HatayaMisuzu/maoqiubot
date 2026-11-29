import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { transaction } from '../server/db/index.ts'
import { control } from '../server/tasks/index.ts'

test('无状态 API Bot 经 HTTP 发送真实请求，复用工作台历史及控制范围',async t=>{
  const requests=[]
  const model=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks)))
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'收到第 '+requests.length+' 轮'}}]}))
  })
  model.listen(0,'127.0.0.1')
  await once(model,'listening')
  const dir=mkdtempSync(join(tmpdir(),'maoqiu-local-bot-'))
  const app=startServer({port:0,dataDir:dir,chat:false})
  await once(app.server,'listening')
  t.after(async()=>{await app.close();await new Promise(resolve=>model.close(resolve));rmSync(dir,{recursive:true,force:true})})
  async function api(path,b,status=200){
    const res=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/v1'+path,{
      method:b?'POST':'GET',headers:{Authorization:'Bearer '+app.auth.cfg.ownerToken,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined})
    const data=await res.json()
    assert.equal(res.status,status,JSON.stringify(data))
    return data
  }
  const settings=await api('/chat/models',{action:'save',name:'本地文本',baseUrl:'http://127.0.0.1:'+model.address().port+'/v1',
    model:'fixture',protocol:'openai-compatible',sharePersonal:true})
  const modelId=settings.models.find(m=>m.name==='本地文本').id
  const bot=await api('/instances/api',{modelId})
  assert.equal((await api('/instances/api',{modelId})).id,bot.id)
  assert.equal((await api('/instances/'+bot.id+'/settings')).allowDelegate,false)
  const {thread}=await api('/threads',{instanceId:bot.id,firstMessage:{text:'记住本轮代号 青铜'}})
  const base='/threads/'+thread.id
  async function waitReply(n,path=base){
    for(let i=0;i<100;i++){
      const result=await api(path)
      if(result.messages.filter(m=>m.role==='assistant'&&m.kind==='message').length===n)return result
      await delay(20)
    }
    assert.fail('未收到预期的实际 HTTP 回复')
  }
  const initial=await waitReply(1)
  assert.equal(initial.thread.kind,'api')
  assert.equal(initial.thread.sessionId,null)
  await api(base+'/messages',{text:'请复查原代号'})
  await waitReply(2)
  assert.match(requests[1].messages[1].content,/青铜/)
  assert.match(requests[1].messages[1].content,/收到第 1 轮/)
  const second=await api('/threads',{instanceId:bot.id,firstMessage:{text:'独立的问题'}})
  assert.notEqual(second.thread.id,thread.id)
  await waitReply(1,'/threads/'+second.thread.id)
  assert.doesNotMatch(requests.at(-1).messages[1].content,/青铜/)
  await api('/instances/'+bot.id+'/settings',{enabled:false})
  await api(base+'/messages',{text:'越过停用状态'},409)
})

async function waitFor(check,description){
  const deadline=performance.now()+5000
  while(performance.now()<deadline){
    if(check())return
    await delay(20)
  }
  assert.fail(description)
}

async function heldModel(t){
  const requests=[],pending=new Map(),aborted=new Set()
  let active=0,peak=0
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    const payload=JSON.parse(Buffer.concat(chunks))
    const name=JSON.parse(payload.messages[1].content).currentRequest
    requests.push(name)
    pending.set(name,res)
    active++
    peak=Math.max(peak,active)
    res.once('close',()=>{
      active--
      if(pending.get(name)===res)pending.delete(name)
      if(!res.writableFinished)aborted.add(name)
    })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    const closed=new Promise(resolve=>server.close(resolve))
    server.closeAllConnections()
    await closed
  })
  return {requests,aborted,get peak(){return peak},url:'http://127.0.0.1:'+server.address().port+'/v1',
    async started(...names){await waitFor(()=>names.every(name=>pending.has(name)),'模型未收到请求：'+names.join(', '))},
    finish(name,status=200){
      const res=pending.get(name)
      assert.ok(res,'模型无待回复请求：'+name)
      res.writeHead(status,{'Content-Type':'application/json'})
      res.end(JSON.stringify({choices:[{message:{content:'收到 '+name}}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}))
    }}
}

async function workbenchFixture(t){
  const dir=mkdtempSync(join(tmpdir(),'maoqiu-api-bot-lifecycle-'))
  const start=async()=>{
    const next=startServer({port:0,dataDir:dir,chat:false})
    await once(next.server,'listening')
    return next
  }
  let app=await start()
  t.after(async()=>{
    await app?.close()
    rmSync(dir,{recursive:true,force:true})
  })
  async function request(path,body,method='POST'){
    const res=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/v1'+path,{
      method,headers:{Authorization:'Bearer '+app.auth.cfg.ownerToken,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})
    const data=await res.json()
    assert.equal(res.status,200,JSON.stringify(data))
    return data
  }
  const runStatus=id=>app.db.prepare('SELECT status FROM runs WHERE id=?').get(id)?.status
  const command=id=>app.db.prepare('SELECT status,detail FROM commands WHERE id=?').get(id)
  return {dir,request,get db(){return app.db},runStatus,command,
    async restart(){await app.close();app=null;app=await start()},
    async register(name,url,options={}){
      const settings=await request('/chat/models',{action:'save',name,baseUrl:url,model:name,timeoutMs:15000,sharePersonal:true,...options})
      const modelId=settings.models.find(m=>m.name===name).id
      const bot=await request('/instances/api',{modelId})
      return {...bot,modelId}
    },
    async enqueue(bot,text,projectId){
      const {receipt}=await request('/threads',{instanceId:bot.id,projectId,firstMessage:{text}})
      return receipt
    },
    async status(runId,status){await waitFor(()=>runStatus(runId)===status,'运行未进入 '+status+'，当前为 '+runStatus(runId))}
  }
}

test('API Bot 在重复派发时全局最多四个 HTTP 请求，处理排队、取消、配置变化和请求失败',async t=>{
  const model=await heldModel(t)
  const app=await workbenchFixture(t)
  const firstBot=await app.register('model-a',model.url,{shareProject:true})
  const secondBot=await app.register('model-b',model.url)
  const revokedBot=await app.register('model-revoked',model.url)
  const {runId:release}=await app.enqueue(firstBot,'release')
  const {runId:cancel}=await app.enqueue(firstBot,'cancel-in-flight')
  const {runId:revoke}=await app.enqueue(revokedBot,'revoke-in-flight')
  const {runId:fail}=await app.enqueue(secondBot,'http-error')
  await model.started('release','cancel-in-flight','revoke-in-flight','http-error')
  const next=await app.enqueue(secondBot,'next')
  const discarded=await app.enqueue(firstBot,'cancel-queued')
  const invalidated=await app.enqueue(revokedBot,'revoke-queued')
  const last=await app.enqueue(secondBot,'last')

  const settingsPath='/instances/'+secondBot.id+'/settings'
  await Promise.all([1,2,3,4,5].map(i=>app.request(settingsPath,{description:'测试 '+i})))
  for(const queued of [next,discarded,invalidated,last]){
    assert.equal(app.runStatus(queued.runId),'queued')
    assert.equal(app.command(queued.commandId).status,'queued')
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM node_events WHERE runId=?').get(queued.runId).n,0)
  }
  assert.deepEqual(new Set(model.requests),new Set(['release','cancel-in-flight','revoke-in-flight','http-error']))
  assert.equal(model.peak,4)
  assert.equal((await app.request('/runs/'+discarded.runId+'/commands',{kind:'cancel'})).status,'cancelled')
  assert.equal(app.command(discarded.commandId).status,'withdrawn')

  model.finish('release')
  await app.status(release,'completed')
  await model.started('next')
  assert.equal(app.command(invalidated.commandId).status,'queued')
  assert.equal(app.command(last.commandId).status,'queued')

  await app.request('/chat/models',{action:'toggle',id:revokedBot.modelId,disabled:true})
  await app.status(revoke,'uncertain')
  await waitFor(()=>model.aborted.has('revoke-in-flight'),'模型未观察到配置撤销导致断开')
  await app.status(invalidated.runId,'blocked')
  assert.equal(app.command(invalidated.commandId).status,'failed')
  await model.started('last')

  const afterCancel=await app.enqueue(firstBot,'after-cancel')
  assert.equal(app.command(afterCancel.commandId).status,'queued')
  const cancellation=await app.request('/runs/'+cancel+'/commands',{kind:'cancel'})
  await app.status(cancel,'cancelled')
  await waitFor(()=>model.aborted.has('cancel-in-flight'),'模型未观察到在途取消断开')
  assert.equal(app.command(cancellation.commandId).status,'done')
  await model.started('after-cancel')

  const timeoutBot=await app.register('model-timeout',model.url,{timeoutMs:1500})
  const expired=await app.enqueue(timeoutBot,'timeout')
  const afterTimeout=await app.enqueue(firstBot,'after-timeout')
  assert.equal(app.command(expired.commandId).status,'queued')
  model.finish('http-error',500)
  await app.status(fail,'uncertain')
  await model.started('timeout')
  assert.equal(app.command(afterTimeout.commandId).status,'queued')
  await app.status(expired.runId,'uncertain')
  assert.match(app.command(expired.commandId).detail,/超时/)
  await waitFor(()=>model.aborted.has('timeout'),'模型未观察到请求超时断开')
  await model.started('after-timeout')
  for(const [item,name] of [[next,'next'],[last,'last'],[afterCancel,'after-cancel'],[afterTimeout,'after-timeout']]){
    model.finish(name)
    await app.status(item.runId,'completed')
  }
  const denied=await app.enqueue(secondBot,'permission-revoked')
  await model.started('permission-revoked')
  await app.request(settingsPath,{allowDirect:false})
  await app.status(denied.runId,'uncertain')
  await waitFor(()=>model.aborted.has('permission-revoked'),'模型未观察到 Bot 权限撤销导致断开')

  const project=await app.request('/projects',{name:'API 工作 Bot 项目范围'})
  const workspaces='/projects/'+project.id+'/workspaces'
  await app.request(workspaces,{instanceId:firstBot.id})
  const unbound=await app.enqueue(firstBot,'project-unbound',project.id)
  const personal=await app.enqueue(firstBot,'personal-scope')
  await model.started('project-unbound','personal-scope')
  assert.deepEqual((await app.request(workspaces,{instanceId:firstBot.id},'DELETE')).items,[])
  await app.status(unbound.runId,'uncertain')
  await waitFor(()=>model.aborted.has('project-unbound'),'模型未观察到项目解绑导致断开')
  assert.equal(app.command(unbound.commandId).status,'uncertain')
  assert.equal(app.runStatus(personal.runId),'running')
  model.finish('personal-scope')
  await app.status(personal.runId,'completed')
  assert.deepEqual(model.requests.toSorted(),[
    'after-cancel','after-timeout','cancel-in-flight','http-error','last','next','permission-revoked','personal-scope',
    'project-unbound','release','revoke-in-flight','timeout'
  ])
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM bot_usage_receipts WHERE totalTokens=15').get().n,6)
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM bot_usage_receipts').get().n,6)
})

test('API Bot 关闭后恢复待核对状态，不重发已提交请求或留下待发取消命令',async t=>{
  const model=await heldModel(t)
  const app=await workbenchFixture(t)
  const bot=await app.register('model-restart',model.url)
  const submitted=await app.enqueue(bot,'before-restart')
  await model.started('before-restart')
  assert.equal(app.command(submitted.commandId).status,'sent')
  // Simulate shutdown after the control transaction and before the next worker tick.
  const cancel=transaction(app.db,()=>control(app.db,app.dir,submitted.runId,{kind:'cancel'}))
  assert.equal(app.command(cancel.commandId).status,'queued')
  await app.restart()
  await app.status(submitted.runId,'uncertain')
  assert.equal(app.command(submitted.commandId).status,'uncertain')
  await waitFor(()=>model.aborted.has('before-restart'),'退出未中止本地 HTTP 请求')
  const next=await app.enqueue(bot,'after-restart')
  await model.started('after-restart')
  assert.equal(app.command(cancel.commandId).status,'failed')
  model.finish('after-restart')
  await app.status(next.runId,'completed')
  assert.deepEqual(model.requests,['before-restart','after-restart'])
  assert.deepEqual(app.db.prepare('SELECT runId FROM bot_usage_receipts').all().map(r=>r.runId),[next.runId])
})
