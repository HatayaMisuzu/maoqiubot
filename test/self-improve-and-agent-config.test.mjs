import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { message } from '../server/tasks/index.ts'
import { transaction } from '../server/db/index.ts'
import { toolCall } from '../server/chat/tools.ts'
import { codexChatArgs } from '../server/chat/provider.ts'
import { probeModel } from '../server/chat/compatible.ts'
import { codexNativeEnvironment } from '../contracts/codex-local.ts'

async function serverFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-selfcfg-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false, ...options })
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
  return { dir, app, api }
}

test('统一配置 API 不泄露密钥、本机 Codex 主聊跟随当前配置、兼容模型 403 透传上游原因', async t => {
  const { api } = await serverFixture(t)
  const secretKey = 'sk-super-secret-never-expose-123456'
  const savedModels = await api('/chat/models', {
    action: 'save', name: '测试外部模型', protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1', model: 'demo-chat',
    apiKey: secretKey, stream: false, outputTokens: 1024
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

  // Local Codex main chat follows native Codex configuration without forcing official login, while isolating workbench secrets
  const args = codexChatArgs('/tmp/decision.json', '/tmp/result.json')
  assert.equal(args[0], 'exec')
  assert.ok(!args.some(a => /forced_login_method|model_provider|chatgpt_base_url|openai_base_url/i.test(a)))
  const env = codexNativeEnvironment({
    Path: 'C:\\Windows\\System32',
    OPENAI_API_KEY: 'external-codex-key',
    OPENAI_BASE_URL: 'https://custom.example.com/v1',
    OWNER_TOKEN: 'secret-owner',
    NODE_TOKEN: 'secret-node',
    MAOQIU_MODEL_KEY_TEST: 'secret-model-key'
  })
  assert.equal(env.OPENAI_API_KEY, 'external-codex-key')
  assert.equal(env.OPENAI_BASE_URL, 'https://custom.example.com/v1')
  assert.equal(env.OWNER_TOKEN, undefined)
  assert.equal(env.NODE_TOKEN, undefined)
  assert.equal(env.MAOQIU_MODEL_KEY_TEST, undefined)

  // Compatible model HTTP 403 surfaces upstream error reason clearly
  const srv = createServer((_req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'client_not_allowed', message: '仅支持编程客户端使用' } }))
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => srv.close())
  await assert.rejects(
    async () => await probeModel({
      model: {
        id: 'm1', name: 'Test', protocol: 'openai-responses',
        baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: 'gpt-test',
        chatPath: '/responses', modelsPath: '/models', headers: {},
        inputChars: 24000, outputTokens: 1600, timeoutMs: 5000,
        structured: false, tools: false, vision: false, stream: false,
        shareProject: false, sharePersonal: false, shareAttachments: false
      },
      apiKey: 'dummy-key'
    }),
    /模型认证失败：仅支持编程客户端使用/
  )
})

test('自检诊断自动识别真实摩擦并生成可一键应用、可精确回滚及可忽略的优化提案', async t => {
  const { app, api } = await serverFixture(t)
  const saved = await api('/chat/models', {
    action: 'save', name: '低预算慢模型', protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1', model: 'slow-1', stream: false, outputTokens: 800
  })
  await api('/chat/models', { action: 'select', id: saved.models.find(m => m.name === '低预算慢模型').id })
  const main = await api('/threads/main')
  transaction(app.db, () => {
    for (let i = 0; i < 10; i++) message(app.db, main.id, 'user', 'message', `偏好与对话消息 ${i}`)
    app.db.prepare("INSERT INTO chat_jobs(threadId,messageId,status) VALUES(?,?,'budget_paused')").run(main.id, 'paused-msg-1')
  })

  const diag1 = await api('/workbench/diagnostics', { threadId: main.id })
  assert.ok(diag1.score < 90)
  assert.ok(diag1.findings.some(f => f.id === 'model-stream-off'))
  assert.ok(diag1.findings.some(f => f.id === 'dreaming-disabled'))
  assert.ok(diag1.findings.some(f => f.id === 'budget-friction'))
  assert.ok(diag1.createdProposals.length >= 3)
  assert.equal((await api('/workbench/diagnostics', { threadId: main.id })).createdProposals.length, 0)

  const list = await api('/workbench/optimizations?status=pending')
  const streamProp = list.items.find(p => p.actionKind === 'model_params' && p.payload?.params?.stream === true)
  const dreamProp = list.items.find(p => p.actionKind === 'context_settings' && p.payload?.dreamingEnabled === true)
  const budgetProp = list.items.find(p => p.actionKind === 'chat_policy' && p.payload?.toolBudget >= 20)
  assert.ok(streamProp && dreamProp && budgetProp)

  const applied = await api(`/workbench/optimizations/${dreamProp.id}/apply`, {})
  assert.equal(applied.proposal.status, 'applied')
  assert.ok(applied.proposal.rollbackSnapshot)
  assert.equal((await api('/context/settings')).dreamingEnabled, true)

  const reverted = await api(`/workbench/optimizations/${dreamProp.id}/revert`, {})
  assert.equal(reverted.proposal.status, 'reverted')
  assert.equal((await api('/context/settings')).dreamingEnabled, false)
  assert.equal((await api(`/workbench/optimizations/${budgetProp.id}/dismiss`, {})).status, 'dismissed')
})

test('主 Bot 可通过确认流调整人格且同轮不误触授权变更中止，后台系统轮次仅限只读与提议', async t => {
  let step = 0
  const provider = {
    name: 'self-cfg-provider',
    async generate() {
      step++
      if (step === 1) return { action: 'tool', tool: 'workbench_config_get', arguments: JSON.stringify({ scope: 'persona' }) }
      if (step === 2) return { action: 'tool', tool: 'workbench_persona_manage', arguments: JSON.stringify({ action: 'append_rule', text: '先说结论再给细节' }) }
      return { action: 'reply', text: '已经把「先说结论再给细节」写入我的人格设定啦。' }
    }
  }
  const { dir, app, api } = await serverFixture(t, { chat: true, chatProvider: provider })
  const main = await api('/threads/main')
  const sent = await api(`/threads/${main.id}/messages`, { text: '以后回复先说结论再给细节' })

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
  assert.ok((await api('/chat/persona')).text.includes('先说结论再给细节'))

  const created = await api('/workbench/optimizations', {
    category: 'persona', title: '测试边界', rationale: '验证后台不能静默应用', actionKind: 'advisory', payload: {}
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
