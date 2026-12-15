import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, owner, transaction } from '../server/db/index.ts';
import { saveChatPolicy } from '../server/chat/tools.ts'
import { mainWorker } from '../server/chat/index.ts';
import { homeApi, addTaskRecord } from '../server/home/index.ts';
import { createThread, message } from '../server/tasks/index.ts';
import { historySearch, historyRead } from '../server/sessions.ts';
import { runRetrievalPipeline } from '../server/context/retrieval.ts';
import { rebuildHistoryIndex } from '../server/context/index-store.ts';
import { queueCompaction, runCompactionOnce } from '../server/context/compaction.ts';
import { runDreamingPass } from '../server/context/dreaming.ts';
import { recordExperience, recallExperiencesForTask } from '../server/self-improve/experience.ts';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-focus-'));
  let db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const home = (path, body, method = 'POST') =>
    homeApi(db, { method, path, body, dataDir: dir, principal: owner, query: new URLSearchParams() });
  function project(name, alias) {
    return home('/projects', { name, binding: alias ? { aliases: [alias] } : undefined });
  }
  function thread(projectId) {
    return createThread(db, dir, { instanceId: 'main', projectId, title: '讨论' });
  }
  function task(projectId, origin, id, goal) {
    const work = thread(projectId);
    db.prepare(
      "INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt) VALUES(?,?,?,'main',?,?,'{}','completed',?)"
    ).run(id, origin.id, work.id, projectId, goal, new Date().toISOString());
    addTaskRecord(db, projectId, id, 'handoff', '交接 ' + goal);
    return work;
  }
  async function ask(origin, text, decide = () => ({ action: 'reply', text: '好的' })) {
    const prompts = [];
    const worker = mainWorker(db, dir, {
      name: 'fixture',
      async generate(prompt) {
        prompts.push(prompt);
        return decide(JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1)), prompts.length);
      }
    });
    const mid = message(db, origin.id, 'user', 'message', text);
    db.prepare("INSERT INTO chat_jobs(threadId,messageId,status) VALUES(?,?,'queued')").run(origin.id, mid);
    await worker.tick();
    const error = db.prepare("SELECT text FROM messages WHERE threadId=? AND kind='error' ORDER BY rowid DESC LIMIT 1").get(origin.id);
    assert.equal(error, undefined, error?.text);
    assert.equal(db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(mid).status, 'done');
    return prompts;
  }
  return {
    get db() {
      return db;
    },
    dir,
    home,
    project,
    thread,
    task,
    ask,
    reopen() {
      db.close();
      db = openDatabase(dir);
    }
  };
}

test('T16 个人主聊不按闲置、封存项目数量加载任务和项目正文', async t => {
  const f = fixture(t);
  const metrics = [];
  let n = 0;
  for (const count of [1, 120]) {
    const origin = f.thread(null);
    transaction(f.db, () => {
      for (; n < count; n++) {
        const p = f.project('闲置项目' + n);
        f.task(p.id, origin, 'task-' + n, 'UNRELATED' + n);
        if (n % 2) {
          f.db.prepare("UPDATE projects SET lifecycle=json_object('state','archived') WHERE id=?").run(p.id);
        }
      }
    });
    const prepare = f.db.prepare;
    let projectBodies=0;
    f.db.prepare=function(sql) {
      const stmt=prepare.call(this,sql);
      if(stmt.columns().some(col=>['records','record_revisions','spaces','tasks','goals'].includes(col.table))) {
        for(const op of ['all','get']) {
          const read=stmt[op];
          stmt[op]=function(...args){
            const result=read.apply(this,args);
            projectBodies+=Array.isArray(result)?result.length:Number(!!result);
            return result;
          };
        }
      }
      return stmt;
    };
    const prompts = await f.ask(origin, '你好');
    f.db.prepare=prepare;
    metrics.push({ count, calls: prompts.length, chars: prompts[0].length, projectBodies,hits: prompts[0].match(/UNRELATED/g)?.length ?? 0 });
  }
  t.diagnostic(JSON.stringify(metrics));
  assert.equal(metrics[0].chars, metrics[1].chars);
  assert.deepEqual(metrics.map(m=>m.projectBodies),[0,0]);
  assert.deepEqual(
    metrics.map(m => [m.calls, m.hits]),
    [
      [1, 0],
      [1, 0]
    ]
  );
});

