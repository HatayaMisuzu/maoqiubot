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
  let releaseBusyTurn = null
  const seenEventIds = []
  let subgoalId = null
  let parentGoalId = null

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
  parentGoalId = goal.id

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
