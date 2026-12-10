import assert from 'node:assert/strict'
import { once } from 'node:events'
import { inflateSync } from 'node:zlib'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { openDatabase } from '../server/db/index.ts'
import { apiResponseUsage, recordBotUsage } from '../server/db/bot-usage.ts'
import { accumulateUsage, estimateUsageCost, normalizeUsage } from '../server/context/budget.ts'
import { generationRequest } from '../server/chat/protocols.ts'
import { savePersona } from '../server/chat/persona.ts'
import {
  applyCodexNativeProviderConfig,
  applyDshNativeProviderConfig,
  applyHermesNativeProviderConfig,
  readCodexNativeConfig,
  readDshNativeConfig,
  readHermesNativeConfig
} from '../server/agent-models/native-config.ts'
import { sanitizeHeaders } from '../server/agent-models/store.ts'

async function startFixture(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-compat-upgrade-'))
  const upstream = createServer(async (req, res) => {
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = raw ? JSON.parse(raw) : null
      await handler(req, res, body)
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: String(err) } }))
      else res.end()
    }
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const app = startServer({ port: 0, dataDir: dir, chat: true })
  await once(app.server, 'listening')
  t.after(async () => {
    const closing = app.close()
    app.server.closeAllConnections()
    await closing
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1'
  const apiBase = 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  const api = async (path, body, expectedStatus = 200) => {
    const res = await fetch(apiBase + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const data = await res.json()
    assert.equal(res.status, expectedStatus, `${path} expected ${expectedStatus}, got ${res.status}: ${JSON.stringify(data)}`)
    return data
  }
  const waitReply = async (threadId, messageId, kind = 'message') => {
    for (let i = 0; i < 160; i++) {
      const snap = await api('/threads/' + threadId)
      const hit = snap.messages.find(m => m.data?.replyTo === messageId && (kind === 'error' ? m.kind === 'error' : m.role === 'assistant'))
      if (hit) return hit
      await delay(25)
    }
    assert.fail(`timeout waiting for reply to ${messageId}`)
  }
  return { dir, app, api, baseUrl, waitReply }
}

test('兼容配置：自定义头校验、敏感头保护与遮蔽、认证头优先级、跨目标密钥隔离与受控 extraBody', async t => {
  const seenHeaders = []
  const seenBodies = []
  const f = await startFixture(t, (req, res, body) => {
    seenHeaders.push(req.headers)
    seenBodies.push(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }))
  })

  // 1. Reject forbidden transport headers, CR/LF injection, case-duplicate headers, and sensitive headers in plain `headers`
  await f.api('/chat/models', {
    action: 'save', name: 'BadHost', baseUrl: f.baseUrl, model: 'm1',
    headers: { Host: 'evil.example' }
  }, 400)
  await f.api('/chat/models', {
    action: 'save', name: 'BadCrlf', baseUrl: f.baseUrl, model: 'm1',
    headers: { 'X-Client': 'ok\r\nX-Injected: 1' }
  }, 400)
  await f.api('/chat/models', {
    action: 'save', name: 'BadDup', baseUrl: f.baseUrl, model: 'm1',
    headers: { 'X-Title': 'A', 'x-title': 'B' }
  }, 400)
  await f.api('/chat/models', {
    action: 'save', name: 'BadAuthPlain', baseUrl: f.baseUrl, model: 'm1',
    headers: { Authorization: 'Bearer leaked' }
  }, 400)

  // 2. Reject protected host keys in extraBody and core keys in omitBodyFields
  for (const badExtra of [{ model: 'hijack' }, { messages: [] }, { tools: [] }, { store: true }, { max_tokens: 999999 }]) {
    await f.api('/chat/models', {
      action: 'save', name: 'BadExtra', baseUrl: f.baseUrl, model: 'm1',
      extraBody: badExtra
    }, 400)
  }
  await f.api('/chat/models', {
    action: 'save', name: 'BadOmit', baseUrl: f.baseUrl, model: 'm1',
    omitBodyFields: ['model']
  }, 400)

  // 3. Save custom plain headers + custom raw-header auth + protected secretHeaders + extraBody + omitBodyFields
  const envName = 'MAOQIU_MODEL_HEADER_COMPAT_TEST'
  process.env[envName] = 'env-secret-header-val'
  t.after(() => { delete process.env[envName] })

  const saved = await f.api('/chat/models', {
    action: 'save',
    name: '网关自定义认证模型',
    protocol: 'openai-compatible',
    baseUrl: f.baseUrl,
    model: 'gw-model-1',
    apiKey: 'gw-primary-key-secret',
    auth: { mode: 'raw-header', headerName: 'X-Api-Token', prefix: 'Key ' },
    headers: { 'User-Agent': 'MaoQiuTest/2.0', 'X-Client-ID': 'client-42' },
    secretHeaders: { 'X-Gateway-Secret': 'super-secret-gw-val' },
    secretHeaderEnvs: { 'X-Env-Auth': envName },
    extraBody: { vendor_flag: true },
    omitBodyFields: ['temperature'],
    temperature: 0.5
  })
  assert.ok(Array.isArray(saved.presets) && saved.presets.length >= 5)
  const listed = saved.models.find(m => m.name === '网关自定义认证模型')
  assert.ok(listed)
  assert.equal(listed.hasKey, true)
  assert.deepEqual(listed.secretHeaderNames, ['x-env-auth', 'x-gateway-secret'])
  // Secret values MUST NEVER appear in GET /chat/models response
  const rawListJson = JSON.stringify(await f.api('/chat/models'))
  assert.doesNotMatch(rawListJson, /gw-primary-key-secret/)
  assert.doesNotMatch(rawListJson, /super-secret-gw-val/)
  assert.doesNotMatch(rawListJson, /env-secret-header-val/)

  // 4. Probe verifies custom auth header (without double-sending Authorization!), plain headers, secret headers, extraBody & omitBodyFields
  const probe = await f.api('/chat/models/test', { id: listed.id })
  assert.equal(probe.ok, true)
  const lastHdr = seenHeaders.at(-1)
  assert.equal(lastHdr['x-api-token'], 'Key gw-primary-key-secret')
  assert.equal(lastHdr.authorization, undefined, 'custom raw-header auth must not also send default Authorization header')
  assert.equal(lastHdr['user-agent'], 'MaoQiuTest/2.0')
  assert.equal(lastHdr['x-client-id'], 'client-42')
  assert.equal(lastHdr['x-gateway-secret'], 'super-secret-gw-val')
  assert.equal(lastHdr['x-env-auth'], 'env-secret-header-val')
  assert.equal(seenBodies.at(-1).vendor_flag, true)
  assert.equal('temperature' in seenBodies.at(-1), false)

  // 5. Cross-target credential isolation: changing baseUrl or auth mode MUST drop old apiKey & secretHeaders & mark probe stale
  const moved = await f.api('/chat/models', {
    action: 'save',
    id: listed.id,
    name: '网关自定义认证模型',
    protocol: 'openai-compatible',
    baseUrl: f.baseUrl + '/other-tenant',
    model: 'gw-model-1',
    auth: { mode: 'raw-header', headerName: 'X-Api-Token', prefix: 'Key ' },
    headers: { 'User-Agent': 'MaoQiuTest/2.0' }
  })
  const movedEntry = moved.models.find(m => m.id === listed.id)
  assert.equal(movedEntry.hasKey, false)
  assert.deepEqual(movedEntry.secretHeaderNames, [])
  assert.equal(movedEntry.probeResults?.text, undefined, 'changed endpoint must not inherit old verified probe results')
})

