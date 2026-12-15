import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Ajv from 'ajv'
import { Codex } from '../connector/adapters/codex.ts'
import { startServer } from '../server/index.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { createSchedule, recordScheduleUsage } from '../server/automation/index.ts'
import { compatibleProvider } from '../server/chat/compatible.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { saveChatPolicy, toolCall } from '../server/chat/tools.ts'
import { createGoal, getGoal, goalWorker, pauseGoal, resumeGoal, stopGoal, updateGoal } from '../server/goals/index.ts'
import { evaluateGoalAcceptance, evidenceCoversCriteria, verifyGoalEvidence } from '../server/goals/evidence.ts'
import { homeApi } from '../server/home/index.ts'
import { resetChatContext } from '../server/home/visibility.ts'
import { applyEvent, createThread, message } from '../server/tasks/index.ts'
import { routingBots } from '../server/tasks/bots.ts'

const FIXED_CLOCK = () => Date.parse('2026-11-30T10:00:00Z')
const goalSchema = JSON.parse(readFileSync(new URL('../server/chat/goal-decision.json', import.meta.url), 'utf8'))
const ajv = new Ajv()

async function serverFixture(t, provider) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-goal-guard-srv-'))
  const app = startServer({ port: 0, dataDir: dir, chat: true, chatProvider: provider })
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${app.auth.cfg.ownerToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  return { app, dir, api }
}

async function waitForGoal(f, goalId, expected, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    await f.app.tickAutomation()
    const goal = await f.api(`/goals/${goalId}`)
    if (goal.status === expected) return goal
    await delay(20)
  }
  assert.fail(`goal ${goalId} did not reach ${expected}`)
}

function dbFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-goal-guard-db-'))
  const workspace = mkdtempSync(join(tmpdir(), 'maoqiu-goal-guard-ws-'))
  const db = openDatabase(dir)
  t.after(() => {
    if (db.isOpen) db.close()
    for (const p of [dir, workspace]) rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const origin = createThread(db, dir, { instanceId: 'main', projectId: options.projectId ?? null, title: 'goal origin' })
  const worker = goalWorker(db, dir, options.clock ? { clock: options.clock } : {})
  const makeGoal = (extra = {}) => createGoal(db, dir, {
    title: '回归目标', goalText: 'guard fixture', originThreadId: origin.id, ...extra
  }, options.clock ? { nowMs: options.clock() } : {})
  const runner = decisions => {
    const sys = systemTurnWorker(db, dir, {
      providerOverride: { name: 'goal-guard-fixture', async generate() { return decisions.shift() } },
      onGoalOutcome: (...args) => worker.applyGoalTurnOutcome(...args)
    })
    return () => sys.tick()
  }
  return { db, dir, workspace, origin, worker, makeGoal, runner }
}

function markStarted(db, turn) {
  db.prepare("UPDATE goal_iterations SET status='running', startedAt=? WHERE id=?").run(new Date(FIXED_CLOCK()).toISOString(), turn.iterationId)
  db.prepare("UPDATE chat_jobs SET status='working' WHERE id=?").run(turn.chatJobId)
}

function settle(db, worker, goal, turn, options = {}) {
  db.prepare("UPDATE chat_jobs SET status='done' WHERE id=?").run(turn.chatJobId)
  worker.applyGoalTurnOutcome(goal.id, turn.iterationId, goal.revision, {
    action: 'schedule_next', summary: '已尝试本轮工作', delayMs: 0, modelCallsUsed: 1, toolStepsUsed: 0, ...options
  })
  return getGoal(db, goal.id)
}

function blankSchema(schema) {
  if (Array.isArray(schema.type) && schema.type.includes('null')) return null
  if (schema.enum) return schema.enum[0]
  if (schema.type === 'object') return Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, blankSchema(v)]))
  if (schema.type === 'array') return []
  if (schema.type === 'boolean') return false
  return ''
}

function schemaModel(protocol, baseUrl) {
  return {
    id: 'schema-fixture', name: 'Schema fixture', protocol, baseUrl, model: 'fixture',
    chatPath: protocol === 'gemini' ? '/models/{model}' : '/chat', modelsPath: '/models', headers: {},
    inputChars: 24000, outputTokens: 2000, timeoutMs: 5000,
    structured: true, tools: false, vision: false, stream: false,
    shareProject: true, sharePersonal: true, shareAttachments: false
  }
}

function requestSchema(protocol, body) {
  if (protocol === 'openai-responses') return body.text.format.schema
  if (protocol === 'anthropic') return body.output_config.format.schema
  if (protocol === 'gemini') return body.generationConfig.responseJsonSchema
  return body.response_format.json_schema.schema
}

function protocolAnswer(protocol, decision) {
  const text = JSON.stringify(decision)
  if (protocol === 'openai-responses') return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
  if (protocol === 'anthropic') return { stop_reason: 'end_turn', content: [{ type: 'text', text }] }
  if (protocol === 'gemini') return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] }
  return { choices: [{ finish_reason: 'stop', message: { content: text } }] }
}

async function mockEndpoint(t, handle) {
  const server = createServer(async (req, res) => {
    try {
      let text = ''
      for await (const chunk of req) text += chunk
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(handle(JSON.parse(text))))
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done) }))
  return `http://127.0.0.1:${server.address().port}`
}

// --- 1. Budget Guards ---

