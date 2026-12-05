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
import { DEFAULT_CONTEXT_WINDOW, computeBudget, estimateTextTokens, isContextLengthError, normalizeUsage } from '../server/context/budget.ts'
import { defaultContextSettings } from '../server/context/settings.ts'
import { buildContext, groupMessagesIntoTurns, selectDynamicRecentTurns } from '../server/context/builder.ts'
import { runCompactionOnce } from '../server/context/compaction.ts'
import { runDreamingPass } from '../server/context/dreaming.ts'
import { listActiveSegments, saveSegment } from '../server/context/segments.ts'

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
  const app = startServer({ port: 0, dataDir: dir, chat: true, ...options })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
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

async function prepareBackgroundModelHub(api, endpoint, name, options = {}) {
  const catalog = await api('/chat/plugins/catalog')
  await api('/chat/plugins/catalog', { action: 'stage', ids: ['model-hub'],
    expectedDigests: Object.fromEntries(catalog.packages.map(item => [item.id, item.digest])) })
  const review = await api('/chat/plugins', { action: 'review', id: 'model-hub' })
  await api('/chat/plugins', { action: 'activate', id: 'model-hub', digest: review.digest })
  const saved = await api('/chat/models', { action: 'save', name: `${name} 独立后台模型`, model: `${name}/background`,
    baseUrl: endpoint, apiKey: 'fixture-background-key', inputChars: 8000, contextWindow: 8192, outputTokens: 1000,
    sharePersonal: true, shareProject: true, shareAttachments: true })
  const model = saved.models.find(item => item.model === `${name}/background`)
  const worker = await api('/subbots', { displayName: `${name} 后台工作资源`, personalScope: true, projectIds: [],
    modelMode: 'explicit', modelId: model.id })
  const channel = await api('/model-hub', { action: 'channel', details: { name: `${name} 独立工作权益`, state: 'available',
    purpose: 'reserve', limit: 100, unit: 'calls', sessionCalls: 100, ...options.channel } })
  const route = await api('/model-hub', { action: 'route', channelId: channel.id, details: { name: `${name} 后台模型组合`,
    instanceId: worker.id, modelRef: model.id, modelVersion: `${name}/background`, enabled: true,
    taskTypes: options.taskTypes ?? ['compaction', 'compaction_rollup'] } })
  return { model, worker, channel, route }
}