test('严格兼容网关：自动安全回退 stream_options / parallel_tool_calls / max_completion_tokens，绝不静默移除 store=false 或无限重试', async t => {
  const attempts = []
  const f = await startFixture(t, (req, res, body) => {
    attempts.push({ url: req.url, body })
    if (body?.stream_options) {
      return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { message: 'Unknown parameter: stream_options is not supported' } })
      )
    }
    if (body?.parallel_tool_calls !== undefined) {
      return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { message: 'Unsupported field: parallel_tool_calls' } })
      )
    }
    if (body?.max_completion_tokens !== undefined) {
      return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { message: 'Unrecognized parameter max_completion_tokens; use max_tokens instead' } })
      )
    }
    if (req.url.endsWith('/responses') && body?.store !== undefined) {
      return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { message: 'Unsupported field: store' } })
      )
    }
    if (body?.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '严格网关已兼容' }, finish_reason: 'stop' }] }) + '\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    if (req.url.endsWith('/responses')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses省略store成功' }] }] }))
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }))
  })

  // 1. OpenAI-compatible auto fallback handles stream_options + max_completion_tokens in <=2 bounded adjustments
  const saved = await f.api('/chat/models', {
    action: 'save', name: '严格网关', protocol: 'openai-compatible', baseUrl: f.baseUrl, model: 'strict-1',
    stream: true, tools: false, sharePersonal: true
  })
  const strictId = saved.models.find(m => m.name === '严格网关').id
  await f.api('/chat/models', { action: 'select', id: strictId })
  const thread = await f.api('/threads', { title: '严格网关兼容测试' })
  const m1 = await f.api(`/threads/${thread.id}/messages`, { text: '你好' })
  const reply1 = await f.waitReply(thread.id, m1.messageId)
  assert.equal(reply1.text, '严格网关已兼容')
  assert.ok(attempts.length <= 3, `expected bounded fallback <=3 attempts, got ${attempts.length}`)
  assert.equal('stream_options' in attempts.at(-1).body, false)
  assert.equal('max_tokens' in attempts.at(-1).body, true)

  // 2. When user explicitly sets compat.streamOptions='enabled', do NOT silently degrade
  const pinned = await f.api('/chat/models', {
    action: 'save', name: '强要求流式用量', protocol: 'openai-compatible', baseUrl: f.baseUrl, model: 'strict-2',
    stream: true, outputLimitField: 'max_tokens', compat: { streamOptions: 'enabled' }, sharePersonal: true
  })
  const pinnedId = pinned.models.find(m => m.name === '强要求流式用量').id
  const beforePinned = attempts.length
  const pinnedCap = await f.api('/chat/models/capability', { id: pinnedId, capability: 'stream' }, 502)
  assert.match(pinnedCap.error, /stream_options/)
  assert.equal(attempts.length - beforePinned, 1, 'explicitly enabled option must fail immediately without silent downgrade')

  // 3. Responses gateway rejecting `store`: NEVER silently drop store=false; succeeds only when compat.store='omit' explicitly set
  const respDefault = await f.api('/chat/models', {
    action: 'save', name: 'Responses严格隐私', protocol: 'openai-responses', baseUrl: f.baseUrl, model: 'resp-1', sharePersonal: true
  })
  const respId = respDefault.models.find(m => m.name === 'Responses严格隐私').id
  const beforeStore = attempts.length
  const storeErr = await f.api('/chat/models/test', { id: respId }, 502)
  assert.match(storeErr.error, /compat\.store|store/i)
  assert.equal(attempts.length - beforeStore, 1)

  await f.api('/chat/models', {
    action: 'save', id: respId, name: 'Responses严格隐私', protocol: 'openai-responses', baseUrl: f.baseUrl, model: 'resp-1',
    compat: { store: 'omit' }, sharePersonal: true
  })
  const storeOk = await f.api('/chat/models/test', { id: respId })
  assert.equal(storeOk.ok, true)
})

