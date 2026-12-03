import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer, readHostLock } from '../server/index.ts'
import { runConditionChecker } from '../server/automation/checkers.ts'
import { addressAllowed } from '../server/plugins/http.ts'
import { browserLaunchOptions, openBrowserMcp, resetPersistentBrowserProfile } from '../server/plugins/browser-mcp.ts'
import { listInboxEvents } from '../server/automation/event-inbox.ts'
import { spawnSubgoalFromMaintenance } from '../server/goals/index.ts'

async function eventually(fn, label = 'condition') {
  for (let i = 0; i < 250; i++) {
    const v = await fn()
    if (v) return v
    await sleep(15)
  }
  throw new Error('等待超时: ' + label)
}

async function createFixture(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-v18-s2-'))
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function start(override = {}) {
    app = startServer({ port: 0, dataDir: dir, chat: true, ...opts, ...override })
    await once(app.server, 'listening')
    return app
  }
  await start()
  const base = () => 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  async function api(path, body, options = {}) {
    const headers = {
      Authorization: 'Bearer ' + (options.token ?? app.auth.cfg.ownerToken),
      'Content-Type': 'application/json',
      ...options.headers
    }
    const res = await fetch(base() + path, {
      method: options.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, options.status ?? 200, `${path}: ${data.error || res.status}`)
    return data
  }
  return {
    get app() { return app },
    dir,
    base,
    api,
    async reopen(override = {}) {
      await app.close()
      app = null
      return start(override)
    }
  }
}

test('Stage 02: 长期维护初版转维护、健康休眠零调用、忙时事件积压去重、重启恢复、授权子集派生与滚动预算归属', async t => {
  let nowMs = Date.parse('2026-12-03T01:00:00.000Z')
  let modelCallCount = 0
  let holdBusyTurn = null
  const seenEventIds = []
  let subgoalId = null

  const provider = {
    name: 'mock-stage2',
    async generate(prompt) {
      modelCallCount++
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const ev = ctx.currentEvent || {}
      const inbox = Array.isArray(ev.inboxEvents) ? ev.inboxEvents : []
      for (const item of inbox) seenEventIds.push(item.eventId)

      // Subgoal execution: run 1 turn with real home_record evidence and finish cleanly
      if (ev.title && ev.title !== 'AI写作工作台长期维护') {
        subgoalId = ev.goalId
        if (!ctx.toolResults?.length) {
          return {
            action: 'tool',
            tool: 'home_record_save',
            arguments: JSON.stringify({ type: 'note', body: '子目标阶段产物已记录' })
          }
        }
        return {
          action: 'propose_complete',
          text: '子目标已完成阶段检查',
          phase: 'completed',
          usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 }
        }
      }

      // Hold a turn in-flight when requested to test busy-window event arrival
      if (holdBusyTurn) {
        const waiter = holdBusyTurn
        holdBusyTurn = null
        await waiter
      }

      // First turn (bootstrap): spawn an unauthorized subgoal (rejected), then spawn valid subgoal, then complete bootstrap -> enters maintaining/hibernating!
      if (ev.iterationNumber === 1) {
        const results = ctx.toolResults || []
        if (results.length === 0) {
          // Attempt out-of-scope tool subset -> must fail 403
          return {
            action: 'tool',
            tool: 'goal_maintenance_action',
            arguments: JSON.stringify({
              action: 'spawn_subgoal',
              title: '越权子目标',
              goalText: '试图获得未授权工具',
              allowedTools: ['local_files_write']
            })
          }
        }
        if (results.length === 1) {
          assert.equal(results[0].ok, false)
          return {
            action: 'tool',
            tool: 'goal_maintenance_action',
            arguments: JSON.stringify({
              action: 'spawn_subgoal',
              title: '阶段一：初始化写作工作台草稿',
              goalText: '建立写作工作台核心结构',
              allowedTools: ['home_get', 'home_record_save', 'utility_clock'],
              budgetConfig: { maxTotalModelCalls: 5 }
            })
          }
        }
        if (results.length === 2) {
          const created = results.find(r => r.ok === true && r.tool === 'goal_maintenance_action')
          assert.ok(created?.result?.id, 'spawn_subgoal 应成功创建子目标: ' + JSON.stringify(results))
          subgoalId = created.result.id
          return {
            action: 'tool',
            tool: 'home_record_save',
            arguments: JSON.stringify({ type: 'handoff', body: '初版核心框架已就绪，移交长期维护阶段' })
          }
        }
        return {
          action: 'propose_complete',
          text: '初版已完成，进入长期维护待命',
          phase: 'maintaining',
          delayMs: 6 * 60 * 60_000,
          usage: { input_tokens: 120, output_tokens: 60, total_tokens: 180 }
        }
      }

      // Subsequent maintenance turns: consume inbox events and hibernate cleanly
      return {
        action: 'hibernate',
        text: `已处理 ${inbox.length} 条事件，项目健康，继续休眠等待新事件。`,
        hibernateReason: '项目健康，等待下次事件或复查',
        delayMs: 6 * 60 * 60_000,
        usage: { input_tokens: 80, output_tokens: 40, total_tokens: 120 }
      }
    }
  }

  const f = await createFixture(t, { chat: true, chatProvider: provider, clock: () => nowMs })
  const { api } = f
  await api('/chat/policy', { homeContent: true })
  const proj = await api('/projects', { name: 'AI写作工作台' })
  const mainThread = await api('/threads', { projectId: proj.id, title: '主聊' })

  const goal = await api('/goals', {
    title: 'AI写作工作台长期维护',
    goalText: '长期维护 AI 写作工作台，持续优化并响应反馈',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    allowedTools: ['home_get', 'home_record_save', 'utility_clock', 'goal_maintenance_action'],
    budgetConfig: { maxTotalModelCalls: 20, maxIterations: 30 },
    maintenancePolicy: {
      enabled: true,
      phase: 'bootstrap',
      reviewIntervalMs: 6 * 60 * 60_000,
      rollingBudget: { windowMs: 24 * 60 * 60_000, maxModelCalls: 12 },
      allowSubgoalSpawn: true,
      maxActiveSubgoals: 3,
      exploreDirections: ['写作连续性', '自动保存可靠性'],
      eventSubscriptions: ['task.completed']
    }
  })
  assert.equal(goal.status, 'ready')

  // Wait for bootstrap turn to finish -> must NOT become 'completed', must enter waiting_schedule + maintaining + hibernating!
  const afterBootstrap = await eventually(async () => {
    const g = await api('/goals/' + goal.id)
    return g.status === 'waiting_schedule' && g.maintenancePolicy?.phase === 'maintaining' ? g : null
  }, 'bootstrap -> maintaining')
  assert.equal(afterBootstrap.maintenancePolicy.hibernating, true)
  assert.ok(subgoalId, '合法派生子目标已创建')

  // Wait for subgoal to settle and verify its modelCalls propagated to parent budgetUsed!
  await eventually(async () => {
    const sg = await api('/goals/' + subgoalId)
    return ['completed', 'blocked', 'paused'].includes(sg.status) ? sg : null
  }, 'subgoal settled')
  const parentAfterChild = await api('/goals/' + goal.id)
  assert.ok(parentAfterChild.budgetUsed.modelCalls >= 4, '父目标累计用量必须包含派生子目标用量')

  // Idle hibernation window: multiple ticks must produce 0 model calls!
  const callsBeforeIdle = modelCallCount
  nowMs += 30 * 60_000 // +30m (still well before 6h review)
  await f.app.tickAutomation()
  await f.app.tickAutomation()
  assert.equal(modelCallCount, callsBeforeIdle, '休眠空窗期内模型调用必须为 0')

  // Busy-window event backlog: hold a turn busy while sending Event A, Event B, and duplicate Event A!
  let unlockBusy
  holdBusyTurn = new Promise(resolve => { unlockBusy = resolve })
  // First wake with Event-0 to enter busy running state
  await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'issue-0', payload: { title: '触发忙态' } })
  await eventually(async () => (await api('/goals/' + goal.id)).status === 'running', 'goal running')

  // While busy, send Event A, Event B, and duplicate Event A
  const enqA1 = await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'issue-A', payload: { title: 'Issue A' } })
  const enqB = await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'issue-B', payload: { title: 'Issue B' } })
  const enqA2 = await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'issue-A', payload: { title: 'Issue A 重复' } })
  assert.equal(enqA1.inserted, true)
  assert.equal(enqB.inserted, true)
  assert.equal(enqA2.inserted, false, '重复事件 A 必须幂等去重')

  // Release busy turn -> goal finishes Event-0, sees pending inbox events A & B, and immediately drains them!
  unlockBusy()
  await eventually(async () => {
    const events = listInboxEvents(f.app.db, 'goal', goal.id, 20)
    const a = events.find(e => e.eventId === 'issue-A')
    const b = events.find(e => e.eventId === 'issue-B')
    return a?.status === 'acked' && b?.status === 'acked'
  }, 'events A and B both acked')
  assert.equal(seenEventIds.filter(id => id === 'issue-A').length, 1, '事件 A 仅处理一次')
  assert.equal(seenEventIds.filter(id => id === 'issue-B').length, 1, '事件 B 不丢失且已处理')

  // Restart with unacknowledged claimed event -> released back to pending and processed after restart
  f.app.db.prepare(`
    INSERT INTO automation_event_inbox(id,scopeKind,scopeId,source,eventType,eventId,eventKey,projectId,payload,status,claimedBy,claimedAt,createdAt)
    VALUES('evt-crash-1','goal',?,'github','github.issue','issue-C','github:github.issue:issue-C',?,'{}','claimed','dead-iter',?,?)
  `).run(goal.id, proj.id, new Date(nowMs).toISOString(), new Date(nowMs).toISOString())
  await f.reopen({ chat: true, chatProvider: provider, clock: () => nowMs })
  await f.app.tickAutomation()
  await eventually(async () => {
    const events = listInboxEvents(f.app.db, 'goal', goal.id, 20)
    return events.find(e => e.eventId === 'issue-C')?.status === 'acked'
  }, 'issue-C recovered after restart')

  // Rolling budget exhaustion -> enters waiting_schedule until window expires, then auto-recovers after clock advances!
  const beforeRoll = await api('/goals/' + goal.id)
  assert.equal(beforeRoll.status, 'waiting_schedule')
  // Fill rolling window up to maxModelCalls (12)
  const fakeWindow = Array.from({ length: 12 }, () => ({ at: nowMs, modelCalls: 1, toolSteps: 1, totalTokens: 100, unknownUsageCalls: 0 }))
  f.app.db.prepare('UPDATE goals SET rollingUsageJson=? WHERE id=?').run(JSON.stringify(fakeWindow), goal.id)
  await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'issue-after-roll', payload: {} })
  const rollingWaiting = await api('/goals/' + goal.id)
  assert.equal(rollingWaiting.status, 'waiting_schedule')
  assert.match(String(rollingWaiting.pauseReason), /滚动窗口/)
  const callsWhileCapped = modelCallCount
  await f.app.tickAutomation()
  assert.equal(modelCallCount, callsWhileCapped, '滚动预算耗尽期间不执行模型调用')

  // Advance clock past 24h rolling window -> automatically recovers and consumes pending issue-after-roll!
  nowMs += 24 * 60 * 60_000 + 5_000
  await f.app.tickAutomation()
  await eventually(async () => {
    const events = listInboxEvents(f.app.db, 'goal', goal.id, 30)
    return events.find(e => e.eventId === 'issue-after-roll')?.status === 'acked'
  }, 'rolling budget auto recovery')
  assert.ok(modelCallCount > callsWhileCapped)
  const afterRoll = await api('/goals/' + goal.id)
  assert.ok(afterRoll.budgetUsed.modelCalls > beforeRoll.budgetUsed.modelCalls, '滚动窗口恢复后累计用量应增长')

  // Manual pause overrides future events and cascades to active subgoals
  await api('/goals/' + goal.id + '/pause', {})
  assert.equal((await api('/goals/' + goal.id)).status, 'paused')
  await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'issue-while-paused' }, { status: 409 })
})

