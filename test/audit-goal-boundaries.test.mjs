import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openDatabase, owner } from '../server/db/index.ts'
import { createThread, message } from '../server/tasks/index.ts'
import { createGoal, goalWorker } from '../server/goals/index.ts'
import { verifyGoalEvidence, evidenceCoversCriteria } from '../server/goals/evidence.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { toolCall } from '../server/chat/tools.ts'
import { homeApi } from '../server/home/index.ts'
import { routingBots } from '../server/tasks/bots.ts'
import { resetChatContext } from '../server/home/visibility.ts'

async function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-goal-boundary-'))
  const db = openDatabase(dir)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, db }
}

function createProject(db, dir, name) {
  return homeApi(db, { method: 'POST', path: '/projects', body: { name }, dataDir: dir,
    principal: owner, query: new URLSearchParams() })
}

function addBot(db, id, name) {
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId)
    VALUES(?,'local',?,'test','/tmp', '[]',?,1,'{}','default')`).run(id, name, new Date().toISOString())
}

function makeGoal(db, dir, { title = 'boundary fixture', goalText = 'boundary fixture', criteria = [], projectId = null } = {}) {
  const origin = createThread(db, dir, { instanceId: 'main', projectId, title: 'goal origin' })
  const goal = createGoal(db, dir, { title, goalText, originThreadId: origin.id, projectId,
    acceptanceCriteria: criteria, startImmediately: false })
  db.prepare("UPDATE goals SET status='ready' WHERE id=?").run(goal.id)
  return { origin, goal }
}

async function executeGoal(db, dir, goalWorkerInstance, goal, provider, plugins) {
  const wake = goalWorkerInstance.wakeGoal(goal.id, 'audit:manual:' + goal.id, 'manual')
  assert.ok(wake)
  const worker = systemTurnWorker(db, dir, {
    providerOverride: provider,
    plugins,
    clock: () => Date.now(),
    onGoalOutcome: (...args) => goalWorkerInstance.applyGoalTurnOutcome(...args)
  })
  await worker.tick()
  return wake
}

test('个人目标在显式跨项目路由和白名单外 Bot 上均保持硬授权边界', async t => {
  const { db, dir } = await database(t)
  const project = createProject(db, dir, 'forbidden route project')
  addBot(db, 'allowed-a', 'Allowed A')
  addBot(db, 'forbidden-b', 'Forbidden B')
  addBot(db, 'disabled-c', 'Disabled C')
  db.prepare(`INSERT INTO bot_settings(instanceId,displayName,description,enabled,allowDirect,allowDelegate,updatedAt)
    VALUES('disabled-c','Disabled C','',0,1,1,?)`).run(new Date().toISOString())
  db.prepare('INSERT INTO project_workspaces(projectId,instanceId,allowAgentAccess) VALUES(?,?,1)')
    .run(project.id, 'forbidden-b')
  db.prepare('INSERT INTO project_workspaces(projectId,instanceId,allowAgentAccess) VALUES(?,?,1)')
    .run(project.id, 'disabled-c')
  const { goal } = makeGoal(db, dir, { title: 'personal goal', projectId: null })
  const core = {
    db, dir, thread: { id: goal.workThreadId, instanceId: 'main', projectId: null },
    current: { id: 'synthetic-current', text: 'continue the personal goal' },
    allowedInstances: [{ id: 'allowed-a' }], backgroundProjectId: null,
    backgroundAllowedInstanceIds: new Set(['allowed-a']), materials: [], attachmentIds: [],
    signal: new AbortController().signal, actor: 'user'
  }
  assert.throws(() => toolCall(core, 'task_delegate', JSON.stringify({
    instanceId: 'forbidden-b', goal: 'try routing through another project', projectId: project.id
  })), error => error.status === 403)
  const inScopeCall = toolCall(core, 'task_delegate', JSON.stringify({ instanceId: 'forbidden-b', goal: 'out of allowlist' }))
  assert.throws(() => inScopeCall.execute(), error => error.status === 403)
  assert.equal(routingBots(db, null, dir).some(bot => bot.id === 'disabled-c'), false)
  assert.equal(routingBots(db, project.id, dir).some(bot => bot.id === 'disabled-c'), false)
  const disabledCore = { ...core, allowedInstances: [{ id: 'disabled-c' }], backgroundAllowedInstanceIds: new Set(['disabled-c']) }
  const forcedDisabledCall = toolCall(disabledCore, 'task_delegate', JSON.stringify({ instanceId: 'disabled-c', goal: 'disabled bot must remain denied' }))
  assert.throws(() => forcedDisabledCall.execute(), error => error.status === 409 && /停用/.test(error.message))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0)
})

test('后台目标在真实上下文重置后不会把重置前历史发送给模型', async t => {
  const { db, dir } = await database(t)
  const captured = []
  const { goal } = makeGoal(db, dir)
  message(db, goal.workThreadId, 'assistant', 'message', 'UNIQUE_PRE_RESET_GOAL_HISTORY_MARKER')
  resetChatContext(db, null)
  const goals = goalWorker(db, dir)
  await executeGoal(db, dir, goals, goal, {
    name: 'context reset fixture',
    async generate(prompt) {
      captured.push(prompt)
      return { action: 'reply', text: 'new context only' }
    }
  })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].includes('UNIQUE_PRE_RESET_GOAL_HISTORY_MARKER'), false)
  assert.equal(db.prepare('SELECT status FROM chat_jobs WHERE kind=\'goal_turn\'').get().status, 'done')
})

test('目标上下文在模型调用期间重置后不会执行模型返回的委派', async t => {
  const { db, dir } = await database(t)
  const { goal } = makeGoal(db, dir)
  const goals = goalWorker(db, dir)
  const wake = goals.wakeGoal(goal.id, 'audit:inflight:' + goal.id, 'manual')
  assert.ok(wake)
  let start
  let finish
  const started = new Promise(resolve => { start = resolve })
  const released = new Promise(resolve => { finish = resolve })
  const worker = systemTurnWorker(db, dir, {
    providerOverride: {
      name: 'inflight reset fixture',
      async generate(prompt) {
        start(prompt)
        await released
        return { action: 'tool', tool: 'task_delegate', arguments: JSON.stringify({
          instanceId: 'allowed-after-reset', goal: 'must not dispatch after reset'
        }) }
      }
    },
    onGoalOutcome: (...args) => goals.applyGoalTurnOutcome(...args)
  })
  const ticking = worker.tick()
  await started
  resetChatContext(db, null)
  finish()
  await ticking
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0)
  assert.equal(db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(wake.chatJobId).status, 'failed')
})

test('目标验收拒绝不存在的引用、伪造摘要、未完成任务和非零测试退出码', async t => {
  const { db, dir } = await database(t)
  const { goal } = makeGoal(db, dir, { criteria: ['unit tests pass', 'deliverable readable'] })
  const fabricated = verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass; deliverable readable',
    evidenceKind: 'test_exit', refId: 'nonexistent-test-receipt', exitCode: 0, verifiedAt: new Date().toISOString() }])
  assert.equal(fabricated.verified.length, 0)
  assert.equal(fabricated.unverified.length, 1)
  assert.equal(evidenceCoversCriteria(goal.acceptanceCriteria, fabricated.verified, fabricated.details), false)

  const taskId = 'unfinished-task-for-goal-evidence'
  const runId = 'unfinished-run-for-goal-evidence'
  db.prepare(`INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
    VALUES(?,?,?,'main',NULL,'fixture',?,'queued',?)`).run(taskId, goal.originThreadId, goal.workThreadId,
      JSON.stringify({ goalId: goal.id, doneWhen: goal.acceptanceCriteria }), new Date().toISOString())
  db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
    VALUES(?,?,?,'main','running',?)`).run(runId, goal.workThreadId, taskId, new Date().toISOString())
  const unfinished = verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass', evidenceKind: 'task_receipt',
    refId: taskId, verifiedAt: new Date().toISOString() }])
  assert.equal(unfinished.verified.length, 0)

  const artifactId = message(db, goal.workThreadId, 'work_bot', 'artifact', 'test output', { runId, exitCode: 1 })
  const nonzero = verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass', evidenceKind: 'test_exit',
    refId: artifactId, exitCode: 0, verifiedAt: new Date().toISOString() }])
  assert.equal(nonzero.verified.length, 0)
  assert.equal(evidenceCoversCriteria(goal.acceptanceCriteria, nonzero.verified, nonzero.details), false)

  db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId)
  db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(taskId)
  const successfulArtifactId = message(db, goal.workThreadId, 'work_bot', 'artifact', 'test output', { runId, exitCode: 0 })
  const successfulTest = verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass', evidenceKind: 'test_exit',
    refId: successfulArtifactId, verifiedAt: new Date().toISOString() }])
  assert.equal(successfulTest.verified.length, 1)
  assert.equal(evidenceCoversCriteria(['unit tests pass', 'integration tests pass'], successfulTest.verified, successfulTest.details), false,
    'one successful test receipt cannot verify two distinct natural-language requirements')
  assert.equal(evidenceCoversCriteria([], [], []), false, 'an empty checklist does not turn an absent receipt into evidence')
  message(db, goal.workThreadId, 'user', 'review', 'Owner verified the deliverable', {
    runId,
    checks: [{ criterion: 'deliverable readable', met: true, evidence: 'Owner inspected the real deliverable.' }]
  }, [], taskId)
  const candidates = [
    { summary: 'model text is ignored', evidenceKind: 'test_exit', refId: successfulArtifactId,
      exitCode: 99, verifiedAt: new Date().toISOString() },
    { summary: 'delivery check', evidenceKind: 'delivery_check', refId: taskId, verifiedAt: new Date().toISOString() }
  ]
  const partial = verifyGoalEvidence(db, dir, goal, candidates)
  assert.equal(evidenceCoversCriteria(goal.acceptanceCriteria, partial.verified, partial.details), false,
    'review of the file requirement leaves the separate test requirement unverified')
  message(db, goal.workThreadId, 'user', 'review', 'Owner verified both requirements', {
    runId,
    checks: goal.acceptanceCriteria.map(criterion => ({ criterion, met: true, evidence: 'Owner checked this requirement against the real output.' }))
  }, [], taskId)
  const accepted = verifyGoalEvidence(db, dir, goal, candidates)
  assert.equal(accepted.verified.length, 2)
  assert.equal(evidenceCoversCriteria(goal.acceptanceCriteria, accepted.verified, accepted.details), true)
})