test('推理模型多步工具闭环：严格校验 OpenAI-compatible reasoning_content（SSE 分片+连续两步）、Anthropic thinking+signature、Gemini thoughtSignature、Responses reasoning items 及跨协议隔离', async t => {
  const captured = []
  const f = await startFixture(t, (req, res, body) => {
    captured.push({ url: req.url, body })
    if (req.url.endsWith('/chat/completions')) {
      const toolMsgs = body.messages.filter(m => m.role === 'tool')
      const assistantToolMsgs = body.messages.filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls))
      // Strict reasoning-model contract: every prior assistant tool-call message MUST replay reasoning_content!
      for (const am of assistantToolMsgs) {
        if (typeof am.reasoning_content !== 'string' || !am.reasoning_content.includes('STEP_THOUGHT_')) {
          return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ error: { message: 'Missing reasoning_content in assistant tool_calls message' } })
          )
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (toolMsgs.length === 0) {
        // Step 1: fragmented SSE reasoning_content + fragmented tool_calls
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'STEP_THOUGHT_1: ' } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'need 6*7 first' } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_r1', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":' } }] } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"6*7"}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n')
        return res.end('data: [DONE]\n\n')
      }
      if (toolMsgs.length === 1) {
        // Step 2: second consecutive reasoning tool step
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'STEP_THOUGHT_2: now add 8' } }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_r2', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"42+8"}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n')
        return res.end('data: [DONE]\n\n')
      }
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'FINAL_PRIVATE_THOUGHT' } }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '两步推理计算结果为 50' }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240, prompt_cache_hit_tokens: 150, prompt_cache_miss_tokens: 50 } }) + '\n\n')
      return res.end('data: [DONE]\n\n')
    }
    if (req.url.endsWith('/messages')) {
      const assistantMsgs = body.messages.filter(m => m.role === 'assistant')
      for (const am of assistantMsgs) {
        const thinking = am.content?.find(b => b.type === 'thinking')
        if (!thinking || thinking.signature !== 'sig-part-A-sig-part-B') {
          return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ error: { message: 'Missing thinking block or broken signature in Anthropic replay' } })
          )
        }
      }
      const toolResultCount = body.messages.filter(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result')).length
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (toolResultCount < 2) {
        const expr = toolResultCount === 0 ? '3*4' : '12+5'
        const tid = 'toolu_' + (toolResultCount + 1)
        res.write('data: ' + JSON.stringify({ type: 'message_start', message: { model: 'claude-thinking-fixture', usage: { input_tokens: 100, cache_read_input_tokens: 80, cache_creation_input_tokens: 20 } } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Anthropic reasoning step' } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-part-A-' } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-part-B' } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: tid, name: 'utility_calculate', input: {} } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ expression: expr }) } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } }) + '\n\n')
        res.write('data: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n')
        return res.end()
      }
      res.write('data: ' + JSON.stringify({ type: 'message_start', message: { model: 'claude-thinking-fixture', usage: { input_tokens: 10, cache_read_input_tokens: 200 } } }) + '\n\n')
      res.write('data: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Anthropic两步推理结果为 17' } }) + '\n\n')
      res.write('data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } }) + '\n\n')
      res.write('data: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n')
      return res.end()
    }
    if (req.url.endsWith('/responses')) {
      const fnOutputs = body.input.filter(item => item.type === 'function_call_output')
      if (fnOutputs.length > 0) {
        const hasReasoning = body.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'enc-rs-1')
        if (!hasReasoning) {
          return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Missing reasoning item in Responses replay' } }))
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (fnOutputs.length < 2) {
        const expr = fnOutputs.length === 0 ? '2+3' : '5*6'
        return res.end(JSON.stringify({
          status: 'completed',
          model: 'o3-fixture',
          output: [
            { type: 'reasoning', id: 'rs_' + fnOutputs.length, encrypted_content: 'enc-rs-1', summary: [] },
            { type: 'function_call', id: 'fc_' + fnOutputs.length, call_id: 'call_resp_' + fnOutputs.length, name: 'utility_calculate', arguments: JSON.stringify({ expression: expr }), status: 'completed' }
          ],
          usage: { input_tokens: 120, output_tokens: 25, total_tokens: 145, input_tokens_details: { cached_tokens: 90 }, output_tokens_details: { reasoning_tokens: 15 } }
        }))
      }
      return res.end(JSON.stringify({
        status: 'completed',
        model: 'o3-fixture',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses两步推理结果为 30' }] }]
      }))
    }
    if (req.url.includes(':generateContent') || req.url.includes(':streamGenerateContent')) {
      const modelTurns = body.contents.filter(c => c.role === 'model')
      for (const mt of modelTurns) {
        if (!mt.parts.some(p => p.thoughtSignature === 'gem-sig-1')) {
          return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Missing thoughtSignature in Gemini replay' } }))
        }
      }
      const respCount = body.contents.filter(c => c.role === 'user' && c.parts.some(p => p.functionResponse)).length
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (respCount < 2) {
        const expr = respCount === 0 ? '8+1' : '9*2'
        return res.end(JSON.stringify({
          modelVersion: 'gemini-2.5-pro-fixture',
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Gemini internal thought', thoughtSignature: 'gem-sig-1' },
                { functionCall: { id: 'gem_fc_' + respCount, name: 'utility_calculate', args: { expression: expr } }, thoughtSignature: 'gem-sig-1' }
              ]
            }
          }],
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 20, thoughtsTokenCount: 35, cachedContentTokenCount: 100, totalTokenCount: 205 }
        }))
      }
      return res.end(JSON.stringify({
        modelVersion: 'gemini-2.5-pro-fixture',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Gemini两步推理结果为 18' }] } }]
      }))
    }
    res.writeHead(404).end()
  })

  // 1. OpenAI-compatible 2-step SSE reasoning loop
  const compatSaved = await f.api('/chat/models', {
    action: 'save', name: 'DeepSeek推理', protocol: 'openai-compatible', baseUrl: f.baseUrl, model: 'deepseek-reasoner',
    tools: true, stream: true, sharePersonal: true, reasoning: { preserveReasoningContent: true }
  })
  await f.api('/chat/models', { action: 'select', id: compatSaved.models.find(m => m.name === 'DeepSeek推理').id })
  const t1 = await f.api('/threads', { title: 'DeepSeek两步推理' })
  const m1 = await f.api(`/threads/${t1.id}/messages`, { text: '先算 6*7 再加 8' })
  const r1 = await f.waitReply(t1.id, m1.messageId)
  assert.equal(r1.text, '两步推理计算结果为 50')
  assert.doesNotMatch(r1.text, /FINAL_PRIVATE_THOUGHT|STEP_THOUGHT_/, 'raw reasoning_content must not leak into user-visible reply')
  // Check append-only prefix across all 3 steps of the tool loop
  const compatReqs = captured.filter(c => c.url.endsWith('/chat/completions'))
  assert.equal(compatReqs.length, 3)
  assert.equal(compatReqs[0].body.messages[0].content, compatReqs[1].body.messages[0].content)
  assert.equal(compatReqs[1].body.messages[0].content, compatReqs[2].body.messages[0].content)
  assert.equal(compatReqs[0].body.messages[1].content, compatReqs[1].body.messages[1].content)
  assert.equal(compatReqs[1].body.messages[1].content, compatReqs[2].body.messages[1].content)

  // 2. Anthropic 2-step streaming thinking+signature loop
  const anthSaved = await f.api('/chat/models', {
    action: 'save', name: 'Claude思考', protocol: 'anthropic', baseUrl: f.baseUrl, model: 'claude-thinking-fixture',
    tools: true, stream: true, sharePersonal: true, reasoning: { enabled: true, budgetTokens: 1024 }, outputTokens: 4096
  })
  await f.api('/chat/models', { action: 'select', id: anthSaved.models.find(m => m.name === 'Claude思考').id })
  const t2 = await f.api('/threads', { title: 'Anthropic两步推理' })
  const m2 = await f.api(`/threads/${t2.id}/messages`, { text: '先算 3*4 再加 5' })
  const r2 = await f.waitReply(t2.id, m2.messageId)
  assert.equal(r2.text, 'Anthropic两步推理结果为 17')

  // 3. OpenAI Responses 2-step reasoning item replay
  const respSaved = await f.api('/chat/models', {
    action: 'save', name: 'Responses推理', protocol: 'openai-responses', baseUrl: f.baseUrl, model: 'o3-fixture',
    tools: true, stream: false, sharePersonal: true, reasoning: { effort: 'medium', preserveReasoningContent: true }
  })
  await f.api('/chat/models', { action: 'select', id: respSaved.models.find(m => m.name === 'Responses推理').id })
  const t3 = await f.api('/threads', { title: 'Responses两步推理' })
  const m3 = await f.api(`/threads/${t3.id}/messages`, { text: '先算 2+3 再乘 6' })
  const r3 = await f.waitReply(t3.id, m3.messageId)
  assert.equal(r3.text, 'Responses两步推理结果为 30')

  // 4. Gemini 2-step thoughtSignature replay
  const gemSaved = await f.api('/chat/models', {
    action: 'save', name: 'Gemini推理', protocol: 'gemini', baseUrl: f.baseUrl, model: 'gemini-2.5-pro-fixture',
    tools: true, stream: false, sharePersonal: true, reasoning: { budgetTokens: 1024, includeThoughts: true }
  })
  await f.api('/chat/models', { action: 'select', id: gemSaved.models.find(m => m.name === 'Gemini推理').id })
  const t4 = await f.api('/threads', { title: 'Gemini两步推理' })
  const m4 = await f.api(`/threads/${t4.id}/messages`, { text: '先算 8+1 再乘 2' })
  const r4 = await f.waitReply(t4.id, m4.messageId)
  assert.equal(r4.text, 'Gemini两步推理结果为 18')

  // 5. Cross-provider isolation: reasoning replay from DeepSeek MUST NOT leak onto Anthropic or another OpenAI model
  const foreignExchange = {
    call: {
      id: 'call_x',
      name: 'utility_calculate',
      arguments: '{"expression":"1+1"}',
      replay: {
        protocol: 'openai-compatible',
        model: 'deepseek-reasoner',
        assistantMessage: {
          role: 'assistant',
          content: null,
          reasoning_content: 'SECRET_DEEPSEEK_THOUGHT',
          tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"1+1"}' } }]
        }
      }
    },
    result: { ok: true, result: 2 }
  }
  const otherModel = {
    id: 'other', name: 'Standard', protocol: 'openai-compatible', baseUrl: 'https://example.com/v1', model: 'gpt-4o-mini',
    chatPath: '/chat/completions', modelsPath: '/models', headers: {}, inputChars: 24000, outputTokens: 1600, timeoutMs: 30000,
    structured: false, tools: true, vision: false, stream: false, shareProject: false, sharePersonal: true, shareAttachments: false
  }
  const crossModelReq = generationRequest(otherModel, {
    system: 'sys', user: 'hi', images: [], tools: [], exchanges: [foreignExchange], stream: false
  }).body
  assert.doesNotMatch(JSON.stringify(crossModelReq), /SECRET_DEEPSEEK_THOUGHT/)
})