test('后台目标累计预算在工具动作/wait/异常抛错前准确拦截并保留缺失用量计数', async t => {
  const calls = new Map()
  let mode = 'tool'
  const f = await serverFixture(t, {
    name: 'budget guard fixture',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
      const id = ctx.currentEvent.goalId
      const n = (calls.get(id) ?? 0) + 1
      calls.set(id, n)
      if (mode === 'tool') return { action: 'tool', tool: 'utility_clock', arguments: '{}' }
      if (mode === 'wait') return { action: 'wait', text: '依赖尚未完成' }
      if (mode === 'throw') throw Error('fixture provider failure')
      if (n === 1) return { action: 'tool', tool: 'utility_clock', arguments: '{}' }
      if (n === 2) return { action: 'tool', tool: 'utility_clock', arguments: '{}', usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }
      return { action: 'wait', text: '等待实际依赖', usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } }
    }
  })
  const origin = await f.api('/threads/main')

  // 1a. Cumulative call cap blocks proposed tool side effect
  mode = 'tool'
  const g1 = await f.api('/goals', {
    title: '单轮累计调用上限', goalText: '触发一次工具调用决策', originThreadId: origin.id,
    acceptanceCriteria: ['不需要完成'], budgetConfig: { maxTotalModelCalls: 1, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const f1 = await waitForGoal(f, g1.id, 'budget_paused')
  assert.equal(calls.get(g1.id), 1)
  assert.deepEqual([f1.budgetUsed.modelCalls, f1.budgetUsed.unknownUsageCalls, f1.budgetUsed.toolSteps], [1, 1, 0])
  assert.equal(f.app.db.prepare("SELECT COUNT(*) AS count FROM messages WHERE threadId=? AND kind='tool'").get(g1.workThreadId).count, 0)

  // 1b. wait action yields to budget_paused when call cap reached
  mode = 'wait'
  const g2 = await f.api('/goals', {
    title: 'wait预算优先级', goalText: '等待预算边界', originThreadId: origin.id,
    budgetConfig: { maxTotalModelCalls: 1, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const f2 = await waitForGoal(f, g2.id, 'budget_paused')
  assert.equal(calls.get(g2.id), 1)
  assert.equal(f2.budgetUsed.modelCalls, 1)

  // 1c. Throwing provider call still enters budget
  mode = 'throw'
  const g3 = await f.api('/goals', {
    title: '异常用量记账', goalText: 'provider异常也要计数', originThreadId: origin.id,
    budgetConfig: { maxTotalModelCalls: 1, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const f3 = await waitForGoal(f, g3.id, 'budget_paused')
  assert.equal(calls.get(g3.id), 1)
  assert.deepEqual([f3.budgetUsed.modelCalls, f3.budgetUsed.unknownUsageCalls], [1, 1])

  // 1d. Mixed reported & missing usage retains unknownUsageCalls
  mode = 'mixed'
  const g4 = await f.api('/goals', {
    title: '混合模型用量', goalText: '混合有用量和缺失用量', originThreadId: origin.id,
    budgetConfig: { maxTotalModelCalls: 5, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const f4 = await waitForGoal(f, g4.id, 'waiting_dependency')
  assert.equal(calls.get(g4.id), 3)
  assert.deepEqual([f4.budgetUsed.modelCalls, f4.budgetUsed.toolSteps, f4.budgetUsed.totalTokens, f4.budgetUsed.unknownUsageCalls], [3, 2, 26, 1])

  // 1e. Schedule mixed usage tally retains unknownUsageCalls
  const schedule = createSchedule(f.app.db, f.dir, {
    name: 'usage tally', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'fixture',
    triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 60_000).toISOString() },
    budgetConfig: { maxTokensTotal: 100 }
  })
  recordScheduleUsage(f.app.db, schedule.id, { modelCalls: 1, usage: null, unknownUsageCalls: 1 })
  recordScheduleUsage(f.app.db, schedule.id, { modelCalls: 1, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, reported: true }, unknownUsageCalls: 0 })
  const schedUsed = JSON.parse(f.app.db.prepare('SELECT budgetUsed FROM automation_schedules WHERE id=?').get(schedule.id).budgetUsed)
  assert.deepEqual([schedUsed.modelCalls, schedUsed.totalTokens, schedUsed.unknownUsageCalls], [2, 7, 1])
})

test('停止 goal 或取消 schedule 时已发出的模型用量仍入账且保持取消状态', async t => {
  for (const kind of ['goal', 'schedule']) {
    let started, release
    const ready = new Promise(r => { started = r })
    const wait = new Promise(r => { release = r })
    const f = await serverFixture(t, {
      name: 'cancelled usage fixture',
      async generate() {
        started()
        await wait
        return { action: 'wait', text: 'already issued response', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
      }
    })
    const origin = await f.api('/threads/main')
    const item = kind === 'goal'
      ? await f.api('/goals', { title: 'stop usage', goalText: 'fixture', originThreadId: origin.id })
      : await f.api('/automations/schedules', {
        name: 'cancel usage', instruction: 'fixture', originThreadId: origin.id, actionKind: 'agent_turn',
        triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 60_000).toISOString() }
      })
    if (kind === 'schedule') await f.api(`/automations/schedules/${item.id}/run`, {})
    await Promise.race([ready, delay(4000).then(() => { throw Error('provider was not called') })])
    const table = kind === 'goal' ? 'goals' : 'automation_schedules'
    const stateKey = kind === 'goal' ? 'status' : 'state'
    try {
      if (kind === 'goal') stopGoal(f.app.db, item.id)
      else await f.api(`/automations/schedules/${item.id}/cancel`, {})
    } finally { release() }
    const end = Date.now() + 4000
    let saved
    do {
      saved = f.app.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(item.id)
      if (JSON.parse(saved.budgetUsed).modelCalls === 1) break
      await delay(20)
    } while (Date.now() < end)
    assert.equal(saved[stateKey], 'cancelled')
    assert.equal(JSON.parse(saved.budgetUsed).modelCalls, 1)
    assert.equal(JSON.parse(saved.budgetUsed).totalTokens, 12)
    await f.app.tickAutomation()
    assert.equal(JSON.parse(f.app.db.prepare(`SELECT budgetUsed FROM ${table} WHERE id=?`).get(item.id).budgetUsed).modelCalls, 1)
  }
})

// --- 2. Authorization, Context Reset & Evidence Verification ---

test('目标硬授权边界与上下文重置隔离（含在途重置取消委派）', async t => {
  const { db, dir, worker, makeGoal } = dbFixture(t)
  const project = homeApi(db, { method: 'POST', path: '/projects', body: { name: 'forbidden route' }, dataDir: dir, principal: owner, query: new URLSearchParams() })
  for (const [id, name] of [['allowed-a', 'Allowed A'], ['forbidden-b', 'Forbidden B'], ['disabled-c', 'Disabled C']]) {
    db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId)
      VALUES(?,'local',?,'test','/tmp','[]',?,1,'{}','default')`).run(id, name, new Date().toISOString())
  }
  db.prepare(`INSERT INTO bot_settings(instanceId,displayName,description,enabled,allowDirect,allowDelegate,updatedAt)
    VALUES('disabled-c','Disabled C','',0,1,1,?)`).run(new Date().toISOString())
  db.prepare('INSERT INTO project_workspaces(projectId,instanceId,allowAgentAccess) VALUES(?,?,1),(?,?,1)')
    .run(project.id, 'forbidden-b', project.id, 'disabled-c')

  const goal = makeGoal({ title: 'personal goal', startImmediately: false })
  const core = {
    db, dir, thread: { id: goal.workThreadId, instanceId: 'main', projectId: null },
    current: { id: 'synthetic-current', text: 'continue' },
    allowedInstances: [{ id: 'allowed-a' }], backgroundProjectId: null,
    backgroundAllowedInstanceIds: new Set(['allowed-a']), materials: [], attachmentIds: [],
    signal: new AbortController().signal, actor: 'user'
  }
  assert.throws(() => toolCall(core, 'task_delegate', JSON.stringify({ instanceId: 'forbidden-b', goal: 'cross project', projectId: project.id })), e => e.status === 403)
  assert.throws(() => toolCall(core, 'task_delegate', JSON.stringify({ instanceId: 'forbidden-b', goal: 'out of allowlist' })).execute(), e => e.status === 403)
  assert.equal(routingBots(db, null, dir).some(b => b.id === 'disabled-c'), false)
  assert.equal(routingBots(db, project.id, dir).some(b => b.id === 'disabled-c'), false)
  const disabledCore = { ...core, allowedInstances: [{ id: 'disabled-c' }], backgroundAllowedInstanceIds: new Set(['disabled-c']) }
  assert.throws(() => toolCall(disabledCore, 'task_delegate', JSON.stringify({ instanceId: 'disabled-c', goal: 'disabled' })).execute(), e => e.status === 409 && /停用/.test(e.message))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0)

  // Context reset hides prior history
  const resetGoal = makeGoal({ title: 'reset goal', startImmediately: false })
  db.prepare("UPDATE goals SET status='ready' WHERE id=?").run(resetGoal.id)
  message(db, resetGoal.workThreadId, 'assistant', 'message', 'UNIQUE_PRE_RESET_GOAL_HISTORY_MARKER')
  resetChatContext(db, null)
  const captured = []
  assert.ok(worker.wakeGoal(resetGoal.id, 'audit:reset:' + resetGoal.id, 'manual'))
  const sys1 = systemTurnWorker(db, dir, {
    providerOverride: { name: 'reset-fixture', async generate(prompt) { captured.push(prompt); return { action: 'reply', text: 'new context only' } } },
    onGoalOutcome: (...args) => worker.applyGoalTurnOutcome(...args)
  })
  await sys1.tick()
  assert.equal(captured.length, 1)
  assert.equal(captured[0].includes('UNIQUE_PRE_RESET_GOAL_HISTORY_MARKER'), false)

  // In-flight context reset discards returned delegation
  const inflightGoal = makeGoal({ title: 'inflight reset', startImmediately: false })
  db.prepare("UPDATE goals SET status='ready' WHERE id=?").run(inflightGoal.id)
  const wake = worker.wakeGoal(inflightGoal.id, 'audit:inflight:' + inflightGoal.id, 'manual')
  let start, finish
  const started = new Promise(r => { start = r })
  const released = new Promise(r => { finish = r })
  const sys2 = systemTurnWorker(db, dir, {
    providerOverride: {
      name: 'inflight-reset',
      async generate(prompt) {
        start(prompt)
        await released
        return { action: 'tool', tool: 'task_delegate', arguments: JSON.stringify({ instanceId: 'allowed-a', goal: 'must not dispatch' }) }
      }
    },
    onGoalOutcome: (...args) => worker.applyGoalTurnOutcome(...args)
  })
  const ticking = sys2.tick()
  await started
  resetChatContext(db, null)
  finish()
  await ticking
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0)
  assert.equal(db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(wake.chatJobId).status, 'failed')
})

test('目标验收拒绝伪造引用、未完成任务与非零退出码，单项回执不满足多项自然语言条件', async t => {
  const { db, dir, worker, makeGoal, runner } = dbFixture(t)
  const criteria = ['unit tests pass', 'deliverable readable']
  const goal = makeGoal({ acceptanceCriteria: criteria, startImmediately: false })
  db.prepare("UPDATE goals SET status='ready' WHERE id=?").run(goal.id)

  const fabricated = verifyGoalEvidence(db, dir, goal, [{ summary: 'all', evidenceKind: 'test_exit', refId: 'nonexistent', exitCode: 0, verifiedAt: new Date().toISOString() }])
  assert.deepEqual([fabricated.verified.length, fabricated.unverified.length], [0, 1])
  assert.equal(evidenceCoversCriteria(criteria, fabricated.verified, fabricated.details), false)

  const taskId = 'unfinished-task', runId = 'unfinished-run'
  db.prepare(`INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
    VALUES(?,?,?,'main',NULL,'fixture',?,'queued',?)`).run(taskId, goal.originThreadId, goal.workThreadId, JSON.stringify({ goalId: goal.id, doneWhen: criteria }), new Date().toISOString())
  db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
    VALUES(?,?,?,'main','running',?)`).run(runId, goal.workThreadId, taskId, new Date().toISOString())
  assert.equal(verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass', evidenceKind: 'task_receipt', refId: taskId, verifiedAt: new Date().toISOString() }]).verified.length, 0)

  const nonzeroArt = message(db, goal.workThreadId, 'work_bot', 'artifact', 'test output', { runId, exitCode: 1 })
  assert.equal(verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass', evidenceKind: 'test_exit', refId: nonzeroArt, exitCode: 0, verifiedAt: new Date().toISOString() }]).verified.length, 0)

  db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId)
  db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(taskId)
  const okArt = message(db, goal.workThreadId, 'work_bot', 'artifact', 'test output', { runId, exitCode: 0 })
  const okTest = verifyGoalEvidence(db, dir, goal, [{ summary: 'unit tests pass', evidenceKind: 'test_exit', refId: okArt, verifiedAt: new Date().toISOString() }])
  assert.equal(okTest.verified.length, 1)
  assert.equal(evidenceCoversCriteria(['unit tests pass', 'integration tests pass'], okTest.verified, okTest.details), false)
  assert.equal(evidenceCoversCriteria([], [], []), false)

  message(db, goal.workThreadId, 'user', 'review', 'Owner verified deliverable', {
    runId, checks: [{ criterion: 'deliverable readable', met: true, evidence: 'Checked.' }]
  }, [], taskId)
  const candidates = [
    { summary: 'ignored', evidenceKind: 'test_exit', refId: okArt, exitCode: 99, verifiedAt: new Date().toISOString() },
    { summary: 'delivery check', evidenceKind: 'delivery_check', refId: taskId, verifiedAt: new Date().toISOString() }
  ]
  const partial = verifyGoalEvidence(db, dir, goal, candidates)
  assert.equal(evidenceCoversCriteria(criteria, partial.verified, partial.details), false)

  // Real single receipt on multi-criterion goal must block propose_complete without losing receipt
  db.prepare('UPDATE goals SET evidenceRefs=? WHERE id=?').run(JSON.stringify([{ summary: 'unit passed', evidenceKind: 'test_exit', refId: okArt, verifiedAt: new Date().toISOString() }]), goal.id)
  const tick = runner([{ action: 'propose_complete', text: 'all done' }])
  assert.ok(worker.wakeGoal(goal.id, 'partial-propose', 'manual'))
  await tick()
  const blocked = db.prepare('SELECT status,evidenceRefs FROM goals WHERE id=?').get(goal.id)
  assert.equal(blocked.status, 'blocked')
  assert.equal(JSON.parse(blocked.evidenceRefs).length, 1)

  message(db, goal.workThreadId, 'user', 'review', 'Owner verified both', {
    runId, checks: criteria.map(criterion => ({ criterion, met: true, evidence: 'Checked.' }))
  }, [], taskId)
  const accepted = verifyGoalEvidence(db, dir, goal, candidates)
  assert.equal(accepted.verified.length, 2)
  assert.equal(evidenceCoversCriteria(criteria, accepted.verified, accepted.details), true)
})

// --- 3. Lifecycle Follow-up & Progress Hashing ---

test('目标暂停恢复、孤儿排队清理、旧版本结算、过期观察计划及外部 Bot 依赖唤醒去重', t => {
  // 3a. Repeated pause/resume on same clock
  const f1 = dbFixture(t, { clock: FIXED_CLOCK })
  const g1 = f1.makeGoal()
  for (let n = 1; n <= 3; n++) {
    f1.worker.tick()
    const detail = getGoal(f1.db, g1.id)
    assert.equal(detail.iterations[0].iterationNumber, n)
    assert.equal(detail.iterations[0].status, 'queued')
    assert.equal(f1.worker.wakeGoal(g1.id, `duplicate:${n}`, 'manual'), null)
    const paused = pauseGoal(f1.db, g1.id, detail.revision)
    assert.equal(paused.iterations[0].status, 'cancelled')
    assert.match(paused.iterations[0].error, /暂停/)
    assert.equal(f1.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(detail.iterations[0].chatJobId).status, 'cancelled')
    resumeGoal(f1.db, g1.id, paused.revision, FIXED_CLOCK())
  }
  f1.worker.tick(); f1.worker.tick()
  const ready = getGoal(f1.db, g1.id)
  assert.deepEqual([ready.iterations.length, ready.iterationCount, ready.budgetUsed.iterations], [4, 0, 0])
  const t1 = { iterationId: ready.iterations[0].id, chatJobId: ready.iterations[0].chatJobId }
  markStarted(f1.db, t1)
  assert.equal(settle(f1.db, f1.worker, ready, t1).iterationCount, 1)

  // 3b. Legacy cancelled-job orphan cleanup & in-flight old revision settlement
  const g2 = f1.makeGoal()
  const orphan = f1.worker.wakeGoal(g2.id, 'legacy:queued', 'manual')
  f1.db.prepare("UPDATE chat_jobs SET status='cancelled' WHERE id=?").run(orphan.chatJobId)
  f1.db.prepare("UPDATE goals SET status='paused', revision=revision+1 WHERE id=?").run(g2.id)
  assert.equal(goalWorker(f1.db, f1.dir, { clock: FIXED_CLOCK }).wakeGoal(g2.id, 'paused', 'manual'), null)
  assert.equal(getGoal(f1.db, g2.id).iterations[0].status, 'cancelled')
  const resumed = resumeGoal(f1.db, g2.id, undefined, FIXED_CLOCK())
  const runningTurn = f1.worker.wakeGoal(g2.id, 'running-before-update', 'manual')
  markStarted(f1.db, runningTurn)
  const updated = updateGoal(f1.db, g2.id, { appendInstruction: '采用用户新指令' }, { nowMs: FIXED_CLOCK() })
  assert.equal(goalWorker(f1.db, f1.dir, { clock: FIXED_CLOCK }).wakeGoal(g2.id, 'still-running', 'manual'), null)
  const late = settle(f1.db, f1.worker, resumed, runningTurn, { action: 'propose_complete', summary: '旧结果' })
  assert.deepEqual([late.status, late.revision, late.iterations[0].status, late.budgetUsed.modelCalls], ['ready', updated.revision, 'cancelled', 1])
  assert.equal(settle(f1.db, f1.worker, resumed, runningTurn, { action: 'propose_complete', summary: '重复旧结果' }).budgetUsed.modelCalls, 1)
  assert.ok(f1.worker.wakeGoal(g2.id, 'new-configuration', 'manual'))

  // 3c. Expired watch once schedule refuses resume
  const watchGoal = f1.makeGoal({ mode: 'watch', watchTrigger: { triggerKind: 'once', triggerConfig: { runAt: new Date(FIXED_CLOCK() + 60_000).toISOString() } } })
  const watchPaused = pauseGoal(f1.db, watchGoal.id, watchGoal.revision)
  assert.throws(() => resumeGoal(f1.db, watchGoal.id, watchPaused.revision, FIXED_CLOCK() + 61_000), /原定时间已过/)
  assert.equal(getGoal(f1.db, watchGoal.id).status, 'paused')
  assert.equal(resumeGoal(f1.db, watchGoal.id, watchPaused.revision, FIXED_CLOCK()).schedule.state, 'active')

  // 3d. External work bot dependency waits across pause/resume & deduplicates completion wake
  const depGoal = f1.makeGoal({ maxNoProgress: 2 })
  const depTurn = f1.worker.wakeGoal(depGoal.id, 'delegate-once', 'manual')
  markStarted(f1.db, depTurn)
  const child = createThread(f1.db, f1.dir, { instanceId: 'main', title: '工作 Bot 话题' })
  const taskId = 'linked-task', runId = 'expected-run'
  f1.db.prepare("INSERT INTO tasks(id,originThreadId,workThreadId,brief,status) VALUES(?,?,?,?,'running')")
    .run(taskId, depGoal.workThreadId, child.id, JSON.stringify({ goalId: depGoal.id, goalIterationId: depTurn.iterationId, goalRevision: depGoal.revision }))
  f1.db.prepare("INSERT INTO runs(id,threadId,taskId,status) VALUES(?,?,?,'running'),(?,?,?,'completed')")
    .run(runId, child.id, taskId, 'other-run', child.id, taskId)
  assert.equal(settle(f1.db, f1.worker, depGoal, depTurn, { action: 'delegate', taskId, runId, phase: '调查中' }).status, 'waiting_dependency')
  f1.worker.onTaskRunEvent({ taskId, runId: 'other-run', eventKey: 'unrelated', kind: 'completed' })
  for (const kind of ['progress','notice','checkpoint','delivery','handoff','completed']) {
    f1.worker.onTaskRunEvent({ taskId, runId, eventKey: 'early-' + kind, kind })
    assert.equal(getGoal(f1.db, depGoal.id).status, 'waiting_dependency', '早到的 ' + kind + ' 不代表运行终态')
  }
  for (let n = 0; n < 3; n++) f1.worker.tick()
  assert.equal(f1.worker.wakeGoal(depGoal.id, 'interrupt', 'manual'), null)
  const depPaused = pauseGoal(f1.db, depGoal.id)
  assert.equal(resumeGoal(f1.db, depGoal.id, depPaused.revision, FIXED_CLOCK()).status, 'waiting_dependency')
  f1.db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(runId)
  const done = { taskId, runId, eventKey: 'done', kind: 'completed' }
  f1.worker.onTaskRunEvent(done); f1.worker.onTaskRunEvent(done)
  f1.worker.tick()
  const woken = getGoal(f1.db, depGoal.id)
  assert.equal(woken.iterations.length, 2)
  assert.deepEqual([woken.iterations[0].triggerKind, woken.iterations[0].status], ['dependency_event', 'queued'])
})

test('无进展防空转：重复自报进展触发暂停，文件真实内容变化（含超长尾部）刷新进展', async t => {
  const f = dbFixture(t, { clock: FIXED_CLOCK })
  const exploreGoal = f.makeGoal({ maxNoProgress: 2 })
  const exploreResults = Array.from({ length: 3 }, (_, n) => {
    const turn = f.worker.wakeGoal(exploreGoal.id, `explore:${n}`, 'manual')
    markStarted(f.db, turn)
    return settle(f.db, f.worker, exploreGoal, turn, { phase: `探索 ${n}`, progressed: true })
  })
  assert.deepEqual(exploreResults.map(r => r.noProgressStreak), [0, 1, 2])
  assert.equal(exploreResults[2].status, 'paused')
  assert.match(exploreResults[2].pauseReason, /连续 2 轮/)

  // File content change vs unchanged repeated reads + tail change past 12k preview length
  const output = join(f.workspace, 'result.txt')
  const longPrefix = 'a'.repeat(12500)
  writeFileSync(output, longPrefix + '1')
  saveChatPolicy(f.dir, { readRoots: [f.workspace] })
  const fileGoal = f.makeGoal({ maxNoProgress: 2 })
  let previousReceipt
  const system = systemTurnWorker(f.db, f.dir, {
    clock: FIXED_CLOCK,
    providerOverride: {
      name: 'file-progress-fixture',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        if (!ctx.toolResults?.length) return { action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"result.txt"}' }
        return {
          action: 'schedule_next', text: '我自报有进展', progressed: true, delayMs: 0,
          evidence: previousReceipt ? [{ ...previousReceipt, summary: '用新文字描述同一份成果' }] : []
        }
      }
    },
    onGoalOutcome: (...args) => f.worker.applyGoalTurnOutcome(...args)
  })
  const streaks = []
  let firstReceipt
  for (let index = 0; index < 5; index++) {
    if (index === 2) writeFileSync(output, longPrefix + '2')
    if (index === 4) f.db.prepare("UPDATE goals SET evidenceRefs='[]' WHERE id=?").run(fileGoal.id)
    assert.ok(f.worker.wakeGoal(fileGoal.id, `file-progress:${index}`, 'manual'))
    await system.tick()
    const current = getGoal(f.db, fileGoal.id)
    assert.equal(current.evidenceRefs.length, 1)
    firstReceipt ??= current.evidenceRefs[0]
    if (index === 2) {
      assert.equal(current.evidenceRefs[0].progressKey, firstReceipt.progressKey)
      assert.notEqual(current.evidenceRefs[0].version, firstReceipt.version)
    }
    previousReceipt ??= current.evidenceRefs[0]
    streaks.push(current.noProgressStreak)
  }
  assert.deepEqual(streaks, [0, 1, 0, 1, 2])
  const final = getGoal(f.db, fileGoal.id)
  assert.equal(final.status, 'paused')
  assert.deepEqual(final.iterations.toReversed().map(it => it.progressed), [1, 0, 1, 0, 0])
})

// --- 4. Objective Native Acceptance & Strict Goal Provider Schema ---

test('同一任务分轮保留原生测试与指标证据、隔离跨范围与伪造引用，且错文件/自评不越界替代人工验收', async t => {
  const { db, dir, workspace, worker, makeGoal, runner } = dbFixture(t)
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
  const goal = makeGoal({ acceptanceCriteria: criteria, acceptanceChecks: rules })
  const decisions = [{ action: 'delegate', instanceId: botId, goal: 'Run the approved test' }]
  const tick = runner(decisions)
  assert.ok(worker.wakeGoal(goal.id, 'manual:native-evidence', 'manual'))
  await tick()
  const waiting = getGoal(db, goal.id)
  assert.equal(waiting.status, 'waiting_dependency')
  const { taskId, runId, workThreadId } = waiting.waitingDependency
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
    assert.ok(worker.wakeGoal(goal.id, `dependency:${activeRunId}`, 'dependency_event', { taskId, runId: activeRunId, kind: 'completed' }))
  }

  completeNativeRun(runId, testCommand, ['--test', 'acceptance.test.mjs'])
  decisions.push({ action: 'tool', tool: 'task_delegate', arguments: JSON.stringify({ instanceId: botId, taskId, goal: 'Measure P95' }) })
  await tick()
  const cont = getGoal(db, goal.id)
  assert.equal(cont.status, 'waiting_dependency')
  assert.deepEqual(cont.acceptanceResults.map(r => r.status), ['verified', 'pending', 'pending'])

  completeNativeRun(cont.waitingDependency.runId, metricCommand, ['metrics.mjs'])
  decisions.push({ action: 'propose_complete', text: 'Checked', acceptanceAssessments: [{ criterion: criteria[2], met: true, rationale: 'Clear notes.' }] })
  await tick()

  const accepted = getGoal(db, goal.id)
  assert.equal(accepted.status, 'completed')
  assert.deepEqual(accepted.acceptanceResults.map(x => [x.status, x.met, x.observed]), [['verified', true, 0], ['verified', true, 42], ['model_assessed', true, undefined]])
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='review'").get().n, 0)
  const [testRef, metricRef] = [accepted.acceptanceResults[0].refId, accepted.acceptanceResults[1].refId]
  const realEv = verifyGoalEvidence(db, dir, accepted, [{ evidenceKind: 'test_exit', refId: metricRef, exitCode: -1 }])
  assert.deepEqual(realEv.details[0].details.command.metrics, { p95_ms: 42 })
  assert.equal(evaluateGoalAcceptance({ ...accepted, acceptanceCriteria: [criteria[1]], acceptanceChecks: [{ ...rules[1], value: 40 }] }, realEv, []).results[0].met, false)

  // Spoofed artifact, unrelated run, other goal, and other project isolation
  const spoofArt = message(db, workThreadId, 'assistant', 'artifact', 'unrelated', { runId, exitCode: 0, command: testCommand }, [], taskId)
  const spoofed = verifyGoalEvidence(db, dir, accepted, [{ evidenceKind: 'test_exit', refId: spoofArt }, { evidenceKind: 'test_exit', refId: 'bogus', exitCode: 0 }])
  assert.equal(evaluateGoalAcceptance({ ...accepted, acceptanceCriteria: [criteria[0]], acceptanceChecks: [rules[0]] }, spoofed, []).passed, false)
  db.prepare("INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt) VALUES('unrelated-run',?,?,?,'completed',?)").run(workThreadId, taskId, botId, new Date().toISOString())
  const unrelatedArt = message(db, workThreadId, 'assistant', 'artifact', 'later', { runId: 'unrelated-run', exitCode: 0 }, [], taskId)
  assert.equal(verifyGoalEvidence(db, dir, accepted, [{ evidenceKind: 'test_exit', refId: unrelatedArt }]).verified.length, 0)
  const otherGoal = makeGoal({ acceptanceCriteria: criteria, acceptanceChecks: rules })
  assert.equal(verifyGoalEvidence(db, dir, otherGoal, [{ evidenceKind: 'test_exit', refId: testRef }]).verified.length, 0)
  const foreignProj = homeApi(db, { method: 'POST', path: '/projects', dataDir: dir, principal: owner, query: new URLSearchParams(), body: { name: 'Foreign' } })
  const foreignGoal = createGoal(db, dir, { title: 'Foreign', goalText: 'x', originThreadId: otherGoal.originThreadId, projectId: foreignProj.id, acceptanceCriteria: criteria, acceptanceChecks: rules })
  assert.equal(verifyGoalEvidence(db, dir, foreignGoal, [{ evidenceKind: 'test_exit', refId: testRef }]).verified.length, 0)

  // Wrong file + model self-assessment cannot bypass human review
  writeFileSync(join(workspace, 'different.txt'), 'unrelated\n')
  saveChatPolicy(dir, { readRoots: [workspace] })
  const mixedGoal = makeGoal({
    acceptanceCriteria: ['读取交付件', '需要所有者评价', '允许自主评估'],
    acceptanceChecks: [{ criterion: '读取交付件', kind: 'file', path: 'wanted.txt' }, { criterion: '允许自主评估', kind: 'model' }]
  })
  const mixedTick = runner([
    { action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"different.txt"}' },
    { action: 'propose_complete', text: 'pass', acceptanceAssessments: mixedGoal.acceptanceCriteria.map(criterion => ({ criterion, met: true, rationale: 'Model eval' })) }
  ])
  assert.ok(worker.wakeGoal(mixedGoal.id, 'manual:mixed-acceptance', 'manual'))
  await mixedTick()
  const stored = getGoal(db, mixedGoal.id)
  assert.equal(stored.status, 'blocked')
  assert.deepEqual(stored.acceptanceResults.map(x => [x.status, x.met]), [['pending', false], ['pending', false], ['model_assessed', true]])
})

test('目标决策 schema 严格完整、四类 HTTP 协议正确按模式切换，并支持真实 structured HTTP 自动验收完成', async t => {
  // 4a. Strict AJV check of goal-decision.json
  const checkStrict = s => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false)
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort())
      for (const prop of Object.values(s.properties)) checkStrict(prop)
    }
    if (s.items) checkStrict(s.items)
  }
  checkStrict(goalSchema)
  const valid = ajv.compile(goalSchema)
  for (const action of ['reply', 'tool', 'delegate', 'wait', 'request_approval', 'propose_complete', 'block', 'schedule_next']) {
    const decision = {
      ...blankSchema(goalSchema), action,
      evidence: [{ summary: '已读取交付文件', evidenceKind: 'file_read', refId: 'host-receipt' }],
      acceptanceAssessments: [{ criterion: '说明清晰', met: true, rationale: '按明确授权评估表达质量' }]
    }
    assert.equal(valid(decision), true, JSON.stringify(valid.errors))
  }

  // 4b. All 4 HTTP protocols switch cleanly between chat & goal schemas
  for (const protocol of ['openai-compatible', 'openai-responses', 'anthropic', 'gemini']) {
    const schemas = []
    const baseUrl = await mockEndpoint(t, body => {
      const schema = requestSchema(protocol, body)
      schemas.push(schema)
      const isGoal = schema.properties.action.enum.includes('propose_complete')
      return protocolAnswer(protocol, { ...blankSchema(schema), action: isGoal ? 'propose_complete' : 'reply', text: '完成' })
    })
    const provider = compatibleProvider({ model: schemaModel(protocol, baseUrl) })
    assert.equal((await provider.generate('普通聊天\n你好', [])).action, 'reply')
    assert.equal((await provider.generate('目标推进\n汇报', [], { decisionMode: 'goal' })).action, 'propose_complete')
    assert.equal(schemas[0].properties.action.enum.includes('propose_complete'), false)
    assert.deepEqual(schemas[1], goalSchema)
    assert.equal((await provider.generate('普通聊天\n再次问候', [])).action, 'reply')
    assert.deepEqual(schemas[2], schemas[0])
  }

  // 4c. Real structured HTTP file read + authorized model assessment auto-completes on final turn
  const { db, dir, workspace, worker, makeGoal } = dbFixture(t)
  writeFileSync(join(workspace, 'deliverable.txt'), 'Verified deliverable\n')
  saveChatPolicy(dir, { readRoots: [workspace] })
  let calls = 0
  const baseUrl = await mockEndpoint(t, body => {
    const schema = requestSchema('openai-compatible', body)
    assert.deepEqual(schema, goalSchema)
    const decision = ++calls === 1
      ? { ...blankSchema(schema), action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"deliverable.txt"}' }
      : { ...blankSchema(schema), action: 'propose_complete', text: '文件已读取，说明已按授权评估',
        acceptanceAssessments: [{ criterion: '说明清晰', met: true, rationale: '交付说明表达清楚且提供读取依据' }] }
    assert.equal(ajv.validate(schema, decision), true, JSON.stringify(ajv.errors))
    return protocolAnswer('openai-compatible', decision)
  })
  const goal = makeGoal({
    title: 'Schema integration', goalText: '读取文件并自主评估说明',
    acceptanceCriteria: ['交付文件可读', '说明清晰'],
    acceptanceChecks: [{ criterion: '交付文件可读', kind: 'file', path: 'deliverable.txt' }, { criterion: '说明清晰', kind: 'model' }],
    allowedTools: ['local_files_read'], budgetConfig: { maxIterations: 1, maxTotalModelCalls: 3, maxTotalSteps: 2 }
  })
  const sys = systemTurnWorker(db, dir, {
    providerOverride: compatibleProvider({ model: schemaModel('openai-compatible', baseUrl) }),
    onGoalOutcome: worker.applyGoalTurnOutcome
  })
  t.after(() => sys.close())
  assert.ok(worker.wakeGoal(goal.id, 'schema:http', 'manual'))
  await sys.tick()
  const result = getGoal(db, goal.id)
  assert.equal(result.status, 'completed')
  assert.equal(calls, 2)
  assert.deepEqual(result.acceptanceResults.map(item => [item.status, item.met]), [['verified', true], ['model_assessed', true]])
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE kind='review'").get().n, 0)
})

