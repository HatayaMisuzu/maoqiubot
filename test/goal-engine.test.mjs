import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { startServer } from '../server/index.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { homeApi } from '../server/home/index.ts'
import { latestValidGoalHandoff } from '../server/goals/handoff.ts'

async function eventually(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(20)
  }
  throw Error('等待测试条件超时')
}

async function createFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-goal-'))
  let fakeNow = options.initialNow ?? Date.parse('2026-07-01T10:00:00+08:00')
  const app = startServer({
    port: 0,
    dataDir: dir,
    chat: options.chat ?? true,
    chatProvider: options.chatProvider,
    clock: () => fakeNow
  })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  async function api(path, body, opts = {}) {
    const res = await fetch(base + path, {
      method: opts.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: {
        Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, opts.status ?? 200, data.error)
    return data
  }
  return { app, dir, base, api, get now() { return fakeNow }, advance(ms) { fakeNow += ms } }
}

test('案例 A：Goal 模式自主委派工作 Bot、休眠等待回执、逐条件验收后完成，且无证据时拒绝宣称完成', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'maoqiu-case-a-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  writeFileSync(join(workspace, 'deliverable.txt'), 'test_exit_code=0\nfeature_implemented=true')

  const modelCalls = []
  let rejectNoEvidenceMode = false

  const provider = {
    name: 'goal-case-a-provider',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
      modelCalls.push(ctx.currentEvent)
      if (rejectNoEvidenceMode) {
        return { action: 'propose_complete', text: '我自称完成了但没有证据', evidence: [] }
      }
      const ev = ctx.currentEvent
      // Iteration 1: delegate to authorized work bot
      if (ev.iterationNumber === 1) {
        return {
          action: 'delegate',
          instanceId: 'worker-a',
          goal: '在工作区实现指定功能并产出 deliverable.txt',
          phase: 'implementing',
          constraints: ['仅修改指定项目'],
          doneWhen: ['deliverable.txt 可读且测试通过']
        }
      }
      // Iteration 2 (automatically woken by work bot completion event!): inspect delivery & complete with evidence
      const taskId = ev.triggerEvent?.taskId
      if (!ctx.toolResults?.length && taskId) {
        return { action: 'tool', tool: 'task_check_delivery', arguments: JSON.stringify({ taskId, includeExcerpt: true }) }
      }
      return {
        action: 'propose_complete',
        text: '已核对工作 Bot 回执与 deliverable.txt 交付证据，目标达成。',
        phase: 'completed',
        progressed: true,
        evidence: [
          { summary: 'deliverable.txt 已核对可读且包含 test_exit_code=0', evidenceKind: 'delivery_check', refId: taskId || 'verified', verifiedAt: new Date().toISOString() }
        ]
      }
    }
  }

  const f = await createFixture(t, { chat: true, chatProvider: provider })
  const { api } = f
  await api('/chat/policy', { task: true, readRoots: [workspace] })

  // Connect controlled WebSocket work bot
  const ws = new WebSocket(f.base.replace('http:', 'ws:') + '/node', { headers: { Authorization: 'Bearer ' + f.app.auth.cfg.nodes.local } })
  t.after(() => ws.terminate())
  const frames = []
  ws.on('message', m => frames.push(JSON.parse(m)))
  await once(ws, 'open')
  ws.send(JSON.stringify({
    type: 'hello', nodeId: 'local',
    instances: [{ id: 'worker-a', name: 'Worker A', workspaceRef: workspace, adapterKey: 'test', availableActions: ['run', 'cancel'] }]
  }))
  await eventually(async () => (await api('/instances')).find(i => i.id === 'worker-a' && i.online))

  const project = await api('/projects', { name: '案例 A 工程' })
  await api(`/projects/${project.id}/workspaces`, { instanceId: 'worker-a', workspaceRef: workspace, allowAgentAccess: true })
  const origin = await api('/threads', { projectId: project.id, title: '主控对话' })

  const goal = await api('/goals', {
    title: '调查并实现指定项目功能',
    goalText: '调查指定项目的一项功能，委派已授权工作 Bot 实现，核对测试与交付，完成后通知我',
    mode: 'goal',
    originThreadId: origin.id,
    projectId: project.id,
    acceptanceCriteria: ['deliverable.txt 可读且测试通过'],
    constraints: ['仅在授权工作区执行'],
    allowedInstances: ['worker-a'],
    notifyPolicy: 'always'
  })

  // Step 1: Goal auto-starts and delegates -> sleeps in waiting_dependency
  await eventually(async () => (await api(`/goals/${goal.id}`)).status === 'waiting_dependency')
  const midGoal = await api(`/goals/${goal.id}`)
  assert.equal(midGoal.linkedTasks.length, 1)
  const runId = midGoal.linkedTasks[0].runId

  // Controlled work bot receives task command!
  const cmd = await eventually(() => frames.find(fr => fr.command?.runId === runId)?.command)
  assert.ok(cmd)
  ws.send(JSON.stringify({ type: 'receipt', commandId: cmd.id, status: 'received' }))
  await eventually(() => frames.some(fr => fr.type === 'receipt_ack' && fr.commandId === cmd.id))

  // While waiting for bot, additional ticks do NOT spam the model!
  const callsWhileWaiting = modelCalls.length
  await f.app.tickAutomation()
  assert.equal(modelCalls.length, callsWhileWaiting)

  // Work bot delivers and completes -> Goal automatically wakes (user NEVER sends "继续"!)
  // AND coordinationWorker does NOT enqueue duplicate conflicting coordination jobs for Goal-owned tasks!
  ws.send(JSON.stringify({
    type: 'event',
    event: { key: 'case-a-done', seq: 1, kind: 'completed', data: { text: '功能实现并测试通过', paths: ['deliverable.txt'] }, commandId: cmd.id, runId, instanceId: 'worker-a' }
  }))

  // A readable file containing a self-reported exit marker cannot establish
  // this natural-language requirement. The owner must check it explicitly.
  await eventually(async () => (await api(`/goals/${goal.id}`)).status === 'blocked')
  await api(`/tasks/${midGoal.linkedTasks[0].id}/review`, {
    runId,
    checks: [{ criterion: 'deliverable.txt 可读且测试通过', met: true, evidence: '已检查交付文件并核对实际测试结果。' }]
  })
  await api(`/goals/${goal.id}/wake`, {})
  await eventually(async () => (await api(`/goals/${goal.id}`)).status === 'completed')
  const finished = await api(`/goals/${goal.id}`)
  assert.equal(finished.status, 'completed')
  assert.ok(finished.evidenceRefs.length >= 1)
  assert.ok(finished.handoffs.length >= 1)
  // Verify coordinationWorker did not queue conflicting job for this goal-owned task
  const coordJobs = f.app.db.prepare("SELECT count(*) AS n FROM chat_jobs WHERE kind='coordination'").get().n
  assert.equal(coordJobs, 0)
  // Verify user's origin thread received completion summary
  const originMsgs = (await api(`/threads/${origin.id}`)).messages
  assert.ok(originMsgs.some(m => m.text.includes('调查并实现指定项目功能') && m.text.includes('已达成完成')))

  // Verify model claiming completion WITHOUT evidence is rejected (status becomes blocked, NOT completed)
  rejectNoEvidenceMode = true
  const unverifiedGoal = await api('/goals', {
    title: '无证据验收拦截测试',
    goalText: '必须提供真实测试证据才算完成',
    mode: 'goal',
    originThreadId: origin.id,
    projectId: project.id,
    acceptanceCriteria: ['必须有真实测试输出证据']
  })
  await eventually(async () => (await api(`/goals/${unverifiedGoal.id}`)).status === 'blocked')
  const blocked = await api(`/goals/${unverifiedGoal.id}`)
  assert.notEqual(blocked.status, 'completed')
  assert.match(blocked.pauseReason, /尚未收集到可核对|缺少可核对/)
})