test('多工具调用串行闭环与工具安全：多调用完整关联、未知工具拒绝、审批暂停续行与拒绝不阻断同批次合法调用', async t => {
  const requests = []
  let scenario = 'multi_calc'
  const f = await startFixture(t, (_req, res, body) => {
    requests.push(body)
    const toolMsgs = body.messages.filter(m => m.role === 'tool')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (scenario === 'multi_calc') {
      if (toolMsgs.length === 0) {
        return res.end(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                { id: 'batch_1', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"10+5"}' } },
                { id: 'batch_2', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"20*3"}' } }
              ]
            }
          }]
        }))
      }
      assert.equal(toolMsgs.length, 2, 'both multi-tool results must be sent together in the next request')
      assert.equal(toolMsgs[0].tool_call_id, 'batch_1')
      assert.equal(toolMsgs[1].tool_call_id, 'batch_2')
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '批次结果：15 和 60' } }] }))
    }
    if (scenario === 'unknown_tool') {
      return res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: null,
            tool_calls: [
              { id: 'u1', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"1+1"}' } },
              { id: 'u2', type: 'function', function: { name: 'non_existent_evil_tool', arguments: '{}' } }
            ]
          }
        }]
      }))
    }
    if (scenario === 'approval_batch') {
      if (toolMsgs.length === 0) {
        return res.end(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                { id: 'ap_1', type: 'function', function: { name: 'memory_save', arguments: '{"body":"用户测试审批记忆"}' } },
                { id: 'ap_2', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"9*9"}' } }
              ]
            }
          }]
        }))
      }
      assert.equal(toolMsgs.length, 2)
      const firstResult = JSON.parse(toolMsgs[0].content)
      const secondResult = JSON.parse(toolMsgs[1].content)
      assert.equal(firstResult.rejectedByUser, true)
      assert.equal(secondResult.ok, true)
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '已跳过被拒写入并完成计算 81' } }] }))
    }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }))
  })

  await f.api('/chat/policy', { memory: true })
  const saved = await f.api('/chat/models', {
    action: 'save', name: '多工具测试', protocol: 'openai-compatible', baseUrl: f.baseUrl, model: 'multi-1',
    tools: true, stream: false, sharePersonal: true, compat: { parallelToolCalls: 'enabled' }
  })
  await f.api('/chat/models', { action: 'select', id: saved.models.find(m => m.name === '多工具测试').id })
  const thread = await f.api('/threads', { title: '多工具批次测试' })

  // 1. Two valid calls in one assistant turn -> both executed serially and correlated
  const m1 = await f.api(`/threads/${thread.id}/messages`, { text: '同时算 10+5 和 20*3' })
  const r1 = await f.waitReply(thread.id, m1.messageId)
  assert.equal(r1.text, '批次结果：15 和 60')
  const instructions = requests[0].messages[0].content
  assert.match(instructions, /亲自完成轻量任务/)
  assert.match(instructions, /确实需要专门执行者时/)
  assert.doesNotMatch(instructions, /仅返回决策 JSON/)

  // 2. Batch containing an unknown tool -> rejected BEFORE any tool runs (zero side effects)
  scenario = 'unknown_tool'
  const toolCountBefore = f.app.db.prepare("SELECT count(*) AS n FROM messages WHERE threadId=? AND kind='tool'").get(thread.id).n
  const m2 = await f.api(`/threads/${thread.id}/messages`, { text: '触发未知工具批次' })
  const r2 = await f.waitReply(thread.id, m2.messageId, 'error')
  assert.match(r2.text, /不可用的工具/)
  const toolCountAfter = f.app.db.prepare("SELECT count(*) AS n FROM messages WHERE threadId=? AND kind='tool'").get(thread.id).n
  assert.equal(toolCountAfter, toolCountBefore, 'unknown tool in batch must not execute sibling tools')

  // 3. Batch where call #1 needs approval: rejecting call #1 still drains independent call #2 and sends both tool_call_ids!
  scenario = 'approval_batch'
  const m3 = await f.api(`/threads/${thread.id}/messages`, { text: '保存记忆并计算 9*9' })
  let proposal
  for (let i = 0; i < 120; i++) {
    const snap = await f.api(`/threads/${thread.id}`)
    proposal = snap.mainChat.pending.find(p => p.messageId === m3.messageId && p.proposal)?.proposal
    if (proposal) break
    await delay(25)
  }
  assert.ok(proposal && proposal.tool === 'memory_save')
  await f.api('/chat/approve', { messageId: m3.messageId, approvalId: proposal.id, approved: false, reason: '暂不写入记忆' })
  const r3 = await f.waitReply(thread.id, m3.messageId)
  assert.equal(r3.text, '已跳过被拒写入并完成计算 81')
})

