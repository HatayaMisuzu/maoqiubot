import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { toolCall, toolsFor } from '../server/chat/tools.ts'
import { subbotPrincipal } from '../server/chat/principal.ts'
import { runCompactionOnce } from '../server/context/compaction.ts'
import { indexMissingEmbeddings } from '../server/context/index-store.ts'
import { message } from '../server/tasks/index.ts'

async function eventually(get) {
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    const value = await get()
    if (value) return value
    await sleep(20)
  }
  assert.fail('等待工作台回执超时')
}

async function fixture(t, generate) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-runtime-boundary-'))
  let time = Date.parse('2026-12-01T00:00:00Z')
  const app = startServer({ dataDir: dir, port: 0, clock: () => time })
  const endpoint = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const data = JSON.parse(Buffer.concat(chunks).toString())
    const decision = await generate(data)
    res.setHeader('content-type', 'application/json')
    if (Array.isArray(data.input)) {
      res.end(JSON.stringify({ data: data.input.map((_, index) => ({ index, embedding: [0.1, 0.2] })) }))
      return
    }
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(decision) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }))
  })
  endpoint.listen(0, '127.0.0.1')
  t.after(async () => {
    endpoint.closeAllConnections()
    await new Promise(resolve => endpoint.close(resolve))
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await Promise.all([once(app.server, 'listening'), once(endpoint, 'listening')])
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const modelBase = `http://127.0.0.1:${endpoint.address().port}`
  async function api(path, body, method = body === undefined ? 'GET' : 'POST', expectedStatus = 200) {
    const out = await fetch(base + path, {
      method,
      headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const data = await out.json()
    assert.equal(out.status, expectedStatus, data.error)
    return data
  }
  async function model(name, fields = {}) {
    const out = await api('/chat/models', { action: 'save', name, model: name, baseUrl: modelBase,
      structured: true, shareProject: true, sharePersonal: true, shareAttachments: false, ...fields })
    return out.models.find(item => item.model === name)
  }
  async function occurrence(thread, bot, instruction, budgetConfig) {
    return api('/automations/schedules', { name: instruction, originThreadId: thread.id, projectId: thread.projectId,
      executorBotId: bot.id, actionKind: 'agent_turn', instruction, triggerKind: 'once',
      triggerConfig: { runAt: new Date(time + 1000).toISOString() }, budgetConfig })
  }
  return { app, api, dir, model, occurrence, advance() { time += 2000 } }
}

test('direct and scheduled subbot requests enforce the same live transfer grant and send authoritative specs without Home reads', async t => {
  const requests = []
  const f = await fixture(t, body => { requests.push(JSON.stringify(body)); return { action: 'reply', text: 'received' } })
  const model = await f.model('scope-fixture')
  const project = await f.api('/projects', { name: '共享授权' })
  await f.api(`/projects/${project.id}/specs`, { title: '统一标准', category: 'requirement', body: 'AUTHORITATIVE_BOUNDARY_421' })
  const bot = await f.api('/subbots', { displayName: '外发用例', projectIds: [project.id], personalScope: false,
    modelMode: 'explicit', modelId: model.id, permissions: { allowExternalShare: false, allowHomeRead: false } })
  const thread = await f.api('/threads', { instanceId: bot.id, projectId: project.id, title: '不向后台泄露' })
  const denied = await f.api(`/threads/${thread.id}/messages`, { text: 'DENIED_DIRECT_REQUEST_421' })
  const deniedSchedule = await f.occurrence(thread, bot, 'DENIED_SCHEDULE_REQUEST_421')
  f.advance()
  await f.app.tickAutomation()
  await eventually(() => f.app.db.prepare("SELECT 1 FROM chat_jobs WHERE messageId=? AND status='failed'").get(denied.messageId))
  await eventually(async () => (await f.api(`/automations/schedules/${deniedSchedule.id}/occurrences`)).items.some(item => item.status === 'failed'))
  assert.equal(requests.length, 0)

  await f.api(`/subbots/${bot.id}`, { permissions: { allowExternalShare: true, allowHomeRead: false } }, 'PATCH')
  const upload = await f.api('/attachments', { projectId: project.id, name: '独立附件.txt', contentType: 'text/plain',
    data: Buffer.from('FORBIDDEN_ATTACHMENT_421').toString('base64') })
  await f.api(`/threads/${thread.id}/messages`, { text: 'ALLOWED_DIRECT_REQUEST_421', attachmentIds: [upload.id] })
  const allowedSchedule = await f.occurrence(thread, bot, 'ALLOWED_SCHEDULE_REQUEST_421')
  f.advance()
  await f.app.tickAutomation()
  await eventually(() => requests.some(r => r.includes('ALLOWED_DIRECT_REQUEST_421')) && requests.some(r => r.includes('ALLOWED_SCHEDULE_REQUEST_421')))
  await eventually(async () => (await f.api(`/automations/schedules/${allowedSchedule.id}/occurrences`)).items.some(item => item.status === 'completed'))
  assert.ok(requests.every(r => r.includes('AUTHORITATIVE_BOUNDARY_421')))
  assert.ok(requests.every(r => !r.includes('FORBIDDEN_ATTACHMENT_421')), 'attachment body leaked')
  assert.ok(requests.every(r => !r.includes(upload.id)), 'attachment identifier leaked')
  const badRequest = requests.find(r => r.includes('DENIED_SCHEDULE_REQUEST_421'))
  assert.equal(badRequest?.match(/.{0,90}DENIED_SCHEDULE_REQUEST_421.{0,70}/)?.[0], undefined)
})

test('scheduled and interactive workers share a live slot per subbot while a peer and the main chat still run', async t => {
  const received = []
  const hold = Promise.withResolvers()
  t.after(hold.resolve)
  const f = await fixture(t, async body => {
    const text = JSON.stringify(body)
    const label = ['QUEUE_FRESH', 'PEER_DIRECT', 'BACKGROUND_AFTER', 'MAIN_DIRECT', 'DIRECT_HELD'].find(value => text.includes(value))
    received.push(label)
    if (label === 'DIRECT_HELD') await hold.promise
    return { action: 'reply', text: 'received' }
  })
  const model = await f.model('scheduler-fixture')
  await f.api('/chat/models', { action: 'select', id: model.id })
  const a = await f.api('/subbots', { displayName: '同一协作成员', projectIds: [], personalScope: true })
  const b = await f.api('/subbots', { displayName: '独立协作成员', projectIds: [], personalScope: true })
  const direct = await f.api('/threads', { instanceId: a.id, title: '直聊等待' })
  const peer = await f.api('/threads', { instanceId: b.id, title: '另一个小毛球' })
  await f.api(`/threads/${direct.id}/messages`, { text: 'DIRECT_HELD' })
  await eventually(() => received.includes('DIRECT_HELD'))
  await f.occurrence(direct, a, 'BACKGROUND_AFTER')
  f.advance()
  await f.api(`/threads/${peer.id}/messages`, { text: 'PEER_DIRECT' })
  const main = await f.api('/threads', { title: '主聊保持可用' })
  await f.api(`/threads/${main.id}/messages`, { text: 'MAIN_DIRECT' })
  await eventually(() => received.includes('PEER_DIRECT') && received.includes('MAIN_DIRECT'))
  await sleep(350)
  assert.equal(received.includes('BACKGROUND_AFTER'), false)
  const queued = f.app.db.prepare("SELECT messageId FROM chat_jobs WHERE kind='automation_turn' AND status='queued'").get()
  assert.ok(queued, 'pending background job')
  f.app.db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run('2025-01-01T00:00:00.000Z', queued.messageId)
  await f.api(`/threads/${direct.id}/messages`, { text: 'QUEUE_FRESH' })
  hold.resolve()
  await eventually(() => received.includes('BACKGROUND_AFTER') && received.includes('QUEUE_FRESH'))
  assert.ok(received.indexOf('BACKGROUND_AFTER') < received.indexOf('QUEUE_FRESH'))
})

test('project task updates visible to the owner stay out of a personal prompt and local history recall', async t => {
  const requests = []
  const f = await fixture(t, body => { requests.push(JSON.stringify(body)); return { action: 'reply', text: 'received' } })
  const model = await f.model('project-history-fixture', { shareAttachments: true })
  await f.api('/chat/models', { action: 'select', id: model.id })
  const project = await f.api('/projects', { name: '项目运行归属' })
  const bot = await f.api('/subbots', { displayName: '项目同事', projectIds: [project.id], personalScope: false })
  const owner = await f.api('/threads', { title: '个人主聊' })
  const work = await f.api('/threads', { instanceId: bot.id, projectId: project.id, title: '项目任务' })
  f.app.db.prepare(`INSERT INTO tasks (id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
    VALUES ('task-scope-test',?,?,?,?,?,'{}','completed',?)`).run(owner.id, work.id, bot.id, project.id, '隔离测试', new Date().toISOString())
  const notice = message(f.app.db, owner.id, 'assistant', 'task_update', 'PROJECT_RESULT_RECALL_787', {}, [], 'task-scope-test')
  f.app.db.prepare('INSERT INTO thread_summaries VALUES (?,?,?,?)').run(owner.id, notice, 'LEGACY_PROJECT_SUMMARY_787', new Date().toISOString())
  await f.api(`/threads/${owner.id}/messages`, { text: '哪些是我以前说过的？PERSONAL_REQUEST_787' })
  await eventually(() => requests.some(body => body.includes('PERSONAL_REQUEST_787')))
  assert.ok(requests.every(body => !body.includes('PROJECT_RESULT_RECALL_787')))
  assert.ok(requests.every(body => !body.includes('LEGACY_PROJECT_SUMMARY_787')))
  const recall = await f.api(`/threads/${owner.id}/context/retrieve`, { query: 'PROJECT_RESULT_RECALL_787' })
  assert.ok(recall.items.every(item => item.id !== notice && !JSON.stringify(item).includes('PROJECT_RESULT_RECALL_787')))
})

test('scoped tools distinguish a background subbot, a personal scope and an explicit owner overview', async t => {
  const f = await fixture(t, () => ({ action: 'reply', text: 'unused' }))
  const a = await f.api('/projects', { name: '项目 A' })
  const b = await f.api('/projects', { name: '项目 B' })
  const personal = await f.api('/subbots', { displayName: '仅个人范围', personalScope: true, projectIds: [],
    permissions: { allowedTools: ['supervision_overview', 'deliverable_verify', 'deliverable_update', 'task_progress'] } })
  const thread = await f.api('/threads', { instanceId: personal.id, title: '个人小毛球' })
  const item = await f.api('/deliverables', { projectId: b.id, title: '项目 B 成果', format: 'md', content: '项目限定' })
  const principal = subbotPrincipal({ subbotId: personal.id, subbotRevision: personal.revision, initiator: 'system',
    instructionOrigin: 'goal', projectId: null, permissions: personal.permissions })
  const core = { db: f.app.db, dir: f.dir, thread, current: { id: 'scope-test' }, model: { shareProject: true, sharePersonal: true, shareAttachments: true },
    actor: 'system', principal, allowedInstances: [], materials: [], attachmentIds: [] }
  const run = (name, args, ctx = core) => toolCall(ctx, name, JSON.stringify(args)).execute()
  assert.ok(toolsFor(core).some(tool => tool.name === 'supervision_overview'))
  assert.throws(() => run('supervision_overview', { projectId: a.id }), error => error.status === 403)
  assert.throws(() => run('supervision_overview', { global: true }), error => error.status === 403)
  assert.throws(() => run('deliverable_verify', { id: item.id }), error => error.status === 403)
  assert.throws(() => run('deliverable_update', { id: item.id, content: '跨了范围' }), error => error.status === 403)
  const projectBot = await f.api('/subbots', { displayName: '项目 A 同事', personalScope: false, projectIds: [a.id],
    permissions: { allowedTools: ['task_progress'] } })
  const projectThread = await f.api('/threads', { instanceId: projectBot.id, projectId: a.id, title: '项目内任务读取' })
  f.app.db.prepare(`INSERT INTO tasks (id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
    VALUES ('task-route-scope',?,?,?,?,?,'{}','completed',?)`).run(projectThread.id, projectThread.id, projectBot.id, a.id, '项目内任务', new Date().toISOString())
  const projectPrincipal = subbotPrincipal({ subbotId: projectBot.id, subbotRevision: projectBot.revision, initiator: 'main_bot',
    instructionOrigin: 'main_delegated', projectId: a.id, permissions: projectBot.permissions })
  const projectCore = { ...core, actor: 'subbot', thread: projectThread, principal: projectPrincipal }
  assert.equal(run('task_progress', { taskId: 'task-route-scope', projectId: a.id }, projectCore).task.id, 'task-route-scope')
  assert.equal(projectCore.thread.projectId, a.id)
  assert.equal(projectCore.principal, projectPrincipal)
  assert.throws(() => run('task_progress', { taskId: 'task-route-scope', projectId: b.id }, projectCore), error => error.status === 403)
  assert.throws(() => run('task_progress', { taskId: 'task-route-scope', projectId: a.id }), error => error.status === 403)
  assert.throws(() => run('task_progress', { taskId: 'task-route-scope', projectId: a.id },
    { ...projectCore, model: { ...core.model, shareProject: false } }), error => error.status === 403)
  assert.ok(run('supervision_overview', { global: true }, { ...core, actor: 'user', principal: undefined }))
  const deferred = toolCall(core, 'supervision_overview', '{}')
  await f.api(`/subbots/${personal.id}/lifecycle`, { action: 'pause' })
  assert.throws(() => deferred.execute(), error => error.status === 403)
})

test('background calls stop at the stricter subbot tool budget and keep the actual model and tool counts', async t => {
  let count = 0
  const f = await fixture(t, () => ({ action: 'tool', tool: 'utility_calculate',
    arguments: JSON.stringify({ expression: String(++count) + '+2' }) }))
  const model = await f.model('budget-fixture')
  const bot = await f.api('/subbots', { displayName: '调用预算', personalScope: true, projectIds: [], modelMode: 'explicit', modelId: model.id,
    permissions: { maxSteps: 1, maxToolCalls: 1, maxDurationMs: 10000 } })
  const thread = await f.api('/threads', { instanceId: bot.id, title: '调用预算用例' })
  const schedule = await f.occurrence(thread, bot, 'RUN_BOUNDED_TASK', { maxStepsPerRun: 8, maxModelCallsPerRun: 6 })
  f.advance()
  await f.app.tickAutomation()
  const occurred = await eventually(async () => (await f.api(`/automations/schedules/${schedule.id}/occurrences`)).items.find(item => item.status === 'budget_paused'))
  const saved = await f.api(`/automations/schedules/${schedule.id}`)
  assert.equal(count, 2)
  assert.equal(saved.budgetUsed.modelCalls, 2)
  assert.equal(saved.budgetUsed.toolSteps, 1)
  assert.match(occurred.error, /工具调用上限/)
})

test('owner resumes the same subbot turn below its hard ceilings without replaying a successful tool', async t => {
  let calls = 0
  const f = await fixture(t, () => {
    calls++
    if (calls >= 4) return { action: 'reply', text: 'continuation finished' }
    return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: calls === 1 ? '1+1' : '2+2' }) }
  })
  const model = await f.model('continuation-fixture')
  const bot = await f.api('/subbots', { displayName: '可续行的小毛球', modelMode: 'explicit', modelId: model.id,
    permissions: { maxSteps: 3, maxToolCalls: 3, maxDurationMs: 10000 } })
  const thread = await f.api('/threads', { instanceId: bot.id, title: '续行预算' })
  const submitted = await f.api(`/threads/${thread.id}/messages`, { text: '继续预算验证', toolBudget: { hardLimit: 1 } })
  const job = () => f.app.db.prepare('SELECT status,checkpoint FROM chat_jobs WHERE messageId=?').get(submitted.messageId)
  await eventually(() => job()?.status === 'budget_paused')
  assert.equal(calls, 2)
  const invalid = await f.api('/chat/continue', { messageId: submitted.messageId, hardLimit: 4 }, 'POST', 409)
  assert.match(invalid.error, /硬上限/)
  const resumed = await f.api('/chat/continue', { messageId: submitted.messageId, hardLimit: 2 })
  assert.equal(resumed.used, 1)
  await eventually(() => job()?.status === 'done')
  assert.equal(calls, 4)
  const receipts = f.app.db.prepare(`SELECT data FROM messages WHERE threadId=? AND kind='tool' AND json_extract(data,'$.ok')=1 ORDER BY rowid`).all(thread.id)
  assert.equal(receipts.length, 2)
  assert.deepEqual(receipts.map(receipt => JSON.parse(receipt.data).step), [1, 2])
  assert.equal(JSON.parse(job().checkpoint).modelCalls, 4)
})