test('案例 B：Iteration 多轮迭代、跨上下文 Handoff 接力、预算上限暂停、恢复、无进展自动暂停与 Watch 休眠', async t => {
  const seenHandoffs = []
  let simulateNoProgress = false
  let watchModelCalls = 0

  const provider = {
    name: 'goal-case-b-provider',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
      const ev = ctx.currentEvent
      if (ev.mode === 'watch') {
        watchModelCalls++
        return { action: 'reply', text: `监控触发处理完成：${JSON.stringify(ev.triggerEvent?.event?.condition?.summary ?? '')}`, progressed: true }
      }
      seenHandoffs.push({
        iter: ev.iterationNumber,
        epoch: ev.contextEpoch,
        handoff: ctx.goalHandoff ?? null,
        recentCount: (ctx.recent ?? []).length
      })
      if (simulateNoProgress) {
        return {
          action: 'schedule_next',
          text: '本轮尝试未产生可核对指标提升',
          phase: 'tuning',
          progressed: false,
          delayMs: 0
        }
      }
      const iter = ev.iterationNumber
      return {
        action: 'schedule_next',
        text: `第 ${iter} 轮实验完成，指标从 ${50 + (iter - 1) * 10}% 提升至 ${50 + iter * 10}%`,
        phase: `round-${iter}`,
        hypothesis: `假设 #${iter}：优化索引排序权重`,
        metricsBefore: `${50 + (iter - 1) * 10}%`,
        metricsAfter: `${50 + iter * 10}%`,
        progressed: true,
        evidence: [{ summary: `第 ${iter} 轮评测通过`, evidenceKind: 'test_exit', refId: `bench-r${iter}`, exitCode: 0, verifiedAt: new Date().toISOString() }],
        nextStep: `准备第 ${iter + 1} 轮调优`,
        delayMs: 0,
        usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 }
      }
    }
  }

  const f = await createFixture(t, { chat: true, chatProvider: provider })
  const { api } = f
  const main = await api('/threads/main')

  // 1. Iteration mode with maxIterations = 3 -> runs 3 rounds across contextEpochs -> pauses at budget_paused
  const iterGoal = await api('/goals', {
    title: '持续优化检索指标',
    goalText: '持续迭代指定项目的召回指标，每轮记录结果，达到预算上限后暂停',
    mode: 'iteration',
    originThreadId: main.id,
    budgetConfig: { maxIterations: 3, maxTotalModelCalls: 10 },
    notifyPolicy: 'on_change'
  })

  await eventually(async () => {
    await f.app.tickAutomation()
    return (await api(`/goals/${iterGoal.id}`)).status === 'budget_paused'
  }, 6000)

  const paused = await api(`/goals/${iterGoal.id}`)
  assert.equal(paused.iterationCount, 3)
  assert.equal(paused.budgetUsed.iterations, 3)
  assert.equal(paused.budgetUsed.totalTokens, 600)
  assert.ok(paused.handoffs.length >= 3)
  // Verify round 2 & round 3 received previous GoalHandoff with fresh contextEpoch (cross-context relay!)
  assert.equal(seenHandoffs[0].handoff, null)
  assert.ok(seenHandoffs[1].handoff !== null)
  assert.equal(seenHandoffs[1].epoch, 2)
  assert.equal(seenHandoffs[1].recentCount, 0) // Fresh epoch did not dump old raw logs!
  assert.equal(seenHandoffs[2].epoch, 3)

  // While budget_paused, extra ticks do NOT dispatch!
  await f.app.tickAutomation()
  assert.equal((await api(`/goals/${iterGoal.id}`)).iterationCount, 3)

  // User raises budget to 4 & appends instruction -> resumes and runs round 4!
  const raised = await api(`/goals/${iterGoal.id}`, {
    expectedRevision: paused.revision,
    appendInstruction: '第 4 轮重点检查边界样本',
    budgetConfig: { maxIterations: 4 }
  }, { method: 'PATCH' })
  assert.equal(raised.status, 'ready')
  await eventually(async () => {
    await f.app.tickAutomation()
    return (await api(`/goals/${iterGoal.id}`)).iterationCount === 4 && (await api(`/goals/${iterGoal.id}`)).status === 'budget_paused'
  }, 6000)

  // Resetting source thread invalidates handoffs so deleted/reset sources never leak!
  await api(`/threads/${iterGoal.workThreadId}/lifecycle`, { action: 'reset' })
  assert.equal(latestValidGoalHandoff(f.app.db, iterGoal.id), null)

  // 2. No-progress auto-pause (maxNoProgress = 2)
  simulateNoProgress = true
  const stuckGoal = await api('/goals', {
    title: '无进展停止测试',
    goalText: '测试连续无进展自动暂停',
    mode: 'iteration',
    originThreadId: main.id,
    maxNoProgress: 2,
    budgetConfig: { maxIterations: 10 }
  })
  await eventually(async () => {
    await f.app.tickAutomation()
    return (await api(`/goals/${stuckGoal.id}`)).status === 'paused'
  }, 6000)
  const stuck = await api(`/goals/${stuckGoal.id}`)
  assert.equal(stuck.noProgressStreak, 2)
  assert.match(stuck.pauseReason, /连续 2 轮/)

  // 3. Watch mode: zero model calls while condition unchanged, wakes once when condition fires!
  const watchDir = mkdtempSync(join(tmpdir(), 'maoqiu-watch-'))
  t.after(() => rmSync(watchDir, { recursive: true, force: true }))
  writeFileSync(join(watchDir, 'signal.txt'), 'quiet')
  await api('/chat/policy', { readRoots: [watchDir] })

  const watchGoal = await api('/goals', {
    title: '仓库异常监控',
    goalText: '当 signal.txt 出现 ALERT 时分析并报告',
    mode: 'watch',
    originThreadId: main.id,
    watchTrigger: {
      triggerKind: 'condition',
      triggerConfig: { checkerId: 'file_changed', args: { root: 0, path: 'signal.txt', contains: 'ALERT' }, intervalMs: 30_000, edgeTriggered: true }
    }
  })
  assert.equal(watchGoal.status, 'waiting_schedule')

  // Advance clock 3 times with no change -> ZERO model calls!
  for (let i = 0; i < 3; i++) {
    f.advance(31_000)
    await f.app.tickAutomation()
  }
  assert.equal(watchModelCalls, 0)

  // Now trigger ALERT -> wakes once, processes, and returns to waiting_schedule!
  writeFileSync(join(watchDir, 'signal.txt'), 'ALERT: latency spike')
  f.advance(31_000)
  await f.app.tickAutomation()
  await eventually(async () => watchModelCalls === 1 && (await api(`/goals/${watchGoal.id}`)).status === 'waiting_schedule')
  assert.equal(watchModelCalls, 1)
})