test('托管检查点例外、检查点上限、写入冲突和偏好适用范围', async t=>{
  const { db,makeGoal } = dbFixture(t)
  const args={modelId:'fixture',allowedInstances:['worker'],acceptanceCriteria:['成果']}
  const management={endpoint:'交付',checkpoints:Array.from({length:3},(_,i)=>({decision:'选择'+i,impact:'改变下一步'})),
    assignments:Array.from({length:4},(_,stage)=>({id:'a'+stage,stage,objective:'输出',instanceId:'worker',deliverable:'文件'}))}
  assert.throws(()=>makeGoal({...args,management}),/检查点/)
  for (const exception of ['greenfield','research','user_stages'])
    assert.equal(makeGoal({...args,management:{...management,exception}}).management.checkpoints.length,3)
  assert.throws(()=>makeGoal({...args,management:{endpoint:'交付', assignments:management.assignments.map(a=>({...a,stage:0}))}}),/重叠/)
  const {recordExperience,recallExperiencesForTask,advanceExperienceStage}=await import('../server/self-improve/experience.ts')
  const first={title:'Windows 兼容',summary:'旧版限制',fingerprint:'tool-support',sourceRef:'t1',appliesToVersion:'v1',
    exceptions:['跨平台'],expiresAt:'2026-06-01T00:00:00Z'}
  const {experience}=recordExperience(db,first)
  assert.equal(recordExperience(db,{...first,title:'Windows 兼容条件'}).experience.id,experience.id)
  const read=(extra={})=>recallExperiencesForTask(db,{query:'Windows',version:'v1',nowMs:0,...extra})
  assert.equal(read().length,1)
  for(const opts of [{version:'v2'},{nowMs:Date.parse(first.expiresAt)},{query:'Windows 跨平台'},{query:'天气'}]) assert.equal(read(opts).length,0)
  advanceExperienceStage(db,experience.id,{stage:'reverted'})
  assert.equal(read().length,0)
})