test('内部小毛球真实调用链：共享 Prompt Cache（静态 system 人格、原生历史、工具闭环前缀冻结与失败步复用）', async t => {
  const captured = []
  const f = await startFixture(t, (_req, res, body) => {
    captured.push(body)
    const toolMsgs = body.messages.filter(m => m.role === 'tool')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (captured.length === 1) {
      return res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: { content: null, tool_calls: [{ id: 'sub_call_1', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"bad++expr"}' } }] }
        }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 0 } }
      }))
    }
    if (captured.length === 2) {
      assert.equal(toolMsgs.length, 1)
      assert.equal(JSON.parse(toolMsgs[0].content).ok, false)
      return res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: { content: null, tool_calls: [{ id: 'sub_call_2', type: 'function', function: { name: 'utility_calculate', arguments: '{"expression":"7*8"}' } }] }
        }],
        usage: { prompt_tokens: 140, completion_tokens: 12, total_tokens: 152, prompt_tokens_details: { cached_tokens: 95 } }
      }))
    }
    if (captured.length === 3) {
      assert.equal(toolMsgs.length, 2)
      return res.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '小毛球计算完成：56' } }],
        usage: { prompt_tokens: 180, completion_tokens: 15, total_tokens: 195, prompt_tokens_details: { cached_tokens: 135 } }
      }))
    }
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '小毛球第二轮回复' } }],
      usage: { prompt_tokens: 210, completion_tokens: 10, total_tokens: 220, prompt_tokens_details: { cached_tokens: 170 } }
    }))
  })

  savePersona(f.dir, { text: '全局测试人格' })
  const saved = await f.api('/chat/models', {
    action: 'save', name: '小毛球缓存模型', protocol: 'openai-compatible', baseUrl: f.baseUrl, model: 'sub-cache-1',
    tools: true, stream: false, sharePersonal: true, shareProject: true, shareAttachments: true
  })
  const modelId = saved.models.find(m => m.name === '小毛球缓存模型').id
  const subbot = await f.api('/subbots', {
    displayName: '缓存验证小毛球',
    rolePrompt: '负责稳定前缀与工具闭环验证',
    modelMode: 'explicit',
    modelId,
    permissions: { allowedTools: ['utility_calculate'] }
  })
  const created = await f.api('/threads', { instanceId: subbot.id, title: '小毛球缓存测试' })
  const subThreadId = created.id ?? created.thread?.id
  const m1 = await f.api(`/threads/${subThreadId}/messages`, { text: '请帮我算 7*8' })
  const r1 = await f.waitReply(subThreadId, m1.messageId)
  assert.equal(r1.text, '小毛球计算完成：56')
  assert.equal(captured.length, 3)

  // Failed tool call in step 1 MUST still freeze prefix cleanly into step 2 and step 3!
  assert.equal(captured[0].messages[0].content, captured[1].messages[0].content)
  assert.equal(captured[1].messages[0].content, captured[2].messages[0].content)
  assert.match(captured[0].messages[0].content, /缓存验证小毛球（内部小毛球）/)
  assert.equal(captured[0].messages[1].content, captured[1].messages[1].content)
  assert.equal(captured[1].messages[1].content, captured[2].messages[1].content)
  assert.equal(JSON.stringify(captured[0].tools), JSON.stringify(captured[2].tools))
  const subUser1 = JSON.parse(captured[0].messages[1].content)
  assert.equal('persona' in subUser1, false)
  assert.equal('recent' in subUser1, false)

  // Turn 2 puts Turn 1 into native history messages!
  const m2 = await f.api(`/threads/${subThreadId}/messages`, { text: '下一轮继续' })
  const r2 = await f.waitReply(subThreadId, m2.messageId)
  assert.equal(r2.text, '小毛球第二轮回复')
  assert.equal(captured.length, 4)
  assert.equal(captured[3].messages[0].content, captured[0].messages[0].content)
  assert.equal(captured[3].messages[1].role, 'user')
  assert.equal(captured[3].messages[1].content, '请帮我算 7*8')
  assert.equal(captured[3].messages[2].role, 'assistant')
  assert.equal(captured[3].messages[2].content, '小毛球计算完成：56')
})

