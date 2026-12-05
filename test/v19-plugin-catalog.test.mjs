import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { unzipSync, zipSync } from 'fflate'
import { startServer } from '../server/index.ts'
import { pluginHost } from '../server/plugins/host.ts'
import { managePluginCatalog, pluginCatalog } from '../server/plugins/catalog.ts'
import { fingerprint, writeTree } from '../server/plugins/files.ts'
import { excludedPackFile, packFiles } from '../server/plugins/pack-files.ts'
import { buildPluginPacks } from '../scripts/build-plugin-packs.mjs'
import { verifyBundledPluginPacks } from '../scripts/package-desktop.mjs'

const signal=new AbortController().signal
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function temporary(){
  const root=mkdtempSync(join(tmpdir(),'maoqiu-v19-catalog-'))
  return root
}
const cleanup=root=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})

test('N11/N16: 离线默认库与两个独立构建的插件包文件一致，且完整进入桌面库',async t=>{
  const root=temporary(),first=join(root,'first'),second=join(root,'second')
  const release=buildPluginPacks(first)
  buildPluginPacks(second)
  const manifest=JSON.parse(readFileSync(join(first,'plugin-packs.json'),'utf8'))
  assert.equal(manifest.packages.length,14)
  assert.equal(manifest.bundles.length,3)
  assert.deepEqual(readFileSync(join(first,'plugin-packs.json')),readFileSync(join(second,'plugin-packs.json')))
  for(const bundle of manifest.bundles){
    const bytes=readFileSync(join(first,bundle.filename))
    assert.equal(sha(bytes),bundle.sha256)
    assert.deepEqual(bytes,readFileSync(join(second,bundle.filename)))
    const files=unzipSync(bytes),records=JSON.parse(Buffer.from(files['packages.json']).toString('utf8'))
    assert.equal(records.length,bundle.filename==='maoqiubot-workbench-plugins.zip'?2:6)
    assert.deepEqual(Object.keys(files).sort(),['packages.json',...records.map(record=>record.filename)].sort())
    for(const record of records){
      assert.equal(sha(files[record.filename]),record.sha256)
      assert.deepEqual(Buffer.from(files[record.filename]),readFileSync(join(first,record.filename)))
    }
  }
  const host=pluginHost(join(root,'data'))
  t.after(async()=>{await host.close();cleanup(root)})
  await host.ready
  const catalog=pluginCatalog(host)
  assert.equal(catalog.packages.length,14)
  assert.ok(catalog.packages.every(pkg=>!pkg.installed&&!pkg.enabled&&pkg.dependencyStatus==='not-probed'))
  const app=join(root,'desktop-app')
  for(const record of manifest.packages){
    const bytes=readFileSync(join(first,record.filename))
    assert.deepEqual(bytes,readFileSync(join(second,record.filename)))
    assert.equal(sha(bytes),record.sha256)
    const files=new Map(Object.entries(unzipSync(bytes)).map(([path,data])=>[path,Buffer.from(data)]))
    assert.equal(fingerprint(files),record.contentDigest)
    assert.equal(catalog.packages.find(pkg=>pkg.id===record.id).digest,record.contentDigest)
    assert.ok(![...files.keys()].some(path=>/(^|\/)(tests?|__pycache__|node_modules)(\/|$)/.test(path)))
    for(const file of record.files)assert.equal(sha(files.get(file.path)),file.sha256)
    assert.ok(record.files.some(file=>file.path==='LICENSE'))
    const staged=await host.manage({action:'stage',path:join(first,record.filename)},signal,true)
    assert.equal(staged.digest,record.contentDigest)
    await host.manage({action:'activate',id:record.id,digest:staged.digest,trustCode:true,allowNetwork:true},signal,true)
    const installed=pluginCatalog(host).packages.find(pkg=>pkg.id===record.id)
    assert.equal(installed.currentDigest,record.contentDigest)
    assert.equal(installed.enabled,true)
    for(const backend of installed.availableBackendTools)assert.ok(installed.registeredTools.includes(backend.name),backend.name)
    writeTree(join(app,'plugins','packs',record.batch,record.id),files)
  }
  assert.equal(verifyBundledPluginPacks(app),14)
  writeFileSync(join(app,'plugins/packs/batch1/data-lab/README.md'),'changed')
  assert.throws(()=>verifyBundledPluginPacks(app),/内容不一致/)
  assert.equal(release.packages.length,14)
})