test('T07 同名项目按别名区分，按任务找回原话题，不猜最近话题', async t => {
  const f = fixture(t);
  const p = f.project('同名', '铅笔');
  f.project('同名', '画布');
  const origin = f.thread(p.id);
  const first = f.task(p.id, origin, 'first', '兼容性适配');
  f.task(p.id, origin, 'second', 'WRONG_RECENT');
  f.reopen();
  const [initial] = await f.ask(origin, '看看上次兼容性做到哪了');
  assert.match(initial, /兼容性适配/);
  assert.doesNotMatch(initial, /WRONG_RECENT/);
  async function read(thread, tool, args) {
    let result;
    await f.ask(thread, '查找', (ctx, i) => {
      if (i === 1) return { action: 'tool', tool, arguments: JSON.stringify(args) };
      result = ctx.toolResults[0];
      return { action: 'reply', text: '查阅完毕' };
    });
    assert.equal(result.ok, true, result.error);
    return result.result;
  }
  const personal = f.thread(null);
  assert.deepEqual(
    (await read(personal, 'home_project_find', { query: '铅笔' })).map(x => x.id),
    [p.id]
  );
  assert.equal((await read(personal, 'home_project_find', { query: '同名' })).length, 2);
  const ambiguous = await read(personal, 'project_work_context', { projectId: p.id });
  assert.equal(ambiguous.workThreadId, null);
  assert.equal(ambiguous.needsSelection, true);
  const selected = await read(personal, 'project_work_context', { projectId: p.id, query: '兼容性' });
  assert.equal(selected.workThreadId, first.id);
  assert.doesNotMatch(JSON.stringify(selected), /WRONG_RECENT/);
  assert.equal(selected.handoffs.length, 1);
  f.db.prepare("UPDATE threads SET nativeInvalid='lost' WHERE id=?").run(first.id);
  const missing=await read(personal,'project_work_context',{projectId:p.id,taskId:'first'});
  assert.equal(missing.workThreadId,null);
  assert.equal(missing.originalWorkThreadId,first.id);
  assert.equal(missing.handoffs.length,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM commands').get().n,0);
});

test('T08 个人临时查阅项目不污染后续主聊、历史工具、索引及邻近召回', async t => {
  const f = fixture(t),
    a = f.project('甲'),
    b = f.project('乙'),
    person = f.thread(null);
  f.task(a.id, person, 'a-task', 'PRIVATE_A');
  await f.ask(person, '查看甲', (ctx, i) =>
    i === 1
      ? { action: 'tool', tool: 'project_work_context', arguments: JSON.stringify({ projectId: a.id }) }
      : { action: 'reply', text: '转述 ' + ctx.toolResults[0].result.tasks[0].goal }
  );
  assert.match(f.db.prepare("SELECT text FROM messages WHERE threadId=? AND role='assistant'").get(person.id).text, /PRIVATE_A/);
  message(f.db, person.id, 'user', 'message', '合法邻近内容');
  rebuildHistoryIndex(f.db, { threadId: person.id });
  f.reopen();
  assert.doesNotMatch((await f.ask(person, '看看另一个项目')).join(''), /PRIVATE_A/);
  assert.equal(historySearch(f.db, person, undefined, { query: 'PRIVATE_A' }).items.length, 0);
  assert.doesNotMatch(JSON.stringify(historyRead(f.db, person, undefined, { threadId: person.id })), /PRIVATE_A/);
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM history_index_entries WHERE threadId=? AND instr(body,'PRIVATE_A')").get(person.id).n,
    0
  );
  for (const thread of [person, f.thread(b.id)]) {
    const result = await runRetrievalPipeline({
      db: f.db,
      dir: f.dir,
      thread,
      query: '合法邻近内容',
      includePersonalInProject: true,
      includeNeighbors: true
    });
    assert.doesNotMatch(JSON.stringify(result.items), /PRIVATE_A/);
  }
  for(let i=0;i<12;i++)message(f.db,person.id,'user','message','个人话题 '+i);
  const calls=[];
  const providerOverride={name:'local',async generate(prompt){calls.push(prompt);return {topic:'个人',brief:'闲聊',items:[]}}};
  assert.equal((await runCompactionOnce({db:f.db,dir:f.dir,threadId:person.id,trigger:'manual',providerOverride})).status,'done');
  assert.doesNotMatch(calls.join(''),/PRIVATE_A/);
});

