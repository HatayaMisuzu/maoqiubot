import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { pluginHost } from '../server/plugins/host.ts'
import { browserLaunchOptions } from '../server/plugins/browser-mcp.ts'
import { toolCall, toolsFor } from '../server/chat/tools.ts'
import { mainUserPrincipal } from '../server/chat/principal.ts'
import { openDatabase } from '../server/db/index.ts'
import { fixtureMcpServer } from './fixtures/mcp-server.mjs'

async function serve(t,handler){
  const server=createServer(handler)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
  return `http://127.0.0.1:${server.address().port}`
}

async function host(t,testOrigin){
  const dir=await mkdtemp(join(tmpdir(),'maoqiu-mcp-test-'))
  const db=openDatabase(dir),plugins=pluginHost(dir,{testOrigin})
  t.after(async()=>{await plugins.closeMcp();db.close();await rm(dir,{recursive:true,force:true,maxRetries:3})})
  await plugins.ready
  return {plugins,dir,db,
    core(thread='main',signal=new AbortController().signal){return {db,dir,plugins,signal,
      actor:'user',principal:mainUserPrincipal(null),thread:{id:thread,projectId:null},current:{id:'fixture',text:'MCP fixture'},
      model:{shareProject:true,sharePersonal:true,shareAttachments:true},allowedInstances:[],materials:[],attachmentIds:[]}},
    manage:(id,action,args={},signal=new AbortController().signal)=>plugins.manage({id,action,...args},signal,true)}
}

test('MCP stdio 使用真实子进程、分页发现、确认、撤权及关闭',async t=>{
  const h=await host(t),id='mcp-stdio-fixture',name='mcp_stdio_fixture__fixture_echo'
  const config={kind:'stdio',command:process.execPath,args:[fileURLToPath(new URL('fixtures/mcp-server.mjs',import.meta.url)),'stdio-fixture']}
  await assert.rejects(h.plugins.manage({id,action:'mcp_configure',...config,authorize:true},new AbortController().signal),/本机所有者/)
  await h.manage(id,'mcp_configure',{...config,authorize:true})
  const listing=await h.manage(id,'mcp_test')
  assert.deepEqual(listing.tools.map(tool=>tool.name),['fixture_echo','fixture_fail'])
  assert.equal(listing.called,false)
  assert.equal(toolsFor(h.core()).some(tool=>tool.name===name),false)
  await h.manage(id,'mcp_configure',{...config,authorize:true,tools:['fixture_echo','fixture_fail']})
  await h.manage(id,'mcp_enable')
  const core=h.core(),call=toolCall(core,name,JSON.stringify({text:'标准输入输出 · 子进程'}))
  assert.equal(call.confirm,true)
  assert.throws(()=>toolCall(core,name,'{"text":5}'),/参数不符合定义/)
  const receipt=await call.execute()
  assert.equal(receipt.content[0].text,'标准输入输出 · 子进程')
  assert.notEqual(receipt.structured.pid,process.pid)
  assert.equal((await toolCall(core,'mcp_stdio_fixture__fixture_fail','{}').execute()).error.code,'mcp_tool_error')
  assert.equal(toolsFor({...core,actor:'system',backgroundProjectId:null}).some(tool=>tool.name===name),false)
  assert.equal(toolsFor({...core,model:{...core.model,sharePersonal:false}}).some(tool=>tool.name===name),false)
  const retained=toolCall(core,name,'{"text":"旧授权"}')
  await h.manage(id,'mcp_disable')
  assert.throws(()=>retained.execute(),/授权已撤回/)
  assert.throws(()=>process.kill(receipt.structured.pid,0),{code:'ESRCH'})
  await h.manage(id,'mcp_uninstall')
  assert.equal(h.plugins.list().mcpServers.some(item=>item.id===id),false)
})

test('MCP Streamable HTTP 实际握手、迁移保留配置、调用中断和重连',async t=>{
  let received=0,beginPending
  const pendingRequest=new Promise(resolve=>{beginPending=resolve})
  const origin=await serve(t,async(req,res)=>{
    if(req.headers.authorization!=='Bearer managed-fixture-token'){res.writeHead(401).end();return}
    const mcp=fixtureMcpServer(params=>{received++;if(params.arguments?.delayMs)beginPending()})
    try{
      const transport=new WebStandardStreamableHTTPServerTransport({enableJsonResponse:true})
      await mcp.connect(transport)
      const request=new Request(origin+req.url,{method:req.method,headers:req.headers,
        ...(req.method==='POST'?{body:Readable.toWeb(req),duplex:'half'}:{})})
      const answer=await transport.handleRequest(request)
      res.writeHead(answer.status,Object.fromEntries(answer.headers))
      if(answer.body)await new Promise(resolve=>Readable.fromWeb(answer.body).pipe(res).once('finish',resolve).once('close',resolve))
      else res.end()
    }finally{await mcp.close()}
  })
  const h=await host(t,origin),id='mcp-http-fixture',env='MAOQIU_MCP_KEY_HTTP_FIXTURE'
  t.after(()=>{delete process.env[env]})
  const config={kind:'http',endpoint:origin+'/mcp',keyEnv:env,authorize:true}
  await assert.rejects(h.manage('mcp-denied','mcp_configure',{...config,endpoint:'https://127.0.0.2/mcp'}),/超出授权/)
  await h.manage(id,'mcp_configure',config)
  await assert.rejects(h.manage(id,'mcp_test'),/等待授权/)
  process.env[env]='managed-fixture-token'
  assert.equal((await h.manage(id,'mcp_test')).tools.length,2)
  await h.manage(id,'mcp_configure',{...config,tools:['fixture_echo']})
  await h.manage(id,'mcp_enable')
  const name='mcp_http_fixture__fixture_echo',c=h.core()
  assert.equal((await toolCall(c,name,'{"text":"中文 HTTP 调用"}').execute()).content[0].text,'中文 HTTP 调用')
  const ctrl=new AbortController()
  const active=toolCall(h.core('main',ctrl.signal),name,'{"text":"延迟响应","delayMs":2500}').execute()
  const rejected=assert.rejects(active,/取消 HTTP 测试/)
  await pendingRequest
  ctrl.abort(Error('取消 HTTP 测试'))
  await rejected
  assert.equal((await toolCall(c,name,'{"text":"重连后调用"}').execute()).content[0].text,'重连后调用')
  assert.equal(received,3)
  const stored=await readFile(join(h.dir,'plugins.json'),'utf8')
  assert.match(stored,/MAOQIU_MCP_KEY_HTTP_FIXTURE/)
  assert.doesNotMatch(stored,/managed-fixture-token/)
  const restarted=pluginHost(h.dir,{testOrigin:origin})
  t.after(()=>restarted.closeMcp())
  await restarted.ready
  for(let attempts=0;attempts<50&&!restarted.tools.has(name);attempts++)await delay(20)
  assert.ok(restarted.tools.has(name))
})

