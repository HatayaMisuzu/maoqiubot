import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { unzipSync } from 'fflate'
import { WebSocket } from 'ws'
import { buildPluginPacks } from '../scripts/build-plugin-packs.mjs'
import { startServer } from '../server/index.ts'
import { defaultSubbotPermissions } from '../server/subbots/index.ts'
import { addressAllowed } from '../server/plugins/http.ts'

const decision = (tool, args) => ({ action: 'tool', tool, arguments: JSON.stringify(args) })

async function waitFor(read) {
  for (let i = 0; i < 180; i++) {
    const result = await read()
    if (result) return result
    await delay(50)
  }
  assert.fail('工作台未在测试期限内产生预期回执')
}

async function fixture(t, generate, clock) {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-v19-followup-'))
  const dataDir = join(root, 'data')
  let app
  t.after(async () => {
    await app?.close()
    rmSync(root, { recursive: true, force: true })
  })
  const restart = async () => {
    await app?.close()
    app = startServer({ dataDir, port: 0, chatProvider: {
      name: 'v19 worker fixture',
      async generate(prompt, _attachments, options) {
        return generate(JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1)), options)
      }
    }, clock })
    await once(app.server, 'listening')
    return app
  }
  await restart()
  async function api(path, body, status = 200) {
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const result = await res.json()
    assert.equal(res.status, status, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const plugin = body => api('/chat/plugins', body)
  async function install(pack, options = {}) {
    const pending = await plugin({ action: 'stage', path: pack.path })
    const review = await plugin({ action: 'review', id: pack.id, version: 'pending' })
    assert.equal(review.digest, pending.digest)
    await plugin({ action: 'activate', id: pack.id, digest: pending.digest, trustCode: true, ...options })
    return pending.digest
  }
  return { root, get app() { return app }, restart, api, plugin, install }
}

const timestamp = '2026-12-04T12:00:00Z'
const sourceInput = { sources: [
  { url: 'https://example.org/model?utm_source=tracker', title: 'Model A', retrievedAt: timestamp },
  { url: 'https://example.org/model#details', title: 'Model A mirror', retrievedAt: timestamp }
] }
const chartInput = { values: [{ label: 'Model A', value: 3 }], x: 'label', y: 'value' }
const spec = { openapi: '3.1.0', servers: [{ url: 'https://example.org' }], paths: {
  '/health': { get: { operationId: 'health', summary: 'Health', responses: { 200: { description: 'OK' } } } }
} }
const hash = 'a'.repeat(64)

test('F12–F15/F17: 两批交付 ZIP 经真实宿主安装、目录发现、Schema 和工具调用，事件适配器触发计划', async t => {
  const cases = [
    ['data_lab__chart_spec', chartInput, { ...chartInput, y: 'missing' }, value => assert.equal(value.data.encoding.y.field, 'value')],
    ['document-studio/document-studio', null, null],
    ['file_workbench__compare_manifests', { before: [], after: [{ path: 'report.md', size: 3, sha256: hash }] },
      { before: [], after: [{ path: '../bad', size: -1, sha256: hash }] }, value => assert.deepEqual(value.data.added, ['report.md'])],
    ['local_workbench__system_summary', {}, { unrelated: true }, value => assert.equal(value.data.platform, process.platform)],
    ['repo_workbench__diff_summary', { patch: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n--- body\n+++ body\n' +
      '@@ -7,0 +8,2 @@\n+other\n+line\n\\ No newline at end of file\n-- \n2.48.0\n' +
      'diff --git a/b b/b\nBinary files a/b and b/b differ\n' },
      { patch: false }, value => {
        assert.deepEqual([value.data.additions, value.data.deletions], [3, 1])
        assert.equal(value.data.files[1].binary, true)
      }],
    ['web_research__query_plan', { terms: ['AI model'], domains: ['example.org'] }, { terms: ['AI model'], after: '2026-99-99' },
      value => assert.deepEqual(value.data.queries, ['"AI model" site:example.org'])],
    ['web_research__source_table', sourceInput, { sources: [{ ...sourceInput.sources[0], url: 'file:///private' }] },
      value => assert.equal(value.data.sources[0].provenance.length, 2)],
    ['extension_hub__candidate_check', { candidate: { name: 'Example' } }, { candidate: 'bad' },
      value => assert.equal(value.decision, 'review-required')],
    ['media-lab/media-lab', null, null],
    ['personal-office/personal-office', null, null],
    ['service_connect__openapi_operation_to_http_tool', { spec, operationId: 'health' }, { spec, operationId: 'missing' },
      value => assert.equal(value.httpTool.method, 'GET')],
    ['storage-recovery/storage-recovery', null, null]
  ]
  const verified = new Set()
  const request = new Map()
  const measurements = new Map()
  const sampleTools = tools => ({ count: tools.length, chars: JSON.stringify(tools).length })
  const f = await fixture(t, (input, wire) => {
    const sample = request.get(input.currentUserRequest)
    if (!sample) {
      if (input.currentUserRequest?.startsWith('随便聊聊')) measurements.set(input.currentUserRequest, sampleTools(wire.tools))
      return { action: 'reply', text: '你好' }
    }
    const { name, args, verify, key } = sample
    const results = input.toolResults ?? []
    if (name.includes('/')) {
      const receipt = results.find(item => item.tool === 'skill_read')
      if (!receipt) return decision('skill_read', { id: args === null ? name : name + '-missing' })
      if (args === null) {
        assert.equal(receipt.result.id, name)
        assert.match(receipt.result.instructions, /\S/)
      } else assert.equal(receipt.ok, false)
    } else {
      const receipt = results.find(item => item.tool === name)
      if (!receipt) {
        const catalog = results.find(item => item.tool === 'tool_catalog_search')
        if (!catalog) return decision('tool_catalog_search', { query: name })
        assert.ok(catalog.result.items.some(item => item.name === name))
        const schema = results.find(item => item.tool === 'tool_schema_read')
        if (!schema) return decision('tool_schema_read', { name })
        assert.ok(wire.tools.some(tool => tool.name === name))
        if (name === 'web_research__source_table') measurements.set('researchCall', sampleTools(wire.tools))
        return decision(name, args)
      }
      if (verify) {
        assert.equal(receipt.ok, true, JSON.stringify(receipt))
        verify(receipt.result)
      } else assert.equal(receipt.ok, false)
    }
    verified.add(key)
    return { action: 'reply', text: '已核对真实回执' }
  })
  const release = join(f.root, 'release')
  const { bundles } = buildPluginPacks(release)
  const packages = []
  const unpacked = join(release, 'unpacked')
  mkdirSync(unpacked)
  for (const bundle of bundles.filter(bundle => bundle.filename.startsWith('maoqiubot-v19-'))) {
    const files = unzipSync(readFileSync(join(release, bundle.filename)))
    const manifest = JSON.parse(Buffer.from(files['packages.json']).toString('utf8'))
    assert.equal(manifest.length, 6)
    for (const pack of manifest) {
      const bytes = files[pack.filename]
      assert.equal(createHash('sha256').update(bytes).digest('hex'), pack.sha256)
      const path = join(unpacked, pack.filename)
      writeFileSync(path, bytes)
      packages.push({ ...pack, path })
    }
  }
  assert.equal(packages.length, 12)
  async function measureChat(count) {
    const text = `随便聊聊 ${count}`
    const session = await f.api('/threads', { title: text })
    await f.api(`/threads/${session.id}/messages`, { text })
    return waitFor(() => measurements.get(text))
  }
  const noPacks = await measureChat(0)
  for (const [index, pack] of packages.entries()) {
    await f.install(pack, { allowNetwork: true, idleTimeoutMs: 200 })
    if (index === 5) assert.deepEqual(await measureChat(6), noPacks)
  }
  assert.deepEqual(await measureChat(12), noPacks)
  await f.plugin({ action: 'configure', id: 'watch-notify', config: { forwardedTypes: ['tool.finished'] } })
  const thread = await f.api('/threads', { title: '真实插件 ZIP 安装' })
  const watcher = await f.api('/automations/schedules', {
    name: 'Watch 真实事件', originThreadId: thread.id, actionKind: 'reminder', instruction: '宿主事件',
    triggerKind: 'event', triggerConfig: { eventTypes: ['watch.host_event'], adapterId: 'plugin:watch_notify__host_events' }
  })
  for (const [name, valid, invalid, verify] of cases) {
    for (const [args, check, suffix] of [[valid, verify, 'positive'], [name.includes('/') ? {} : invalid, null, 'negative']]) {
      const key = `${name} ${suffix}`
      request.set(key, { key, name, args, verify: check })
      await f.api(`/threads/${thread.id}/messages`, { text: key })
      await waitFor(() => verified.has(key))
    }
  }
  await waitFor(() => f.app.db.prepare("SELECT 1 FROM automation_occurrences WHERE scheduleId=? AND status='completed'").get(watcher.id))
  await f.plugin({ action: 'disable', id: 'watch-notify' })
  assert.equal((await f.api(`/automations/schedules/${watcher.id}`)).state, 'paused')
  await f.plugin({ action: 'disable', id: 'data-lab' })
  const restartStarted = performance.now()
  await f.restart()
  const restartMs = Math.round(performance.now() - restartStarted)
  const listing = await f.api('/chat/plugins')
  assert.equal(listing.plugins.find(item => item.id === 'data-lab').enabled, false)
  assert.equal(listing.plugins.find(item => item.id === 'watch-notify').enabled, false)
  assert.equal(listing.plugins.filter(item => packages.some(pack => pack.id === item.id)).length, 12)
  assert.equal((await f.api(`/automations/schedules/${watcher.id}`)).state, 'paused')
  t.diagnostic(JSON.stringify({ benchmark: 'v19-real-packs', restartMs, tools: Object.fromEntries(measurements) }))
})

test('F01/F03: 声明式 GET 后台调用、撤权阻塞、恢复授权后续行', async t => {
  const local = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal && addressAllowed(item.address, 'lan'))
  if (!local) return t.skip('没有可安全绑定的非回环私网地址')
  const requests = []
  const backend = createServer((req, res) => {
    requests.push([req.method, req.url])
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: { metric: 42 } }))
  })
  backend.listen(0, local.address)
  await once(backend, 'listening')
  t.after(() => new Promise(resolve => { backend.closeAllConnections(); backend.close(resolve) }))
  const tool = 'followup_fixture__lookup'
  let revoked = false
  const f = await fixture(t, (input, wire) => {
    const results = input.toolResults ?? []
    const result = results.find(item => item.tool === tool && item.ok)
    if (result) return { action: 'reply', text: 'fixture metric ' + result.result.data.metric }
    if (revoked) {
      assert.ok(!wire.tools.some(item => item.name === tool))
      if (!results.some(item => item.tool === 'utility_clock' && item.ok)) return decision('utility_clock', {})
      return decision(tool, { value: 'ok' })
    }
    if (!results.some(item => item.tool === 'tool_schema_read')) return decision('tool_schema_read', { name: tool })
    assert.ok(wire.tools.some(item => item.name === tool))
    return decision(tool, { value: 'ok' })
  })
  const thread = await f.api('/threads', { title: '声明式 GET 业务' })
  const draft = await f.plugin({ action: 'stageManifest', manifest: {
    id: 'followup-fixture', version: '1.0.0', hostApi: 1, name: 'Followup GET', description: 'Isolated fixture',
    capabilities: ['tools', 'network.api'], httpTools: [{ name: 'lookup', description: 'Lookup local test value',
      parameters: { type: 'object', required: ['value'], additionalProperties: false, properties: { value: { type: 'string' } } },
      endpoint: `http://${local.address}:${backend.address().port}`, privateLan: true, method: 'GET', path: '/lookup/{value}', outputPath: ['data'] }]
  } })
  await f.plugin({ action: 'activate', ...draft, allowNetwork: true })
  const grant = { action: 'grant_background', id: draft.id, digest: draft.digest, tools: [tool] }
  await f.plugin(grant)
  const plan = await f.api('/automations/schedules', { name: '声明式测量', originThreadId: thread.id, actionKind: 'agent_turn',
    instruction: '读本机受控端点', triggerKind: 'interval', triggerConfig: { intervalMs: 600000 }, allowedTools: [tool, 'utility_clock'] })
  async function run(expected) {
    const receipt = await f.api(`/automations/schedules/${plan.id}/run`, {})
    await f.app.tickAutomation()
    return waitFor(() => f.app.db.prepare('SELECT * FROM automation_occurrences WHERE id=? AND status=?').get(receipt.occurrenceId, expected))
  }
  assert.match((await run('completed')).resultSummary, /42/)
  revoked = true
  await f.plugin({ action: 'revoke_background', id: draft.id })
  assert.match((await run('failed')).error, /阻塞.*followup_fixture__lookup/)
  assert.deepEqual(requests, [['GET', '/lookup/ok']])
  revoked = false
  await f.plugin(grant)
  assert.match((await run('completed')).resultSummary, /42/)
  assert.deepEqual(requests, [['GET', '/lookup/ok'], ['GET', '/lookup/ok']])
})

