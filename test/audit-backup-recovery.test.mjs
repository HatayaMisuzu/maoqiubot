import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db/index.ts'
import { createThread, message } from '../server/tasks/index.ts'
import { createGoal } from '../server/goals/index.ts'
import { createSchedule } from '../server/automation/index.ts'
import { startServer } from '../server/index.ts'
import { transfer } from '../scripts/backup.ts'

test('脱敏备份删除运行与通信授权后原始 SQLite 页面不保留合成令牌', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-audit-backup-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const source = join(root, 'source')
  const destination = join(root, 'sanitized')
  let runToken
  let communicationToken
  const db = openDatabase(source)
  try {
    const thread = createThread(db, source, { instanceId: 'main', title: 'synthetic grant fixture' })
    const taskId = randomUUID()
    const runId = randomUUID()
    const at = new Date().toISOString()
    db.prepare(`INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
      VALUES(?,?,?,'main',NULL,'fixture','{}','completed',?)`).run(taskId, thread.id, thread.id, at)
    db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
      VALUES(?,?,?,'main','completed',?)`).run(runId, thread.id, taskId, at)
    runToken = 'synthetic-run-' + randomUUID()
    communicationToken = 'synthetic-communication-' + randomUUID()
    db.prepare(`INSERT INTO run_grants(runId,tokenHash,token,projectId,instanceId,expiresAt,permission)
      VALUES(?,?,?,NULL,'main',?,'read')`).run(runId, 'hash-' + randomUUID(), runToken, new Date(Date.now() + 60_000).toISOString())
    db.prepare(`INSERT INTO communication_grants(runId,token,tokenHash,expiresAt)
      VALUES(?,?,?,?)`).run(runId, communicationToken, 'hash-' + randomUUID(), new Date(Date.now() + 60_000).toISOString())
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
  } finally {
    db.close()
  }

  transfer(source, destination, false, { includeAccess: false })
  const sanitized = new DatabaseSync(join(destination, 'workbench.sqlite'), { readOnly: true })
  try {
    assert.equal(sanitized.prepare('SELECT COUNT(*) AS count FROM run_grants').get().count, 0)
    assert.equal(sanitized.prepare('SELECT COUNT(*) AS count FROM communication_grants').get().count, 0)
  } finally {
    sanitized.close()
  }
  const bytes = readFileSync(join(destination, 'workbench.sqlite'))
  assert.equal(bytes.includes(Buffer.from(runToken)), false, 'run grant token must not remain in SQLite pages')
  assert.equal(bytes.includes(Buffer.from(communicationToken)), false, 'communication grant token must not remain in SQLite pages')
})

test('启动恢复保留中断的后台轮次，标记需核对的自动执行并暂停关联计划', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-audit-recovery-'))
  let app
  t.after(async () => {
    if (app) {
      app.server.closeAllConnections()
      await app.close()
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const dataDir = join(root, 'data')
  const db = openDatabase(dataDir)
  let goalId, goalJobId, iterationId, scheduleId, scheduleJobId, occurrenceId
  try {
    const origin = createThread(db, dataDir, { instanceId: 'main', title: 'recovery source' })
    const goal = createGoal(db, dataDir, {
      title: 'interrupted goal', goalText: 'synthetic recovery fixture', originThreadId: origin.id,
      startImmediately: true
    })
    goalId = goal.id
    iterationId = randomUUID()
    goalJobId = Number(db.prepare(`INSERT INTO chat_jobs(threadId,messageId,status,kind,payload)
      VALUES(?,?,'working','goal_turn',?)`).run(goal.workThreadId,
      db.prepare('SELECT id FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT 1').get(goal.workThreadId).id,
      JSON.stringify({ goalId, iterationId, goalRevision: goal.revision, iterationNumber: 1, contextEpoch: 1 })).lastInsertRowid)
    db.prepare(`INSERT INTO goal_iterations(id,goalId,goalRevision,iterationNumber,triggerKind,triggerKey,status,chatJobId,createdAt)
      VALUES(?,?,1,1,'manual',?,'running',?,?)`).run(iterationId, goalId, 'crashed-goal-' + iterationId, goalJobId, new Date().toISOString())
    db.prepare("UPDATE goals SET status='running' WHERE id=?").run(goalId)

    const schedule = createSchedule(db, dataDir, {
      name: 'interrupted automation', originThreadId: origin.id, actionKind: 'agent_turn',
      instruction: 'synthetic recovery fixture', triggerKind: 'once',
      triggerConfig: { runAt: new Date(Date.now() + 86_400_000).toISOString() }, timezone: 'UTC'
    })
    scheduleId = schedule.id
    occurrenceId = randomUUID()
    const scheduleThread = schedule.workThreadId
    const scheduleMessageId = message(db, scheduleThread, 'system', 'activity', 'synthetic scheduled turn')
    scheduleJobId = Number(db.prepare(`INSERT INTO chat_jobs(threadId,messageId,status,kind,payload)
      VALUES(?,?,'working','automation_turn',?)`).run(scheduleThread, scheduleMessageId,
      JSON.stringify({ scheduleId, occurrenceId, scheduleRevision: schedule.revision })).lastInsertRowid)
    db.prepare(`INSERT INTO automation_occurrences(id,scheduleId,triggerKey,plannedAt,startedAt,status,chatJobId,createdAt)
      VALUES(?,?,?, ?,?,'running',?,?)`).run(occurrenceId, scheduleId, 'crashed-occurrence-' + occurrenceId,
      new Date().toISOString(), new Date().toISOString(), scheduleJobId, new Date().toISOString())
  } finally {
    db.close()
  }

  // startServer constructs mainWorker first and systemTurnWorker second.
  app = startServer({ port: 0, dataDir, chat: false })
  await once(app.server, 'listening')
  assert.equal(app.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(goalJobId).status, 'failed')
  assert.equal(app.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(scheduleJobId).status, 'failed')
  assert.equal(app.db.prepare('SELECT status FROM goal_iterations WHERE id=?').get(iterationId).status, 'failed')
  const interrupted = app.db.prepare('SELECT status,error,finishedAt FROM automation_occurrences WHERE id=?').get(occurrenceId)
  assert.equal(interrupted.status, 'uncertain')
  assert.match(interrupted.error, /核对执行结果/)
  assert.ok(interrupted.finishedAt)
  assert.equal(app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(scheduleId).state, 'paused')
  assert.equal(app.db.prepare('SELECT status FROM goals WHERE id=?').get(goalId).status, 'paused')
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM chat_jobs WHERE kind IN ('goal_turn','automation_turn') AND status='queued'").get().count, 0)
})