test('N16: Windows CRLF 与 LF 文本构建内容一致，二进制不变，运行缓存不进入成品',t=>{
  const root=temporary(),lf=join(root,'lf'),crlf=join(root,'crlf')
  t.after(()=>cleanup(root))
  const text='中文源码\nexport const value = 1\n',binary=Buffer.from([0,13,10,255,128])
  const files=new Map([
    ['src/index.mjs',Buffer.from(text)],['image.png',binary],
    ['__pycache__/module.pyc',Buffer.from('cache')],['.venv/pyvenv.cfg',Buffer.from('local')],
    ['node_modules/third-party/index.js',Buffer.from('dependency')],['.env.local',Buffer.from('TEST_ONLY=1')],
    ['tests/fixture.txt',Buffer.from('fixture')]
  ])
  writeTree(lf,files)
  writeTree(crlf,new Map([...files].map(([name,bytes])=>[name,name.endsWith('.mjs')?Buffer.from(text.replace(/\n/g,'\r\n')):bytes])))
  assert.equal(fingerprint(packFiles(lf)),fingerprint(packFiles(crlf)))
  assert.deepEqual([...packFiles(crlf).keys()],['image.png','src/index.mjs'])
  assert.deepEqual(packFiles(crlf).get('image.png'),binary)
  assert.equal(packFiles(crlf).get('src/index.mjs').toString('utf8'),text)
})

test('N11: 批量安装只暂存；未知/变化摘要与其他待审草稿拒绝，停用和旧信任跨重启保留',async t=>{
  const root=temporary(),dir=join(root,'data')
  let host=pluginHost(dir)
  t.after(async()=>{await host.close();cleanup(root)})
  await host.ready
  const catalog=pluginCatalog(host),ids=catalog.packages.filter(pkg=>pkg.batch!=='workbench').map(pkg=>pkg.id)
  const expectedDigests=Object.fromEntries(catalog.packages.map(pkg=>[pkg.id,pkg.digest]))
  const stage=body=>managePluginCatalog(host,{action:'stage',ids,expectedDigests,...body},signal)
  await assert.rejects(()=>stage({ids:['../escape']}),/不存在/)
  await assert.rejects(()=>stage({ids:[ids[0]],expectedDigests:{[ids[0]]:'bad'}}),/版本已改变/)
  assert.equal(host.list().plugins.length,1)
  const before=host.list().summary.runningWorkers
  const result=await stage({})
  assert.equal(result.results.length,12)
  assert.ok(host.list().plugins.filter(pkg=>pkg.id!=='web').every(pkg=>pkg.pending&&!pkg.current&&!pkg.enabled))
  assert.equal(host.list().summary.runningWorkers,before)
  const review=await host.manage({action:'review',id:'data-lab'},signal,true)
  await assert.rejects(()=>host.manage({action:'activate',id:'data-lab',digest:review.digest},signal,true),/确认.*执行权限/)
  await host.manage({action:'activate',id:'data-lab',digest:review.digest,trustCode:true},signal,true)
  assert.ok(host.tools.has('data_lab__chart_spec'))
  await host.manage({action:'disable',id:'data-lab'},signal,true)
  assert.equal((await stage({ids:['data-lab']})).results[0].staged,false)
  assert.equal(host.tools.has('data_lab__chart_spec'),false)
  await host.close()
  host=pluginHost(dir)
  await host.ready
  assert.equal(pluginCatalog(host).packages.find(pkg=>pkg.id==='data-lab').explicitlyDisabled,true)
  assert.equal(host.tools.has('data_lab__chart_spec'),false)
  const pkg=catalog.packages.find(item=>item.id==='data-lab')
  const files=packFiles(join('plugins/packs',pkg.batch,pkg.id))
  const manifest=JSON.parse(files.get('plugin.json').toString('utf8'))
  files.set('plugin.json',Buffer.from(JSON.stringify({...manifest,version:'9.9.9'})))
  const custom=join(root,'custom.zip')
  writeFileSync(custom,zipSync(Object.fromEntries(files)))
  await host.manage({action:'stage',path:custom},signal,true)
  await assert.rejects(()=>stage({ids:['data-lab']}),/已有其他待审草稿/)
  assert.equal(host.list().plugins.find(item=>item.id==='data-lab').pending.manifest.version,'9.9.9')
})

