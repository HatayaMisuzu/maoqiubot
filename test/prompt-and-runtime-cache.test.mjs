import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generationRequest } from '../server/chat/protocols.ts'
import { persona, savePersona } from '../server/chat/persona.ts'
import { normalizeUsage } from '../server/context/budget.ts'
import { apiResponseUsage } from '../server/db/bot-usage.ts'
import { openDatabase } from '../server/db/index.ts'
import { startServer } from '../server/index.ts'

function sampleModel(protocol) {
  return {
    id: 'm-cache',
    name: 'Cache Fixture',
    protocol,
    baseUrl: 'http://127.0.0.1:9999/v1',
    model: protocol === 'gemini' ? 'gemini-2.5-flash' : 'fixture-model',
    chatPath: protocol === 'anthropic' ? '/messages' : protocol === 'openai-responses' ? '/responses' : protocol === 'gemini' ? '/models/{model}' : '/chat/completions',
    modelsPath: '/models',
    headers: {},
    inputChars: 24000,
    contextWindow: 128000,
    outputTokens: 1600,
    timeoutMs: 30000,
    structured: false,
    tools: true,
    vision: false,
    stream: true,
    shareProject: true,
    sharePersonal: true,
    shareAttachments: true
  }
}

test('generationRequest 为四大协议输出稳定前缀与协议级 Prompt Cache 标记', () => {
  const history = [
    { role: 'user', text: '第一轮问题' },
    { role: 'assistant', text: '第一轮回答' }
  ]
  const tools = [
    { name: 'alpha_tool', description: 'A', parameters: { type: 'object', properties: {} } },
    { name: 'beta_tool', description: 'B', parameters: { type: 'object', properties: {} } }
  ]

  const anth = generationRequest(sampleModel('anthropic'), {
    system: '静态系统提示',
    user: '{"currentUserRequest":"第二轮"}',
    images: [],
    tools,
    exchanges: [],
    stream: true,
    history,
    cacheKey: 'maoqiu:main:abc'
  }).body
  assert.deepEqual(anth.system, [{ type: 'text', text: '静态系统提示', cache_control: { type: 'ephemeral' } }])
  assert.equal(anth.tools[0].cache_control, undefined)
  assert.deepEqual(anth.tools[1].cache_control, { type: 'ephemeral' })
  assert.equal(anth.messages.length, 3)
  assert.deepEqual(anth.messages[1].content[0].cache_control, { type: 'ephemeral' })

  const resp = generationRequest(sampleModel('openai-responses'), {
    system: '静态系统提示',
    user: '{"currentUserRequest":"第二轮"}',
    images: [],
    tools,
    exchanges: [],
    stream: true,
    history,
    cacheKey: 'maoqiu:main:abc'
  }).body
  assert.equal(resp.prompt_cache_key, 'maoqiu:main:abc')
  assert.equal(resp.input.length, 3)
  assert.equal(resp.input[0].role, 'user')
  assert.equal(resp.input[1].role, 'assistant')
  assert.equal(resp.input[1].content[0].type, 'output_text')

  const compat = generationRequest(sampleModel('openai-compatible'), {
    system: '静态系统提示',
    user: '{"currentUserRequest":"第二轮"}',
    images: [],
    tools,
    exchanges: [],
    stream: true,
    history,
    cacheKey: 'maoqiu:main:abc'
  }).body
  assert.equal('prompt_cache_key' in compat, false)
  assert.equal(compat.messages.length, 4)
  assert.equal(compat.messages[0].role, 'system')
  assert.equal(compat.messages[1].content, '第一轮问题')
  assert.equal(compat.messages[2].content, '第一轮回答')

  const gem = generationRequest(sampleModel('gemini'), {
    system: '静态系统提示',
    user: '{"currentUserRequest":"第二轮"}',
    images: [],
    tools,
    exchanges: [],
    stream: true,
    history
  }).body
  assert.equal(gem.contents.length, 3)
  assert.equal(gem.contents[0].role, 'user')
  assert.equal(gem.contents[1].role, 'model')
})

test('normalizeUsage 与 apiResponseUsage 正确提取四协议 cachedInputTokens 且不影响原有结构', () => {
  assert.equal(normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } }).cachedInputTokens, 80)
  assert.equal(normalizeUsage({ input_tokens: 200, output_tokens: 30, input_tokens_details: { cached_tokens: 150 } }).cachedInputTokens, 150)
  assert.equal(normalizeUsage({ input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 400 }).cachedInputTokens, 400)
  assert.equal(normalizeUsage({ promptTokenCount: 300, candidatesTokenCount: 25, cachedContentTokenCount: 220 }).cachedInputTokens, 220)
  assert.equal('cachedInputTokens' in normalizeUsage({ prompt_tokens: 10, completion_tokens: 5 }), false)

  assert.equal(apiResponseUsage('openai-compatible', { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 90 } }).cachedInputTokens, 90)
  assert.equal(apiResponseUsage('openai-responses', { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 85 } }).cachedInputTokens, 85)
  assert.equal(apiResponseUsage('anthropic', { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 500 }).cachedInputTokens, 500)
  assert.equal(apiResponseUsage('gemini', { promptTokenCount: 120, candidatesTokenCount: 15, totalTokenCount: 135, cachedContentTokenCount: 100 }).cachedInputTokens, 100)
})

