import type { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { hasSecretPath } from '../chat/files.ts'
import { changed,fail,must,one,required } from '../db/primitives.ts'
import { resetChatContext } from '../home/visibility.ts'

type WorkspaceInspection = {
  state: 'unbound' | 'remote' | 'missing' | 'unverified' | 'directory' | 'git'
  workspaceRef?: string
  branch?: string
  version?: string
  dirty?: boolean
  files?: string[]
}

// Read on demand, from the live binding only. Never pass through Git output, remote URLs or credentials.
export function inspectProjectWorkspace(db: DatabaseSync, projectId: string, instanceId: string): WorkspaceInspection {
  const row = one(db, `SELECT i.nodeId,i.workspaceRef FROM project_workspaces w JOIN instances i ON i.id=w.instanceId
    WHERE w.projectId=? AND w.instanceId=?`,projectId,instanceId)
  if (!row?.workspaceRef) return {state:'unbound'}
  if (row.nodeId !== 'local') return {state:'remote'}
  const cwd = String(row.workspaceRef)
  if (!isAbsolute(cwd) || /^[\\/]{2}/.test(cwd) || hasSecretPath(cwd)) return {state:'unverified'}
  try {
    if (!lstatSync(cwd,{throwIfNoEntry:false})?.isDirectory()) return {state:'missing'}
    if (relative(cwd,realpathSync(cwd))) return {state:'unverified'}
    const files = readdirSync(cwd,{withFileTypes:true}).filter(f => f.isFile() && !hasSecretPath(f.name) &&
      !/\.local\.json$/i.test(f.name) && /\.(?:md|tsx?|jsx?|py|css|html|rs|go|cs|java|cpp|h|toml)$/i.test(f.name))
      .slice(0,30).map(f => f.name)
    const metadata = lstatSync(join(cwd,'.git'),{throwIfNoEntry:false})
    if (!metadata) return {state:'directory',workspaceRef:cwd,files}
    if (metadata.isSymbolicLink()) return {state:'unverified'}
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|WINDIR|TEMP|TMP|LANG)$/i.test(key)))
    const git = (...args:string[]) => {
      const result = spawnSync('git',['--no-optional-locks','--no-pager','-c','core.fsmonitor=false','-c','core.untrackedCache=false',
        '-c','protocol.allow=never',...args],{cwd, windowsHide:true,encoding:'utf8',timeout:2500,maxBuffer:512*1024,
        env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_TERMINAL_PROMPT:'0'}})
      if (result.status !== 0 || result.error) throw Error('无法核对仓库')
      return result.stdout
    }
    // Local filter drivers and includes can run code even during an ostensibly read-only status.
    const config = git('config','--no-includes','--local','--name-only','--list')
    if (/^(?:filter\.|include(?:if)?\.|core\.worktree|extensions\.worktreeconfig)/im.test(config)) return {state:'unverified'}
    const status = git('status','--porcelain=v2','--branch','--no-renames','--ignore-submodules=all','-z').split('\0')
    const version = status.find(s=>s.startsWith('# branch.oid '))?.slice(13)
    const branch = status.find(s=>s.startsWith('# branch.head '))?.slice(14)
    if (!branch || !version) return {state:'unverified'}
    return {state:'git',workspaceRef:cwd,branch,version,dirty:status.some(s=>s && !s.startsWith('# ')),files}
  } catch {
    return {state:'unverified'}
  }
}

export function projectWorkspaces(db:DatabaseSync,key:string,method:string,b:any){
  must(db,'SELECT id FROM projects WHERE id=?',key)
  if(method==='POST'){
    const instance=must(db,'SELECT * FROM instances WHERE id=?',required(b.instanceId,'instanceId'))
    if(instance.adapterKey==='model-api'){
      if(b.workspaceRef||b.allowAgentAccess)fail('API 工作 Bot 只登记项目范围，无本机执行目录或项目凭据',409)
    }else if(required(b.workspaceRef,'workspaceRef')!==instance.workspaceRef)fail('执行实例的工作区与选择不一致',409)
    if(b.allowAgentAccess!==undefined&&typeof b.allowAgentAccess!=='boolean')fail('allowAgentAccess 须为布尔值')
    const permission=b.agentPermission??'read',allow=b.allowAgentAccess===true?1:0
    if(!['read','append','manage'].includes(permission))fail('无效的运行资料权限')
    const old=one(db,'SELECT allowAgentAccess,agentPermission FROM project_workspaces WHERE projectId=? AND instanceId=?',key,instance.id)
    db.prepare(`INSERT INTO project_workspaces(projectId,instanceId,allowAgentAccess,agentPermission) VALUES(?,?,?,?)
      ON CONFLICT(projectId,instanceId) DO UPDATE SET allowAgentAccess=excluded.allowAgentAccess,agentPermission=excluded.agentPermission`)
      .run(key,instance.id,allow,permission)
    db.prepare('DELETE FROM run_grants WHERE projectId=? AND instanceId=? AND (?=0 OR permission<>?)').run(key,instance.id,allow,permission)
    if(old&&(old.allowAgentAccess!==allow||old.agentPermission!==permission))resetChatContext(db,key)
    changed(db,'home',{projectId:key,path:'/projects/'+key+'/workspaces'})
  }
  if(method==='DELETE'){
    const instanceId=required(b.instanceId,'instanceId')
    const removed=db.prepare('DELETE FROM project_workspaces WHERE projectId=? AND instanceId=?').run(key,instanceId)
    db.prepare('DELETE FROM run_grants WHERE projectId=? AND instanceId=?').run(key,instanceId)
    if(removed.changes)resetChatContext(db,key)
    changed(db,'home',{projectId:key,path:'/projects/'+key+'/workspaces'})
  }
  return {items:db.prepare(`SELECT i.id AS instanceId,i.name,i.nodeId,i.profileId,i.workspaceRef,p.allowAgentAccess,p.agentPermission
    FROM project_workspaces p JOIN instances i ON i.id=p.instanceId WHERE p.projectId=? ORDER BY i.name`).all(key)}
}