test('compaction uses an explicit subbot provider and stops sending its history on revocation', async t => {
  const requests = []
  const f = await fixture(t, body => {
    requests.push(body)
    return { topic: '独立话题', brief: '真实摘要测试', items: [] }
  })
  const main = await f.model('other-main-model', { contextWindow: 1048576 })
  const independent = await f.model('subbot-compaction-model', { contextWindow: 8192, shareAttachments: true })
  await f.api('/chat/models', { action: 'select', id: main.id })
  await f.api('/context/settings', { minRecentTurns: 2, maxRecentTurns: 4 })
  const bot = await f.api('/subbots', { displayName: '独立压缩', personalScope: true, projectIds: [],
    modelMode: 'explicit', modelId: independent.id })
  const thread = await f.api('/threads', { instanceId: bot.id, title: '压缩隔离用例' })
  for (let i = 0; i < 14; i++) {
    message(f.app.db, thread.id, 'user', 'message', `ISOLATED_HISTORY_${i} ` + '独立上下文内容'.repeat(18))
    message(f.app.db, thread.id, 'assistant', 'message', '知道了')
  }
  const run = () => runCompactionOnce({ db: f.app.db, dir: f.dir, threadId: thread.id, trigger: 'manual' })
  const compacted = await run()
  assert.equal(compacted.status, 'done', JSON.stringify(compacted))
  assert.equal(compacted.segment.modelId, independent.id)
  assert.ok(requests.length > 0)
  assert.ok(requests.every(body => body.model === 'subbot-compaction-model'))
  assert.match(JSON.stringify(requests[0]), /ISOLATED_HISTORY_/)
  const count = requests.length
  await f.api(`/subbots/${bot.id}`, { permissions: { allowExternalShare: false } }, 'PATCH')
  assert.equal((await run()).status, 'failed')
  assert.equal(requests.length, count)
})