test('256K 默认上下文预算、80%/92% 阈值、20~40 轮动态保留且移除 50000 字符截断', async t => {
  // Token estimation, usage normalization, and overflow detection
  const zhTokens = estimateTextTokens('这是一个包含中文与 English code {"key":"value"} 的混合消息。')
  assert.ok(zhTokens > 15 && zhTokens < 80)
  assert.deepEqual(normalizeUsage({ prompt_tokens: 320, completion_tokens: 45, total_tokens: 365 }), {
    inputTokens: 320, outputTokens: 45, totalTokens: 365, reported: true
  })
  assert.deepEqual(normalizeUsage(undefined), { inputTokens: null, outputTokens: null, totalTokens: null, reported: false })
  assert.equal(isContextLengthError({ code: 'context_length_exceeded', message: 'too long' }), true)
  assert.equal(isContextLengthError(new Error('HTTP 502 bad gateway')), false)

  // Default 256K settings & dynamic window budget
  assert.equal(DEFAULT_CONTEXT_WINDOW, 256_000)
  assert.equal(defaultContextSettings.softThresholdRatio, 0.80)
  assert.equal(defaultContextSettings.hardThresholdRatio, 0.92)
  assert.equal(defaultContextSettings.minRecentTurns, 20)
  assert.equal(defaultContextSettings.maxRecentTurns, 40)

  const defaultBudget = computeBudget(null, defaultContextSettings)
  assert.equal(defaultBudget.contextWindow, 256_000)
  assert.equal(defaultBudget.contextWindowSource, 'default_256k')
  assert.equal(defaultBudget.availableInputTokens, defaultBudget.contextWindow - defaultBudget.outputReserve - defaultBudget.safetyMargin)
  assert.equal(defaultBudget.softThresholdTokens, Math.floor(defaultBudget.availableInputTokens * 0.80))
  assert.equal(defaultBudget.hardThresholdTokens, Math.floor(defaultBudget.availableInputTokens * 0.92))
  assert.ok(defaultBudget.availableInputChars > 200_000)

  const legacyBudget = computeBudget({ id: 'old', inputChars: 8000, outputTokens: 1000 }, defaultContextSettings)
  assert.equal(legacyBudget.contextWindowSource, 'derived_from_input_chars')
  assert.ok(legacyBudget.availableInputChars <= 8000)

  const bigModelBudget = computeBudget({ id: 'big', inputChars: 24000, contextWindow: 256_000, outputTokens: 8192 }, defaultContextSettings)
  assert.equal(bigModelBudget.contextWindowSource, 'configured')
  assert.ok(bigModelBudget.availableInputTokens > 200_000 && bigModelBudget.availableInputChars > 200_000)

  // Dynamic 20..40 recent turn retention adapts to per-turn token weight
  const shortRows = Array.from({ length: 45 }, (_, i) => [
    { id: `su-${i}`, role: 'user', text: `短问题 ${i}` },
    { id: `sa-${i}`, role: 'assistant', text: `短回答 ${i}` }
  ]).flat()
  const shortSplit = selectDynamicRecentTurns(groupMessagesIntoTurns(shortRows), {
    minRecentTurns: 20, maxRecentTurns: 40, targetRecentTokens: 120_000, hardCeilingTokens: 180_000
  })
  assert.equal(shortSplit.recentTurns.length, 40)
  assert.equal(shortSplit.olderTurns.length, 5)

  const heavyRows = Array.from({ length: 35 }, (_, i) => [
    { id: `hu-${i}`, role: 'user', text: `长讨论 ${i}: ` + '中文技术架构详情段落'.repeat(300) },
    { id: `ha-${i}`, role: 'assistant', text: `长回复 ${i}: ` + '详细实现方案与代码说明'.repeat(300) }
  ]).flat()
  const heavyTurns = groupMessagesIntoTurns(heavyRows)
  const heavySplit = selectDynamicRecentTurns(heavyTurns, {
    minRecentTurns: 20, maxRecentTurns: 40,
    targetRecentTokens: heavyTurns[0].tokens * 24,
    hardCeilingTokens: heavyTurns[0].tokens * 30
  })
  assert.ok(heavySplit.recentTurns.length >= 20 && heavySplit.recentTurns.length <= 26)
  assert.equal(heavySplit.olderTurns.length + heavySplit.recentTurns.length, 35)

  // buildContext allows > 60,000 chars on default 256K window without truncating or firing compaction prematurely
  const { app, dir, api } = await createFixture(t, { chat: false })
  const main = await api('/threads/main')
  let latestId = ''
  transaction(app.db, () => {
    for (let i = 0; i < 22; i++) {
      message(app.db, main.id, 'user', 'message', `第 ${i} 轮完整保留测试 ` + '技术背景说明 '.repeat(220))
      latestId = message(app.db, main.id, 'assistant', 'message', `第 ${i} 轮答复 ` + '实现方案细节 '.repeat(220))
    }
    latestId = message(app.db, main.id, 'user', 'message', '当前最新提问')
  })
  const curRow = app.db.prepare('SELECT rowid AS sequence, id, text FROM messages WHERE id=?').get(latestId)
  const built = await buildContext({
    db: app.db, dir, thread: main,
    current: { id: String(curRow.id), text: String(curRow.text), sequence: Number(curRow.sequence) },
    currentEvent: { kind: 'user_message' }, persona: '你是小毛球', model: null, modelId: 'codex',
    sharing: { mayShareProject: true, maySharePersonal: true, mayShareAttachments: true, mayShareHistory: true, personalInProject: true },
    availableTools: [], toolBudget: { used: 0, softLimit: 10, hardLimit: 20 }, toolResults: [],
    project: null, memory: [], explicitMaterials: [], sharedMaterialIds: [], attachments: [], rawAttachments: [],
    tasks: [], instances: [], recentWeb: [], resetSequence: 0, resetVersion: 0, skipAutoRecall: true
  })
  assert.ok(built.estimatedChars > 60_000)
  assert.equal(built.recentCount, 44)
  assert.equal(built.softExceeded, false)
  assert.equal(built.hardExceeded, false)
})

