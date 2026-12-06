import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { isPausableGoalStatus, isStoppableGoalStatus } from '../server/goals/index.ts'
import { enqueueInboxEvent, claimPendingInboxEvents } from '../server/automation/event-inbox.ts'
import { indexMessage } from '../server/context/index-store.ts'
import { setTaskDependencies } from '../server/subbots/teams.ts'
import { message } from '../server/tasks/index.ts'
import { one, transaction } from '../server/db/primitives.ts'

async function withServer(run) {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-arch-boundary-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  try {
    await once(app.server, 'listening')
    const base = `http://127.0.0.1:${app.server.address().port}`
    const api = async (path, body, method = body ? 'POST' : 'GET') => {
      const res = await fetch(base + '/api/v1' + path, {
        method,
        headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
      })
      const data = await res.json()
      return { status: res.status, ok: res.ok, data }
    }
    await run({ app, dir, base, api })
  } finally {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('GoalStatus authoritative helpers cover real active and stoppable states', () => {
  for (const s of ['ready', 'running', 'waiting_dependency', 'waiting_schedule', 'waiting_approval']) {
    assert.equal(isPausableGoalStatus(s), true, `expected ${s} to be pausable`)
    assert.equal(isStoppableGoalStatus(s), true, `expected ${s} to be stoppable`)
  }
  for (const s of ['completed', 'failed', 'cancelled']) {
    assert.equal(isPausableGoalStatus(s), false)
    assert.equal(isStoppableGoalStatus(s), false)
  }
  assert.equal(isPausableGoalStatus('active'), false)
  assert.equal(isStoppableGoalStatus('paused'), true)
  assert.equal(isStoppableGoalStatus('blocked'), true)
})

test('Workboard pause/cancel propagates to bound Goal in waiting_schedule/ready states', async () => {
  await withServer(async ({ app, api }) => {
    // Enable workboard plugin feature via catalog stage + activate
    const catalog = await api('/chat/plugins/catalog')
    const wbPkg = catalog.data.packages.find(p => p.id === 'workboard')
    assert.ok(wbPkg, 'workboard package must exist in catalog')
    assert.equal((await api('/chat/plugins/catalog', {
      action: 'stage', ids: ['workboard'], expectedDigests: { workboard: wbPkg.digest }
    })).ok, true)
    assert.equal((await api('/chat/plugins', {
      action: 'activate', id: 'workboard', digest: wbPkg.digest, trustCode: false, allowNetwork: false
    })).ok, true)

    const main = (await api('/threads/main')).data
    const goalRes = await api('/goals', {
      title: '边界测试持续目标',
      goalText: '验证任务板暂停与取消正确同步目标状态',
      mode: 'goal',
      originThreadId: main.id
    })
    assert.equal(goalRes.ok, true)
    const goalId = goalRes.data.id

    // Place goal into waiting_schedule (a real authoritative GoalStatus)
    app.db.prepare("UPDATE goals SET status='waiting_schedule' WHERE id=?").run(goalId)

    const created = await api('/workboard', {
      action: 'create',
      threadId: main.id,
      goalId,
      details: { title: '绑定目标的计划', kind: 'task', objective: '验证状态同步' }
    })
    assert.equal(created.ok, true, JSON.stringify(created.data))
    const itemId = created.data.id

    const paused = await api('/workboard', {
      action: 'pause',
      threadId: main.id,
      id: itemId,
      expectedRevision: created.data.revision
    })
    assert.equal(paused.ok, true, JSON.stringify(paused.data))
    assert.equal(one(app.db, 'SELECT status FROM goals WHERE id=?', goalId)?.status, 'paused')

    const resumed = await api('/workboard', {
      action: 'resume',
      threadId: main.id,
      id: itemId,
      expectedRevision: paused.data.revision
    })
    assert.equal(resumed.ok, true)
    assert.notEqual(one(app.db, 'SELECT status FROM goals WHERE id=?', goalId)?.status, 'paused')

    const cancelled = await api('/workboard', {
      action: 'cancel',
      threadId: main.id,
      id: itemId,
      expectedRevision: resumed.data.revision
    })
    assert.equal(cancelled.ok, true)
    assert.equal(one(app.db, 'SELECT status FROM goals WHERE id=?', goalId)?.status, 'cancelled')
  })
})

test('Subbot pause settles queued occurrences/iterations and releases claimed inbox events; archive blocks dependents; purge_data cleans history_fts', async () => {
  await withServer(async ({ app, api }) => {
    const project = (await api('/projects', { name: '边界治理项目' })).data
    const main = (await api('/threads/main')).data
    const subA = (await api('/subbots', {
      displayName: '子球A',
      rolePrompt: '上游执行者',
      lifecyclePolicy: 'persistent',
      modelMode: 'inherit',
      personalScope: true,
      projectIds: [project.id]
    })).data
    const subB = (await api('/subbots', {
      displayName: '子球B',
      rolePrompt: '下游执行者',
      lifecyclePolicy: 'persistent',
      modelMode: 'inherit',
      personalScope: true,
      projectIds: [project.id]
    })).data

    // Create a goal for subA with a queued iteration claiming an inbox event
    const goal = (await api('/goals', {
      title: '子球A持续目标',
      goalText: '测试暂停清理',
      mode: 'watch',
      originThreadId: main.id,
      projectId: project.id,
      executorBotId: subA.id
    })).data
    const ev = enqueueInboxEvent(app.db, {
      scopeKind: 'goal', scopeId: goal.id, source: 'host', eventType: 'test.ev', eventId: 'ev-1', payload: {}
    })
    assert.ok(ev.record?.id)
    const iterId = 'iter-test-unstarted'
    app.db.prepare(`
      INSERT INTO goal_iterations(id,goalId,goalRevision,iterationNumber,triggerKind,triggerKey,status,contextEpoch,createdAt)
      VALUES(?,?,1,1,'manual','manual:test-unstarted','queued',1,?)
    `).run(iterId, goal.id, new Date().toISOString())
    const claimed = claimPendingInboxEvents(app.db, 'goal', goal.id, iterId, 10)
    assert.equal(claimed.length, 1)

    // Pause subA -> goal paused, unstarted iteration cancelled, claimed inbox event released back to pending
    const paused = await api(`/subbots/${subA.id}/lifecycle`, { action: 'pause', expectedRevision: subA.revision })
    assert.equal(paused.ok, true)
    assert.equal(one(app.db, 'SELECT status FROM goals WHERE id=?', goal.id)?.status, 'paused')
    assert.equal(one(app.db, 'SELECT status FROM goal_iterations WHERE id=?', iterId)?.status, 'cancelled')
    assert.equal(one(app.db, 'SELECT status FROM automation_event_inbox WHERE id=?', ev.record.id)?.status, 'pending')

    // Create upstream task on subA and dependent task on subB, then archive subA
    const resumeA = await api(`/subbots/${subA.id}/lifecycle`, { action: 'resume', expectedRevision: paused.data.subbot.revision })
    assert.equal(resumeA.ok, true)
    const tA = (await api('/tasks', { originThreadId: main.id, instanceId: subA.id, projectId: project.id, goal: '上游任务' })).data
    const tB = (await api('/tasks', { originThreadId: main.id, instanceId: subB.id, projectId: project.id, goal: '下游依赖任务' })).data
    transaction(app.db, () => {
      setTaskDependencies(app.db, tB.taskId, [tA.taskId])
    })
    assert.equal(one(app.db, 'SELECT status FROM tasks WHERE id=?', tB.taskId)?.status, 'waiting_dependency')

    // Add a message in subA thread and index it into history_fts
    let msgId
    transaction(app.db, () => {
      msgId = message(app.db, tA.workThreadId, 'user', 'message', '独特检索词-边界清理测试-9981')
      indexMessage(app.db, msgId)
    })
    const hasFts = Boolean(one(app.db, "SELECT 1 FROM sqlite_schema WHERE name='history_fts'"))
    if (hasFts) {
      const beforeHits = app.db.prepare("SELECT count(*) AS n FROM history_fts WHERE history_fts MATCH '9981'").get()
      assert.ok(Number(beforeHits.n) >= 1, 'indexed message must exist in history_fts before purge')
    }

    const archived = await api(`/subbots/${subA.id}/lifecycle`, { action: 'archive', expectedRevision: resumeA.data.subbot.revision })
    assert.equal(archived.ok, true)
    assert.equal(one(app.db, 'SELECT status FROM tasks WHERE id=?', tA.taskId)?.status, 'cancelled')
    assert.equal(one(app.db, 'SELECT status FROM tasks WHERE id=?', tB.taskId)?.status, 'blocked')

    // Purge subA data -> history_fts must have zero orphaned hits
    const purged = await api(`/subbots/${subA.id}/lifecycle`, {
      action: 'purge_data', confirm: true, purgeThreads: true, expectedRevision: archived.data.subbot.revision
    })
    assert.equal(purged.ok, true, JSON.stringify(purged.data))
    if (hasFts) {
      const afterHits = app.db.prepare("SELECT count(*) AS n FROM history_fts WHERE history_fts MATCH '9981'").get()
      assert.equal(Number(afterHits.n), 0, 'purged subbot thread must leave zero orphaned rows in history_fts')
    }
  })
})

test('/compact rejects deleted threads with 410 instead of bypassing lifecycle checks', async () => {
  await withServer(async ({ api }) => {
    const side = (await api('/threads', { title: '即将删除的侧聊' })).data
    assert.equal((await api(`/threads/${side.id}/lifecycle`, { action: 'delete' })).ok, true)
    const compactRes = await api(`/threads/${side.id}/messages`, { text: '/compact' })
    assert.equal(compactRes.status, 410)
  })
})
