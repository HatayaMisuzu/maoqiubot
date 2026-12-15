import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, iso, list, now, obj, one, parse, projectAccess, revision, rows, run, str, strings, uid } from './common.ts';
import type { DB, Context, Principal } from './common.ts';
import { initSpaces, createSpace, spaceApi } from './spaces.ts';
import { assertProjectActive, initProjectLifecycle, pendingProjectWork } from './lifecycle.ts';
import { memoryCandidates, search } from './search.ts';
import { resetChatContext, sharedRecordSql } from './visibility.ts';
import { authoritativeProjectSpecs } from '../subbots/specs.ts';

const recordTypes = ['requirement','decision','preference','note','conclusion','experience','handoff','comment','reply','todo','result','progress','start','artifact','verified','next','blocked','failure','stopped','partial','completed'];
const recordStatuses = ['active','superseded','archived'] as const;
const sourceTypes = ['user','system_evidence','external_source','bot_claim','inferred'] as const;
const maxAttachmentBytes=16*1024*1024;
export function initHome(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, binding TEXT, space_id TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, url TEXT, author TEXT NOT NULL,
      platform TEXT NOT NULL, submitter TEXT NOT NULL, created_at TEXT NOT NULL, acl TEXT NOT NULL, attachment_ids TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL, acl TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), task_id TEXT, kind TEXT NOT NULL, author TEXT NOT NULL,
      submitter TEXT NOT NULL, source_id TEXT REFERENCES sources(id), revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, forgotten INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS record_revisions (record_id TEXT NOT NULL REFERENCES records(id), rev INTEGER NOT NULL, snapshot TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(record_id,rev));
    CREATE INDEX IF NOT EXISTS records_project_time ON records(project_id,created_at);
    CREATE TABLE IF NOT EXISTS extraction_blocks (source_id TEXT NOT NULL REFERENCES sources(id), kind TEXT NOT NULL, fact_key TEXT NOT NULL,
      scope TEXT NOT NULL, PRIMARY KEY(source_id,kind,fact_key,scope));
  `);
  if(!rows(db,'PRAGMA table_info(extraction_blocks)').some(x=>x.name==='scope')) {
    db.exec(`
      SAVEPOINT extraction_scope;
      ALTER TABLE extraction_blocks RENAME TO old_extraction_blocks;
      CREATE TABLE extraction_blocks (source_id TEXT NOT NULL REFERENCES sources(id),kind TEXT NOT NULL,fact_key TEXT NOT NULL,scope TEXT NOT NULL,
        PRIMARY KEY(source_id,kind,fact_key,scope));
      INSERT OR IGNORE INTO extraction_blocks SELECT o.source_id,o.kind,o.fact_key,COALESCE(r.project_id,'') FROM old_extraction_blocks o
        LEFT JOIN records r ON r.source_id=o.source_id AND r.kind=o.kind AND r.forgotten=1;
      DROP TABLE old_extraction_blocks;
      RELEASE extraction_scope;
    `);
  }
  const sourceColumns=rows(db,'PRAGMA table_info(sources)');
  if(!sourceColumns.some(x=>x.name==='local_ref')) db.exec('ALTER TABLE sources ADD COLUMN local_ref TEXT');
  initProjectLifecycle(db);
  initSpaces(db);
}

function makeProject(db: DB, p: Principal, b: any) {
  if (!p.owner) fail(403,'只有所有者可以创建项目');
  const id = uid(), name = str(b.name,'name');
  const binding = b.binding == null ? null : typeof b.binding === 'string' ? str(b.binding,'binding') : obj(b.binding,'binding');
  const aliases = strings(b.aliases ?? [], 'aliases');
  if (aliases.length > 20 || aliases.some(alias => alias.length > 80)) fail(400, '至多 20 个别名，每个不超过 80 字符');
  const metadata = aliases.length ? {...(typeof binding==='string'?{note:binding}:binding), aliases} : binding;
  run(db,'INSERT INTO projects(id,name,binding,created_at) VALUES(?,?,?,?)',id,name,JSON.stringify(metadata),now());
  const space = createSpace(db,p,{projectId:id,name,templateSpaceId:b.templateSpaceId});
  run(db,'UPDATE projects SET space_id=? WHERE id=?',space.id,id);
  return getProject(db,id);
}
function getProject(db: DB, id: string) {
  const p = one(db,'SELECT * FROM projects WHERE id=?',id);
  const s = one(db,"SELECT json_extract(structure,'$.pages[0].id') AS pageId FROM spaces WHERE id=?",p.space_id);
  const lifecycle = p.lifecycle ? parse(p.lifecycle) : null;
  return {id:p.id,name:p.name,binding:parse(p.binding ?? 'null'),spaceId:p.space_id,pageId:s?.pageId,createdAt:p.created_at,
    state:lifecycle?.state ?? 'active', ...(lifecycle ? {pausedAt:lifecycle.pausedAt, pending:pendingProjectWork(db,id)} : {})};
}
type ACL = {projects:string[], endpoints:string[]};
function acl(db: DB, p: Principal, b: any): ACL {
  const projects = strings(b.projectIds ?? (b.projectId ? [b.projectId] : []),'projectIds');
  const endpoints = strings(b.endpointIds ?? [],'endpointIds');
  if (!p.owner && (!projects.length || endpoints.length)) fail(403,'缺少资料授权权限');
  for (const id of projects) projectAccess(db,p,id);
  return {projects,endpoints};
}
function canRead(a: ACL, p: Principal) {
  return p.owner || a.projects.some(id=>p.projects.includes(id)) || (!p.runPermission && a.endpoints.includes(p.id));
}
function canReferenceAsset(db:DB,p:Principal,table:'sources'|'attachments',id:string,projectId:string|null) {
  const row=one(db,`SELECT acl FROM ${table} WHERE id=?`,id);
  if (!row) return false;
  const access:ACL=parse(row.acl);
  return canRead(access,p) && (!projectId || access.projects.includes(projectId));
}
function asset(db: DB, p: Principal, table: 'sources'|'attachments', id: string) {
  const a = one(db,`SELECT * FROM ${table} WHERE id=?`,id);
  if (!a) fail(404,'资料不存在');
  if (!canRead(parse(a.acl),p)) fail(403,'缺少资料权限');
  return a;
}
function source(db: DB, p: Principal, id: string, projectId:string|null=null) {
  const a = asset(db,p,'sources',id);
  const access:ACL=parse(a.acl);
  if (projectId && !access.projects.includes(projectId)) fail(403,'资料尚未授权给此项目');
  return {id:a.id,title:a.title,text:a.text,url:a.url,author:a.author,platform:a.platform,submitter:a.submitter,createdAt:a.created_at,
    localRef:a.local_ref ? parse(a.local_ref) : null,
    attachmentIds:(parse(a.attachment_ids) as string[]).filter(aid=>canReferenceAsset(db,p,'attachments',aid,projectId)),
    projectIds:access.projects.filter(pid=>p.owner || p.projects.includes(pid)),endpointIds:access.endpoints.filter(eid=>p.owner || p.id===eid)};
}
function attachment(db: DB, ctx: Context, id: string, withData: boolean) {
  const a = asset(db,ctx.principal,'attachments',id);
  const access:ACL=parse(a.acl),p=ctx.principal;
  let bytes: Buffer | undefined;
  if (withData) {
    try { bytes=readFileSync(join(ctx.dataDir,'attachments',a.id)); }
    catch { fail(410,'附件副本已失联或不可读取，请核对原件或已有备份'); }
    if (bytes.length !== a.bytes) fail(409,'附件副本大小不符，请核对原件或已有备份');
  }
  return {id:a.id,name:a.name,contentType:a.mime,size:a.bytes,createdAt:a.created_at,
    projectIds:access.projects.filter(pid=>p.owner||p.projects.includes(pid)),
    endpointIds:access.endpoints.filter(eid=>p.owner||p.id===eid),
    ...(bytes ? {data:bytes.toString('base64')} : {})};
}
function storeAttachment(db: DB, ctx: Context) {
  const b = ctx.body, access = acl(db,ctx.principal,b), name = str(b.name,'name');
  if (typeof b.data==='string' && b.data.length>4*Math.ceil(maxAttachmentBytes/3)) fail(413,'单个附件不能超过 16 MiB');
  if (typeof b.data !== 'string' || b.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b.data)) fail(400,'data 应为 base64');
  const buf = Buffer.from(b.data,'base64');
  if (buf.length>maxAttachmentBytes) fail(413,'单个附件不能超过 16 MiB');
  if (buf.toString('base64') !== b.data) fail(400,'无效 base64');
  const id = uid(), mime = str(b.contentType ?? 'application/octet-stream','contentType');
  if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mime)) fail(400,'无效的附件媒体类型');
  const folder = join(ctx.dataDir,'attachments');
  mkdirSync(folder,{recursive:true,mode:0o700});
  const destination=join(folder,id);
  writeFileSync(destination,buf,{flag:'wx',mode:0o600});
  try {
    if(!readFileSync(destination).equals(buf)) fail(500,'附件副本写入校验失败');
    run(db,'INSERT INTO attachments VALUES(?,?,?,?,?,?)',id,name,mime,buf.length,now(),JSON.stringify(access));
  }
  catch(e){unlinkSync(destination);throw e;}
  return attachment(db,ctx,id,false);
}
function extractKey(s: string) { return s.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase(); }
function recordValues(b:any) {
  const validFrom=iso(b.validFrom,'validFrom'), validUntil=iso(b.validUntil,'validUntil');
  if (validFrom && validUntil && validUntil <= validFrom) fail(400,'有效期结束早于开始');
  const verifiedAt=iso(b.verifiedAt,'verifiedAt');
  const confirmation = b.confirmation ?? 'unconfirmed';
  if (!['user','confirmed','unconfirmed','inferred','observed'].includes(confirmation)) fail(400,'无效确认性质');
  const status = b.status ?? 'active';
  if (!recordStatuses.includes(status)) fail(400,'无效记录状态');
  const sourceType = b.sourceType == null ? null : str(b.sourceType,'sourceType');
  if (sourceType && !sourceTypes.includes(sourceType as any)) fail(400,'无效来源类型');
  const supersedes = b.supersedes == null ? null : str(b.supersedes,'supersedes');
  const supersededBy = b.supersededBy == null ? null : str(b.supersededBy,'supersededBy');
  return {body:str(b.body,'body'),extra:obj(b.extra ?? {},'extra'),confirmation,validFrom,validUntil,
    verifiedAt,status,sourceType,supersedes,supersededBy,
    refs:strings(b.refs ?? [],'refs'),factKey:b.factKey == null ? null : str(b.factKey,'factKey'),
    shareDerived:b.shareDerived!==false,independentKnowledge:b.independentKnowledge===true};
}
function checkSharing(p:Principal,projectId:string|null,b:any){
  if(!['shareDerived','independentKnowledge'].some(k=>Object.hasOwn(b,k)))return
  if(!p.owner||!projectId)fail(403,'只有所有者可管理项目派生知识共享')
  for(const key of ['shareDerived','independentKnowledge'])
    if(Object.hasOwn(b,key)&&typeof b[key]!=='boolean')fail(400,'派生知识选项须为布尔值')
  if(b.independentKnowledge===true&&b.confirmation!=='user')fail(400,'独立项目知识需要所有者确认')
}
function assertUnblocked(db:DB,sourceId:string|null,kind:string,v:any,projectId:string|null) {
  if (!sourceId) return;
  const match=one(db,'SELECT 1 FROM extraction_blocks WHERE source_id=? AND kind=? AND scope=? AND fact_key IN (?,?)',sourceId,kind,projectId ?? '',extractKey(v.body),extractKey(v.factKey ?? v.body));
  if (match) fail(409,'该来源的此条提炼已被遗忘');
}
function toRecord(row:any) {
  const snap = parse(row.snapshot);
  const rec = {id:row.id,projectId:row.project_id,taskId:row.task_id,type:row.kind,author:row.author,submitter:row.submitter,
    sourceId:row.source_id,revision:row.revision,createdAt:row.created_at,updatedAt:row.updated_at,
    status:snap.status ?? 'active',
    ...snap};
  return rec;
}
export function recordLifecycleState(r:any, at=now()): 'forgotten'|'archived'|'superseded'|'expired'|'upcoming'|'current' {
  if (r.forgotten) return 'forgotten';
  if (r.status === 'archived') return 'archived';
  if (r.status === 'superseded' || r.supersededBy) return 'superseded';
  if (r.validUntil && r.validUntil <= at) return 'expired';
  if (r.validFrom && r.validFrom > at) return 'upcoming';
  return 'current';
}
export function recordAuthorityState(r:any): 'owner_confirmed'|'system_evidence'|'external_source'|'inferred'|'unverified' {
  const by = r.confirmationBy ?? r.submitter;
  if (by === 'owner' && ['user','confirmed'].includes(r.confirmation)) return 'owner_confirmed';
  if (by === 'server' && ['observed','confirmed'].includes(r.confirmation)) return 'system_evidence';
  if (r.sourceType === 'external_source' || r.sourceId) return 'external_source';
  if (r.confirmation === 'inferred' || r.sourceType === 'inferred') return 'inferred';
  return 'unverified';
}
function isProtectedRecord(r:any) {
  return r.submitter==='server' || r.type==='verified'&&r.submitter==='owner' ||
    confirmed(r)&&['requirement','decision','preference'].includes(r.type) ||
    (typeof r.factKey==='string' && r.factKey.toLowerCase().startsWith('spec:'));
}
function markSuperseded(db:DB, target:any, byId:string) {
  const n=target.revision+1, at=now();
  const nextSnap = {
    body: target.body,
    extra: target.extra ?? {},
    confirmation: target.confirmation,
    confirmationBy: target.confirmationBy ?? target.submitter,
    validFrom: target.validFrom ?? null,
    validUntil: target.validUntil ?? null,
    verifiedAt: target.verifiedAt ?? null,
    status: 'superseded',
    sourceType: target.sourceType ?? null,
    supersedes: target.supersedes ?? null,
    supersededBy: byId,
    refs: target.refs ?? [],
    factKey: target.factKey ?? null,
    shareDerived: target.shareDerived !== false,
    independentKnowledge: target.independentKnowledge === true
  };
  run(db,'UPDATE records SET revision=?,updated_at=? WHERE id=?',n,at,target.id);
  run(db,'INSERT INTO record_revisions VALUES(?,?,?,?)',target.id,n,JSON.stringify(nextSnap),at);
}
const recordSelect='SELECT r.*, v.snapshot FROM records r JOIN record_revisions v ON v.record_id=r.id AND v.rev=r.revision';
function record(db:DB,p:Principal,id:string) {
  const r=one(db,recordSelect+` WHERE r.id=? AND r.forgotten=0 AND (? OR ${sharedRecordSql()})`,id,Number(p.owner));
  if (!r) fail(404,'记录不存在');
  projectAccess(db,p,r.project_id);
  return toRecord(r);
}
function visibleRecord(db:DB,p:Principal,r:ReturnType<typeof toRecord>) {
  if (r.sourceId && !canReferenceAsset(db,p,'sources',r.sourceId,r.projectId)) return {...r,sourceId:null};
  return r;
}
function insertRecord(db:DB,projectId:string|null,taskId:string|null,kind:string,author:string,submitter:string,sourceId:string|null,b:any) {
  const v={...recordValues(b),confirmationBy:submitter}, id=uid(), at=now();
  assertUnblocked(db,sourceId,kind,v,projectId);
  run(db,'INSERT INTO records VALUES(?,?,?,?,?,?,?,1,?,?,0)',id,projectId,taskId,kind,author,submitter,sourceId,at,at);
  run(db,'INSERT INTO record_revisions VALUES(?,1,?,?)',id,JSON.stringify(v),at);
  return {id,projectId,taskId,type:kind,author,submitter,sourceId,revision:1,createdAt:at,updatedAt:at,...v};
}
function forgetRecord(db:DB,r:any) {
  const keys=new Set<string>();
  if(r.sourceId) {
    for(const h of rows(db,'SELECT snapshot FROM record_revisions WHERE record_id=?',r.id)) {
      const v=parse(h.snapshot);
      for(const key of [v.body,v.factKey].filter(Boolean)) keys.add(extractKey(key));
    }
    for(const key of keys) run(db,'INSERT OR IGNORE INTO extraction_blocks VALUES(?,?,?,?)',r.sourceId,r.type,key,r.projectId ?? '');
  }
  const scoped=rows(db,recordSelect+' WHERE r.project_id IS ? AND r.forgotten=0',r.projectId).map(toRecord);
  const forgotten=new Set<string>([r.id]);
  for(const item of scoped) {
    if(r.sourceId && item.sourceId===r.sourceId && item.type===r.type &&
        (keys.has(extractKey(item.body)) || item.factKey && keys.has(extractKey(item.factKey)))) forgotten.add(item.id);
  }
  // A derived conclusion explicitly lists its source records. Conversation replies and handoffs remain independent records.
  let count=0;
  while(forgotten.size!==count) {
    count=forgotten.size;
    for(const item of scoped) if(item.type==='conclusion' && item.refs.some((ref:string)=>forgotten.has(ref))) forgotten.add(item.id);
  }
  const at=now();
  for(const id of forgotten) run(db,'UPDATE records SET forgotten=1,updated_at=? WHERE id=?',at,id);
  if(one(db,"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='experience_records'")){
    // Only owner/host provenance can withdraw a method derived from a user message.
    const sources=[...forgotten];
    for(const item of scoped) if(forgotten.has(item.id) && ['owner','server'].includes(item.submitter) &&
      typeof item.extra?.messageId==='string') sources.push(item.extra.messageId);
    run(db,`UPDATE experience_records SET stage='archived',updatedAt=? WHERE projectId IS ?
      AND sourceRef IN (SELECT value FROM json_each(?)) AND stage NOT IN ('archived','reverted')`,at,r.projectId,JSON.stringify(sources));
  }
  resetChatContext(db,r.projectId);
  return {id:r.id,forgotten:true,affectedIds:[...forgotten]};
}
export function addTaskRecord(db:DB,projectId:string|null,taskId:string,type:string,body:string,extra:object={}) {
  if (projectId) return insertRecord(db,projectId,taskId,type,'工作台','server',null,{body,extra,confirmation:'observed'});
}
function userRecord(db:DB,p:Principal,projectId:string|null,b:any) {
  projectAccess(db,p,projectId);
  checkSharing(p,projectId,b);
  const kind=str(b.type ?? 'note','type');
  if (!recordTypes.includes(kind)) fail(400,'未知记录类型');
  if(p.runPermission && kind==='verified') fail(403,'运行令牌不能提交验收结论');
  if(p.runPermission && ['user','confirmed','observed'].includes(b.confirmation)) b={...b,confirmation:'unconfirmed'};
  if(typeof b.factKey==='string' && b.factKey.trim().toLowerCase().startsWith('spec:')) {
    fail(403,'项目权威规范请通过规范接口维护，普通记录不能写入 spec:* 键');
  }
  const src=b.sourceId == null ? null : str(b.sourceId,'sourceId');
  if (src) {
    const s=source(db,p,src);
    if (projectId && !s.projectIds.includes(projectId)) fail(400,'请先将来源授权给此项目');
  }
  for (const rid of strings(b.refs ?? [],'refs')) {
    const ref=record(db,p,rid);
    if (ref.projectId !== projectId) fail(400,'仅支持同一范围的记录引用');
  }
  let supersedesTarget: any = null;
  if (b.supersedes != null) {
    const supId = str(b.supersedes, 'supersedes');
    supersedesTarget = record(db, p, supId);
    if (supersedesTarget.projectId !== projectId) fail(400, '仅支持取代同一范围的记录');
    if (!p.owner && isProtectedRecord(supersedesTarget)) fail(403, '不能取代由工作台或所有者维护的受保护记录');
  }
  if (b.upsert === true && b.factKey != null && String(b.factKey).trim()) {
    const keyNorm = extractKey(str(b.factKey, 'factKey'));
    const existingRows = rows(
      db,
      recordSelect + ` WHERE r.project_id IS ? AND r.kind=? AND r.forgotten=0
        AND COALESCE(json_extract(v.snapshot,'$.status'),'active')='active'
        AND (? OR ${sharedRecordSql()})
        ORDER BY r.updated_at DESC, r.rowid DESC`,
      projectId, kind, Number(p.owner)
    ).map(toRecord).filter(item => item.factKey && extractKey(item.factKey) === keyNorm && current(item));
    const existing = effectiveFacts(existingRows)[0];
    if (existing) {
      const candidate = recordValues(b);
      const sameBody = extractKey(existing.body) === extractKey(candidate.body);
      const sameValidity = (existing.validFrom ?? null) === candidate.validFrom && (existing.validUntil ?? null) === candidate.validUntil;
      const sameVerified = (existing.verifiedAt ?? null) === candidate.verifiedAt;
      const sameStatus = (existing.status ?? 'active') === candidate.status;
      if (sameBody && sameValidity && sameVerified && sameStatus) {
        return { ...visibleRecord(db, p, existing), upsertOutcome: 'unchanged' };
      }
      if (!p.owner && isProtectedRecord(existing)) {
        // Preserve confirmed/protected record; insert competing unconfirmed claim so conflicts stay visible and traceable.
        const created = insertRecord(db, projectId, null, kind, str(b.author ?? p.id, 'author'), p.id, src, {
          ...b, confirmation: 'unconfirmed', sourceType: b.sourceType ?? 'bot_claim'
        });
        return { ...visibleRecord(db, p, created), upsertOutcome: 'conflict_recorded', conflictsWith: existing.id };
      }
      const nextConf = p.runPermission && ['user','confirmed','observed'].includes(b.confirmation ?? existing.confirmation)
        ? 'unconfirmed'
        : (b.confirmation ?? existing.confirmation);
      const nextConfBy = p.owner && !Object.hasOwn(b, 'confirmation') ? (existing.confirmationBy ?? existing.submitter) : p.id;
      const v = {
        ...recordValues({ ...existing, ...b, confirmation: nextConf, extra: { ...existing.extra, ...obj(b.extra ?? {}, 'extra') } }),
        confirmationBy: nextConfBy
      };
      assertUnblocked(db, src ?? existing.sourceId, kind, v, projectId);
      const n = existing.revision + 1, at = now();
      run(db, 'UPDATE records SET revision=?, updated_at=?, source_id=COALESCE(?,source_id) WHERE id=?', n, at, src, existing.id);
      run(db, 'INSERT INTO record_revisions VALUES(?,?,?,?)', existing.id, n, JSON.stringify(v), at);
      resetChatContext(db, projectId);
      return { ...visibleRecord(db, p, { ...existing, ...v, sourceId: src ?? existing.sourceId, revision: n, updatedAt: at }), upsertOutcome: 'updated' };
    }
  }
  const created = insertRecord(db,projectId,null,kind,str(b.author ?? p.id,'author'),p.id,src,b);
  if (supersedesTarget) {
    markSuperseded(db, supersedesTarget, created.id);
    resetChatContext(db, projectId);
  }
  return b.upsert === true ? { ...visibleRecord(db, p, created), upsertOutcome: 'created' } : created;
}
function writeSubmission(db:DB,ctx:Context) {
  const {principal:p,body:b}=ctx,s=obj(b.source,'source'),a=acl(db,p,{...b,...s});
  const id=uid(), attachments=strings(s.attachmentIds ?? [],'attachmentIds');
  for (const aid of attachments) {
    const aa:ACL=parse(asset(db,p,'attachments',aid).acl);
    if (!a.projects.every(x=>aa.projects.includes(x)) || !a.endpoints.every(x=>aa.endpoints.includes(x))) fail(400,'附件与资料的访问范围不匹配');
  }
  let url=null;
  if (s.url) {
    try { const u=new URL(s.url); if(!['https:','http:'].includes(u.protocol)) throw Error(); url=u.href; } catch { fail(400,'链接须为 HTTP(S) 网址'); }
  }
  const title=str(s.title,'title'), author=str(s.author ?? p.id,'author');
  const content=s.text ?? '';
  if(typeof content!=='string') fail(400,'text 应为文本');
  let localRef=null;
  if(s.localRef!=null) {
    const ref=obj(s.localRef,'localRef');
    localRef=JSON.stringify({nodeId:str(ref.nodeId,'nodeId'),workspaceRef:str(ref.workspaceRef,'workspaceRef'),path:str(ref.path,'path')});
  }
  run(db,'INSERT INTO sources (id,title,text,url,author,platform,submitter,created_at,acl,attachment_ids,local_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id,title,content,url,author,str(s.platform ?? 'workbench','platform'),p.id,now(),JSON.stringify(a),JSON.stringify(attachments),localRef);
  const records=list(b.records ?? [],'records').map(r=>userRecord(db,p,b.projectId ?? a.projects[0] ?? null,{...obj(r,'record'),sourceId:id}));
  return {source:source(db,p,id),sourceId:id,records};
}
function current(r:any, at=now()) {
  return (r.status ?? 'active') === 'active' && !r.supersededBy && (!r.validFrom || r.validFrom<=at) && (!r.validUntil || r.validUntil>at);
}
function detectConflicts(records:any[]) {
  const byKey = new Map<string, any[]>();
  for (const r of records) {
    if (!r.factKey || !current(r)) continue;
    const key = r.type + ':' + extractKey(r.factKey);
    const bucket = byKey.get(key) ?? [];
    bucket.push(r);
    byKey.set(key, bucket);
  }
  const conflicts: { factKey: string; type: string; winnerId: string; recordIds: string[]; summary: string }[] = [];
  for (const bucket of byKey.values()) {
    const bodies = new Set(bucket.map(item => extractKey(item.body)));
    if (bodies.size <= 1) continue;
    const ordered = [...bucket].sort((a, b) => Number(confirmed(b)) - Number(confirmed(a)) || b.updatedAt.localeCompare(a.updatedAt));
    conflicts.push({
      factKey: ordered[0].factKey,
      type: ordered[0].type,
      winnerId: ordered[0].id,
      recordIds: ordered.map(item => item.id),
      summary: `${ordered[0].factKey} 存在 ${ordered.length} 条不一致记录，默认采用 ${confirmed(ordered[0]) ? '已确认版本' : '最新版本'}`
    });
  }
  return conflicts;
}
function timeline(db:DB,p:Principal,id:string,strictSources=false,taskIds?:string[]) {
  return rows(db,recordSelect+` WHERE r.project_id=? AND r.forgotten=0
    AND (? IS NULL OR r.task_id IS NULL OR r.task_id IN (SELECT value FROM json_each(?)))
    AND (? OR ${sharedRecordSql()})
    ORDER BY r.created_at DESC,r.rowid DESC`,id,taskIds?JSON.stringify(taskIds):null,taskIds?JSON.stringify(taskIds):null,Number(p.owner&&!strictSources))
    .map(row=>visibleRecord(db,p,toRecord(row)));
}
function brief(db:DB,p:Principal,id:string,strictSources=false,taskIds?:string[]) {
  const project=getProject(db,id),records=timeline(db,p,id,strictSources,taskIds).filter(r=>current(r));
  const personalPrefs=p.owner ? rows(db,recordSelect+" WHERE r.project_id IS NULL AND r.kind='preference' AND r.forgotten=0 ORDER BY r.updated_at DESC").map(toRecord).filter(r=>current(r)) : [];
  const by=(...ks:string[])=>records.filter(r=>ks.includes(r.type));
  const work=records.filter(r=>r.taskId || ['result','progress','handoff','artifact'].includes(r.type));
  const deliveryByRun=new Map<string,{version?:unknown,artifacts?:unknown[]}>();
  for (const r of work) {
    if (!r.taskId || typeof r.extra.runId!=='string') continue;
    const key=r.taskId+':'+r.extra.runId, delivery=deliveryByRun.get(key) ?? {};
    if (delivery.version==null && r.extra.version!=null) delivery.version=r.extra.version;
    if (!delivery.artifacts && Array.isArray(r.extra.artifacts)) delivery.artifacts=r.extra.artifacts;
    deliveryByRun.set(key,delivery);
  }
  const seen=new Set<string>();
  const superseded=new Set(by('handoff').flatMap(r=>r.refs));
  const latestWork=work.filter(r=>{
    if(r.type==='handoff' && superseded.has(r.id)) return false;
    if(!r.taskId) return true;
    if(seen.has(r.taskId)) return false;
    seen.add(r.taskId);
    return true;
  }).map(r=>{
    const delivery=deliveryByRun.get(r.taskId+':'+r.extra.runId);
    return delivery ? {...r,extra:{...r.extra,...delivery}} : r;
  });
  const openItems=[...new Set([...by('todo').filter(r=>r.extra.status!=='done').map(r=>r.body),
    ...latestWork.flatMap(r=>Array.isArray(r.extra.remaining)?r.extra.remaining.filter((v:any)=>typeof v==='string'):[])])];
  const verified:any[]=[],claimedVerification:any[]=[],pendingVerification:any[]=[],nextSteps:any[]=[];
  for (const r of latestWork) {
    const provenance={id:r.id,sourceId:r.sourceId,taskId:r.taskId,author:r.author};
    const checks=Array.isArray(r.extra.verified)?r.extra.verified:[];
    const trusted=r.submitter==='server' && ['user','workbench'].includes(r.extra.verificationSource);
    const evidenceSource=trusted?(r.extra.verificationSource??'user'):'self_reported';
    const met=new Set<string>();
    for (const check of checks) {
      const body=typeof check==='string'?check:check?.met===true&&typeof check.criterion==='string'?check.criterion:null;
      if(!body)continue;
      if(trusted)met.add(body);
      (trusted?verified:claimedVerification).push({...provenance,body,verificationSource:evidenceSource,
        at:r.createdAt,reviewId:trusted?(r.extra.reviewId??null):null,
        ...(typeof check?.evidence==='string'?{evidence:check.evidence}:{})});
    }
    if (['partial','awaiting_review'].includes(r.extra.status) && Array.isArray(r.extra.doneWhen)) {
      const criteria=r.extra.doneWhen.filter((value:unknown)=>typeof value==='string' && !met.has(value));
      if (criteria.length) pendingVerification.push({recordId:r.id,taskId:r.taskId,criteria});
    }
    if (Array.isArray(r.extra.nextSteps)) for (const body of r.extra.nextSteps) {
      if (typeof body==='string') nextSteps.push({...provenance,body});
    }
  }
  const externalChecks=by('verified').filter(r=>r.submitter!=='owner');
  const authoritativeSpecs=authoritativeProjectSpecs(db,id);
  const conflicts=detectConflicts(records);
  return {project,requirements:by('requirement'),preferences:[...by('preference'),...personalPrefs],decisions:by('decision'),
    experiences:by('experience'),latestWork,
    handoffs:by('handoff'),openItems,pendingVerification,conflicts,
    verified:[...by('verified').filter(r=>r.submitter==='owner').map(r=>({...r,verificationSource:'user'})),...verified],
    claimedVerification:[...externalChecks.map(r=>({...r,verificationSource:'self_reported'})),...claimedVerification],
    nextSteps:[...by('next'),...nextSteps],records,authoritativeSpecs};
}
const claimsConfirmation=(value:unknown)=>['user','confirmed','observed'].some(status=>status===value);
const confirmed=(r:any)=>['owner','server'].includes(r.confirmationBy??r.submitter) && claimsConfirmation(r.confirmation);
function factRecord(r:any) {
  const confirmation=claimsConfirmation(r.confirmation)&&!confirmed(r)?'unconfirmed':r.confirmation;
  return {id:r.id,type:r.type,body:r.body,confirmation,authority:recordAuthorityState(r),sourceId:r.sourceId,revision:r.revision,
    ...(r.factKey ? { factKey: r.factKey } : {}),
    ...(r.validUntil ? { validUntil: r.validUntil } : {}),
    ...(r.verifiedAt ? { verifiedAt: r.verifiedAt } : {})};
}
function effectiveFacts(records:any[]){
  const seen=new Set<string>();
  return [...records].sort((a,b)=>Number(confirmed(b))-Number(confirmed(a))||b.updatedAt.localeCompare(a.updatedAt))
    .filter(r=>{
      if(!r.factKey)return true;
      const key=r.type+':'+extractKey(r.factKey);
      if(seen.has(key))return false;
      seen.add(key);return true;
    });
}
export function prepareProjectContext(db:DB,id:string,opts:{query?:string;factBudget?:number;maxHandoffs?:number;taskIds?:string[]}={}) {
  // The context follows the project ACL even when assembled for an owner action.
  const p:Principal={id:'',owner:false,projects:[id]};
  const data=brief(db,p,id,true,opts.taskIds);
  let factBudget=Math.max(1000, Math.min(40000, opts.factBudget ?? 12000));
  const specRecordKeys = new Set(data.authoritativeSpecs.specs.map(s => 'spec:' + s.id.toLowerCase()));
  const rawFacts = effectiveFacts([...data.requirements,...data.decisions,...data.preferences,...(data.experiences ?? [])])
    .filter(r => !(r.factKey && specRecordKeys.has(extractKey(r.factKey))));
  const queryText = (opts.query ?? '').trim().toLowerCase();
  const queryTerms = queryText ? [...new Set((queryText.match(/\p{Script=Han}+|[\w.-]{2,}/gu) ?? []).flatMap(w => {
    const chars = Array.from(w);
    if (!/\p{Script=Han}/u.test(w) || chars.length <= 2) return [w];
    return chars.flatMap((_, i) => [chars.slice(i, i + 3).join(''), chars.slice(i, i + 2).join('')]).filter(t => t.length >= 2);
  }))].slice(0, 24) : [];
  const orderedFacts = queryTerms.length
    ? [...rawFacts].sort((a, b) => {
        const scoreOf = (r: any) => {
          const hay = (String(r.factKey ?? '') + ' ' + String(r.body ?? '')).toLowerCase();
          let s = 0;
          for (const t of queryTerms) if (hay.includes(t)) s += String(r.factKey ?? '').toLowerCase().includes(t) ? 4 : 2;
          return s;
        };
        return scoreOf(b) - scoreOf(a) || Number(confirmed(b)) - Number(confirmed(a)) || b.updatedAt.localeCompare(a.updatedAt);
      })
    : rawFacts;
  const facts=orderedFacts.flatMap(r=>{
    if(factBudget<=0)return [];
    const body=r.body.slice(0,Math.min(factBudget,confirmed(r)?1800:1000));
    factBudget-=body.length+100;
    return [factRecord({...r,body})];
  });
  const superseded=new Set(data.handoffs.flatMap(r=>r.refs));
  const maxHandoffs = Math.max(1, Math.min(10, opts.maxHandoffs ?? 3));
  const handoffs=data.handoffs.filter(r=>!superseded.has(r.id)).slice(0,maxHandoffs).map(r=>({
    ...factRecord(r),taskId:r.taskId,author:r.author,createdAt:r.createdAt,body:r.body.slice(0,1800),version:r.extra?.version,
    remaining:Array.isArray(r.extra?.remaining)?r.extra.remaining.slice(0,8).filter((v:any)=>typeof v==='string').map((v:string)=>v.slice(0,400)):[]
  }));
  const conflicts = (data.conflicts ?? []).slice(0, 8);
  return {project:{id,name:data.project.name},authoritativeSpecs:data.authoritativeSpecs,facts,handoffs,openItems:data.openItems.slice(0,12).map(item=>item.slice(0,500)),
    pendingVerification:data.pendingVerification.slice(0,6).map(r=>({...r,criteria:r.criteria.slice(0,6).map((s:string)=>s.slice(0,400))})),
    ...(conflicts.length ? { conflicts } : {}),
    ...(factBudget<=0 || facts.length < orderedFacts.length ? { moreFacts: true, totalFacts: orderedFacts.length } : {})};
}
export function recallMemory(db:DB,projectId:string|null,text:string,taskIds?:string[]){
  const words=text.toLowerCase().slice(0,600).match(/\p{Script=Han}+|[\w.-]{2,}/gu)??[];
  const terms=[...new Set(words.flatMap(word=>{
    const chars=Array.from(word)
    if(!/\p{Script=Han}/u.test(word)||chars.length<=2)return [word]
    return chars.flatMap((_,i)=>[chars.slice(i,i+3).join(''),chars.slice(i,i+2).join('')]).filter(term=>term.length>=2)
  }))].slice(0,36);
  if(!terms.length)return [];
  const candidates=memoryCandidates(db,projectId,terms).map(toRecord).filter(r=>!taskIds||!r.taskId||taskIds.includes(r.taskId));
  const p:Principal=projectId?{id:'main',owner:false,projects:[projectId]}:{id:'owner',owner:true,projects:[]};
  const winners=new Map<string,string>();
  return candidates.filter(r=>{
    if(!r.factKey)return true
    const key=r.type+'\0'+extractKey(r.factKey)
    if(!winners.has(key)){
      const alternatives=rows(db,recordSelect+` WHERE r.project_id IS ? AND r.kind=? AND r.forgotten=0
        AND maoqiu_fact_key(json_extract(v.snapshot,'$.factKey'))=? AND (? OR ${sharedRecordSql()})
        ORDER BY r.updated_at DESC,r.rowid DESC`,projectId,r.type,extractKey(r.factKey),Number(!projectId))
        .map(toRecord).filter(candidate=>current(candidate))
      winners.set(key,effectiveFacts(alternatives)[0]?.id??r.id)
    }
    return winners.get(key)===r.id
  }).slice(0,6).map(r=>({...factRecord({...visibleRecord(db,p,r),body:r.body.slice(0,800)}),projectId:r.projectId}));
}
export function memoryFact(db:DB,projectId:string|null,type:string,key:string){
  const alternatives=rows(db,recordSelect+` WHERE r.project_id IS ? AND r.kind=? AND r.forgotten=0
    AND maoqiu_fact_key(json_extract(v.snapshot,'$.factKey'))=? AND (? OR ${sharedRecordSql()})
    ORDER BY r.updated_at DESC,r.rowid DESC`,projectId,type,extractKey(key),Number(!projectId)).map(toRecord).filter(r=>current(r));
  return effectiveFacts(alternatives)[0];
}
export function homeApi(db:DB,ctx:Context):any {
  const {path,method,principal:p,query:q}=ctx, b=ctx.body ?? {};
  const [,area,id,action]=path.split('/');
  if(p.runPermission && method!=='GET'){
    for (const projectId of p.projects) assertProjectActive(db,projectId);
    const append=method==='POST' && (
      ['/records','/submissions','/attachments'].includes(path) ||
      /^\/projects\/[^/]+\/records$/.test(path)
    );
    if(p.runPermission==='read' || (p.runPermission==='append' && !append)) fail(403,'运行令牌没有此项写入权限');
  }
  if (area==='projects') {
    if (path==='/projects' && method==='POST') return makeProject(db,p,b);
    if (path==='/projects' && method==='GET' && q.get('directory')==='1') return {items:rows(db,`SELECT id,name,space_id AS spaceId,
      COALESCE(json_extract(lifecycle,'$.state'),'active') AS state,
      CASE WHEN json_type(binding,'$.aliases')='array' THEN json_extract(binding,'$.aliases') ELSE '[]' END AS aliases
      FROM projects WHERE ? OR id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC`,Number(p.owner),JSON.stringify(p.projects))
      .map(x=>({...x,aliases:parse(x.aliases).filter((v:unknown)=>typeof v==='string')}))};
    if (path==='/projects' && method==='GET') return {items:rows(db,`SELECT p.id,p.name,p.binding,p.space_id AS spaceId,
      p.created_at AS createdAt,COALESCE(json_extract(p.lifecycle,'$.state'),'active') AS state,
      json_extract(s.structure,'$.pages[0].id') AS pageId
      FROM projects p LEFT JOIN spaces s ON s.id=p.space_id
      WHERE ? OR p.id IN (SELECT value FROM json_each(?)) ORDER BY p.created_at DESC`,Number(p.owner),JSON.stringify(p.projects))
      .map(x=>({...x,binding:parse(x.binding ?? 'null')}))};
    if (!id) return;
    projectAccess(db,p,id);
    if (!action && method==='GET') return getProject(db,id);
    if (action==='brief' && method==='GET') return brief(db,p,id);
    if (action==='context' && method==='GET') return prepareProjectContext(db,id,{query:q.get('q')??undefined});
    if (action==='timeline' && method==='GET') {
      const allItems = timeline(db,p,id).map(r => ({
        ...r,
        lifecycleState: recordLifecycleState(r),
        authorityState: recordAuthorityState(r)
      }));
      const rawLimit = q.get('limit');
      const rawOffset = q.get('offset');
      if (rawLimit || rawOffset) {
        const limit = Math.max(1, Math.min(200, Number(rawLimit ?? 50)));
        const offset = Math.max(0, Number(rawOffset ?? 0));
        const sliced = allItems.slice(offset, offset + limit);
        return { items: sliced, total: allItems.length, offset, limit, hasMore: offset + sliced.length < allItems.length };
      }
      return {items:allItems, total: allItems.length};
    }
    if (action==='records' && method==='POST') return userRecord(db,p,id,b);
  }
  if (path==='/submissions' && method==='POST') return writeSubmission(db,ctx);
  if (path==='/search' && method==='GET') return search(db,ctx);
  if (path==='/sources' && method==='GET') {
    const project = q.get('projectId');
    const scope = q.get('scope');
    if (project) projectAccess(db, p, project);
    if (scope && (scope !== 'personal' || project || !p.owner)) fail(403, '个人资料仅对所有者开放');
    const limit = Math.max(1, Math.min(100, Number(q.get('limit') ?? 50)));
    const offset = Math.max(0, Number(q.get('offset') ?? 0));
    const platform = q.get('platform')?.trim() || null;
    const textQ = q.get('q')?.trim().toLowerCase() || '';
    const allSources = rows(db, 'SELECT * FROM sources ORDER BY created_at DESC, id DESC')
      .filter(a => {
        const access: ACL = parse(a.acl);
        if (!canRead(access, p)) return false;
        if (project && !access.projects.includes(project)) return false;
        if (scope === 'personal' && (access.projects.length > 0 || access.endpoints.length > 0)) return false;
        if (platform && a.platform !== platform) return false;
        if (textQ && !`${a.title} ${a.text} ${a.author} ${a.platform}`.toLowerCase().includes(textQ)) return false;
        return true;
      })
      .map(a => source(db, p, a.id, project));
    const items = allSources.slice(offset, offset + limit);
    return { items, total: allSources.length, offset, limit, hasMore: offset + items.length < allSources.length };
  }
  if (path==='/attachments' && method==='GET') {
    const project = q.get('projectId');
    const scope = q.get('scope');
    if (project) projectAccess(db, p, project);
    if (scope && (scope !== 'personal' || project || !p.owner)) fail(403, '个人附件仅对所有者开放');
    const limit = Math.max(1, Math.min(100, Number(q.get('limit') ?? 50)));
    const offset = Math.max(0, Number(q.get('offset') ?? 0));
    const allAtts = rows(db, 'SELECT * FROM attachments ORDER BY created_at DESC, id DESC')
      .filter(a => {
        const access: ACL = parse(a.acl);
        if (!canRead(access, p)) return false;
        if (project && !access.projects.includes(project)) return false;
        if (scope === 'personal' && (access.projects.length > 0 || access.endpoints.length > 0)) return false;
        return true;
      })
      .map(a => attachment(db, ctx, a.id, false));
    const items = allAtts.slice(offset, offset + limit);
    return { items, total: allAtts.length, offset, limit, hasMore: offset + items.length < allAtts.length };
  }
  if (path==='/attachments' && method==='POST') return storeAttachment(db,ctx);
  if (id && !action && (area==='attachments'||area==='sources')) {
    if(method==='PATCH') {
      if(!p.owner) fail(403,'只有所有者可调整资料访问范围');
      if(!['projectIds','projectId','endpointIds'].some(k=>Object.hasOwn(b,k))) fail(400,'请指定新的访问范围');
      const a=acl(db,p,b);
      const original=asset(db,p,area,id);
      if(area==='sources') {
        for(const aid of parse(original.attachment_ids)) {
          const aa:ACL=parse(asset(db,p,'attachments',aid).acl);
          if(!a.projects.every(x=>aa.projects.includes(x)) || !a.endpoints.every(x=>aa.endpoints.includes(x))) fail(400,'请先授权附件');
        }
      }
      run(db,`UPDATE ${area} SET acl=? WHERE id=?`,JSON.stringify(a),id);
      const oldAcl = parse(original.acl) as ACL;
      for(const projectId of oldAcl.projects)
        if(!a.projects.includes(projectId))resetChatContext(db,projectId);
      const removedEndpoint = oldAcl.endpoints.some(eid => !a.endpoints.includes(eid));
      const wasPersonal = oldAcl.projects.length === 0 && oldAcl.endpoints.length === 0;
      const nowPersonal = a.projects.length === 0 && a.endpoints.length === 0;
      if (removedEndpoint || (wasPersonal && !nowPersonal)) resetChatContext(db, null);
    }
    if(method==='GET' || method==='PATCH'){
      const projectId=area==='sources' && method==='GET'?ctx.query.get('projectId'):null;
      if(projectId)projectAccess(db,p,projectId);
      return area==='sources'?source(db,p,id,projectId):attachment(db,ctx,id,method==='GET' && ctx.query.get('meta')!=='1');
    }
  }
  if (path==='/records' && method==='GET') {
    const project = q.get('projectId');
    const scope = q.get('scope');
    if (project) projectAccess(db, p, project);
    if (scope && (scope !== 'personal' || project || !p.owner)) fail(403, '个人记录仅对所有者开放');
    const typeFilter = q.get('type')?.trim() || null;
    const statusFilter = q.get('status')?.trim() || 'current';
    if (!['current', 'expired', 'superseded', 'archived', 'forgotten', 'all'].includes(statusFilter)) {
      fail(400, '未知状态筛选');
    }
    if (statusFilter === 'forgotten' && !p.owner) fail(403, '仅所有者可查看已遗忘记录');
    const includeForgotten = statusFilter === 'forgotten' || (statusFilter === 'all' && p.owner && q.get('includeForgotten') === '1');
    const limit = Math.max(1, Math.min(100, Number(q.get('limit') ?? 50)));
    const offset = Math.max(0, Number(q.get('offset') ?? 0));
    const at = now();
    const rawRows = rows(
      db,
      recordSelect + ` WHERE (? OR r.forgotten=0)
        AND (? OR r.project_id IN (SELECT value FROM json_each(?)))
        AND (? OR ${sharedRecordSql()})
        AND (? IS NULL OR r.project_id=?)
        AND (NOT ? OR r.project_id IS NULL)
        AND (? IS NULL OR r.kind=?)
        ORDER BY r.updated_at DESC, r.rowid DESC`,
      Number(includeForgotten),
      Number(p.owner),
      JSON.stringify(p.projects),
      Number(p.owner),
      project,
      project,
      Number(scope === 'personal'),
      typeFilter,
      typeFilter
    ).map(row => {
      const rec = visibleRecord(db, p, { ...toRecord(row), forgotten: Boolean(row.forgotten) });
      return {
        ...rec,
        lifecycleState: recordLifecycleState(rec, at),
        authorityState: recordAuthorityState(rec)
      };
    });
    const conflicts = detectConflicts(rawRows.filter(r => !r.forgotten));
    const conflictIds = new Set(conflicts.flatMap(c => c.recordIds));
    const filtered = rawRows
      .filter(r => statusFilter === 'all' ? true : r.lifecycleState === statusFilter)
      .map(r => ({ ...r, hasConflict: conflictIds.has(r.id) }));
    const items = filtered.slice(offset, offset + limit);
    return { items, total: filtered.length, offset, limit, hasMore: offset + items.length < filtered.length, conflicts };
  }
  if (path==='/records' && method==='POST') return userRecord(db,p,b.projectId ?? null,b);
  if (area==='records' && id && action==='restore' && method==='POST') {
    if (!p.owner) fail(403, '只有所有者可恢复已遗忘的记录');
    const row = one(db, recordSelect + ' WHERE r.id=?', id);
    if (!row) fail(404, '记录不存在');
    const currentRec = toRecord(row);
    if (!row.forgotten) fail(409, '该记录未被遗忘', currentRec);
    revision(currentRec.revision, b.expectedRevision, { ...currentRec, forgotten: true });
    const n = currentRec.revision + 1, at = now();
    const snap = parse(row.snapshot);
    run(db, 'UPDATE records SET forgotten=0, revision=?, updated_at=? WHERE id=?', n, at, id);
    run(db, 'INSERT INTO record_revisions VALUES(?,?,?,?)', id, n, JSON.stringify({ ...snap, status: 'active' }), at);
    if (b.unblockExtraction === true && currentRec.sourceId) {
      for (const k of [currentRec.body, currentRec.factKey].filter(Boolean)) {
        run(db, 'DELETE FROM extraction_blocks WHERE source_id=? AND kind=? AND scope=? AND fact_key=?',
          currentRec.sourceId, currentRec.type, currentRec.projectId ?? '', extractKey(k));
      }
    }
    resetChatContext(db, currentRec.projectId);
    return { ...visibleRecord(db, p, { ...currentRec, status: 'active', revision: n, updatedAt: at }), restored: true };
  }
  if (area==='records' && id && !action) {
    const r=record(db,p,id);
    const visible=visibleRecord(db,p,r);
    if (method==='GET') {
      const enriched = {
        ...visible,
        lifecycleState: recordLifecycleState(visible),
        authorityState: recordAuthorityState(visible)
      };
      if(ctx.query.get('history')==='1') return {...enriched,history:rows(db,`SELECT v.rev,v.snapshot,v.created_at
        FROM record_revisions v JOIN records r ON r.id=v.record_id WHERE r.id=? AND (? OR ${sharedRecordSql()})
        ORDER BY v.rev DESC`,id,Number(p.owner)).map(h=>({revision:h.rev,createdAt:h.created_at,...parse(h.snapshot)}))};
      return enriched;
    }
    const protectedRecord=isProtectedRecord(r);
    if (method==='PATCH') {
      revision(r.revision,b.expectedRevision,visible);
      if(!p.owner && protectedRecord) fail(403,'此记录由工作台或所有者维护');
      if(typeof b.factKey==='string' && b.factKey.trim().toLowerCase().startsWith('spec:') && r.factKey !== b.factKey) {
        fail(403,'项目权威规范请通过规范接口维护，普通记录不能写入 spec:* 键');
      }
      checkSharing(p,r.projectId,b);
      const confirmation=p.runPermission && ['user','confirmed','observed'].includes(b.confirmation??r.confirmation)?'unconfirmed':b.confirmation??r.confirmation;
      const confirmationBy=p.owner&&!Object.hasOwn(b,'confirmation')?(r.confirmationBy??r.submitter):p.id;
      const changedBody=b.body!==undefined&&b.body!==r.body
      const independentKnowledge=b.independentKnowledge??(changedBody?false:r.independentKnowledge);
      const v={...recordValues({...r,...b,confirmation,independentKnowledge}),confirmationBy};
      for (const ref of v.refs) if (record(db,p,ref).projectId!==r.projectId) fail(400,'引用范围不一致');
      assertUnblocked(db,r.sourceId,r.type,v,r.projectId);
      const n=r.revision+1,at=now();
      run(db,'UPDATE records SET revision=?,updated_at=? WHERE id=?',n,at,id);
      run(db,'INSERT INTO record_revisions VALUES(?,?,?,?)',id,n,JSON.stringify(v),at);
      resetChatContext(db,r.projectId);
      return visibleRecord(db,p,{...r,...v,revision:n,updatedAt:at} as ReturnType<typeof toRecord>);
    }
    if (method==='DELETE') {
      if(!p.owner && protectedRecord) fail(403,'此记录由工作台或所有者维护');
      revision(r.revision,b.expectedRevision,visible);
      return forgetRecord(db,r);
    }
  }
  return spaceApi(db,ctx,projectId=>({
    openSource:sourceId=>source(db,p,sourceId,projectId),
    writeHandoff:record=>userRecord(db,p,projectId,{...record,type:'handoff'}),
    canReference:(kind,ref)=>kind==='record'
      ? Boolean(one(db,recordSelect+` WHERE r.id=? AND r.project_id IS ? AND r.forgotten=0
        AND (? IS NULL OR ${sharedRecordSql()})`,ref,projectId,projectId))
      : canReferenceAsset(db,p,kind==='source'?'sources':'attachments',ref,projectId)
  }));
}