test('没有独立工作资源时自动压缩和记忆整理等待，不调用前台模型', async t => {
  let requests = 0
  const endpoint = await mockHttpModel(t, (_req, _res, _input, json) => {
    requests++
    json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] })
  })
  const { app, api } = await createFixture(t, { chat: false })
  const model = await api('/chat/models', { action: 'save', name: '前台模型', baseUrl: endpoint, model: 'foreground-only',
    apiKey: 'fixture-key', contextWindow: 8192, sharePersonal: true, shareProject: true })
  await api('/chat/models', { action: 'select', id: model.models.at(-1).id })
  await api('/chat/policy', { memory: true, memoryCandidates: true })
  await api('/context/settings', { dreamingEnabled: true, minRecentTurns: 2, maxRecentTurns: 4 })
  const thread = await api('/threads/main')
  transaction(app.db, () => {
    for (let i = 0; i < 10; i++) {
      message(app.db, thread.id, 'user', 'message', `长期讨论 ${i} ` + '历史内容 '.repeat(24))
      message(app.db, thread.id, 'assistant', 'message', `答复 ${i} ` + '回应内容 '.repeat(20))
    }
  })
  const compacted = await runCompactionOnce({ db: app.db, dir: app.dataDir, threadId: thread.id, trigger: 'hard_threshold' })
  assert.equal(compacted.status, 'failed')
  assert.match(compacted.error, /资源/)
  const dreamed = await runDreamingPass({ db: app.db, dir: app.dataDir, projectId: null, force: true })
  assert.equal(dreamed.status, 'failed')
  assert.match(dreamed.error, /资源/)
  assert.equal(requests, 0)
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM model_hub_background_calls').get().n, 0)
})

