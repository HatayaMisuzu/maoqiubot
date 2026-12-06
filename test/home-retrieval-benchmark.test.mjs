import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { openDatabase, owner, transaction } from '../server/db/index.ts'
import { homeApi, prepareProjectContext } from '../server/home/index.ts'
import { queryHomeKnowledge } from '../server/home/search.ts'
import { createProjectSpec } from '../server/subbots/specs.ts'
import { runRetrievalPipeline } from '../server/context/retrieval.ts'
import { buildContext } from '../server/context/builder.ts'
import { createThread } from '../server/tasks/index.ts'

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return Number(sorted[idx].toFixed(2))
}

test('Scenario D: 1500+ 记录大规模检索评测（旧但有效事实、中文多词、过时压制、跨项目同名隔离、撤权与预算降级）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-home-bench-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const call = (method, url, body = {}, principal = owner) => {
    const { pathname: path, searchParams: query } = new URL(url, 'http://test.local')
    return transaction(db, () => homeApi(db, { method, path, query, body, principal, dataDir: dir }))
  }

  const projA = call('POST', '/projects', { name: '量子光谱研发' })
  const projB = call('POST', '/projects', { name: '量子光谱竞品' })

  // Authoritative spec in projA
  const spec = createProjectSpec(db, projA.id, {
    category: 'constraint',
    title: '严禁明文存储密钥',
    body: '所有外部凭证必须走本机隔离密钥文件，不得写入数据库或日志。'
  }, { author: 'owner', sourceKind: 'owner' })

  // 1. Seed OLD but VALID high-value target records in projA (created with old timestamps, buried behind 1500 newer records!)
  const oldTargets = [
    {
      type: 'decision',
      factKey: 'sqlite-wal-policy',
      body: '核心归档数据库统一采用 SQLite WAL 日志模式并在每次备份前执行完整性校验。',
      confirmation: 'user',
      label: 'old-decision-wal'
    },
    {
      type: 'requirement',
      factKey: 'raman-calibration-window',
      body: '拉曼光谱标定窗口固定为 532nm 激光与 1800 线光栅，低温漂阈值 0.02cm-1。',
      confirmation: 'user',
      label: 'old-req-raman'
    },
    {
      type: 'experience',
      factKey: 'retry-backoff-pattern',
      body: '上游接口偶发 429 限流时采用指数退避加抖动（基础 400ms，上限 8s），避免雪崩重试。',
      confirmation: 'confirmed',
      label: 'old-exp-backoff'
    }
  ]

  const targetIds = {}
  for (const item of oldTargets) {
    const created = call('POST', `/projects/${projA.id}/records`, item)
    targetIds[item.label] = created.id
    // Backdate updated_at so it sits strictly behind all 1500 newer filler records (outside legacy LIMIT 120!)
    db.prepare('UPDATE records SET created_at=?, updated_at=? WHERE id=?')
      .run('2024-01-15T08:00:00.000Z', '2024-01-15T08:00:00.000Z', created.id)
  }

  // 2. Superseded & expired facts vs current active fact
  const outdatedPlan = call('POST', `/projects/${projA.id}/records`, {
    type: 'decision',
    factKey: 'deploy-region',
    body: '旧部署架构决定全部放在法兰克福单可用区集群。',
    confirmation: 'user'
  })
  const currentPlan = call('POST', `/projects/${projA.id}/records`, {
    type: 'decision',
    factKey: 'deploy-region',
    body: '现行部署架构升级为新加坡与东京双活多可用区集群。',
    confirmation: 'user',
    supersedes: outdatedPlan.id
  })
  const expiredPromo = call('POST', `/projects/${projA.id}/records`, {
    type: 'note',
    factKey: 'gpu-quota-promo',
    body: '限时算力券活动 2024 年已过期，不再有效。',
    validUntil: '2024-06-01T00:00:00.000Z',
    confirmation: 'user'
  })

  // 3. Competing factKey: owner-confirmed fact vs newer unconfirmed bot claim
  const confirmedTarget = call('POST', `/projects/${projA.id}/records`, {
    type: 'requirement',
    factKey: 'max-latency-sla',
    body: '检索接口 P95 延迟预算严格控制在 150 毫秒以内。',
    confirmation: 'user'
  })
  db.prepare('UPDATE records SET updated_at=? WHERE id=?').run('2024-02-01T00:00:00.000Z', confirmedTarget.id)
  const agentA = { id: 'bot-a', owner: false, projects: [projA.id] }
  call('POST', `/projects/${projA.id}/records`, {
    type: 'requirement',
    factKey: 'max-latency-sla',
    body: '检索接口 P95 延迟放宽到 900 毫秒也可以。',
    confirmation: 'unconfirmed'
  }, agentA)

  // 4. Same-topic homonym in projB (must NEVER leak into projA queries!)
  const secretProjB = call('POST', `/projects/${projB.id}/records`, {
    type: 'decision',
    factKey: 'sqlite-wal-policy',
    body: '竞品项目B秘密方案：SQLite WAL 禁用同步并写入机密代号 PHOENIX-B99。',
    confirmation: 'user'
  })

  // 5. Revoked source + derived record in projA
  const revokedSub = call('POST', '/submissions', {
    projectId: projA.id,
    source: { title: '机密合作草案', text: '特殊加密协议 ZETA-REVOKE-7788 内部细节' },
    records: [{ type: 'note', body: '基于草案提炼：特殊加密协议 ZETA-REVOKE-7788 密钥轮换周期 7 天' }]
  })

  // 6. Collection entry & attachment metadata in projA
  const spaceA = call('GET', `/spaces/${projA.spaceId}`)
  const colA = spaceA.structure.collections[0]
  const entryA = call('POST', `/collections/${colA.id}/entries/upsert`, {
    sourceKey: 'doc:cryo-sensor-v3',
    values: { title: '低温传感器校准手册 CryoSensor-V3', category: '硬件手册' },
    recordUserEdits: true
  })
  const attA = call('POST', '/attachments', {
    projectId: projA.id,
    name: 'spectrometer-blueprint-2026.pdf',
    contentType: 'application/pdf',
    data: Buffer.from('%PDF-1.4 dummy').toString('base64')
  })

  // 7. Bulk insert 1,500 newer filler records into projA so oldTargets fall FAR outside any recent-120 window!
  transaction(db, () => {
    const insRec = db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,NULL,1,?,?,0)')
    const insRev = db.prepare('INSERT INTO record_revisions VALUES(?,1,?,?)')
    const baseMs = Date.parse('2025-01-01T00:00:00.000Z')
    for (let i = 0; i < 1500; i++) {
      const rid = `filler-rec-${String(i).padStart(4, '0')}`
      const ts = new Date(baseMs + i * 60_000).toISOString()
      const snap = JSON.stringify({
        body: `日常实验巡检批次 #${i}：通道电压稳定在 ${(3.2 + (i % 10) * 0.01).toFixed(2)}V，环境湿度正常。`,
        extra: {},
        confirmation: 'observed',
        confirmationBy: 'server',
        validFrom: null,
        validUntil: null,
        status: 'active',
        refs: [],
        factKey: null,
        shareDerived: true,
        independentKnowledge: false
      })
      insRec.run(rid, projA.id, null, 'note', '巡检脚本', 'server', ts, ts)
      insRev.run(rid, snap, ts)
    }
  })

  // Verify legacy recent-120 blind spot WOULD have missed all 3 old targets!
  const recent120Ids = new Set(
    db.prepare('SELECT id FROM records WHERE project_id=? AND forgotten=0 ORDER BY updated_at DESC LIMIT 120')
      .all(projA.id)
      .map(r => String(r.id))
  )
  for (const id of Object.values(targetIds)) {
    assert.equal(recent120Ids.has(id), false, 'old target must lie outside legacy recent-120 scan window')
  }

  // Revoke source ACL before running benchmark queries
  call('PATCH', `/sources/${revokedSub.sourceId}`, { projectIds: [] })

  // Run representative query suite & measure latency
  const queries = [
    { name: 'old-wal-zh-en', q: 'SQLite WAL 完整性校验', expectId: targetIds['old-decision-wal'] },
    { name: 'old-raman-zh', q: '拉曼光谱 532nm 光栅', expectId: targetIds['old-req-raman'] },
    { name: 'old-backoff-exp', q: '429 限流 指数退避', expectId: targetIds['old-exp-backoff'] },
    { name: 'superseded-current', q: '部署架构 可用区 集群', expectId: currentPlan.id, forbidId: outdatedPlan.id },
    { name: 'confirmed-beats-unconfirmed', q: '检索接口 P95 延迟', expectId: confirmedTarget.id },
    { name: 'collection-entry', q: 'CryoSensor-V3 校准手册', expectId: entryA.id, kind: 'entry' },
    { name: 'attachment-meta', q: 'spectrometer-blueprint-2026', expectId: attA.id, kind: 'attachment' }
  ]

  const threadA = transaction(db, () => createThread(db, dir, { instanceId: 'main', projectId: projA.id, title: '检索评测话题' }))
  const latenciesMs = []
  let hitsCount = 0

  for (const testCase of queries) {
    const t0 = performance.now()
    if (testCase.kind === 'attachment') {
      const res = call('GET', `/search?projectId=${projA.id}&kind=attachment&q=${encodeURIComponent(testCase.q)}`, {}, agentA)
      latenciesMs.push(performance.now() - t0)
      assert.ok(res.items.some(i => i.id === testCase.expectId), `attachment query ${testCase.name} should hit`)
      hitsCount++
      continue
    }
    const res = call('GET', `/search?projectId=${projA.id}&kind=all&q=${encodeURIComponent(testCase.q)}`, {}, agentA)
    const pipe = await runRetrievalPipeline({
      db,
      dir,
      thread: threadA,
      query: testCase.q,
      force: true,
      limit: 10
    })
    latenciesMs.push(performance.now() - t0)

    const inSearch = res.items.some(i => i.id === testCase.expectId)
    const inPipeline = pipe.items.some(i => i.id === testCase.expectId)
    assert.equal(inSearch, true, `GET /search missed ${testCase.name}`)
    assert.equal(inPipeline, true, `runRetrievalPipeline missed ${testCase.name}`)
    if (testCase.forbidId) {
      assert.equal(res.items.some(i => i.id === testCase.forbidId), false, `outdated record ${testCase.forbidId} leaked into current search`)
      assert.equal(pipe.items.some(i => i.id === testCase.forbidId), false, `outdated record ${testCase.forbidId} leaked into pipeline`)
    }
    // Zero cross-project leakage
    assert.equal(res.items.some(i => i.id === secretProjB.id), false, 'projB record leaked into projA search')
    assert.equal(pipe.items.some(i => i.id === secretProjB.id), false, 'projB record leaked into projA pipeline')
    hitsCount++
  }

  // Expired record must not surface in default current search, but IS discoverable with status=expired
  assert.equal(call('GET', `/search?projectId=${projA.id}&q=${encodeURIComponent('限时算力券')}`, {}, agentA).items.length, 0)
  assert.equal(call('GET', `/search?projectId=${projA.id}&status=expired&q=${encodeURIComponent('限时算力券')}`, {}, agentA).items[0]?.id, expiredPromo.id)

  // Superseded historical plan IS discoverable when asking for old version!
  const histPipe = await runRetrievalPipeline({
    db,
    dir,
    thread: threadA,
    query: '以前的版本 法兰克福 单可用区 旧方案',
    force: true,
    limit: 10
  })
  assert.ok(histPipe.items.some(i => i.historical && i.text.includes('法兰克福')), 'historical query should retrieve old revision')

  // Revoked source & derived record must yield ZERO hits across search, pipeline, and historical search!
  assert.equal(call('GET', `/search?projectId=${projA.id}&kind=all&status=all&q=ZETA-REVOKE-7788`, {}, agentA).items.length, 0)
  assert.equal(call('GET', `/search?projectId=${projA.id}&status=historical&q=ZETA-REVOKE-7788`, {}, agentA).items.length, 0)
  const revokedHits = queryHomeKnowledge(db, {
    scopes: [projA.id],
    query: 'ZETA-REVOKE-7788',
    includeSources: true,
    includeEntries: true,
    includeHistorical: true
  })
  assert.equal(revokedHits.length, 0, 'revoked source and derived record must return 0 hits')

  // Context budget & deduplication check: authoritativeSpecs preserved, no duplicate spec record in facts, graceful degradation under tight budget
  const projCtx = prepareProjectContext(db, projA.id, { query: '拉曼光谱 532nm' })
  assert.equal(projCtx.authoritativeSpecs.specs.length, 1)
  assert.equal(projCtx.authoritativeSpecs.specs[0].id, spec.id)
  assert.equal(projCtx.facts.some(f => f.factKey === 'spec:' + spec.id), false, 'spec-linked record must not duplicate authoritativeSpecs')
  assert.ok(projCtx.facts[0].id === targetIds['old-req-raman'], 'query-aware prepareProjectContext should prioritize relevant older fact')
  assert.ok((projCtx.conflicts?.length ?? 0) >= 1, 'competing factKey records should surface conflict summary')

  const projBudgetTarget = Math.max(900, JSON.stringify(projCtx).length - 250)
  const tightBuild = await buildContext({
    db,
    dir,
    thread: threadA,
    current: { id: 'msg-tight', text: '继续核对拉曼光谱标定', sequence: 999 },
    currentEvent: { type: 'user' },
    persona: '测试助手',
    model: null,
    modelId: 'tight-test',
    sharing: { mayShareProject: true, maySharePersonal: false, mayShareAttachments: false, mayShareHistory: false, personalInProject: false },
    authoritativeSpecs: projCtx.authoritativeSpecs,
    availableTools: [],
    toolBudget: { used: 0, softLimit: 10, hardLimit: 20 },
    toolResults: [],
    project: projCtx,
    memory: [projCtx.facts[0]],
    explicitMaterials: [],
    sharedMaterialIds: [],
    attachments: [],
    rawAttachments: [],
    tasks: [],
    instances: [],
    recentWeb: [],
    resetSequence: 0,
    resetVersion: 0,
    fallbackInputChars: projBudgetTarget
  })
  assert.equal(tightBuild.payload.authoritativeSpecs.specs[0].id, spec.id, 'authoritative spec must never be dropped')
  assert.equal(tightBuild.payload.memory.length, 0, 'duplicate memory already in project.facts must be deduplicated')
  assert.ok(tightBuild.payload.project, 'project metadata must degrade gracefully instead of silent drop')
  assert.equal(tightBuild.payload.project.degradedByBudget, true)

  const p50 = percentile(latenciesMs, 0.5)
  const p95 = percentile(latenciesMs, 0.95)
  console.log(`[Home Scale Benchmark] 1500+ records | Recall: ${hitsCount}/${queries.length} (100%) | Legacy recent-120 Recall on old targets: 0/3 | p50=${p50}ms p95=${p95}ms | Tight context chars=${tightBuild.estimatedChars}`)
  assert.equal(hitsCount, queries.length)
})