test('插件扩展能力（摘要器/向量/检索/条件检查器/事件适配器）及卸载后自动暂停依赖计划', async t => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'maoqiu-ext-'))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true }))

  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({
    id: 'ext-nextgen',
    name: '扩展能力测试包',
    version: '1.0.0',
    hostApi: 1,
    description: '测试摘要、条件检查与事件适配器扩展',
    entry: 'index.mjs',
    capabilities: ['summarizers', 'embeddings', 'retrievers', 'condition_checkers', 'event_adapters']
  }, null, 2))
  writeFileSync(join(pluginDir, 'index.mjs'), `
    let emitRef = null
    export function activate(ctx) {
      ctx.registerSummarizer({
        id: 'custom_sum',
        name: '自定义摘要器',
        async summarize({ messages }) {
          return {
            topic: '插件自定义主题',
            brief: '由插件摘要器生成：共 ' + messages.length + ' 条消息',
            decisions: [], constraints: [], importantFacts: [], unresolvedQuestions: [], taskRefs: [], recentState: 'ok',
            items: [{ kind: 'important_fact', text: '插件已处理', sourceMessageIds: [messages[0].id], observedAt: messages[0].createdAt }]
          }
        }
      })
      ctx.registerEmbeddingProvider({
        id: 'custom_emb',
        name: '自定义向量',
        model: 'plugin-emb-1',
        async embed({ texts }) { return texts.map(() => [0.5, 0.5, 0.5, 0.5]) }
      })
      ctx.registerRetriever({
        id: 'custom_ret',
        name: '自定义检索器',
        async retrieve() { return [] }
      })
      ctx.registerConditionChecker({
        id: 'flag_check',
        name: '标志位检查器',
        async check({ args }) {
          return { matched: args.trigger === true, summary: '插件条件命中', evidence: { flag: args.trigger }, digest: 'flag-' + String(args.trigger) }
        }
      })
      ctx.registerEventAdapter({
        id: 'custom_ev',
        name: '自定义事件源',
        eventTypes: ['custom.ping'],
        start(emit) { emitRef = emit },
        stop() { emitRef = null }
      })
    }
    export async function test(_cfg, input) {
      if (input.emit && emitRef) emitRef({ type: 'custom.ping', eventId: 'ping-1', summary: '插件发射事件' })
      return { ok: true }
    }
  `)

  const f = await createFixture(t, { chat: false })
  const { api } = f
  const staged = await api('/chat/plugins', { action: 'stage', path: pluginDir })
  await api('/chat/plugins', { action: 'activate', id: staged.id, digest: staged.digest, trustCode: true })

  // Verify plugin capabilities listed
  const checkers = (await api('/automations/checkers')).items
  assert.ok(checkers.some(c => c.id === 'plugin:ext_nextgen__flag_check'))

  // Select plugin summarizer and run manual compaction!
  const main = await api('/threads/main')
  for (let i = 0; i < 6; i++) {
    f.app.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)')
      .run(`pm-${i}`, main.id, i % 2 ? 'assistant' : 'user', 'message', `插件摘要消息 ${i}`, null, '[]', '{}', new Date().toISOString())
  }
  await api('/context/settings', { summarizerId: 'plugin:ext_nextgen__custom_sum', minRecentTurns: 2 })
  const compacted = await api(`/threads/${main.id}/context/compact`, {})
  assert.equal(compacted.status, 'done')
  assert.equal(compacted.segment.topic, '插件自定义主题')

  // Create condition schedule using plugin checker -> triggers -> disable plugin -> schedule pauses safely!
  const sched = await api('/automations/schedules', {
    name: '插件条件计划',
    originThreadId: main.id,
    actionKind: 'deterministic',
    instruction: '插件条件满足',
    triggerKind: 'condition',
    triggerConfig: { checkerId: 'plugin:ext_nextgen__flag_check', args: { trigger: true }, intervalMs: 30_000 }
  })
  f.advance(31_000)
  await f.app.tickAutomation()
  assert.equal((await api(`/automations/schedules/${sched.id}/occurrences`)).items.length, 1)

  // Also test event adapter schedule
  const evSched = await api('/automations/schedules', {
    name: '插件事件计划',
    originThreadId: main.id,
    actionKind: 'deterministic',
    instruction: '收到插件事件',
    triggerKind: 'event',
    triggerConfig: { eventTypes: ['custom.ping'], adapterId: 'plugin:ext_nextgen__custom_ev' }
  })
  await api('/chat/plugins', { action: 'test', id: 'ext-nextgen', input: { emit: true } })
  assert.equal((await api(`/automations/schedules/${evSched.id}/occurrences`)).items.length, 1)

  // Disable plugin -> dependent schedules automatically pause!
  await api('/chat/plugins', { action: 'disable', id: 'ext-nextgen' })
  assert.equal((await api(`/automations/schedules/${sched.id}`)).state, 'paused')
  assert.equal((await api(`/automations/schedules/${evSched.id}`)).state, 'paused')
})