test('记忆整理最后一次合法工作调用保留结果，额度耗尽和途中撤权不回退主模型', async t => {
  const requests = []
  let revoke = false
  let api, resource
  const endpoint = await mockHttpModel(t, async (_req, _res, input, json) => {
    requests.push(input.model)
    const payload = JSON.parse(input.messages.at(-1).content)
    if (requests.length === 1) {
      resource.route = await api('/model-hub', { action: 'evidence', id: resource.route.id,
        expectedRevision: resource.route.revision, details: { kind: 'user', version: 'fixture/dreaming/background',
          capability: 'text', result: 'unknown', conclusion: '补充能力记录不改变已授权后台调用' } })
    }
    if (revoke) {
      resource.route = await api('/model-hub', { action: 'route', id: resource.route.id,
        expectedRevision: resource.route.revision, details: { enabled: false } })
    }
    const original = payload.messages.at(-1)
    json({ choices: [{ message: { content: JSON.stringify({ candidates: [{ body: original.text,
      factKey: 'maintenance-model-isolation', type: 'preference', evidenceQuote: original.text,
      sourceMessageIds: [original.id] }] }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 } })
  })
  const f = await createFixture(t, { chat: false })
  api = f.api
  const mainModel = await api('/chat/models', { action: 'save', name: '前台隔离计数', baseUrl: endpoint,
    model: 'foreground-dreaming', apiKey: 'fixture-key', sharePersonal: true, shareProject: true })
  await api('/chat/models', { action: 'select', id: mainModel.models.at(-1).id })
  resource = await prepareBackgroundModelHub(api, endpoint, 'fixture/dreaming', { taskTypes: ['dreaming'],
    channel: { limit: 1, sessionCalls: 3 } })
  await api('/chat/policy', { memory: true, memoryCandidates: true })
  const thread = await api('/threads/main')
  message(f.app.db, thread.id, 'user', 'message', '今后文档统一使用中文标题。')
  const first = await api('/context/dreaming/run', { threadId: thread.id })
  assert.equal(first.status, 'done', JSON.stringify(first))
  assert.equal(first.proposedCount, 1)
  const firstCursor = f.app.db.prepare('SELECT lastMessageRowid FROM dreaming_state WHERE scopeKey=?').get('thread:' + thread.id).lastMessageRowid
  message(f.app.db, thread.id, 'user', 'message', '今后归档都保留原始出处。')
  const exhausted = await api('/context/dreaming/run', { threadId: thread.id })
  assert.equal(exhausted.status, 'failed')
  assert.equal(requests.length, 1)
  assert.equal(f.app.db.prepare('SELECT lastMessageRowid FROM dreaming_state WHERE scopeKey=?').get('thread:' + thread.id).lastMessageRowid, firstCursor)
  resource.channel = await api('/model-hub', { action: 'channel', id: resource.channel.id,
    expectedRevision: resource.channel.revision, details: { limit: 3 } })
  revoke = true
  const revoked = await api('/context/dreaming/run', { threadId: thread.id })
  assert.equal(revoked.status, 'failed')
  assert.equal(revoked.proposedCount, 0)
  assert.equal(f.app.db.prepare('SELECT lastMessageRowid FROM dreaming_state WHERE scopeKey=?').get('thread:' + thread.id).lastMessageRowid, firstCursor)
  assert.deepEqual(requests, ['fixture/dreaming/background', 'fixture/dreaming/background'])
  assert.deepEqual(f.app.db.prepare('SELECT totalTokens,outcome FROM model_hub_background_calls ORDER BY startedAt').all()
    .map(row => ({ ...row })), [{ totalTokens: 110, outcome: 'responded' }, { totalTokens: 110, outcome: 'responded' }])
})

test('超长中英文混合会话低预算触发自动压缩、/compact、溢出受控重试、并发失效与权限隔离', async t => {
  const requests = []
  let failOnceWithOverflow = false
  let failNextCompaction = false

  const endpoint = await mockHttpModel(t, (_req, _res, input, json) => {
    const sys = input.messages[0]?.content ?? ''
    const user = input.messages.at(-1)?.content ?? ''
    const isCompaction = sys.includes('上下文压缩助手')
    const request = { isCompaction, model: input.model, input, failed: false }
    requests.push(request)

    if (isCompaction) {
      if (failNextCompaction) {
        failNextCompaction = false
        request.failed = true
        json({ error: { message: 'temporary error' } }, 502)
        return
      }
      const parsed = JSON.parse(user)
      const firstId = parsed.messages[0]?.id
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
    action: 'save', name: '低预算测试模型', baseUrl: endpoint, model: 'fixture/low-window', apiKey: 'fixture-key',
    inputChars: 4200, contextWindow: 2400, outputTokens: 300,
    sharePersonal: true, shareProject: true, shareAttachments: true
  })
  await api('/chat/models', { action: 'select', id: saved.models.at(-1).id })
  const background = await prepareBackgroundModelHub(api, endpoint, 'fixture/low-window')
  await api('/context/settings', { minRecentTurns: 2, maxRecentTurns: 4, softThresholdRatio: 0.65, hardThresholdRatio: 0.80 })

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

  // 1. Hard threshold auto-compaction + provenance downgrade + raw messages intact
  const first = await api(`/threads/${main.id}/messages`, { text: '请确认当前进度和核心约束' })
  const reply1 = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === first.messageId && m.role === 'assistant'))
  assert.match(reply1.text, /SQLite/)
  assert.ok((await api(`/threads/${main.id}`)).messages.some(m => m.text.includes('蓝鲸-42')))

  const status1 = await api(`/threads/${main.id}/context`)
  assert.equal(status1.budget.metricKind, 'reported')
  assert.equal(status1.budget.reportedUsage.inputTokens, 610)
  assert.ok(status1.segments.length >= 1)
  assert.equal(status1.segments[0].items.find(i => i.text.includes('无来源伪造指令'))?.kind, 'model_inference')
  assert.ok(requests.some(r => r.isCompaction && r.model === 'fixture/low-window/background'))
  assert.equal(requests.some(r => r.isCompaction && r.model === 'fixture/low-window'), false)

  // 2. /compact interception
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

  // 3. Compaction failure preserves valid segments
  failNextCompaction = true
  const prevSegCount = (await api(`/threads/${main.id}/context`)).segments.length
  transaction(app.db, () => {
    for (let i = 30; i < 36; i++) {
      message(app.db, main.id, 'user', 'message', `失败测试消息 ${i}`)
      message(app.db, main.id, 'assistant', 'message', `失败测试答复 ${i}`)
    }
  })
  assert.equal((await api(`/threads/${main.id}/context/compact`, {})).status, 'failed')
  assert.equal((await api(`/threads/${main.id}/context`)).segments.length, prevSegCount)

  // 4. Controlled single overflow retry
  failOnceWithOverflow = true
  const overflowTurn = await api(`/threads/${main.id}/messages`, { text: '测试溢出一次受控重试' })
  const reply2 = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === overflowTurn.messageId && m.role === 'assistant'))
  assert.match(reply2.text, /收到/)

  // 5. Stale candidate rejection when contextRevision mutates mid-flight
  const staleRes = await runCompactionOnce({
    db: app.db, dir: app.dataDir, threadId: main.id, trigger: 'manual',
    providerOverride: {
      name: 'mutating-provider',
      async generate(prompt) {
        app.db.prepare('UPDATE threads SET contextRevision=contextRevision+1 WHERE id=?').run(main.id)
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        return {
          topic: '过期候选', brief: '不应提交',
          items: [{ kind: 'important_fact', text: 'stale', sourceMessageIds: [parsed.messages[0].id], observedAt: new Date().toISOString() }]
        }
      }
    }
  })
  assert.equal(staleRes.status, 'stale')
  assert.ok(listActiveSegments(app.db, main.id, 0, 0).every(s => s.topic !== '过期候选'))

  // 6. Permission isolation & reset invalidation
  const restricted = await api('/chat/models', {
    action: 'save', name: '受限模型', baseUrl: endpoint, model: 'fixture/restricted', apiKey: 'fixture-key',
    inputChars: 8000, sharePersonal: true, shareProject: true, shareAttachments: false
  })
  await api('/chat/models', { action: 'select', id: restricted.models.at(-1).id })
  const restrictedTurn = await api(`/threads/${main.id}/messages`, { text: '受限模型不读取含附件权限的分段' })
  const restrictedReply = await eventually(async () => (await api(`/threads/${main.id}`)).messages.find(m => m.data.replyTo === restrictedTurn.messageId && m.role === 'assistant'))
  assert.match(restrictedReply.text, /\/0段/)

  await api(`/threads/${main.id}/lifecycle`, { action: 'reset' })
  assert.equal((await api(`/threads/${main.id}/context`)).segments.length, 0)
  const backgroundCalls = app.db.prepare("SELECT count(*) AS n FROM model_hub_background_calls WHERE kind='compaction' AND outcome='responded'").get().n
  assert.equal(Number(backgroundCalls), requests.filter(r => r.isCompaction && !r.failed && r.model === 'fixture/low-window/background').length)
  assert.ok(Number(backgroundCalls) > 0)
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM model_hub_background_calls WHERE channelId=? AND totalTokens IS NOT NULL").get(background.channel.id).n,
    Number(backgroundCalls))
})

