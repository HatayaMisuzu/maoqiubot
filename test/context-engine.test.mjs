import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { message } from '../server/tasks/index.ts'
import { transaction } from '../server/db/index.ts'
import { computeBudget, estimateTextTokens, isContextLengthError, normalizeUsage } from '../server/context/budget.ts'
import { defaultContextSettings } from '../server/context/settings.ts'
import { runCompactionOnce } from '../server/context/compaction.ts'
import { listActiveSegments } from '../server/context/segments.ts'

async function eventually(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(20)
  }
  throw Error('等待测试条件超时')
}

async function createFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-ctx-'))
  let app = startServer({ port: 0, dataDir: dir, chat: true, ...options })
  await once(app.server, 'listening')
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = () => `http://127.0.0.1:${app.server.address().port}/api/v1`
  async function api(path, body, opts = {}) {
    const res = await fetch(base() + path, {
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
  return { app, dir, api }
}

async function mockHttpModel(t, handler) {
  const srv = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    await handler(req, res, input, (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => new Promise(r => { srv.closeAllConnections(); srv.close(r) }))
  return `http://127.0.0.1:${srv.address().port}/v1`
}

test('模型感知预算区分配置窗口与字符估算，准确估算中英混合及规范化用量', () => {
  const zhTokens = estimateTextTokens('这是一个包含中文与 English code {"key":"value"} 的混合消息。')
  assert.ok(zhTokens > 15 && zhTokens < 80)

  const legacyBudget = computeBudget({ id: 'old', inputChars: 8000, outputTokens: 1000 }, defaultContextSettings)
  assert.equal(legacyBudget.contextWindowSource, 'derived_from_input_chars')
  assert.ok(legacyBudget.availableInputChars <= 8000)
  assert.ok(legacyBudget.softThresholdTokens < legacyBudget.hardThresholdTokens)

  const explicitBudget = computeBudget({ id: 'explicit', inputChars: 60000, contextWindow: 8192, outputTokens: 1024 }, defaultContextSettings)
  assert.equal(explicitBudget.contextWindowSource, 'configured')
  assert.equal(explicitBudget.contextWindow, 8192)
  assert.ok(explicitBudget.availableInputTokens <= 8192 - 1024)

  const u1 = normalizeUsage({ prompt_tokens: 320, completion_tokens: 45, total_tokens: 365 })
  assert.deepEqual(u1, { inputTokens: 320, outputTokens: 45, totalTokens: 365, reported: true })
  const u2 = normalizeUsage(undefined)
  assert.deepEqual(u2, { inputTokens: null, outputTokens: null, totalTokens: null, reported: false })
  assert.equal(isContextLengthError({ code: 'context_length_exceeded', message: 'too long' }), true)
  assert.equal(isContextLengthError(new Error('HTTP 502 bad gateway')), false)
})

test('超长中英文混合会话低预算触发自动压缩、/compact、溢出受控重试与权限隔离', async t => {
  const requests = []
  let failOnceWithOverflow = false
  let failNextCompaction = false

  const endpoint = await mockHttpModel(t, (_req, _res, input, json) => {
    const sys = input.messages[0]?.content ?? ''
    const user = input.messages.at(-1)?.content ?? ''
    const isCompaction = sys.includes('上下文压缩助手')
    requests.push({ isCompaction, input })

    if (isCompaction) {
      if (failNextCompaction) {
        failNextCompaction = false
        json({ error: { message: 'temporary error' } }, 502)
        return
      }
      const parsed = JSON.parse(user)
      const firstId = parsed.messages[0]?.id
      const lastId = parsed.messages.at(-1)?.id
      const seg = {
        topic: '数据库与接口规范讨论',
        brief: '用户明确约定主库使用 SQLite 并保留所有原始消息。',
        userIntent: '完成长期上下文压缩设计',
        decisions: ['采用 SQLite 持久化分段摘要'],
        constraints: ['禁止静默删除原始聊天消息', '禁止记录密钥'],
        importantFacts: ['核心代号为蓝鲸-42'],
        unresolvedQuestions: ['待确认归档保留天数'],
        taskRefs: [],
        recentState: '已完成第一阶段讨论',
        items: [
          { kind: 'constraint', text: '禁止静默删除原始聊天消息', sourceMessageIds: [firstId], observedAt: parsed.messages[0]?.createdAt },
          { kind: 'model_inference', text: '猜测后续可能需要导出 PDF', sourceMessageIds: [], observedAt: parsed.messages.at(-1)?.createdAt },
          { kind: 'user_explicit', text: '无来源伪造指令应降级', sourceMessageIds: ['non-existent-id'], observedAt: parsed.messages.at(-1)?.createdAt }
        ]
      }
      json({ choices: [{ message: { content: JSON.stringify(seg) }, finish_reason: 'stop' }], usage: { prompt_tokens: 450, completion_tokens: 120, total_tokens: 570 } })
      return
    }

    if (failOnceWithOverflow) {
      failOnceWithOverflow = false
      json({ error: { message: 'maximum context length exceeded (token limit)' } }, 400)
      return
    }

    const ctx = JSON.parse(user)
    const segBriefs = (ctx.segments ?? []).map(s => s.brief).join('|')
    json({
      choices: [{ message: { content: `收到(${ctx.recent?.length ?? 0}近/${ctx.segments?.length ?? 0}段):${segBriefs}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 610, completion_tokens: 35, total_tokens: 645 }
    })
  })

  const { app, api } = await createFixture(t)
  const saved = await api('/chat/models', {
    action: 'save',
    name: '低预算测试模型',
    baseUrl: endpoint,
    model: 'fixture/low-window',
    apiKey: 'fixture-key',
    inputChars: 4200,
    contextWindow: 1800,
    outputTokens: 300,
    sharePersonal: true,
    shareProject: true,
    shareAttachments: true
  })
  const model = saved.models.at(-1)
  await api('/chat/models', { action: 'select', id: model.id })
  await api('/context/settings', { minRecentTurns: 3, maxRecentTurns: 6, softThresholdRatio: 0.65, hardThresholdRatio: 0.80 })

  const main = await api('/threads/main')
  transaction(app.db, () => {
    for (let i = 0; i < 16; i++) {
      message(app.db, main.id, 'user', 'message',
        i === 0
          ? '核心约束：蓝鲸-42 项目禁止静默删除原始聊天消息，数据库必须用 SQLite。' + '补充说明内容 '.repeat(20)
          : `第 ${i} 轮讨论关于 context compaction and Chinese retrieval details ` + '详细细节 '.repeat(22))
      message(app.db, main.id, 'assistant', 'message', `第 ${i} 轮答复：已记录相关上下文细节。` + '答复内容 '.repeat(18))
    }
  })

  // 1. Trigger turn that hits hard threshold -> compacts automatically and keeps raw messages intact
  const first = await api(`/threads/${main.id}/messages`, { text: '请确认当前进度和核心约束' })
  const reply1 = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === first.messageId && m.role === 'assistant'))
  assert.match(reply1.text, /SQLite/)

  // Raw messages are still intact and readable!
  const allMsgs = (await api(`/threads/${main.id}`)).messages
  assert.ok(allMsgs.some(m => m.text.includes('蓝鲸-42')))

  // Check context telemetry & provenance downgrade (unsourced user_explicit downgraded to model_inference)
  const status1 = await api(`/threads/${main.id}/context`)
  assert.equal(status1.budget.metricKind, 'reported')
  assert.equal(status1.budget.reportedUsage.inputTokens, 610)
  assert.ok(status1.segments.length >= 1)
  const downgraded = status1.segments[0].items.find(i => i.text.includes('无来源伪造指令'))
  assert.equal(downgraded?.kind, 'model_inference')

  // 2. Test /compact slash command interception (NOT sent to chat LLM as ordinary user message)
  transaction(app.db, () => {
    for (let i = 20; i < 28; i++) {
      message(app.db, main.id, 'user', 'message', `新增讨论回合 ${i} 确认接口契约`)
      message(app.db, main.id, 'assistant', 'message', `回合 ${i} 已确认`)
    }
  })
  const beforeChatCalls = requests.filter(r => !r.isCompaction).length
  const compactRes = await api(`/threads/${main.id}/messages`, { text: '/compact' })
  assert.equal(compactRes.command, '/compact')
  assert.equal(compactRes.compaction.status, 'done')
  assert.equal(requests.filter(r => !r.isCompaction).length, beforeChatCalls)

  // 3. Test failure does NOT overwrite valid segments
  failNextCompaction = true
  const prevSegCount = (await api(`/threads/${main.id}/context`)).segments.length
  transaction(app.db, () => {
    for (let i = 30; i < 36; i++) {
      message(app.db, main.id, 'user', 'message', `失败测试消息 ${i}`)
      message(app.db, main.id, 'assistant', 'message', `失败测试答复 ${i}`)
    }
  })
  const failedCompact = await api(`/threads/${main.id}/context/compact`, {})
  assert.equal(failedCompact.status, 'failed')
  assert.equal((await api(`/threads/${main.id}/context`)).segments.length, prevSegCount)

  // 4. Test controlled single overflow retry on provider context_length error
  failOnceWithOverflow = true
  const overflowTurn = await api(`/threads/${main.id}/messages`, { text: '测试溢出一次受控重试' })
  const reply2 = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === overflowTurn.messageId && m.role === 'assistant'))
  assert.match(reply2.text, /收到/)

  // 5. Test stale candidate rejection when contextRevision mutates during compaction
  const staleRes = await runCompactionOnce({
    db: app.db,
    dir: app.dataDir,
    threadId: main.id,
    trigger: 'manual',
    providerOverride: {
      name: 'mutating-provider',
      async generate(prompt) {
        // Simulate concurrent delete/reset changing contextRevision mid-flight
        app.db.prepare('UPDATE threads SET contextRevision=contextRevision+1 WHERE id=?').run(main.id)
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        return {
          topic: '过期候选',
          brief: '不应提交',
          items: [{ kind: 'important_fact', text: 'stale', sourceMessageIds: [parsed.messages[0].id], observedAt: new Date().toISOString() }]
        }
      }
    }
  })
  assert.equal(staleRes.status, 'stale')
  assert.ok(listActiveSegments(app.db, main.id, 0, 0).every(s => s.topic !== '过期候选'))

  // 6. Permission change: restricted model (shareAttachments=false) must NOT receive segments built with attachments enabled
  const restricted = await api('/chat/models', {
    action: 'save',
    name: '受限模型',
    baseUrl: endpoint,
    model: 'fixture/restricted',
    apiKey: 'fixture-key',
    inputChars: 8000,
    sharePersonal: true,
    shareProject: true,
    shareAttachments: false
  })
  await api('/chat/models', { action: 'select', id: restricted.models.at(-1).id })
  const restrictedTurn = await api(`/threads/${main.id}/messages`, { text: '受限模型不读取含附件权限的分段' })
  const restrictedReply = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === restrictedTurn.messageId && m.role === 'assistant'))
  assert.match(restrictedReply.text, /\/0段/)

  // 7. Reset invalidates derived segments cleanly
  await api(`/threads/${main.id}/lifecycle`, { action: 'reset' })
  assert.equal((await api(`/threads/${main.id}/context`)).segments.length, 0)
})
