import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer } from 'node:http'
import { startServer } from '../server/index.ts'
import { openDatabase } from '../server/db/index.ts'
import { subbotWorker } from '../server/chat/subbot-runtime.ts'
import { createSubbot } from '../server/subbots/index.ts'
import { createThread, message } from '../server/tasks/index.ts'

async function eventually(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(20)
  }
  throw Error('等待测试条件超时')
}

async function createApp(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-mb-rt-'))
  const app = startServer({
    port: 0,
    dataDir: dir,
    chat: opts.chat ?? true,
    chatProvider: opts.chatProvider
  })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  async function api(path, body, reqOpts = {}) {
    const res = await fetch(base + path, {
      method: reqOpts.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: {
        Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, reqOpts.status ?? 200, data.error)
    return data
  }
  return { app, dir, base, api }
}

test('小毛球模型解析：inherit 动态跟随主模型、explicit 独立固定、停用/删除显式失效不回退、纯文本诚实声明无工具', async t => {
  // Spin up two mock OpenAI-compatible HTTP servers (one with tools, one plain-text-only)
  const hits = []
  const makeMockModelServer = (label, toolEnabled) => createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    hits.push({ label, hasTools: Array.isArray(body.tools) && body.tools.length > 0 })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    const content = toolEnabled
      ? JSON.stringify({ action: 'reply', text: `来自 ${label} 的回复` })
      : `来自纯文本模型 ${label} 的自然回答`
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }))
  })

  const srv1 = makeMockModelServer('Model-One', true)
  const srv2 = makeMockModelServer('Model-Two', false)
  srv1.listen(0, '127.0.0.1')
  srv2.listen(0, '127.0.0.1')
  await Promise.all([once(srv1, 'listening'), once(srv2, 'listening')])
  t.after(() => { srv1.close(); srv2.close() })

  const { api } = await createApp(t)
  const m1 = await api('/chat/models', {
    action: 'save',
    name: '模型一号',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${srv1.address().port}/v1`,
    model: 'model-one',
    tools: true,
    structured: true,
    stream: false,
    shareProject: true,
    sharePersonal: true,
    shareAttachments: true,
    allowLanHttp: true
  })
  const m1Id = m1.models.find(m => m.name === '模型一号').id

  const m2 = await api('/chat/models', {
    action: 'save',
    name: '纯文本二号',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${srv2.address().port}/v1`,
    model: 'model-two',
    tools: false,
    structured: false,
    stream: false,
    shareProject: true,
    sharePersonal: true,
    shareAttachments: true,
    allowLanHttp: true
  })
  const m2Id = m2.models.find(m => m.name === '纯文本二号').id

  // Select m1 as main active model
  await api('/chat/models', { action: 'select', id: m1Id })

  const subInherit = await api('/subbots', {
    displayName: '跟随小毛球',
    rolePrompt: '跟随主模型',
    modelMode: 'inherit',
    personalScope: true
  })
  const subExplicit = await api('/subbots', {
    displayName: '固定小毛球',
    rolePrompt: '固定用二号纯文本模型',
    modelMode: 'explicit',
    modelId: m2Id,
    personalScope: true
  })
  assert.equal(subInherit.resolvedModel.effectiveModelId, m1Id)
  assert.equal(subExplicit.resolvedModel.effectiveModelId, m2Id)

  // Switch main model to m2 -> subInherit dynamically follows m2, subExplicit stays on m2!
  await api('/chat/models', { action: 'select', id: m2Id })
  const subInheritNow = await api(`/subbots/${subInherit.id}`)
  assert.equal(subInheritNow.resolvedModel.effectiveModelId, m2Id)

  // Chat with plain-text subExplicit -> must pass NO tools and succeed cleanly
  const thExp = await api('/threads', { instanceId: subExplicit.id, title: '纯文本测试' })
  await api(`/threads/${thExp.id}/messages`, { text: '请直接回答' })
  await eventually(async () => {
    const snap = await api(`/threads/${thExp.id}`)
    return snap.messages.some(m => m.role === 'assistant' && m.text.includes('纯文本模型 Model-Two'))
  })
  assert.equal(hits.at(-1).hasTools, false)

  // Switch main back to m1 and disable m2 -> subExplicit becomes unavailable (NO silent fallback to m1!)
  await api('/chat/models', { action: 'select', id: m1Id })
  await api('/chat/models', { action: 'toggle', id: m2Id, disabled: true })
  const broken = await api(`/subbots/${subExplicit.id}`)
  assert.equal(broken.resolvedModel.available, false)
  assert.match(broken.resolvedModel.reason || '', /停用|不存在|不可用/)

  // Sending a message to broken subbot fails explicitly rather than falling back to m1
  await api(`/threads/${thExp.id}/messages`, { text: '再次发送' }, { status: 409 })
})

