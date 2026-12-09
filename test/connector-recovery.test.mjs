import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {startServer} from '../server/index.ts'
import {Dsh} from '../connector/adapters/dsh.ts'
import {grantFiles} from '../connector/grant-files.ts'
import {Store} from '../connector/store.ts'
import {Rpc} from '../connector/rpc.ts'

const fakeAcp=String.raw`
const {createInterface}=require('node:readline')
const {appendFileSync}=require('node:fs')
const {randomUUID}=require('node:crypto')
const log=(...record)=>appendFileSync(process.env.MAOQIU_ACP_TEST_LOG,JSON.stringify(record)+'\n')
const write=(frame)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...frame})+'\n')
let turn
const config=currentValue=>({configOptions:[{id:'model',category:'model',type:'select',currentValue,
  options:['default','manual'].map(value=>({value,name:value}))}]})
log('start')
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line)
  const reply=result=>write({id,result})
  if(method==='initialize')reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:true}}})
  if(method==='session/new')reply({sessionId:randomUUID(),...config('default')})
  if(method==='session/resume') {log('resume',params.sessionId);reply({sessionId:params.sessionId,...config('default')})}
  if(method==='session/set_config_option') {
    log('switch',params.sessionId)
    setTimeout(()=>reply(config(params.value)),800)
  }
  if(method==='session/prompt') {
    const text=params.prompt[0].text.replace(/^工作台通信 [^\n]*\n\n/,'')
    log('prompt',params.sessionId,text)
    if(text==='wait-for-cancel'||text.startsWith('wait-for-cancel ')) {turn={id,sessionId:params.sessionId};continue}
    write({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'original output'}}}})
    if(text==='disconnect-after-acceptance')setTimeout(()=>process.exit(1),40)
    else reply({stopReason:'end_turn'})
  }
  if(method==='session/cancel') {
    log('cancel',params.sessionId)
    if(turn?.sessionId===params.sessionId) {
      write({id:turn.id,result:{stopReason:'cancelled'}})
      turn=undefined
    }
  }
}
`

test('installed connector waits for durable event and command receipt acknowledgements before handoff',async()=>{
  const root=mkdtempSync(join(tmpdir(),'maoqiu-connector-handoff-'))
  const config=join(root,'config.json')
  const store=new Store(join(root,'connector.sqlite'))
  const command={id:'command',threadId:'thread',runId:'run',instanceId:'fixture',kind:'run',payload:{text:'fixture'}}
  store.command(command)
  const event=store.emit(command,'completed',{})
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  let child,exit,socket
  const frames=[]
  server.on('connection',connection=>{
    socket=connection
    connection.on('message',raw=>frames.push(JSON.parse(raw.toString())))
  })
  const settle=async predicate=>{
    const deadline=performance.now()+4000
    while(!predicate()){
      assert.ok(performance.now()<deadline,'connector did not settle its persisted state')
      await delay(30)
    }
  }
  try{
    await once(server,'listening')
    writeFileSync(config,JSON.stringify({
      nodeId:'local',stateDir:root,instances:[],url:`ws://127.0.0.1:${server.address().port}/api/v1/node`
    }))
    child=spawn(process.execPath,['connector/index.ts',config],{
      env:{...process.env,NODE_TOKEN:'connector-handoff-fixture',MAOQIU_NODE_URL:''},
      stdio:['ignore','ignore','inherit','ipc'],windowsHide:true
    })
    exit=once(child,'exit')
    let sequence=0
    async function checkpoint(){
      const request='handoff-check:'+ ++sequence
      const reply=once(child,'message',{signal:AbortSignal.timeout(4000)})
      child.send(request)
      const [result]=await reply
      assert.equal(result.handoff,request)
      return result.ready
    }
    await settle(()=>frames.some(frame=>frame.type==='event'&&frame.event.key===event.key)&&
      frames.some(frame=>frame.type==='receipt'&&frame.commandId===command.id&&frame.status==='done'))
    assert.equal(await checkpoint(),false)
    socket.send(JSON.stringify({type:'ack',key:event.key}))
    await settle(()=>!store.db.prepare('SELECT 1 FROM outbox').get())
    assert.equal(await checkpoint(),false,'an empty event outbox does not confirm the durable command receipt')
    socket.send(JSON.stringify({type:'receipt_ack',commandId:command.id,status:'done'}))
    await settle(()=>Boolean(store.db.prepare("SELECT 1 FROM receipt_acks WHERE id=? AND status='done'").get(command.id)))
    assert.equal(await checkpoint(),true)
  }finally{
    if(child?.connected)child.send('quit',()=>{})
    if(exit)await exit
    socket?.terminate()
    await new Promise(resolve=>server.close(resolve))
    store.db.close()
    rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
})

test('connector filters Node launcher overrides while preserving ordinary environment',async()=>{
  const keys=['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE']
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
  Object.assign(process.env,{NODE_OPTIONS:'--require=fixture-invalid',NODE_PATH:'C:/fixture-node-path',ELECTRON_RUN_AS_NODE:'1'})
  const script=String.raw`(async()=>{const {createInterface}=require('node:readline');for await(const line of createInterface({input:process.stdin})){const q=JSON.parse(line);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{nodeOptions:process.env.NODE_OPTIONS??null,nodePath:process.env.NODE_PATH??null,electronRunAsNode:process.env.ELECTRON_RUN_AS_NODE??null,path:!!process.env.PATH}})+String.fromCharCode(10))}})()`
  const rpc=new Rpc({id:'fixture',name:'DSH fixture',adapterKey:'dsh',workspaceRef:process.cwd(),command:process.execPath,args:['-e',script]})
  try{
    const result=await rpc.request('environment',{},5000)
    assert.deepEqual(result,{nodeOptions:null,nodePath:null,electronRunAsNode:null,path:true})
  }finally{
    rpc.close()
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]}
  }
})

