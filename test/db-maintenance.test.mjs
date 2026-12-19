import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { changed, openDatabase } from '../server/db/index.ts'
import { pruneDatabaseTables } from '../server/db/maintenance.ts'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-db-maintenance-'))
  const db = openDatabase(dir)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, db }
}

test('清理旧事件，零保留量仍保留 SSE 最高游标且后续事件递增', t => {
  const { db } = fixture(t)
  for (let index = 0; index < 8; index++) changed(db, 'fixture', {})
  const result = () => ({ ...db.prepare('SELECT count(*) AS total, MAX(cursor) AS cursor FROM events').get() })
  const { cursor } = result()
  pruneDatabaseTables(db, { maxEvents: 3 })
  assert.deepEqual(result(), { total: 3, cursor })
  pruneDatabaseTables(db, { maxEvents: 0 })
  assert.deepEqual(result(), { total: 1, cursor })
  changed(db, 'fixture', {})
  assert.deepEqual(result(), { total: 2, cursor: cursor + 1 })
})

test('请求缓存先按日期清理过期项，再保留最近的记录，日期相同按写入顺序', t => {
  const { db } = fixture(t)
  const put = db.prepare('INSERT INTO requests(principal,requestId,signature,result,createdAt) VALUES(?,?,?,?,?)')
  put.run('owner', 'recent', 'fixture-signature', '{"ok":true}', '2026-12-07T09:00:00.000Z')
  put.run('owner', 'expired', '', '{}', '2026-11-22T00:00:00.000Z')
  put.run('owner', 'over-limit', '', '{}', '2026-12-07T09:00:00.000Z')
  put.run('owner', 'newest', '', '{}', '2026-12-07T11:00:00.000Z')
  pruneDatabaseTables(db, { maxRequests: 3, cutoffIso: '2026-11-23T00:00:00.000Z' })
  assert.equal(db.prepare("SELECT 1 FROM requests WHERE requestId='expired'").get(), undefined)
  pruneDatabaseTables(db, { maxRequests: 1, cutoffIso: '2026-11-23T00:00:00.000Z' })
  assert.equal(db.prepare('SELECT requestId FROM requests').get().requestId, 'newest')
  put.run('owner', 'recent-retry', 'fixture-signature', '{"ok":true}', '2026-12-07T11:00:00.000Z')
  pruneDatabaseTables(db, { maxRequests: 1, cutoffIso: '2026-11-23T00:00:00.000Z' })
  assert.deepEqual({ ...db.prepare('SELECT requestId,signature,result FROM requests').get() },
    { requestId: 'recent-retry', signature: 'fixture-signature', result: '{"ok":true}' })
})

test('迁移为旧请求回填 UTC 时间，重复执行保留已有时间和结果', t => {
  const { dir, db } = fixture(t)
  db.exec('DROP INDEX requests_created; ALTER TABLE requests DROP COLUMN createdAt; PRAGMA user_version=22')
  db.prepare('INSERT INTO requests VALUES(?,?,?,?)').run('owner', 'legacy', 'sig', '{"ok":true}')
  db.close()

  const migrated = openDatabase(dir)
  const before = migrated.prepare('SELECT result,createdAt FROM requests').get()
  assert.equal(before.result, '{"ok":true}')
  assert.match(before.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  migrated.exec('PRAGMA user_version=22')
  migrated.close()

  const reopened = openDatabase(dir)
  try {
    assert.deepEqual(reopened.prepare('SELECT result,createdAt FROM requests').get(), before)
    assert.ok(reopened.prepare("SELECT 1 FROM sqlite_master WHERE name='requests_created'").get())
  } finally { reopened.close() }
})

test('T15 v25 中断后整笔回滚，可重复打开，旧委派和会话绑定保持原义', t => {
  const { dir, db } = fixture(t)
  db.exec(`
    INSERT INTO tasks(id,brief,status) VALUES('legacy','{"coordination":{"mode":"notify"}}','queued');
    INSERT INTO threads(id,instanceId,sessionId) VALUES('thread','worker','original');
    ALTER TABLE projects DROP COLUMN lifecycle;
    ALTER TABLE goals DROP COLUMN management;
    ALTER TABLE goals RENAME TO saved_goals;
    PRAGMA user_version=25;
  `)
  db.close()
  assert.throws(() => openDatabase(dir), /no such table.*goals/)
  const interrupted = new DatabaseSync(join(dir, 'workbench.sqlite'))
  try {
    assert.equal(interrupted.prepare('PRAGMA user_version').get().user_version,25)
    assert.equal(interrupted.prepare('PRAGMA table_info(projects)').all().some(c=>c.name==='lifecycle'),false)
    interrupted.exec('ALTER TABLE saved_goals RENAME TO goals')
  } finally { interrupted.close() }
  for (let i=0;i<2;i++) {
    const opened=openDatabase(dir)
    try {
      assert.equal(opened.prepare('PRAGMA user_version').get().user_version,27)
      assert.equal(opened.prepare('SELECT sessionId FROM threads WHERE id=?').get('thread').sessionId,'original')
      const task=opened.prepare('SELECT * FROM tasks WHERE id=?').get('legacy')
      assert.deepEqual(JSON.parse(task.brief), {coordination:{mode:'notify'}})
      assert.equal(task.status,'queued')
    } finally { opened.close() }
  }
})