test('主聊工具循环步间前缀字节级一致，多轮对话将 persona 置于静态 system 并将历史拆成独立消息', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-prompt-cache-'))
  const captured = []
  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    captured.push(body)
    const last = body.messages.at(-1)
    const isToolResult = last?.role === 'tool'
    const isFirstTurn = captured.length <= 2
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (isFirstTurn && !isToolResult) {
      res.write('data: ' + JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_calc_1', function: { name: 'utility_calculate', arguments: '{"expression":"6*7"}' } }] }, finish_reason: 'tool_calls' }]
      }) + '\n\n')
    } else {
      const reply = isFirstTurn ? '结果是 42' : '第二轮也命中缓存前缀'
      res.write('data: ' + JSON.stringify({
        choices: [{ delta: { content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132, prompt_tokens_details: { cached_tokens: 96 } }
      }) + '\n\n')
    }
    res.end()
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const app = startServer({ port: 0, dataDir: dir, chat: true })
  try {
    await once(app.server, 'listening')
    const base = 'http://127.0.0.1:' + app.server.address().port
    const api = async (path, body, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + '/api/v1' + path, {
        method,
        headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
      })
      const data = await r.json()
      assert.equal(r.ok, true, JSON.stringify(data))
      return data
    }
    savePersona(dir, { text: '测试静态人格标记-PREFIX-STABLE' })
    const saved = await api('/chat/models', {
      action: 'save',
      name: '缓存验证模型',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:' + upstream.address().port + '/v1',
      model: 'cache-test-model',
      apiKey: 'sk-cache-fixture',
      tools: true,
      stream: true,
      sharePersonal: true,
      shareAttachments: true
    })
    const modelId = saved.models.find(m => m.name === '缓存验证模型').id
    await api('/chat/models', { action: 'select', id: modelId })

    const thread = await api('/threads', { title: '前缀缓存验证' })
    const m1 = await api(`/threads/${thread.id}/messages`, { text: '帮我算一下 6*7' })
    for (let i = 0; i < 60; i++) {
      const snap = await api(`/threads/${thread.id}`)
      if (snap.messages.some(m => m.data?.replyTo === m1.messageId && m.role === 'assistant')) break
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(captured.length, 2)
    // Within-turn step 1 and step 2 must have byte-for-byte identical system, tools, and initial user message!
    assert.equal(captured[0].messages[0].content, captured[1].messages[0].content)
    assert.match(captured[0].messages[0].content, /测试静态人格标记-PREFIX-STABLE/)
    assert.equal(captured[0].messages[1].content, captured[1].messages[1].content)
    assert.equal(JSON.stringify(captured[0].tools), JSON.stringify(captured[1].tools))
    // Persona and recent history are NOT duplicated inside dynamic user JSON!
    const parsedUser1 = JSON.parse(captured[0].messages[1].content)
    assert.equal('persona' in parsedUser1, false)
    assert.equal('recent' in parsedUser1, false)
    assert.equal(Object.keys(parsedUser1).at(-1), 'currentUserRequest')

    // Turn 2 shares identical static system + tools AND puts Turn 1 into native history messages!
    const m2 = await api(`/threads/${thread.id}/messages`, { text: '再确认一下刚才的结果' })
    for (let i = 0; i < 60; i++) {
      const snap = await api(`/threads/${thread.id}`)
      if (snap.messages.some(m => m.data?.replyTo === m2.messageId && m.role === 'assistant')) break
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(captured.length, 3)
    const turn2 = captured[2]
    assert.equal(turn2.messages[0].content, captured[0].messages[0].content)
    assert.equal(JSON.stringify(turn2.tools), JSON.stringify(captured[0].tools))
    // Native history messages: [system, user(turn1), assistant(turn1), user(turn2 dynamic JSON)]
    assert.equal(turn2.messages.length, 4)
    assert.equal(turn2.messages[1].role, 'user')
    assert.equal(turn2.messages[1].content, '帮我算一下 6*7')
    assert.equal(turn2.messages[2].role, 'assistant')
    assert.equal(turn2.messages[2].content, '结果是 42')
    const parsedUser2 = JSON.parse(turn2.messages[3].content)
    assert.equal('persona' in parsedUser2, false)
    assert.equal('recent' in parsedUser2, false)
    assert.equal(Object.keys(parsedUser2).at(-1), 'currentUserRequest')
  } finally {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    upstream.closeAllConnections()
    await new Promise(r => upstream.close(r))
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('persona 缓存、SQLite WAL 调优 PRAGMA 与静态资源 ETag/304 均正常工作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-runtime-cache-'))
  const db = openDatabase(dir)
  try {
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 1)
    assert.equal(db.prepare('PRAGMA temp_store').get().temp_store, 2)
    assert.equal(db.prepare('PRAGMA cache_size').get().cache_size, -16000)
  } finally {
    db.close()
  }

  assert.equal(persona(dir).source, 'default')
  savePersona(dir, { text: '自定义缓存人格 A' })
  assert.equal(persona(dir).text, '自定义缓存人格 A')
  assert.equal(persona(dir).text, '自定义缓存人格 A')
  savePersona(dir, { text: '自定义缓存人格 B' })
  assert.equal(persona(dir).text, '自定义缓存人格 B')
  savePersona(dir, { reset: true })
  assert.equal(persona(dir).source, 'default')

  const app = startServer({ port: 0, dataDir: dir, chat: false })
  try {
    await once(app.server, 'listening')
    const base = 'http://127.0.0.1:' + app.server.address().port
    const first = await fetch(base + '/index.html')
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    assert.ok(etag)
    assert.equal(first.headers.get('cache-control'), 'no-cache')
    await first.text()

    const second = await fetch(base + '/index.html', { headers: { 'If-None-Match': etag } })
    assert.equal(second.status, 304)
    assert.equal(await second.text(), '')
  } finally {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