test('embedding indexing filters live bot and attachment grants and aborts on in-flight revocation', async t => {
  const requests = []
  const held = Promise.withResolvers()
  t.after(held.resolve)
  const f = await fixture(t, async body => {
    requests.push(JSON.stringify(body))
    if (requests.at(-1).includes('INDEX_IN_FLIGHT_963')) await held.promise
  })
  const model = await f.model('embedding-scope-fixture')
  await f.api('/context/settings', { embeddingModelId: model.id, embeddingPath: '/embeddings' })
  const a = await f.api('/projects', { name: '向量授权项目' })
  const bot = await f.api('/subbots', { displayName: '向量授权 Bot', personalScope: false, projectIds: [a.id],
    modelMode: 'explicit', modelId: model.id, permissions: { allowExternalShare: false } })
  const thread = await f.api('/threads', { instanceId: bot.id, projectId: a.id, title: '向量资料权限' })
  message(f.app.db, thread.id, 'user', 'message', 'INDEX_PLAIN_ALLOWED_963')
  message(f.app.db, thread.id, 'user', 'message', 'INDEX_WITH_ATTACHMENT_963', { attachmentIds: ['test-attachment'] })
  const index = () => indexMissingEmbeddings(f.app.db, f.dir, { threadId: thread.id })
  assert.equal((await index()).indexed, 0)
  assert.equal(requests.length, 0)
  await f.api(`/subbots/${bot.id}`, { permissions: { allowExternalShare: true } }, 'PATCH')
  assert.equal((await index()).indexed, 1)
  assert.match(requests[0], /INDEX_PLAIN_ALLOWED_963/)
  assert.doesNotMatch(requests[0], /INDEX_WITH_ATTACHMENT_963/)

  const mid = message(f.app.db, thread.id, 'user', 'message', 'INDEX_IN_FLIGHT_963')
  const indexing = index()
  await eventually(() => requests.some(request => request.includes('INDEX_IN_FLIGHT_963')))
  await f.api(`/subbots/${bot.id}`, { permissions: { allowExternalShare: false } }, 'PATCH')
  const revoked = await indexing
  assert.equal(revoked.indexed, 0)
  assert.match(revoked.error, /权限|授权|abort/i)
  assert.equal(f.app.db.prepare('SELECT 1 FROM history_embeddings v JOIN history_index_entries e ON e.key=v.entryKey WHERE e.objectId=?').get(mid), undefined)
  assert.equal((await index()).indexed, 0)
  assert.equal(requests.length, 2, 'revocation must not trigger a retry')
  held.resolve()
})