test('RPC stdin 断开时终止仍存活的原生 Agent 子进程', async t => {
  const script = String.raw`const fs=require('node:fs'); try { fs.closeSync(0) } catch {} setInterval(()=>{},1000)`
  const rpc = new Rpc({ id:'stdin-break', name:'DSH fixture', adapterKey:'dsh', workspaceRef:process.cwd(), command:process.execPath,
    args:['-e',script] })
  t.after(() => rpc.close())
  const exited = once(rpc.process, 'close', { signal: AbortSignal.timeout(5000) })
  const request = rpc.request('trigger', {}, 2000)
  // A real broken pipe emits this event asynchronously. Trigger the same
  // transport error deterministically after the child has started.
  await delay(50)
  rpc.process.stdin.destroy(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))
  let requestError
  try { await request } catch (error) { requestError = error }
  assert.ok(requestError, 'stdin error should reject the request')
  await exited
  assert.ok(rpc.process.exitCode !== null || rpc.process.signalCode !== null,
    'transport failure must not leave the child alive')
})

test('RPC 真实 EPIPE 会终止忽略 SIGTERM 的 Agent 及仍在执行的后代进程', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-rpc-process-group-'))
  const heartbeat = join(root, 'heartbeat')
  const descendantScript = `const fs=require('node:fs');process.on('SIGTERM',()=>{});setInterval(()=>fs.appendFileSync(${JSON.stringify(heartbeat)},'.'),20);process.stdout.write('READY')`
  const script = `const fs=require('node:fs');const {spawn}=require('node:child_process');process.on('SIGTERM',()=>{});const child=spawn(process.execPath,['-e',${JSON.stringify(descendantScript)}],{stdio:['ignore','pipe','ignore']});child.stdout.once('data',()=>{fs.closeSync(0);process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'READY',params:{pid:child.pid}})+'\\n')});setInterval(()=>{},1000)`
  const rpc = new Rpc({ id:'broken-pipe-tree', name:'Agent process group fixture', adapterKey:'dsh',
    workspaceRef:root, command:process.execPath, args:['-e',script] })
  let descendantPid
  t.after(() => {
    rpc.close()
    if (descendantPid) { try { process.kill(descendantPid, 'SIGKILL') } catch {} }
    rmSync(root, { recursive:true, force:true, maxRetries:5, retryDelay:100 })
  })
  const [ready] = await Promise.race([once(rpc, 'incoming'), delay(5000).then(() => { throw Error('Agent READY timeout') })])
  descendantPid = ready.params.pid
  const exited = once(rpc.process, 'close')
  await assert.rejects(rpc.request('triggerRealBrokenPipe', {}, 3000), error => error.code === 'EPIPE')
  await Promise.race([exited, delay(1800).then(() => { throw Error('Agent did not exit before replacement delay') })])
  assert.equal(rpc.process.signalCode, 'SIGKILL')
  const size = readFileSync(heartbeat).length
  await delay(1200)
  assert.equal(readFileSync(heartbeat).length, size, 'old Agent tools must stop before a replacement starts')
})