test('小毛球多步工具循环、权限边界、文件/数据工具、在途撤权、有界并行不阻塞主聊与重启恢复', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'maoqiu-sub-files-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'maoqiu-sub-out-'))
  writeFileSync(join(workDir, 'sales.csv'), 'region,amount\nEast,100\nWest,250\nEast,150\n', 'utf8')
  writeFileSync(join(workDir, 'notes.md'), '# 项目笔记\n旧内容行\n', 'utf8')
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  // Barrier for verifying true bounded parallelism between subbot A and subbot B + unblocked main chat!
  let aEntered = false
  let bEntered = false
  let releaseParallel
  const parallelGate = new Promise(r => { releaseParallel = r })
  let revokeSubbotGate
  const revokeStarted = new Promise(r => { revokeSubbotGate = r })
  let finishRevokeCall
  const revokeRelease = new Promise(r => { finishRevokeCall = r })

  const stepBySubbot = new Map()
  const provider = {
    name: 'fixture-multi',
    async generate(prompt, _att, options) {
      if (prompt.includes('在途撤权测试')) {
        revokeSubbotGate()
        await new Promise((resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal.reason || new Error('aborted')), { once: true })
          revokeRelease.then(resolve)
        })
        return { action: 'reply', text: '绝不应该被提交' }
      }
      if (prompt.includes('主聊即时测试')) {
        return { action: 'reply', text: '主聊完全未被阻塞！' }
      }
      if (prompt.includes('并行测试A')) {
        aEntered = true
        if (aEntered && bEntered) releaseParallel()
        await parallelGate
        return { action: 'reply', text: '并行A完成' }
      }
      if (prompt.includes('并行测试B')) {
        bEntered = true
        if (aEntered && bEntered) releaseParallel()
        await parallelGate
        return { action: 'reply', text: '并行B完成' }
      }
      if (prompt.includes('多步工具任务')) {
        const count = (stepBySubbot.get('tools') || 0) + 1
        stepBySubbot.set('tools', count)
        if (count === 1) {
          return {
            action: 'tool',
            tool: 'data_process',
            arguments: JSON.stringify({ root: 0, path: 'sales.csv', groupBy: 'region', aggregate: { field: 'amount', op: 'sum' } })
          }
        }
        if (count === 2) {
          return {
            action: 'tool',
            tool: 'local_files_edit',
            arguments: JSON.stringify({ root: 0, path: 'notes.md', mode: 'replace', find: '旧内容行', replace: '已汇总 East=250 West=250' })
          }
        }
        if (count === 3) {
          // Try unauthorized tool (subbot_manage is forbidden for subbots!)
          return {
            action: 'tool',
            tool: 'subbot_manage',
            arguments: JSON.stringify({ action: 'list' })
          }
        }
        if (count === 4) {
          // Try path traversal outside authorized root!
          return {
            action: 'tool',
            tool: 'local_files_search',
            arguments: JSON.stringify({ root: 0, path: '..', query: 'TOP_SECRET' })
          }
        }
        return {
          action: 'reply',
          text: '多步工具完成：East=250，notes.md 已更新，越权调用已被拦截。'
        }
      }
      return { action: 'reply', text: '收到。' }
    }
  }

  const { api } = await createApp(t, { chatProvider: provider })
  await api('/chat/policy', {
    readRoots: [workDir],
    writeRoots: [workDir]
  })

  const subA = await api('/subbots', {
    displayName: '工具小毛球A',
    rolePrompt: '负责数据处理和笔记编辑',
    personalScope: true,
    permissions: {
      allowedTools: ['data_process', 'local_files_read', 'local_files_search', 'local_files_edit', 'bot_memory_manage'],
      readRoots: [workDir],
      writeRoots: [workDir]
    }
  })
  const subB = await api('/subbots', {
    displayName: '并行小毛球B',
    rolePrompt: '负责并行处理任务',
    personalScope: true
  })

  // 1. Multi-step tool execution + forbidden tool & path traversal rejection
  const thA = await api('/threads', { instanceId: subA.id, title: '多步测试' })
  await api(`/threads/${thA.id}/messages`, { text: '执行多步工具任务' })
  const snapA = await eventually(async () => {
    const s = await api(`/threads/${thA.id}`)
    return s.messages.some(m => m.role === 'assistant' && m.text.includes('East=250')) ? s : null
  })
  assert.ok(readFileSync(join(workDir, 'notes.md'), 'utf8').includes('已汇总 East=250 West=250'))
  const toolMsgs = snapA.messages.filter(m => m.kind === 'tool')
  assert.equal(toolMsgs.find(m => m.data?.tool === 'data_process')?.data?.ok, true)
  assert.equal(toolMsgs.find(m => m.data?.tool === 'local_files_edit')?.data?.ok, true)
  assert.equal(toolMsgs.find(m => m.data?.tool === 'subbot_manage')?.data?.ok, false)
  assert.equal(toolMsgs.find(m => m.data?.tool === 'local_files_search')?.data?.ok, false)

  // 2. Bounded parallelism across subA & subB + main chat stays completely unblocked!
  const thB = await api('/threads', { instanceId: subB.id, title: '并行B' })
  const mainThread = await api('/threads/main')
  await Promise.all([
    api(`/threads/${thA.id}/messages`, { text: '并行测试A' }),
    api(`/threads/${thB.id}/messages`, { text: '并行测试B' }),
    api(`/threads/${mainThread.id}/messages`, { text: '主聊即时测试' })
  ])
  await eventually(async () => {
    const [sA, sB, sMain] = await Promise.all([
      api(`/threads/${thA.id}`),
      api(`/threads/${thB.id}`),
      api(`/threads/${mainThread.id}`)
    ])
    return sA.messages.some(m => m.text.includes('并行A完成')) &&
      sB.messages.some(m => m.text.includes('并行B完成')) &&
      sMain.messages.some(m => m.text.includes('主聊完全未被阻塞'))
  })
  assert.equal(aEntered && bEntered, true, '两个小毛球应真正并行执行并通过屏障')

  // 3. In-flight revocation: updating/pausing subbot mid-turn immediately aborts in-flight execution!
  const thRevoke = await api('/threads', { instanceId: subB.id, title: '撤权测试' })
  await api(`/threads/${thRevoke.id}/messages`, { text: '在途撤权测试' })
  await revokeStarted
  await api(`/subbots/${subB.id}/lifecycle`, { action: 'pause' })
  finishRevokeCall()
  await sleep(120)
  const snapRevoke = await api(`/threads/${thRevoke.id}`)
  assert.equal(snapRevoke.messages.some(m => m.text.includes('绝不应该被提交')), false)
})

