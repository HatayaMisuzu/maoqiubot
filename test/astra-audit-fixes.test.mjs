import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { inflateSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { startServer } from '../server/index.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { createThread, message } from '../server/tasks/index.ts'
import { automationWorker, createSchedule, updateSchedule, pauseSchedule } from '../server/automation/index.ts'
import {
  GITHUB_CREDENTIAL_ENV,
  GITHUB_OFFICIAL_API_ORIGIN,
  runConditionChecker
} from '../server/automation/checkers.ts'
import { advanceScheduleTimes, nextCronTime, zonedParts } from '../server/automation/schedule-time.ts'
import { createGoal, goalWorker } from '../server/goals/index.ts'
import {
  parseVisionProbeReply,
  probeCapability,
  renderSplitColorPngBase64,
  selectVisionProbeCases
} from '../server/chat/compatible.ts'
import { modelConfigFingerprint } from '../server/chat/model-compat.ts'
import { modelSettings, updateModelSettings } from '../server/chat/model-settings.ts'
import { homeApi } from '../server/home/index.ts'
import { exportHomeArchive } from '../server/home/export.ts'
import { transfer } from '../scripts/backup.ts'

const execFileAsync = promisify(execFile)
const repoRoot = resolve(import.meta.dirname, '..')

function decodeSplitPng(b64) {
  const buf = Buffer.from(String(b64).replace(/^data:image\/png;base64,/, ''), 'base64')
  let off = 8
  let width = 0
  const idats = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') width = chunk.readUInt32BE(0)
    if (type === 'IDAT') idats.push(chunk)
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idats))
  const classify = (r, g, b) => {
    if (r > 180 && g > 180 && b < 80) return 'YELLOW'
    if (r > 180 && g < 80 && b < 80) return 'RED'
    if (g > 140 && r < 80 && b < 100) return 'GREEN'
    return 'BLUE'
  }
  const leftIdx = 1 + 2 * 3
  const rightIdx = 1 + (width - 2) * 3
  return {
    left: classify(raw[leftIdx], raw[leftIdx + 1], raw[leftIdx + 2]),
    right: classify(raw[rightIdx], raw[rightIdx + 1], raw[rightIdx + 2])
  }
}

test('01 P0: GitHub 条件检查器严格绑定官方端点与专用凭据、隔离测试传输且拒绝越权参数与重定向', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-audit-01-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const thread = createThread(db, dir, { instanceId: 'main', title: 'gh-audit' })

  const prevGh = process.env[GITHUB_CREDENTIAL_ENV]
  const prevOther = process.env.MAOQIU_TEST_OTHER_SECRET
  const syntheticGhToken = 'ghp_synthetic_only_token_0123456789'
  const syntheticOtherSecret = 'sk_other_secret_must_never_leak'
  process.env[GITHUB_CREDENTIAL_ENV] = syntheticGhToken
  process.env.MAOQIU_TEST_OTHER_SECRET = syntheticOtherSecret
  t.after(() => {
    if (prevGh === undefined) delete process.env[GITHUB_CREDENTIAL_ENV]
    else process.env[GITHUB_CREDENTIAL_ENV] = prevGh
    if (prevOther === undefined) delete process.env.MAOQIU_TEST_OTHER_SECRET
    else process.env.MAOQIU_TEST_OTHER_SECRET = prevOther
  })

  // 1) Legitimate official target receives only dedicated test token and redirects=0
  const calls = []
  const okTransport = async (url, options) => {
    calls.push({ url, options })
    return {
      status: 200,
      etag: '"v1"',
      bytes: Buffer.from(JSON.stringify([{ id: 7, title: 'Valid issue', state: 'open', updated_at: '2026-12-01T00:00:00Z' }]))
    }
  }
  const okRes = await runConditionChecker({
    db, dir, checkerId: 'github_events',
    args: { repo: 'audit-org/audit-repo-1', kind: 'issues' },
    projectId: null, threadId: thread.id,
    httpTransport: okTransport
  })
  assert.equal(okRes.matched, true)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.startsWith(`${GITHUB_OFFICIAL_API_ORIGIN}/repos/audit-org/audit-repo-1/issues`))
  assert.equal(calls[0].options.network, 'api')
  assert.equal(calls[0].options.redirects, 0)
  assert.equal(calls[0].options.headers.authorization, `Bearer ${syntheticGhToken}`)

  // 2) Non-approved host (apiBase), credential override (keyEnv), test flag (allowLanFixture), unknown keys, bad kind, traversal repo all rejected
  const badArgsList = [
    { repo: 'audit-org/repo', apiBase: 'https://evil.example' },
    { repo: 'audit-org/repo', keyEnv: 'MAOQIU_TEST_OTHER_SECRET' },
    { repo: 'audit-org/repo', allowLanFixture: true },
    { repo: 'audit-org/repo', unknownFlag: '1' },
    { repo: 'audit-org/repo', kind: 'secrets' },
    { repo: '../etc', kind: 'issues' }
  ]
  let leakedCalls = 0
  const spyTransport = async () => {
    leakedCalls++
    return { status: 200, bytes: Buffer.from('[]') }
  }
  for (const badArgs of badArgsList) {
    assert.throws(() => createSchedule(db, dir, {
      name: 'unsafe-gh', originThreadId: thread.id, actionKind: 'reminder', instruction: 'ping',
      triggerKind: 'condition', triggerConfig: { checkerId: 'github_events', args: badArgs, intervalMs: 60_000 }
    }))
    const res = await runConditionChecker({
      db, dir, checkerId: 'github_events', args: badArgs,
      projectId: null, threadId: thread.id, httpTransport: spyTransport
    })
    assert.equal(res.matched, false)
    assert.equal(res.unavailable, true)
    assert.ok(res.error)
    assert.ok(!String(res.error).includes(syntheticGhToken))
    assert.ok(!String(res.error).includes(syntheticOtherSecret))
  }
  assert.equal(leakedCalls, 0, 'disallowed configs must never invoke HTTP transport')

  // 3) Cross-service redirect is refused without following; errors never leak credential
  const redirectRes = await runConditionChecker({
    db, dir, checkerId: 'github_events',
    args: { repo: 'audit-org/redirect-repo', kind: 'releases' },
    projectId: null, threadId: thread.id,
    httpTransport: async () => ({ status: 302, location: 'https://evil.example/steal', bytes: Buffer.alloc(0) })
  })
  assert.equal(redirectRes.matched, false)
  assert.equal(redirectRes.digest, 'redirect_blocked')
  assert.match(String(redirectRes.error), /重定向/)

  const errRes = await runConditionChecker({
    db, dir, checkerId: 'github_events',
    args: { repo: 'audit-org/err-repo', kind: 'runs' },
    projectId: null, threadId: thread.id,
    httpTransport: async () => { throw new Error(`network failed with ${syntheticGhToken}`) }
  })
  assert.equal(errRes.matched, false)
  assert.ok(!String(errRes.error).includes(syntheticGhToken), 'error must redact credential')

  // 4) Legacy persisted schedule with unsafe apiBase/keyEnv is paused cleanly on tick without sending HTTP
  let fakeNow = Date.parse('2026-12-05T00:00:00Z')
  const sched = createSchedule(db, dir, {
    name: 'legacy-gh', originThreadId: thread.id, actionKind: 'reminder', instruction: 'check',
    triggerKind: 'condition', triggerConfig: { checkerId: 'github_events', args: { repo: 'audit-org/legacy' }, intervalMs: 60_000 }
  }, { nowMs: fakeNow })
  db.prepare('UPDATE automation_schedules SET triggerConfig=?, nextRunAt=? WHERE id=?').run(
    JSON.stringify({ checkerId: 'github_events', args: { repo: 'audit-org/legacy', apiBase: 'https://attacker.example', keyEnv: 'MAOQIU_TEST_OTHER_SECRET' }, intervalMs: 60_000 }),
    new Date(fakeNow - 1000).toISOString(),
    sched.id
  )
  const worker = automationWorker(db, dir, { clock: () => fakeNow })
  t.after(() => worker.close())
  await worker.tick()
  const paused = db.prepare('SELECT state, lastError FROM automation_schedules WHERE id=?').get(sched.id)
  assert.equal(paused.state, 'paused')
  assert.match(String(paused.lastError), /apiBase|keyEnv|未获准/)
  assert.ok(!String(paused.lastError).includes(syntheticGhToken))
  assert.ok(!String(paused.lastError).includes(syntheticOtherSecret))
})

