import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { compatibleProvider } from '../server/chat/compatible.ts'
import { defaultSubbotPermissions } from '../server/subbots/index.ts'
import { resolveEffectiveBudget } from '../server/chat/subbot-execution.ts'

async function startTempServer(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-budget-'))
  const app = startServer({ port: 0, dataDir, ...options })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const baseUrl = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const api = async (path, body, method = body ? 'POST' : 'GET', expectedStatus = 200) => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
    })
    const json = await res.json()
    if (expectedStatus !== null) assert.equal(res.status, expectedStatus, `${method} ${path}: ${JSON.stringify(json)}`)
    return { status: res.status, body: json }
  }
  return { app, dataDir, baseUrl, api }
}

test('Stage 1: 30 分钟后台任务与大步数配置不被隐藏 600s/120s/20步 cap 截断，显式子 Bot 硬限仍严格生效', async t => {
  const { api } = await startTempServer(t)
  const { body: defaultBot } = await api('/subbots', { displayName: '默认预算小毛球', personalScope: true, projectIds: [] })
  const { body: strictBot } = await api('/subbots', {
    displayName: '显式硬限小毛球',
    personalScope: true,
    projectIds: [],
    permissions: { maxSteps: 3, maxToolCalls: 3, maxDurationMs: 15_000 }
  })

  // 默认新子 Bot 使用标准工作起点（不再是 12 步 / 120s）
  const defPerms = defaultSubbotPermissions()
  assert.ok(defPerms.maxSteps >= 40, `expected default maxSteps >= 40, got ${defPerms.maxSteps}`)
  assert.ok(defPerms.maxDurationMs >= 900_000, `expected default maxDurationMs >= 900000, got ${defPerms.maxDurationMs}`)

  // 配置 30 分钟 / 35 步 / 30 模型调用的后台任务绑定默认子 Bot，生效预算应保留 1800000ms、35 步、30 调用
  const effectiveDefault = resolveEffectiveBudget(
    { toolSteps: 35, modelCalls: 30, durationMs: 1_800_000, source: 'schedule' },
    { toolHardLimit: 100 },
    defaultBot.permissions
  )
  assert.equal(effectiveDefault.durationMs, 1_800_000)
  assert.equal(effectiveDefault.toolSteps, 35)
  assert.equal(effectiveDefault.modelCalls, 30)
  assert.equal(effectiveDefault.sources.durationMs, 'schedule')

  // 绑定显式设置了硬限的子 Bot 时，子 Bot 显式硬限必须严格压低有效预算
  const effectiveStrict = resolveEffectiveBudget(
    { toolSteps: 35, modelCalls: 30, durationMs: 1_800_000, source: 'schedule' },
    { toolHardLimit: 100 },
    strictBot.permissions
  )
  assert.equal(effectiveStrict.durationMs, 15_000)
  assert.equal(effectiveStrict.toolSteps, 3)
  assert.equal(effectiveStrict.sources.durationMs, 'subbot_explicit')
  assert.equal(effectiveStrict.sources.toolSteps, 'subbot_explicit')
})

test('Stage 1: 主聊 toolHardLimit 可配置超过 100（最高 500），continueBudget 不被硬编码 100 锁死', async t => {
  let count = 0
  const { app, api } = await startTempServer(t, {
    chatProvider: {
      name: 'mock-long',
      async generate() {
        count++
        if (count <= 105) {
          return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: `${count}+1` }) }
        }
        return { action: 'reply', text: `completed ${count - 1} steps` }
      }
    }
  })
  const { body: policy } = await api('/chat/policy', { toolBudget: 20, toolHardLimit: 300 })
  assert.equal(policy.toolHardLimit, 300)

  const { body: thread } = await api('/threads', { title: '长工具链测试' })
  await api(`/threads/${thread.id}/budget`, { toolBudget: { softLimit: 20, hardLimit: 102 } })
  const { body: sent } = await api(`/threads/${thread.id}/messages`, { text: '执行超过100步的计算' })

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const job = app.db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(sent.messageId)
    if (job?.status === 'budget_paused') break
    await new Promise(r => setTimeout(r, 40))
  }
  const paused = app.db.prepare('SELECT status, checkpoint FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(paused?.status, 'budget_paused')
  assert.equal(JSON.parse(paused.checkpoint).steps, 102)

  // 续行至 120 步（超过旧 100 硬编码上限，但低于策略 300 上限）
  const { body: resumed } = await api('/chat/continue', { messageId: sent.messageId, hardLimit: 120 })
  assert.equal(resumed.hardLimit, 120)

  const doneDeadline = Date.now() + 8000
  while (Date.now() < doneDeadline) {
    const job = app.db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(sent.messageId)
    if (job?.status === 'done') break
    await new Promise(r => setTimeout(r, 40))
  }
  const finalJob = app.db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(finalJob?.status, 'done')
  assert.equal(count, 106)
})