test('Stage 02: 单宿主锁防重复启动、GitHub ETag 304 零配额轮询、目录快照与工作现场找回', async t => {
  const f = await createFixture(t, { chat: false })
  const { api, dir } = f

  // 1. Single-host lock prevents second scheduler on same dataDir
  const lock = readHostLock(dir)
  assert.ok(lock && lock.pid === process.pid)
  assert.throws(() => startServer({ port: 0, dataDir: dir, chat: false }), /已有运行中的工作台宿主|禁止启动第二个调度器/)

  // 2. Workspace snapshot checker detects real file changes with zero LLM calls
  const workDir = mkdtempSync(join(tmpdir(), 'maoqiu-watch-dir-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  writeFileSync(join(workDir, 'chapter1.md'), '第一章初稿')
  await api('/chat/policy', { readRoots: [workDir] })
  const snap1 = await runConditionChecker({ db: f.app.db, dir, checkerId: 'workspace_snapshot', args: { root: 0 }, projectId: null, threadId: 'main' })
  const snap2 = await runConditionChecker({ db: f.app.db, dir, checkerId: 'workspace_snapshot', args: { root: 0 }, projectId: null, threadId: 'main' })
  assert.equal(snap1.digest, snap2.digest)
  writeFileSync(join(workDir, 'chapter1.md'), '第一章修订版（新增情节）')
  const snap3 = await runConditionChecker({ db: f.app.db, dir, checkerId: 'workspace_snapshot', args: { root: 0 }, projectId: null, threadId: 'main' })
  assert.notEqual(snap1.digest, snap3.digest)

  // 3. GitHub ETag conditional polling (304 Not Modified -> matched: false)
  const local = Object.values(networkInterfaces()).flat().find(n => n?.family === 'IPv4' && !n.internal && addressAllowed(n.address, 'lan'))
  if (local) {
    let ghHits = 0
    const ghServer = createServer((req, res) => {
      ghHits++
      if (req.headers['if-none-match'] === '"etag-v1"') {
        res.writeHead(304, { ETag: '"etag-v1"' }).end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"etag-v1"' })
        .end(JSON.stringify([{ id: 101, title: 'Fix save crash', state: 'open', updated_at: '2026-12-03T01:00:00Z' }]))
    })
    ghServer.listen(0, '0.0.0.0')
    await once(ghServer, 'listening')
    t.after(() => new Promise(resolve => { ghServer.closeAllConnections(); ghServer.close(resolve) }))
    const apiBase = `http://${local.address}:${ghServer.address().port}`
    const gh1 = await runConditionChecker({
      db: f.app.db, dir, checkerId: 'github_events',
      args: { repo: 'demo/mod', kind: 'issues', apiBase, allowLanFixture: true },
      projectId: null, threadId: 'main'
    })
    assert.equal(gh1.matched, true)
    assert.equal(gh1.evidence.items[0].id, '101')
    const gh2 = await runConditionChecker({
      db: f.app.db, dir, checkerId: 'github_events',
      args: { repo: 'demo/mod', kind: 'issues', apiBase, allowLanFixture: true },
      projectId: null, threadId: 'main'
    })
    assert.equal(gh2.matched, false)
    assert.match(gh2.summary, /304 ETag/)
    assert.equal(ghHits, 2)
  }

  // 4. Personal entry: project_work_context returns exact project state & original workThreadId without duplicating threads
  const proj = await api('/projects', { name: 'MC Mod 维护' })
  const thread = await api('/threads', { projectId: proj.id, title: 'Mod 主聊' })
  const goal = await api('/goals', {
    title: 'MC Mod 兼容维护',
    goalText: '保持 1.21 兼容性',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: thread.id,
    maintenancePolicy: { enabled: true, phase: 'maintaining', hibernating: true, hibernateReason: '所有测试通过，等待新版' }
  })
  const provider = {
    name: 'mock-entry',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      if (!ctx.toolResults?.length) {
        return { action: 'tool', tool: 'project_work_context', arguments: JSON.stringify({ projectId: proj.id }) }
      }
      return { action: 'reply', text: JSON.stringify(ctx.toolResults[0].ok ? ctx.toolResults[0].result : ctx.toolResults[0]) }
    }
  }
  await f.reopen({ chat: true, chatProvider: provider })
  const ask = await api('/threads/' + thread.id + '/messages', { text: '上次那个 Mod 维护状态怎么样了？' })
  const reply = await eventually(async () => (await api('/threads/' + thread.id)).messages.find(m => m.data?.replyTo === ask.messageId && m.role === 'assistant'), 'work context reply')
  const parsed = JSON.parse(reply.text)
  assert.equal(parsed.projectId, proj.id)
  assert.equal(parsed.spaceId, proj.spaceId)
  assert.equal(parsed.goals[0].id, goal.id)
  assert.equal(parsed.goals[0].maintenance.hibernating, true)
  assert.equal(parsed.workThreadId, goal.workThreadId)
})

test('Stage 02: 持久化隔离浏览器保留登录状态、拦截并发占用与一键重置撤销', async t => {
  try { browserLaunchOptions() } catch {
    t.skip('当前环境未安装 Chromium/Edge，跳过持久化浏览器实测')
    return
  }
  const seenRequests = []
  const site = createServer((req, res) => {
    const cookie = req.headers.cookie || ''
    seenRequests.push({ url: req.url, loggedIn: cookie.includes('session_token=maoqiu-persisted-ok') })
    if (req.url === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'session_token=maoqiu-persisted-ok; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax'
      }).end('<html><head><title>LoginOK</title></head><body><h1>已登录成功</h1></body></html>')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(`<html><head><title>${cookie.includes('session_token=maoqiu-persisted-ok') ? 'LOGGED_IN' : 'GUEST'}</title></head><body><h1>${cookie.includes('session_token=maoqiu-persisted-ok') ? 'LOGGED_IN' : 'GUEST'}</h1></body></html>`)
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  t.after(() => new Promise(resolve => { site.closeAllConnections(); site.close(resolve) }))
  const origin = `http://127.0.0.1:${site.address().port}`
  const baseDir = mkdtempSync(join(tmpdir(), 'maoqiu-browser-persist-'))
  const profileDir = join(baseDir, 'test-profile')
  t.after(() => rmSync(baseDir, { recursive: true, force: true }))

  const { Client } = await import('@modelcontextprotocol/client')
  async function runSession(path) {
    const bm = await openBrowserMcp(new Set([origin]), undefined, origin, { profileDir })
    const client = new Client({ name: 'test', version: '1.0.0' })
    try {
      await client.connect(bm.transport)
      const nav = await client.callTool({ name: 'browser_navigate', arguments: { url: origin + path } })
      return JSON.stringify(nav)
    } finally {
      await client.close().catch(() => {})
      await bm.close()
    }
  }

  // 1. Login in session 1 -> cookie saved in persistent profile
  await runSession('/login')
  assert.equal(existsSync(profileDir), true)
  assert.equal(seenRequests.some(r => r.url === '/login'), true)

  // 2. Restart browser session 2 -> cookie persisted -> server receives persisted cookie!
  await runSession('/status')
  const statusReq1 = seenRequests.filter(r => r.url === '/status').at(-1)
  assert.equal(statusReq1?.loggedIn, true, '重启后持久化 profile 应保留登录 Cookie')

  // 3. Reset persistent profile -> directory removed -> session 3 is GUEST (cookie revoked!)
  const reset = await resetPersistentBrowserProfile(profileDir, baseDir)
  assert.equal(reset.removed, true)
  await runSession('/status')
  const statusReq2 = seenRequests.filter(r => r.url === '/status').at(-1)
  assert.equal(statusReq2?.loggedIn, false, '重置 profile 后登录 Cookie 必须被彻底撤销')
})

test('Stage 02 收尾验收: 长期维护突破默认终身阈值、显式累计硬限/旧数据兼容、共享父额度零超用与零剩余阻断', async t => {
  let nowMs = Date.parse('2026-12-03T02:00:00.000Z')
  let totalProviderCalls = 0
  const childCallsByTitle = new Map()

  const provider = {
    name: 'mock-budget-closeout',
    async generate(prompt) {
      totalProviderCalls++
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const ev = ctx.currentEvent || {}
      const title = String(ev.title || '')

      // Subgoals attempt to consume 2 model calls via 1 tool step + final reply
      if (title.startsWith('共享子目标')) {
        childCallsByTitle.set(title, (childCallsByTitle.get(title) || 0) + 1)
        if (!ctx.toolResults?.length) {
          return {
            action: 'tool',
            tool: 'utility_clock',
            arguments: JSON.stringify({}),
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
          }
        }
        return {
          action: 'propose_complete',
          text: `${title}完成`,
          phase: 'completed',
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
        }
      }

      if (title === '有限普通目标') {
        return {
          action: 'schedule_next',
          text: '普通目标继续推进',
          delayMs: 10,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
        }
      }

      return {
        action: 'hibernate',
        text: '长期维护本轮检查完成，继续休眠',
        hibernateReason: '项目健康',
        delayMs: 3600_000,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      }
    }
  }

  const f = await createFixture(t, { chat: true, chatProvider: provider, clock: () => nowMs })
  const { api } = f
  const proj = await api('/projects', { name: '共享预算验证项目' })
  const mainThread = await api('/threads', { projectId: proj.id, title: '主聊' })

  // 1. Long-term maintenance WITHOUT explicit cumulative hard limits continues past legacy 30/400/500 defaults
  const longTerm = await api('/goals', {
    title: '无累计硬限的长期维护',
    goalText: '长期维护仅受周期滚动预算约束',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    maintenancePolicy: {
      enabled: true,
      phase: 'bootstrap',
      reviewIntervalMs: 3600_000,
      rollingBudget: { windowMs: 3600_000, maxModelCalls: 5 }
    }
  })
  await eventually(async () => (await api('/goals/' + longTerm.id)).status === 'waiting_schedule', 'longTerm bootstrap settled')
  // Simulate historical cumulative usage exceeding old defaults (30 iters / 400 calls / 500 steps) while rolling window is empty
  f.app.db.prepare('UPDATE goals SET iterationCount=35, budgetUsed=?, rollingUsageJson=? WHERE id=?').run(
    JSON.stringify({ iterations: 35, modelCalls: 420, toolSteps: 520, inputTokens: 1000, outputTokens: 500, totalTokens: 1500, unknownUsageCalls: 0 }),
    '[]',
    longTerm.id
  )
  nowMs += 2 * 3600_000
  await f.app.tickAutomation()
  const afterHighCumulative = await eventually(async () => {
    const g = await api('/goals/' + longTerm.id)
    return g.budgetUsed.modelCalls >= 421 && g.status === 'waiting_schedule' ? g : null
  }, 'longTerm runs past legacy defaults')
  assert.equal(afterHighCumulative.budgetUsed.modelCalls, 421, '无累计硬限的长期维护不得因原默认 30/400/500 永久停止')

  // 2. Ordinary finite goal still stops when hitting default cumulative limit
  const finite = await api('/goals', {
    title: '有限普通目标',
    goalText: '普通有限目标受默认累计上限约束',
    mode: 'goal',
    projectId: proj.id,
    originThreadId: mainThread.id,
    startImmediately: false
  })
  f.app.db.prepare('UPDATE goals SET status=?, iterationCount=30, budgetUsed=?, nextWakeAt=? WHERE id=?').run(
    'ready',
    JSON.stringify({ iterations: 30, modelCalls: 30, toolSteps: 30, inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownUsageCalls: 0 }),
    new Date(nowMs).toISOString(),
    finite.id
  )
  await f.app.tickAutomation()
  const finiteAfter = await eventually(async () => {
    const g = await api('/goals/' + finite.id)
    return g.status === 'budget_paused' ? g : null
  }, 'finite goal hits default cap')
  assert.match(String(finiteAfter.pauseReason), /迭代次数上限/)

  // 3. Explicit cumulative hard limit on maintenance goal MUST stop & rolling reset CANNOT unlock it
  const hardCapped = await api('/goals', {
    title: '显式累计硬限维护目标',
    goalText: '累计最多调用 2 次模型',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    budgetConfig: { maxTotalModelCalls: 2 },
    maintenancePolicy: {
      enabled: true,
      phase: 'bootstrap',
      reviewIntervalMs: 3600_000,
      rollingBudget: { windowMs: 3600_000, maxModelCalls: 10 }
    }
  })
  await eventually(async () => (await api('/goals/' + hardCapped.id)).budgetUsed.modelCalls >= 1, 'hardCapped turn 1')
  await api('/goals/' + hardCapped.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'hc-1' })
  await eventually(async () => (await api('/goals/' + hardCapped.id)).status === 'budget_paused', 'hardCapped hits explicit cap')
  const hardCappedCallsAtLimit = (await api('/goals/' + hardCapped.id)).budgetUsed.modelCalls
  assert.equal(hardCappedCallsAtLimit, 2)
  // Advance 24h so rolling window fully resets -> explicit cumulative hard limit must stay locked!
  nowMs += 24 * 3600_000
  await f.app.tickAutomation()
  const hardCappedAfterReset = await api('/goals/' + hardCapped.id)
  assert.equal(hardCappedAfterReset.status, 'budget_paused', '周期窗口过期绝不能解锁用户明确设定的累计硬限')
  assert.equal(hardCappedAfterReset.budgetUsed.modelCalls, hardCappedCallsAtLimit)
  assert.ok(totalProviderCalls >= hardCappedCallsAtLimit)

  // 4. Legacy goal without cumulativeLimitsExplicit MUST NOT be silently widened
  const legacyGoal = await api('/goals', {
    title: '旧版迁移维护目标',
    goalText: '模拟无 cumulativeLimitsExplicit 的旧数据',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    startImmediately: false,
    maintenancePolicy: { enabled: true, phase: 'maintaining', reviewIntervalMs: 3600_000 }
  })
  const legacyBudget = { ...legacyGoal.budgetConfig }
  delete legacyBudget.cumulativeLimitsExplicit
  f.app.db.prepare('UPDATE goals SET status=?, budgetConfig=?, budgetUsed=?, nextWakeAt=? WHERE id=?').run(
    'waiting_schedule',
    JSON.stringify(legacyBudget),
    JSON.stringify({ iterations: 30, modelCalls: 400, toolSteps: 100, inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownUsageCalls: 0 }),
    new Date(nowMs).toISOString(),
    legacyGoal.id
  )
  await f.app.tickAutomation()
  assert.equal((await api('/goals/' + legacyGoal.id)).status, 'budget_paused', '旧数据无显式来源标记时不得静默放宽限制')

  // 5. Shared parent budget with two concurrent subgoals: strict cap enforcement, zero double-counting, and 0-remaining blocks spawn
  const sharedParent = await api('/goals', {
    title: '共享父额度目标',
    goalText: '测试父子共享预算',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    allowedTools: ['utility_clock', 'home_record_save', 'goal_maintenance_action'],
    budgetConfig: { maxTotalModelCalls: 3, maxTotalSteps: 20 },
    maintenancePolicy: {
      enabled: true,
      phase: 'bootstrap',
      reviewIntervalMs: 6 * 3600_000,
      allowSubgoalSpawn: true,
      maxActiveSubgoals: 3
    }
  })
  await eventually(async () => (await api('/goals/' + sharedParent.id)).status === 'waiting_schedule', 'sharedParent bootstrap')
  const parentAfterBoot = await api('/goals/' + sharedParent.id)
  assert.equal(parentAfterBoot.budgetUsed.modelCalls, 1)

  // Spawn two subgoals competing for the remaining 2 shared model calls (each wants 2 calls -> total demand 4 > remaining 2!)
  const child1 = spawnSubgoalFromMaintenance(f.app.db, f.dir, sharedParent.id, {
    title: '共享子目标A',
    goalText: '任务 A',
    allowedTools: ['utility_clock'],
    budgetConfig: { maxTotalModelCalls: 2 }
  }, { nowMs })
  const child2 = spawnSubgoalFromMaintenance(f.app.db, f.dir, sharedParent.id, {
    title: '共享子目标B',
    goalText: '任务 B',
    allowedTools: ['utility_clock'],
    budgetConfig: { maxTotalModelCalls: 2 }
  }, { nowMs })

  await f.app.tickAutomation()
  await eventually(async () => {
    const c1 = await api('/goals/' + child1.id)
    const c2 = await api('/goals/' + child2.id)
    const terminal = s => ['completed', 'budget_paused', 'paused', 'blocked', 'failed'].includes(s)
    return terminal(c1.status) && terminal(c2.status)
  }, 'both shared subgoals settled')

  const parentFinal = await api('/goals/' + sharedParent.id)
  const c1Final = await api('/goals/' + child1.id)
  const c2Final = await api('/goals/' + child2.id)
  const actualSubCalls = (childCallsByTitle.get('共享子目标A') || 0) + (childCallsByTitle.get('共享子目标B') || 0)
  assert.ok(actualSubCalls <= 2, `两个并行子目标共享剩余 2 次额度，实际调用 ${actualSubCalls} 绝不能超限`)
  assert.equal(parentFinal.budgetUsed.modelCalls, 1 + actualSubCalls, '父账本与实际模型调用必须完全一致，无漏记或双重记账')
  assert.equal(c1Final.budgetUsed.modelCalls + c2Final.budgetUsed.modelCalls, actualSubCalls)
  assert.ok(parentFinal.budgetUsed.modelCalls <= 3, '共享父累计硬限 3 绝不能被突破')

  // Remaining shared budget is now 0 -> spawning another subgoal MUST fail (never Math.max(1, ...))
  assert.throws(
    () => spawnSubgoalFromMaintenance(f.app.db, f.dir, sharedParent.id, {
      title: '共享子目标C-超额',
      goalText: '剩余为0不得派生',
      allowedTools: ['utility_clock']
    }, { nowMs }),
    /无法派生|剩余额度|上限/
  )
})

test('Stage 02 收尾验收: 忙时多事件部分消费与待审批/预算等待不误 ack、转交追踪与恢复续跑', async t => {
  let nowMs = Date.parse('2026-12-03T06:00:00.000Z')
  let turnIndex = 0
  let callsDuringCooldown = 0
  const handledTrace = []

  const provider = {
    name: 'mock-inbox-closeout',
    async generate(prompt) {
      turnIndex++
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const ev = ctx.currentEvent || {}
      const inbox = Array.isArray(ev.inboxEvents) ? ev.inboxEvents : []
      handledTrace.push({ turn: turnIndex, ids: inbox.map(e => e.eventId) })

      if (turnIndex === 1) {
        // Bootstrap -> enter maintaining hibernation
        return {
          action: 'hibernate',
          text: '初始化完成进入休眠',
          hibernateReason: '待命',
          delayMs: 6 * 3600_000,
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      if (turnIndex === 2) {
        // Two events arrived (ev-1 & ev-2): handle ev-1 cleanly, request approval before handling ev-2!
        return {
          action: 'request_approval',
          text: '已处理 ev-1，处理 ev-2 需要用户审批确认',
          handledEventIds: ['ev-1'],
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      if (turnIndex === 3) {
        // After approval/resume, ev-2 is re-delivered and cleanly handled!
        return {
          action: 'hibernate',
          text: '已继续完成 ev-2 处理',
          handledEventIds: inbox.map(e => e.eventId),
          hibernateReason: '事件已全部处理',
          delayMs: 6 * 3600_000,
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      callsDuringCooldown++
      return {
        action: 'hibernate',
        text: '周期恢复后消费待处理事件',
        hibernateReason: '已处理',
        delayMs: 6 * 3600_000,
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
      }
    }
  }

  const f = await createFixture(t, { chat: true, chatProvider: provider, clock: () => nowMs })
  const { api } = f
  const proj = await api('/projects', { name: '事件接续验证项目' })
  const mainThread = await api('/threads', { projectId: proj.id, title: '主聊' })

  const goal = await api('/goals', {
    title: '事件精细消费目标',
    goalText: '测试部分确认、审批中断保留与滚动冷却不自唤醒',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    maintenancePolicy: {
      enabled: true,
      phase: 'bootstrap',
      reviewIntervalMs: 6 * 3600_000,
      rollingBudget: { windowMs: 3600_000, maxModelCalls: 3 }
    }
  })
  await eventually(async () => (await api('/goals/' + goal.id)).status === 'waiting_schedule', 'bootstrap hibernated')

  // Pause briefly so we can enqueue BOTH ev-1 and ev-2 before a single turn claims them together
  f.app.db.prepare(`
    INSERT INTO automation_event_inbox(id,scopeKind,scopeId,source,eventType,eventId,eventKey,projectId,payload,status,createdAt)
    VALUES('in-1','goal',?,'github','github.issue','ev-1','github:github.issue:ev-1',?,'{"n":1}','pending',?),
          ('in-2','goal',?,'github','github.issue','ev-2','github:github.issue:ev-2',?,'{"n":2}','pending',?)
  `).run(goal.id, proj.id, new Date(nowMs).toISOString(), goal.id, proj.id, new Date(nowMs + 1).toISOString())

  await f.app.tickAutomation()
  await eventually(async () => (await api('/goals/' + goal.id)).status === 'waiting_approval', 'goal entered waiting_approval')

  // Verify partial ack: ev-1 is acked, ev-2 MUST remain pending (NOT wrongly acked on waiting_approval)!
  const afterPartial = listInboxEvents(f.app.db, 'goal', goal.id, 20)
  assert.equal(afterPartial.find(e => e.eventId === 'ev-1')?.status, 'acked', '已处理的 ev-1 应确认')
  assert.equal(afterPartial.find(e => e.eventId === 'ev-2')?.status, 'pending', '因等待审批中止的 ev-2 绝不能误标 acked')

  // Resume after user approval -> ev-2 is picked up and acked!
  await api('/goals/' + goal.id + '/pause', {})
  await api('/goals/' + goal.id + '/resume', {})
  await f.app.tickAutomation()
  await eventually(async () => {
    const list = listInboxEvents(f.app.db, 'goal', goal.id, 20)
    return list.find(e => e.eventId === 'ev-2')?.status === 'acked'
  }, 'ev-2 processed after resume')

  // Rolling budget is now 3/3 (exhausted). Enqueue ev-3 -> must stay pending, goal enters waiting_schedule,
  // and repeated ticks during cooldown must NOT spin-wake or lose ev-3!
  await api('/goals/' + goal.id + '/events', { source: 'github', eventType: 'github.issue', eventId: 'ev-3', payload: { n: 3 } })
  const duringCooldown = await api('/goals/' + goal.id)
  assert.equal(duringCooldown.status, 'waiting_schedule')
  assert.match(String(duringCooldown.pauseReason), /滚动窗口/)
  assert.equal(listInboxEvents(f.app.db, 'goal', goal.id, 20).find(e => e.eventId === 'ev-3')?.status, 'pending')

  const callsBeforeTicks = callsDuringCooldown
  await f.app.tickAutomation()
  await f.app.tickAutomation()
  assert.equal(callsDuringCooldown, callsBeforeTicks, '滚动预算冷却期内有待处理事件也不得无限自唤醒空转')

  // Advance clock past 1h rolling window -> auto-recovers and processes ev-3!
  nowMs += 3600_000 + 5_000
  await f.app.tickAutomation()
  await eventually(async () => {
    const list = listInboxEvents(f.app.db, 'goal', goal.id, 20)
    return list.find(e => e.eventId === 'ev-3')?.status === 'acked'
  }, 'ev-3 processed after rolling cooldown expires')
  assert.equal(callsDuringCooldown, 1)
})