test('Windows RPC 断开后终止仍在工作的原生 Agent 进程树', { skip: process.platform !== 'win32' }, async t => {
  const script = String.raw`
    const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e',"process.stdout.write('ready');setInterval(()=>{},1000)"],
      {stdio:['ignore','pipe','ignore'],windowsHide:true});
    child.stdout.once('data',()=>process.stdout.write(JSON.stringify({method:'ready',params:{pid:child.pid}})+'\n'));
    setInterval(()=>{},1000);
  `
  const rpc = new Rpc({ id:'windows-pipe-tree', name:'Agent process tree fixture', adapterKey:'dsh',
    workspaceRef:process.cwd(), command:process.execPath, args:['-e',script] })
  let descendantPid
  const alive = pid => {
    if (!pid) return false
    try { process.kill(pid, 0); return true }
    catch (error) { if (error.code === 'ESRCH') return false; throw error }
  }
  t.after(() => {
    rpc.close()
    if (alive(descendantPid)) process.kill(descendantPid)
  })
  const [ready] = await once(rpc, 'incoming', { signal: AbortSignal.timeout(5000) })
  descendantPid = ready.params.pid
  assert.equal(alive(descendantPid), true)
  const closed = once(rpc.process, 'close', { signal: AbortSignal.timeout(5000) })
  rpc.process.stdin.destroy(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))
  await closed
  const end = Date.now() + 3000
  while (alive(descendantPid) && Date.now() < end) await delay(25)
  assert.equal(alive(descendantPid), false)
})