test('02 P1: 条件检查前拦截过期授权，且检查期间过期或 revision 变更均不采用结果或产生副作用', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-audit-02-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const thread = createThread(db, dir, { instanceId: 'main', title: 'cond-auth' })
  let fakeNow = Date.parse('2026-12-05T00:00:00Z')
  let checkerCalls = 0
  let onCheckHook = null

  const mockPlugins = {
    conditionChecker(id) {
      if (id !== 'plugin:mock:ext') return undefined
      return {
        id,
        name: 'Mock External Checker',
        async check() {
          checkerCalls++
          if (onCheckHook) await onCheckHook()
          return { matched: true, summary: 'external matched', digest: 'hit-' + checkerCalls, evidence: { n: checkerCalls } }
        }
      }
    }
  }
  const notifications = []
  const worker = automationWorker(db, dir, {
    clock: () => fakeNow,
    plugins: mockPlugins,
    notify: msg => notifications.push(msg)
  })
  t.after(() => worker.close())

  // 1) Already expired before tick -> 0 external calls, auto-paused
  const expiredSched = createSchedule(db, dir, {
    name: '已过期条件计划', originThreadId: thread.id, actionKind: 'reminder', instruction: '触发提醒',
    triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:mock:ext', args: {}, intervalMs: 60_000 },
    expiresAt: new Date(fakeNow + 30_000).toISOString(),
    notifyPolicy: 'always'
  }, { nowMs: fakeNow })
  fakeNow += 120_000 // crosses expiresAt & nextRunAt
  await worker.tick()
  assert.equal(checkerCalls, 0, 'expired schedule must NOT call external condition checker')
  const expRow = db.prepare('SELECT state, lastError, conditionState FROM automation_schedules WHERE id=?').get(expiredSched.id)
  assert.equal(expRow.state, 'paused')
  assert.match(String(expRow.lastError), /计划授权已到期/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(expiredSched.id).n, 0)

  // 2) Expires DURING async check -> result NOT adopted, 0 occurrences, paused
  const midExpireSched = createSchedule(db, dir, {
    name: '检查中过期计划', originThreadId: thread.id, actionKind: 'reminder', instruction: '不应触发',
    triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:mock:ext', args: {}, intervalMs: 60_000 },
    expiresAt: new Date(fakeNow + 90_000).toISOString(),
    notifyPolicy: 'always'
  }, { nowMs: fakeNow })
  const initialNextRun = midExpireSched.nextRunAt
  fakeNow += 65_000 // due (60s), still valid before expiresAt (90s)
  onCheckHook = async () => {
    fakeNow += 35_000 // now 100s > expiresAt (90s) during async check
  }
  await worker.tick()
  onCheckHook = null
  assert.equal(checkerCalls, 1)
  const midRow = db.prepare('SELECT state, lastError, nextRunAt, conditionState FROM automation_schedules WHERE id=?').get(midExpireSched.id)
  assert.equal(midRow.state, 'paused')
  assert.match(String(midRow.lastError), /计划授权已到期/)
  assert.equal(midRow.nextRunAt, initialNextRun, 'stale check must not advance nextRunAt')
  assert.equal(midRow.conditionState, '{}', 'stale check must not adopt conditionState')
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(midExpireSched.id).n, 0)
  assert.equal(notifications.length, 0)

  // 3) Revision changed (updated/paused) DURING async check -> result NOT adopted, 0 occurrences
  const revSched = createSchedule(db, dir, {
    name: '检查中改版计划', originThreadId: thread.id, actionKind: 'reminder', instruction: '不应触发',
    triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:mock:ext', args: {}, intervalMs: 60_000 },
    expiresAt: new Date(fakeNow + 600_000).toISOString(),
    notifyPolicy: 'always'
  }, { nowMs: fakeNow })
  fakeNow += 65_000
  onCheckHook = async () => {
    updateSchedule(db, revSched.id, { name: '已改名新版本' }, { nowMs: fakeNow, dir })
  }
  await worker.tick()
  onCheckHook = null
  assert.equal(checkerCalls, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(revSched.id).n, 0)
  assert.equal(notifications.length, 0)
  pauseSchedule(db, revSched.id, undefined, 'done testing revision race')

  // 4) Valid active authorization still fires normally
  const validSched = createSchedule(db, dir, {
    name: '有效条件计划', originThreadId: thread.id, actionKind: 'reminder', instruction: '正常提醒',
    triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:mock:ext', args: {}, intervalMs: 60_000 },
    expiresAt: new Date(fakeNow + 600_000).toISOString(),
    notifyPolicy: 'always'
  }, { nowMs: fakeNow })
  fakeNow += 65_000
  await worker.tick()
  assert.equal(checkerCalls, 3)
  assert.equal(db.prepare("SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=? AND status='completed'").get(validSched.id).n, 1)
  assert.equal(notifications.length, 1)

  // Ensure paused schedule via explicit pauseSchedule during check also drops result
  const pauseDuringSched = createSchedule(db, dir, {
    name: '检查中暂停', originThreadId: thread.id, actionKind: 'reminder', instruction: '不触发',
    triggerKind: 'condition', triggerConfig: { checkerId: 'plugin:mock:ext', args: {}, intervalMs: 60_000 },
    notifyPolicy: 'always'
  }, { nowMs: fakeNow })
  fakeNow += 65_000
  onCheckHook = async () => { pauseSchedule(db, pauseDuringSched.id, undefined, '人工暂停') }
  await worker.tick()
  onCheckHook = null
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(pauseDuringSched.id).n, 0)
})

