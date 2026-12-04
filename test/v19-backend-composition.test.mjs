import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { unzipSync } from 'fflate'
import { startServer } from '../server/index.ts'
import { addressAllowed } from '../server/plugins/http.ts'

const repo=fileURLToPath(new URL('../',import.meta.url))
const installedPython=join(repo,'build/v19-plugin-env',process.platform==='win32'?'Scripts/python.exe':'bin/python')
const python=process.env.MAOQIU_TEST_PYTHON??(existsSync(installedPython)?installedPython:process.platform==='win32'?'python':'python3')
const dependencies=spawnSync(python,['-B','-c','import duckdb, vl_convert, pptx; from PIL import Image'],{windowsHide:true,stdio:'ignore'}).status===0
const decision=(tool,args)=>({action:'tool',tool,arguments:JSON.stringify(args)})

test('N05/N14: 真实主聊Worker组合受控HTTP、文件、数据图表、文档、来源入库与API回读',{
  skip:!dependencies&&'请按插件锁文件安装Python环境并设置MAOQIU_TEST_PYTHON'
},async t=>{
  const lan=Object.values(networkInterfaces()).flat().find(row=>row?.family==='IPv4'&&!row.internal&&addressAllowed(row.address,'lan'))
  if(!lan){t.skip('缺少宿主许可的本机私网接口；不会为测试放宽loopback/SSRF边界');return}
  const root=mkdtempSync(join(tmpdir(),'maoqiu-backend-composition-'))
  const workspace=join(root,'workspace')
  mkdirSync(workspace)
  const csv='team,units,price\nA,2,10\nB,5,3\nA,3,4\nB,1,5\n'
  let sourceUrl
  const networkCalls=[]
  const endpoint=createServer((req,res)=>{
    networkCalls.push({method:req.method,path:req.url})
    if(req.method!=='GET'||req.url!=='/sales'){res.writeHead(404);res.end();return}
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({csv,sourceUrl,fixtureOnly:true}))
  })
  let app
  t.after(async()=>{
    await app?.close()
    endpoint.closeAllConnections()
    await new Promise(resolve=>endpoint.close(resolve))
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100})
  })
  endpoint.listen(0,lan.address)
  await once(endpoint,'listening')
  const origin=`http://${lan.address}:${endpoint.address().port}`
  sourceUrl=origin+'/sales'
  const requestText='从已授权服务获取测试CSV，实际保存、汇总、生成图表与报告，登记真实来源和附件并回读核对'
  const receipts=new Map(),catalogued=new Set(),schemas=new Set()
  const requests=[]
  const get=name=>{
    const receipt=receipts.get(name)
    assert.ok(receipt,`缺少真实回执：${name}`)
    assert.equal(receipt.ok,true,JSON.stringify(receipt))
    return receipt.result
  }
  const source=()=>get('service_connect__connection_read').result.data
  const analysis=()=>get('data_lab__export_analysis')
  const rows=()=>analysis().data.rows
  const table=()=>rows().map(([team,revenue])=>`${team}: ${revenue}`).join('; ')
  const artifactIds=()=>[
    get('local_files_archive').id,
    ...analysis().artifacts.map(item=>item.attachmentId),
    ...get('document_studio__create_slides').artifacts.map(item=>item.attachmentId),
    get('deliverable_create').attachmentId
  ]
  const actions=[
    ['service_connect__connection_read',()=>({connectionId:'sales'})],
    ['local_files_write',()=>({root:0,path:'sales.csv',body:source().csv})],
    ['local_files_read',()=>({root:0,path:'sales.csv'})],
    ['local_files_archive',()=>({root:0,path:'sales.csv'})],
    ['data_lab__export_analysis',()=>({readRoot:0,writeRoot:0,datasets:[{name:'sales',path:'sales.csv'}],
      sql:'SELECT team, SUM(units * price) AS revenue FROM sales GROUP BY team ORDER BY team',
      output:'analysis.json',chart:{x:'team',y:'revenue',output:'analysis.png'}})],
    ['document_studio__create_slides',()=>({writeRoot:0,output:'report.pptx',slides:[
      {title:'Verified sales analysis',body:table()},
      {title:'Evidence and comparison',body:`Difference: ${rows()[0][1]-rows()[1][1]}; source: ${source().sourceUrl}`}
    ]})],
    ['document_studio__inspect_document',()=>({readRoot:0,source:'report.pptx'})],
    ['deliverable_create',()=>({format:'md',title:'Verified sales report',filename:'report.md',localPath:'report.md',writeRootIndex:0,
      content:`# Verified sales report\n\n${table()}\n\nDifference: ${rows()[0][1]-rows()[1][1]}\n\nSource: ${source().sourceUrl}\n\nSource record: ${get('local_files_archive').sourceId}`})],
    ['home_record_save',()=>({type:'note',sourceId:get('local_files_archive').sourceId,body:JSON.stringify({
      sourceUrl:source().sourceUrl,sourceId:get('local_files_archive').sourceId,
      rows:rows(),difference:rows()[0][1]-rows()[1][1],attachmentIds:artifactIds(),
      analysis:analysis().artifacts,slides:get('document_studio__create_slides').artifacts,
      deliverableId:get('deliverable_create').id
    })})],
    ['home_get',()=>({kind:'record',id:get('home_record_save').id})]
  ]
  const planned=new Set(actions.map(([name])=>name))
  app=startServer({dataDir:join(root,'data'),port:0,chatProvider:{
    name:'deterministic decisions; real composed worker, HTTP, files, Python and database',
    async generate(prompt,_attachments,wire){
      const input=JSON.parse(prompt.slice(prompt.indexOf('\n{')+1))
      if(input.currentUserRequest!==requestText)return {action:'reply',text:'fixture ready'}
      // The model view intentionally keeps only recent results. Accumulate only
      // actual host receipts, rather than pretending earlier tool output exists.
      for(const receipt of input.toolResults??[]){
        if(planned.has(receipt.tool)){
          assert.equal(receipt.ok,true,JSON.stringify(receipt))
          receipts.set(receipt.tool,receipt)
        }
        if(receipt.tool==='tool_catalog_search'&&receipt.ok)
          for(const item of receipt.result.items??[])catalogued.add(item.name)
        if(receipt.tool==='tool_schema_read'&&receipt.ok)schemas.add(receipt.result.name)
      }
      requests.push({visibleResults:(input.toolResults??[]).length,tools:wire.tools.length,completed:receipts.size})
      const next=actions.find(([name])=>!receipts.has(name))
      if(!next){
        const checked=get('home_get')
        assert.equal(checked.id,get('home_record_save').id)
        assert.deepEqual(JSON.parse(checked.body).rows,[['A',32],['B',20]])
        return {action:'reply',text:'组合真实链路已完成：'+checked.id}
      }
      const [name,argumentsFor]=next
      if(!catalogued.has(name))return decision('tool_catalog_search',{query:name})
      if(!schemas.has(name)||!wire.tools.some(tool=>tool.name===name))return decision('tool_schema_read',{name})
      return decision(name,argumentsFor())
    }
  }})
  await once(app.server,'listening')
  const host=`http://127.0.0.1:${app.server.address().port}`
  const headers={Authorization:'Bearer '+app.auth.cfg.ownerToken,'Content-Type':'application/json'}
  const api=async(path,body)=>{
    const response=await fetch(host+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)})
    const value=await response.json()
    assert.equal(response.status,200,`${path}: ${JSON.stringify(value)}`)
    return value
  }
  const catalog=await api('/chat/plugins/catalog')
  const selected=catalog.packages.filter(pkg=>['service-connect','data-lab','document-studio'].includes(pkg.id))
  await api('/chat/plugins/catalog',{action:'stage',ids:selected.map(pkg=>pkg.id),expectedDigests:Object.fromEntries(selected.map(pkg=>[pkg.id,pkg.digest]))})
  for(const pkg of selected)await api('/chat/plugins',{action:'activate',id:pkg.id,digest:pkg.digest,trustCode:true,allowNetwork:true})
  for(const id of ['data-lab','document-studio'])await api('/chat/plugins',{action:'configure',id,config:{pythonExecutable:python}})
  await api('/chat/plugins',{action:'configure',id:'service-connect',allowNetwork:true,config:{connections:[{id:'sales',httpTool:{
    name:'sales',description:'Read the explicitly authorized synthetic local CSV dataset',
    endpoint:origin,path:'/sales',privateLan:true,method:'GET',parameters:{type:'object',properties:{},additionalProperties:false}
  }}]}})
  await api('/chat/policy',{readRoots:[workspace],writeRoots:[workspace],toolBudget:50,toolHardLimit:80})
  const project=await api('/projects',{name:'受控组合业务隔离验收'})
  const thread=await api('/threads',{projectId:project.id,title:'HTTP到图表与报告的真实组合'})
  const sent=await api(`/threads/${thread.id}/messages`,{text:requestText,toolBudget:{softLimit:50,hardLimit:80}})
  let reply,snapshot
  const approvals=new Map()
  for(let attempt=0;attempt<2400;attempt++){
    snapshot=await api(`/threads/${thread.id}`)
    const proposal=snapshot.mainChat?.pending.find(item=>item.messageId===sent.messageId)?.proposal
    if(proposal&&!approvals.has(proposal.id)){
      assert.ok(['local_files_write','local_files_archive'].includes(proposal.tool),
        '新增受控派生产物不应再次确认；仅批准现有内置文件写入/归档的明确测试操作')
      approvals.set(proposal.id,{tool:proposal.tool,reason:proposal.reason})
      await api('/chat/approve',{messageId:sent.messageId,approvalId:proposal.id,approved:true})
    }
    reply=snapshot.messages.find(item=>item.role==='assistant'&&item.data?.replyTo===sent.messageId)
    if(reply)break
    await delay(25)
  }
  assert.match(reply?.text??'',/组合真实链路已完成/,JSON.stringify({requests,receipts:[...receipts],messages:snapshot?.messages.slice(-4)}))
  assert.equal(receipts.size,actions.length)
  assert.ok(requests.length>12,'真实Worker跨多次发现和后端步骤完成同一个组合任务')
  assert.ok(requests.some(request=>request.completed>6),'累计回执不依赖最近六条模型视图')
  assert.deepEqual(networkCalls,[{method:'GET',path:'/sales'}])
  assert.equal(get('local_files_read').text,csv)
  assert.equal(readFileSync(join(workspace,'sales.csv'),'utf8'),csv)
  assert.deepEqual(JSON.parse(readFileSync(join(workspace,'analysis.json'),'utf8')).rows,[['A',32],['B',20]])
  const decoded=spawnSync(python,['-B','-c','from PIL import Image; import sys; image=Image.open(sys.argv[1]); image.verify(); print(image.format)',join(workspace,'analysis.png')],{windowsHide:true,encoding:'utf8'})
  assert.equal(decoded.status,0,decoded.stderr)
  assert.match(decoded.stdout,/PNG/)
  assert.equal(get('document_studio__inspect_document').data.slides,2)
  const deck=unzipSync(readFileSync(join(workspace,'report.pptx')))
  assert.equal(Object.keys(deck).filter(path=>/^ppt\/slides\/slide\d+\.xml$/.test(path)).length,2)
  assert.match(Buffer.from(deck['ppt/slides/slide1.xml']).toString('utf8'),/A: 32; B: 20/)
  const record=await api('/records/'+get('home_record_save').id)
  const body=JSON.parse(record.body)
  assert.equal(record.projectId,project.id)
  assert.equal(record.sourceId,get('local_files_archive').sourceId)
  assert.equal(body.sourceUrl,sourceUrl)
  assert.deepEqual(body.rows,[['A',32],['B',20]])
  assert.equal(body.difference,12)
  assert.deepEqual(body.attachmentIds,artifactIds())
  const archived=await api('/sources/'+record.sourceId)
  assert.equal(archived.text,csv)
  assert.ok(archived.attachmentIds.includes(get('local_files_archive').id))
  for(const artifact of [...analysis().artifacts,...get('document_studio__create_slides').artifacts]){
    const download=await fetch(host+artifact.downloadPath,{headers})
    assert.equal(download.status,200)
    const bytes=Buffer.from(await download.arrayBuffer())
    assert.equal(bytes.length,artifact.bytes)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),artifact.sha256)
  }
  const report=await api('/deliverables/'+get('deliverable_create').id)
  assert.equal(report.projectId,project.id)
  assert.equal(report.attachmentId,get('deliverable_create').attachmentId)
  const reportFile=await fetch(host+'/api/v1/attachments/'+report.attachmentId+'?download=1',{headers})
  assert.equal(reportFile.status,200)
  const markdown=await reportFile.text()
  assert.match(markdown,/A: 32; B: 20/)
  assert.ok(markdown.includes(sourceUrl))
  const job=app.db.prepare('SELECT status,inFlight,checkpoint FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(job.status,'done')
  assert.equal(job.inFlight,null)
  const progress=JSON.parse(job.checkpoint).progress
  assert.equal(progress.receiptReplays,0)
  assert.ok(reply.data.executionStats.effectiveProgressCount>=4)
  t.diagnostic(JSON.stringify({model:'mock decisions only',realWorker:true,requests:requests.length,actions:receipts.size,
    httpRequests:networkCalls.length,sourceId:record.sourceId,recordId:record.id,attachmentCount:body.attachmentIds.length,
    rows:body.rows,slides:2,receiptReplays:progress.receiptReplays,approvals:[...approvals.values()]}))
})
