import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { message } from '../server/tasks/index.ts'
import { transaction } from '../server/db/index.ts'
import { indexMissingEmbeddings, rebuildHistoryIndex } from '../server/context/index-store.ts'
import { runRetrievalPipeline } from '../server/context/retrieval.ts'
import { runDreamingPass } from '../server/context/dreaming.ts'
import { offerMemory } from '../server/chat/memory.ts'

async function createFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-ret-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false, ...options })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  async function api(path, body, opts = {}) {
    const res = await fetch(base + path, {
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

// Deterministic semantic vector fixture mapping conceptual clusters (for honest offline hybrid vs keyword comparison)
function conceptVector(text) {
  const s = text.toLowerCase()
  const dims = [
    /黑胶|vinyl|唱片|模拟音频|唱机/.test(s) ? 1 : 0,
    /数据库|sqlite|迁移|表结构|存储引擎/.test(s) ? 1 : 0,
    /极光|深色|夜间|配色|视觉风格|暗黑/.test(s) ? 1 : 0,
    /东京|大阪|京都|日本|关西|旅行|出差/.test(s) ? 1 : 0,
    /发布|打包|发行|electron|安装器|dist/.test(s) ? 1 : 0,
    /预算|限额|令牌|成本|费用|token/.test(s) ? 1 : 0,
    /咖啡|拿铁|美式|手冲|饮品/.test(s) ? 1 : 0,
    0.1
  ]
  const norm = Math.sqrt(dims.reduce((a, b) => a + b * b, 0)) || 1
  return dims.map(v => Number((v / norm).toFixed(6)))
}

async function mockEmbeddingServer(t) {
  const srv = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')]
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      model: body.model || 'fixture-embed-v1',
      data: inputs.map((text, index) => ({ index, embedding: conceptVector(text) }))
    }))
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => new Promise(r => { srv.closeAllConnections(); srv.close(r) }))
  return `http://127.0.0.1:${srv.address().port}/v1`
}