test('Playwright MCP 真实浏览器读取、表单确认、截图和会话隔离', {timeout:45000},async t=>{
  try{browserLaunchOptions()}catch{t.skip('需要安装 Playwright Chromium 或系统 Edge');return}
  let submitted='',privateReached=false
  const internal=await serve(t,(_req,res)=>{privateReached=true;res.end('internal forbidden')})
  const origin=await serve(t,async(req,res)=>{
    res.setHeader('Content-Type','text/html; charset=utf-8')
    if(req.url==='/redirect'){res.writeHead(302,{Location:internal}).end();return}
    if(req.url==='/done'&&req.method==='POST'){
      for await(const chunk of req)submitted+=chunk.toString()
      res.end('<title>表单已收到</title><h1>表单已收到</h1>');return
    }
    res.end(`<title>毛球浏览器夹具</title><h1>页面内容</h1><script>document.body.append('动态内容-小毛球')</script>
      <form method="post" action="/done"><label>姓名<input name="value"></label><button>确认发送</button></form>`)
  })
  const h=await host(t,origin),id='mcp-browser'
  const config={origins:[origin],writeOrigin:origin,authorize:true}
  await h.manage(id,'mcp_configure',config)
  const list=await h.manage(id,'mcp_test')
  assert.equal(list.tools.some(tool=>tool.name.includes('run_code')),false)
  assert.ok(list.tools.some(tool=>tool.name==='browser_navigate'))
  await h.manage(id,'mcp_configure',{...config,tools:list.tools.map(tool=>tool.name)})
  await h.manage(id,'mcp_enable')
  const core=h.core(),call=(name,args={},c=core)=>toolCall(c,'mcp_browser__browser_'+name,JSON.stringify(args))
  const visit=await call('navigate',{url:origin}).execute()
  assert.equal(visit.error,undefined,JSON.stringify(visit))
  const snap=await call('snapshot').execute()
  const page=snap.content.map(item=>item.text).join('\n')
  assert.match(page,/动态内容-小毛球/)
  const textbox=page.match(/textbox[^\n]*\[ref=([^\]]+)\]/)?.[1]
  const button=page.match(/button[^\n]*\[ref=([^\]]+)\]/)?.[1]
  assert.ok(textbox&&button,page)
  const type=call('type',{target:textbox,text:'中文示例'})
  assert.equal(type.confirm,true)
  assert.equal((await type.execute()).error,undefined)
  const click=call('click',{target:button})
  assert.equal(click.confirm,true)
  assert.equal(submitted,'')
  const finished=await click.execute()
  assert.equal(finished.error,undefined,JSON.stringify(finished))
  assert.equal(new URLSearchParams(submitted).get('value'),'中文示例')
  const screenshot=await call('take_screenshot',{scale:'css'}).execute()
  assert.equal(screenshot.error,undefined,JSON.stringify(screenshot))
  const bytes=await readFile(join(h.dir,'attachments',screenshot.attachments[0]))
  assert.ok(bytes.length>500&&bytes.subarray(1,4).toString()==='PNG')
  await assert.rejects(call('navigate',{url:'file:///C:/Windows/win.ini'}).execute(),/授权站点/)
  await assert.rejects(call('navigate',{url:internal}).execute(),/授权站点/)
  await call('navigate',{url:origin+'/redirect'}).execute()
  assert.equal(privateReached,false)
  const other=await call('tabs',{action:'list'},h.core('separate-thread')).execute()
  assert.doesNotMatch(JSON.stringify(other),/表单已收到|\/done/)
  assert.equal(toolsFor({...core,actor:'system',backgroundProjectId:null}).some(tool=>tool.name.startsWith('mcp_browser__')),false)
  await h.manage(id,'mcp_disable')
  assert.throws(()=>click.execute(),/授权已撤回/)
})
