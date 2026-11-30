import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Codex } from '../connector/adapters/codex.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { applyEvent, createThread, message } from '../server/tasks/index.ts'
import { createGoal, getGoal, goalWorker } from '../server/goals/index.ts'
import { evaluateGoalAcceptance, verifyGoalEvidence } from '../server/goals/evidence.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { saveChatPolicy } from '../server/chat/tools.ts'
import { homeApi } from '../server/home/index.ts'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-objective-'))
  const workspace = mkdtempSync(join(tmpdir(), 'maoqiu-objective-workspace-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    for (const path of [dir, workspace]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const origin = createThread(db, dir, { instanceId: 'main', title: 'Objective acceptance' })
  const goals = goalWorker(db, dir)
  const makeGoal = (acceptanceCriteria, acceptanceChecks) => createGoal(db, dir, {
    title: 'Objective fixture', goalText: 'Deliver evidence', originThreadId: origin.id,
    acceptanceCriteria, acceptanceChecks
  })
  return { db, dir, workspace, origin, goals, makeGoal }
}

function runner(db, dir, goals, decisions) {
  const worker = systemTurnWorker(db, dir, {
    providerOverride: { name: 'objective acceptance fixture', async generate() { return decisions.shift() } },
    onGoalOutcome: (...args) => goals.applyGoalTurnOutcome(...args)
  })
  return () => worker.tick()
}

test('定向的真实本机文件读取可独立满足可读性交付条件', async t => {
  const { db, dir, workspace, goals, makeGoal } = fixture(t)
  writeFileSync(join(workspace, 'deliverable.txt'), 'owner-readable output\n')
  saveChatPolicy(dir, { readRoots: [workspace] })
  const goal = makeGoal(['交付文件可读'], [{ criterion: '交付文件可读', kind: 'file', path: 'deliverable.txt' }])
  const tick = runner(db, dir, goals, [
    { action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"deliverable.txt"}' },
    { action: 'propose_complete', text: 'Deliverable is ready' }
  ])

  assert.ok(goals.wakeGoal(goal.id, 'manual:file-acceptance', 'manual'))
  await tick()
  assert.equal(getGoal(db, goal.id).status, 'completed')
  assert.deepEqual(getGoal(db, goal.id).acceptanceResults.map(x => x.status), ['verified'])
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='review'").get().n, 0)
})

test('同一任务分轮保留原生测试与指标证据，其他范围及伪造引用保持待核对', async t => {
  const { db, dir, workspace, goals, makeGoal } = fixture(t)
  const botId = 'fixture-codex', runtimeScopeId = 'test-native-scope'
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES(?,'local','Fixture Codex','codex',?,'[]',?,1,'{}','default',?)`).run(botId, workspace, new Date().toISOString(), runtimeScopeId)
  const testCommand = 'node --test acceptance.test.mjs', metricCommand = 'node metrics.mjs'
  const criteria = ['指定单元测试通过', 'P95 小于 50 ms', '交付说明清晰']
  const rules = [
    { criterion: criteria[0], kind: 'test', command: testCommand },
    { criterion: criteria[1], kind: 'metric', command: metricCommand, metric: 'p95_ms', operator: '<', value: 50 },
    { criterion: criteria[2], kind: 'model' }
  ]
  const goal = makeGoal(criteria, rules)
  const decisions = [{ action: 'delegate', instanceId: botId, goal: 'Run the approved test' }]
  const tick = runner(db, dir, goals, decisions)
  assert.ok(goals.wakeGoal(goal.id, 'manual:native-evidence', 'manual'))
  await tick()
  const waitingGoal = getGoal(db, goal.id)
  assert.equal(waitingGoal.status, 'waiting_dependency')
  const { taskId, runId, workThreadId } = waitingGoal.waitingDependency
  writeFileSync(join(workspace, 'acceptance.test.mjs'), "import test from 'node:test'; test('actual fixture', () => {});\n")
  writeFileSync(join(workspace, 'metrics.mjs'), "console.log(JSON.stringify({p95_ms:42,unused_number:123,unit:'ms'}));\n")

  function completeNativeRun(activeRunId, itemCommand, args) {
    const command = db.prepare("SELECT id FROM commands WHERE runId=? AND kind='run'").get(activeRunId)
    db.prepare("UPDATE commands SET payload=json_set(payload,'$.dispatch.runtimeScopeId',?) WHERE id=?").run(runtimeScopeId, command.id)
    const sessionId = 'fixture-native-session', nativeRunId = `native-${activeRunId}`
    let sequence = 0
    const emit = (kind, data) => applyEvent(db, 'local', {
      key: `objective-native-event:${activeRunId}:${sequence}`, seq: sequence++, kind, data,
      runId: activeRunId, instanceId: botId, commandId: command.id, runtimeScopeId
    })
    emit('accepted', { sessionId, nativeRunId })
    const connector = Object.create(Codex.prototype)
    connector.active = new Map([[sessionId, { nativeRunId, emit }]])
    const launched = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8' })
    assert.equal(launched.status, 0, launched.stderr)
    connector.incoming({ method: 'item/completed', params: { threadId: sessionId, turnId: nativeRunId, item: {
      type: 'commandExecution', id: args.at(-1), command: itemCommand, cwd: workspace, status: 'completed',
      exitCode: launched.status, aggregatedOutput: launched.stdout
    } } })
    connector.incoming({ method: 'item/completed', params: { threadId: sessionId, turnId: nativeRunId, item: {
      type: 'commandExecution', id: 'outside-workspace', command: testCommand, cwd: dir, status: 'completed', exitCode: 0
    } } })
    emit('completed', { text: 'Done', nativeRunId })
    assert.ok(goals.wakeGoal(goal.id, `dependency:${activeRunId}`, 'dependency_event', { taskId, runId: activeRunId, kind: 'completed' }))
  }

  completeNativeRun(runId, testCommand, ['--test', 'acceptance.test.mjs'])
  decisions.push({ action: 'tool', tool: 'task_delegate', arguments: JSON.stringify({ instanceId: botId, taskId, goal: 'Measure the approved P95' }) })
  await tick()
  const continuation = getGoal(db, goal.id)
  assert.equal(continuation.status, 'waiting_dependency')
  assert.equal(continuation.waitingDependency.taskId, taskId)
  assert.notEqual(continuation.waitingDependency.runId, runId)
  assert.deepEqual(continuation.acceptanceResults.map(result => result.status), ['verified', 'pending', 'pending'])

  completeNativeRun(continuation.waitingDependency.runId, metricCommand, ['metrics.mjs'])
  decisions.push({ action: 'propose_complete', text: 'Checked the delivery', acceptanceAssessments: [
    { criterion: criteria[2], met: true, rationale: 'The notes identify the measured latency and the test scope.' }
  ] })
  await tick()

  const accepted = getGoal(db, goal.id)
  assert.equal(accepted.status, 'completed')
  assert.deepEqual(accepted.acceptanceResults.map(x => [x.status, x.met, x.observed]), [
    ['verified', true, 0], ['verified', true, 42], ['model_assessed', true, undefined]
  ])
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='review'").get().n, 0)
  assert.equal(accepted.evidenceRefs.filter(item => item.evidenceKind === 'test_exit').length, 2)
  const testRef = accepted.acceptanceResults[0].refId
  const metricRef = accepted.acceptanceResults[1].refId
  const realEvidence = verifyGoalEvidence(db, dir, accepted, [{ evidenceKind: 'test_exit', refId: metricRef, exitCode: -1 }])
  assert.equal(realEvidence.verified[0].exitCode, 0)
  assert.deepEqual(realEvidence.details[0].details.command.metrics, { p95_ms: 42 })
  assert.equal(evaluateGoalAcceptance({ ...accepted, acceptanceChecks: [rules[0], { ...rules[1], value: 40 }, rules[2]] },
    realEvidence, [{ criterion: criteria[0], met: true, rationale: 'I claim pass' }]).passed, false)
  const threshold = evaluateGoalAcceptance({ ...accepted, acceptanceCriteria: [criteria[1]], acceptanceChecks: [{ ...rules[1], value: 40 }] }, realEvidence, [])
  assert.deepEqual(threshold.results[0], { criterion: criteria[1], status: 'verified', met: false, refId: metricRef, observed: 42 })

  const artifact = message(db, workThreadId, 'assistant', 'artifact', 'unrelated non-test artifact', {
    runId, exitCode: 0, command: testCommand
  }, [], taskId)
  const spoofed = verifyGoalEvidence(db, dir, accepted, [
    { evidenceKind: 'test_exit', refId: artifact }, { evidenceKind: 'test_exit', refId: 'bogus-native-receipt', exitCode: 0 }
  ])
  assert.equal(spoofed.verified.length, 1)
  assert.equal(evaluateGoalAcceptance({ ...accepted, acceptanceCriteria: [criteria[0]], acceptanceChecks: [rules[0]] }, spoofed, []).passed, false)
  const unrelatedRun = 'unrelated-run-of-same-task'
  db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
    VALUES(?,?,?,?,'completed',?)`).run(unrelatedRun, workThreadId, taskId, botId, new Date().toISOString())
  const unrelatedArtifact = message(db, workThreadId, 'assistant', 'artifact', 'later unrelated execution', {
    runId: unrelatedRun, exitCode: 0
  }, [], taskId)
  assert.equal(verifyGoalEvidence(db, dir, accepted, [{ evidenceKind: 'test_exit', refId: unrelatedArtifact }]).verified.length, 0)
  const otherGoal = makeGoal(criteria, rules)
  assert.equal(verifyGoalEvidence(db, dir, otherGoal, [{ evidenceKind: 'test_exit', refId: testRef }]).verified.length, 0)
  const project = homeApi(db, { method: 'POST', path: '/projects', dataDir: dir, principal: owner,
    query: new URLSearchParams(), body: { name: 'Foreign workspace' } })
  const otherProjectGoal = createGoal(db, dir, { title: 'Foreign goal', goalText: 'Unrelated goal',
    originThreadId: otherGoal.originThreadId, projectId: project.id, acceptanceCriteria: criteria, acceptanceChecks: rules })
  assert.equal(verifyGoalEvidence(db, dir, otherProjectGoal, [{ evidenceKind: 'test_exit', refId: testRef }]).verified.length, 0)
})