test('N11: 默认库真实 API 仅 owner 可读写，批量安装不授信不启用，插件主列表可审查',async t=>{
  const root=temporary(),app=startServer({port:0,dataDir:join(root,'data'),chat:false})
  t.after(async()=>{await app.close();cleanup(root)})
  await once(app.server,'listening')
  const url=`http://127.0.0.1:${app.server.address().port}/api/v1`
  const denied=await fetch(url+'/chat/plugins/catalog')
  assert.equal(denied.status,401)
  const api=async(path,body)=>{
    const response=await fetch(url+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+app.auth.cfg.ownerToken,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
    const result=await response.json()
    assert.equal(response.status,200,JSON.stringify(result))
    return result
  }
  const {packages}=await api('/chat/plugins/catalog')
  const selected=packages.filter(pkg=>['data-lab','document-studio'].includes(pkg.id))
  await api('/chat/plugins/catalog',{action:'stage',ids:selected.map(pkg=>pkg.id),expectedDigests:Object.fromEntries(selected.map(pkg=>[pkg.id,pkg.digest]))})
  const list=await api('/chat/plugins')
  assert.ok(selected.every(pkg=>list.plugins.some(item=>item.id===pkg.id&&item.pending&&!item.enabled)))
  const review=await api('/chat/plugins',{action:'review',id:'document-studio'})
  assert.equal(review.digest,selected.find(pkg=>pkg.id==='document-studio').digest)
})

test('N16: 679b548 真实旧插件成品升级为默认库新包，新增权限需重审，回滚不复活后台授权',async t=>{
  const baseline='679b548d65c287ca11313995badf7746acf8341a'
  const root=temporary(),host=pluginHost(join(root,'data'))
  t.after(async()=>{await host.close();cleanup(root)})
  await host.ready
  const catalog=pluginCatalog(host)
  for(const pkg of catalog.packages.filter(pkg=>pkg.batch!=='workbench')){
    const old=unzipSync(execFileSync('git',['archive','--format=zip',baseline+':plugins/packs/'+pkg.batch+'/'+pkg.id],{maxBuffer:8*1024*1024,windowsHide:true}))
    const files=Object.fromEntries(Object.entries(old).filter(([path])=>!path.endsWith('/')&&!path.split('/').some(excludedPackFile)).sort(([a],[b])=>a<b?-1:a>b?1:0))
    const path=join(root,pkg.id+'-old.zip')
    writeFileSync(path,zipSync(files,{mtime:new Date(2000,0,1),level:9}))
    const staged=await host.manage({action:'stage',path},signal,true)
    await host.manage({action:'activate',id:pkg.id,digest:staged.digest,trustCode:true,allowNetwork:true},signal,true)
  }
  const old=host.list().plugins.find(pkg=>pkg.id==='data-lab').current
  await host.manage({action:'grant_background',id:'data-lab',tools:['data_lab__chart_spec'],allowExternalCode:true},signal,true)
  await host.manage({action:'disable',id:'data-lab'},signal,true)
  await managePluginCatalog(host,{action:'stage',ids:catalog.packages.map(pkg=>pkg.id),expectedDigests:Object.fromEntries(catalog.packages.map(pkg=>[pkg.id,pkg.digest]))},signal)
  const pending=host.list().plugins.find(pkg=>pkg.id==='data-lab')
  assert.equal(pending.enabled,false)
  assert.equal(pending.explicitlyDisabled,true)
  assert.equal(pending.current.digest,old.digest)
  if(pending.pending){
    await assert.rejects(()=>host.manage({action:'activate',id:'data-lab',digest:pending.pending.digest},signal,true),/信任|执行权限/)
    await host.manage({action:'activate',id:'data-lab',digest:pending.pending.digest,trustCode:true},signal,true)
    assert.equal(host.list().plugins.find(pkg=>pkg.id==='data-lab').backgroundGrants.length,0)
    await host.manage({action:'rollback',id:'data-lab',digest:old.digest,trustCode:true},signal,true)
    const rolled=host.list().plugins.find(pkg=>pkg.id==='data-lab')
    assert.equal(rolled.current.digest,old.digest)
    assert.equal(rolled.backgroundGrants.length,0)
  }else assert.equal(pending.current.digest,catalog.packages.find(pkg=>pkg.id==='data-lab').digest)
})
