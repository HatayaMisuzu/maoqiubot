import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { message } from '../server/tasks/index.ts'
import { transaction } from '../server/db/index.ts'
import { toolCall } from '../server/chat/tools.ts'

const require = createRequire(import.meta.url)
const { agentManagerEnvironment } = require('../desktop/agent-manager.cjs')

test('统一配置 API 绝不泄露密钥，并支持本地 Agent 一次性读取与调整隐藏技术设置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-agent-cfg-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  t.after(async () => {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await once(app.server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + app.server.address().port
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(baseUrl + '/api/v1' + path, {
      method,
      headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.ok, true, JSON.stringify(data))
    return data
  }

  const secretKey = 'sk-super-secret-never-expose-123456'
  const savedModels = await api('/chat/models', {
    action: 'save',
    name: '测试外部模型',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'demo-chat',
    apiKey: secretKey,
    stream: false,
    outputTokens: 1024
  })
  const ext = savedModels.models.find(m => m.name === '测试外部模型')
  assert.ok(ext)
  await api('/chat/models', { action: 'select', id: ext.id })

  const cfg = await api('/workbench/config?scope=all')
  assert.equal(JSON.stringify(cfg).includes(secretKey), false, '配置快照绝不可泄露 API Key')
  assert.equal(cfg.models.activeId, ext.id)
  assert.equal(cfg.models.items.find(m => m.id === ext.id).hasKey, true)
  assert.equal(cfg.context.settings.dreamingEnabled, false)

  const patched = await api('/workbench/config', {
    context: { dreamingEnabled: true, softThresholdRatio: 0.75 },
    policy: { toolBudget: 20, routineWrites: true },
    persona: { text: '你是简洁高效的工程搭档小毛球。' },
    modelParams: { modelId: ext.id, params: { stream: true, outputTokens: 2400 } }
  }, 'PATCH')
  assert.deepEqual(patched.applied.sort(), ['context', 'modelParams', 'persona', 'policy'])
  assert.equal(patched.config.context.settings.dreamingEnabled, true)
  assert.equal(patched.config.context.settings.softThresholdRatio, 0.75)
  assert.equal(patched.config.policy.toolBudget, 20)
  assert.equal(patched.config.policy.routineWrites, true)
  assert.equal(patched.config.persona.text, '你是简洁高效的工程搭档小毛球。')
  assert.equal(patched.config.models.items.find(m => m.id === ext.id).stream, true)
  assert.equal(patched.config.models.items.find(m => m.id === ext.id).outputTokens, 2400)
})

