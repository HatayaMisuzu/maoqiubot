import { resetChatContext } from '../server/home/visibility.ts'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, mkdirSync, copyFileSync, renameSync, mkdtempSync, rmSync, statSync, realpathSync, readFileSync, chmodSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {resolve,join,basename,dirname,relative,isAbsolute,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import { tree,writeTree } from '../server/plugins/files.ts'
import { scrubCachedGrantTokens } from '../server/db/index.ts'
import { reconcileAutomationState } from '../server/automation/index.ts'

type Options={connectorDir?:string,connectorConfig?:string,offline?:boolean,includeAccess?:boolean}
const fileDigest=(path:string)=>createHash('sha256').update(readFileSync(path)).digest('hex')
const activeRuns="SELECT id FROM runs WHERE status IN ('queued','running','waiting_input','cancelling','uncertain') ORDER BY rowid"
function table(db:DatabaseSync,name:string){return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)}
function outside(source:string,target:string){
  const rel=relative(source,target)
  return isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)
}
function snapshot(source:string,destination:string){
  const db=new DatabaseSync(source,{readOnly:true})
  try{
    db.exec('PRAGMA busy_timeout=10000')
    db.prepare('VACUUM INTO ?').run(destination)
  }finally{db.close()}
  chmodSync(destination,0o600)
}
function checkDatabase(db:DatabaseSync){
  if(db.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get()){
    throw Error('备份数据库一致性检查失败')
  }
}
function privateCopy(source:string,dest:string){
  copyFileSync(source,dest)
  chmodSync(dest,0o600)
}
const safeEnvKeys=['CODEX_HOME','DSH_HOME','HERMES_HOME','HERMES_DATA_DIR_SUFFIX','ANTIGRAVITY_HOME'] as const
function sanitizeConnectorArgs(adapterKey:unknown,args:unknown){
  if(adapterKey==='codex')return ['app-server']
  if(adapterKey==='hermes'||adapterKey==='antigravity')return ['acp']
  if(adapterKey==='dsh'){
    const safe:string[]=[]
    let hasProfile=false
    const input:unknown[]=Array.isArray(args)?args:[]
    for(let i=0;i<input.length;i++){
      const arg=input[i]
      if(typeof arg!=='string')continue
      const option=/^(--profile|--patch)(?:=(.*))?$/.exec(arg)
      if(!option)continue
      const value=option[2]??input[i+1]
      if(typeof value!=='string'||value.length>260)continue
      if(option[1]==='--profile'){
        if(!/^[\w.-]{1,80}$/.test(value)||value.startsWith('-'))continue
        hasProfile=true
      }else if(!/^(?:[a-z]:)?[^\x00-\x1f<>:"|?*]+\.ya?ml$/i.test(value)||value.startsWith('-'))continue
      safe.push(arg)
      if(option[2]===undefined){
        safe.push(value)
        i++
      }
    }
    return hasProfile?safe:['--profile','acp',...safe]
  }
  return []
}
function sanitizeConnectorEnv(raw:unknown){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return undefined
  const out:Record<string,string>={}
  for(const key of safeEnvKeys){
    const val=(raw as Record<string,unknown>)[key]
    if(typeof val==='string'&&val.length>0&&val.length<=1000&&!/[\r\n\0]/.test(val))out[key]=val
  }
  return Object.keys(out).length?out:undefined
}
function sanitizeWorktree(raw:unknown){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return undefined
  const w=raw as Record<string,unknown>
  if(typeof w.branch==='string'&&typeof w.baseCommit==='string'&&typeof w.sourceId==='string'){
    return {branch:w.branch,baseCommit:w.baseCommit,sourceId:w.sourceId}
  }
  return undefined
}
export function sanitizeConnectorConfig(parsed:any){
  if(!Array.isArray(parsed?.instances)||typeof parsed?.stateDir!=='string')throw Error('连接器实例配置无效')
  const address=typeof parsed.url==='string'?new URL(parsed.url):null
  if(address){address.username='';address.password='';address.search='';address.hash=''}
  return {
    stateDir:parsed.stateDir,
    ...(address?{url:address.href}:{}),
    ...(parsed.nodeId!==undefined?{nodeId:parsed.nodeId}:{}),
    instances:(parsed.instances as any[]).map(i=>{
      const env=sanitizeConnectorEnv(i.env)
      const worktree=sanitizeWorktree(i.worktree)
      return {
        id:i.id,name:i.name,adapterKey:i.adapterKey,workspaceRef:i.workspaceRef,profileId:i.profileId,
        command:i.command,args:sanitizeConnectorArgs(i.adapterKey,i.args),
        ...(env?{env}:{}),
        ...(i.adapterKey==='codex'&&(i.codexProviderMode==='native'||i.codexProviderMode==='official')?{codexProviderMode:i.codexProviderMode}:{}),
        ...(worktree?{worktree}:{})
      }
    })
  }
}
export function transfer(source:string,destination:string,restore=false,opts:Options={}){
  const src=realpathSync(source),requested=resolve(destination)
  if(existsSync(requested))throw Error('目标目录必须尚未存在')
  if(!existsSync(join(src,'workbench.sqlite')))throw Error('源目录没有 workbench.sqlite')
  if(!outside(src,requested))throw Error('请选择数据目录外的目标目录')
  mkdirSync(dirname(requested),{recursive:true,mode:0o700})
  const dest=join(realpathSync(dirname(requested)),basename(requested))
  if(!outside(src,dest))throw Error('请选择数据目录外的目标目录')
  if(restore&&(opts.connectorDir||opts.connectorConfig||opts.offline||opts.includeAccess))throw Error('恢复时从备份读取连接器状态与配置')
  if(opts.connectorConfig&&!opts.connectorDir)throw Error('备份连接器配置时需要同时指定状态目录')
  const manifestFile=join(src,'backup.json')
  const fromManifest=restore&&existsSync(manifestFile)?JSON.parse(readFileSync(manifestFile,'utf8')):null
  const stage=mkdtempSync(join(dirname(dest),'.maoqiu-copy-'))
  const manifest={version:1,createdAt:new Date().toISOString(),mode:opts.offline?'offline':'online',
    includesAttachmentBlobs:true,disasterRecoveryCapable:true,
    schema:0,dbSha256:'',connectorDbSha256:null as string|null,
    activeRunIds:[] as string[],attachmentHashes:{} as Record<string,string>,connector:false,includedAccess:false,excludedConnectorCommands:0,
    excludedSecretFiles:[] as string[]}
  try{
    const file=join(stage,'workbench.sqlite')
    const sourceDbPath=join(src,'workbench.sqlite')
    if(fromManifest?.dbSha256 && fileDigest(sourceDbPath)!==fromManifest.dbSha256){
      throw Error('备份数据库校验和不匹配，文件可能已损坏或被篡改')
    }
    snapshot(sourceDbPath,file)
    const snap=new DatabaseSync(file)
    try{
      checkDatabase(snap)
      // The snapshot is the sanitized copy.  Turn on secure deletion before
      // removing grants or rewriting cached grant responses so deleted cells
      // are cleared as they are modified.  A final VACUUM below compacts the
      // copy and removes any pages that were occupied by the original values.
      snap.exec('PRAGMA secure_delete=ON')
      manifest.schema=Number(snap.prepare('PRAGMA user_version').get()?.user_version)
      if(table(snap,'runs'))manifest.activeRunIds=snap.prepare(activeRuns).all().map(r=>String(r.id))
      if(opts.offline&&(manifest.activeRunIds.length||table(snap,'chat_jobs')&&snap.prepare("SELECT 1 FROM chat_jobs WHERE status IN ('queued','working')").get()))
        throw Error('仍有待处理运行或主聊，请在结束或人工放弃后执行停机备份')
      if(table(snap,'run_grants'))snap.exec('DELETE FROM run_grants')
      if(table(snap,'communication_grants'))snap.exec('DELETE FROM communication_grants')
      if(table(snap,'requests')) scrubCachedGrantTokens(snap)
      if(restore){
        snap.exec('BEGIN IMMEDIATE')
        try{
          // An older backup cannot attest to later revocations. Preserve the
          // original revisions and chat, but require review before recall.
          if(table(snap,'records')&&table(snap,'record_revisions')){
            const memories=snap.prepare(`SELECT r.id,r.revision,v.snapshot FROM records r
              JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision
              WHERE r.forgotten=0 AND json_extract(v.snapshot,'$.extra.memory')=1
                AND coalesce(json_extract(v.snapshot,'$.status'),'active')='active'`).all()
            const at=new Date().toISOString()
            for(const memory of memories){
              snap.prepare(`INSERT INTO record_revisions VALUES(?,?,json_set(?,'$.status','archived'),?)`)
                .run(memory.id,Number(memory.revision)+1,memory.snapshot,at)
              snap.prepare('UPDATE records SET revision=revision+1,updated_at=? WHERE id=?').run(at,memory.id)
            }
            if(memories.length)resetChatContext(snap,null)
          }
          // Reconcile automation occurrences, schedules, and linked chat jobs first while original job states are intact.
          reconcileAutomationState(snap, { mode: 'restore' })
          // An online or older snapshot may predate a durable receipt on the connector.
          snap.exec(`UPDATE commands SET status='uncertain',detail='从备份恢复，原生送达需核对'
            WHERE status IN ('queued','sent','received') AND runId IN (${activeRuns});
            UPDATE commands SET status='held' WHERE status='waiting' AND runId IN (${activeRuns});
            UPDATE tasks SET status='uncertain' WHERE id IN (SELECT taskId FROM runs WHERE id IN (${activeRuns}));
            UPDATE runs SET status='uncertain',pendingRequest=NULL WHERE id IN (${activeRuns});
            UPDATE chat_jobs SET status='failed' WHERE status IN ('queued','working');`)
          if(snap.prepare("SELECT 1 FROM pragma_table_info('chat_jobs') WHERE name='operation'").get())
            snap.exec("UPDATE chat_jobs SET status=CASE WHEN status='awaiting_approval' THEN 'cancelled' ELSE status END,operation=NULL")
          if(snap.prepare("SELECT 1 FROM pragma_table_info('chat_jobs') WHERE name='checkpoint'").get())
            snap.exec("UPDATE chat_jobs SET status=CASE WHEN status='budget_paused' THEN 'cancelled' ELSE status END,checkpoint=NULL,inFlight=NULL")
          if(table(snap,'goals'))
            snap.exec("UPDATE goals SET status='paused',pauseReason='从备份恢复，原运行中目标已安全暂停',nextWakeAt=NULL WHERE status='running'")
          if(table(snap,'goal_iterations'))
            snap.exec("UPDATE goal_iterations SET status='failed',error='从备份恢复，未完成迭代已终止' WHERE status='running'")
          if(table(snap,'automation_event_inbox'))
            snap.exec("UPDATE automation_event_inbox SET status='pending',claimedBy=NULL,claimedAt=NULL WHERE status='claimed'")
          if(table(snap,'context_compaction_jobs'))
            snap.exec("UPDATE context_compaction_jobs SET status='stale' WHERE status='working'")
          snap.exec('COMMIT')
        }catch(e){
          snap.exec('ROLLBACK')
          throw e
        }
      }
      // Rebuild the already-sanitized database.  This is needed in addition
      // to secure_delete: UPDATE/VACUUM INTO can otherwise leave old values
      // in free pages or overflow pages of the copied database.
      snap.exec('VACUUM')
      const files=snap.prepare('SELECT id,bytes FROM attachments').all()
      const srcAttachmentsDir=join(src,'attachments')
      let srcAttachmentsReal:string|null=null
      if(files.length){
        const dirStat=lstatSync(srcAttachmentsDir,{throwIfNoEntry:false})
        if(!dirStat||dirStat.isSymbolicLink()||!dirStat.isDirectory())throw Error('备份缺少有效的 attachments 目录')
        srcAttachmentsReal=realpathSync(srcAttachmentsDir)
        if(outside(src,srcAttachmentsReal))throw Error('附件目录路径越界')
      }
      mkdirSync(join(stage,'attachments'),{mode:0o700})
      const seenAttachmentIds=new Set<string>()
      for(const file of files){
        const key=String(file.id)
        if(basename(key)!==key || !/^[a-zA-Z0-9_-]+$/.test(key))throw Error('附件 ID 无效或存在路径越界: '+key)
        const sourceAttachment=join(srcAttachmentsDir,key)
        const attStat=lstatSync(sourceAttachment,{throwIfNoEntry:false})
        if(!attStat)throw Error('备份缺少附件本体文件: '+key)
        if(attStat.isSymbolicLink()||!attStat.isFile())throw Error('附件路径无效（禁止符号链接或非普通文件）: '+key)
        if(srcAttachmentsReal&&outside(srcAttachmentsReal,realpathSync(sourceAttachment)))throw Error('附件路径越界: '+key)
        const target=join(stage,'attachments',key)
        privateCopy(sourceAttachment,target)
        if(statSync(target).size!==file.bytes)throw Error('附件长度不符 '+key)
        const digest=fileDigest(target)
        if(fromManifest && fromManifest.attachmentHashes?.[key]!==digest)throw Error('附件内容不符 '+key)
        manifest.attachmentHashes[key]=digest
        seenAttachmentIds.add(key)
      }
      if(restore&&fromManifest?.attachmentHashes&&typeof fromManifest.attachmentHashes==='object'){
        for(const manifestKey of Object.keys(fromManifest.attachmentHashes)){
          if(!seenAttachmentIds.has(manifestKey))throw Error('备份清单中的附件记录与数据库不一致: '+manifestKey)
        }
      }
      if(restore&&table(snap,'sources')){
        for(const row of snap.prepare('SELECT id,attachment_ids FROM sources').all() as Array<{id:unknown;attachment_ids:unknown}>){
          let refs:unknown
          try{refs=JSON.parse(String(row.attachment_ids||'[]'))}catch{throw Error('恢复校验失败：来源附件引用 JSON 无效: '+String(row.id))}
          if(!Array.isArray(refs))throw Error('恢复校验失败：来源附件引用格式无效: '+String(row.id))
          for(const ref of refs){
            const refId=String(ref)
            if(!seenAttachmentIds.has(refId))throw Error('恢复校验失败：来源记录引用了缺失的附件: '+refId)
          }
        }
      }
      if(restore&&table(snap,'deliverables')){
        for(const row of snap.prepare('SELECT id,attachmentId FROM deliverables WHERE attachmentId IS NOT NULL').all() as Array<{id:unknown;attachmentId:unknown}>){
          const refId=String(row.attachmentId)
          if(!seenAttachmentIds.has(refId))throw Error('恢复校验失败：交付物引用了缺失的附件: '+refId)
        }
      }
      if(restore&&table(snap,'deliverable_versions')){
        for(const row of snap.prepare('SELECT deliverableId,attachmentId FROM deliverable_versions WHERE attachmentId IS NOT NULL').all() as Array<{deliverableId:unknown;attachmentId:unknown}>){
          const refId=String(row.attachmentId)
          if(!seenAttachmentIds.has(refId))throw Error('恢复校验失败：交付物历史版本引用了缺失的附件: '+refId)
        }
      }
    }finally{snap.close()}
    manifest.dbSha256=fileDigest(file)
    for(const secretName of ['chat-model-keys.json','agent-model-keys.json','login-ticket.local.json','.env']){
      if(existsSync(join(src,secretName)))manifest.excludedSecretFiles.push(secretName)
    }
    const access=join(src,'access.local.json')
    if(opts.includeAccess===false&&existsSync(access)){
      manifest.excludedSecretFiles.push('access.local.json')
    }
    if(opts.includeAccess!==false&&existsSync(access)){
      const config=JSON.parse(readFileSync(access,'utf8'))
      const nodes=config?.nodes
      if(typeof config?.ownerToken!=='string'||config.ownerToken.length<16||!nodes||typeof nodes!=='object'||Array.isArray(nodes)||
        Object.values(nodes).some(v=>typeof v!=='string'||v.length<16)||
        new Set([config.ownerToken,...Object.values(nodes)]).size!==1+Object.keys(nodes).length)throw Error('备份访问配置无效')
      privateCopy(access,join(stage,'access.local.json'))
      manifest.includedAccess=true
    }
    if(existsSync(join(src,'persona.md')))privateCopy(join(src,'persona.md'),join(stage,'persona.md'))
    for(const name of ['chat-models.json','chat-policy.json','context-settings.json'])if(existsSync(join(src,name)))privateCopy(join(src,name),join(stage,name))
    const plugins=join(src,'plugins.json')
    if(existsSync(plugins)){
      const state=JSON.parse(readFileSync(plugins,'utf8'))
      const copied=new Set<string>()
      for(const item of Object.values(state.entries) as any[]){
        if(restore&&item.current?.source!=='bundled'){item.enabled=false;delete item.trusted}
        for(const version of [item.current,item.previous,item.pending]){
          if(!version||version.source==='bundled'||copied.has(version.folder))continue
          if(!/^[a-f0-9-]{36}$/.test(version.folder))throw Error('无效的插件备份目录')
          writeTree(join(stage,'plugins','packages',version.folder),tree(join(src,'plugins','packages',version.folder)))
          copied.add(version.folder)
        }
      }
      // Custom process arguments can contain inline credentials. Restore the
      // executable and policy, with arguments to be entered on the target host.
      for(const item of Object.values(state.mcp??{}) as Array<{kind:string;enabled:boolean;args?:string[];cachedCatalog?:unknown; backgroundReadContracts?:unknown}>){
        if(item.kind==='stdio'){
          item.args=[]
          delete item.cachedCatalog
          delete item.backgroundReadContracts
          item.enabled=false
        }
        if(restore)item.enabled=false
      }
      if(restore){
        state.revision++
      }
      writeFileSync(join(stage,'plugins.json'),JSON.stringify(state,null,2),{mode:0o600})
    }
    const connectorSource=restore?join(src,'connector'):opts.connectorDir
    let connectorStateDir:string|undefined
    if(connectorSource&&(!restore||existsSync(connectorSource))){
      const connectorTarget=join(stage,restore?'node-local':'connector'),targetFile=join(connectorTarget,'connector.sqlite')
      const sourceFile=join(connectorSource,'connector.sqlite')
      if(!existsSync(sourceFile))throw Error('连接器备份没有 connector.sqlite')
      if(fromManifest?.connectorDbSha256 && fileDigest(sourceFile)!==fromManifest.connectorDbSha256){
        throw Error('连接器备份数据库校验和不匹配，文件可能已损坏')
      }
      mkdirSync(connectorTarget,{mode:0o700})
      snapshot(sourceFile,targetFile)
      const connector=new DatabaseSync(targetFile)
      const workbench=new DatabaseSync(file,{readOnly:true})
      try{
        checkDatabase(connector)
        if(connector.prepare("SELECT 1 FROM bindings WHERE instance='' OR workspace='' OR session='' LIMIT 1").get())throw Error('连接器会话绑定无效')
        const thread=workbench.prepare('SELECT t.instanceId,t.sessionId,i.workspaceRef FROM threads t LEFT JOIN instances i ON i.id=t.instanceId WHERE t.id=?')
        for(const row of connector.prepare('SELECT thread,instance,workspace,session FROM bindings').all()){
          const recorded=thread.get(row.thread)
          if(recorded && (recorded.instanceId!==row.instance || recorded.workspaceRef&&recorded.workspaceRef!==row.workspace ||
            recorded.sessionId&&recorded.sessionId!==row.session))throw Error('工作台与连接器的原生会话绑定不一致')
        }
        if(table(connector,'commands')){
          const exists=workbench.prepare('SELECT 1 FROM commands WHERE id=?')
          for(const row of connector.prepare('SELECT id,status FROM commands').all()){
            const pending=['received','uncertain'].includes(String(row.status))
            if(opts.offline&&pending)throw Error('连接器仍有待核对命令，不能标记为停机完整备份')
            if(exists.get(row.id))continue
            manifest.excludedConnectorCommands++
            if(restore){
              connector.prepare("DELETE FROM outbox WHERE json_extract(event,'$.commandId')=?").run(row.id)
              connector.prepare('DELETE FROM receipt_acks WHERE id=?').run(row.id)
              connector.prepare('DELETE FROM commands WHERE id=?').run(row.id)
            }
          }
        }
        manifest.connector=true
      }finally{connector.close();workbench.close()}
      manifest.connectorDbSha256=fileDigest(targetFile)
      const config=restore?join(connectorSource,'config.json'):opts.connectorConfig
      if(config&&(!restore||existsSync(config))){
        const parsed=JSON.parse(readFileSync(config,'utf8').replace(/^\uFEFF/,''))
        const safe=sanitizeConnectorConfig(parsed)
        connectorStateDir=safe.stateDir
        writeFileSync(restore?join(stage,'connector-config.backed-up.json'):join(connectorTarget,'config.json'),JSON.stringify(safe,null,2),{mode:0o600})
      }
    }
    const desktopConfig=join(src,'desktop-connector.json')
    if(existsSync(desktopConfig)){
      const parsed=JSON.parse(readFileSync(desktopConfig,'utf8').replace(/^\uFEFF/,''))
      const safe=sanitizeConnectorConfig(parsed)
      const relativeInstances=restore?safe.instances.filter(i=>typeof i.workspaceRef==='string'&&!isAbsolute(i.workspaceRef)):[]
      if(relativeInstances.length){
        const workbench=new DatabaseSync(file,{readOnly:true})
        try{
          // Relative paths in legacy configurations were resolved from the old launcher's working directory.
          const registered=workbench.prepare('SELECT * FROM instances WHERE id=? AND nodeId=? AND adapterKey=?')
          for(const instance of relativeInstances){
            const binding=registered.get(instance.id,safe.nodeId??'local',instance.adapterKey)
            if((binding?.profileId??'default')!==(instance.profileId??'default'))continue
            const path=binding?.workspaceRef
            if(typeof path==='string'&&isAbsolute(path))instance.workspaceRef=path
          }
        }finally{workbench.close()}
      }
      if(restore&&manifest.connector&&(safe.stateDir===connectorStateDir||basename(safe.stateDir)==='node-local')){
        safe.stateDir=join(dest,'node-local')
      }
      writeFileSync(join(stage,'desktop-connector.json'),JSON.stringify(safe,null,2)+'\n',{mode:0o600})
    }
    if(fromManifest?.connector&&!manifest.connector)throw Error('备份缺少连接器数据库')
    writeFileSync(join(stage,'backup.json'),JSON.stringify({...manifest,mode:restore?fromManifest?.mode??'legacy':manifest.mode},null,2),{mode:0o600})
    if(existsSync(dest))throw Error('目标目录必须尚未存在')
    renameSync(stage,dest)
  }catch(e){
    if(existsSync(stage)&&dirname(realpathSync(stage))===dirname(dest))rmSync(stage,{recursive:true,force:true})
    throw e
  }
  return {
    operation:restore?'restore':'backup',
    directory:dest,
    dbSha256:manifest.dbSha256,
    needsReview:manifest.activeRunIds.length,
    excludedConnectorCommands:manifest.excludedConnectorCommands,
    excludedSecretFiles:manifest.excludedSecretFiles
  }
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [mode,src,dest,...args]=process.argv.slice(2),opts:Options={}
  const usage='用法：npm run backup -- save|restore 源目录 新目标目录 [--offline] [--without-access] [--connector 状态目录] [--connector-config 配置文件]'
  if(!['save','restore'].includes(mode)||!src||!dest)throw Error(usage)
  for(let i=0;i<args.length;i++){
    if(args[i]==='--offline')opts.offline=true
    else if(args[i]==='--without-access')opts.includeAccess=false
    else if(args[i]==='--connector'&&args[i+1])opts.connectorDir=args[++i]
    else if(args[i]==='--connector-config'&&args[i+1])opts.connectorConfig=args[++i]
    else throw Error(usage)
  }
  console.log(transfer(src,dest,mode==='restore',opts))
}