test('模型自报完成和伪造验收摘要不会完成持续目标', async t => {
  const { db, dir } = await database(t)
  const { goal } = makeGoal(db, dir, { criteria: ['real tests passed'] })
  const goals = goalWorker(db, dir)
  await executeGoal(db, dir, goals, goal, {
    name: 'fabricated evidence fixture',
    async generate() {
      return { action: 'propose_complete', text: 'all done', evidence: [{
        summary: 'real tests passed', evidenceKind: 'test_exit', refId: 'missing-test-run', exitCode: 0
      }] }
    }
  })
  const saved = db.prepare('SELECT status,pauseReason,evidenceRefs FROM goals WHERE id=?').get(goal.id)
  assert.notEqual(saved.status, 'completed')
  assert.equal(saved.status, 'blocked')
  assert.match(saved.pauseReason, /证据|验收/)
  assert.equal(JSON.parse(saved.evidenceRefs).length, 0)
})

test('真实单项测试回执不会让含多个自然语言验收条件的目标完成', async t => {
  const { db, dir } = await database(t)
  const { goal } = makeGoal(db, dir, { criteria: ['unit tests pass', 'integration tests pass'] })
  const taskId = 'unit-only-task', runId = 'unit-only-run'
  db.prepare(`INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
    VALUES(?,?,?,'main',NULL,'run unit suite',?,'completed',?)`).run(taskId, goal.originThreadId, goal.workThreadId,
      JSON.stringify({ goalId: goal.id, doneWhen: ['unit tests pass'] }), new Date().toISOString())
  db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
    VALUES(?,?,?,'main','completed',?)`).run(runId, goal.workThreadId, taskId, new Date().toISOString())
  const artifact = message(db, goal.workThreadId, 'work_bot', 'artifact', 'unit suite passed', { runId, exitCode: 0 })
  db.prepare('UPDATE goals SET evidenceRefs=? WHERE id=?').run(JSON.stringify([
    { summary: 'unit suite passed', evidenceKind: 'test_exit', refId: artifact, verifiedAt: new Date().toISOString() }
  ]), goal.id)
  const goals = goalWorker(db, dir)
  await executeGoal(db, dir, goals, goal, {
    name: 'partial criteria fixture',
    async generate() { return { action: 'propose_complete', text: 'all done' } }
  })
  const saved = db.prepare('SELECT status,evidenceRefs FROM goals WHERE id=?').get(goal.id)
  assert.equal(saved.status, 'blocked')
  assert.equal(JSON.parse(saved.evidenceRefs).length, 1, 'retain the real receipt without promoting it to proof for every criterion')
})