test('connector keeps other instances online when a pinned runtime changes',async()=>{
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'maoqiu-changed-scope-')))
  const app=startServer({port:0,dataDir:join(temp,'server'),chat:false})
  let child,exit
  try {
    await once(app.server,'listening')
    const port=app.server.address().port
    const config=join(temp,'node.json')
    const fixture={name:'DSH fixture',adapterKey:'dsh',workspaceRef:temp,command:process.execPath,
      args:['--input-type=commonjs','-e',`(async()=>{${fakeAcp}})()`],env:{MAOQIU_ACP_TEST_LOG:join(temp,'native.log'),DSH_HOME:join(temp,'dsh')}}
    const oldScope='a'.repeat(64)
    app.db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,profileId,runtimeScopeId)
      VALUES('stale','local','DSH stale','dsh',?,'[]',?,'default',?)`).run(temp,new Date().toISOString(),oldScope)
    writeFileSync(config,JSON.stringify({url:'ws://127.0.0.1:'+port+'/api/v1/node',nodeId:'local',stateDir:join(temp,'node'),
      instances:[{...fixture,id:'stale'},{...fixture,id:'fresh'}]}))
    child=spawn(process.execPath,['connector/index.ts',config],{
      env:{...process.env,NODE_TOKEN:app.auth.cfg.nodes.local,MAOQIU_EXPECTED_AGENT_SCOPES:JSON.stringify({stale:oldScope})},
      stdio:['ignore','ignore','inherit','ipc'],windowsHide:true
    })
    exit=once(child,'exit')
    const read=app.db.prepare('SELECT online,capabilities,runtimeScopeId FROM instances WHERE id=?')
    const end=Date.now()+8000
    while(!read.get('fresh')?.online&&Date.now()<end)await delay(50)
    assert.equal(read.get('fresh')?.online,1)
    const stale=read.get('stale')
    assert.equal(stale.online,0)
    assert.equal(stale.runtimeScopeId,oldScope)
    assert.match(JSON.parse(stale.capabilities).error,/使用新实例 ID/)
  } finally {
    if(child?.connected)child.disconnect()
    if(exit)await exit
    await app.close()
    rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
})

test('connector restarts a native DSH process without replaying the interrupted turn',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'maoqiu-native-restart-'))
  const log=join(temp,'native.calls')
  const app=startServer({port:0,dataDir:join(temp,'server'),chat:false})
  let child,exit
  try {
    await once(app.server,'listening')
    const port=app.server.address().port
    const config=join(temp,'node.json')
    writeFileSync(config,JSON.stringify({url:'ws://127.0.0.1:'+port+'/api/v1/node',nodeId:'local',stateDir:join(temp,'node'),
      instances:[{id:'dsh',name:'DSH fixture',adapterKey:'dsh',workspaceRef:temp,env:{MAOQIU_ACP_TEST_LOG:log,DSH_HOME:join(temp,'dsh')},
        command:process.execPath,args:['--input-type=commonjs','-e',`(async()=>{${fakeAcp}})()`]}]}))
    function startConnector(){
      child=spawn(process.execPath,['connector/index.ts',config],{
        env:{...process.env,NODE_TOKEN:app.auth.cfg.nodes.local},
        stdio:['ignore','ignore','inherit','ipc'],windowsHide:true
      })
      exit=once(child,'exit')
    }
    async function disconnectConnector(){
      if(child?.connected)child.disconnect()
      if(!exit)return
      await Promise.race([exit,delay(2000,undefined,{ref:false})])
      if(child.exitCode===null)child.kill()
      await exit
    }
    startConnector()
    async function request(path,body,expected=200){
      const res=await fetch('http://127.0.0.1:'+port+'/api/v1'+path,{
        method:body?'POST':'GET',headers:{Authorization:'Bearer '+app.auth.cfg.ownerToken,'Content-Type':'application/json'},
        body:body&&JSON.stringify(body)
      })
      const result=await res.json()
      assert.equal(res.status,expected,JSON.stringify(result))
      return result
    }
    async function wait(label,fn){
      const end=Date.now()+12000
      while(Date.now()<end){const value=await fn();if(value)return value;await delay(50)}
      assert.fail('timed out: '+label)
    }
    async function status(thread,runId,expected){
      return wait(expected,async()=>{
        const s=await request('/threads/'+thread.id)
        return s.run?.id===runId&&s.run.status===expected?s:null
      })
    }
    const online=()=>wait('DSH handshake',async()=>(await request('/instances')).some(i=>i.id==='dsh'&&i.online))
    await online()
    const original=await request('/threads',{instanceId:'dsh'})
    const first=await request('/threads/'+original.id+'/messages',{text:'first-turn'})
    const completed=await status(original,first.runId,'completed')
    const other=await request('/threads',{instanceId:'dsh'})
    const broken=await request('/threads/'+other.id+'/messages',{text:'disconnect-after-acceptance'})
    const uncertain=await status(other,broken.runId,'uncertain')
    assert.ok(uncertain.messages.some(m=>m.text==='original output'))
    assert.notEqual(completed.thread.sessionId,uncertain.thread.sessionId)
    await request('/threads/'+other.id+'/messages',{text:'do not replay'},409)
    await online()
    await request('/threads/'+original.id+'/model',{modelId:'manual'})
    const follow=await request('/threads/'+original.id+'/messages',{text:'wait-for-cancel'})
    await wait('ACP prompt is written after model setup',async()=>{
      const snapshot=await request('/threads/'+original.id)
      return snapshot.messages.some(m=>m.data.runId===follow.runId&&m.data.controlReady)
    })
    await request('/runs/'+follow.runId+'/commands',{kind:'cancel'})
    const cancelled=await status(original,follow.runId,'cancelled')
    assert.ok(cancelled.messages.some(m=>m.data.runId===follow.runId&&m.data.controlReady))
    assert.equal(cancelled.thread.sessionId,completed.thread.sessionId)
    await disconnectConnector()
    await wait('connector offline',async()=>(await request('/instances')).some(i=>i.id==='dsh'&&!i.online))
    const waiting=[await request('/threads',{instanceId:'dsh'}),await request('/threads',{instanceId:'dsh'})]
    const commands=await Promise.all(waiting.map(t=>request('/threads/'+t.id+'/messages',{text:'crash boundary'})))
    const store=new Store(join(temp,'node','connector.sqlite'))
    try {
      for(const [i,c] of commands.entries()){
        store.command({id:c.commandId,threadId:waiting[i].id,runId:c.runId,taskId:null,kind:'run',instanceId:'dsh',payload:{}})
      }
      store.submit(commands[1].commandId)
    } finally {store.db.close()}
    startConnector()
    await online()
    assert.match((await status(waiting[0],commands[0].runId,'failed')).messages.at(-1).text,/尚未发送/)
    await status(waiting[1],commands[1].runId,'uncertain')
    const calls=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(calls,[
      ['start'],['prompt',completed.thread.sessionId,'first-turn'],
      ['prompt',uncertain.thread.sessionId,'disconnect-after-acceptance'],['start'],
      ['resume',completed.thread.sessionId],['switch',completed.thread.sessionId],
      ['prompt',completed.thread.sessionId,'wait-for-cancel'],['cancel',completed.thread.sessionId],
      ['start']
    ])
  } finally {
    if(child?.connected)child.disconnect()
    if(exit)await Promise.race([exit,delay(2000,undefined,{ref:false})])
    if(child?.exitCode===null)child.kill()
    if(exit)await exit
    await app.close()
    rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
})

test('connector prevents duplicate native session bindings across matching runtimes',()=>{
  const temp=mkdtempSync(join(tmpdir(),'maoqiu-binding-'))
  const store=new Store(join(temp,'connector.sqlite'))
  const command=(id,threadId,instanceId)=>({id,threadId,runId:'run-'+id,taskId:null,kind:'run',instanceId,payload:{}})
  try {
    const first={...command('one','thread-one','codex-a'),projectId:'project-a',profileId:'profile-a',workspaceRef:'C:/workspace',
      payload:{text:'same operation',homeAccess:{token:'fixture-token-one',projectId:'project-a'}}}
    store.command(first)
    store.status('one','done')
    store.bind(first,'C:/workspace','session-one','runtime-a')
    const replay={...first,payload:{text:'same operation',homeAccess:{token:'fixture-token-two',projectId:'project-a'}}}
    assert.equal(store.command(replay).status,'done')
    assert.throws(()=>store.command({...first,payload:{...first.payload,text:'different operation'}}),error=>error.code==='COMMAND_CONFLICT')
    assert.throws(()=>store.command({...first,profileId:'profile-b'}),error=>error.code==='COMMAND_CONFLICT')
    assert.throws(()=>store.bind(command('two','thread-two','codex-b'),'C:/workspace','session-one','runtime-a'),/原生会话已绑定/)
    const otherScope=command('three','thread-three','codex-a')
    store.bind(otherScope,'C:/workspace','session-one','runtime-b',true)
    assert.equal(store.binding(otherScope,'C:/workspace','runtime-b',true),'session-one')
    assert.throws(()=>store.binding(first,'C:/workspace','runtime-b',true),/无法核对/)
    assert.throws(()=>store.binding(otherScope,'C:/workspace','runtime-a',true),/无法核对/)
    assert.notEqual(store.bindingProof(first.threadId,first.instanceId,'C:/workspace','session-one'),
      store.bindingProof(otherScope.threadId,otherScope.instanceId,'C:/workspace','session-one'))
    assert.equal(store.bindingProof(first.threadId,first.instanceId,'C:/other','session-one'),undefined)
    const legacy=command('old','thread-old','codex-a')
    store.bind(legacy,'C:/workspace','old-session')
    assert.equal(store.bindingProof(legacy.threadId,legacy.instanceId,'C:/workspace','old-session'),undefined)
    assert.throws(()=>store.bind(legacy,'C:/workspace','old-session','runtime-b',true),/无法核对/)
    assert.throws(()=>store.bind(command('new','thread-new','codex-a'),'C:/workspace','old-session','runtime-b',true),/原生会话已绑定/)
    assert.throws(()=>store.bind(command('four','thread-four','codex-a'),'C:/workspace','session-one','runtime-a'),/原生会话已绑定/)
    const release={...command('release','thread-one','codex-a'),runtimeScopeId:'a'.repeat(64)}
    store.command(release)
    assert.throws(()=>store.command({...release,runtimeScopeId:'b'.repeat(64)}),error=>error.code==='COMMAND_CONFLICT')
    assert.throws(()=>store.release(release,'C:/workspace','runtime-b','session-one',true),/无法核对/)
    const event=store.release(release,'C:/workspace','runtime-a','session-one')
    assert.equal(event.data.released,true)
    assert.equal(event.runtimeScopeId,release.runtimeScopeId)
    assert.equal(store.saved('release').status,'done')
    assert.throws(()=>store.release(release,'C:/workspace','runtime-a','session-one'),/绑定已变化/)
    store.bind(command('five','thread-five','codex-a'),'C:/workspace','session-one','runtime-a')
  } finally {
    store.db.close()
    rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
})

test('connector serializes workspace writes, cancels queued inputs, and runs independent workspaces concurrently',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'maoqiu-workspace-lock-'))
  const log=join(temp,'native.calls')
  const app=startServer({port:0,dataDir:join(temp,'server'),chat:false})
  let child,exit
  try{
    await once(app.server,'listening')
    const port=app.server.address().port
    const config=join(temp,'node.json')
    const independent=join(temp,'independent')
    mkdirSync(independent)
    const fixture={name:'DSH fixture',adapterKey:'dsh',env:{MAOQIU_ACP_TEST_LOG:log,DSH_HOME:join(temp,'dsh')},
      command:process.execPath,args:['--input-type=commonjs','-e',`(async()=>{${fakeAcp}})()`]}
    writeFileSync(config,JSON.stringify({url:'ws://127.0.0.1:'+port+'/api/v1/node',nodeId:'local',stateDir:join(temp,'node'),
      instances:[{...fixture,id:'dsh',workspaceRef:temp},{...fixture,id:'dsh-other',workspaceRef:independent}]}))
    child=spawn(process.execPath,['connector/index.ts',config],{
      env:{...process.env,NODE_TOKEN:app.auth.cfg.nodes.local},stdio:['ignore','ignore','inherit','ipc'],windowsHide:true
    })
    exit=once(child,'exit')
    async function request(path,body,expected=200){
      const res=await fetch('http://127.0.0.1:'+port+'/api/v1'+path,{
        method:body?'POST':'GET',headers:{Authorization:'Bearer '+app.auth.cfg.ownerToken,'Content-Type':'application/json'},
        body:body&&JSON.stringify(body)
      })
      const data=await res.json()
      assert.equal(res.status,expected,JSON.stringify(data))
      return data
    }
    async function wait(label,fn){
      const end=Date.now()+12000
      while(Date.now()<end){const value=await fn();if(value)return value;await delay(50)}
      assert.fail('timed out: '+label)
    }
    await wait('both connectors online',async()=>(await request('/instances')).filter(i=>i.adapterKey==='dsh'&&i.online).length===2)
    const firstThread=await request('/threads',{instanceId:'dsh'})
    const secondThread=await request('/threads',{instanceId:'dsh'})
    const first=await request('/threads/'+firstThread.id+'/messages',{text:'wait-for-cancel first'})
    await wait('first native run started',()=>readFileSync(log,'utf8').includes('wait-for-cancel first'))
    const setupThread=await request('/threads',{instanceId:'dsh'})
    const setup=await request('/threads/'+setupThread.id+'/model',{prepare:true})
    await wait('connector queued prepare behind the running session',()=>app.db.prepare('SELECT status FROM commands WHERE id=?').get(setup.commandId).status==='received')
    await request('/runs/'+setup.runId+'/commands',{kind:'cancel'})
    await wait('queued prepare cancelled before native invocation',async()=>
      (await request('/threads/'+setupThread.id)).run?.status==='cancelled')
    assert.equal((await request('/threads/'+setupThread.id)).thread.sessionId,null)
    const discardThread=await request('/threads',{instanceId:'dsh'})
    const discard=await request('/threads/'+discardThread.id+'/messages',{text:'must never reach native'})
    await wait('connector received queued input',()=>app.db.prepare('SELECT status FROM commands WHERE id=?').get(discard.commandId).status==='received')
    await request('/runs/'+discard.runId+'/commands',{kind:'cancel'})
    await wait('queued run cancelled without waiting for workspace',async()=>
      (await request('/threads/'+discardThread.id)).run?.status==='cancelled')
    const second=await request('/threads/'+secondThread.id+'/messages',{text:'wait-for-cancel second'})
    await wait('connector received next input',()=>app.db.prepare('SELECT status FROM commands WHERE id=?').get(second.commandId).status==='received')
    const parallelThread=await request('/threads',{instanceId:'dsh-other'})
    await request('/threads/'+parallelThread.id+'/messages',{text:'independent run'})
    await wait('independent workspace finished before first was cancelled',async()=>
      (await request('/threads/'+parallelThread.id)).run?.status==='completed')
    const beforeCancel=readFileSync(log,'utf8').split('\n').filter(line=>line.includes('"prompt"')).map(line=>JSON.parse(line)[2])
    assert.deepEqual(beforeCancel,['wait-for-cancel first','independent run'])
    await request('/runs/'+first.runId+'/commands',{kind:'cancel'})
    await wait('first run ended',async()=>{
      const status=(await request('/threads/'+firstThread.id)).run?.status
      return status==='cancelled'?status:null
    })
    await wait('second run started after workspace became free',()=>readFileSync(log,'utf8').includes('wait-for-cancel second'))
    await request('/runs/'+second.runId+'/commands',{kind:'cancel'})
    await wait('second run ended',async()=>{
      const status=(await request('/threads/'+secondThread.id)).run?.status
      return status==='cancelled'?status:null
    })
    const calls=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(calls.filter(call=>call[0]==='prompt').map(call=>call[2]),['wait-for-cancel first','independent run','wait-for-cancel second'])
  }finally{
    if(child?.connected)child.disconnect()
    if(exit)await Promise.race([exit,delay(2000,undefined,{ref:false})])
    if(child?.exitCode===null)child.kill()
    if(exit)await exit
    await app.close()
    rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
})

test('DSH reads setup notifications and stops when the session changes model before prompt',async t=>{
  const dshModelAcp=String.raw`
