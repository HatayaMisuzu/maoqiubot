import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'
import { fail } from '../db/primitives.ts'
import { fingerprint } from './files.ts'
import { excludedPackFile, packFiles } from './pack-files.ts'
import type { pluginHost } from './host.ts'
import { controlledBackendTools } from './controlled-backend.ts'

const source=fileURLToPath(new URL('../../plugins/packs/',import.meta.url))
type Host=ReturnType<typeof pluginHost>

function catalogBatches(root = source){
  return readdirSync(root,{withFileTypes:true})
    .filter(entry=>entry.isDirectory()&&!entry.name.startsWith('.')&&!excludedPackFile(entry.name))
    .map(entry=>entry.name)
    .sort((a,b)=>a<b?-1:a>b?1:0)
}

function packages(){
  return catalogBatches(source).flatMap(batch=>readdirSync(join(source,batch),{withFileTypes:true})
    .filter(entry=>entry.isDirectory()).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0).map(entry=>{
      const path=join(source,batch,entry.name),files=packFiles(path)
      const manifest=JSON.parse(files.get('plugin.json')!.toString('utf8'))
      if(manifest.id!==entry.name)throw Error('默认插件库 ID 不匹配')
      return {id:entry.name,batch,manifest,files,digest:fingerprint(files)}
    }))
}

export function pluginCatalog(host:Host){
  const installed=host.list()
  return {source:'project-distribution',platform:process.platform,safe:installed.safe,packages:packages().map(pkg=>{
    const current=installed.plugins.find(plugin=>plugin.id===pkg.id)
    const lockFiles=[...pkg.files.keys()].filter(name=>/^(?:requirements.*\.(?:lock|txt)|package-lock\.json|runtime-lock\.json|DEPS_LOCK\.md|LOCKED-DEPENDENCIES\.md)$/.test(name))
    return {id:pkg.id,batch:pkg.batch,digest:pkg.digest,manifest:pkg.manifest,
      installed:Boolean(current?.current),enabled:current?.enabled??false,explicitlyDisabled:current?.explicitlyDisabled??false,
      currentDigest:current?.current?.digest,pendingDigest:current?.pending?.digest,
      updateAvailable:Boolean(current?.current&&current.current.digest!==pkg.digest),
      runtimeState:current?.runtimeState??'not-installed',registeredTools:current?.tools??[],
      availableBackendTools:pkg.manifest.controlledBackend?controlledBackendTools(pkg.id).map(tool=>({
        name:pkg.id.replaceAll('-','_')+'__'+tool.name,description:tool.description,risk:tool.risk,
        file:tool.file,network:tool.network})):[],
      execution:{foreground:Boolean(current?.loaded),subbotAssignable:current?.subbotAssignable??false,
        backgroundGrants:(current?.backgroundGrants??[]).filter(grant=>grant.digest===current?.current?.digest)
          .map(grant=>({principalKind:grant.principalKind,projectId:grant.projectId,tools:grant.tools,expiresAt:grant.expiresAt}))},
      skills:pkg.manifest.skills??[],dependencyFiles:lockFiles,
      requires:pkg.manifest.requires??[],hasCode:Boolean(pkg.manifest.entry||pkg.manifest.controlledBackend),
      hasNetwork:pkg.manifest.capabilities.some((cap:string)=>cap.startsWith('network.')),
      error:current?.error,
      readiness:current?.error?'error':current?.loaded?'host-ready':current?.enabled?'waiting':'not-enabled',
      dependencyStatus:'not-probed',
      nextAction:current?.error?'查看插件错误与依赖说明':current?.explicitlyDisabled?'已保留用户停用选择；只有显式启用才会重新运行':
        current?.loaded?'宿主注册就绪；独立系统依赖和账户由具体能力调用检测':'安装后审查摘要、授权并启用；不会自动下载依赖或连接账户'}
  })}
}

export async function managePluginCatalog(host:Host,body:any,signal:AbortSignal){
  if(body.action!=='stage')fail('默认库只支持暂存；启用、信任和网络授权沿用插件审查入口')
  const catalog=packages()
  if(!Array.isArray(body.ids)||body.ids.length<1||body.ids.length>catalog.length||body.ids.some((id:unknown)=>typeof id!=='string')||new Set(body.ids).size!==body.ids.length)
    fail('请选择不同的默认库插件')
  const state=host.list(),selected=body.ids.map((id:string)=>{
    const pkg=catalog.find(item=>item.id===id)
    if(!pkg)fail('默认库插件不存在',404)
    if(body.expectedDigests?.[id]!==pkg.digest)fail('默认库版本已改变，请刷新后重新审查',409)
    const item=state.plugins.find(plugin=>plugin.id===id)
    if(item?.pending&&item.pending.digest!==pkg.digest)fail('插件已有其他待审草稿，请先处理：'+id,409)
    return {pkg,skip:item?.current?.digest===pkg.digest||item?.pending?.digest===pkg.digest}
  })
  const results=[]
  for(const {pkg,skip} of selected){
    signal.throwIfAborted()
    if(skip){results.push({id:pkg.id,digest:pkg.digest,staged:false,reason:'相同内容已安装或已暂存，保留现有启用和授权状态'});continue}
    const temp=mkdtempSync(join(tmpdir(),'maoqiu-catalog-'))
    try{
      const path=join(temp,pkg.id+'.zip')
      writeFileSync(path,zipSync(Object.fromEntries(pkg.files),{mtime:new Date(2000,0,1),level:9}),{flag:'wx'})
      await host.manage({action:'stage',path},signal,true)
      results.push({id:pkg.id,digest:pkg.digest,version:pkg.manifest.version,staged:true})
    }finally{rmSync(temp,{recursive:true,force:true})}
  }
  return {results,catalog:pluginCatalog(host)}
}