test('文件超过模型预览长度时，等长的真实尾部变化仍会更新进展证据', async t => {
  const { db, dir, workspace, goals, makeGoal } = fixture(t)
  const path = join(workspace, 'deliverable.txt')
  const prefix = 'a'.repeat(12500)
  writeFileSync(path, prefix + 'x')
  saveChatPolicy(dir, { readRoots: [workspace] })
  const goal = makeGoal(['交付文本可读'], [{ criterion: '交付文本可读', kind: 'file', path: 'deliverable.txt' }])
  const read = { action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"deliverable.txt"}' }
  const next = { action: 'schedule_next', text: 'Continue reviewing the document', delayMs: 1000 }
  const tick = runner(db, dir, goals, [read, next, read, next])
  assert.ok(goals.wakeGoal(goal.id, 'manual:file-before', 'manual'))
  await tick()
  const first = getGoal(db, goal.id).evidenceRefs[0]
  writeFileSync(path, prefix + 'y')
  assert.ok(goals.wakeGoal(goal.id, 'manual:file-after', 'manual'))
  await tick()
  const changed = getGoal(db, goal.id)
  assert.equal(changed.evidenceRefs[0].progressKey, first.progressKey)
  assert.notEqual(changed.evidenceRefs[0].version, first.version)
  assert.equal(changed.iterations[0].progressed, 1)
})

