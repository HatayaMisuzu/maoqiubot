import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'

// Foreground only. Each invocation owns a fresh disposable database. JSONL
// samples go to stdout or the explicitly requested output file, never the host.
const args = process.argv.slice(2)
const quick = args.includes('--quick')
const output = args.find(arg => !arg.startsWith('--'))
const record = data => {
  const line = JSON.stringify({ at:new Date().toISOString(), ...data })
  if (output) appendFileSync(output, line + '\n')
  else console.log(line)
}
const root = resolve(import.meta.dirname,'..')
const drills = [
  ['跨数据库版本更新', 'runtime-efficiency-and-upgrade'],
  ['工作 API 限流后.*11 项', 'workboard-model-hub'],
  ['connector restarts a native DSH', 'connector-recovery'],
  ['主聊使用宿主工具保存长期记忆', 'upgrade']
]
for (const [name,file] of drills) {
  const result = execFileSync(process.execPath,['--test','--test-reporter=tap','--test-name-pattern='+name,'test/'+file+'.test.mjs'],
    { cwd:root, encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','ignore'] })
  assert.match(result, /# pass [1-9]/)
  record({phase:'drill',file,pass:true})
}

const dir = mkdtempSync(join(tmpdir(),'mq-observe-'))
const stop = new AbortController()
process.once('SIGINT',()=>stop.abort())
process.once('SIGTERM',()=>stop.abort())
const start = performance.now()
const duration = quick ? 12000 : 7*86400000
let app
try {
  app = startServer({dataDir:dir,port:0})
  await once(app.server,'listening')
  const api = async (path,body) => {
    const response = await fetch('http://127.0.0.1:'+app.server.address().port+'/api/v1'+path,{
      method:body?'POST':'GET', headers:{authorization:'Bearer '+app.auth.cfg.ownerToken,'content-type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(10000)
    })
    assert.equal(response.status,200)
    return response.json()
  }
  const thread = await api('/threads/main')
  let expected = 0
  let next = 0
  let firstRss
  while (!stop.signal.aborted && performance.now()-start < duration) {
    if (performance.now() >= next) {
      await api('/automations/schedules',{originThreadId:thread.id,name:'隔离到期验证',instruction:'核对唯一回执',
        actionKind:'reminder',triggerKind:'once',triggerConfig:{runAt:new Date(Date.now()+2500).toISOString()},
        timezone:'Asia/Shanghai',misfirePolicy:'coalesce'})
      next = performance.now()+3600000
      expected++
    }
    await delay(Math.min(quick?4000:60000,Math.max(1,duration-performance.now()+start)),null,{signal:stop.signal})
      .catch(err=>{if(!stop.signal.aborted)throw err})
    if (stop.signal.aborted) break
    const stats = app.db.prepare("SELECT count(*) AS n,count(DISTINCT scheduleId) AS uniqueCount FROM automation_occurrences WHERE status='completed'").get()
    const queued = app.db.prepare("SELECT count(*) AS n FROM chat_jobs WHERE status IN ('working','queued')").get().n
    const rss = process.memoryUsage().rss
    firstRss ??= rss
    record({phase:'observe',quick,elapsed:performance.now()-start,expected,...stats,queued,rss,bytes:statSync(join(dir,'workbench.sqlite')).size})
    assert.equal(stats.n,stats.uniqueCount)
    assert.ok(stats.n<=expected && queued<=1 && rss<firstRss+512*1024*1024)
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM model_hub_calls').get().n,0)
  }
  if (!stop.signal.aborted) {
    assert.equal(app.db.prepare("SELECT count(*) AS n FROM automation_occurrences WHERE status='completed'").get().n,expected)
    assert.equal(app.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    assert.equal(app.db.prepare('PRAGMA foreign_key_check').get(),undefined)
  }
  record({phase:stop.signal.aborted?'interrupted':'finished',quick,elapsed:performance.now()-start})
} finally {
  if (app) {
    const done=app.close()
    app.server.closeAllConnections()
    await done
  }
  rmSync(dir,{recursive:true,force:true,maxRetries:5})
}