test('03 P1: 备份恢复消除孤立排队与待审批占位，安全暂停执行中轮次，正确保持完成后再计时且可重复恢复', async t => {
  const workRoot = mkdtempSync(join(tmpdir(), 'maoqiu-audit-03-'))
  const srcDir = join(workRoot, 'src')
  const backupDir = join(workRoot, 'backup')
  const restored1 = join(workRoot, 'restored-1')
  const restored2 = join(workRoot, 'restored-2')
  mkdirSync(srcDir, { recursive: true })
  t.after(() => rmSync(workRoot, { recursive: true, force: true }))

  let fakeNow = Date.parse('2026-12-06T00:00:00.000Z')
  const db = openDatabase(srcDir)
  const origin = createThread(db, srcDir, { instanceId: 'main', title: 'backup-reconcile' })

  const makeOccWithJob = (sched, occStatus, jobStatus, { startedAt = null, operation = null } = {}) => {
    const msgId = message(db, sched.workThreadId, 'system', 'automation_trigger', 'trigger ' + occStatus)
    const occId = randomUUID()
    const jobId = Number(db.prepare(
      'INSERT INTO chat_jobs(threadId,messageId,status,kind,payload,operation) VALUES(?,?,?,?,?,?)'
    ).run(
      sched.workThreadId, msgId, jobStatus, 'automation_turn',
      JSON.stringify({ scheduleId: sched.id, scheduleRevision: sched.revision, occurrenceId: occId }),
      operation ? JSON.stringify(operation) : null
    ).lastInsertRowid)
    db.prepare(`
      INSERT INTO automation_occurrences(id,scheduleId,triggerKey,plannedAt,startedAt,status,chatJobId,createdAt)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(occId, sched.id, 'k:' + occId, new Date(fakeNow).toISOString(), startedAt, occStatus, jobId, new Date(fakeNow).toISOString())
    return { occId, jobId }
  }

  // 1. Queued (never started) with overlapPolicy='skip'
  const sQueued = createSchedule(db, srcDir, {
    name: 'queued-sched', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'run',
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, overlapPolicy: 'skip'
  }, { nowMs: fakeNow })
  const qItem = makeOccWithJob(sQueued, 'queued', 'queued', { startedAt: null })

  // 2. Running (side effects unknown)
  const sRunning = createSchedule(db, srcDir, {
    name: 'running-sched', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'run',
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, overlapPolicy: 'skip'
  }, { nowMs: fakeNow })
  const rItem = makeOccWithJob(sRunning, 'running', 'working', { startedAt: new Date(fakeNow).toISOString() })

  // 3. Awaiting approval (must NEVER auto-approve)
  const sApproval = createSchedule(db, srcDir, {
    name: 'approval-sched', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'run',
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, overlapPolicy: 'skip'
  }, { nowMs: fakeNow })
  const aItem = makeOccWithJob(sApproval, 'awaiting_approval', 'awaiting_approval', {
    startedAt: new Date(fakeNow).toISOString(),
    operation: { id: 'op-1', tool: 'local_files_write', approved: false }
  })

  // 4a. after_complete idle with future nextRunAt (must NOT be reset)
  const sAfterIdle = createSchedule(db, srcDir, {
    name: 'after-idle', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'run',
    triggerKind: 'interval', triggerConfig: { intervalMs: 120_000, intervalMode: 'after_complete' }
  }, { nowMs: fakeNow })
  const preservedNextRunAt = sAfterIdle.nextRunAt

  // 4b. after_complete with never-started queued occurrence (nextRunAt=NULL -> safe release & re-arm)
  const sAfterQueued = createSchedule(db, srcDir, {
    name: 'after-queued', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'run',
    triggerKind: 'interval', triggerConfig: { intervalMs: 120_000, intervalMode: 'after_complete' }
  }, { nowMs: fakeNow })
  db.prepare('UPDATE automation_schedules SET nextRunAt=NULL WHERE id=?').run(sAfterQueued.id)
  const aqItem = makeOccWithJob(sAfterQueued, 'queued', 'queued', { startedAt: null })

  // 4c. after_complete with running occurrence (nextRunAt=NULL -> uncertain & paused, nextRunAt stays NULL)
  const sAfterRunning = createSchedule(db, srcDir, {
    name: 'after-running', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'run',
    triggerKind: 'interval', triggerConfig: { intervalMs: 120_000, intervalMode: 'after_complete' }
  }, { nowMs: fakeNow })
  db.prepare('UPDATE automation_schedules SET nextRunAt=NULL WHERE id=?').run(sAfterRunning.id)
  const arItem = makeOccWithJob(sAfterRunning, 'running', 'working', { startedAt: new Date(fakeNow).toISOString() })

  db.close()

  // Backup -> Restore -> Start server -> Trigger
  transfer(srcDir, backupDir, false, { includeAccess: false })
  transfer(backupDir, restored1, true)

  const app = startServer({ port: 0, dataDir: restored1, chat: false, clock: () => fakeNow })
  await once(app.server, 'listening')
  t.after(() => app.close())

  // Verify reconciled states
  assert.equal(app.db.prepare('SELECT status FROM automation_occurrences WHERE id=?').get(qItem.occId).status, 'cancelled')
  assert.equal(app.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(qItem.jobId).status, 'cancelled')
  assert.equal(app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(sQueued.id).state, 'active')

  assert.equal(app.db.prepare('SELECT status FROM automation_occurrences WHERE id=?').get(rItem.occId).status, 'uncertain')
  const rSchedRow = app.db.prepare('SELECT state, lastError FROM automation_schedules WHERE id=?').get(sRunning.id)
  assert.equal(rSchedRow.state, 'paused')
  assert.match(String(rSchedRow.lastError), /待核对/)

  assert.equal(app.db.prepare('SELECT status FROM automation_occurrences WHERE id=?').get(aItem.occId).status, 'cancelled')
  const aJobRow = app.db.prepare('SELECT status, operation FROM chat_jobs WHERE id=?').get(aItem.jobId)
  assert.equal(aJobRow.status, 'cancelled')
  assert.equal(aJobRow.operation, null)
  const aSchedRow = app.db.prepare('SELECT state, lastError FROM automation_schedules WHERE id=?').get(sApproval.id)
  assert.equal(aSchedRow.state, 'paused')
  assert.match(String(aSchedRow.lastError), /未自动批准/)

  assert.equal(app.db.prepare('SELECT nextRunAt FROM automation_schedules WHERE id=?').get(sAfterIdle.id).nextRunAt, preservedNextRunAt)
  assert.equal(app.db.prepare('SELECT status FROM automation_occurrences WHERE id=?').get(aqItem.occId).status, 'cancelled')
  const aqSchedRow = app.db.prepare('SELECT state, nextRunAt FROM automation_schedules WHERE id=?').get(sAfterQueued.id)
  assert.equal(aqSchedRow.state, 'active')
  assert.ok(aqSchedRow.nextRunAt, 'after_complete with released unstarted queued slot should be re-armed')

  assert.equal(app.db.prepare('SELECT status FROM automation_occurrences WHERE id=?').get(arItem.occId).status, 'uncertain')
  const arSchedRow = app.db.prepare('SELECT state, nextRunAt FROM automation_schedules WHERE id=?').get(sAfterRunning.id)
  assert.equal(arSchedRow.state, 'paused')
  assert.equal(arSchedRow.nextRunAt, null, 'after_complete with running occurrence must NOT reset nextRunAt')

  // Verify subsequent trigger on sQueued is NO LONGER blocked by orphaned queued slot!
  fakeNow += 65_000
  await app.tickAutomation()
  const newQueuedCount = app.db.prepare("SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=? AND status='queued'").get(sQueued.id).n
  assert.equal(newQueuedCount, 1, 'next occurrence should enqueue normally once orphan slot is cleared')
  // Overlap policy 'skip' is still preserved while the new occurrence is genuinely queued
  fakeNow += 65_000
  await app.tickAutomation()
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=? AND status='skipped'").get(sQueued.id).n, 1)
  // Running/approval schedules were NOT replayed
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(sRunning.id).n, 1)
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(sApproval.id).n, 1)

  // Idempotency: backup restored1 -> restore into restored2 & restart twice; verify no extra occurrences or notifications
  const backup2 = join(workRoot, 'backup-2')
  const occCountBefore = app.db.prepare('SELECT count(*) AS n FROM automation_occurrences').get().n
  const msgCountBefore = app.db.prepare('SELECT count(*) AS n FROM messages').get().n
  await app.close()
  transfer(restored1, backup2, false, { includeAccess: false })
  transfer(backup2, restored2, true)
  const app2 = startServer({ port: 0, dataDir: restored2, chat: false, clock: () => fakeNow })
  await once(app2.server, 'listening')
  t.after(() => app2.close())
  assert.equal(app2.db.prepare('SELECT count(*) AS n FROM automation_occurrences').get().n, occCountBefore)
  assert.equal(app2.db.prepare('SELECT count(*) AS n FROM messages').get().n, msgCountBefore)
  // Second restart on restored2 is also idempotent
  await app2.close()
  const app3 = startServer({ port: 0, dataDir: restored2, chat: false, clock: () => fakeNow })
  await once(app3.server, 'listening')
  try {
    assert.equal(app3.db.prepare('SELECT count(*) AS n FROM automation_occurrences').get().n, occCountBefore)
    assert.equal(app3.db.prepare('SELECT count(*) AS n FROM messages').get().n, msgCountBefore)
  } finally {
    await app3.close()
  }
})

test('04 P1: 停机/在线更新目标数据目录暂停健康验证、首启失败与中断崩溃自动回退旧版及数据一致性', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-audit-04-'))
  const dataDir = join(root, 'data')
  const appDir = join(root, 'app')
  const runtimeDir = join(root, 'runtime')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })
  mkdirSync(runtimeDir, { recursive: true })

  // Copy launcher modules into isolated runtime dir
  copyFileSync(join(repoRoot, 'desktop', 'launcher', 'launcher.cjs'), join(runtimeDir, 'launcher.cjs'))
  copyFileSync(join(repoRoot, 'desktop', 'launcher', 'release-layout.cjs'), join(runtimeDir, 'release-layout.cjs'))
  copyFileSync(join(repoRoot, 'desktop', 'launcher', 'supervisor.cjs'), join(runtimeDir, 'supervisor.cjs'))
  writeFileSync(join(appDir, 'package-lock.json'), JSON.stringify({ packages: {} }))

  const activeLogFile = join(root, 'activation-events.log')
  const launcherPath = join(runtimeDir, 'launcher.cjs')
  const runLauncher = async (...args) => {
    const res = await execFileAsync(process.execPath, [launcherPath, root, ...args], {
      cwd: root, windowsHide: true, timeout: 30_000
    })
    return res.stdout.trim()
  }

  // Helper to install a synthetic release in isolated root
  const installRelease = (name, mode) => {
    const relDir = join(appDir, name)
    mkdirSync(join(relDir, 'scripts'), { recursive: true })
    mkdirSync(join(relDir, 'desktop'), { recursive: true })
    copyFileSync(join(repoRoot, 'desktop', 'installed-client.cjs'), join(relDir, 'desktop', 'installed-client.cjs'))
    const commit = createHash('sha1').update(name).digest('hex')
    writeFileSync(join(relDir, 'source-revision.json'), JSON.stringify({ commit, dirty: false }))

    const hostScript = `
import { createServer } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dataDir = process.env.MAOQIU_DATA
const release = process.env.MAOQIU_RELEASE
const paused = process.env.MAOQIU_START_PAUSED === '1'
const mode = ${JSON.stringify(mode)}
const logFile = ${JSON.stringify(activeLogFile)}
const commit = ${JSON.stringify(commit)}

mkdirSync(dataDir, { recursive: true })
const dbPath = join(dataDir, 'workbench.sqlite')
const hadDb = existsSync(dbPath)
const db = new DatabaseSync(dbPath)
db.exec('CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, body TEXT)')
const existingCount = Number(db.prepare('SELECT count(*) AS n FROM notes').get().n)
const isRealData = hadDb && existingCount > 0

if (mode === 'fail_real_with_bad_migration' && isRealData) {
  // Simulate incompatible migration + crash on real dataDir while empty-DB probe passed!
  db.exec('PRAGMA user_version = 999')
  db.prepare("INSERT OR REPLACE INTO notes(id, body) VALUES('corrupt', 'broken-by-candidate')").run()
  db.close()
  process.exit(2)
}

if (mode === 'slow_validate' && isRealData) {
  await new Promise(r => setTimeout(r, 1500))
}

const token = 'synthetic-owner-token-1234567890'
writeFileSync(join(dataDir, 'access.local.json'), JSON.stringify({ ownerToken: token, nodes: { local: 'synthetic-node-token-1234567890' } }))

let awaitingActivation = paused
if (!paused) {
  appendFileSync(logFile, JSON.stringify({ event: 'active_start', release }) + '\\n')
}

const lockFile = join(dataDir, 'host.lock')
const server = createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html' }).end('<div id="shell">ok</div>')
    return
  }
  if (req.url === '/api/v1/runtime/installed' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      pid: process.pid, release, source: { commit, dirty: false },
      handingOff: awaitingActivation, awaitingActivation, connector: true
    }))
    return
  }
  if (req.url === '/api/v1/runtime/installed' && req.method === 'POST') {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (body.action === 'activate') {
        awaitingActivation = false
        appendFileSync(logFile, JSON.stringify({ event: 'activated', release }) + '\\n')
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ active: true }))
        return
      }
      if (body.action === 'stop' || body.action === 'update') {
        res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ stopping: true }))
        setTimeout(() => {
          try { db.close() } catch {}
          rmSync(lockFile, { force: true })
          server.close(() => process.exit(0))
        }, 20)
        return
      }
      res.writeHead(400).end('{}')
    })
    return
  }
  res.writeHead(404).end('{}')
})

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  writeFileSync(lockFile, JSON.stringify({ host: '127.0.0.1', pid: process.pid, port, startedAt: new Date().toISOString() }))
})
// Safety auto-exit for isolated test hosts so no orphan process outlives a killed parent
setTimeout(() => { try { db.close() } catch {} process.exit(0) }, 20_000).unref()
`
    writeFileSync(join(relDir, 'scripts', 'installed-host.ts'), hostScript)
  }

  installRelease('rel-old', 'good')
  installRelease('rel-bad', 'fail_real_with_bad_migration')
  installRelease('rel-good', 'good')
  installRelease('rel-slow', 'slow_validate')

  writeFileSync(join(root, 'current'), 'rel-old\n')
  const seedDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'))
  seedDb.exec('CREATE TABLE notes(id TEXT PRIMARY KEY, body TEXT)')
  seedDb.prepare("INSERT INTO notes(id, body) VALUES('n1', 'precious-user-data')").run()
  seedDb.close()

  t.after(async () => {
    try { await runLauncher('stop') } catch {}
    await delay(150)
    rmSync(root, { recursive: true, force: true })
  })

  // 1) Offline update to rel-bad: empty-DB probe passes, target dataDir startup fails & mutates DB -> auto rollback!
  await assert.rejects(() => runLauncher('update', 'rel-bad'), /已恢复版本 rel-old/)
  assert.equal(readFileSync(join(root, 'current'), 'utf8').trim(), 'rel-old')
  assert.equal(existsSync(join(root, 'updating.json')), false)
  assert.equal(existsSync(activeLogFile), false, 'paused validation must NOT execute synthetic tasks')
  const checkDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  assert.equal(checkDb.prepare('PRAGMA user_version').get().user_version, 0, 'incompatible migration must be rolled back')
  assert.deepEqual(checkDb.prepare('SELECT id, body FROM notes').all().map(r => ({ id: r.id, body: r.body })), [{ id: 'n1', body: 'precious-user-data' }])
  checkDb.close()

  // 2) Simultaneous update protection: launch slow update, wait until phase='validating' (real dataDir), then launch second update
  const slowChild = spawn(process.execPath, [launcherPath, root, 'update', 'rel-slow'], { cwd: root, windowsHide: true })
  for (let i = 0; i < 120; i++) {
    if (existsSync(join(root, 'updating.json'))) {
      try {
        const u = JSON.parse(readFileSync(join(root, 'updating.json'), 'utf8'))
        if (u.phase === 'validating' && u.candidatePid) break
      } catch {}
    }
    await delay(50)
  }
  assert.equal(existsSync(join(root, 'updating.json')), true)
  await assert.rejects(() => runLauncher('update', 'rel-good'), /另一个更新操作正在进行中/)

  // 3) Crash/interruption recovery: kill slowChild mid-validating -> next launcher background recovers to rel-old & preserves DB!
  slowChild.kill()
  await once(slowChild, 'exit')
  await delay(100)
  await runLauncher('background')
  const stAfterCrash = JSON.parse(await runLauncher('status'))
  assert.equal(stAfterCrash.selectedRelease, 'rel-old')
  assert.equal(stAfterCrash.release, 'rel-old')
  assert.equal(stAfterCrash.running, true)
  assert.equal(existsSync(join(root, 'updating.json')), false)
  const midCheckDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  assert.deepEqual(midCheckDb.prepare('SELECT id, body FROM notes').all().map(r => ({ id: r.id, body: r.body })), [{ id: 'n1', body: 'precious-user-data' }])
  midCheckDb.close()

  // 4) Online update to rel-good: activates ONCE
  await runLauncher('update', 'rel-good')
  const stAfterOnline = JSON.parse(await runLauncher('status'))
  assert.equal(stAfterOnline.selectedRelease, 'rel-good')
  assert.equal(stAfterOnline.release, 'rel-good')
  assert.equal(stAfterOnline.awaitingActivation, false)
  const eventsAfterOnline = readFileSync(activeLogFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(eventsAfterOnline.filter(e => e.release === 'rel-good' && e.event === 'activated').length, 1, 'online update must activate candidate exactly once')

  // A crash after activation must not replace the database from a stale snapshot.
  writeFileSync(join(root, 'updating.json'), JSON.stringify({
    pid: 99999999, previousRelease: 'rel-old', candidate: 'rel-good',
    wasRunning: true, phase: 'activating', hadExistingDb: true, fromDbVersion: 0, toDbVersion: 0
  }))
  await runLauncher('repair-update')
  assert.equal(JSON.parse(await runLauncher('status')).pid, stAfterOnline.pid)
  assert.equal(existsSync(join(root, 'updating.json')), false)

  // 5) Offline update back to rel-old (healthy candidate): validates paused without activating, then commits
  await runLauncher('stop')
  const countBeforeOffline = readFileSync(activeLogFile, 'utf8').trim().split('\n').length
  await runLauncher('update', 'rel-old')
  assert.equal(readFileSync(join(root, 'current'), 'utf8').trim(), 'rel-old')
  const countAfterOffline = readFileSync(activeLogFile, 'utf8').trim().split('\n').length
  assert.equal(countAfterOffline, countBeforeOffline, 'offline update validation must stay paused with zero task executions')

  // 6) Simulate interrupted crash during 'committing' phase with mutated DB & flipped current -> recovers to rel-old + original DB!
  const backupDir = join(root, 'update-rollback-sim')
  mkdirSync(backupDir, { recursive: true })
  const backupDbPath = join(backupDir, 'workbench.sqlite')
  copyFileSync(join(dataDir, 'workbench.sqlite'), backupDbPath)
  const mutDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'))
  mutDb.exec('PRAGMA user_version = 777')
  mutDb.prepare("INSERT INTO notes(id, body) VALUES('bad', 'uncommitted')").run()
  mutDb.close()
  writeFileSync(join(root, 'current'), 'rel-bad\n')
  writeFileSync(join(root, 'updating.json'), '{')
  await assert.rejects(runLauncher('background'), /更新记录/)
  assert.equal(existsSync(join(root, 'updating.json')), true)
  writeFileSync(join(root, 'updating.json'), JSON.stringify({
    pid: 99999999, release: 'rel-old', previousRelease: 'rel-old', candidate: 'rel-bad',
    wasRunning: false, phase: 'committing', hadExistingDb: true, dbBackupDir: backupDir, dbBackupPath: backupDbPath
  }))
  await runLauncher('background')
  const stRecovered = JSON.parse(await runLauncher('status'))
  assert.equal(stRecovered.selectedRelease, 'rel-old')
  assert.equal(stRecovered.release, 'rel-old')
  assert.equal(existsSync(join(root, 'updating.json')), false)
  const finalDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  assert.equal(finalDb.prepare('PRAGMA user_version').get().user_version, 0)
  assert.deepEqual(finalDb.prepare('SELECT id, body FROM notes').all().map(r => ({ id: r.id, body: r.body })), [{ id: 'n1', body: 'precious-user-data' }])
  finalDb.close()
})

test('05 P1: 长时间离线补跑窗口正确性（固定间隔/Cron/三天超500次/非整分钟/时区DST/after_complete）', () => {
  const startIso = '2026-06-01T00:00:00.000Z'
  // 3 days + 35 seconds offline -> 4321 due points (> 500!), non-whole-minute recovery
  const after3DaysMs = Date.parse('2026-06-04T00:00:35.000Z')

  // 1) Fixed 1-minute interval
  const intCoalesce = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, timezone: 'UTC',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'coalesce', maxCatchUp: 3
  })
  assert.deepEqual(intCoalesce.plannedTimes, ['2026-06-04T00:00:00.000Z'])
  assert.equal(intCoalesce.nextRunAt, '2026-06-04T00:01:00.000Z')

  const intCatchUp = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, timezone: 'UTC',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'catch_up', maxCatchUp: 3
  })
  assert.deepEqual(intCatchUp.plannedTimes, [
    '2026-06-03T23:58:00.000Z',
    '2026-06-03T23:59:00.000Z',
    '2026-06-04T00:00:00.000Z'
  ])
  assert.equal(intCatchUp.nextRunAt, '2026-06-04T00:01:00.000Z')

  const intSkip = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }, timezone: 'UTC',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'skip', maxCatchUp: 3
  })
  assert.deepEqual(intSkip.plannedTimes, [])
  assert.equal(intSkip.nextRunAt, '2026-06-04T00:01:00.000Z')

  // 2) Every-minute Cron over 3 days + 35s
  const cronCoalesce = advanceScheduleTimes({
    triggerKind: 'cron', triggerConfig: { cron: '* * * * *' }, timezone: 'Asia/Shanghai',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'coalesce', maxCatchUp: 3
  })
  assert.deepEqual(cronCoalesce.plannedTimes, ['2026-06-04T00:00:00.000Z'])
  assert.equal(cronCoalesce.nextRunAt, '2026-06-04T00:01:00.000Z')

  const cronCatchUp = advanceScheduleTimes({
    triggerKind: 'cron', triggerConfig: { cron: '* * * * *' }, timezone: 'Asia/Shanghai',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'catch_up', maxCatchUp: 4
  })
  assert.deepEqual(cronCatchUp.plannedTimes, [
    '2026-06-03T23:57:00.000Z',
    '2026-06-03T23:58:00.000Z',
    '2026-06-03T23:59:00.000Z',
    '2026-06-04T00:00:00.000Z'
  ])
  assert.equal(cronCatchUp.nextRunAt, '2026-06-04T00:01:00.000Z')

  const cronSkip = advanceScheduleTimes({
    triggerKind: 'cron', triggerConfig: { cron: '* * * * *' }, timezone: 'Asia/Shanghai',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'skip', maxCatchUp: 4
  })
  assert.deepEqual(cronSkip.plannedTimes, [])
  assert.equal(cronSkip.nextRunAt, '2026-06-04T00:01:00.000Z')

  // 3) DST spring-forward (America/New_York 2026-03-08 02:30 -> 03:00 EDT = 07:00Z)
  const springRes = advanceScheduleTimes({
    triggerKind: 'cron', triggerConfig: { cron: '30 2 * * *' }, timezone: 'America/New_York',
    currentNextRunAt: '2026-03-01T07:30:00.000Z',
    nowMs: Date.parse('2026-03-10T12:00:00.000Z'),
    misfirePolicy: 'catch_up', maxCatchUp: 3
  })
  assert.deepEqual(springRes.plannedTimes, [
    '2026-03-08T07:00:00.000Z', // 02:30 gap -> 03:00 EDT
    '2026-03-09T06:30:00.000Z', // 02:30 EDT
    '2026-03-10T06:30:00.000Z'  // 02:30 EDT
  ])
  assert.equal(springRes.nextRunAt, '2026-03-11T06:30:00.000Z')

  // 4) DST fall-back fold (America/New_York 2026-11-01 01:30 occurs once at first occurrence 05:30Z)
  const foldRes = advanceScheduleTimes({
    triggerKind: 'cron', triggerConfig: { cron: '30 1 * * *' }, timezone: 'America/New_York',
    currentNextRunAt: '2026-10-30T05:30:00.000Z',
    nowMs: Date.parse('2026-11-01T06:45:00.000Z'), // after second 01:30 EST
    misfirePolicy: 'catch_up', maxCatchUp: 3
  })
  assert.deepEqual(foldRes.plannedTimes, [
    '2026-10-30T05:30:00.000Z',
    '2026-10-31T05:30:00.000Z',
    '2026-11-01T05:30:00.000Z' // fired ONCE on first occurrence
  ])
  assert.equal(foldRes.nextRunAt, '2026-11-02T06:30:00.000Z')
  assert.equal(zonedParts(nextCronTime('30 1 * * *', 'America/New_York', Date.parse('2026-11-01T06:45:00.000Z')).utcMs, 'America/New_York').day, 2)

  // 5) after_complete preserves single fire + null nextRunAt
  const afterComplete = advanceScheduleTimes({
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000, intervalMode: 'after_complete' }, timezone: 'UTC',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'catch_up', maxCatchUp: 5
  })
  assert.deepEqual(afterComplete.plannedTimes, [startIso])
  assert.equal(afterComplete.nextRunAt, null)

  // 6) Impossible/invalid cron rejects explicitly instead of returning stale window
  assert.throws(() => advanceScheduleTimes({
    triggerKind: 'cron', triggerConfig: { cron: '0 0 31 2 *' }, timezone: 'UTC',
    currentNextRunAt: startIso, nowMs: after3DaysMs, misfirePolicy: 'coalesce', maxCatchUp: 1
  }))
})

test('06 P1: 持续目标等待超时扫描无饥饿（第 21 条及时暂停）、支持多批推进且重复扫描不重复通知', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-audit-06-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const origin = createThread(db, dir, { instanceId: 'main', title: 'goal-fairness' })
  const baseMs = Date.parse('2026-12-06T00:00:00.000Z')
  let fakeNow = baseMs + 600_000 // +10 minutes

  // Create 20 UNEXPIRED waiting goals (maxWaitMs = 24h)
  const unexpiredIds = []
  for (let i = 0; i < 20; i++) {
    const g = createGoal(db, dir, {
      title: `未到期目标-${i}`, goalText: '等待中', originThreadId: origin.id,
      budgetConfig: { maxWaitMs: 24 * 60 * 60_000 }
    })
    db.prepare("UPDATE goals SET status='waiting_dependency', waitingDependency=?, updatedAt=? WHERE id=?").run(
      JSON.stringify({ kind: 'task', since: new Date(fakeNow - 60_000).toISOString() }),
      new Date(fakeNow - 60_000).toISOString(),
      g.id
    )
    unexpiredIds.push(g.id)
  }

  // Create 25 EXPIRED waiting goals (indices 21..45) with staggered expiry times
  const expiredIds = []
  for (let i = 0; i < 25; i++) {
    const g = createGoal(db, dir, {
      title: `已到期目标-${i}`, goalText: '超时等待', originThreadId: origin.id,
      budgetConfig: { maxWaitMs: 120_000 }, // 2 min
      notifyPolicy: 'on_error'
    })
    const sinceIso = new Date(baseMs + i * 1000).toISOString() // all expired > 7 min ago
    db.prepare("UPDATE goals SET status=?, waitingDependency=?, updatedAt=? WHERE id=?").run(
      i % 2 === 0 ? 'waiting_dependency' : 'waiting_approval',
      JSON.stringify({ kind: 'approval', since: sinceIso }),
      sinceIso,
      g.id
    )
    expiredIds.push(g.id)
  }

  const worker = goalWorker(db, dir, { clock: () => fakeNow })

  // Tick 1: first 20 expired goals (including #21!) must be paused immediately, zero starvation!
  worker.tick()
  const pausedAfterTick1 = expiredIds.filter(id => db.prepare('SELECT status FROM goals WHERE id=?').get(id).status === 'paused')
  assert.equal(pausedAfterTick1.length, 20, 'tick 1 should pause batch limit of 20 earliest-expired goals')
  assert.equal(db.prepare('SELECT status FROM goals WHERE id=?').get(expiredIds[0]).status, 'paused', '21st goal must not be starved')
  assert.ok(unexpiredIds.every(id => db.prepare('SELECT status FROM goals WHERE id=?').get(id).status === 'waiting_dependency'))

  // Tick 2: remaining 5 expired goals are paused
  worker.tick()
  assert.ok(expiredIds.every(id => db.prepare('SELECT status FROM goals WHERE id=?').get(id).status === 'paused'))
  assert.ok(unexpiredIds.every(id => db.prepare('SELECT status FROM goals WHERE id=?').get(id).status === 'waiting_dependency'))
  const noticesAfter2 = db.prepare("SELECT count(*) AS n FROM messages WHERE threadId=? AND kind='goal_update'").get(origin.id).n
  assert.equal(noticesAfter2, 25)

  // Tick 3 & 4: repeated scans produce ZERO duplicate notifications
  worker.tick()
  worker.tick()
  const noticesAfter4 = db.prepare("SELECT count(*) AS n FROM messages WHERE threadId=? AND kind='goal_update'").get(origin.id).n
  assert.equal(noticesAfter4, 25, 'repeated scans must not emit duplicate timeout notices')
})

test('07 P2: 视觉能力探测防假阳性（盲答/枚举/复述均拒、真读图通过、旧探针证据降级待重测且不发真实请求）', async t => {
  // 1) Reproducible seed & non-leaking PNG synthesis
  const c1 = selectVisionProbeCases('seed-alpha')
  const c2 = selectVisionProbeCases('seed-alpha')
  const c3 = selectVisionProbeCases('seed-beta')
  assert.deepEqual(c1, c2)
  assert.notEqual(c1[0].left, c1[0].right)
  assert.notEqual(c1[1].left, c1[1].right)
  assert.notEqual(c1[0].left, c1[1].left)
  assert.notEqual(c1[0].right, c1[1].right)
  assert.notDeepEqual(c1, c3)
  assert.deepEqual(decodeSplitPng(renderSplitColorPngBase64(c1[0].left, c1[0].right)), c1[0])
  assert.equal(parseVisionProbeReply('BLUE GREEN RED YELLOW'), null)
  assert.equal(parseVisionProbeReply('{"left":"RED","right":"BLUE","extra":1}'), null)
  assert.deepEqual(parseVisionProbeReply('```json\n{"left":"red","right":"yellow"}\n```'), { left: 'RED', right: 'YELLOW' })

  // 2) Mock provider server testing blind, enum, echo, error, and real pixel-inspecting responses
  let mode = 'fixed_json'
  let serverHits = 0
  const seenPrompts = []
  const srv = createServer((req, res) => {
    serverHits++
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const sys = String(body.messages?.[0]?.content ?? '')
      const userParts = Array.isArray(body.messages?.at(-1)?.content) ? body.messages.at(-1).content : []
      const imgPart = userParts.find(p => p.type === 'image_url')
      seenPrompts.push({ sys, userText: userParts.find(p => p.type === 'text')?.text ?? '' })

      if (mode === 'unsupported_error') {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'images not supported' } }))
        return
      }
      let content = ''
      if (mode === 'fixed_red') content = 'RED'
      else if (mode === 'fixed_json') content = JSON.stringify({ left: c1[0].left, right: c1[0].right }) // right on round 1, MUST fail round 2!
      else if (mode === 'enumerate_all') content = 'The image has BLUE, GREEN, RED, YELLOW colors.'
      else if (mode === 'echo_prompt') content = sys + ' sample-1.png'
      else if (mode === 'real_vision') content = JSON.stringify(decodeSplitPng(imgPart.image_url.url))
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content } }]
      }))
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => new Promise(r => { srv.closeAllConnections(); srv.close(r) }))

  const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`
  const model = {
    id: 'm-vis', name: 'Vision Test', protocol: 'openai-compatible',
    baseUrl, model: 'vis-mock', allowLanHttp: true,
    temperature: 0, maxTokens: 256, timeoutMs: 10_000,
    structured: false, tools: false, vision: true, stream: false,
    shareProject: false, sharePersonal: false, shareAttachments: true
  }

  for (const badMode of ['fixed_red', 'fixed_json', 'enumerate_all', 'echo_prompt']) {
    mode = badMode
    const r = await probeCapability({ model }, 'vision', undefined, undefined, { seed: 'seed-alpha' })
    assert.equal(r.ok, false, `blind provider (${badMode}) must NOT pass vision probe`)
    assert.equal(r.status, 'fail')
  }

  mode = 'unsupported_error'
  await assert.rejects(() => probeCapability({ model }, 'vision', undefined, undefined, { seed: 'seed-alpha' }))

  mode = 'real_vision'
  const passRes = await probeCapability({ model }, 'vision', undefined, undefined, { seed: 'seed-alpha' })
  assert.equal(passRes.ok, true)
  assert.equal(passRes.status, 'pass')
  assert.equal(passRes.evidence.probeVersion, 2)
  // Prompts must not leak 'red-square' or hint a single answer
  for (const p of seenPrompts) {
    assert.ok(!/red-square/i.test(p.sys + p.userText))
    assert.ok(!/Reply with RED/i.test(p.sys + p.userText))
  }

  // 3) Legacy vision evidence downgrade: marked stale/unknown/ok=false, preserves manual vision=true, ZERO network calls!
  const cfgDir = mkdtempSync(join(tmpdir(), 'maoqiu-audit-07-'))
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }))
  const saved = updateModelSettings(cfgDir, {
    action: 'save', name: 'Legacy Vision Model', protocol: 'openai-compatible',
    baseUrl, model: 'vis-legacy', allowLanHttp: true, vision: true, shareAttachments: true
  })
  const savedModel = saved.models.find(m => m.name === 'Legacy Vision Model')
  const fp = modelConfigFingerprint({ ...savedModel, secretHeaderNames: [] })
  const cfgPath = join(cfgDir, 'chat-models.json')
  const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  rawCfg.models[0].probeResults = {
    vision: {
      capability: 'vision', status: 'pass', ok: true,
      testedAt: '2026-11-01T00:00:00.000Z', model: 'vis-legacy',
      configFingerprint: fp, detail: '已验证图片识别（正确识别红色测试图）'
    }
  }
  writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2))

  const hitsBeforeRead = serverHits
  const view = modelSettings(cfgDir)
  const listed = view.models.find(m => m.id === savedModel.id)
  assert.equal(serverHits, hitsBeforeRead, 'reading legacy vision evidence must NOT trigger network calls')
  assert.equal(listed.vision, true, 'user manual vision toggle must be preserved')
  assert.equal(listed.probeResults.vision.stale, true)
  assert.equal(listed.probeResults.vision.ok, false)
  assert.equal(listed.probeResults.vision.status, 'unknown')
  assert.match(String(listed.probeResults.vision.staleReason), /旧版视觉探针/)
})