test('读取另一个真实文件不会满足指定路径，自评不替代人工验收', async t => {
  const { db, dir, workspace, goals, makeGoal } = fixture(t)
  writeFileSync(join(workspace, 'different.txt'), 'a real but unrelated file\n')
  saveChatPolicy(dir, { readRoots: [workspace] })
  const goal = makeGoal(['读取交付件', '需要所有者评价', '允许自主评估'], [
    { criterion: '读取交付件', kind: 'file', path: 'wanted.txt' }, { criterion: '允许自主评估', kind: 'model' }
  ])
  const tick = runner(db, dir, goals, [
    { action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"different.txt"}' },
    { action: 'propose_complete', text: 'The file passes', acceptanceAssessments: goal.acceptanceCriteria.map(criterion => ({
      criterion, met: true, rationale: 'Model evaluation' })) }
  ])
  assert.ok(goals.wakeGoal(goal.id, 'manual:mixed-acceptance', 'manual'))
  await tick()
  const stored = getGoal(db, goal.id)
  assert.equal(stored.status, 'blocked')
  assert.deepEqual(stored.acceptanceResults.map(x => [x.status, x.met]), [['pending', false], ['pending', false], ['model_assessed', true]])
  assert.equal(stored.evidenceRefs[0].evidenceKind, 'file_read')
})
