import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from '../server/index.ts'
import { addressAllowed } from '../server/plugins/http.ts'
import { chatPolicy, migrateLegacyChatPolicy, rollbackLegacyChatPolicy } from '../server/chat/tools/shared.ts'
import { redactSensitiveText } from '../server/runtime-diagnostics.ts'
import { createSchedule } from '../server/automation/index.ts'
import { createGoal } from '../server/goals/index.ts'
import { stopScopeWork } from '../server/tasks/stop-scope.ts'
import { updateModelSettings, modelSettings } from '../server/chat/model-settings.ts'
import { buildPluginPacks } from '../scripts/build-plugin-packs.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const serverEntryPath = fileURLToPath(new URL('../server/index.ts', import.meta.url))

async function eventually(fn, label = 'condition', timeoutMs = 8000) {
  const end = Date.now() + timeoutMs
  let lastErr
  while (Date.now() < end) {
    try {
      const val = await fn()
      if (val) return val
    } catch (e) {
      lastErr = e
    }
    await sleep(30)
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

async function startFixture(t, opts = {}) {
  const ownsDir = !opts.dataDir
  const dataDir = opts.dataDir || mkdtempSync(join(tmpdir(), 'maoqiu-v19-'))
  const app = startServer({ port: 0, dataDir, chat: true, ...opts })
  await once(app.server, 'listening')
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await app.close()
  }
  t.after(async () => {
    await close()
    if (ownsDir) rmSync(dataDir, { recursive: true, force: true })
  })
  const port = app.server.address().port
  const baseUrl = `http://127.0.0.1:${port}/api/v1`
  const api = async (path, body, { method = body !== undefined ? 'POST' : 'GET', expected = 200 } = {}) => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
    })
    const json = await res.json()
    if (expected !== null) assert.equal(res.status, expected, `${method} ${path}: ${JSON.stringify(json)}`)
    return { status: res.status, body: json }
  }
  return { app, dataDir, port, baseUrl, api, close }
}

test('R1: 新装默认高自主权限 + 旧默认安全幂等迁移、保留自定义限制与回滚', async t => {
  const freshDir = mkdtempSync(join(tmpdir(), 'maoqiu-r1-fresh-'))
  const legacyDir = mkdtempSync(join(tmpdir(), 'maoqiu-r1-legacy-'))
  const customDir = mkdtempSync(join(tmpdir(), 'maoqiu-r1-custom-'))
  t.after(() => {
    rmSync(freshDir, { recursive: true, force: true })
    rmSync(legacyDir, { recursive: true, force: true })
    rmSync(customDir, { recursive: true, force: true })
  })

  // 1) Fresh install -> high-autonomy default
  const fresh = chatPolicy(freshDir)
  assert.equal(fresh.authorizationPreset, 'project_autonomous')
  assert.equal(fresh.homeContent, true)
  assert.equal(fresh.homeSpace, true)
  assert.equal(fresh.routineWrites, true)
  assert.equal(fresh.routineRouting, true)
  assert.equal(fresh.subbotManagement.enabled, true)
  assert.equal(fresh.subbotManagement.allowCreate, true)
  assert.equal(fresh.subbotManagement.allowDeleteArchived, false)
  assert.equal(fresh.subbotManagement.allowPurgeHistory, false)

  // 2) Legacy factory default -> safely migrated & idempotent & reversible
  writeFileSync(
    join(legacyDir, 'chat-policy.json'),
    JSON.stringify({ task: true, memory: true, homeContent: false, homeSpace: false, personalInProject: false, readRoots: ['C:\\docs'], writeRoots: [] })
  )
  const mig1 = migrateLegacyChatPolicy(legacyDir)
  assert.equal(mig1.status, 'migrated')
  assert.equal(mig1.policy.authorizationPreset, 'project_autonomous')
  assert.deepEqual(mig1.policy.readRoots, ['C:\\docs'])
  assert.ok(existsSync(join(legacyDir, 'chat-policy.legacy.bak.json')))
  const mig2 = migrateLegacyChatPolicy(legacyDir)
  assert.equal(mig2.status, 'already_v2')

  const rolled = rollbackLegacyChatPolicy(legacyDir)
  assert.equal(rolled.restored, true)
  assert.equal(rolled.policy.authorizationPreset, 'conservative')
  assert.equal(rolled.policy.routineWrites, false)

  // 3) User with explicit conservative restrictions -> NEVER silently expanded!
  writeFileSync(
    join(customDir, 'chat-policy.json'),
    JSON.stringify({
      task: true,
      memory: true,
      homeContent: false,
      homeSpace: false,
      personalInProject: false,
      routineWrites: false,
      routineRouting: false,
      readRoots: [],
      writeRoots: [],
      subbotManagement: { enabled: false }
    })
  )
  const preserved = migrateLegacyChatPolicy(customDir)
  assert.equal(preserved.status, 'preserved_custom')
  assert.equal(preserved.policy.routineWrites, false)
  assert.equal(preserved.policy.subbotManagement.enabled, false)
  assert.equal(preserved.policy.legacyPolicyConflict, true)
})

