import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { startServer } from '../server/index.ts'
import { openDatabase, owner } from '../server/db/index.ts'
import { homeApi } from '../server/home/index.ts'
import { transfer } from '../scripts/backup.ts'

async function eventually(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(20)
  }
  throw Error('等待测试条件超时')
}

async function createApp(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-mb-life-'))
  const app = startServer({
    port: 0,
    dataDir: dir,
    chat: opts.chat ?? true,
    chatProvider: opts.chatProvider
  })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  async function api(path, body, reqOpts = {}) {
    const res = await fetch(base + path, {
      method: reqOpts.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: {
        Authorization: 'Bearer ' + app.auth.cfg.ownerToken,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, reqOpts.status ?? 200, data.error)
    return data
  }
  return { app, dir, base, api }
}

test('v14 老库平滑升级至 v16：保留主会话、历史、原生绑定、项目、计划目标，且备份恢复完整往返', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-v14-mig-'))
  const tmpStage = mkdtempSync(join(tmpdir(), 'maoqiu-v15-stage-'))
  const backupDir = join(tmpStage, 'backup')
  const restoredDir = join(tmpStage, 'restored')
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(tmpStage, { recursive: true, force: true })
  })

  // 1. Seed a real v14-equivalent database by initializing and rolling back v15 tables/version
  const seed = openDatabase(dir)
  const mainThread = seed.prepare("SELECT id FROM threads WHERE instanceId='main' AND kind='main'").get()
  const v14Proj = homeApi(seed, { method: 'POST', path: '/projects', body: { name: '老项目' }, dataDir: dir, principal: owner, query: new URLSearchParams() })
  seed.prepare("INSERT INTO messages(id,threadId,role,kind,text,data,refs,taskId,createdAt) VALUES('msg-v14',?,'user','message','老版本历史消息','{}','[]',NULL,'2026-01-01T00:00:01Z')").run(mainThread.id)
  seed.prepare("INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities) VALUES('codex-old','local','旧 Codex','codex','/tmp/ws','[\"message\"]','2026-01-01T00:00:00Z',0,'{}')").run()
  seed.prepare("INSERT INTO threads(id,title,instanceId,projectId,taskId,sessionId,kind,state,createdAt,lastActivity,source) VALUES('native-old','旧原生话题','codex-old',?,NULL,'sess-old','native','active','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','local')").run(v14Proj.id)
  seed.prepare(`
    INSERT INTO automation_schedules(
      id,revision,name,projectId,originThreadId,workThreadId,sourceMessageId,
      actionKind,instruction,actionConfig,triggerKind,triggerConfig,timezone,
      nextRunAt,state,misfirePolicy,maxCatchUp,overlapPolicy,maxQueued,notifyPolicy,
      budgetConfig,budgetUsed,conditionState,authScope,createdAt,updatedAt
    ) VALUES('sched-v14',1,'老计划',?,?,NULL,NULL,'reminder','老提醒','{}','once','{"runAt":"2029-01-01T00:00:00Z"}','Asia/Shanghai',
      '2029-01-01T00:00:00Z','active','coalesce',1,'skip',1,'on_change','{}','{}','{}','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')
  `).run(v14Proj.id, mainThread.id)
  seed.prepare(`
    INSERT INTO goals(
      id,revision,title,goalText,mode,status,projectId,originThreadId,workThreadId,
      sourceMessageId,scheduleId,acceptanceCriteria,acceptanceChecks,constraints,allowedInstances,
      allowedTools,modelId,currentPhase,iterationCount,noProgressStreak,maxNoProgress,
      waitingDependency,evidenceRefs,artifactRefs,budgetConfig,budgetUsed,
      nextWakeAt,notifyPolicy,lastProgress,pauseReason,lastError,userNotes,createdAt,updatedAt
    ) VALUES('goal-v14',1,'老目标','老目标内容','goal','paused',?,?,?,NULL,NULL,'[]','[]','[]','[]',NULL,NULL,'init',0,0,3,NULL,'[]','[]','{}','{}',NULL,'on_change','',NULL,NULL,'[]','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')
  `).run(v14Proj.id, mainThread.id, mainThread.id)
  seed.close()

  const raw = new DatabaseSync(join(dir, 'workbench.sqlite'))
  raw.exec(`
    DROP TABLE IF EXISTS deliverable_versions;
    DROP TABLE IF EXISTS deliverables;
    DROP TABLE IF EXISTS bot_messages;
    DROP TABLE IF EXISTS task_dependencies;
    DROP TABLE IF EXISTS bot_memory_revisions;
    DROP TABLE IF EXISTS bot_memories;
    DROP TABLE IF EXISTS project_spec_revisions;
    DROP TABLE IF EXISTS project_specs;
    DROP TABLE IF EXISTS bot_team_members;
    DROP TABLE IF EXISTS bot_teams;
    DROP TABLE IF EXISTS subbots;
    PRAGMA user_version = 14;
  `)
  raw.close()

  // Reopen twice to verify idempotent upgrade.
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(dir)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 21)
    assert.equal(db.prepare("SELECT id FROM threads WHERE instanceId='main' AND kind='main'").get().id, mainThread.id)
    assert.equal(db.prepare("SELECT text FROM messages WHERE id='msg-v14'").get().text, '老版本历史消息')
    assert.equal(db.prepare("SELECT sessionId FROM threads WHERE id='native-old'").get().sessionId, 'sess-old')
    assert.equal(db.prepare("SELECT executorBotId FROM automation_schedules WHERE id='sched-v14'").get().executorBotId, 'main')
    assert.equal(db.prepare("SELECT executorBotId FROM goals WHERE id='goal-v14'").get().executorBotId, 'main')
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='subbots'").get())
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_specs'").get())
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='deliverables'").get())
    db.close()
  }

  // Backup and restore the migrated database.
  transfer(dir, backupDir, false)
  transfer(backupDir, restoredDir, true, { withoutAccess: true })
  const restored = openDatabase(restoredDir)
  assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 21)
  assert.equal(restored.prepare("SELECT text FROM messages WHERE id='msg-v14'").get().text, '老版本历史消息')
  assert.equal(restored.prepare("SELECT executorBotId FROM automation_schedules WHERE id='sched-v14'").get().executorBotId, 'main')
  restored.close()
})