test('小毛球重启恢复：区分 queued / working / inFlight uncertain，不重放结果不明的副作用操作', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-sub-rec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  const sub = createSubbot(db, dir, { displayName: '恢复小毛球', rolePrompt: '测试重启恢复', personalScope: true })
  const th1 = createThread(db, dir, { instanceId: sub.id, projectId: null, title: '无副作用中断' })
  const th2 = createThread(db, dir, { instanceId: sub.id, projectId: null, title: '在途工具中断' })
  const m1 = message(db, th1.id, 'user', 'message', '继续回答我')
  const m2 = message(db, th2.id, 'user', 'message', '写入某个外部文件')

  // Simulate crash: job1 was working before any tool; job2 was working WITH an inFlight tool & NO receipt!
  db.prepare("INSERT INTO chat_jobs(threadId,messageId,status,kind) VALUES(?,?,'working','subbot_turn')").run(th1.id, m1)
  db.prepare("INSERT INTO chat_jobs(threadId,messageId,status,kind,inFlight) VALUES(?,?,'working','subbot_turn',?)")
    .run(th2.id, m2, JSON.stringify({ tool: 'local_files_write', args: '{}', step: 1, fingerprint: 'fp-1' }))

  const calls = []
  const worker = subbotWorker(db, dir, {
    providerOverride: {
      name: 'fixture-rec',
      async generate(prompt) {
        calls.push(prompt)
        return { action: 'reply', text: '安全恢复完成' }
      }
    }
  })
  // Job 2 must immediately be failed/uncertain and NEVER replayed!
  const job2 = db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(m2)
  assert.equal(job2.status, 'failed')
  const err2 = db.prepare("SELECT text,data FROM messages WHERE threadId=? AND kind='error'").get(th2.id)
  assert.ok(err2)
  assert.equal(JSON.parse(err2.data).uncertain, true)

  // Job 1 was safely re-queued and runs cleanly on tick
  const job1Before = db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(m1)
  assert.equal(job1Before.status, 'queued')
  worker.tick()
  await eventually(() => db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(m1).status === 'done')
  assert.equal(calls.length, 1)
  worker.close()
  db.close()
})