test('自检诊断自动识别真实摩擦并生成可一键应用且可精确回滚的优化提案', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-self-improve-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  t.after(async () => {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await once(app.server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + app.server.address().port
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(baseUrl + '/api/v1' + path, {
      method,
      headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.ok, true, JSON.stringify(data))
    return data
  }

  // Seed realistic signals: non-streaming model with low outputTokens + 10 user turns + budget_paused job
  const saved = await api('/chat/models', {
    action: 'save',
    name: '低预算慢模型',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'slow-1',
    stream: false,
    outputTokens: 800
  })
  const ext = saved.models.find(m => m.name === '低预算慢模型')
  await api('/chat/models', { action: 'select', id: ext.id })
  const main = await api('/threads/main')
  transaction(app.db, () => {
    for (let i = 0; i < 10; i++) {
      message(app.db, main.id, 'user', 'message', `偏好与对话消息 ${i}`)
    }
    app.db.prepare("INSERT INTO chat_jobs(threadId,messageId,status) VALUES(?,?,'budget_paused')")
      .run(main.id, 'paused-msg-1')
  })

  const diag1 = await api('/workbench/diagnostics', { threadId: main.id })
  assert.ok(diag1.score < 90)
  assert.ok(diag1.findings.some(f => f.id === 'model-stream-off'))
  assert.ok(diag1.findings.some(f => f.id === 'dreaming-disabled'))
  assert.ok(diag1.findings.some(f => f.id === 'budget-friction'))
  assert.ok(diag1.createdProposals.length >= 3)

  // Running diagnostics a second time must deduplicate pending proposals
  const diag2 = await api('/workbench/diagnostics', { threadId: main.id })
  assert.equal(diag2.createdProposals.length, 0)

  const list = await api('/workbench/optimizations?status=pending')
  const streamProp = list.items.find(p => p.actionKind === 'model_params' && p.payload?.params?.stream === true)
  const dreamProp = list.items.find(p => p.actionKind === 'context_settings' && p.payload?.dreamingEnabled === true)
  const budgetProp = list.items.find(p => p.actionKind === 'chat_policy' && p.payload?.toolBudget >= 20)
  assert.ok(streamProp && dreamProp && budgetProp)

  // Apply and verify exact change
  const applied = await api(`/workbench/optimizations/${dreamProp.id}/apply`, {})
  assert.equal(applied.proposal.status, 'applied')
  assert.ok(applied.proposal.rollbackSnapshot)
  assert.equal((await api('/context/settings')).dreamingEnabled, true)

  // Revert and verify exact restoration
  const reverted = await api(`/workbench/optimizations/${dreamProp.id}/revert`, {})
  assert.equal(reverted.proposal.status, 'reverted')
  assert.equal((await api('/context/settings')).dreamingEnabled, false)

  // Dismiss another proposal
  const dismissed = await api(`/workbench/optimizations/${budgetProp.id}/dismiss`, {})
  assert.equal(dismissed.status, 'dismissed')
})

test('主 Bot 可通过确认流调整人格与权限且同轮不误触授权变更中止，后台系统轮次仅限只读与提议', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-bot-selfcfg-'))
  let step = 0
  const provider = {
    name: 'self-cfg-provider',
    async generate() {
      step++
      if (step === 1) {
        return { action: 'tool', tool: 'workbench_config_get', arguments: JSON.stringify({ scope: 'persona' }) }
      }
      if (step === 2) {
        return { action: 'tool', tool: 'workbench_persona_manage', arguments: JSON.stringify({ action: 'append_rule', text: '先说结论再给细节' }) }
      }
      return { action: 'reply', text: '已经把「先说结论再给细节」写入我的人格设定啦。' }
    }
  }
  const app = startServer({ port: 0, dataDir: dir, chat: true, chatProvider: provider })
  t.after(async () => {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await once(app.server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + app.server.address().port
  const api = async (path, body) => {
    const res = await fetch(baseUrl + '/api/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.ok, true, JSON.stringify(data))
    return data
  }

  const main = await api('/threads/main')
  const sent = await api(`/threads/${main.id}/messages`, { text: '以后回复先说结论再给细节' })

  // Poll until approval proposal appears
  let snap
  for (let i = 0; i < 60; i++) {
    snap = await api(`/threads/${main.id}`)
    if (snap.mainChat?.pending?.some(j => j.proposal?.tool === 'workbench_persona_manage')) break
    await new Promise(r => setTimeout(r, 60))
  }
  const job = snap.mainChat.pending.find(j => j.proposal?.tool === 'workbench_persona_manage')
  assert.ok(job, '修改人格必须先触发用户确认卡')

  await api('/chat/approve', { messageId: sent.messageId, approvalId: job.proposal.id, approved: true })

  for (let i = 0; i < 60; i++) {
    snap = await api(`/threads/${main.id}`)
    if (snap.messages.some(m => m.role === 'assistant' && m.text.includes('写入我的人格设定'))) break
    await new Promise(r => setTimeout(r, 60))
  }
  assert.ok(snap.messages.some(m => m.role === 'assistant' && m.text.includes('写入我的人格设定')))
  const p = await api('/chat/persona')
  assert.ok(p.text.includes('先说结论再给细节'))

  // Background turn boundary: cannot dismiss/apply optimization proposals
  const created = await api('/workbench/optimizations', {
    category: 'persona',
    title: '测试边界',
    rationale: '验证后台不能静默应用',
    actionKind: 'advisory',
    payload: {}
  })
  const bgCore = {
    db: app.db, dir, thread: main, current: { id: 'm1', text: '' },
    allowedInstances: [], materials: [], attachmentIds: [],
    signal: new AbortController().signal, actor: 'user', backgroundProjectId: null
  }
  await assert.rejects(
    async () => await toolCall(bgCore, 'workbench_optimization_manage', JSON.stringify({ action: 'dismiss', id: created.proposal.id })).execute(),
    /后台任务仅允许查看或提议优化/
  )
  await assert.rejects(
    async () => await toolCall(bgCore, 'workbench_optimization_manage', JSON.stringify({ action: 'apply', id: created.proposal.id })).execute(),
    /后台任务仅允许查看或提议优化/
  )
  const bgListed = await toolCall(bgCore, 'workbench_optimization_manage', JSON.stringify({ action: 'list' })).execute()
  assert.ok(Array.isArray(bgListed.items) && bgListed.items.some(i => i.id === created.proposal.id))
})

test('agentManagerEnvironment 透传可选宿主主题同时继续隔离敏感凭据', () => {
  const darkEnv = agentManagerEnvironment({
    Path: 'C:\\Windows\\System32',
    OWNER_TOKEN: 'secret-owner'
  }, { CODEX_HOME: 'C:\\fixture\\codex' }, 'C:\\fixture\\data', 'dark')
  assert.equal(darkEnv.MAOQIU_THEME, 'dark')
  assert.equal(darkEnv.OWNER_TOKEN, undefined)

  const defaultEnv = agentManagerEnvironment({ Path: 'C:\\Windows\\System32' }, {}, 'C:\\fixture\\data')
  assert.equal(defaultEnv.MAOQIU_THEME, undefined)
})