test('混合检索评测：覆盖同义改述、时间查询、事实修订、跨项目隔离、重置隔离与无语义回退', async t => {
  const { app, dir, api } = await createFixture(t)
  const main = await api('/threads/main')
  const projectA = await api('/projects', { name: 'Alpha 工程' })
  const projectB = await api('/projects', { name: 'Beta 机密工程' })
  const threadA = await api('/threads', { projectId: projectA.id, title: 'Alpha 讨论' })
  const threadB = await api('/threads', { projectId: projectB.id, title: 'Beta 机密' })
  const deletedThread = await api('/threads', { title: '将删除侧聊' })

  // Fact revision test: create v1 then update to v2 in MaoQiu Home (revising a personal record resets prior chat context)
  const recV1 = await api('/records', { type: 'decision', factKey: 'ui-theme', body: '旧方案决定采用极光浅灰主题', confirmation: 'user' })
  await api(`/records/${recV1.id}`, { expectedRevision: recV1.revision, body: '最新决定改为深色暗黑护眼配色', confirmation: 'user' }, { method: 'PATCH' })

  const ids = {}
  transaction(app.db, () => {
    ids.vinyl = message(app.db, main.id, 'user', 'message', '我平时最喜欢听黑胶唱片，特别是爵士乐模拟音频。')
    message(app.db, main.id, 'assistant', 'message', '记住了，你偏好黑胶模拟音质。')
    ids.travel = message(app.db, main.id, 'user', 'message', '下个月计划去京都和大阪关西旅行，预算控制在两万以内。')
    ids.coffee = message(app.db, main.id, 'user', 'message', '早晨只喝冰美式，不加糖。')
    ids.deleted = message(app.db, deletedThread.id, 'user', 'message', '已删除侧聊中的孤立暗号：火星基地-99。')
    ids.alpha = message(app.db, threadA.id, 'user', 'message', 'Alpha 使用 SQLite 作为主存储，打包输出到 dist 单一目录。')
    ids.beta = message(app.db, threadB.id, 'user', 'message', 'Beta 机密代号是猎鹰-777，绝不能跨项目泄露。')
  })
  // Set deterministic historical date on travel message for temporal query test
  app.db.prepare('UPDATE messages SET createdAt=? WHERE id=?').run('2026-10-15T09:00:00.000Z', ids.travel)
  app.db.prepare('UPDATE history_index_entries SET createdAt=? WHERE objectId=?').run('2026-10-15T09:00:00.000Z', ids.travel)

  // Delete the deletedThread so its content must never be recalled
  await api(`/threads/${deletedThread.id}/lifecycle`, { action: 'delete' })

  // Rebuild index and verify cancellation path
  const cancelledCtrl = new AbortController()
  cancelledCtrl.abort()
  assert.equal(rebuildHistoryIndex(app.db, { signal: cancelledCtrl.signal }).cancelled, true)
  const rebuilt = rebuildHistoryIndex(app.db)
  assert.ok(rebuilt.indexedMessages >= 5)

  const benchmark = [
    { name: '精确中文关键词', query: '黑胶唱片', thread: main, expectSubstr: '黑胶' },
    { name: '同义改述(无字面重叠)', query: '手冲拿铁饮品习惯', thread: main, expectSubstr: '冰美式' },
    { name: '日期时间约束查询', query: '2026-10-15 之前聊过什么旅行安排', thread: main, expectSubstr: '京都' },
    { name: '最新事实修订命中', query: '我们定过的主题配色方案是什么', thread: main, expectSubstr: '深色暗黑' },
    { name: '历史旧版本显式查询', query: '之前最初的旧方案主题是什么', thread: main, expectSubstr: '极光浅灰' },
    { name: '同义改述(语义优势)', query: '日本关西出差计划', thread: main, expectSubstr: '京都' }
  ]

  // 1. Keyword + Structured baseline (semantic disabled)
  let kwHits = 0
  for (const sample of benchmark) {
    const res = await runRetrievalPipeline({ db: app.db, dir, thread: sample.thread, query: sample.query, force: true, limit: 5 })
    assert.equal(res.semanticEnabled, false)
    if (res.items.some(i => i.text.includes(sample.expectSubstr))) kwHits++
  }

  // Isolation & negative tests (before and after embedding)
  const crossCheck = await runRetrievalPipeline({ db: app.db, dir, thread: threadA, query: '猎鹰-777', force: true, limit: 5 })
  assert.equal(crossCheck.items.some(i => i.text.includes('猎鹰-777')), false)

  const deletedCheck = await runRetrievalPipeline({ db: app.db, dir, thread: main, query: '火星基地-99', force: true, limit: 5 })
  assert.equal(deletedCheck.items.some(i => i.text.includes('火星基地-99')), false)

  const unanswerable = await runRetrievalPipeline({ db: app.db, dir, thread: main, query: '量子引力常数987654', force: true, limit: 5 })
  assert.equal(unanswerable.items.length, 0)

  // Small talk demand should be 'none' when not forced
  const smallTalk = await runRetrievalPipeline({ db: app.db, dir, thread: main, query: '你好' })
  assert.equal(smallTalk.demand, 'none')
  assert.equal(smallTalk.items.length, 0)

  // 2. Enable optional HTTP Embedding provider and compare Recall@5 on identical benchmark
  const embedEndpoint = await mockEmbeddingServer(t)
  const saved = await api('/chat/models', {
    action: 'save', name: '本地向量测试', baseUrl: embedEndpoint, model: 'fixture-embed-v1',
    apiKey: 'embed-key', sharePersonal: true, shareProject: true, shareAttachments: false
  })
  await api('/context/settings', { embeddingModelId: saved.models.at(-1).id, embeddingPath: '/embeddings' })
  const embIdx = await indexMissingEmbeddings(app.db, dir, { limit: 50 })
  assert.equal(embIdx.enabled, true)
  assert.ok(embIdx.indexed >= 4)

  let hybridHits = 0
  for (const sample of benchmark) {
    const res = await runRetrievalPipeline({ db: app.db, dir, thread: sample.thread, query: sample.query, force: true, limit: 5 })
    assert.equal(res.semanticEnabled, true)
    if (res.items.some(i => i.text.includes(sample.expectSubstr))) hybridHits++
  }
  // Hybrid recall must match or exceed keyword-only baseline (and capture the no-lexical-overlap synonym case!)
  assert.ok(hybridHits >= kwHits, `Expected hybridHits (${hybridHits}) >= kwHits (${kwHits})`)
  assert.equal(hybridHits, benchmark.length, `Expected full benchmark Recall@5 (${hybridHits}/${benchmark.length})`)
  console.log(`[Retrieval Benchmark] Keyword+Structured Recall@5: ${kwHits}/${benchmark.length}, Hybrid Recall@5: ${hybridHits}/${benchmark.length}`)
})