test('Token 用量与缓存核算统一口径、费用估算边界及旧数据库平滑迁移', t => {
  // 1. Anthropic: total input = uncached + cache_creation + cache_read (both normalizeUsage & apiResponseUsage MUST agree!)
  const anthRaw = { input_tokens: 50, cache_creation_input_tokens: 200, cache_read_input_tokens: 750, output_tokens: 100 }
  const anthNorm = normalizeUsage(anthRaw, 'anthropic')
  const anthApi = apiResponseUsage('anthropic', anthRaw)
  assert.equal(anthNorm.inputTokens, 1000)
  assert.equal(anthNorm.uncachedInputTokens, 50)
  assert.equal(anthNorm.cacheCreationTokens, 200)
  assert.equal(anthNorm.cachedInputTokens, 750)
  assert.equal(anthNorm.outputTokens, 100)
  assert.equal(anthNorm.totalTokens, 1100)
  assert.equal(anthNorm.cacheHitRate, 0.75)
  assert.equal(anthApi.inputTokens, anthNorm.inputTokens)
  assert.equal(anthApi.totalTokens, anthNorm.totalTokens)
  assert.equal(anthApi.cacheCreationTokens, 200)

  // 2. DeepSeek compatible: prompt_cache_hit_tokens & prompt_cache_miss_tokens without double counting prompt_tokens
  const dsRaw = { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540, prompt_cache_hit_tokens: 400, prompt_cache_miss_tokens: 100 }
  const dsNorm = normalizeUsage(dsRaw, 'openai-compatible')
  assert.equal(dsNorm.inputTokens, 500)
  assert.equal(dsNorm.cachedInputTokens, 400)
  assert.equal(dsNorm.uncachedInputTokens, 100)
  assert.equal(dsNorm.cacheHitRate, 0.8)

  // 3. Gemini: thoughtsTokenCount added to outputTokens; cachedContentTokenCount NOT double-added to promptTokenCount
  const gemRaw = { promptTokenCount: 400, candidatesTokenCount: 30, thoughtsTokenCount: 70, cachedContentTokenCount: 300, totalTokenCount: 500 }
  const gemNorm = normalizeUsage(gemRaw, 'gemini')
  const gemApi = apiResponseUsage('gemini', gemRaw)
  assert.equal(gemNorm.inputTokens, 400)
  assert.equal(gemNorm.outputTokens, 100)
  assert.equal(gemNorm.reasoningTokens, 70)
  assert.equal(gemNorm.cachedInputTokens, 300)
  assert.equal(gemNorm.totalTokens, 500)
  assert.equal(gemApi.outputTokens, gemNorm.outputTokens)

  // 4. Missing fields stay undefined (NEVER coerced to 0), explicit 0 stays 0
  const missing = normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, 'openai-compatible')
  assert.equal('cachedInputTokens' in missing, false)
  assert.equal('cacheHitRate' in missing, false)
  const zeroHit = normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 0 } }, 'openai-compatible')
  assert.equal(zeroHit.cachedInputTokens, 0)
  assert.equal(zeroHit.cacheHitRate, 0)

  // 5. accumulateUsage preserves unknown cacheHitRate across mixed steps without fabricating 0
  const acc = accumulateUsage(missing, dsNorm)
  assert.equal(acc.inputTokens, 600)
  assert.equal(acc.cachedInputTokens, 400)
  assert.equal('cacheHitRate' in acc, false, 'must not compute rate across mismatched denominators')

  // 6. Cost estimation strictly requires explicit pricing
  assert.equal(estimateUsageCost(anthNorm, undefined), null)
  const cost = estimateUsageCost(anthNorm, { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75, currency: 'USD' })
  assert.ok(cost && cost.estimated === true && cost.partial === false)
  assert.equal(cost.currency, 'USD')

  // 7. Legacy DB migration preserves existing rows with NULL cache columns (never fabricates 0) and persists new breakdown columns
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-usage-migrate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  try {
    db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,online) VALUES('bot-1','@model-api','Bot 1','model-api',1)`).run()
    db.prepare(`INSERT INTO threads(id,title,instanceId,createdAt) VALUES('th-1','T','bot-1','2026-12-08T00:00:00Z')`).run()
    db.prepare(`INSERT INTO runs(id,threadId,instanceId,status,createdAt) VALUES('run-old','th-1','bot-1','completed','2026-12-08T00:00:00Z')`).run()
    db.prepare(`INSERT INTO runs(id,threadId,instanceId,status,createdAt) VALUES('run-new','th-1','bot-1','completed','2026-12-08T00:01:00Z')`).run()
    // Simulate legacy insert without cache columns
    db.prepare(`INSERT INTO bot_usage_receipts(runId,recordedAt,source,model,inputTokens,outputTokens,totalTokens) VALUES('run-old','2026-12-08T00:00:00Z','api_response','m1',100,20,120)`).run()
    recordBotUsage(db, 'run-new', '2026-12-08T00:01:00Z', 'api_response', { model: 'm1', ...anthNorm })
    const oldRow = db.prepare('SELECT * FROM bot_usage_receipts WHERE runId=?').get('run-old')
    const newRow = db.prepare('SELECT * FROM bot_usage_receipts WHERE runId=?').get('run-new')
    assert.equal(oldRow.cachedInputTokens, null, 'legacy receipt must keep NULL instead of fabricated 0')
    assert.equal(newRow.cachedInputTokens, 750)
    assert.equal(newRow.cacheCreationTokens, 200)
    assert.equal(newRow.inputTokens, 1000)
  } finally {
    db.close()
  }
})

test('能力探测：真实校验 vision 识别、reasoning 信号与 cache 冷热命中（不把 HTTP 200 伪造为缓存命中）', async t => {
  let cacheMode = 'hit'
  let visionMode = 'blind'
  let cacheRound = 0
  const decodeSplitPng = dataUrl => {
    const b64 = String(dataUrl).replace(/^data:image\/png;base64,/, '')
    const buf = Buffer.from(b64, 'base64')
    let off = 8
    let width = 0
    const idats = []
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32BE(off)
      const type = buf.subarray(off + 4, off + 8).toString('ascii')
      const chunk = buf.subarray(off + 8, off + 8 + len)
      if (type === 'IHDR') width = chunk.readUInt32BE(0)
      if (type === 'IDAT') idats.push(chunk)
      off += 12 + len
    }
    const raw = inflateSync(Buffer.concat(idats))
    const classify = (r, g, b) => {
      if (r > 180 && g > 180 && b < 80) return 'YELLOW'
      if (r > 180 && g < 80 && b < 80) return 'RED'
      if (g > 140 && r < 80 && b < 100) return 'GREEN'
      return 'BLUE'
    }
    const leftIdx = 1 + 2 * 3
    const rightIdx = 1 + (width - 2) * 3
    return {
      left: classify(raw[leftIdx], raw[leftIdx + 1], raw[leftIdx + 2]),
      right: classify(raw[rightIdx], raw[rightIdx + 1], raw[rightIdx + 2])
    }
  }
  const f = await startFixture(t, (_req, res, body) => {
    const userMsg = body.messages.at(-1)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    const imgPart = Array.isArray(userMsg?.content) ? userMsg.content.find(p => p.type === 'image_url') : null
    if (imgPart) {
      const reply = visionMode === 'inspect'
        ? JSON.stringify(decodeSplitPng(imgPart.image_url.url))
        : visionMode === 'fixed_red'
          ? 'RED'
          : 'OK'
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: reply } }] }))
    }
    if (typeof body.messages[0]?.content === 'string' && body.messages[0].content.includes('prompt cache probe')) {
      cacheRound++
      const usage =
        cacheMode === 'hit'
          ? { prompt_tokens: 1200, completion_tokens: 5, total_tokens: 1205, prompt_tokens_details: { cached_tokens: cacheRound >= 2 ? 1024 : 0 } }
          : cacheMode === 'no_field'
            ? { prompt_tokens: 1200, completion_tokens: 5, total_tokens: 1205 }
            : { prompt_tokens: 1200, completion_tokens: 5, total_tokens: 1205, prompt_tokens_details: { cached_tokens: 0 } }
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'PONG' } }], usage }))
    }
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '42', reasoning_content: '6*7=42' } }],
      usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32, completion_tokens_details: { reasoning_tokens: 8 } }
    }))
  })

  const saved = await f.api('/chat/models', {
    action: 'save', name: '能力探测模型', protocol: 'openai-compatible', baseUrl: f.baseUrl, model: 'probe-1',
    vision: true, shareAttachments: true, sharePersonal: true
  })
  const modelId = saved.models.find(m => m.name === '能力探测模型').id

  // 1. Vision probe verifies actual image pixel inspection, rejecting blind "OK" or "RED"
  visionMode = 'blind'
  const badVision = await f.api('/chat/models/capability', { id: modelId, capability: 'vision' })
  assert.equal(badVision.ok, false)
  visionMode = 'fixed_red'
  const redVision = await f.api('/chat/models/capability', { id: modelId, capability: 'vision' })
  assert.equal(redVision.ok, false)
  visionMode = 'inspect'
  const goodVision = await f.api('/chat/models/capability', { id: modelId, capability: 'vision' })
  assert.equal(goodVision.ok, true)
  assert.equal(goodVision.evidence.probeVersion, 2)

  // 2. Reasoning probe detects reasoning_content / reasoning_tokens
  const reasonRes = await f.api('/chat/models/capability', { id: modelId, capability: 'reasoning' })
  assert.equal(reasonRes.ok, true)
  assert.equal(reasonRes.reasoningObserved, true)

  // 3. Cache probe: hit -> pass; missing field -> unknown (ok: false); explicit 0 -> partial (ok: false)
  cacheMode = 'hit'; cacheRound = 0
  const hitRes = await f.api('/chat/models/capability', { id: modelId, capability: 'cache' })
  assert.equal(hitRes.ok, true)
  assert.equal(hitRes.status, 'pass')
  assert.equal(hitRes.cacheHitObserved, true)

  cacheMode = 'no_field'; cacheRound = 0
  const unkRes = await f.api('/chat/models/capability', { id: modelId, capability: 'cache' })
  assert.equal(unkRes.ok, false)
  assert.equal(unkRes.status, 'unknown')
  assert.equal(unkRes.cacheFieldReported, false)

  cacheMode = 'zero'; cacheRound = 0
  const zeroRes = await f.api('/chat/models/capability', { id: modelId, capability: 'cache' })
  assert.equal(zeroRes.ok, false)
  assert.equal(zeroRes.status, 'partial')
})

test('外部 Agent 原生配置：Codex / DSH / Hermes 自定义请求头写入、更新、移除与回读，无旧头残留且禁止敏感头', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-agent-hdrs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // sanitizeHeaders allows custom non-sensitive headers while dropping Authorization/Host/CRLF
  const clean = sanitizeHeaders({
    'User-Agent': 'MaoQiuAgent/1.0',
    'X-Client-ID': 'cli-9',
    Authorization: 'Bearer leaked',
    Host: 'evil.example',
    'X-Bad': 'a\r\nb'
  })
  assert.deepEqual(clean, { 'user-agent': 'MaoQiuAgent/1.0', 'x-client-id': 'cli-9' })

  // Codex: write -> update -> remove
  const codexHome = join(dir, 'codex')
  applyCodexNativeProviderConfig(codexHome, {
    providerKey: 'custom_gw', providerName: 'GW', baseUrl: 'https://gw.example/v1',
    authMode: 'env_key', envKey: 'GW_KEY', headers: { 'user-agent': 'A/1', 'x-title': 'MaoQiu' }
  })
  assert.deepEqual(readCodexNativeConfig(codexHome).providers.custom_gw.httpHeaders, { 'user-agent': 'A/1', 'x-title': 'MaoQiu' })
  applyCodexNativeProviderConfig(codexHome, {
    providerKey: 'custom_gw', providerName: 'GW', baseUrl: 'https://gw.example/v1',
    authMode: 'env_key', envKey: 'GW_KEY', headers: { 'x-title': 'MaoQiu2' }
  })
  assert.deepEqual(readCodexNativeConfig(codexHome).providers.custom_gw.httpHeaders, { 'x-title': 'MaoQiu2' })
  applyCodexNativeProviderConfig(codexHome, {
    providerKey: 'custom_gw', providerName: 'GW', baseUrl: 'https://gw.example/v1',
    authMode: 'env_key', envKey: 'GW_KEY', headers: {}
  })
  assert.equal(readCodexNativeConfig(codexHome).providers.custom_gw.httpHeaders, undefined)

  // DSH: write -> update -> remove
  const dshHome = join(dir, 'dsh')
  applyDshNativeProviderConfig(dshHome, {
    providerKey: 'dsh_gw', providerName: 'DSH GW', authMode: 'env_key', baseUrl: 'https://gw.example/v1',
    envKey: 'DSH_GW_KEY', headers: { 'user-agent': 'D/1', 'x-old': '1' }
  })
  assert.deepEqual(readDshNativeConfig(dshHome).providers.dsh_gw.headers, { 'user-agent': 'D/1', 'x-old': '1' })
  applyDshNativeProviderConfig(dshHome, {
    providerKey: 'dsh_gw', providerName: 'DSH GW', authMode: 'env_key', baseUrl: 'https://gw.example/v1',
    envKey: 'DSH_GW_KEY', headers: { 'user-agent': 'D/2' }
  })
  assert.deepEqual(readDshNativeConfig(dshHome).providers.dsh_gw.headers, { 'user-agent': 'D/2' })
  applyDshNativeProviderConfig(dshHome, {
    providerKey: 'dsh_gw', providerName: 'DSH GW', authMode: 'env_key', baseUrl: 'https://gw.example/v1',
    envKey: 'DSH_GW_KEY', headers: {}
  })
  assert.equal(readDshNativeConfig(dshHome).providers.dsh_gw.headers, undefined)

  // Hermes: write -> update -> remove
  const hermesHome = join(dir, 'hermes')
  applyHermesNativeProviderConfig(hermesHome, {
    providerKey: 'hermes_gw', providerName: 'Hermes GW', authMode: 'env_key', baseUrl: 'https://gw.example/v1',
    envKey: 'HERMES_GW_KEY', headers: { 'user-agent': 'H/1', 'x-old': '1' }
  })
  assert.deepEqual(readHermesNativeConfig(hermesHome).providers.hermes_gw.extraHeaders, { 'user-agent': 'H/1', 'x-old': '1' })
  applyHermesNativeProviderConfig(hermesHome, {
    providerKey: 'hermes_gw', providerName: 'Hermes GW', authMode: 'env_key', baseUrl: 'https://gw.example/v1',
    envKey: 'HERMES_GW_KEY', headers: { 'user-agent': 'H/2' }
  })
  assert.deepEqual(readHermesNativeConfig(hermesHome).providers.hermes_gw.extraHeaders, { 'user-agent': 'H/2' })
  applyHermesNativeProviderConfig(hermesHome, {
    providerKey: 'hermes_gw', providerName: 'Hermes GW', authMode: 'env_key', baseUrl: 'https://gw.example/v1',
    envKey: 'HERMES_GW_KEY', headers: {}
  })
  assert.equal(readHermesNativeConfig(hermesHome).providers.hermes_gw.extraHeaders, undefined)
})