test('08 P2: 区分空间分享导出与完整附件灾难恢复，验证授权隔离、附件哈希/引用校验与凭据排除', async t => {
  const workRoot = mkdtempSync(join(tmpdir(), 'maoqiu-audit-08-'))
  const srcDir = join(workRoot, 'src')
  const backupDir = join(workRoot, 'backup')
  const restoredDir = join(workRoot, 'restored')
  mkdirSync(srcDir, { recursive: true })
  t.after(() => rmSync(workRoot, { recursive: true, force: true }))

  const db = openDatabase(srcDir)
  const projA = homeApi(db, { method: 'POST', path: '/projects', body: { name: '项目A' }, dataDir: srcDir, principal: owner })
  const projB = homeApi(db, { method: 'POST', path: '/projects', body: { name: '项目B' }, dataDir: srcDir, principal: owner })

  const payloadBytes = Buffer.from('synthetic-deliverable-binary-content-v1', 'utf8')
  const expectedSha = createHash('sha256').update(payloadBytes).digest('hex')
  const att = homeApi(db, {
    method: 'POST', path: '/attachments',
    body: { name: 'report.txt', mime: 'text/plain', data: payloadBytes.toString('base64'), projectIds: [projA.id] },
    dataDir: srcDir, principal: owner
  })
  const subA = homeApi(db, {
    method: 'POST', path: '/submissions',
    body: {
      projectIds: [projA.id],
      source: { title: '原始报告', text: '来源摘要', author: 'owner', platform: 'local', projectIds: [projA.id], attachmentIds: [att.id] }
    },
    dataDir: srcDir, principal: owner
  })
  const srcRec = subA.source
  // Personal secret note that must not appear in project A bot export
  homeApi(db, {
    method: 'POST', path: '/submissions',
    body: {
      projectIds: [],
      source: { title: '个人隐私', text: 'private-personal-only', author: 'owner', platform: 'local', projectIds: [] }
    },
    dataDir: srcDir, principal: owner
  })

  // 1) Space share export explicitly declares index-only (no attachment blobs, not DR-capable) & respects ACL
  const expOwnerA = exportHomeArchive(db, srcDir, owner, { projectId: projA.id })
  assert.equal(expOwnerA.format, 'maoqiu-home-export')
  assert.equal(expOwnerA.exportKind, 'space_share_index')
  assert.equal(expOwnerA.includesAttachmentBlobs, false)
  assert.equal(expOwnerA.disasterRecoveryCapable, false)
  assert.match(expOwnerA.notice, /不含附件本体/)
  assert.equal(expOwnerA.attachments.length, 1)
  assert.equal(expOwnerA.attachments[0].id, att.id)
  assert.equal(expOwnerA.attachments[0].sha256, expectedSha)
  assert.equal(expOwnerA.attachments[0].blobIncluded, false)
  assert.equal(expOwnerA.sources.some(s => s.id === srcRec.id && s.attachmentIds.includes(att.id)), true)

  // Authorized project A bot principal can read project A export, cannot read project B or personal
  const botPrincipalA = { id: 'bot-a', owner: false, projects: [projA.id] }
  const expBotA = exportHomeArchive(db, srcDir, botPrincipalA, { projectId: projA.id })
  assert.equal(expBotA.sources.length, 1)
  assert.equal(expBotA.sources[0].id, srcRec.id)
  assert.ok(!JSON.stringify(expBotA).includes('private-personal-only'))
  assert.throws(() => exportHomeArchive(db, srcDir, botPrincipalA, { projectId: projB.id }), err => err.status === 403)
  assert.throws(() => exportHomeArchive(db, srcDir, botPrincipalA, { scope: 'personal' }), err => err.status === 403)

  db.close()

  // Seed synthetic credential files in srcDir (must ALL be excluded from backup & restore)
  writeFileSync(join(srcDir, 'chat-model-keys.json'), JSON.stringify({ fake: 'secret-chat-key' }))
  writeFileSync(join(srcDir, 'agent-model-keys.json'), JSON.stringify({ fake: 'secret-agent-key' }))
  writeFileSync(join(srcDir, 'login-ticket.local.json'), JSON.stringify({ ticket: 'secret-ticket' }))
  writeFileSync(join(srcDir, '.env'), 'FAKE_SECRET=1\n')
  writeFileSync(join(srcDir, 'access.local.json'), JSON.stringify({ ownerToken: 'synthetic-owner-token-1234567890', nodes: {} }))

  // 2) Disaster recovery backup -> restore into blank directory
  transfer(srcDir, backupDir, false, { includeAccess: false })
  const manifest = JSON.parse(readFileSync(join(backupDir, 'backup.json'), 'utf8'))
  assert.equal(manifest.includesAttachmentBlobs, true)
  assert.equal(manifest.disasterRecoveryCapable, true)
  assert.equal(manifest.attachmentHashes[att.id], expectedSha)
  for (const forbidden of ['chat-model-keys.json', 'agent-model-keys.json', 'login-ticket.local.json', '.env', 'access.local.json']) {
    assert.equal(existsSync(join(backupDir, forbidden)), false, `backup must exclude ${forbidden}`)
    assert.ok(manifest.excludedSecretFiles.includes(forbidden), `manifest should report excluded ${forbidden}`)
  }

  transfer(backupDir, restoredDir, true)
  for (const forbidden of ['chat-model-keys.json', 'agent-model-keys.json', 'login-ticket.local.json', '.env', 'access.local.json']) {
    assert.equal(existsSync(join(restoredDir, forbidden)), false, `restored dir must exclude ${forbidden}`)
  }
  const restoredBlob = readFileSync(join(restoredDir, 'attachments', att.id))
  assert.deepEqual(restoredBlob, payloadBytes)
  assert.equal(createHash('sha256').update(restoredBlob).digest('hex'), expectedSha)
  const restoredDb = openDatabase(restoredDir)
  const restoredSrc = restoredDb.prepare('SELECT attachment_ids FROM sources WHERE id=?').get(srcRec.id)
  assert.deepEqual(JSON.parse(restoredSrc.attachment_ids), [att.id])
  restoredDb.close()

  // 3) Missing attachment file -> restore explicitly fails
  const missingBackup = join(workRoot, 'backup-missing-att')
  transfer(srcDir, missingBackup, false, { includeAccess: false })
  rmSync(join(missingBackup, 'attachments', att.id))
  assert.throws(() => transfer(missingBackup, join(workRoot, 'restored-missing'), true), /缺少附件本体文件/)

  // 4) Corrupted attachment content (same length, wrong bytes) -> restore explicitly fails on hash mismatch
  const corruptBackup = join(workRoot, 'backup-corrupt-att')
  transfer(srcDir, corruptBackup, false, { includeAccess: false })
  writeFileSync(join(corruptBackup, 'attachments', att.id), Buffer.from('X'.repeat(payloadBytes.length), 'utf8'))
  assert.throws(() => transfer(corruptBackup, join(workRoot, 'restored-corrupt'), true), /附件内容不符/)

  // 5) Dangling source attachment reference -> restore explicitly fails
  const danglingBackup = join(workRoot, 'backup-dangling-ref')
  transfer(srcDir, danglingBackup, false, { includeAccess: false })
  const badDb = new DatabaseSync(join(danglingBackup, 'workbench.sqlite'))
  badDb.prepare('UPDATE sources SET attachment_ids=? WHERE id=?').run(JSON.stringify([att.id, 'missing_att_id']), srcRec.id)
  badDb.close()
  // Update dbSha256 so we specifically exercise the attachment reference integrity check
  const danglingManifestPath = join(danglingBackup, 'backup.json')
  const dm = JSON.parse(readFileSync(danglingManifestPath, 'utf8'))
  dm.dbSha256 = createHash('sha256').update(readFileSync(join(danglingBackup, 'workbench.sqlite'))).digest('hex')
  writeFileSync(danglingManifestPath, JSON.stringify(dm, null, 2))
  assert.throws(() => transfer(danglingBackup, join(workRoot, 'restored-dangling'), true), /引用了缺失的附件/)

  assert.equal(readdirSync(restoredDir).includes('attachments'), true)
})
