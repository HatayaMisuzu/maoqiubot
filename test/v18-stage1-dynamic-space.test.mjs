import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { canonicalizeOfferUrl, buildOfferSourceKey } from '../server/home/spaces.ts'
import { addressAllowed } from '../server/plugins/http.ts'

async function eventually(fn, label = 'condition') {
  for (let i = 0; i < 200; i++) {
    const v = await fn()
    if (v) return v
    await sleep(15)
  }
  throw new Error('等待超时: ' + label)
}

async function createFixture(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-v18-s1-'))
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function start(override = {}) {
    app = startServer({ port: 0, dataDir: dir, chat: true, ...opts, ...override })
    await once(app.server, 'listening')
    return app
  }
  await start()
  const base = () => 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  async function api(path, body, options = {}) {
    const headers = {
      Authorization: 'Bearer ' + (options.token ?? app.auth.cfg.ownerToken),
      'Content-Type': 'application/json',
      ...options.headers
    }
    const res = await fetch(base() + path, {
      method: options.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, options.status ?? 200, `${path}: ${data.error || res.status}`)
    return data
  }
  return {
    get app() { return app },
    dir,
    base,
    api,
    async reopen(override = {}) {
      await app.close()
      app = null
      return start(override)
    }
  }
}

test('Stage 01: URL 规范化、活动稳定键、事务 upsert 幂等与用户字段/结构保护', async t => {
  assert.equal(
    canonicalizeOfferUrl('https://Offers.Example.COM/deal/?utm_source=x&promo=ai2026&fbclid=abc&id=42#top'),
    'https://offers.example.com/deal?id=42&promo=ai2026'
  )
  const keyA = buildOfferSourceKey({ url: 'https://offers.example.com/deal?id=42&utm_campaign=nov' })
  const keyB = buildOfferSourceKey({ url: 'https://offers.example.com/deal?id=42&spm=1.2' })
  assert.equal(keyA, keyB)
  const period1 = buildOfferSourceKey({ officialId: 'cloud-free-tier', period: '2026-12' })
  const period2 = buildOfferSourceKey({ officialId: 'cloud-free-tier', period: '2027-01' })
  assert.notEqual(period1, period2)

  const { api } = await createFixture(t, { chat: false })
  const proj = await api('/projects', { name: '羊毛日报测试' })
  const space = await api('/spaces/' + proj.spaceId)
  const changed = await api('/spaces/' + proj.spaceId + '/changes', {
    mode: 'apply',
    expectedRevision: space.revision,
    operations: [{
      op: 'createCollection',
      collection: {
        id: 'deals',
        name: '优惠活动',
        fields: [
          { id: 'title', name: '标题', type: 'text' },
          { id: 'category', name: '类别', type: 'select', options: ['AI额度', '云服务器'] },
          { id: 'sourceUrl', name: '来源链接', type: 'text' },
          { id: 'costAndLimits', name: '费用与限制', type: 'text' },
          { id: 'issueDate', name: '本期日期', type: 'date' },
          { id: 'favorite', name: '收藏', type: 'select', options: ['否', '是'] },
          { id: 'hidden', name: '忽略', type: 'select', options: ['否', '是'] },
          { id: 'userNote', name: '备注', type: 'text' }
        ]
      }
    }]
  })
  assert.ok(changed.structure.collections.some(c => c.id === 'deals'))

  // Legacy manual entry without sourceKey still works
  const manual = await api('/collections/deals/entries', {
    values: { title: '手工添加的老活动', category: 'AI额度' }
  })
  assert.ok(manual.id)

  // Concurrent / repeated upserts with equivalent URL produce exactly one row
  const [r1, r2] = await Promise.all([
    api('/collections/deals/entries/upsert', {
      sourceKey: 'https://offers.example.com/deal?id=42&utm_source=a',
      values: { title: 'AI 免费额度 20 刀', category: 'AI额度', sourceUrl: 'https://offers.example.com/deal?id=42', costAndLimits: '新用户免费', issueDate: '2026-12-03' }
    }),
    api('/collections/deals/entries/upsert', {
      sourceKey: 'https://offers.example.com/deal?id=42&fbclid=xyz',
      values: { title: 'AI 免费额度 20 刀', category: 'AI额度', sourceUrl: 'https://offers.example.com/deal?id=42', costAndLimits: '新用户免费', issueDate: '2026-12-03' }
    })
  ])
  assert.equal(r1.id, r2.id)

  // Different periods remain distinct
  const p1 = await api('/collections/deals/entries/upsert', {
    sourceKey: period1,
    values: { title: '云服务器 12 月期', category: '云服务器', issueDate: '2026-12-03' }
  })
  const p2 = await api('/collections/deals/entries/upsert', {
    sourceKey: period2,
    values: { title: '云服务器 1 月期', category: '云服务器', issueDate: '2027-01-03' }
  })
  assert.notEqual(p1.id, p2.id)

  // User favorites, adds note, and manually edits title
  const edited = await api('/collections/deals/entries/' + r1.id, {
    expectedRevision: r2.revision,
    recordUserEdits: true,
    values: { favorite: '是', userNote: '本周重点关注', title: '【我的标题】AI 免费额度' }
  }, { method: 'PATCH' })
  assert.equal(edited.values.favorite, '是')
  assert.equal(edited.values.userNote, '本周重点关注')

  // Next-day background refresh updates non-user-edited fields, preserves user favorite/note/edited title
  const nextDay = await api('/collections/deals/entries/upsert', {
    sourceKey: 'https://offers.example.com/deal?id=42',
    preserveUserFields: true,
    allowedFields: ['title', 'category', 'sourceUrl', 'costAndLimits', 'issueDate'],
    protectedFields: ['favorite', 'hidden', 'userNote'],
    values: { title: 'AI 免费额度 20 刀（新文案）', costAndLimits: '限新账号，需绑卡（未知地区限制）', issueDate: '2026-12-04' }
  })
  assert.equal(nextDay.id, r1.id)
  assert.equal(nextDay.values.title, '【我的标题】AI 免费额度')
  assert.equal(nextDay.values.favorite, '是')
  assert.equal(nextDay.values.userNote, '本周重点关注')
  assert.equal(nextDay.values.costAndLimits, '限新账号，需绑卡（未知地区限制）')
  assert.equal(nextDay.values.issueDate, '2026-12-04')

  // Writing protected or unauthorized field is rejected
  await api('/collections/deals/entries/upsert', {
    sourceKey: 'https://offers.example.com/deal?id=42',
    preserveUserFields: true,
    allowedFields: ['title', 'issueDate'],
    protectedFields: ['favorite'],
    values: { favorite: '否' }
  }, { status: 403 })

  // Entries count: 1 manual + 1 deduped offer + 2 distinct periods = 4
  const all = await api('/collections/deals/entries')
  assert.equal(all.items.length, 4)
})

test('Stage 01: 主聊一键建立动态空间、后台搜索/写入/宿主交付核对、越权拦截与写后崩溃恢复', async t => {
  const local = Object.values(networkInterfaces()).flat().find(n => n?.family === 'IPv4' && !n.internal && addressAllowed(n.address, 'lan'))
  let searchMode = 'normal'
  let searchRequests = 0
  let searchEndpoint = ''
  if (local) {
    const mockSearch = createServer((req, res) => {
      searchRequests++
      const u = new URL(req.url, 'http://' + req.headers.host)
      if (searchMode === 'fail') {
        res.writeHead(502).end('upstream error')
        return
      }
      if (searchMode === 'empty') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results: [] }))
        return
      }
      const q = u.searchParams.get('q') || ''
      const results = [
        {
          url: 'https://cloud.example.org/free-ai?promo=dec2026&utm_source=feed',
          title: 'Example AI 免费额度 2026-12',
          content: '面向开发者的免费 API 额度，未知地区限制。'
        }
      ]
      if (searchMode === 'partial' && q.includes('云')) {
        res.writeHead(502).end('partial failure')
        return
      }
      if (searchMode === 'partial_empty') {
        if (q.includes('云')) {
          res.writeHead(502).end('partial failure')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results: [] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results }))
    })
    mockSearch.listen(0, '0.0.0.0')
    await once(mockSearch, 'listening')
    t.after(() => new Promise(resolve => { mockSearch.closeAllConnections(); mockSearch.close(resolve) }))
    searchEndpoint = `http://${local.address}:${mockSearch.address().port}/search`
  }

  let nowMs = Date.parse('2026-12-03T00:00:00.000Z') // 2026-12-03 08:00 Asia/Shanghai
  let scenario = 'setup'

  const provider = {
    name: 'mock-stage1',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const ev = ctx.currentEvent || {}
      // Main chat turn
      if (ev.actor === 'user') {
        if (!ctx.toolResults?.length) {
          if (ctx.currentUserRequest.includes('改到每天9点')) {
            return {
              action: 'tool',
              tool: 'home_dynamic_space_setup',
              arguments: JSON.stringify({
                action: 'update',
                projectName: '羊毛日报',
                triggerKind: 'cron',
                triggerConfig: { cron: '0 9 * * *' },
                timezone: 'Asia/Shanghai'
              })
            }
          }
          return {
            action: 'tool',
            tool: 'home_dynamic_space_setup',
            arguments: JSON.stringify({
              action: 'setup',
              projectName: '羊毛日报',
              topic: 'AI 免费额度、云服务器和开发工具优惠',
              triggerKind: 'cron',
              triggerConfig: { cron: '0 8 * * *' },
              timezone: 'Asia/Shanghai',
              allowedDomains: ['cloud.example.org'],
              notifyPolicy: 'always'
            })
          }
        }
        return { action: 'reply', text: '已配置动态空间：' + JSON.stringify(ctx.toolResults[0].result) }
      }

      // Background automation_turn
      const colId = ev.spaceDelivery?.collectionId
      const localDate = ev.projectLocalDate || '2026-12-03'
      const results = ctx.toolResults || []

      if (scenario === 'lie_without_writing') {
        return { action: 'reply', text: '今天已经成功写入 3 条最新 AI 免费额度优惠到羊毛日报空间！' }
      }
      if (scenario === 'all_fail') {
        if (results.length === 0) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'AI 免费额度' }) }
        }
        return { action: 'reply', text: '搜索来源失败，本次无法更新。' }
      }
      if (scenario === 'zero_new') {
        if (results.length === 0) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'AI 免费额度' }) }
        }
        return { action: 'reply', text: '今日已核验公开来源，无新增优惠活动。' }
      }
      if (scenario === 'unauthorized_write') {
        if (results.length === 0) {
          return {
            action: 'tool',
            tool: 'home_collection_entries',
            arguments: JSON.stringify({
              id: colId,
              action: 'upsert',
              sourceKey: 'id:bad-field',
              values: { title: '试图覆盖收藏', favorite: '是' }
            })
          }
        }
        if (results.length === 1) {
          return {
            action: 'tool',
            tool: 'web__search',
            arguments: JSON.stringify({ query: '越域搜索', domains: ['evil.other.org'] })
          }
        }
        return { action: 'reply', text: '拦截测试结果：' + JSON.stringify(results.map(r => r.error)) }
      }
      if (scenario === 'partial_empty') {
        if (results.length === 0) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'AI 免费额度' }) }
        }
        if (results.length === 1) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: '云服务器优惠' }) }
        }
        return { action: 'reply', text: '来源 A 暂无新增，来源 B 查询失败。' }
      }
      if (scenario === 'partial_and_write') {
        if (results.length === 0) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'AI 免费额度' }) }
        }
        if (results.length === 1) {
          return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: '云服务器优惠' }) }
        }
        if (results.length === 2) {
          const hit = results[0].result?.results?.[0]
          return {
            action: 'tool',
            tool: 'home_collection_entries',
            arguments: JSON.stringify({
              id: colId,
              action: 'upsert',
              sourceKey: hit ? hit.url : 'https://cloud.example.org/free-ai?promo=dec2026',
              values: {
                title: hit ? hit.title : 'Example AI 免费额度 2026-12',
                category: 'AI额度',
                sourceUrl: hit ? hit.url : 'https://cloud.example.org/free-ai?promo=dec2026',
                eligibility: '开发者',
                costAndLimits: '未知',
                status: '有效',
                verifiedAt: '2026-12-03 08:00',
                issueDate: localDate
              }
            })
          }
        }
        return { action: 'reply', text: '已整理本期优惠并标注失败来源。' }
      }
      // Normal delivery
      if (local && results.length === 0) {
        return { action: 'tool', tool: 'web__search', arguments: JSON.stringify({ query: 'AI 免费额度 2026' }) }
      }
      const writeStep = local ? 1 : 0
      if (results.length === writeStep) {
        const hit = local ? results[0]?.result?.results?.[0] : null
        return {
          action: 'tool',
          tool: 'home_collection_entries',
          arguments: JSON.stringify({
            id: colId,
            action: 'upsert',
            sourceKey: hit ? hit.url : 'https://cloud.example.org/free-ai?promo=dec2026',
            values: {
              title: hit ? hit.title : 'Example AI 免费额度 2026-12',
              category: 'AI额度',
              sourceUrl: hit ? hit.url : 'https://cloud.example.org/free-ai?promo=dec2026',
              eligibility: '全球开发者',
              costAndLimits: '未知',
              status: '有效',
              verifiedAt: '2026-12-03 08:00',
              issueDate: localDate
            }
          })
        }
      }
      return { action: 'reply', text: '本期羊毛日报已更新，共核实 1 条有效优惠。' }
    }
  }

  const f = await createFixture(t, { chat: true, chatProvider: provider, clock: () => nowMs })
  const { api } = f

  // Configure built-in web plugin if LAN fixture is available
  if (local) {
    const web = (await api('/chat/plugins')).plugins.find(p => p.id === 'web')
    await api('/chat/plugins', { action: 'configure', id: 'web', config: { provider: 'searxng', endpoint: searchEndpoint, privateLan: true } })
    await api('/chat/plugins', { action: 'activate', id: 'web', digest: web.current.digest, allowNetwork: true })
  }

  // 1. Main chat one-sentence setup with single user approval (conservative preset)
  await api('/chat/policy', { authorizationPreset: 'conservative', homeContent: true })
  const mainThread = await api('/threads', { title: '主聊' })
  const setupMsg = await api('/threads/' + mainThread.id + '/messages', {
    text: '每天早上8点，把值得关注的 AI 免费额度、云服务器和开发工具优惠放到羊毛日报空间。'
  })
  const proposal = await eventually(async () => (await api('/threads/' + mainThread.id)).mainChat.pending.find(p => p.messageId === setupMsg.messageId)?.proposal, 'setup proposal')
  assert.equal(proposal.tool, 'home_dynamic_space_setup')
  await api('/chat/approve', { messageId: setupMsg.messageId, approvalId: proposal.id, approved: true })
  const setupReply = await eventually(async () => (await api('/threads/' + mainThread.id)).messages.find(m => m.data?.replyTo === setupMsg.messageId && m.role === 'assistant'), 'setup reply')
  const toolReceipt = (await api('/threads/' + mainThread.id)).messages.find(m => m.kind === 'tool' && m.data?.tool === 'home_dynamic_space_setup')
  assert.ok(toolReceipt.data.projectId && toolReceipt.data.spaceId && toolReceipt.data.collectionId)
  const { projectId, spaceId, collectionId, issueCollectionId, scheduleId } = toolReceipt.data.result
  assert.ok(projectId && spaceId && collectionId && issueCollectionId && scheduleId)
  assert.match(setupReply.text, /已配置动态空间/)

  // 2. One-sentence schedule time update reuses existing project/collection/schedule without duplicating
  const updateMsg = await api('/threads/' + mainThread.id + '/messages', { text: '把羊毛日报改到每天9点更新' })
  const updateProp = await eventually(async () => (await api('/threads/' + mainThread.id)).mainChat.pending.find(p => p.messageId === updateMsg.messageId)?.proposal, 'update proposal')
  await api('/chat/approve', { messageId: updateMsg.messageId, approvalId: updateProp.id, approved: true })
  await eventually(async () => (await api('/threads/' + mainThread.id)).messages.find(m => m.data?.replyTo === updateMsg.messageId && m.role === 'assistant'), 'update reply')
  const projects = (await api('/projects')).items
  assert.equal(projects.filter(p => p.name === '羊毛日报').length, 1)
  const schedAfterUpdate = await api('/automations/schedules/' + scheduleId)
  assert.equal(schedAfterUpdate.triggerConfig.cron, '0 9 * * *')

  // 3. Normal end-to-end delivery run via manual refresh (same pipeline as cron)
  scenario = 'normal'
  const run1 = await api('/automations/schedules/' + scheduleId + '/run', {})
  await eventually(async () => {
    const occs = (await api('/automations/schedules/' + scheduleId + '/occurrences')).items
    return occs.find(o => o.id === run1.occurrenceId && o.status === 'completed')
  }, 'run1 completed')
  const occ1 = (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === run1.occurrenceId)
  assert.equal(occ1.deliveryJson.verifiedByHost, true)
  assert.equal(occ1.deliveryJson.status, 'delivered')
  assert.equal(occ1.deliveryJson.writtenEntryIds.length, 1)
  if (local) assert.ok(searchRequests >= 1)

  const entriesAfterRun1 = (await api('/collections/' + collectionId + '/entries')).items
  assert.equal(entriesAfterRun1.length, 1)
  const issueEntries1 = (await api('/collections/' + issueCollectionId + '/entries')).items
  assert.equal(issueEntries1.length, 1)
  assert.equal(issueEntries1[0].values.issueDate, '2026-12-03')

  // User favorites item + modifies space layout (adds custom text block)
  await api('/collections/' + collectionId + '/entries/' + entriesAfterRun1[0].id, {
    expectedRevision: entriesAfterRun1[0].revision,
    recordUserEdits: true,
    values: { favorite: '是', userNote: '已验证可用' }
  }, { method: 'PATCH' })
  const liveSpace = await api('/spaces/' + spaceId)
  await api('/spaces/' + spaceId + '/changes', {
    mode: 'apply',
    expectedRevision: liveSpace.revision,
    operations: [{ op: 'addBlock', pageId: liveSpace.structure.pages[0].id, block: { title: '我的置顶说明', type: 'text', config: { text: '保留我的布局' } } }]
  })

  // 4. Same-day rerun updates same issue & entry, preserves favorite/note and user space structure
  const run2 = await api('/automations/schedules/' + scheduleId + '/run', {})
  await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === run2.occurrenceId && o.status === 'completed'), 'run2 completed')
  const entriesAfterRun2 = (await api('/collections/' + collectionId + '/entries')).items
  assert.equal(entriesAfterRun2.length, 1)
  assert.equal(entriesAfterRun2[0].values.favorite, '是')
  assert.equal(entriesAfterRun2[0].values.userNote, '已验证可用')
  assert.equal((await api('/collections/' + issueCollectionId + '/entries')).items.length, 1)
  const spaceAfterRun2 = await api('/spaces/' + spaceId)
  assert.ok(spaceAfterRun2.structure.pages[0].blocks.some(b => b.title === '我的置顶说明'))

  // 5. Model falsely claims it wrote 3 items without calling tool -> host rejects and marks failed!
  scenario = 'lie_without_writing'
  const runLie = await api('/automations/schedules/' + scheduleId + '/run', {})
  const occLie = await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === runLie.occurrenceId && o.status === 'failed'), 'lie rejected')
  assert.equal(occLie.deliveryJson.status, 'failed')
  assert.match(occLie.error, /宿主回读核验失败/)

  // 6. Unauthorized field write & out-of-domain web search are blocked
  scenario = 'unauthorized_write'
  const runUnauth = await api('/automations/schedules/' + scheduleId + '/run', {})
  const occUnauth = await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === runUnauth.occurrenceId && ['failed', 'completed'].includes(o.status)), 'unauth settled')
  assert.equal(occUnauth.status, 'failed')
  const entriesStillSafe = (await api('/collections/' + collectionId + '/entries')).items
  assert.equal(entriesStillSafe.length, 1)

  if (local) {
    // 7. All sources fail -> failed, previous entries kept intact
    searchMode = 'fail'
    scenario = 'all_fail'
    const runFail = await api('/automations/schedules/' + scheduleId + '/run', {})
    const occFail = await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === runFail.occurrenceId && o.status === 'failed'), 'all_fail')
    assert.equal(occFail.deliveryJson.status, 'failed')
    assert.equal((await api('/collections/' + collectionId + '/entries')).items.length, 1)

    // 8. Sources succeed with zero new offers -> delivered_empty (completed)
    searchMode = 'empty'
    scenario = 'zero_new'
    const runEmpty = await api('/automations/schedules/' + scheduleId + '/run', {})
    const occEmpty = await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === runEmpty.occurrenceId && o.status === 'completed'), 'zero_new')
    assert.equal(occEmpty.deliveryJson.status, 'delivered_empty')

    // 9. Partial source failure + valid write -> partial
    searchMode = 'partial'
    scenario = 'partial_and_write'
    const runPartial = await api('/automations/schedules/' + scheduleId + '/run', {})
    const occPartial = await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === runPartial.occurrenceId && o.status === 'completed'), 'partial')
    assert.equal(occPartial.deliveryJson.status, 'partial')
    assert.equal(occPartial.deliveryJson.failedSources.length, 1)

    // 9b. Partial source failure + zero new items -> MUST be 'partial', NEVER 'delivered_empty'!
    searchMode = 'partial_empty'
    scenario = 'partial_empty'
    const runPartialEmpty = await api('/automations/schedules/' + scheduleId + '/run', {})
    const occPartialEmpty = await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === runPartialEmpty.occurrenceId && o.status === 'completed'), 'partial_empty')
    assert.equal(occPartialEmpty.deliveryJson.status, 'partial', '部分来源失败且零新增绝不能标成 delivered_empty')
    assert.equal(occPartialEmpty.deliveryJson.failedSources.length, 1)
    assert.equal(occPartialEmpty.deliveryJson.writtenEntryIds.length, 0)
    const issueAfterPartialEmpty = (await api('/collections/' + issueCollectionId + '/entries')).items.find(e => e.sourceKey === `issue:${scheduleId}:2026-12-03`)
    assert.equal(issueAfterPartialEmpty.values.status, '部分失败')
  }

  // 10a. Crash AFTER host verified full delivery, right BEFORE sending notification -> completes & notifies once without duplicating
  const crashVerifiedOccId = 'crash-occ-verified'
  const crashDateVerified = '2026-12-05'
  nowMs = Date.parse('2026-12-05T01:00:00.000Z') // 09:00 Asia/Shanghai
  const startedVerifiedAt = new Date(nowMs - 5000).toISOString()
  const verifiedEntry = await api('/collections/' + collectionId + '/entries/upsert', {
    sourceKey: 'id:crash-verified-offer',
    values: { title: '核验完成后通知前崩溃的活动', category: '开发工具', issueDate: crashDateVerified }
  })
  const liveSched1 = await api('/automations/schedules/' + scheduleId)
  const verifiedDeliveryReceipt = {
    issueKey: `issue:${scheduleId}:${crashDateVerified}`,
    projectLocalDate: crashDateVerified,
    status: 'delivered',
    phase: 'verified',
    incomplete: false,
    occurrenceId: crashVerifiedOccId,
    verifiedByHost: true,
    verifiedAt: startedVerifiedAt,
    projectId,
    spaceId,
    collectionId,
    issueCollectionId,
    issueEntryId: null,
    writtenEntryIds: [verifiedEntry.id],
    createdCount: 1,
    updatedCount: 0,
    sourcesChecked: [{ tool: 'web__search', query: 'AI 免费额度', ok: true, count: 1 }],
    failedSources: [],
    summary: `${crashDateVerified} 已核验写入 1 条（检查 1 项来源）`
  }
  const triggerVerifiedMsgId = 'crash-trigger-verified'
  f.app.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,createdAt) VALUES(?,?,'system','automation_trigger','crash verified test',?)")
    .run(triggerVerifiedMsgId, liveSched1.workThreadId, startedVerifiedAt)
  const jobVerifiedRes = f.app.db.prepare("INSERT INTO chat_jobs(threadId,messageId,status,kind,payload) VALUES(?,?,'working','automation_turn',?)")
    .run(liveSched1.workThreadId, triggerVerifiedMsgId, JSON.stringify({
      scheduleId,
      scheduleRevision: liveSched1.revision,
      executorBotId: 'main',
      occurrenceId: crashVerifiedOccId,
      plannedAt: new Date(nowMs).toISOString(),
      authScope: liveSched1.authScope
    }))
  f.app.db.prepare(`INSERT INTO automation_occurrences(id,scheduleId,triggerKey,plannedAt,startedAt,status,chatJobId,deliveryJson,notified,createdAt)
    VALUES(?,?,?, ?,?,'running',?,?,0,?)`).run(
    crashVerifiedOccId, scheduleId, 'time:crash-verified', new Date(nowMs).toISOString(), startedVerifiedAt,
    Number(jobVerifiedRes.lastInsertRowid), JSON.stringify(verifiedDeliveryReceipt), startedVerifiedAt
  )

  const noticesBeforeVerified = (await api('/threads/' + mainThread.id)).messages.filter(m => m.data?.occurrenceId === crashVerifiedOccId).length
  assert.equal(noticesBeforeVerified, 0)

  await f.reopen({ chat: true, chatProvider: provider, clock: () => nowMs })
  const recoveredVerified = (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === crashVerifiedOccId)
  assert.equal(recoveredVerified.status, 'completed')
  assert.equal(recoveredVerified.deliveryJson.verifiedByHost, true)
  assert.equal(recoveredVerified.deliveryJson.status, 'delivered')
  assert.equal(recoveredVerified.notified, 1)
  const noticesAfterVerified = (await api('/threads/' + mainThread.id)).messages.filter(m => m.data?.occurrenceId === crashVerifiedOccId).length
  assert.equal(noticesAfterVerified, 1)
  assert.equal((await api('/automations/schedules/' + scheduleId)).state, 'active')
  assert.equal((await api('/collections/' + collectionId + '/entries')).items.filter(e => e.sourceKey === 'id:crash-verified-offer').length, 1)

  // 10b. Crash when Source A wrote an entry but Source B was NOT checked (phase: 'in_progress') ->
  //      MUST NOT be disguised as 'delivered' or 'completed'; marks uncertain/partial, preserves user favorite, and allows idempotent rerun!
  const crashPartialOccId = 'crash-occ-partial'
  const crashDatePartial = '2026-12-06'
  nowMs = Date.parse('2026-12-06T01:00:00.000Z')
  const startedPartialAt = new Date(nowMs - 5000).toISOString()
  const partialEntry = await api('/collections/' + collectionId + '/entries/upsert', {
    sourceKey: 'https://cloud.example.org/free-ai?promo=dec2026',
    values: { title: '来源 A 写入后崩溃', category: 'AI额度', issueDate: crashDatePartial }
  })
  // User favorites the entry before restart
  await api('/collections/' + collectionId + '/entries/' + partialEntry.id, {
    expectedRevision: partialEntry.revision,
    recordUserEdits: true,
    values: { favorite: '是', userNote: '崩溃期间收藏保留' }
  }, { method: 'PATCH' })
  const liveSched2 = await api('/automations/schedules/' + scheduleId)
  const inProgressReceipt = {
    issueKey: `issue:${scheduleId}:${crashDatePartial}`,
    projectLocalDate: crashDatePartial,
    status: 'partial',
    phase: 'in_progress',
    incomplete: true,
    occurrenceId: crashPartialOccId,
    verifiedByHost: false,
    verifiedAt: startedPartialAt,
    projectId,
    spaceId,
    collectionId,
    issueCollectionId,
    issueEntryId: null,
    writtenEntryIds: [partialEntry.id],
    createdCount: 1,
    updatedCount: 0,
    sourcesChecked: [{ tool: 'web__read', url: 'https://cloud.example.org/source-a', ok: true, count: 1 }],
    failedSources: [],
    expectedSeedUrls: ['https://cloud.example.org/source-a', 'https://cloud.example.org/source-b'],
    uncheckedSeedUrls: ['https://cloud.example.org/source-b'],
    summary: `${crashDatePartial} 执行中`
  }
  const triggerPartialMsgId = 'crash-trigger-partial'
  f.app.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,createdAt) VALUES(?,?,'system','automation_trigger','crash partial test',?)")
    .run(triggerPartialMsgId, liveSched2.workThreadId, startedPartialAt)
  const jobPartialRes = f.app.db.prepare("INSERT INTO chat_jobs(threadId,messageId,status,kind,payload) VALUES(?,?,'working','automation_turn',?)")
    .run(liveSched2.workThreadId, triggerPartialMsgId, JSON.stringify({
      scheduleId,
      scheduleRevision: liveSched2.revision,
      executorBotId: 'main',
      occurrenceId: crashPartialOccId,
      plannedAt: new Date(nowMs).toISOString(),
      authScope: liveSched2.authScope
    }))
  f.app.db.prepare(`INSERT INTO automation_occurrences(id,scheduleId,triggerKey,plannedAt,startedAt,status,chatJobId,deliveryJson,notified,createdAt)
    VALUES(?,?,?, ?,?,'running',?,?,0,?)`).run(
    crashPartialOccId, scheduleId, 'time:crash-partial', new Date(nowMs).toISOString(), startedPartialAt,
    Number(jobPartialRes.lastInsertRowid), JSON.stringify(inProgressReceipt), startedPartialAt
  )

  await f.reopen({ chat: true, chatProvider: provider, clock: () => nowMs })
  const recoveredPartial = (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === crashPartialOccId)
  assert.equal(recoveredPartial.status, 'uncertain', '部分写入未核验崩溃不得伪装为 completed')
  assert.equal(recoveredPartial.deliveryJson.status, 'partial')
  assert.equal(recoveredPartial.deliveryJson.verifiedByHost, false)
  assert.equal(recoveredPartial.deliveryJson.incomplete, true)
  assert.deepEqual(recoveredPartial.deliveryJson.uncheckedSeedUrls, ['https://cloud.example.org/source-b'])
  const partialNotice = (await api('/threads/' + mainThread.id)).messages.find(m => m.data?.occurrenceId === crashPartialOccId)
  assert.ok(partialNotice && /部分|未确认完整/.test(partialNotice.text), '恢复后的通知不得把不确定结果描述成完整成功')
  // Schedule remains active so idempotent rerun can complete the issue while preserving user favorite without duplicating
  assert.equal((await api('/automations/schedules/' + scheduleId)).state, 'active')
  searchMode = 'normal'
  scenario = 'normal'
  const rerunAfterPartial = await api('/automations/schedules/' + scheduleId + '/run', {})
  await eventually(async () => (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === rerunAfterPartial.occurrenceId && o.status === 'completed'), 'idempotent rerun after partial crash')
  const entriesAfterIdempotentRerun = (await api('/collections/' + collectionId + '/entries')).items
  const favEntry = entriesAfterIdempotentRerun.find(e => e.id === partialEntry.id)
  assert.equal(favEntry.values.favorite, '是', '幂等重跑后必须保留用户收藏')
  assert.equal(favEntry.values.userNote, '崩溃期间收藏保留')
  assert.equal(entriesAfterIdempotentRerun.filter(e => e.sourceKey === 'url:https://cloud.example.org/free-ai?promo=dec2026').length, 1, '幂等重跑不得产生重复条目')

  // 10c. User pauses schedule before crash recovery -> restart MUST NOT write or notify completion under stale auth!
  const crashPausedOccId = 'crash-occ-paused'
  const crashDatePaused = '2026-12-07'
  nowMs = Date.parse('2026-12-07T01:00:00.000Z')
  const startedPausedAt = new Date(nowMs - 5000).toISOString()
  const liveSchedBeforePause = await api('/automations/schedules/' + scheduleId)
  const triggerPausedMsgId = 'crash-trigger-paused'
  f.app.db.prepare("INSERT INTO messages(id,threadId,role,kind,text,createdAt) VALUES(?,?,'system','automation_trigger','crash paused test',?)")
    .run(triggerPausedMsgId, liveSchedBeforePause.workThreadId, startedPausedAt)
  const jobPausedRes = f.app.db.prepare("INSERT INTO chat_jobs(threadId,messageId,status,kind,payload) VALUES(?,?,'working','automation_turn',?)")
    .run(liveSchedBeforePause.workThreadId, triggerPausedMsgId, JSON.stringify({
      scheduleId,
      scheduleRevision: liveSchedBeforePause.revision,
      executorBotId: 'main',
      occurrenceId: crashPausedOccId,
      plannedAt: new Date(nowMs).toISOString(),
      authScope: liveSchedBeforePause.authScope
    }))
  f.app.db.prepare(`INSERT INTO automation_occurrences(id,scheduleId,triggerKey,plannedAt,startedAt,status,chatJobId,deliveryJson,notified,createdAt)
    VALUES(?,?,?, ?,?,'running',?,?,0,?)`).run(
    crashPausedOccId, scheduleId, 'time:crash-paused', new Date(nowMs).toISOString(), startedPausedAt,
    Number(jobPausedRes.lastInsertRowid), JSON.stringify({ ...verifiedDeliveryReceipt, issueKey: `issue:${scheduleId}:${crashDatePaused}`, occurrenceId: crashPausedOccId }), startedPausedAt
  )
  // User pauses schedule before restart
  await api('/automations/schedules/' + scheduleId + '/pause', {})
  assert.equal((await api('/automations/schedules/' + scheduleId)).state, 'paused')
  await f.reopen({ chat: true, chatProvider: provider, clock: () => nowMs })
  const recoveredPaused = (await api('/automations/schedules/' + scheduleId + '/occurrences')).items.find(o => o.id === crashPausedOccId)
  assert.equal(recoveredPaused.status, 'cancelled', '计划已暂停时重启恢复不得以旧授权完成或补写')
  assert.equal((await api('/threads/' + mainThread.id)).messages.filter(m => m.data?.occurrenceId === crashPausedOccId).length, 0)

  // 11. Paused schedule stays paused & legacy reminder still works cleanly
  assert.equal((await api('/automations/schedules/' + scheduleId)).state, 'paused')
  const reminder = await api('/automations/schedules', {
    name: '普通提醒回归测试',
    originThreadId: mainThread.id,
    actionKind: 'reminder',
    instruction: '记得喝水',
    triggerKind: 'once',
    triggerConfig: { runAt: new Date(nowMs + 60_000).toISOString() },
    timezone: 'Asia/Shanghai'
  })
  const remRun = await api('/automations/schedules/' + reminder.id + '/run', {})
  assert.equal(remRun.status, 'completed')
})