test('v11 旧数据库平滑升级至 v13：保留旧消息、摘要、提醒、记忆与任务，且可重复打开无重复提醒', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-v11-mig-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Populate v11 tables, then remove the new tables to form a v11 fixture.
  const seed = openDatabase(dir)
  const mainThread = seed.prepare("SELECT * FROM threads WHERE kind='main'").get()
  const proj = homeApi(seed, { method: 'POST', path: '/projects', body: { name: 'v11 遗留项目' }, dataDir: dir, principal: owner, query: new URLSearchParams() })
  seed.prepare("INSERT INTO messages VALUES('v11-m1', ?, 'user', 'message', '这是 v11 保留的旧消息', NULL, '[]', '{}', '2026-05-01T00:00:00Z')").run(mainThread.id)
  seed.prepare("INSERT INTO thread_summaries VALUES(?, 'v11-m1', 'v11 旧摘要正文', '2026-05-01T00:01:00Z')").run(mainThread.id)
  seed.prepare("INSERT INTO daily_items VALUES('v11-rem1', ?, ?, 'reminder', 'v11 遗留提醒', '2026-12-31T00:00:00Z', 'open', 1)").run(proj.id, mainThread.id)
  seed.prepare("INSERT INTO memory_candidates VALUES('v11-mc1', ?, 'v11-m1', ?, '旧候选', 'legacy-k', 'note', 0, 'pending', '2026-05-01T00:00:00Z')").run(mainThread.id, proj.id)
  // Drop v12 tables and set user_version=11 to form an exact v11 fixture
  seed.exec(`
    DROP TABLE IF EXISTS history_fts;
    DROP TABLE IF EXISTS history_embeddings;
    DROP TABLE IF EXISTS history_index_entries;
    DROP TABLE IF EXISTS context_segments;
    DROP TABLE IF EXISTS context_compaction_jobs;
    DROP TABLE IF EXISTS context_runs;
    DROP TABLE IF EXISTS dreaming_state;
    DROP TABLE IF EXISTS memory_candidate_meta;
    DROP TABLE IF EXISTS goal_handoffs;
    DROP TABLE IF EXISTS goal_iterations;
    DROP TABLE IF EXISTS goals;
    DROP TABLE IF EXISTS automation_occurrences;
    DROP TABLE IF EXISTS optimization_proposals;
    DROP TABLE IF EXISTS self_diagnostics_log;
    DROP TABLE IF EXISTS automation_schedules;
    PRAGMA user_version = 11;
  `)
  seed.close()

  // Reopen twice to verify the migration and its persisted state.
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(dir)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 26)
    assert.ok(db.prepare('PRAGMA table_info(goals)').all().some(column => column.name === 'acceptanceChecks'))
    assert.equal(db.prepare("SELECT text FROM messages WHERE id='v11-m1'").get().text, '这是 v11 保留的旧消息')
    assert.equal(db.prepare('SELECT body FROM thread_summaries WHERE threadId=?').get(mainThread.id).body, 'v11 旧摘要正文')
    assert.equal(db.prepare("SELECT count(*) AS n FROM daily_items WHERE kind='reminder'").get().n, 1)
    assert.equal(db.prepare('SELECT count(*) AS n FROM automation_schedules').get().n, 0) // No duplicate schedule created from old reminder
    assert.equal(db.prepare("SELECT body FROM memory_candidates WHERE id='v11-mc1'").get().body, '旧候选')
    db.close()
  }
})