test('F01/F02/F04/F07/F08: 真实计划、目标和小毛球工具调用，验收激活与精确停止', async t => {
  let now = Date.parse(timestamp)
  const readTool = 'web_research__source_table'
  const mcpTool = 'mcp_v19__fixture_echo'
  const observed = new Set()
  const f = await fixture(t, (input, wire) => {
    const event = input.currentEvent
    if (String(input.currentUserRequest ?? '').includes('执行精确取消用任务')) {
      observed.add('exact-task-started')
      return delay(60000, null, { signal: wire.signal })
    }
    const results = input.toolResults ?? []
    const exposed = name => wire.tools.some(tool => tool.name === name)
    const outputOf = name => results.find(item => item.tool === name)
    if (event?.kind === 'goal_turn' && event.title === '独立目标') return { action: 'schedule_next', delayMs: 60000, text: '独立目标继续' }
    if (event?.kind === 'goal_turn') {
      if (!outputOf(mcpTool)) {
        if (!outputOf('tool_schema_read')) return decision('tool_schema_read', { name: mcpTool })
        assert.ok(exposed(mcpTool), '已发现的 MCP 工具须进入真实小毛球模型请求')
        return decision(mcpTool, { text: 'hello from small bot' })
      }
      assert.equal(outputOf(mcpTool).result.content[0].text, 'hello from small bot')
      observed.add(event.executorBotId)
      const record = outputOf('home_record_save')
      if (!record) return decision('home_record_save', { body: '真实来源已入库', type: 'note' })
      assert.equal(record.ok, true, JSON.stringify(record))
      return { action: 'propose_complete', text: '首轮已验收', evidence: [{ evidenceKind: 'home_record', refId: record.result.id }] }
    }
    if (event?.kind === 'automation_turn') {
      if (event.scheduleName === '未选扩展') {
        assert.equal(exposed(readTool), false)
        observed.add('implicit-denied')
        return { action: 'reply', text: '默认无扩展授权' }
      }
      const result = outputOf(readTool)
      if (!result) {
        if (!outputOf('tool_schema_read')) return decision('tool_schema_read', { name: readTool })
        assert.ok(exposed(readTool))
        return decision(readTool, sourceInput)
      }
      assert.equal(result.result.data.sources.length, 1)
      observed.add('automation')
      return { action: 'reply', text: result.result.data.sources[0].canonicalUrl }
    }
    return { action: 'reply', text: '无其他工作' }
  }, () => now)
  const project = await f.api('/projects', { name: '验收与真实后台' })
  const other = await f.api('/projects', { name: '独立项目' })
  const thread = await f.api('/threads', { projectId: project.id, title: '首轮验收' })
  const otherThread = await f.api('/threads', { projectId: other.id, title: '独立项目' })
  const pack = buildPluginPacks(join(f.root, 'release')).packages.find(item => item.id === 'web-research')
  const digest = await f.install(pack)
  await f.plugin({ action: 'grant_background', id: pack.id, digest, projectId: project.id, tools: [readTool], allowExternalCode: true })
  const mcpProfile = {
    action: 'mcp_configure', id: 'mcp-v19', kind: 'stdio', command: process.execPath, authorize: true,
    projectId: project.id, allowBackground: true, allowSubbots: true, autoApproveReads: true,
    args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url)), 'stdio-fixture'], tools: ['fixture_echo']
  }
  await f.plugin(mcpProfile)
  await f.plugin({ action: 'mcp_test', id: mcpProfile.id })
  await f.plugin({ ...mcpProfile, autoApproveReadTools: ['fixture_echo'] })
  await f.plugin({ action: 'mcp_enable', id: mcpProfile.id })
  const permissions = defaultSubbotPermissions()
  const bot = await f.api('/subbots', { displayName: '小毛球验收员', rolePrompt: '核对实际回执', projectIds: [project.id],
    permissions: { ...permissions, allowExternalShare: true, allowedPlugins: [mcpProfile.id], allowedTools: [...permissions.allowedTools, mcpTool] } })
  const goal = await f.api('/goals', { title: '验收目标', goalText: '运行真实 MCP 并持久化验收记录',
    originThreadId: thread.id, executorBotId: bot.id, startImmediately: false, allowedTools: [mcpTool, 'home_record_save'] })
  const scheduleInput = { originThreadId: thread.id, actionKind: 'agent_turn', instruction: '整理已核对的来源',
    triggerKind: 'interval', triggerConfig: { intervalMs: 60000 }, allowedTools: [readTool], deferUntilGoalAccepted: goal.id }
  const schedule = await f.api('/automations/schedules', { ...scheduleInput, name: '每日来源' })
  const manuallyPaused = await f.api('/automations/schedules', { ...scheduleInput, name: '保留用户暂停' })
  await f.api(`/automations/schedules/${manuallyPaused.id}/pause`, {})
  const unrelated = await f.api('/automations/schedules', { ...scheduleInput, name: '未选扩展', allowedTools: null, deferUntilGoalAccepted: null })
  const independent = await f.api('/automations/schedules', { ...scheduleInput, name: '独立计划',
    originThreadId: otherThread.id, allowedTools: [], deferUntilGoalAccepted: null, actionKind: 'reminder' })
  await f.api('/automations/schedules', { ...scheduleInput, name: '跨项目依赖', originThreadId: otherThread.id }, 403)
  await f.api(`/automations/schedules/${schedule.id}/resume`, {}, 409)
  await f.api(`/automations/schedules/${schedule.id}/run`, {}, 409)
  now += 60001
  await f.app.tickAutomation()
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(schedule.id).n, 0)
  await f.api(`/goals/${goal.id}/resume`, {})
  await f.app.tickAutomation()
  await waitFor(async () => {
    const current = await f.api(`/goals/${goal.id}`)
    assert.ok(!['failed', 'blocked'].includes(current.status), JSON.stringify(current))
    return current.status === 'completed'
  })
  assert.ok(observed.has(bot.id))
  assert.equal((await f.api(`/automations/schedules/${schedule.id}`)).state, 'active')
  assert.equal((await f.api(`/automations/schedules/${manuallyPaused.id}`)).state, 'paused')
  now += 60001
  await f.app.tickAutomation()
  await waitFor(() => f.app.db.prepare("SELECT 1 FROM automation_occurrences WHERE scheduleId=? AND status='completed' AND resultSummary LIKE '%example.org%'").get(schedule.id))
  assert.ok(observed.has('automation'))
  assert.ok(observed.has('implicit-denied'))
  await f.api('/work/stop', { projectId: other.id, scheduleId: schedule.id }, 403)
  assert.equal((await f.api('/work/stop', { projectId: project.id, scheduleId: schedule.id })).verifiedClear, true)
  assert.equal((await f.api(`/automations/schedules/${unrelated.id}`)).state, 'active')
  assert.equal((await f.api(`/automations/schedules/${independent.id}`)).state, 'active')
  await f.restart()
  assert.equal((await f.api(`/automations/schedules/${schedule.id}`)).state, 'cancelled')
  assert.equal((await f.api(`/automations/schedules/${manuallyPaused.id}`)).state, 'paused')

  const task = await f.api('/tasks', { instanceId: bot.id, projectId: project.id, originThreadId: thread.id, goal: '执行精确取消用任务' })
  await waitFor(async () => {
    if (observed.has('exact-task-started')) return true
    const { task: current, runs } = await f.api(`/tasks/${task.taskId}`)
    assert.ok(!['completed', 'cancelled', 'failed'].includes(current.status), JSON.stringify({ current, runs }))
    return false
  })
  const dependent = await f.api('/tasks', { instanceId: bot.id, projectId: project.id, originThreadId: thread.id, goal: '其他任务', dependsOnTaskIds: [task.taskId] })
  await f.api('/work/stop', { projectId: project.id, taskId: dependent.taskId, runId: task.runId }, 404)
  const pausedTask = await f.api('/work/stop', { projectId: project.id, taskId: task.taskId, mode: 'pause' })
  assert.equal(pausedTask.verifiedClear, false)
  assert.match(pausedTask.pending[0].reason, /没有可恢复的暂停接口/)
  assert.ok((await f.api('/work/stop', { projectId: project.id, taskId: task.taskId })).cancelledTasks.includes(task.taskId))
  assert.notEqual((await f.api(`/tasks/${dependent.taskId}`)).task.status, 'cancelled')

  const makeGoal = title => f.api('/goals', { title, goalText: title, originThreadId: thread.id, startImmediately: false })
  const toStop = await makeGoal('精准停止的目标')
  const sibling = await makeGoal('同项目的其他目标')
  const targetStop = await f.api('/work/stop', { projectId: project.id, goalId: toStop.id })
  assert.deepEqual(targetStop.stoppedGoals, [toStop.id])
  assert.notEqual((await f.api(`/goals/${sibling.id}`)).status, 'cancelled')
  assert.equal((await f.api(`/automations/schedules/${unrelated.id}`)).state, 'active')
})