test('R2 & R3 & R10: 拒绝非关键审批不取消任务并继续独立工作；高风险仍拦截；审批等待期对象 revision 变化自动失效', async t => {
  let rejectTurnSteps = 0
  let r3SubbotId = ''
  const provider = {
    name: 'mock-r2-r3',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const req = String(ctx.currentUserRequest ?? '')
      const results = ctx.toolResults ?? []
      if (req === '测试拒绝非关键操作后继续独立工作') {
        rejectTurnSteps++
        if (results.length === 0) {
          // High-risk delete triggers approval even under default high autonomy (R10)
          return { action: 'tool', tool: 'utility_daily', arguments: JSON.stringify({ action: 'delete', id: 'item-1' }) }
        }
        if (results.length === 1) {
          assert.equal(results[0].ok, false)
          assert.equal(results[0].rejectedByUser, true)
          // Continue with independent permitted work instead of cancelling!
          return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: '12+30' }) }
        }
        const calcRes = results.find(r => r.tool === 'utility_calculate')
        return { action: 'reply', text: `拒绝项已跳过，独立计算完成=${calcRes?.result?.value}` }
      }
      if (req === '测试旧revision审批失效') {
        if (results.length === 0) {
          return { action: 'tool', tool: 'subbot_manage', arguments: JSON.stringify({ action: 'delete', id: r3SubbotId, confirm: true }) }
        }
        return { action: 'reply', text: '审批核验完成' }
      }
      return { action: 'reply', text: 'ok' }
    }
  }
  const { app, api } = await startFixture(t, { chatProvider: provider })
  const { body: main } = await api('/threads/main')

  // R2 + R10: high-risk delete triggers awaiting_approval -> reject (without cancelTurn) -> job resumes as queued & finishes independent calc!
  const { body: sent } = await api(`/threads/${main.id}/messages`, { text: '测试拒绝非关键操作后继续独立工作' })
  const pending = await eventually(async () => {
    const snap = (await api(`/threads/${main.id}`)).body
    return snap.mainChat.pending.find(p => p.messageId === sent.messageId && p.proposal)
  }, 'approval proposal')
  assert.equal(pending.proposal.tool, 'utility_daily')
  assert.equal(pending.proposal.riskLevel, 'high')

  const { body: rejRes } = await api('/chat/approve', {
    messageId: sent.messageId,
    approvalId: pending.proposal.id,
    approved: false,
    reason: '不要删除旧待办'
  })
  assert.equal(rejRes.status, 'queued')
  assert.equal(rejRes.decision, 'rejected')

  const finalReply = await eventually(async () => {
    const snap = (await api(`/threads/${main.id}`)).body
    return snap.messages.find(m => m.role === 'assistant' && m.data?.replyTo === sent.messageId)
  }, 'continued reply after rejection')
  assert.match(finalReply.text, /独立计算完成=42/)
  assert.ok(rejectTurnSteps >= 3)

  // R3: Create archived subbot -> trigger high-risk delete approval -> externally mutate subbot revision (1 -> 3) -> stale approval rejected with 409!
  const { body: proj } = await api('/projects', { name: 'Revision测试项目' })
  const { body: sub } = await api('/subbots', { displayName: '待检研究员', rolePrompt: '调研', projectIds: [proj.id] })
  r3SubbotId = sub.id
  await api(`/subbots/${sub.id}/lifecycle`, { action: 'archive' })
  const { body: pThread } = await api('/threads', { projectId: proj.id, title: 'R3测试' })
  const { body: sentR3 } = await api(`/threads/${pThread.id}/messages`, { text: '测试旧revision审批失效' })
  const pendR3 = await eventually(async () => {
    const snap = (await api(`/threads/${pThread.id}`)).body
    return snap.mainChat.pending.find(p => p.messageId === sentR3.messageId && p.proposal)
  }, 'R3 approval proposal')

  // Simulate user changing subbot model/config twice while approval is waiting (revision bumps)
  await api(`/subbots/${sub.id}`, { modelMode: 'inherit', rolePrompt: '更新职责v2' }, { method: 'PATCH' })
  await api(`/subbots/${sub.id}`, { rolePrompt: '更新职责v3' }, { method: 'PATCH' })

  // Late approval of stale revision MUST be rejected with 409 and MUST NOT delete the subbot!
  const { status: staleStatus, body: staleBody } = await api(
    '/chat/approve',
    { messageId: sentR3.messageId, approvalId: pendR3.proposal.id, approved: true },
    { expected: 409 }
  )
  assert.equal(staleStatus, 409)
  assert.match(staleBody.error, /旧审批已失效/)
  const subAfter = (await api(`/subbots/${sub.id}`)).body
  assert.notEqual(subAfter.lifecycleState, 'deleted')

  // Verify no leftover inFlight on completed job
  const completedJob = app.db.prepare('SELECT status, inFlight FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(completedJob.status, 'done')
  assert.equal(completedJob.inFlight, null)
})

test('R4 & R13: 三个不同可修复错误不机械终止并可修正成功；job 5 等价空转尽早阻断且统计真实执行与重放', async t => {
  let targetProjectId = ''
  let loopCalls = 0
  const provider = {
    name: 'mock-r4-r13',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const req = String(ctx.currentUserRequest ?? '')
      const results = ctx.toolResults ?? []
      if (req === '测试三个不同参数错误后修正成功') {
        if (results.length === 0) {
          // Error 1: home_get brief in personal main chat without projectId
          return { action: 'tool', tool: 'home_get', arguments: JSON.stringify({ kind: 'brief' }) }
        }
        if (results.length === 1) {
          // Error 2: plugin_review with bogus version string
          return { action: 'tool', tool: 'plugin_review', arguments: JSON.stringify({ id: 'web', version: '9.9.9' }) }
        }
        if (results.length === 2) {
          // Error 3: home_get with invalid kind
          return { action: 'tool', tool: 'home_get', arguments: JSON.stringify({ kind: 'invalid_kind', projectId: targetProjectId }) }
        }
        if (results.length === 3) {
          // Step 4 (would have been killed by old "3 failures -> break" rule!): fix home_get with valid projectId
          return { action: 'tool', tool: 'home_get', arguments: JSON.stringify({ kind: 'brief', projectId: targetProjectId }) }
        }
        if (results.length === 4) {
          // Step 5: fix plugin_review with valid semver matching unique slot!
          return { action: 'tool', tool: 'plugin_review', arguments: JSON.stringify({ id: 'web', version: '1.0.0' }) }
        }
        const briefRes = results.find(r => r.tool === 'home_get' && r.ok === true)
        const reviewRes = results.find(r => r.tool === 'plugin_review' && r.ok === true)
        const hasDigest = Boolean(
          reviewRes?.result?.digest ||
          String(reviewRes?.excerpt ?? '').includes('digest') ||
          String(reviewRes?.result?.excerpt ?? '').includes('digest')
        )
        return {
          action: 'reply',
          text: `已恢复成功：project=${briefRes?.result?.project?.name}，reviewDigest=${hasDigest}`
        }
      }
      if (req === '模拟job5缺Web配置反复自查空转') {
        loopCalls++
        // Repeatedly search empty catalog or retry unconfigured web__search (like job 5's 45-step loop)
        if (loopCalls === 1) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'AI models 2026' }) }
        }
        return { action: 'tool', tool: 'tool_catalog_search', arguments: JSON.stringify({ query: 'nonexistent_magic_tool_xyz' }) }
      }
      return { action: 'reply', text: 'ok' }
    }
  }
  const { app, api } = await startFixture(t, { chatProvider: provider })
  await api('/chat/policy', { pluginCreator: true })
  const { body: proj } = await api('/projects', { name: 'R4跨项目目标' })
  targetProjectId = proj.id
  const { body: main } = await api('/threads/main')

  // R4: 3 different fixable errors must NOT abort the turn; corrected home_get(projectId) & plugin_review(semver) succeed!
  const { body: sentR4 } = await api(`/threads/${main.id}/messages`, { text: '测试三个不同参数错误后修正成功' })
  const replyR4 = await eventually(async () => {
    const snap = (await api(`/threads/${main.id}`)).body
    return snap.messages.find(m => m.role === 'assistant' && m.data?.replyTo === sentR4.messageId)
  }, 'R4 recovered reply')
  assert.match(replyR4.text, /project=R4跨项目目标/)
  assert.match(replyR4.text, /reviewDigest=true/)

  // R13: Job 5 equivalent spin-loop MUST terminate early (< 10 calls, NOT 45!) and track actualExecutions vs receiptReplays separately!
  const { body: sentR13 } = await api(`/threads/${main.id}/messages`, { text: '模拟job5缺Web配置反复自查空转' })
  const replyR13 = await eventually(async () => {
    const snap = (await api(`/threads/${main.id}`)).body
    return snap.messages.find(m => m.role === 'assistant' && m.data?.replyTo === sentR13.messageId)
  }, 'R13 early loop stop reply')
  assert.ok(loopCalls <= 8, `loop guard must stop early, got ${loopCalls} calls`)
  const stats = replyR13.data?.executionStats
  assert.ok(stats, 'assistant message must record executionStats')
  assert.ok(stats.receiptReplays >= 1, 'receiptReplays must be tracked separately from actualExecutions')
  assert.ok(stats.actualExecutions < stats.toolAttempts, 'actualExecutions must be less than total toolAttempts')
  assert.ok(stats.blockedDependencies.some(d => d.capability === 'web_search'), 'blockedDependencies must identify web_search')
  const job13 = app.db.prepare('SELECT status, inFlight FROM chat_jobs WHERE messageId=?').get(sentR13.messageId)
  assert.equal(job13.status, 'done')
  assert.equal(job13.inFlight, null)
})