const {createInterface}=require('node:readline')
const sessionId='native-a'
const available=[{value:'first',name:'First'},{value:'second',name:'Second'}]
const config=currentValue=>({configOptions:[{id:'pick-model',category:'model',type:'select',currentValue,options:available}]})
const update=current=>({method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',...config(current)}}})
const write=(...frames)=>process.stdout.write(frames.map(frame=>JSON.stringify({jsonrpc:'2.0',...frame})).join('\n')+'\n')
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line)
  const reply=result=>({id,result})
  if(method==='initialize')write(reply({protocolVersion:1}))
  if(method==='session/new')write(update('first'),reply({sessionId}))
  if(method==='session/set_config_option')write(reply(config(params.value)),update('first'))
  if(method==='session/prompt')write(reply({stopReason:'end_turn'}))
}
`
  const adapter=new Dsh({id:'fixture',name:'DSH fixture',adapterKey:'dsh',workspaceRef:process.cwd(),command:process.execPath,
    args:['--input-type=commonjs','-e',`(async()=>{${dshModelAcp}})()`]})
  t.after(()=>adapter.close())
  await adapter.probe()
  const sessionId=await adapter.open()
  assert.equal(adapter.describeModels(sessionId).current,'first')

  const command={id:'command',runId:'run',threadId:'thread',taskId:null,kind:'run',instanceId:'fixture',payload:{modelId:'second'}}
  const models=[]
  const run={sessionId,command,emit:(kind,data)=>{if(kind==='model_state')models.push(data.current)}}
  await assert.rejects(adapter.run(run,{text:'fixture',files:[]}),{code:-32602,message:/未开始运行/})
  assert.equal(models.at(-1),'first')
  assert.equal(adapter.cancelBeforePrompt.has('run'),false)
  assert.equal(adapter.accepted.has('run'),false)
})

test('ACP keeps concurrent native approvals visible in order without answering either automatically', async t => {
  const acp = String.raw`
