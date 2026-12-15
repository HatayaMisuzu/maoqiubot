import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { Codex } from '../connector/adapters/codex.ts'
import { Acp } from '../connector/adapters/acp.ts'
import { Store } from '../connector/store.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { homeApi } from '../server/home/index.ts'
import { automationWorker, createSchedule } from '../server/automation/index.ts'
import { createGoal, goalWorker, getGoal, releaseGoal, resumeGoal } from '../server/goals/index.ts'
import { managementBinding, saveManagement } from '../server/goals/management.ts'
import { coordinationWorker } from '../server/chat/coordination.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { projectWorkspaces } from '../server/tasks/workspaces.ts'
import * as tasks from '../server/tasks/index.ts'

function fixture(t, adapter = 'dsh') {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-managed-native-'))
  let db = openDatabase(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const project = homeApi(db, { method: 'POST', path: '/projects', dataDir: dir, principal: owner,
    query: new URLSearchParams(), body: { name: 'isolated' } })
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES('worker','local','Fixture',?,?,'["run","steer","cancel"]',?,1,'{}','default','scope')`).run(adapter, dir, new Date().toISOString())
  projectWorkspaces(db, project.id, 'POST', { instanceId: 'worker', workspaceRef: dir })
  const originThreadId = tasks.createThread(db, dir, { projectId: project.id }).id
  const makeGoal = extra => createGoal(db, dir, { originThreadId, title: '执行至交付', ...extra })
  function delegate(extra = {}) {
    return tasks.delegate(db, dir, { originThreadId, instanceId: 'worker', goal: '验证', ...extra }, 'source')
  }
  function native(task) {
    const cmd = db.prepare("SELECT * FROM commands WHERE runId=? AND kind='run'").get(task.runId)
    db.prepare("UPDATE commands SET status='received',payload=json_set(payload,'$.dispatch.runtimeScopeId','scope') WHERE id=?").run(cmd.id)
    const store = new Store(':memory:')
    t.after(() => store.db.close())
    const command = { ...cmd, payload: JSON.parse(cmd.payload), runtimeScopeId: 'scope' }
    store.command(command)
    const emit = (kind, data) => {
      const event = store.emit(command, kind, data)
      if (event) tasks.applyEvent(db, 'local', event)
    }
    emit('accepted', { sessionId: task.workThreadId, nativeRunId: task.runId })
    return { command, emit, sessionId: task.workThreadId, nativeRunId: task.runId }
  }
  return { get db() { return db }, dir, originThreadId, makeGoal, delegate, native,
    reopen() { db.close(); db = openDatabase(dir) } }
}

function managedGoal(f, taskId) {
  return f.makeGoal({ modelId: 'worker-model', allowedInstances: ['worker'], acceptanceCriteria: ['可查阅'],
    taskId, management: { endpoint: '可查阅为止', assignments: taskId ? [] : [
      { id: 'docs', objective: '整理资料', instanceId: 'worker', deliverable: '可查阅' }
    ] } })
}

function managedTask(f, goal) {
  const job = f.delegate({ originThreadId: goal.workThreadId, managed: managementBinding(goal) })
  Object.assign(goal.management.assignments[0], job)
  saveManagement(f.db, goal)
  return job
}

test('T04 两小时 100 条进展只保留记录，普通协调、订阅、长期维护不唤醒', async t => {
  const { db, dir, makeGoal, delegate, native, originThreadId } = fixture(t)
  let now = Date.now(), calls = 0
  const clock = () => now, provider = { name: 'count', async generate() { calls++; return { action: 'reply', text: 'unexpected' } } }
  const auto = automationWorker(db, dir, { clock })
  const goals = goalWorker(db, dir, { clock })
  const coordination = coordinationWorker(db, dir, { revision: 1, publish() {} }, provider)
  const system = systemTurnWorker(db, dir, { providerOverride: provider })
  const trigger = { triggerKind: 'event', triggerConfig: { eventTypes: ['task.communication', 'task.delivery'] } }
  createSchedule(db, dir, { originThreadId, name: '订阅', actionKind: 'agent_turn', ...trigger })
  const maintenance = makeGoal({ mode: 'watch', watchTrigger: trigger,
    maintenancePolicy: { enabled: true, phase: 'maintaining', eventSubscriptions: trigger.triggerConfig.eventTypes } })
  const task = delegate({ coordination: 'assist' })
  native(task)
  const events = []
  tasks.onTaskLifecycleEvent(db, e => {
    events.push(e)
    auto.onHostEvent({ ...e, source: 'host', eventId: e.eventKey, data: { kind: e.kind, status: e.status } })
    goals.onHostLifecycleEvent(e)
    goals.onTaskRunEvent(e)
  })
  for (let i = 0; i < 100; i++) {
    now += 72_000
    tasks.reportCommunication(db, dir, task.runId, undefined, { kind: 'progress', text: '阶段内进展 ' + i, requestId: 'progress-' + i })
    await auto.tick()
    goals.tick()
    await coordination.tick()
    await system.tick()
  }
  auto.close()
  assert.equal(calls, 0)
  assert.equal(events.length, 0)
  assert.equal(getGoal(db, maintenance.id).iterations.length, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_occurrences').get().n, 0)
  assert.deepEqual(db.prepare('SELECT kind FROM commands').all().map(c => c.kind), ['run'])
  assert.equal(tasks.taskCommunications(db, task.taskId).items.at(-1).text, '阶段内进展 99')
})

for (const adapter of ['codex','dsh','hermes']) test('T05 ' + adapter + ' 分片、畸形、重复和重启补报只认当前运行的终态', t => {
  const f = fixture(t, adapter)
  const goal = managedGoal(f)
  const job = managedTask(f, goal)
  const run = f.native(job)
  const agent = Object.create(adapter === 'codex' ? Codex.prototype : Acp.prototype)
  Object.assign(agent, { active: new Map([[run.sessionId, run]]), messages: new Map(), accepted: new Set([job.runId]) })
  const delivery = JSON.stringify({ type: 'delivery', summary: '候选可查', runId: 'fake', stage: 777, taskId: 'fake' })
  const parts = ['{"type":"pro', 'gress","summary":"读取"}\n{bad}\n', delivery.slice(0, 16), delivery.slice(16) + '\n']
  const params = { threadId: run.sessionId, turnId: run.nativeRunId, itemId: 'msg1' }
  for (const delta of parts) {
    if (adapter === 'codex') agent.incoming({ method: 'item/agentMessage/delta', params: { ...params, delta } })
    else agent.incoming({ method: 'session/update', params: { sessionId: run.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta } } } })
  }
  assert.equal(tasks.taskView(f.db, job.taskId).latestReport.type, 'delivery')
  if (adapter === 'codex') agent.incoming({ method: 'item/completed', params: { ...params, item: { id: 'msg1', type: 'agentMessage', text: parts.join('') } } })
  else agent.flush(run)
  assert.equal(tasks.taskView(f.db, job.taskId).run.status, 'running')
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM chat_jobs WHERE status='queued'").get().n, 0)
  f.reopen()
  run.emit('message', { text: delivery })
  const items = tasks.taskCommunications(f.db, job.taskId).items
  const delivered = items.filter(m => m.communication?.type === 'delivery')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].communication.runId, job.runId)
  assert.equal(delivered[0].communication.taskId, job.taskId)
  assert.equal(delivered[0].stage, 0)
  assert.ok(items.some(m => m.text.includes('{bad}')))
  assert.ok(items.some(m => m.communication?.type === 'progress'))
  run.emit('completed', { text: '结束' })
  run.emit('completed', { text: '重复' })
  assert.equal(tasks.taskCommunications(f.db, job.taskId).items.filter(m => m.kind === 'completed').length, 1)
})

test('T02 T06 原样转交、在途接管和释放不重发，直接输入让出托管，失效或未知投递不重试', t => {
  const f = fixture(t)
  const text = '  原提示词\n保持不变  '
  const task = f.delegate({ goal: text, verbatim: true })
  const run = f.native(task)
  assert.equal(run.command.payload.text, text)
  assert.equal(run.command.payload.communication.managed, undefined)
  const goal = managedGoal(f, task.taskId)
  assert.equal(goal.waitingDependency.runId, task.runId)
  assert.equal(releaseGoal(f.db, goal.id, goal.revision).management.released, true)
  assert.equal(tasks.getTask(f.db, task.taskId).brief.coordination.mode, 'notify')
  assert.throws(() => resumeGoal(f.db, goal.id), { status: 409 })
  assert.equal(getGoal(f.db, goal.id).status, 'paused')
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM commands').get().n, 1)
  const next = managedGoal(f)
  const managed = managedTask(f, next)
  const live = f.native(managed)
  const thread = tasks.getThread(f.db, managed.workThreadId)
  tasks.sendInput(f.db, f.dir, thread, { text: '我来处理' })
  assert.equal(getGoal(f.db, next.id).status, 'paused')
  assert.equal(getGoal(f.db, next.id).management.released, true)
  assert.equal(tasks.getTask(f.db, managed.taskId).brief.coordination.paused, true)
  const steer = f.db.prepare("SELECT payload FROM commands WHERE kind='steer'").get()
  assert.equal(JSON.parse(steer.payload).communication.managed, undefined)
  assert.throws(() => f.delegate({ originThreadId: next.workThreadId, managed: managementBinding(next) }), { status: 409 })
  tasks.markUncertain(f.db, live.command, '送达未知')
  assert.throws(() => f.delegate({ taskId: managed.taskId }), { status: 409 })
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM commands WHERE kind='run'").get().n, 2)
})

test('T05 T06 接管后只认真实批准请求，断线后补报终态只推进一次', t => {
  const f = fixture(t)
  const task = f.delegate()
  const run = f.native(task)
  const goal = managedGoal(f, task.taskId)
  const worker = goalWorker(f.db, f.dir)
  tasks.onTaskLifecycleEvent(f.db, worker.onTaskRunEvent)
  for (const kind of ['notice','question','progress','blocked','checkpoint','delivery']) {
    tasks.reportCommunication(f.db, f.dir, task.runId, undefined, { kind, text: '待核实', requestId: kind })
    worker.tick()
    assert.equal(getGoal(f.db, goal.id).status, 'waiting_dependency')
  }
  run.emit('input_required', { requestId: 'approval', text: '原生确认', options: [{ id: 'decline', label: '拒绝' }] })
  assert.equal(getGoal(f.db, goal.id).status, 'waiting_approval')
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM commands WHERE kind='answer'").get().n, 0)
  assert.equal(getGoal(f.db, goal.id).iterations.length, 0)
  f.reopen()
  run.emit('blocked', { text: '未获授权' })
  const restored = goalWorker(f.db, f.dir)
  restored.tick()
  restored.onTaskRunEvent({ taskId: task.taskId, runId: task.runId, kind: 'blocked', eventKey: 'reconnected' })
  restored.tick()
  assert.equal(getGoal(f.db, goal.id).iterations.length, 1)
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM commands WHERE kind='run'").get().n, 1)
})

test('T02 手动接手排队中的委派撤回未发命令，原阶段不能另绑直聊', t => {
  const f = fixture(t)
  const goal = managedGoal(f)
  assert.throws(() => f.delegate({ originThreadId: goal.workThreadId, managed: { ...managementBinding(goal), stage: 1 } }), { status: 409 })
  const job = managedTask(f, goal)
  const cmd = f.db.prepare("SELECT * FROM commands WHERE runId=?").get(job.runId)
  tasks.checkQueuedInput(f.db, f.dir, { ...cmd, projectId: goal.projectId }, JSON.parse(cmd.payload))
  tasks.sendInput(f.db, f.dir, tasks.getThread(f.db, job.workThreadId), { text: '只查执行条件' })
  assert.throws(() => tasks.checkQueuedInput(f.db, f.dir, { ...cmd, projectId: goal.projectId }, JSON.parse(cmd.payload)), { status: 409 })
  const rows = f.db.prepare('SELECT status,payload FROM commands ORDER BY rowid').all()
  assert.deepEqual(rows.map(row => row.status), ['withdrawn','queued'])
  assert.equal(JSON.parse(rows[1].payload).text, '只查执行条件')
  assert.equal(JSON.parse(rows[1].payload).communication.managed, undefined)
})