test('F05/F06: 项目停止联动个人主聊，断连期间报告外部取消待确认', async t => {
  let project
  let delegated
  const f = await fixture(t, (input, wire) => {
    if (!String(input.currentUserRequest).includes('派发外部取消测试')) return { action: 'reply', text: '独立对话' }
    const receipt = input.toolResults?.find(item => item.tool === 'task_delegate')
    if (!receipt) return decision('task_delegate', { projectId: project.id, instanceId: 'cancel-fixture', goal: '等待真实取消信号' })
    assert.equal(receipt.ok, true, JSON.stringify(receipt))
    delegated = receipt.result
    return delay(60000, null, { signal: wire.signal })
  })
  await f.api('/chat/policy', { task: true })
  const packets = []
  let ws
  t.after(() => ws?.terminate())
  async function connect() {
    ws = new WebSocket(`ws://127.0.0.1:${f.app.server.address().port}/api/v1/node`, {
      headers: { Authorization: 'Bearer ' + f.app.auth.cfg.nodes.local }
    })
    ws.on('message', raw => packets.push(JSON.parse(raw)))
    await once(ws, 'open')
    ws.send(JSON.stringify({ type: 'hello', nodeId: 'local', instances: [{ id: 'cancel-fixture', name: 'Cancel fixture',
      adapterKey: 'test', workspaceRef: f.root, availableActions: ['run', 'cancel'] }] }))
    await waitFor(async () => (await f.api('/instances')).some(item => item.id === 'cancel-fixture' && item.online))
  }
  await connect()
  project = await f.api('/projects', { name: '个人主聊派发的项目' })
  await f.api(`/projects/${project.id}/workspaces`, { instanceId: 'cancel-fixture', workspaceRef: f.root, allowAgentAccess: true })
  const main = await f.api('/threads/main')
  const message = await f.api(`/threads/${main.id}/messages`, { text: '派发外部取消测试' })
  const assignment = await waitFor(() => packets.find(packet => packet.type === 'command' && packet.command.kind === 'run')?.command)
  await waitFor(() => delegated)
  const event = (seq, kind, data = {}) => ws.send(JSON.stringify({ type: 'event', event: {
    key: 'cancel-fixture-' + seq, seq, instanceId: 'cancel-fixture', runId: assignment.runId, commandId: assignment.id, kind, data
  } }))
  ws.send(JSON.stringify({ type: 'receipt', status: 'received', commandId: assignment.id }))
  event(1, 'accepted', { sessionId: 'cancel-native-session', nativeRunId: 'cancel-native-run' })
  await waitFor(() => packets.some(packet => packet.key === 'cancel-fixture-1'))

  const receipt = await f.api('/work/stop', { projectId: project.id })
  assert.equal(receipt.verifiedClear, false)
  const job = f.app.db.prepare('SELECT id,status FROM chat_jobs WHERE messageId=?').get(message.messageId)
  assert.equal(job.status, 'cancelled')
  assert.ok(receipt.cancelledJobs.includes(job.id))
  assert.ok(receipt.stillInFlightExternal.some(run => run.runId === assignment.runId && run.taskId === delegated.taskId))
  await waitFor(() => packets.some(packet => packet.type === 'command' && packet.command.kind === 'cancel'))
  ws.close()
  await once(ws, 'close')
  assert.equal((await f.api('/work/stop', { projectId: project.id })).verifiedClear, false)

  await connect()
  event(2, 'cancelled')
  await waitFor(() => packets.some(packet => packet.key === 'cancel-fixture-2'))
  event(3, 'accepted', { sessionId: 'cancel-native-session' })
  await waitFor(() => packets.some(packet => packet.key === 'cancel-fixture-3'))
  assert.equal((await f.api('/work/stop', { projectId: project.id })).verifiedClear, true)
  assert.equal((await f.api(`/tasks/${delegated.taskId}`)).task.status, 'cancelled')
  await f.restart()
  assert.equal((await f.api(`/tasks/${delegated.taskId}`)).task.status, 'cancelled')
})