test('R5 & R14: 新装 Web 默认启用且区分读页/搜索两层依赖；配置后真实搜索与读页成功；显式禁用跨重启保留', async t => {
  const localLan = Object.values(networkInterfaces())
    .flat()
    .find(n => n?.family === 'IPv4' && !n.internal && addressAllowed(n.address, 'lan'))
  let searchHits = 0
  let searxEndpoint = null
  if (localLan) {
    const mockWeb = createServer((req, res) => {
      if (req.url?.startsWith('/search')) {
        searchHits++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            results: [{ url: 'https://example.org/ai-report-2026', title: '2026 AI 模型综合评测', content: '覆盖主流大模型与低成本 API' }]
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(r => mockWeb.listen(0, localLan.address, r))
    t.after(() => {
      mockWeb.closeAllConnections?.()
      return new Promise(r => mockWeb.close(r))
    })
    searxEndpoint = `http://${localLan.address}:${mockWeb.address().port}/search`
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-r14-'))
  const f1 = await startFixture(t, { dataDir })
  let f2 = null
  t.after(async () => {
    await f1.close()
    if (f2) await f2.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // Fresh install: web is enabled & readReady=true, but searchReady=false (honest 2-layer diagnostic!)
  const pluginsFresh = (await f1.api('/chat/plugins')).body
  const webFresh = pluginsFresh.plugins.find(p => p.id === 'web')
  assert.equal(webFresh.enabled, true)
  assert.equal(webFresh.loaded, true)
  assert.equal(pluginsFresh.summary.webDiagnostics.readReady, true)
  assert.equal(pluginsFresh.summary.webDiagnostics.searchReady, false)
  assert.match(pluginsFresh.summary.webDiagnostics.searchBlockedReason, /Brave|SearXNG/)

  if (searxEndpoint) {
    await f1.api('/chat/plugins', {
      action: 'configure',
      id: 'web',
      config: { provider: 'searxng', endpoint: searxEndpoint, privateLan: true }
    })
    const pluginsReady = (await f1.api('/chat/plugins')).body
    assert.equal(pluginsReady.summary.webDiagnostics.searchReady, true)
    const testRes = (await f1.api('/chat/plugins', { action: 'test', id: 'web', input: { kind: 'search', value: 'AI 模型' } })).body
    assert.equal(testRes.ok, true)
    assert.equal(testRes.results.length, 1)
    assert.equal(searchHits, 1)
  }

  // Explicitly disable web -> persists across server restart!
  await f1.api('/chat/plugins', { action: 'disable', id: 'web' })
  await f1.close()

  f2 = await startFixture(t, { dataDir })
  const pluginsAfterRestart = (await f2.api('/chat/plugins')).body
  const webAfter = pluginsAfterRestart.plugins.find(p => p.id === 'web')
  assert.equal(webAfter.enabled, false)
  assert.equal(webAfter.explicitlyDisabled, true)
  assert.equal(pluginsAfterRestart.summary.webDiagnostics.searchReady, false)
  assert.equal(pluginsAfterRestart.summary.webDiagnostics.readReady, false)
})

test('R15: 缺 keyEnv 非活动模型 discover 不发 HTTP 且不改 activeId；select 缺 keyEnv 拒绝并保留原模型', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-r15-'))
  let upstreamHits = 0
  const fakeApi = createServer((_req, res) => {
    upstreamHits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'model-a' }] }))
  })
  await new Promise(r => fakeApi.listen(0, '127.0.0.1', r))
  t.after(() => {
    fakeApi.closeAllConnections?.()
    return new Promise(r => fakeApi.close(r))
  })
  const baseUrl = `http://127.0.0.1:${fakeApi.address().port}/v1`

  delete process.env.MAOQIU_MODEL_KEY_MISSING_TEST
  const saved = updateModelSettings(dataDir, {
    action: 'save',
    name: '独立星驰缺失Key',
    protocol: 'openai-compatible',
    baseUrl,
    model: 'xingchi-1',
    keyEnv: 'MAOQIU_MODEL_KEY_MISSING_TEST',
    structured: true
  })
  const missingEntry = saved.models.find(m => m.name === '独立星驰缺失Key')
  assert.equal(saved.activeId, 'codex')
  assert.equal(missingEntry.configStatus, 'missing_key_env')
  assert.equal(missingEntry.keyEnvMissing, true)

  // Attempting to select missing-key model MUST fail with 409 BEFORE mutating activeId!
  assert.throws(
    () => updateModelSettings(dataDir, { action: 'select', id: missingEntry.id }),
    /MAOQIU_MODEL_KEY_MISSING_TEST.*保留原主聊模型/
  )
  assert.equal(modelSettings(dataDir).activeId, 'codex')

  // Discover twice via HTTP API -> both fail locally with 409 BEFORE any HTTP request, activeId stays codex!
  const f = await startFixture(t, { dataDir })
  t.after(async () => {
    await f.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  await f.api('/chat/models/discover', { id: missingEntry.id }, { expected: 409 })
  await f.api('/chat/models/discover', { id: missingEntry.id }, { expected: 409 })
  assert.equal(upstreamHits, 0, 'discover on missing keyEnv must NOT issue HTTP requests')
  assert.equal((await f.api('/chat/models')).body.activeId, 'codex')
})

test('R8 & R12: 通用动态空间适配非优惠多类项目；首轮未验收前不触发后续计划，验收后激活，范围化停止精确阻断且不影响其他项目', async t => {
  let nowMs = Date.parse('2026-12-04T07:55:00+08:00')
  const { app, api } = await startFixture(t, {
    clock: () => nowMs,
    chatProvider: { name: 'mock-r8', async generate(prompt) {
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const receipt = input.toolResults?.find(item => item.tool === 'home_record_save' && item.ok)
      if (!receipt) return { action: 'tool', tool: 'home_record_save',
        arguments: JSON.stringify({ type: 'note', body: '首轮证据已归档' }) }
      return { action: 'propose_complete', text: '首轮成果已验收', evidence: [{ evidenceKind: 'home_record', refId: receipt.result.id }] }
    } }
  })
  const { body: main } = await api('/threads/main')

  // R12: Non-AI, non-deals generic project (Minecraft Mod issue tracker) via custom dynamic fields!
  const { body: mcProj } = await api('/projects', { name: 'Minecraft Mod 问题跟踪' })
  const { body: mcSpace } = await api(`/spaces/${mcProj.spaceId}`)
  const customFields = [
    { id: 'modName', name: 'Mod 名称', type: 'text' },
    { id: 'mcVersion', name: 'MC 版本', type: 'text' },
    { id: 'severity', name: '严重级别', type: 'select', options: ['崩溃', '兼容冲突', '性能'] },
    { id: 'status', name: '处理状态', type: 'select', options: ['待排查', '已修复'] }
  ]
  const { body: updatedSpace } = await api(`/spaces/${mcSpace.id}/changes`, {
    mode: 'apply',
    expectedRevision: mcSpace.revision,
    operations: [{ op: 'createCollection', collection: { id: 'mc_issues', name: 'Mod 问题单', fields: customFields } }]
  })
  assert.ok(updatedSpace.structure.collections.some(c => c.id === 'mc_issues'))
  const { body: e1 } = await api('/collections/mc_issues/entries/upsert', {
    sourceKey: 'mod:sodium:1.21.4:crash-1',
    upsert: true,
    values: { modName: 'Sodium', mcVersion: '1.21.4', severity: '崩溃', status: '待排查' }
  })
  const { body: e1Dup } = await api('/collections/mc_issues/entries/upsert', {
    sourceKey: 'mod:sodium:1.21.4:crash-1',
    upsert: true,
    values: { modName: 'Sodium', mcVersion: '1.21.4', severity: '崩溃', status: '已修复' }
  })
  assert.equal(e1Dup.id, e1.id, 'stable sourceKey upsert must deduplicate')
  const mcEntries = (await api('/collections/mc_issues/entries')).body.items
  assert.equal(mcEntries.length, 1)
  assert.equal(mcEntries[0].values.status, '已修复')

  // R8: Create two projects: projTarget (with first-round goal + deferred daily schedule) and projOther (independent active schedule)
  const { body: projTarget } = await api('/projects', { name: '目标研究项目' })
  const { body: projOther } = await api('/projects', { name: '独立保留项目' })
  const { body: tTarget } = await api('/threads', { projectId: projTarget.id, title: '目标线程' })
  const { body: tOther } = await api('/threads', { projectId: projOther.id, title: '独立线程' })

  const goal = createGoal(app.db, app.dataDir, {
    title: '首轮研究成果验收',
    goalText: '完成首轮调研并交付报告',
    projectId: projTarget.id,
    originThreadId: tTarget.id,
    startImmediately: false,
    allowedTools: ['home_record_save']
  }, { nowMs })
  const deferredSched = createSchedule(app.db, app.dataDir, {
    name: '目标项目每日更新',
    projectId: projTarget.id,
    originThreadId: tTarget.id,
    actionKind: 'reminder',
    instruction: '每日更新情报',
    triggerKind: 'cron',
    triggerConfig: { cron: '0 8 * * *' },
    timezone: 'Asia/Shanghai',
    deferUntilGoalAccepted: goal.id
  }, { nowMs })
  const otherSched = createSchedule(app.db, app.dataDir, {
    name: '独立项目每日提醒',
    projectId: projOther.id,
    originThreadId: tOther.id,
    actionKind: 'reminder',
    instruction: '独立提醒',
    triggerKind: 'cron',
    triggerConfig: { cron: '0 8 * * *' },
    timezone: 'Asia/Shanghai'
  }, { nowMs })

  assert.equal(deferredSched.state, 'paused', 'deferred schedule MUST start paused before first acceptance')
  assert.equal(otherSched.state, 'active')

  // Advance clock past 08:00 -> deferred schedule MUST NOT trigger, while otherSched triggers!
  nowMs = Date.parse('2026-12-04T08:05:00+08:00')
  await app.tickAutomation()
  const occsBeforeAccept = app.db.prepare('SELECT id FROM automation_occurrences WHERE scheduleId=?').all(deferredSched.id)
  assert.equal(occsBeforeAccept.length, 0, 'deferred schedule must NOT run before first acceptance')
  const otherOccs = app.db.prepare('SELECT id FROM automation_occurrences WHERE scheduleId=?').all(otherSched.id)
  assert.equal(otherOccs.length, 1, 'independent project schedule runs normally')

  // First acceptance completes -> activateDeferredSchedulesForGoal activates the daily schedule!
  await api(`/automations/schedules/${deferredSched.id}/resume`, {}, { expected: 409 })
  await api(`/goals/${goal.id}/resume`, {})
  await app.tickAutomation()
  await eventually(() => app.db.prepare("SELECT 1 FROM goals WHERE id=? AND status='completed'").get(goal.id), '实际 Goal 验收')
  const schedAfterAccept = app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(deferredSched.id)
  assert.equal(schedAfterAccept.state, 'active')

  // Next day 08:05 -> now deferred schedule triggers!
  nowMs = Date.parse('2026-12-05T08:05:00+08:00')
  await app.tickAutomation()
  const occsAfterAccept = app.db.prepare('SELECT id FROM automation_occurrences WHERE scheduleId=?').all(deferredSched.id)
  assert.equal(occsAfterAccept.length, 1, 'activated schedule runs on next due tick')

  // Scoped stop on projTarget -> stops goal & schedule, preserves data, does NOT touch projOther!
  const stopReceipt = stopScopeWork(app.db, app.dataDir, { projectId: projTarget.id, mode: 'stop' })
  assert.equal(stopReceipt.verifiedClear, true)
  assert.equal(stopReceipt.preservedData, true)
  assert.ok(stopReceipt.stoppedSchedules.includes(deferredSched.id))
  assert.equal(app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(otherSched.id).state, 'active')
  assert.ok(app.db.prepare('SELECT id FROM projects WHERE id=?').get(projTarget.id), 'project data must be preserved')

  // Advance clock another day -> stopped schedule NEVER fires again!
  nowMs = Date.parse('2026-12-06T08:05:00+08:00')
  await app.tickAutomation()
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(deferredSched.id).n, 1)
  assert.ok(main.id)
})

test('R16 & R17 & R18: 调度器真故障隔离不击穿独立 worker、致命 DB 报错可诊断、登录 ticket 不进 stdout 且脱敏完好', async t => {
  let syncFaultHits = 0
  let asyncFaultHits = 0
  let fatalSeen = null
  const { api, dataDir } = await startFixture(t, {
    chat: false,
    onFatalError: info => { fatalSeen = info },
    faultHooks: {
      'apiBots.tick': () => {
        syncFaultHits++
        throw new Error('injected sync tick failure with Bearer sk-secret123456789012')
      },
      'automation.tick': async () => {
        asyncFaultHits++
        throw new Error('injected async rejection with /login?ticket=leakedTicketValue999')
      }
    }
  })

  // Let scheduler run multiple 500ms ticks -> server stays alive & serves HTTP normally!
  await sleep(700)
  const diag = (await api('/diagnostics/runtime')).body
  assert.ok(syncFaultHits >= 1, 'sync fault hook ran inside real 500ms scheduler')
  assert.ok(asyncFaultHits >= 1, 'async fault hook ran inside real 500ms scheduler')
  assert.equal(fatalSeen, null, 'recoverable faults must NOT trigger fatal shutdown')
  assert.ok(diag.workers.some(w => w.name === 'nodes.flush' && w.okCount >= 1), 'independent worker kept running despite neighbor faults')
  assert.ok(diag.workers.some(w => w.name === 'broadcast' && w.okCount >= 1))

  // Check diagnostics log file redaction (R18)
  const logRaw = readFileSync(diag.logPath, 'utf8')
  assert.equal(logRaw.includes('sk-secret123456789012'), false, 'runtime.log must redact API keys')
  assert.equal(logRaw.includes('leakedTicketValue999'), false, 'runtime.log must redact login tickets')
  assert.match(redactSensitiveText('GET /login?ticket=abc1234567890 Bearer tok_1234567890'), /\[REDACTED\]/)

  // Standalone server process launch (R18): stdout must NOT leak /login?ticket=..., but 0600 file contains working one-time login URL!
  const cliDir = mkdtempSync(join(tmpdir(), 'maoqiu-r18-cli-'))
  t.after(() => rmSync(cliDir, { recursive: true, force: true }))
  const child = spawn(process.execPath, [serverEntryPath], {
    env: { ...process.env, MAOQIU_DATA: cliDir, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
  t.after(() => {
    try { child.kill('SIGTERM') } catch {}
  })

  await eventually(() => stdout.includes('小毛球工作台已就绪') && existsSync(join(cliDir, 'login-ticket.local.json')), 'standalone server ready')
  assert.equal(stdout.includes('?ticket='), false, 'stdout MUST NOT contain /login?ticket=...')
  assert.equal(stderr.includes('?ticket='), false, 'stderr MUST NOT contain /login?ticket=...')

  const ticketInfo = JSON.parse(readFileSync(join(cliDir, 'login-ticket.local.json'), 'utf8'))
  assert.match(ticketInfo.url, /\/login\?ticket=/)
  // One-time login works and immediately invalidates & cleans up the ticket file!
  const loginRes = await fetch(ticketInfo.url, { redirect: 'manual' })
  assert.equal(loginRes.status, 303)
  assert.match(String(loginRes.headers.get('set-cookie') ?? ''), /maoqiu=/)
  assert.equal(existsSync(join(cliDir, 'login-ticket.local.json')), false, 'ticket file must be deleted right after use')
  const replayRes = await fetch(ticketInfo.url, { redirect: 'manual' })
  assert.equal(replayRes.status, 403, 'used login ticket must not work a second time')

  child.kill('SIGTERM')
  await once(child, 'exit')
  assert.ok(dataDir)
})

test('17.1 全链路 E2E: 脱离 Muse 零逐项审批完成 AI 模型与 Agent 情报研究中心（项目/空间/规范/小毛球派发/联网入库/五项交付/验收激活计划/完整停止）', async t => {
  const localLan = Object.values(networkInterfaces())
    .flat()
    .find(n => n?.family === 'IPv4' && !n.internal && addressAllowed(n.address, 'lan'))
  let searxEndpoint = null
  if (localLan) {
    const searchServer = createServer((req, res) => {
      if (req.url?.startsWith('/search')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            results: [
              { url: 'https://models.example.org/2026-matrix', title: '2026 主流大模型综合对比', content: '覆盖 GPT/Claude/Gemini/DeepSeek 能力与定价' },
              { url: 'https://agents.example.org/2026-arch', title: '2026 Agent 框架与架构演进', content: '多 Agent 协作、工具按需发现、上下文预算' }
            ]
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(r => searchServer.listen(0, localLan.address, r))
    t.after(() => {
      searchServer.closeAllConnections?.()
      return new Promise(r => searchServer.close(r))
    })
    searxEndpoint = `http://${localLan.address}:${searchServer.address().port}/search`
  }

  let projectId = ''
  let collectionId = ''
  let researcherId = ''
  let delegatedTaskId = ''
  let goalId = ''
  let deferredScheduleId = ''
  let approvalCount = 0
  const researchTool = 'web_research__source_table'
  const updateUrl = 'https://models.example.org/2026-update'
  const researcherReceipts = new Set()
  const researcherDeliverables = new Set()

  const provider = {
    name: 'mock-research-center-e2e',
    async generate(prompt, _attachments, wire) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const req = String(ctx.currentUserRequest ?? '')
      const results = ctx.toolResults ?? []

      if (ctx.currentEvent?.kind === 'goal_turn') {
        const record = results.find(r => r.tool === 'home_record_save' && r.ok)
        if (record) return { action: 'propose_complete', text: '已回读并校验五项成果',
          evidence: [{ evidenceKind: 'home_record', refId: record.result.id }] }
        const listed = results.find(r => r.tool === 'deliverable_list' && r.ok)
        if (!listed) return { action: 'tool', tool: 'deliverable_list', arguments: '{"compact":true}' }
        const verified = results.filter(r => r.tool === 'deliverable_verify' && r.ok && r.result?.ok === true)
        if (listed.result.items.length !== 5) return { action: 'block', text: '等待五项实际交付' }
        for (const receipt of verified) {
          const item = listed.result.items.find(item => item.id === receipt.result.id)
          assert.ok(item, '验收回执必须属于本轮列出的交付物')
          assert.ok(receipt.result.liveVerification.excerpt.includes(item.title), '主毛球必须回读每份实际交付内容，而非只数文件')
          assert.match(receipt.result.liveVerification.excerpt, /models\.example\.org\/2026-matrix/)
          assert.match(receipt.result.liveVerification.excerpt, /agents\.example\.org\/2026-arch/)
        }
        if (verified.length < 5) return { action: 'tool', tool: 'deliverable_verify',
          arguments: JSON.stringify({ id: listed.result.items[verified.length].id }) }
        return { action: 'tool', tool: 'home_record_save', arguments: JSON.stringify({
          type: 'note', body: listed.result.items.map(item => item.id).join('\n')
        }) }
      }

      if (ctx.currentEvent?.kind === 'automation_turn') {
        const sources = results.find(r => r.tool === researchTool && r.ok)
        if (!sources) {
          if (!results.some(r => r.tool === 'tool_schema_read')) {
            return { action: 'tool', tool: 'tool_schema_read', arguments: JSON.stringify({ name: researchTool }) }
          }
          assert.ok(wire.tools.some(tool => tool.name === researchTool))
          return { action: 'tool', tool: researchTool, arguments: JSON.stringify({ sources: [
            { url: updateUrl + '?utm_source=fixture', title: '例行研究更新', retrievedAt: '2026-12-04T00:00:00Z' },
            { url: updateUrl + '#evidence', title: '研究更新副本', retrievedAt: '2026-12-04T00:00:00Z' }
          ] }) }
        }
        assert.equal(sources.result.data.sources.length, 1)
        const sourceUrl = sources.result.data.sources[0].canonicalUrl
        assert.equal(sourceUrl, updateUrl)
        const entry = results.find(r => r.tool === 'home_collection_entries' && r.ok)
        if (!entry) return { action: 'tool', tool: 'home_collection_entries', arguments: JSON.stringify({
          action: 'upsert', id: collectionId, sourceKey: sourceUrl,
          values: { title: '例行研究更新', sourceUrl, status: '已核实' }
        }) }
        return { action: 'reply', text: '已核实并入库本日研究更新' }
      }

      // Subbot execution branch (researcher subbot runs real web__search when LAN fixture present, writes collection entry & creates 5 deliverables!)
      if (ctx.subbotIdentity?.id) {
        // The model context intentionally retains only six recent receipts.
        // Keep this deterministic provider's plan from replaying completed work
        // when search + collection + five deliverables exceed that window.
        for (const receipt of results.filter(r => r.ok === true)) {
          researcherReceipts.add(receipt.tool)
          if (receipt.tool === 'deliverable_create' && receipt.result?.id) researcherDeliverables.add(receipt.result.id)
        }
        const searchStepCount = searxEndpoint ? 1 : 0
        if (searxEndpoint && !researcherReceipts.has('web__search')) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: '2026 AI models low cost API agent architecture' }) }
        }
        if (!researcherReceipts.has('home_collection_entries')) {
          return {
            action: 'tool',
            tool: 'home_collection_entries',
            arguments: JSON.stringify({
              id: collectionId,
              action: 'upsert',
              sourceKey: 'https://models.example.org/2026-matrix',
              values: {
                title: '2026 主流大模型综合对比',
                vendor: 'Multi-Vendor',
                category: '模型对比',
                version: '2026-12',
                pricing: '低成本 API 清单已核实',
                capabilities: '工具调用/长上下文/多模态',
                sourceUrl: 'https://models.example.org/2026-matrix',
                sourceType: '公开检索',
                status: '已核实',
                verifiedAt: '2026-12-04'
              }
            })
          }
        }
        const titles = [
          '模型综合对比',
          '低成本 API 清单',
          'Agent 能力与架构',
          '可借鉴技术功能清单',
          '中文综合报告'
        ]
        const dlvDone = researcherDeliverables.size
        if (dlvDone < titles.length) {
          return {
            action: 'tool',
            tool: 'deliverable_create',
            arguments: JSON.stringify({
              title: titles[dlvDone],
              format: 'md',
              content: `# ${titles[dlvDone]}\n\n来源：https://models.example.org/2026-matrix 与 https://agents.example.org/2026-arch\n已核实测试夹具资料。`
            })
          }
        }
        return { action: 'reply', text: `已完成${searchStepCount ? '联网检索、' : ''}情报库入库与 5 项正式交付物。` }
      }

      // Main Maoqiu orchestration branch (running directly in personal main chat with ZERO approvals!)
      if (req.includes('建立 AI 模型与 Agent 情报研究中心')) {
        const spaceSetup = results.find(r => r.tool === 'home_dynamic_space_setup' && r.ok === true)
        if (!spaceSetup) {
          return {
            action: 'tool',
            tool: 'home_dynamic_space_setup',
            arguments: JSON.stringify({
              action: 'setup',
              projectName: 'AI 模型与 Agent 情报研究中心',
              topic: 'AI 模型与 Agent 情报研究',
              template: 'research',
              collectionName: '模型与Agent情报库',
              deferSchedule: true
            })
          }
        }
        projectId = spaceSetup.result.projectId
        collectionId = spaceSetup.result.collectionId
        deferredScheduleId = spaceSetup.result.scheduleId
        if (!results.some(r => r.tool === 'project_spec_manage' && r.ok === true)) {
          return {
            action: 'tool',
            tool: 'project_spec_manage',
            arguments: JSON.stringify({
              action: 'create',
              projectId,
              category: 'constraint',
              title: '研究中心规则',
              body: '仅使用内部小毛球（模型 inherit），禁止外部工作 Agent、消费、注册及修改项目源码；先首次调查验收再启用日/周计划。'
            })
          }
        }
        const subCreated = results.find(r => r.tool === 'subbot_manage' && r.ok === true)
        if (!subCreated) {
          return {
            action: 'tool',
            tool: 'subbot_manage',
            arguments: JSON.stringify({
              action: 'create',
              displayName: '情报研究员',
              rolePrompt: '负责联网调研、情报入库与五项成果交付',
              modelMode: 'inherit',
              projectIds: [projectId]
            })
          }
        }
        researcherId = subCreated.result.id
        const goalCreated = results.find(r => r.tool === 'goal_manage' && r.ok === true)
        if (!goalCreated) {
          return {
            action: 'tool',
            tool: 'goal_manage',
            arguments: JSON.stringify({
              action: 'create',
              projectId,
              title: '首轮 AI 模型与 Agent 情报研究与五项交付',
              goalText: '完成首轮调研、情报入库与五项交付验收',
              executorBotId: 'main',
              startImmediately: false,
              allowedTools: ['deliverable_list', 'deliverable_verify', 'home_record_save']
            })
          }
        }
        goalId = goalCreated.result.id
        const delegated = results.find(r => r.tool === 'task_delegate' && r.ok === true)
        if (!delegated) {
          return {
            action: 'tool',
            tool: 'task_delegate',
            arguments: JSON.stringify({
              projectId,
              instanceId: researcherId,
              goal: '执行首轮公开检索、写入情报库并产出五项交付物'
            })
          }
        }
        delegatedTaskId = delegated.result.taskId ?? delegated.result.task?.id ?? ''
        return {
          action: 'reply',
          text: `研究中心已就绪并已派发给内部研究员 ${researcherId}（任务 ${delegatedTaskId}），后续每日计划暂缓至首轮验收后启用。`
        }
      }

      if (req.includes('停止整个研究中心项目任务')) {
        const stopRes = results.find(r => r.tool === 'project_work_stop' && r.ok === true)
        if (!stopRes) {
          return {
            action: 'tool',
            tool: 'project_work_stop',
            arguments: JSON.stringify({ projectId, mode: 'stop', reason: '用户明确停止本次研究中心项目' })
          }
        }
        return { action: 'reply', text: `已完整停止研究中心关联目标、计划与任务（verifiedClear=${stopRes.result?.verifiedClear}），所有资料已保留。` }
      }

      return { action: 'reply', text: 'ok' }
    }
  }

  let nowMs = Date.parse('2026-12-04T12:15:00+08:00')
  const { app, api, baseUrl } = await startFixture(t, { chatProvider: provider, clock: () => nowMs })

  if (searxEndpoint) {
    await api('/chat/plugins', {
      action: 'configure',
      id: 'web',
      config: { provider: 'searxng', endpoint: searxEndpoint, privateLan: true }
    })
  }

  // Track if ANY approval card ever appears during the entire autonomous flow
  const main = (await api('/threads/main')).body
  const sent = (
    await api(`/threads/${main.id}/messages`, {
      text: '请在毛球之家建立 AI 模型与 Agent 情报研究中心，仅使用主毛球与内部小毛球（模型 inherit），先完成首次调查入库及五项交付，验收后再开启日更新。'
    })
  ).body

  const setupReply = await eventually(async () => {
    const snap = (await api(`/threads/${main.id}`)).body
    if (snap.mainChat.pending.some(p => p.status === 'awaiting_approval')) approvalCount++
    return snap.messages.find(m => m.role === 'assistant' && m.kind === 'message' && m.data?.replyTo === sent.messageId)
  }, 'autonomous research setup reply', 12_000)

  assert.equal(approvalCount, 0, 'autonomous internal research setup MUST require 0 manual approvals')
  assert.ok(projectId && collectionId && researcherId && delegatedTaskId && goalId && deferredScheduleId)
  assert.match(setupReply.text, /研究中心已就绪/)

  // Verify researcher subbot actually received & completed the delegated task with real web__search, collection upsert, and 5 deliverables!
  await eventually(async () => {
    const row = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(delegatedTaskId)
    if (row?.status !== 'completed') assert.fail(JSON.stringify({
      task: app.db.prepare('SELECT status,workThreadId FROM tasks WHERE id=?').get(delegatedTaskId),
      runs: app.db.prepare('SELECT * FROM runs WHERE taskId=?').all(delegatedTaskId),
      messages: app.db.prepare('SELECT text,data FROM messages WHERE taskId=? ORDER BY rowid DESC LIMIT 3').all(delegatedTaskId)
    }))
    return row?.status === 'completed'
  }, 'researcher subbot task completed', 12_000)

  const entries = (await api(`/collections/${collectionId}/entries`)).body.items
  assert.equal(entries.length, 1, 'researcher must have written verified source into research collection')
  assert.equal(entries[0].values.vendor, 'Multi-Vendor')
  // Verify NO coupon/deal fields exist in the research collection!
  const space = (await api(`/spaces/${(await api(`/projects/${projectId}`)).body.spaceId}`)).body
  const col = space.structure.collections.find(c => c.id === collectionId)
  assert.equal(col.fields.some(f => f.id === 'favorite' || f.id === 'deadline'), false, 'research space must NOT force promo/coupon fields')

  const deliverables = app.db.prepare('SELECT id,title,attachmentId,verificationJson FROM deliverables WHERE projectId=?').all(projectId)
  assert.equal(deliverables.length, 5, 'all 5 required deliverables must be persisted in DB')
  const downloadedDigests = new Set()
  for (const item of deliverables) {
    const inspected = (await api(`/deliverables/${item.id}?content=1`)).body
    assert.ok(inspected.textPreview.includes(item.title))
    assert.equal(inspected.projectId, projectId)
    const response = await fetch(`${baseUrl}/attachments/${item.attachmentId}?download=1`, {
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}` }
    })
    assert.equal(response.status, 200)
    const bytes = Buffer.from(await response.arrayBuffer())
    const digest = createHash('sha256').update(bytes).digest('hex')
    assert.equal(digest, JSON.parse(item.verificationJson).sha256)
    const content = bytes.toString('utf8')
    assert.ok(content.includes(item.title))
    assert.match(content, /models\.example\.org\/2026-matrix/)
    assert.match(content, /agents\.example\.org\/2026-arch/)
    downloadedDigests.add(digest)
  }
  assert.equal(downloadedDigests.size, 5, '五份交付不能是同一附件的重复引用')

  // Deferred schedule MUST still be paused before acceptance!
  const schedBefore = app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(deferredScheduleId)
  assert.equal(schedBefore.state, 'paused', 'daily schedule must remain paused prior to first-round acceptance')

  const releaseOutput = mkdtempSync(join(tmpdir(), 'maoqiu-research-packs-'))
  t.after(() => rmSync(releaseOutput, { recursive: true, force: true }))
  const pack = buildPluginPacks(releaseOutput).packages.find(item => item.id === 'web-research')
  const { body: pending } = await api('/chat/plugins', { action: 'stage', path: pack.path })
  const { body: review } = await api('/chat/plugins', { action: 'review', id: pack.id, version: 'pending' })
  assert.equal(review.digest, pending.digest)
  await api('/chat/plugins', { action: 'activate', id: pack.id, digest: review.digest, trustCode: true })
  await api('/chat/plugins', { action: 'grant_background', id: pack.id, digest: review.digest,
    projectId, tools: [researchTool], allowExternalCode: true })
  await api(`/automations/schedules/${deferredScheduleId}`, {
    deferUntilGoalAccepted: goalId, allowedTools: ['home_collection_entries', researchTool]
  }, { method: 'PATCH' })
  await api(`/automations/schedules/${deferredScheduleId}/resume`, {}, { expected: 409 })
  await api(`/goals/${goalId}/resume`, {})
  await app.tickAutomation()
  await eventually(() => {
    const goal = app.db.prepare('SELECT status, lastError, pauseReason FROM goals WHERE id=?').get(goalId)
    assert.ok(!['failed', 'blocked'].includes(goal.status), JSON.stringify(goal))
    return goal.status === 'completed'
  }, 'actual deliverable acceptance')
  const activePlan = app.db.prepare('SELECT state, nextRunAt FROM automation_schedules WHERE id=?').get(deferredScheduleId)
  assert.equal(activePlan.state, 'active')
  nowMs = Date.parse(activePlan.nextRunAt) + 1000
  await app.tickAutomation()
  await eventually(() => app.db.prepare("SELECT 1 FROM automation_occurrences WHERE scheduleId=? AND status='completed'").get(deferredScheduleId), '实际研究计划运行')
  assert.ok((await api(`/collections/${collectionId}/entries`)).body.items.some(item =>
    item.values.title === '例行研究更新' && item.values.sourceUrl === updateUrl))

  const stopSent = (await api(`/threads/${main.id}/messages`, { text: '请停止整个研究中心项目任务，保留所有资料。' })).body
  const stopReply = await eventually(async () => {
    const snap = (await api(`/threads/${main.id}`)).body
    return snap.messages.find(m => m.role === 'assistant' && m.data?.replyTo === stopSent.messageId)
  }, 'scoped stop reply')
  assert.match(stopReply.text, /verifiedClear=true/)
  assert.equal(app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(deferredScheduleId).state, 'cancelled')
  assert.equal(app.db.prepare('SELECT status FROM goals WHERE id=?').get(goalId).status, 'completed')
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM deliverables WHERE projectId=?').get(projectId).n, 5, 'all 5 deliverables preserved after stop')
})

test('R6 & R7 & R9 & R17: 局部失败隔离、重启后已提交回执与不确定写入恢复、双项目/小毛球边界撤权、重启后停止状态不复活且致命 DB 触发回调', async t => {
  // R6: Two independent subbot tasks — one fails, the other still completes cleanly!
  const provider = {
    name: 'mock-r6-r9',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const req = String(ctx.currentUserRequest ?? '')
      if (ctx.subbotIdentity?.id) {
        if (req.includes('触发故障任务')) {
          throw new Error('simulated subbot failure')
        }
        return { action: 'reply', text: '独立任务B正常交付完成' }
      }
      return { action: 'reply', text: 'ok' }
    }
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-r6-r17-'))
  let f1 = await startFixture(t, { dataDir, chatProvider: provider })
  let f2 = null
  let f3 = null
  t.after(async () => {
    await f1.close()
    if (f2) await f2.close()
    if (f3) await f3.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { body: projA } = await f1.api('/projects', { name: '边界项目A' })
  const { body: projB } = await f1.api('/projects', { name: '边界项目B' })
  const { body: botA } = await f1.api('/subbots', { displayName: 'A专属小毛球', rolePrompt: '仅服务项目A', projectIds: [projA.id] })
  const { body: botB } = await f1.api('/subbots', { displayName: 'B专属小毛球', rolePrompt: '仅服务项目B', projectIds: [projB.id] })

  // R9: Cross-project delegation to botA from projB MUST be rejected!
  const { body: threadA } = await f1.api('/threads', { projectId: projA.id, title: '项目A话题' })
  const { body: threadB } = await f1.api('/threads', { projectId: projB.id, title: '项目B话题' })
  const crossAttempt = await f1.api(
    '/tasks',
    { originThreadId: threadB.id, instanceId: botA.id, goal: '越界读取项目B' },
    { expected: 403 }
  )
  assert.equal(crossAttempt.status, 403)

  // R6: Dispatch failing task to botA and independent healthy task to botB simultaneously
  const { body: failTaskRes } = await f1.api('/tasks', { originThreadId: threadA.id, instanceId: botA.id, goal: '触发故障任务' })
  const { body: okTaskRes } = await f1.api('/tasks', { originThreadId: threadB.id, instanceId: botB.id, goal: '执行独立健康任务' })
  const failTaskId = failTaskRes.task?.id ?? failTaskRes.taskId ?? failTaskRes.id
  const okTaskId = okTaskRes.task?.id ?? okTaskRes.taskId ?? okTaskRes.id
  await eventually(() => {
    const tA = f1.app.db.prepare('SELECT status FROM tasks WHERE id=?').get(failTaskId)
    const tB = f1.app.db.prepare('SELECT status FROM tasks WHERE id=?').get(okTaskId)
    return tA?.status === 'failed' && tB?.status === 'completed'
  }, 'R6 independent task completes despite neighbor failure', 10_000)

  // R9 revocation: pause botB -> new delegation to paused subbot is rejected!
  await f1.api(`/subbots/${botB.id}/lifecycle`, { action: 'pause' })
  const afterPause = await f1.api(
    '/tasks',
    { originThreadId: threadB.id, instanceId: botB.id, goal: '暂停后不应接单' },
    { expected: 409 }
  )
  assert.equal(afterPause.status, 409)

  // R17 persistence across restart + R7 crash/restart recovery for uncertain inFlight write:
  const goalA = createGoal(f1.app.db, f1.app.dataDir, {
    title: '重启停止核验目标',
    goalText: '停止后重启不复活',
    projectId: projA.id,
    originThreadId: threadA.id,
    executorBotId: 'main'
  })
  const stopped = stopScopeWork(f1.app.db, f1.app.dataDir, { projectId: projA.id, mode: 'stop' })
  assert.equal(stopped.verifiedClear, true)

  // Inject a simulated crashed mid-flight job (status='working', non-null inFlight without committed receipt)
  const crashedMsgId = crypto.randomUUID()
  f1.app.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,createdAt) VALUES(?,?, 'user','message','崩溃前请求',?)")
    .run(crashedMsgId, threadA.id, new Date().toISOString())
  f1.app.db.prepare("INSERT INTO chat_jobs(threadId,messageId,status,inFlight) VALUES(?,?,'working',?)")
    .run(threadA.id, crashedMsgId, JSON.stringify({ tool: 'home_collection_entries', args: '{"action":"upsert"}', step: 1, fingerprint: 'fp-uncertain-write' }))

  await f1.close()

  // Restart server on same dataDir -> R7 recovers uncertain inFlight without silently re-executing; R17 keeps stopped goal cancelled!
  f2 = await startFixture(t, { dataDir, chatProvider: provider })
  const recoveredJob = f2.app.db.prepare('SELECT status, inFlight FROM chat_jobs WHERE messageId=?').get(crashedMsgId)
  assert.equal(recoveredJob.status, 'failed', 'uncertain inFlight write must fail-safe to failed instead of blind duplicate replay')
  assert.equal(recoveredJob.inFlight, null)
  const uncertainNotice = f2.app.db.prepare("SELECT text, data FROM messages WHERE threadId=? AND kind='error' AND json_extract(data,'$.replyTo')=?").get(threadA.id, crashedMsgId)
  assert.ok(uncertainNotice, 'user must receive explicit uncertain-write recovery notice')
  assert.equal(JSON.parse(uncertainNotice.data).uncertain, true)
  const goalAfterRestart = f2.app.db.prepare('SELECT status FROM goals WHERE id=?').get(goalA.id)
  assert.equal(goalAfterRestart.status, 'cancelled', 'stopped goal MUST NOT resurrect after restart')
  await f2.close()

  // R17 fatal DB error triggers onFatalError hook & writes runtime.log
  let fatalPayload = null
  f3 = await startFixture(t, {
    dataDir,
    chat: false,
    onFatalError: info => { fatalPayload = info },
    faultHooks: {
      'apiBots.tick': () => {
        throw new Error('SQLITE_CORRUPT: database disk image is malformed')
      }
    }
  })
  await eventually(() => fatalPayload !== null, 'fatal DB error callback triggered', 4000)
  assert.equal(fatalPayload.category, 'fatal_db')
  assert.equal(fatalPayload.worker, 'apiBots.tick')
})
