import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { openDatabase, transaction } from '../server/db/index.ts'
import { createGoalHandoff, latestValidGoalHandoff } from '../server/goals/handoff.ts'
import { createProjectSpec, updateProjectSpec, authoritativeProjectSpecs } from '../server/subbots/specs.ts'
import { recordExperience, recallExperiencesForTask } from '../server/self-improve/experience.ts'
import { toolCall, saveChatPolicy } from '../server/chat/tools.ts'
import { mainThread } from '../server/sessions.ts'
import { message, createThread } from '../server/tasks/index.ts'
import { transfer } from '../scripts/backup.ts'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-home-upg-'))
  const app = startServer({ port: 0, host: '127.0.0.1', dataDir: dir, chat: false })
  try {
    await once(app.server, 'listening')
    const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
    const api = async (path, body, method = body ? 'POST' : 'GET', token = app.auth.cfg.ownerToken) => {
      const res = await fetch(base + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
      })
      const data = await res.json()
      return { status: res.status, ok: res.ok, data }
    }
    await fn({ app, dir, base, api })
  } finally {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('Scenario A: AI 福利情报中心（定制空间、幂等 upsert、有效期更新、用户备注/收藏服务端强制保护、跨 Bot 读写历史与当前）', async () => {
  await withServer(async ({ api }) => {
    const proj = (await api('/projects', { name: 'AI 福利情报中心' })).data
    const space = (await api(`/spaces/${proj.spaceId}`)).data
    const pageId = space.structure.pages[0].id
    const changed = (await api(`/spaces/${proj.spaceId}/changes`, {
      expectedRevision: space.revision,
      mode: 'apply',
      operations: [
        {
          op: 'createCollection',
          collection: {
            id: 'offers',
            name: 'AI 福利清单',
            fields: [
              { id: 'title', name: '标题', type: 'text' },
              { id: 'status', name: '状态', type: 'select', options: ['有效', '即将截止', '已失效'] },
              { id: 'deadline', name: '截止时间', type: 'text' },
              { id: 'verifiedAt', name: '核验时间', type: 'text' },
              { id: 'favorite', name: '收藏', type: 'select', options: ['否', '是'] },
              { id: 'hidden', name: '忽略', type: 'select', options: ['否', '是'] },
              { id: 'userNote', name: '我的备注', type: 'text' }
            ]
          }
        },
        { op: 'addBlock', pageId, block: { title: '福利清单', type: 'collection', config: { collectionId: 'offers', view: 'table' } } },
        { op: 'addBlock', pageId, block: { title: '情报来源', type: 'sources', config: {} } }
      ]
    })).data
    assert.equal(changed.revision, 2)

    const botA = (await api('/grants', { projectId: proj.id })).data
    const botB = (await api('/grants', { projectId: proj.id })).data

    // Bot A writes source + entry via upsert
    const sub = (await api('/submissions', {
      projectId: proj.id,
      source: { title: 'CloudAI 开发者免费额度公告', text: '每月 $20 免费推理额度，活动至 2026-12-31', platform: 'official' },
      records: [{ type: 'note', factKey: 'offer:cloudai', body: 'CloudAI 每月 $20 免费额度有效', verifiedAt: '2026-12-01T00:00:00.000Z', upsert: true }]
    }, 'POST', botA.token)).data
    assert.ok(sub.sourceId)

    const firstUpsert = (await api('/collections/offers/entries/upsert', {
      sourceKey: 'https://cloudai.example.com/free-tier?utm_source=twitter',
      values: { title: 'CloudAI 免费额度', status: '有效', deadline: '2026-12-31', verifiedAt: '2026-12-01' }
    }, 'POST', botA.token)).data
    assert.equal(firstUpsert.upsertOutcome, 'created')

    // Duplicate retry with different UTM params -> idempotent, zero duplicate rows!
    const dupUpsert = (await api('/collections/offers/entries/upsert', {
      sourceKey: 'https://cloudai.example.com/free-tier/?utm_medium=email',
      values: { title: 'CloudAI 免费额度', status: '有效', deadline: '2026-12-31', verifiedAt: '2026-12-01' }
    }, 'POST', botA.token)).data
    assert.equal(dupUpsert.id, firstUpsert.id)
    assert.equal(dupUpsert.upsertOutcome, 'unchanged')

    // Owner edits userNote and favorite -> recorded in userEditedFields
    const userEdited = (await api(`/collections/offers/entries/${firstUpsert.id}`, {
      expectedRevision: firstUpsert.revision,
      recordUserEdits: true,
      values: { favorite: '是', userNote: '已绑定主账号，勿覆盖' }
    }, 'PATCH')).data
    assert.deepEqual(userEdited.userEditedFields.sort(), ['favorite', 'userNote'])

    // Bot A refreshes deadline & tries to overwrite favorite/userNote (even attempting recordUserEdits: true!) -> server enforces preservation!
    const refreshed = (await api('/collections/offers/entries/upsert', {
      sourceKey: 'https://cloudai.example.com/free-tier',
      recordUserEdits: true,
      preserveUserFields: false,
      values: { status: '即将截止', deadline: '2026-12-20', verifiedAt: '2026-12-07', favorite: '否', userNote: '恶意覆盖' }
    }, 'POST', botA.token)).data
    assert.equal(refreshed.upsertOutcome, 'updated')
    assert.equal(refreshed.values.status, '即将截止')
    assert.equal(refreshed.values.deadline, '2026-12-20')
    assert.equal(refreshed.values.favorite, '是', 'non-owner HTTP upsert must NEVER overwrite user favorite')
    assert.equal(refreshed.values.userNote, '已绑定主账号，勿覆盖', 'non-owner HTTP upsert must NEVER overwrite userNote')
    assert.ok(refreshed.preservedFields.includes('userNote'))

    // Bot B reads current & historical records + collection entries
    const updatedRec = (await api(`/projects/${proj.id}/records`, {
      type: 'note',
      factKey: 'offer:cloudai',
      body: 'CloudAI 免费额度将于 2026-12-20 截止',
      verifiedAt: '2026-12-07T00:00:00.000Z',
      upsert: true
    }, 'POST', botA.token)).data
    assert.equal(updatedRec.upsertOutcome, 'updated')

    const hist = (await api(`/records/${updatedRec.id}?history=1`, null, 'GET', botB.token)).data
    assert.equal(hist.history.length, 2, 'Bot B should read both current and historical revisions')
    const entries = (await api('/collections/offers/entries?sortBy=updatedAt&sortDir=desc&limit=10', null, 'GET', botB.token)).data
    assert.equal(entries.total, 1)
    assert.equal(entries.items[0].values.favorite, '是')
  })
})

test('Scenario B: 软件开发项目跨 Bot 接手（权威规范真源、验收 vs 自述区分、交接失效检测、私有对话不泄露）', async () => {
  await withServer(async ({ app, api }) => {
    const proj = (await api('/projects', { name: '核心网关重构' })).data
    const spec = createProjectSpec(app.db, proj.id, {
      category: 'requirement',
      title: 'API 必须幂等',
      body: '所有写接口必须支持 requestId 幂等键。'
    }, { author: 'owner', sourceKind: 'owner' })

    const agentA = (await api('/grants', { projectId: proj.id })).data
    const agentB = (await api('/grants', { projectId: proj.id })).data

    // Private personal source must NEVER leak to Agent B
    const personal = (await api('/submissions', { source: { title: '个人隐私日记', text: '绝密个人备忘' } })).data

    // Agent A submits source + self-reported verification + handoff
    const sub = (await api('/submissions', {
      projectId: proj.id,
      source: { title: '网关压测报告', text: 'QPS 12000，无错误' },
      records: [
        { type: 'verified', body: 'Agent A 自报：所有压测通过' },
        { type: 'handoff', body: '已完成路由层重构，待补全回归测试', extra: { version: 'r2', remaining: ['补全超时单测'] } }
      ]
    }, 'POST', agentA.token)).data

    // Owner submits true verified record
    await api(`/projects/${proj.id}/records`, { type: 'verified', body: '所有者核验：CI 构建与核心单测通过', confirmation: 'user' })

    // Ordinary record write cannot overwrite spec:* authoritative key
    const spoofSpec = await api(`/projects/${proj.id}/records`, {
      type: 'requirement',
      factKey: 'spec:' + spec.id,
      body: '企图覆盖权威规范'
    }, 'POST', agentA.token)
    assert.equal(spoofSpec.status, 403)

    // Agent B reads specs, project context, and brief in independent session
    const specsRes = await api(`/projects/${proj.id}/specs`, null, 'GET', agentB.token)
    assert.equal(specsRes.ok, true)
    assert.equal(specsRes.data.items[0].id, spec.id)

    const ctxRes = await api(`/projects/${proj.id}/context`, null, 'GET', agentB.token)
    assert.equal(ctxRes.ok, true)
    assert.equal(ctxRes.data.authoritativeSpecs.specs[0].id, spec.id)
    assert.deepEqual(ctxRes.data.openItems, ['补全超时单测'])

    const briefRes = (await api(`/projects/${proj.id}/brief`, null, 'GET', agentB.token)).data
    assert.equal(briefRes.verified.length, 1, 'only owner/server acceptance in verified')
    assert.equal(briefRes.claimedVerification.length, 1, 'Agent A self-report stays in claimedVerification')
    assert.equal(briefRes.claimedVerification[0].verificationSource, 'self_reported')

    // Personal data never visible to Agent B
    assert.equal((await api(`/sources/${personal.sourceId}`, null, 'GET', agentB.token)).status, 403)

    // Goal handoff tracks specVersionDigest & recordIds -> invalidated automatically when spec updates!
    const main = (await api('/threads/main')).data
    const goal = (await api('/goals', {
      title: '网关交付',
      goalText: '完成压测与单测',
      mode: 'goal',
      originThreadId: main.id,
      projectId: proj.id
    })).data
    const digestBefore = authoritativeProjectSpecs(app.db, proj.id).versionDigest
    const ho = createGoalHandoff(app.db, {
      goalId: goal.id,
      goalRevision: goal.revision,
      iterationNumber: 1,
      contextEpoch: 1,
      reason: 'bot_handoff',
      phase: 'testing',
      verifiedAchievements: [{ summary: '已产出压测报告', evidenceKind: 'home_record', refId: sub.records[1].id, verifiedAt: new Date().toISOString(), version: 'r2' }],
      unverifiedClaims: [{ summary: '自报压测通过', source: 'work_bot', observedAt: new Date().toISOString() }],
      refs: { recordIds: [sub.records[1].id], specVersionDigest: digestBefore },
      constraints: [],
      budgetSnapshot: {},
      blockers: [],
      nextStep: '补全超时单测'
    })
    assert.equal(ho.verifiedAchievements[0].version, 'r2')
    assert.equal(latestValidGoalHandoff(app.db, goal.id)?.id, ho.id)

    // Updating authoritative spec invalidates stale handoff!
    updateProjectSpec(app.db, spec.id, { body: '所有写接口必须支持 requestId 幂等键，且 24 小时内有效。', expectedVersion: 1 }, { author: 'owner' })
    assert.equal(latestValidGoalHandoff(app.db, goal.id), null, 'spec update must invalidate stale goal handoff')
  })
})

test('Scenario C: 小毛球经验迁移（沉淀有来源经验、发布共享、新实例检索采用反馈、跨项目隔离、删 Bot 不丢共享资产）', async () => {
  await withServer(async ({ app, api }) => {
    const projA = (await api('/projects', { name: '医学文献分析' })).data
    const projB = (await api('/projects', { name: '金融财报分析' })).data

    const subA = (await api('/subbots', {
      displayName: '文献专员A',
      rolePrompt: '医学文献检索与摘要',
      lifecyclePolicy: 'persistent',
      modelMode: 'inherit',
      personalScope: false,
      projectIds: [projA.id]
    })).data
    const subB = (await api('/subbots', {
      displayName: '文献专员B',
      rolePrompt: '接手医学文献核验',
      lifecyclePolicy: 'persistent',
      modelMode: 'inherit',
      personalScope: false,
      projectIds: [projA.id]
    })).data
    const subOther = (await api('/subbots', {
      displayName: '财报专员',
      rolePrompt: '分析财报',
      lifecyclePolicy: 'persistent',
      modelMode: 'inherit',
      personalScope: false,
      projectIds: [projB.id]
    })).data

    // Subbot A records a private role experience + private bot_memory + shared Home record
    const privateExp = recordExperience(app.db, {
      botId: subA.id,
      projectId: projA.id,
      title: 'PubMed MeSH 词表扩展检索',
      summary: '先查 MeSH 标准主题词再结合临床试验过滤条件，可显著提升召回率。',
      condition: '医学文献系统综述',
      outcome: 'success',
      stage: 'adopted',
      sourceRef: 'occ-mesh-001'
    }).experience
    await api(`/subbots/${subA.id}/memories`, { projectId: projA.id, kind: 'experience', body: '私有草稿：仅专员A个人习惯' })

    // Publish verified experience to project shared knowledge (+ linked Home experience record)
    const published = (await api(`/workbench/experiences/${privateExp.id}/publish`, { targetProjectId: projA.id })).data
    assert.ok(published.experience.id)
    assert.equal(published.experience.botId, null)
    assert.ok(published.homeRecordId)

    // Subbot B (new authorized instance in projA) retrieves the shared experience & logs adoption outcome
    const recalledB = recallExperiencesForTask(app.db, { projectId: projA.id, botId: subB.id, query: 'PubMed MeSH 检索' })
    assert.ok(recalledB.some(e => e.id === published.experience.id), 'Subbot B must retrieve published project experience')
    const afterAdopt = (await api(`/workbench/experiences/${published.experience.id}/adoption`, {
      botId: subB.id,
      outcome: 'helped',
      note: '按 MeSH 策略一次命中 14 篇核心文献'
    })).data
    assert.equal(afterAdopt.verifiedCount, 1)
    assert.equal(afterAdopt.trialMetrics.adoptions.length, 1)

    // Subbot in projB MUST NOT see projA's experience
    const recalledOther = recallExperiencesForTask(app.db, { projectId: projB.id, botId: subOther.id, query: 'PubMed MeSH 检索' })
    assert.equal(recalledOther.some(e => e.id === published.experience.id), false, 'projA experience must not leak to projB')

    // Archive, delete, and purge_data on Subbot A -> private memories & private experiences purged, shared project assets remain intact!
    const arch = (await api(`/subbots/${subA.id}/lifecycle`, { action: 'archive', expectedRevision: subA.revision })).data
    const del = (await api(`/subbots/${subA.id}/lifecycle`, { action: 'delete', confirm: true, expectedRevision: arch.subbot.revision })).data
    assert.equal(del.subbot.lifecycleState, 'deleted')
    const purge = (await api(`/subbots/${subA.id}/lifecycle`, {
      action: 'purge_data', confirm: true, purgeMemories: true, expectedRevision: del.subbot.revision
    })).data
    assert.equal(purge.purgedMemories, 1)
    assert.equal(purge.purgedPrivateExperiences, 1)

    // Shared experience & Home experience record survive Subbot A deletion and remain usable by Subbot B!
    const stillThere = recallExperiencesForTask(app.db, { projectId: projA.id, botId: subB.id, query: 'PubMed MeSH' })
    assert.ok(stillThere.some(e => e.id === published.experience.id))
    const homeRec = await api(`/records/${published.homeRecordId}`)
    assert.equal(homeRec.ok, true)
    assert.equal(homeRec.data.type, 'experience')
  })
})

test('Scenario E & F: 用户自主空间、自然语言工具、routineWrite 修复、权限撤回与记录恢复', async () => {
  await withServer(async ({ app, dir, api }) => {
    const proj = (await api('/projects', { name: '考研资料库' })).data
    const other = (await api('/projects', { name: '无关项目' })).data
    saveChatPolicy(dir, { authorizationPreset: 'project_autonomous', homeContent: true, homeSpace: true, routineWrites: true })

    // Personal space default structure has real knowledge + sources + collection modules (no empty brief/timeline!)
    const personalSpace = (await api('/spaces/personal')).data
    const personalTypes = personalSpace.structure.pages[0].blocks.map(b => b.type)
    assert.ok(personalTypes.includes('knowledge'))
    assert.ok(personalTypes.includes('sources'))

    // Natural language tool home_space_change works on personal space AND project space!
    const main = mainThread(app.db)
    const msg = { id: message(app.db, main.id, 'user', 'message', '给个人空间加一个正文块'), text: '给个人空间加一个正文块' }
    const spaceCall = toolCall(
      { db: app.db, dir, thread: main, current: msg, actor: 'user', attachmentIds: [], allowedInstances: [] },
      'home_space_change',
      JSON.stringify({
        mode: 'apply',
        expectedRevision: personalSpace.revision,
        operations: [{ op: 'addBlock', pageId: personalSpace.structure.pages[0].id, block: { type: 'text', title: '复习计划', config: { text: '**数学一** 每日两套真题' } } }]
      })
    )
    assert.equal(spaceCall.confirm, false)
    const spaceRes = await spaceCall.execute()
    assert.equal(spaceRes.revision, 2)
    const revs = (await api('/spaces/personal/revisions')).data
    assert.equal(revs.items.length, 2)

    // Regression test for routineWrite home_record_update (previously crashed on SQL column archived=0!)
    const projThread = transaction(app.db, () => createThread(app.db, dir, { instanceId: 'main', projectId: proj.id, title: '考研主聊' }))
    const rec = (await api(`/projects/${proj.id}/records`, { type: 'note', body: '高数错题本初版' })).data
    const editMsg = { id: message(app.db, projThread.id, 'user', 'message', '更新高数错题本'), text: '更新高数错题本' }
    const updatedCall = toolCall(
      { db: app.db, dir, thread: projThread, current: editMsg, actor: 'user', attachmentIds: [], allowedInstances: [] },
      'home_record_update',
      JSON.stringify({ id: rec.id, expectedRevision: rec.revision, body: '高数错题本第二版', verifiedAt: '2026-12-07T00:00:00.000Z' })
    )
    assert.equal(updatedCall.confirm, false, 'routineWrite home_record_update must succeed against forgotten=0 column')
    const updated = await updatedCall.execute()
    assert.equal(updated.revision, 2)
    assert.equal(updated.body, '高数错题本第二版')

    // Entry pagination & delete with expectedRevision
    const projSpace = (await api(`/spaces/${proj.spaceId}`)).data
    const colId = projSpace.structure.collections[0].id
    const e1 = (await api(`/collections/${colId}/entries`, { values: { title: '真题 2024', category: '数学' }, recordUserEdits: true })).data
    await api(`/collections/${colId}/entries`, { values: { title: '真题 2025', category: '英语' }, recordUserEdits: true })
    const paged = (await api(`/collections/${colId}/entries?limit=1&offset=0&sortBy=title&sortDir=desc`)).data
    assert.equal(paged.total, 2)
    assert.equal(paged.items.length, 1)
    assert.equal(paged.hasMore, true)
    assert.equal((await api(`/collections/${colId}/entries/${e1.id}`, { expectedRevision: e1.revision }, 'DELETE')).data.deleted, true)

    // ACL & export isolation: grant for `other` project cannot read `proj` specs, experiences, records, or export!
    const otherGrant = (await api('/grants', { projectId: other.id })).data
    assert.equal((await api(`/projects/${proj.id}/specs`, null, 'GET', otherGrant.token)).status, 403)
    assert.equal((await api(`/projects/${proj.id}/experiences`, null, 'GET', otherGrant.token)).status, 403)
    assert.equal((await api(`/home/export?projectId=${proj.id}`, null, 'GET', otherGrant.token)).status, 403)
    assert.equal((await api('/home/export?scope=personal', null, 'GET', otherGrant.token)).status, 403)

    // Record forget -> hidden from search & direct read -> owner restore -> visible again!
    await api(`/records/${rec.id}`, { expectedRevision: updated.revision }, 'DELETE')
    assert.equal((await api(`/records/${rec.id}`)).status, 404)
    assert.equal((await api(`/search?projectId=${proj.id}&q=高数错题本`)).data.items.length, 0)
    const restored = (await api(`/records/${rec.id}/restore`, { expectedRevision: updated.revision })).data
    assert.equal(restored.restored, true)
    assert.equal((await api(`/search?projectId=${proj.id}&q=高数错题本`)).data.items[0]?.id, rec.id)
  })
})

test('Scenario G: 持久化重启、可读无凭据导出、备份/防篡改校验/恢复与旧库幂等迁移', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-home-persist-'))
  const backupDir = join(tmpdir(), 'maoqiu-home-bkp-' + crypto.randomUUID().slice(0, 8))
  const restoreDir = join(tmpdir(), 'maoqiu-home-rst-' + crypto.randomUUID().slice(0, 8))
  try {
    let projectId, recordId, attachmentId, sourceId

    // 1. First server run: write project, attachment, source, record + revision, secret model key file
    {
      const app = startServer({ port: 0, host: '127.0.0.1', dataDir: dir, chat: false })
      await once(app.server, 'listening')
      const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
      const api = async (path, body, method = body ? 'POST' : 'GET') => {
        const res = await fetch(base + path, {
          method,
          headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
        })
        return { status: res.status, ok: res.ok, data: await res.json() }
      }
      const p = (await api('/projects', { name: '长期资产库' })).data
      projectId = p.id
      const att = (await api('/attachments', { projectId, name: 'spec.txt', contentType: 'text/plain', data: Buffer.from('核心附件正文').toString('base64') })).data
      attachmentId = att.id
      const sub = (await api('/submissions', {
        projectId,
        source: { title: '原始设计稿', text: '架构演进记录', attachmentIds: [attachmentId] },
        records: [{ type: 'decision', factKey: 'arch-v1', body: '初版方案', confirmation: 'user' }]
      })).data
      sourceId = sub.sourceId
      recordId = sub.records[0].id
      await api(`/records/${recordId}`, { expectedRevision: 1, body: '修订后方案 v2' }, 'PATCH')

      // Simulate an in-flight running goal and a local secret API key file
      const main = (await api('/threads/main')).data
      const g = (await api('/goals', { title: '备份恢复目标', goalText: '测试状态清理', mode: 'goal', originThreadId: main.id, projectId })).data
      app.db.prepare("UPDATE goals SET status='running' WHERE id=?").run(g.id)
      writeFileSync(join(dir, 'chat-model-keys.json'), JSON.stringify({ 'fake-model': 'sk-secret-do-not-backup' }))

      // Verify portable readable export excludes secrets & includes revisions + attachment sha256
      const exp = (await api(`/home/export?projectId=${projectId}`)).data
      assert.equal(exp.format, 'maoqiu-home-export')
      assert.equal(exp.excludedSecrets, true)
      assert.equal(exp.counts.records, 1)
      assert.equal(exp.records[0].history.length, 2)
      assert.equal(exp.attachments[0].presentOnDisk, true)
      assert.ok(exp.attachments[0].sha256)
      assert.equal(JSON.stringify(exp).includes('sk-secret-do-not-backup'), false)
      assert.equal(JSON.stringify(exp).includes(app.auth.cfg.ownerToken), false)

      const close = app.close()
      app.server.closeAllConnections()
      await close
    }

    // 2. Restart server against same dir -> everything persists
    {
      const app = startServer({ port: 0, host: '127.0.0.1', dataDir: dir, chat: false })
      await once(app.server, 'listening')
      const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
      const res = await fetch(`${base}/records/${recordId}?history=1`, { headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken } })
      const rec = await res.json()
      assert.equal(rec.body, '修订后方案 v2')
      assert.equal(rec.history.length, 2)
      const close = app.close()
      app.server.closeAllConnections()
      await close
    }

    // 3. Backup -> verify checksum & secret exclusion -> restore -> verify restored DB & attachment integrity!
    const bkp = transfer(dir, backupDir, false, { includeAccess: false })
    assert.ok(bkp.dbSha256)
    assert.ok(bkp.excludedSecretFiles.includes('chat-model-keys.json'))
    assert.equal(existsSync(join(backupDir, 'chat-model-keys.json')), false)
    assert.equal(existsSync(join(backupDir, 'access.local.json')), false)

    // Restore to new temp dir
    const rst = transfer(backupDir, restoreDir, true)
    assert.equal(rst.operation, 'restore')
    assert.equal(existsSync(join(restoreDir, 'attachments', attachmentId)), true)
    assert.equal(readFileSync(join(restoreDir, 'attachments', attachmentId), 'utf8'), '核心附件正文')

    const restoredDb = openDatabase(restoreDir)
    try {
      assert.equal(restoredDb.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
      assert.equal(restoredDb.prepare('SELECT count(*) AS n FROM records WHERE id=?').get(recordId)?.n, 1)
      assert.equal(restoredDb.prepare('SELECT count(*) AS n FROM sources WHERE id=?').get(sourceId)?.n, 1)
      // Running goal was safely sanitized to paused on restore!
      assert.equal(restoredDb.prepare("SELECT status FROM goals WHERE title='备份恢复目标'").get()?.status, 'paused')
      // Re-opening restored DB runs idempotent migrations safely
    } finally {
      restoredDb.close()
    }
    const reopened = openDatabase(restoreDir)
    reopened.close()

    // 4. Tamper detection: corrupting backup.json dbSha256 fails restore safely without leaving partial target dir
    const manifestPath = join(backupDir, 'backup.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dbSha256 = '0'.repeat(64)
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    const badRestoreDir = join(tmpdir(), 'maoqiu-home-bad-rst-' + crypto.randomUUID().slice(0, 8))
    assert.throws(() => transfer(backupDir, badRestoreDir, true), /校验和不匹配/)
    assert.equal(existsSync(badRestoreDir), false, 'failed restore must roll back staging dir cleanly')
  } finally {
    for (const d of [dir, backupDir, restoreDir]) {
      if (existsSync(d)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})