test('自身维护：用原失败命令在隔离 Git 工作区核对补丁，不修改基线或冒充安装',async t=>{
  const {db,dir,workspace,worker,runner}=dbFixture(t)
  const candidate = mkdtempSync(join(tmpdir(),'mq-candidate-'))
  t.after(()=>rmSync(candidate,{recursive:true,force:true}))
  const git=(...args)=>{
    const r=spawnSync('git',args,{cwd:candidate,encoding:'utf8',windowsHide:true})
    assert.equal(r.status,0,r.stderr)
    return r.stdout
  }
  const projectId=homeApi(db,{method:'POST',path:'/projects',dataDir:dir,principal:owner,query:new URLSearchParams(),body:{name:'毛球回归'}}).id
  const thread=createThread(db,dir,{instanceId:'main',projectId,title:'诊断'})
  const feedback=message(db,thread.id,'user','message','请在隔离目录修复并给我候选补丁')
  const command='node regression.mjs'
  for (const [bot,cwd] of [['base',workspace],['candidate',candidate]]) {
    writeFileSync(join(cwd,'regression.mjs'),"import {result} from './value.mjs'; process.exitCode = Number(result!==2)")
    writeFileSync(join(cwd,'value.mjs'),'export const result = 1\n')
    db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
      VALUES(?,'local',?,'codex',?,'[]',?,1,'{}','default',?)`).run(bot,bot,cwd,new Date().toISOString(),bot)
    db.prepare('INSERT INTO project_workspaces(projectId,instanceId,allowAgentAccess) VALUES(?,?,1)').run(projectId,bot)
  }
  writeFileSync(join(candidate,'AGENTS.md'),'Fixture')
  git('init','-q')
  git('add','.')
  git('-c','user.name=fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture')
  saveChatPolicy(dir,{task:true,readRoots:[workspace,candidate]})
  const decisions=[{action:'delegate',instanceId:'base',goal:'复现问题'}]
  const tick=runner(decisions)
  const prior=createGoal(db,dir,{title:'回归',originThreadId:thread.id,allowedInstances:['base'],acceptanceCriteria:['通过'],acceptanceChecks:[{kind:'test',criterion:'通过',command}]})
  async function run(goal,bot,cwd,expected){
    worker.tick()
    await tick()
    const waiting=getGoal(db,goal.id)
    assert.equal(waiting.status,'waiting_dependency',waiting.pauseReason)
    const {runId}=waiting.waitingDependency
    const cmd=db.prepare("SELECT id FROM commands WHERE runId=? AND kind='run'").get(runId)
    db.prepare("UPDATE commands SET payload=json_set(payload,'$.dispatch.runtimeScopeId',?) WHERE id=?").run(bot,cmd.id)
    let seq=0
    const emit=(kind,data)=>applyEvent(db,'local',{key:bot+seq,seq:seq++,kind,data,runId,instanceId:bot,commandId:cmd.id,runtimeScopeId:bot})
    emit('accepted',{sessionId:bot,nativeRunId:bot})
    if(!expected){
      writeFileSync(join(cwd,'value.mjs'),'export const result = 2\n')
      writeFileSync(join(cwd,'candidate.patch.txt'),git('diff','--','value.mjs'))
    }
    const launched=spawnSync(process.execPath,['regression.mjs'],{cwd,windowsHide:true})
    assert.equal(launched.status,expected)
    const connector=Object.create(Codex.prototype)
    connector.active=new Map([[bot,{nativeRunId:bot,emit}]])
    connector.incoming({method:'item/completed',params:{threadId:bot,turnId:bot,item:{
      type:'commandExecution',id:'regression',command,cwd,status:expected?'failed':'completed',exitCode:launched.status,aggregatedOutput:''}}})
    emit('completed',{text:'完成',nativeRunId:bot,paths:expected?[]:['candidate.patch.txt']})
    worker.tick()
    decisions.push({action:'propose_complete',text:'检查回执'})
    await tick()
    return getGoal(db,goal.id)
  }
  const failed=await run(prior,'base',workspace,1)
  assert.equal(failed.status,'blocked')
  const receiptId=failed.acceptanceResults[0].refId
  assert.ok(receiptId)
  const context={db,dir,actor:'user',current:{id:feedback},thread,allowedInstances:routingBots(db,projectId,dir)}
  const call=toolCall(context,'workbench_optimization_manage',JSON.stringify({action:'engineering_candidate',payload:{
    goalId:prior.id,receiptId,instanceId:'candidate',modelId:'fixture',diagnosis:'修正返回值'
  }}))
  assert.equal(call.confirm,true)
  const result=await run(await call.execute(),'candidate',candidate,0)
  assert.equal(result.status,'completed',result.pauseReason)
  assert.match(result.management.endpoint,/未安装/)
  assert.match(readFileSync(join(workspace,'value.mjs'),'utf8'),/= 1/)
  assert.equal(result.acceptanceResults[1].observed,0)
})
