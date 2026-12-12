import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { changed, transaction } from '../server/db/primitives.ts'
import { initWorkboardScans, initWorkboardAndModelHub } from '../server/workbench/schema.ts'
import { workboardWorker } from '../server/workbench/worker.ts'

test('工作唤醒按提交事件确认，失败和重启不丢失，不在空闲或回滚后重复处理', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE events(cursor INTEGER PRIMARY KEY,kind TEXT,body TEXT); CREATE TABLE runs(taskId TEXT)')
  db.exec('CREATE TABLE experience_records(projectId TEXT, stage TEXT)')
  initWorkboardAndModelHub(db)
  initWorkboardScans(db)
  let calls = 0
  const run = () => { calls++ }
  const worker = workboardWorker(db, run)
  worker(1000)
  worker(1200)
  assert.equal(calls, 1)
  assert.throws(() => transaction(db, () => { changed(db, 'run', {}); throw Error('rollback') }))
  worker(1500)
  assert.equal(calls, 1)
  changed(db, 'run', {})
  const failing = workboardWorker(db, () => { throw Error('interrupted') })
  assert.throws(() => failing(1800), /interrupted/)
  assert.equal(db.prepare("SELECT lastEventCursor FROM workboard_scans WHERE queue='events'").get()?.lastEventCursor ?? 0, 0)
  worker(2000)
  worker(2100)
  assert.equal(calls, 2)
  assert.equal(db.prepare("SELECT lastEventCursor FROM workboard_scans WHERE queue='events'").get().lastEventCursor, 1)
  worker(32001)
  assert.equal(calls, 3)
})