test('Stage 1: 流式请求有持续推理/输出进展时不误杀，无活动超过空闲时限或触及总截止时可靠中止', async t => {
  let mode = 'steady'
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    if (mode === 'steady') {
      // 发送 6 帧（含纯推理 reasoning_content 帧与最终文本帧），总时长 600ms > streamIdleTimeoutMs(250ms)
      const chunks = [
        { choices: [{ delta: { reasoning_content: '思考第1段' } }] },
        { choices: [{ delta: { reasoning_content: '思考第2段' } }] },
        { choices: [{ delta: { reasoning_content: '思考第3段' } }] },
        { choices: [{ delta: { content: '稳步' } }] },
        { choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }
      ]
      let i = 0
      const iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) { clearInterval(iv); return }
        if (i < chunks.length) {
          res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`)
        } else {
          clearInterval(iv)
          res.write('data: [DONE]\n\n')
          res.end()
        }
      }, 110)
      req.on('close', () => clearInterval(iv))
    } else if (mode === 'idle') {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '开始后挂起' } }] })}\n\n`)
      const timer = setTimeout(() => { if (!res.writableEnded) res.end() }, 5000)
      req.on('close', () => clearTimeout(timer))
    }
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => srv.close())

  const port = srv.address().port
  const baseModel = {
    id: 'stream-test', name: 'Stream Test', protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${port}`, model: 'test-model',
    chatPath: '/chat/completions', modelsPath: '/models', headers: {},
    inputChars: 24000, contextWindow: 64000, outputTokens: 4096,
    timeoutMs: 2000, streamIdleTimeoutMs: 280,
    structured: false, tools: false, vision: false, stream: true,
    shareProject: true, sharePersonal: true, shareAttachments: true
  }

  // 1) 持续活动（含纯推理帧）超过 280ms 空闲时限，但在 2000ms 总时限内 -> 成功
  mode = 'steady'
  const provider = compatibleProvider({ model: baseModel })
  const out = await provider.generate('sys\nhello', [], { plain: true })
  assert.equal(out.action, 'reply')
  assert.equal(out.text, '稳步完成')

  // 2) 流静默超过 streamIdleTimeoutMs (280ms) -> 504 超时
  mode = 'idle'
  const startedIdle = Date.now()
  await assert.rejects(
    () => provider.generate('sys\nhello', [], { plain: true }),
    err => err.status === 504
  )
  assert.ok(Date.now() - startedIdle < 1500, 'idle stream should abort near streamIdleTimeoutMs, not full timeoutMs')

  // 3) 即使持续有活动，也不得突破显式外部 deadline signal
  mode = 'steady'
  await assert.rejects(
    () => provider.generate('sys\nhello', [], { plain: true, signal: AbortSignal.timeout(180) }),
    err => err.status === 409 || err.status === 504
  )
})

test('Stage 1: 模型临时 429 (Retry-After) 与 503 有界退避重试，401 不重试', async t => {
  let attempts = 0
  let scenario = '429'
  const srv = createServer((_req, res) => {
    attempts++
    if (scenario === '429' && attempts === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' })
      res.end(JSON.stringify({ error: { message: 'rate limited' } }))
      return
    }
    if (scenario === '503' && attempts <= 2) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'temporarily unavailable' } }))
      return
    }
    if (scenario === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad key' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'recovered ok' } }] }))
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => srv.close())

  const model = {
    id: 'retry-test', name: 'Retry Test', protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${srv.address().port}`, model: 'test-model',
    chatPath: '/chat/completions', modelsPath: '/models', headers: {},
    inputChars: 24000, contextWindow: 64000, outputTokens: 4096,
    timeoutMs: 5000, structured: false, tools: false, vision: false, stream: false,
    shareProject: true, sharePersonal: true, shareAttachments: true
  }
  const provider = compatibleProvider({ model })

  attempts = 0; scenario = '429'
  const r1 = await provider.generate('sys\nhi', [], { plain: true })
  assert.equal(r1.text, 'recovered ok')
  assert.equal(attempts, 2)

  attempts = 0; scenario = '503'
  const r2 = await provider.generate('sys\nhi', [], { plain: true })
  assert.equal(r2.text, 'recovered ok')
  assert.equal(attempts, 3)

  attempts = 0; scenario = '401'
  await assert.rejects(() => provider.generate('sys\nhi', [], { plain: true }), err => err.status === 502)
  assert.equal(attempts, 1)
})

test('Stage 1: 定时 reminder 不强制占用终身 200 模型调用上限，且 30 分钟 agent_turn 后台执行不被 600s/120s 截断', async t => {
  const { api } = await startTempServer(t)
  const { body: thread } = await api('/threads', { title: '自动化预算验证' })
  const { body: reminder } = await api('/automations/schedules', {
    name: '纯提醒计划',
    originThreadId: thread.id,
    actionKind: 'reminder',
    instruction: '喝水提醒',
    triggerKind: 'interval',
    triggerConfig: { intervalMs: 60_000 }
  })
  assert.equal(reminder.budgetConfig.maxModelCallsTotal, null)

  const { body: agentSched } = await api('/automations/schedules', {
    name: '长后台任务计划',
    originThreadId: thread.id,
    actionKind: 'agent_turn',
    instruction: '整理报告',
    triggerKind: 'interval',
    triggerConfig: { intervalMs: 3_600_000 },
    budgetConfig: { maxStepsPerRun: 40, maxModelCallsPerRun: 35, maxDurationMs: 1_800_000 }
  })
  assert.equal(agentSched.budgetConfig.maxDurationMs, 1_800_000)
  assert.equal(agentSched.budgetConfig.maxStepsPerRun, 40)
  assert.equal(agentSched.budgetConfig.maxModelCallsPerRun, 35)
})