test('按需托管：并行分工收齐后才派发下游，真实文件与最终核对，重复事件不重派', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'mq-managed-'))
  t.after(() => rmSync(workspace, {recursive:true,force:true}))
  let calls = 0
  const provider = { name:'fixture', async generate(prompt) {
    calls++
    const event = JSON.parse(prompt.slice(prompt.indexOf('\n')+1)).currentEvent
    if(event.management.checkpoint) return { action:'schedule_next',nextStep:'只处理增量',text:'已核实，继续' }
    return {action:'propose_complete', text:'核对完毕'}
  } }
  const f = await createFixture(t, { chat: true, chatProvider: provider })
  const { api } = f
  await api('/chat/policy', { task: true, readRoots: [workspace] })

  // Connect controlled WebSocket work bot
  const ws = new WebSocket(f.base.replace('http:', 'ws:') + '/node', { headers: { Authorization: 'Bearer ' + f.app.auth.cfg.nodes.local } })
  t.after(() => ws.terminate())
  const frames = []
  ws.on('message', m => frames.push(JSON.parse(m)))
  await once(ws, 'open')
  ws.send(JSON.stringify({
    type: 'hello', nodeId: 'local',
    instances: [{ id: 'worker-a', name: 'Worker A', workspaceRef: workspace, adapterKey: 'test', availableActions: ['run', 'cancel'] }]
  }))
  await eventually(async () => (await api('/instances')).find(i => i.id === 'worker-a' && i.online))

  const project = await api('/projects', { name: '案例 A 工程' })
  await api(`/projects/${project.id}/workspaces`, { instanceId: 'worker-a', workspaceRef: workspace, allowAgentAccess: true })
  const origin = await api('/threads', { projectId: project.id, title: '主控对话' })


  const assignment = (id, dependsOn=[]) => ({ id, instanceId:'worker-a', objective:'生成 ' + id,
    writeScope:id, deliverable:id+'.txt', path:id+'.txt', dependsOn })
  const args = {title:'项目分工', originThreadId:origin.id, allowedInstances:['worker-a'], modelId:'fixture',
    acceptanceCriteria:['合并'], acceptanceChecks:[{kind:'file',criterion:'合并',path:'c.txt'}],
    management:{ endpoint:'交付文件',assignments:[assignment('a'),assignment('b'),assignment('c',['a','b'])] } }
  const goal = await api('/goals', args)
  const read = () => api('/goals/'+goal.id)
  const wait = async n => eventually(async () => {
    const g = await read()
    if (g.status === 'blocked' || g.status === 'failed') throw Error(g.pauseReason ?? g.lastError)
    return g.status==='waiting_dependency' && g.linkedTasks.length===n && g
  })
  const first = await wait(2)
  const deliver = async (a,afterReceipt) => {
    const cmd = await eventually(() => frames.find(fr => fr.command?.runId === a.runId)?.command)
    ws.send(JSON.stringify({type:'receipt', commandId:cmd.id,status:'received'}))
    await eventually(() => frames.some(fr=>fr.type==='receipt_ack' && fr.commandId===cmd.id))
    if(afterReceipt) await afterReceipt()
    writeFileSync(join(workspace,a.path),'test result')
    const event = {key:a.id+'-done',seq:1,kind:'completed',data:{text:'已完成',paths:[a.path]},commandId:cmd.id,runId:a.runId,instanceId:'worker-a'}
    for(let i=0;i<2;i++) ws.send(JSON.stringify({type:'event',event}))
    await eventually(() => f.app.db.prepare('SELECT status FROM runs WHERE id=?').get(a.runId).status==='completed')
  }
  await deliver(first.management.assignments[0])
  await f.app.tickAutomation()
  assert.equal((await read()).linkedTasks.length,2)
  await deliver(first.management.assignments[1])
  const next = await wait(3)
  assert.equal(calls,0)
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM task_dependencies').get().n,2)
  await deliver(next.management.assignments[2])
  await eventually(async () => (await read()).status==='completed')
  assert.equal(calls,1)
  assert.equal((await read()).linkedTasks.length,3)
  for (const count of [1,2]) {
    calls=0
    const checkpoints = Array.from({length:count},(_,i)=>({decision:'判断'+i,impact:'影响下一阶段参数'}))
    const assignments = Array.from({length:count+1},(_,i)=>({...assignment('stage'+count+'-'+i),stage:i}))
    const g = await api('/goals',{ ...args, management:{endpoint:'交付',checkpoints,assignments},
      acceptanceChecks:[{kind:'file',criterion:'合并',path:assignments.at(-1).path}] })
    const latest = () => api('/goals/'+g.id)
    for (let i=0;i<=count;i++) {
      const nextStage = await eventually(async () => {
        const live = await latest()
        if (['failed','blocked'].includes(live.status)) throw Error(live.pauseReason || live.lastError)
        return live.status==='waiting_dependency' && live.management.assignments[i].runId && live
      })
      assert.equal(calls,i)
      if(i!==0) assert.match(nextStage.linkedTasks[0].goal,/保留原始文件[\s\S]+只处理增量/)
      await deliver(nextStage.management.assignments[i],i===0 ? ()=>api('/goals/'+g.id,{expectedRevision:nextStage.revision,appendInstruction:'保留原始文件'},{method:'PATCH'}) : null)
    }
    await eventually(async () => (await latest()).status==='completed')
    assert.equal(calls,count+1)
  }
})
