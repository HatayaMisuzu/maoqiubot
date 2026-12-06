import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail } from '../db/primitives.ts'
import { documentDependencies, documentToolStatus, runDocumentProcess } from '../deliverables/dependencies.ts'

const installer=fileURLToPath(new URL('../../plugins/document-tools/install.ps1',import.meta.url))
const installable=['markitdown','pandoc','ripgrep'] as const
const installing=new Set<string>()

export async function documentSetup(dir:string,body:unknown,signal:AbortSignal){
  const installRoot=join(dir,'document-tools')
  const canInstall=process.platform==='win32'&&process.arch==='x64'&&existsSync(installer)
  if(body!==undefined){
    if(!canInstall)fail('此平台请从上游发行页安装本机文档工具',409)
    if(!body||typeof body!=='object'||!('tool' in body)||typeof body.tool!=='string'||!installable.some(tool=>tool===body.tool)||
      !('action' in body)||!['install','uninstall'].includes(String(body.action))||!('confirmed' in body)||body.confirmed!==true)
      fail('请选择工具并确认本机安装或卸载',400)
    if(installing.has(dir))fail('本机文档依赖正在更改，请稍等',409)
    const powerShell=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
    installing.add(dir)
    try{
      const result=await runDocumentProcess(powerShell,['-NoProfile','-NonInteractive','-File',installer,
        '-InstallRoot',installRoot,'-Tool',body.tool,'-Action',body.action==='install'?'Install':'Uninstall'],
        {cwd:dir,signal,timeoutMs:180_000,maxOutputBytes:512*1024,windowsTree:true})
      if(result.code!==0)fail(`文档工具安装程序退出（${result.code}）。请检查 Python 3.13 x64、系统脚本策略和上游下载网络。`,502)
    }finally{installing.delete(dir)}
  }
  const tools=(await documentToolStatus(dir,signal)).map(tool=>({...tool,managed:process.platform==='win32'&&
    existsSync(join(installRoot,documentDependencies[tool.id].windows[0])),canInstall:canInstall&&installable.some(id=>id===tool.id)}))
  return {tools,installRoot}
}