test('长期多段压缩修复最新分段读取与覆盖范围，支持历史摘要分层合并并完整保留原始消息与混合检索召回', async t => {
  const { app, dir, api } = await createFixture(t, { chat: false })
  const main = await api('/threads/main')
  const msgIds = []
  transaction(app.db, () => {
    for (let i = 0; i < 90; i++) {
      const uText = i === 0
        ? '绝对约束：代号玉兔-99 的架构必须保留原始消息与来源追溯。'
        : `长对话用户轮次 ${i}：推进模块 M${i} 的接口设计与测试。`
      msgIds.push(message(app.db, main.id, 'user', 'message', uText))
      msgIds.push(message(app.db, main.id, 'assistant', 'message', `长对话答复 ${i}：已落地模块 M${i}。`))
    }
  })

  // Seed 28 contiguous L1 segments (> old hard limit 24)
  const rowMap = new Map(app.db.prepare('SELECT id, rowid FROM messages WHERE threadId=?').all(main.id).map(r => [String(r.id), Number(r.rowid)]))
  transaction(app.db, () => {
    for (let s = 0; s < 28; s++) {
      const fromId = msgIds[s * 4], throughId = msgIds[s * 4 + 3]
      saveSegment(app.db, {
        threadId: main.id, projectId: null,
        fromMessageId: fromId, throughMessageId: throughId,
        fromRowid: rowMap.get(fromId), throughRowid: rowMap.get(throughId),
        contextRevision: 0, resetVersion: 0, modelId: 'codex', shareScope: 'att:1|per:1|prj:1',
        payload: {
          level: 1, topic: `阶段分段 S${s}`,
          brief: s === 0 ? '确立代号玉兔-99 核心约束。' : `完成了阶段 S${s} 的推进。`,
          userIntent: '持续推进', decisions: [`决策 D${s}`],
          constraints: s === 0 ? ['代号玉兔-99 必须保留原始消息'] : [],
          importantFacts: [`事实 F${s}`], unresolvedQuestions: [], taskRefs: [], recentState: `阶段 S${s} 完成`,
          items: [{ kind: 'important_fact', text: `事实 F${s}`, sourceMessageIds: [fromId], observedAt: new Date().toISOString() }]
        }
      })
    }
  })

  const activeBefore = listActiveSegments(app.db, main.id, 0, 0)
  assert.equal(activeBefore.length, 28)
  assert.equal(activeBefore.at(-1).topic, '阶段分段 S27')
  assert.equal(activeBefore.at(-1).throughRowid, rowMap.get(msgIds[27 * 4 + 3]))

  const rollupCalls = []
  const res = await runCompactionOnce({
    db: app.db, dir, threadId: main.id, trigger: 'manual',
    providerOverride: {
      name: 'rollup-fixture',
      async generate(prompt) {
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        if (parsed.mode === 'hierarchical_rollup') {
          rollupCalls.push(parsed)
          return {
            topic: 'L2 合并历史总览（含玉兔-99）',
            brief: '合并了早期多段历史，完整保留代号玉兔-99 约束及关键决策。',
            userIntent: '长期项目推进',
            decisions: parsed.segments.flatMap(s => s.decisions).slice(0, 10),
            constraints: ['代号玉兔-99 必须保留原始消息'],
            importantFacts: ['核心代号玉兔-99'], unresolvedQuestions: [], taskRefs: [],
            recentState: '早期阶段已分层归档',
            items: [{ kind: 'constraint', text: '代号玉兔-99 必须保留原始消息', sourceMessageIds: [parsed.segments[0].fromMessageId], observedAt: parsed.segments[0].createdAt }]
          }
        }
        return {
          topic: '新压缩原始对话分段', brief: '整理了最新超出保留窗口的对话轮次。',
          userIntent: '继续开发', decisions: ['保留动态 20-40 轮窗口'], constraints: [],
          importantFacts: ['新增段'], unresolvedQuestions: [], taskRefs: [], recentState: '最新段已完成',
          items: [{ kind: 'important_fact', text: '新增段', sourceMessageIds: [parsed.messages[0].id], observedAt: parsed.messages[0].createdAt }]
        }
      }
    }
  })

  assert.equal(res.status, 'done')
  assert.equal(rollupCalls.length, 1)
  assert.equal(res.rolledUp?.level, 2)
  assert.ok(res.rolledUp.mergedSegmentIds.length >= 3)
  assert.equal(res.rolledUp.fromMessageId, msgIds[0])
  assert.equal(res.rolledUp.items[0].kind, 'constraint')

  const activeAfter = listActiveSegments(app.db, main.id, 0, 0)
  assert.ok(activeAfter.length < activeBefore.length)
  assert.equal(activeAfter[0].level, 2)
  assert.equal(Number(app.db.prepare("SELECT count(*) AS n FROM context_segments WHERE threadId=? AND status='superseded'").get(main.id).n), res.rolledUp.mergedSegmentIds.length)

  await api(`/threads/${main.id}/context/rebuild`, { embeddings: false })
  const retrieved = await api(`/threads/${main.id}/context/retrieve`, { query: '玉兔-99', limit: 6 })
  assert.ok(retrieved.items.some(i => i.kind === 'message' && i.excerpt.includes('玉兔-99')))
  assert.ok(retrieved.items.some(i => i.kind === 'segment' && i.id === res.rolledUp.segmentId))
  assert.ok(retrieved.items.every(i => !res.rolledUp.mergedSegmentIds.includes(i.id)))
})