test('T07 重复压缩保留实际任务、授权终点和来源，降级伪造的用户授权',async t=>{
  const f=fixture(t), p=f.project('迁移'), origin=f.thread(p.id);
  f.task(p.id,origin,'migration','兼容性适配');
  const mid=message(f.db,origin.id,'user','message','只构想，不改代码',{},[],'migration');
  const bot=message(f.db,origin.id,'assistant','message','我建议直接上线',{replyTo:mid},[],'migration');
  const providerOverride={name:'local',async generate(prompt){
    const ctx=JSON.parse(prompt.slice(prompt.indexOf('\n{')+1));
    return {topic:'迁移',brief:'正在研究兼容性',userIntent:'只构想',taskRefs:['bogus'],constraints:['不改代码'],
      items:ctx.messages.some(m=>m.id===mid)?[
        {kind:'constraint',text:'不改代码',sourceMessageIds:[mid,'bad-id']},
        {kind:'user_explicit',text:'直接上线',sourceMessageIds:[bot]}]:[]};
  }};
  for(let i=0;i<3;i++){
    for(let j=0;j<12;j++)message(f.db,origin.id,'user','message','历史 '+i+j,{},[],'migration');
    const out=await runCompactionOnce({db:f.db,dir:f.dir,threadId:origin.id,trigger:'manual',providerOverride});
    assert.equal(out.status,'done',out.error);
    if(i===0) {
      assert.equal(out.segment.items[1].kind,'model_inference');
      assert.deepEqual(out.segment.items[0].sourceMessageIds,[mid]);
    }
  }
  f.reopen();
  const [prompt]=await f.ask(origin,'上次兼容性进展怎样？');
  const ctx=JSON.parse(prompt.slice(prompt.indexOf('\n{')+1));
  assert.ok(ctx.segments.some(s=>s.userIntent==='只构想'&&s.taskRefs.includes('migration')&&s.items?.some(i=>i.kind==='constraint'&&i.sourceMessageIds[0]===mid)));
  assert.doesNotMatch(prompt,/bogus|bad-id/);
});

test('T08 遗忘同时撤回来源经验、过时整理候选和索引，封存后禁止后台整理',async t=>{
  const f=fixture(t),p=f.project('素材'),origin=f.thread(p.id);
  const mid=message(f.db,origin.id,'user','message','素材偏好 KEEP_PRIVATE');
  const record=f.home('/records',{projectId:p.id,type:'preference',body:'素材偏好 KEEP_PRIVATE',extra:{messageId:mid,threadId:origin.id}});
  recordExperience(f.db,{projectId:p.id,scope:'project',sourceRef:mid,title:'素材偏好',summary:'KEEP_PRIVATE',outcome:'success'});
  assert.equal(recallExperiencesForTask(f.db,{projectId:p.id,query:'素材偏好'}).length,1);
  let calls=0;
  const providerOverride={name:'local',async generate(){
    calls++;
    f.home('/records/'+record.id,{expectedRevision:1},'DELETE');
    return {candidates:[{type:'preference',body:'素材偏好 KEEP_PRIVATE',evidenceQuote:'素材偏好',sourceMessageIds:[mid]}]};
  }};
  const run=()=>runDreamingPass({db:f.db,dir:f.dir,threadId:origin.id,force:true,providerOverride});
  const result=await run();
  assert.equal(calls,1,result.error);
  assert.equal(result.proposedCount,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM memory_candidates').get().n,0);
  assert.equal(recallExperiencesForTask(f.db,{projectId:p.id,query:'素材偏好'}).length,0);
  rebuildHistoryIndex(f.db,{threadId:origin.id});
  assert.equal(historySearch(f.db,origin,undefined,{query:'KEEP_PRIVATE'}).items.length,0);
  message(f.db,origin.id,'user','message','保留但停止整理');
  f.db.prepare("UPDATE projects SET lifecycle=json_object('state','archived') WHERE id=?").run(p.id);
  assert.equal(queueCompaction(f.db,origin.id,'soft_threshold'),null);
  assert.equal((await run()).status,'skipped');
  assert.equal(calls,1);
});

test('T01 闲聊、假设、重复兴趣不产生后台工作，明确备忘只写笔记', async t => {
  const f = fixture(t)
  const origin = f.thread(null)
  for (const text of ['听说有免费模型','又见到那个免费模型了','能不能用','先讨论，不实施','上次做到哪了']) {
    const prompts = await f.ask(origin,text)
    assert.equal(prompts.length,1)
    assert.match(prompts[0],/难度不决定托管/)
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM projects').get().n,0)
  const project = f.project('明确保存')
  saveChatPolicy(f.dir,{homeContent:true,routineWrites:true})
  await f.ask(f.thread(project.id),'记一下这条线索',(_,i)=> i===1 ?
    {action:'tool',tool:'home_record_save',arguments:JSON.stringify({type:'note',body:'这条线索'})} : {action:'reply',text:'已记下'})
  assert.equal(f.db.prepare("SELECT count(*) n FROM records WHERE kind='note'").get().n,1)
  for(const table of ['tasks','goals','automation_schedules','daily_items','subbots','memory_candidates'])
    assert.equal(f.db.prepare('SELECT count(*) n FROM '+table).get().n,0,table)
})