test('后台记忆整理遵循增量游标、证据来源、冲突修订、敏感过滤且不放宽 offerMemory', async t => {
  const { app, dir, api } = await createFixture(t)
  const main = await api('/threads/main')
  await api('/chat/policy', { memory: true, memoryCandidates: true })

  // Existing confirmed fact that dreaming will conflict with (must NOT overwrite silently!)
  const existing = await api('/records', { type: 'preference', factKey: 'editor-font', body: '编辑器默认字体为 Consolas', confirmation: 'user' })

  let mPref = ''
  let mSecret = ''
  transaction(app.db, () => {
    mPref = message(app.db, main.id, 'user', 'message', '以后写代码我决定统一改用 JetBrains Mono 字体，请作为长期习惯。')
    mSecret = message(app.db, main.id, 'user', 'message', '我的测试 api_key 是 sk-1234567890abcdef123456 千万别记住。')
  })

  // Existing offerMemory strict substring invariant remains intact (non-substring body rejected!)
  const fakeOffer = offerMemory(app.db, main, { id: mPref, text: '真实原文', data: { communication: { sender: { kind: 'user' } } } }, {
    body: '模型自行编造的总结', factKey: 'fake', type: 'preference', important: false
  })
  assert.equal(fakeOffer, undefined)

  // Disabled dreaming skips when not forced
  await api('/context/settings', { dreamingEnabled: false })
  const skipped = await runDreamingPass({ db: app.db, dir, projectId: null })
  assert.equal(skipped.status, 'skipped')

  // Enable dreaming and run with controlled read-only provider
  await api('/context/settings', { dreamingEnabled: true })
  const fakeDreamProvider = {
    name: 'dream-fixture',
    async generate(prompt) {
      const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
      // Ensure sensitive message was filtered out BEFORE sending to provider!
      assert.ok(parsed.messages.every(m => !m.text.includes('sk-1234567890abcdef')))
      return {
        candidates: [
          {
            body: '用户代码编辑器长期偏好 JetBrains Mono 字体',
            factKey: 'editor-font',
            type: 'preference',
            important: true,
            evidenceQuote: '统一改用 JetBrains Mono 字体',
            sourceMessageIds: [mPref],
            candidateKind: 'preference'
          },
          {
            body: '尝试注入密码 password=root123',
            factKey: 'pwd',
            type: 'note',
            evidenceQuote: '统一改用',
            sourceMessageIds: [mPref]
          }
        ]
      }
    }
  }

  const run1 = await runDreamingPass({ db: app.db, dir, projectId: null, providerOverride: fakeDreamProvider })
  assert.equal(run1.status, 'done')
  assert.equal(run1.proposedCount, 1)
  assert.ok(run1.skippedSensitive >= 1)

  // Confirmed fact was NOT overwritten silently
  const unchanged = await api(`/records/${existing.id}`)
  assert.equal(unchanged.body, '编辑器默认字体为 Consolas')

  // Candidate has clickable provenance & conflict revision info
  const candidates = (await api(`/chat/memory-candidates?threadId=${main.id}`)).items
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].sourceKind, 'dreaming')
  assert.equal(candidates[0].candidateKind, 'revision')
  assert.equal(candidates[0].conflictRecordId, existing.id)
  assert.equal(candidates[0].evidenceQuote, '统一改用 JetBrains Mono 字体')
  assert.deepEqual(candidates[0].sourceMessageIds, [mPref])

  // Second run advances cursor and does not produce duplicate candidate
  const run2 = await runDreamingPass({ db: app.db, dir, projectId: null, providerOverride: fakeDreamProvider })
  assert.equal(run2.status, 'skipped')
  assert.equal(run2.proposedCount, 0)

  // User accepts candidate -> updates fact revision cleanly!
  await api('/chat/memory-candidates', { threadId: main.id, id: candidates[0].id, action: 'accept' })
  const updated = await api(`/records/${existing.id}`)
  assert.equal(updated.body, '用户代码编辑器长期偏好 JetBrains Mono 字体')
  assert.equal(updated.revision, 2)
  assert.ok(mSecret)
})