test('副会话（侧聊）同样支持 80% 软阈值后台异步压缩、92% 硬阈值与溢出恢复', async t => {
  let overflowOnce = true
  let compactionRequests = 0
  const endpoint = await mockHttpModel(t, (_req, _res, input, json) => {
    const sys = input.messages[0]?.content ?? ''
    const user = input.messages.at(-1)?.content ?? ''
    if (sys.includes('上下文压缩助手')) {
      compactionRequests++
      const parsed = JSON.parse(user)
      const firstId = parsed.messages[0]?.id
      json({
        choices: [{
          message: {
            content: JSON.stringify({
              topic: '侧聊分段摘要', brief: '已将侧聊早期讨论归档。', userIntent: '侧聊验证',
              decisions: ['侧聊同样支持动态压缩'], constraints: [], importantFacts: ['侧聊代号青鸾-7'],
              unresolvedQuestions: [], taskRefs: [], recentState: '已完成',
              items: [{ kind: 'important_fact', text: '侧聊代号青鸾-7', sourceMessageIds: [firstId], observedAt: parsed.messages[0]?.createdAt }]
            })
          }, finish_reason: 'stop'
        }]
      })
      return
    }
    if (overflowOnce) {
      overflowOnce = false
      json({ error: { message: 'This model maximum context length is exceeded' } }, 400)
      return
    }
    const ctx = JSON.parse(user)
    json({ choices: [{ message: { content: `侧聊恢复成功(segments=${ctx.segments?.length ?? 0})` }, finish_reason: 'stop' }] })
  })

  const { app, api } = await createFixture(t)
  const saved = await api('/chat/models', {
    action: 'save', name: '侧聊测试模型', baseUrl: endpoint, model: 'fixture/side-ctx', apiKey: 'fixture-key',
    contextWindow: 4096, outputTokens: 400, sharePersonal: true, shareProject: true, shareAttachments: true
  })
  await api('/chat/models', { action: 'select', id: saved.models.at(-1).id })
  await prepareBackgroundModelHub(api, endpoint, 'fixture/side-ctx')
  await api('/context/settings', { minRecentTurns: 3, maxRecentTurns: 6, softThresholdRatio: 0.80, hardThresholdRatio: 0.92 })

  const side = await api('/threads', { title: '副会话压缩测试' })
  transaction(app.db, () => {
    for (let i = 0; i < 12; i++) {
      message(app.db, side.id, 'user', 'message', i === 0 ? '侧聊核心事实：代号青鸾-7 需长期保留。' + '细节 '.repeat(40) : `侧聊第 ${i} 轮讨论 ` + '上下文内容 '.repeat(35))
      message(app.db, side.id, 'assistant', 'message', `侧聊第 ${i} 轮答复 ` + '回应内容 '.repeat(30))
    }
  })

  const sent = await api(`/threads/${side.id}/messages`, { text: '请确认侧聊溢出后自动压缩恢复' })
  const reply = await eventually(async () => (await api(`/threads/${side.id}`)).messages.find(m => m.data.replyTo === sent.messageId && m.role === 'assistant'))
  assert.match(reply.text, /侧聊恢复成功\(segments=[1-9]\d*\)/)
  assert.ok(compactionRequests >= 1)

  await api(`/threads/${side.id}/context/rebuild`, { embeddings: false })
  const recalled = await api(`/threads/${side.id}/context/retrieve`, { query: '青鸾-7', limit: 5 })
  assert.ok(recalled.items.some(i => i.kind === 'message' && i.excerpt.includes('青鸾-7')))

  // 80% soft threshold queues async background compaction without blocking reply
  const softSaved = await api('/chat/models', {
    action: 'save', name: '软阈值测试模型', baseUrl: endpoint, model: 'fixture/soft-ctx', apiKey: 'fixture-key',
    contextWindow: 12000, outputTokens: 1000, sharePersonal: true, shareProject: true, shareAttachments: true
  })
  await api('/chat/models', { action: 'select', id: softSaved.models.at(-1).id })
  const softSide = await api('/threads', { title: '软阈值异步测试' })
  transaction(app.db, () => {
    for (let i = 0; i < 10; i++) {
      message(app.db, softSide.id, 'user', 'message', `软阈值轮次 ${i}：` + '上下文分析记录'.repeat(58))
      message(app.db, softSide.id, 'assistant', 'message', `软阈值答复 ${i}：` + '本轮讨论总结内容'.repeat(50))
    }
  })
  const softSent = await api(`/threads/${softSide.id}/messages`, { text: '请回复确认软阈值异步触发' })
  const softReply = await eventually(async () => (await api(`/threads/${softSide.id}`)).messages.find(m => m.data.replyTo === softSent.messageId && m.role === 'assistant'))
  assert.match(softReply.text, /侧聊恢复成功/)
  const softJob = app.db.prepare("SELECT trigger, status FROM context_compaction_jobs WHERE threadId=? AND trigger='soft_threshold' ORDER BY id DESC LIMIT 1").get(softSide.id)
  assert.ok(softJob)
})