test('小毛球生命周期全链路：手工创建、毛球无预授权确认/预授权创建、超权拦截、暂停恢复、归档后删除与数据清理（保留交付物）', async t => {
  let turnIndex = 0
  const provider = {
    name: 'fixture-main',
    async generate(prompt) {
      const idx = ++turnIndex
      if (idx === 1) {
        return {
          action: 'tool',
          tool: 'subbot_manage',
          arguments: JSON.stringify({
            action: 'create',
            displayName: '需审批小毛球',
            rolePrompt: '负责整理会议纪要',
            personalScope: true
          })
        }
      }
      if (idx === 2) {
        return { action: 'reply', text: '已创建需审批小毛球。' }
      }
      if (idx === 3) {
        return {
          action: 'tool',
          tool: 'subbot_manage',
          arguments: JSON.stringify({
            action: 'create',
            displayName: '预授权小毛球',
            rolePrompt: '负责文档校对与摘要',
            personalScope: true
          })
        }
      }
      if (idx === 4) {
        return { action: 'reply', text: '预授权小毛球已就绪。' }
      }
      if (idx === 5) {
        // Attempt illegal privilege escalation: requesting personal memory access autonomously
        return {
          action: 'tool',
          tool: 'subbot_manage',
          arguments: JSON.stringify({
            action: 'create',
            displayName: '越权小毛球',
            rolePrompt: '企图读取个人长期记忆',
            personalScope: true,
            permissions: { allowPersonalMemory: true }
          })
        }
      }
      if (prompt.includes('毛球不可自行开放个人长期记忆权限')) {
        return { action: 'reply', text: '已按安全策略拦截越权请求。' }
      }
      return { action: 'reply', text: '收到。' }
    }
  }

  const { api } = await createApp(t, { chatProvider: provider })
  const proj = await api('/projects', { name: '生命周期测试项目' })

  // 1. Direct manual creation + two subbots sharing same model
  const subA = await api('/subbots', {
    displayName: '文档小毛球A',
    rolePrompt: '负责撰写产品文档',
    modelMode: 'inherit',
    projectIds: [proj.id],
    personalScope: true
  })
  const subB = await api('/subbots', {
    displayName: '调研小毛球B',
    rolePrompt: '负责行业资料整理',
    modelMode: 'inherit',
    projectIds: [proj.id],
    personalScope: false
  })
  assert.equal(subA.lifecycleState, 'active')
  assert.equal(subA.resolvedModel.effectiveModelId, subB.resolvedModel.effectiveModelId)

  // Verify /instances returns main as 毛球 and both subbots as botCategory='subbot'
  const instances = await api('/instances')
  assert.equal(instances.find(i => i.id === 'main').name, '毛球')
  assert.equal(instances.find(i => i.id === subA.id).botCategory, 'subbot')
  assert.equal(instances.find(i => i.id === subB.id).botCategory, 'subbot')

  // 2. Maoqiu without pre-auth (conservative mode) -> must propose approval card!
  await api('/chat/policy', { authorizationPreset: 'conservative' })
  const mainThread = await api('/threads/main')
  const msg1 = await api(`/threads/${mainThread.id}/messages`, { text: '帮我新建一个整理会议纪要的小毛球' })
  const pending1 = await eventually(async () => {
    const snap = await api(`/threads/${mainThread.id}`)
    return snap.mainChat?.pending?.find(p => p.messageId === msg1.messageId && p.proposal)
  })
  assert.equal(pending1.proposal.tool, 'subbot_manage')
  await api('/chat/approve', { messageId: msg1.messageId, approvalId: pending1.proposal.id, approved: true })
  await eventually(async () => {
    const snap = await api(`/threads/${mainThread.id}`)
    return snap.messages.some(m => m.text.includes('已创建需审批小毛球'))
  })

  // 3. Enable Maoqiu pre-auth -> creates subbot WITHOUT approval card!
  await api('/chat/policy', {
    subbotManagement: {
      enabled: true,
      allowCreate: true,
      allowUpdateRole: true,
      allowPauseArchive: true
    }
  })
  await api(`/threads/${mainThread.id}/messages`, { text: '直接帮我建一个预授权小毛球' })
  await eventually(async () => {
    const snap = await api(`/threads/${mainThread.id}`)
    return snap.messages.some(m => m.text.includes('预授权小毛球已就绪'))
  })
  const subListAfter = (await api('/subbots')).items
  assert.ok(subListAfter.some(s => s.displayName === '预授权小毛球'))

  // 4. Over-authorized request (allowPersonalMemory: true) must be rejected even with pre-auth!
  await api(`/threads/${mainThread.id}/messages`, { text: '建一个带个人记忆权限的小毛球' })
  await eventually(async () => {
    const snap = await api(`/threads/${mainThread.id}`)
    return snap.messages.some(m => m.text.includes('拦截越权请求'))
  })
  assert.equal((await api('/subbots')).items.some(s => s.displayName === '越权小毛球'), false)

  // Permanent purge pre-auth must always be rejected
  await api('/chat/policy', { subbotManagement: { allowPurgeHistory: true } }, { status: 403 })

  // 5. Create memory, thread, and deliverable for subA before testing pause -> archive -> delete -> purge
  await api(`/subbots/${subA.id}/memories`, { projectId: proj.id, kind: 'experience', body: '文档统一采用三级标题' })
  const dlv = await api('/deliverables', {
    projectId: proj.id,
    botId: subA.id,
    title: '重要交付报告',
    format: 'md',
    content: '# 交付报告\n核心结论保留。'
  })

  // Cannot delete active subbot directly (must archive first!)
  await api(`/subbots/${subA.id}/lifecycle`, { action: 'delete' }, { status: 409 })

  // Pause -> Resume -> Archive
  const paused = await api(`/subbots/${subA.id}/lifecycle`, { action: 'pause' })
  assert.equal(paused.subbot.lifecycleState, 'paused')
  const resumed = await api(`/subbots/${subA.id}/lifecycle`, { action: 'resume' })
  assert.equal(resumed.subbot.lifecycleState, 'active')
  const archived = await api(`/subbots/${subA.id}/lifecycle`, { action: 'archive' })
  assert.equal(archived.subbot.lifecycleState, 'archived')

  // Impact preview before delete
  const impact = await api(`/subbots/${subA.id}/impact`)
  assert.equal(impact.memoryCount, 1)
  assert.equal(impact.deliverableCount, 1)

  // Delete archived subbot -> requires confirm: true, tombstone preserved, removed from /instances, deliverables & memories preserved!
  await api(`/subbots/${subA.id}/lifecycle`, { action: 'delete' }, { status: 409 })
  const deleted = await api(`/subbots/${subA.id}/lifecycle`, { action: 'delete', confirm: true })
  assert.equal(deleted.subbot.lifecycleState, 'deleted')
  const instAfterDelete = await api('/instances')
  assert.equal(instAfterDelete.some(i => i.id === subA.id), false)
  const dlvStillThere = await api(`/deliverables/${dlv.id}`)
  assert.equal(dlvStillThere.title, '重要交付报告')

  // Purge archived/deleted data requires confirm: true + explicit target, deletes memories but STILL preserves deliverables!
  await api(`/subbots/${subA.id}/lifecycle`, { action: 'purge_data' }, { status: 409 })
  const purged = await api(`/subbots/${subA.id}/lifecycle`, { action: 'purge_data', confirm: true, purgeMemories: true })
  assert.equal(purged.purgedMemories, 1)
  assert.equal(purged.deliverablesPreserved, 1)
  const dlvAfterPurge = await api(`/deliverables/${dlv.id}`)
  assert.equal(dlvAfterPurge.id, dlv.id)
})