const {createInterface}=require('node:readline')
const send=frame=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...frame})+'\n')
let prompt
const sessionId='approval-fixture'
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,result}=JSON.parse(line)
  if(method==='initialize')send({id,result:{protocolVersion:1}})
  if(method==='session/new')send({id,result:{sessionId}})
  if(method==='session/prompt'){
    prompt=id
    for(const [i,title] of [[101,'First proposed action'],[102,'Second proposed action']]){
      const toolCallId='call-'+i
      send({method:'session/update',params:{sessionId,update:{sessionUpdate:'tool_call',toolCallId,title}}})
      send({id:i,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId},options:[
        {optionId:'deny',name:'Reject'},{optionId:'once',name:'Allow once'}]}})
    }
  }
  if(id===101&&result?.outcome.optionId!=='deny')process.exit(2)
  if(id===102){
    if(result?.outcome.optionId!=='once')process.exit(3)
    send({id:prompt,result:{stopReason:'end_turn'}})
  }
}
`
  const adapter = new Dsh({ id:'fixture', name:'DSH fixture', adapterKey:'dsh', workspaceRef:process.cwd(), command:process.execPath,
    args:['--input-type=commonjs','-e',`(async()=>{${acp}})()`] })
  t.after(() => adapter.close())
  await adapter.probe()
  const sessionId = await adapter.open()
  const pending = []
  const run = { sessionId, command: { id:'command', runId:'run', threadId:'thread', kind:'run', instanceId:'fixture', payload:{} },
    emit: (kind, data) => { if (kind === 'input_required') pending.push(data) } }
  const running = adapter.run(run, { text:'fixture', files:[] })
  for (let i=0; i<100 && adapter.requests.size<2; i++) await delay(20)
  assert.equal(adapter.requests.size, 2)
  assert.equal(pending.length, 1)
  assert.match(pending[0].text, /^First proposed action/)
  await adapter.answer(run, pending[0].requestId, 'deny')
  assert.equal(pending.length, 2)
  assert.match(pending[1].text, /^Second proposed action/)
  await assert.rejects(adapter.answer(run, pending[0].requestId, 'once'), /请求已过期/)
  await adapter.answer(run, pending[1].requestId, 'once')
  await running
  assert.equal(adapter.requests.size, 0)
})

test('connector credential cleanup isolates live grants and removes only expired orphaned files',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'maoqiu-grant-test-'))
  const root=join(dir,'connector-grants')
  const grants=grantFiles(root)
  const live=grants.create()
  const second=grants.create()
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  live.write('project.json',{token:'synthetic-first'})
  second.write('communication.json',{token:'synthetic-second'})
  assert.throws(()=>second.write('communication.json',{token:'synthetic-third'}),{code:'EEXIST'})
  live.dispose()
  live.dispose()
  assert.equal(existsSync(live.dir),false)
  assert.equal(existsSync(second.dir),true)

  const script=`import { grantFiles } from './connector/grant-files.ts';
    const item = grantFiles(process.argv[1]).create();
    item.write('communication.json', { token: 'synthetic-orphan' });
    process.stdout.write(item.dir);`
  const child=spawn(process.execPath,['--input-type=module','-e',script,root],{windowsHide:true})
  let orphan=''
  child.stdout.on('data',value=>{orphan+=value})
  assert.equal((await once(child,'close'))[0],0)
  assert.ok(existsSync(orphan))
  grants.sweep()
  assert.ok(existsSync(orphan))
  const extra=join(orphan,'unrelated.txt')
  writeFileSync(extra,'leave intact')
  const afterExpiry=Date.now()+25*60*60*1000
  grants.sweep(afterExpiry)
  assert.ok(existsSync(extra))
  rmSync(extra)
  grants.sweep(afterExpiry)
  assert.equal(existsSync(orphan),false)
  assert.equal(existsSync(second.dir),true)
  second.dispose()
})
