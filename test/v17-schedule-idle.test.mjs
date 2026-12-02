import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { classifyScheduleChange, createSchedule, updateSchedule } from '../server/automation/index.ts'
import { createGoal, goalWorker } from '../server/goals/index.ts'
import { toolCall } from '../server/chat/tools.ts'
import { saveChatPolicy } from '../server/chat/tools/shared.ts'
import { archiveCompletedEphemeralSubbots } from '../server/subbots/index.ts'

async function startTempServer(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-sched-'))
  const app = startServer({ port: 0, dataDir, ...options })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const baseUrl = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const api = async (path, body, method = body ? 'POST' : 'GET', expectedStatus = 200) => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify({ requestId: crypto.randomUUID(), ...body }) : undefined
    })
    const json = await res.json()
    if (expectedStatus !== null) assert.equal(res.status, expectedStatus, `${method} ${path}: ${JSON.stringify(json)}`)
    return { status: res.status, body: json }
  }
  return { app, dataDir, baseUrl, api }
}

test('Stage 5: 计划批准记录溯源、伪造 sourceMessageId 拦截、缩权/改名免重批与扩权必重批及到期自停', async t => {
  let fakeNow = Date.parse('2026-12-02T00:00:00.000Z')
  const { app, dataDir, api } = await startTempServer(t, { clock: () => fakeNow })
  const { body: thread } = await api('/threads', { title: '计划批准测试' })

  // 1) 伪造不存在的 sourceMessageId 必须被 403 拦截
  assert.throws(
    () => createSchedule(app.db, dataDir, {
      name: '伪造来源计划', originThreadId: thread.id, sourceMessageId: 'fake-msg-id',
      actionKind: 'reminder', instruction: '提醒', triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 }
    }),
    err => err.status === 403
  )

  // 2) 用户直接创建的计划具有 approvalOrigin='user_direct' 和 authVersion=1
  const expiresAt = new Date(fakeNow + 120_000).toISOString()
  const sched = createSchedule(app.db, dataDir, {
    name: '例行巡检', originThreadId: thread.id,
    actionKind: 'agent_turn', instruction: '巡检状态',
    triggerKind: 'interval', triggerConfig: { intervalMs: 60_000 },
    budgetConfig: { maxModelCallsTotal: 100, maxDurationMs: 600_000 },
    expiresAt
  }, { nowMs: fakeNow })
  assert.equal(sched.authScope.approvalOrigin, 'user_direct')
  assert.equal(sched.authScope.authVersion, 1)

  // 3) 开启 routineRouting/routineWrites 后：改名/降频/降预算不视为扩权（免确认）；开启 allowDelegate 或提预算视为扩权（需确认）
  saveChatPolicy(dataDir, { routineRouting: true, routineWrites: true })
  const core = {
    db: app.db, dir: dataDir, thread, current: { id: 'u1', text: '修改计划' },
    actor: 'user', allowedInstances: [], materials: [], attachmentIds: [], signal: new AbortController().signal
  }
  const renameCall = toolCall(core, 'automation_manage', JSON.stringify({
    action: 'update', id: sched.id, name: '例行巡检-降频', triggerKind: 'interval', triggerConfig: { intervalMs: 120_000 }
  }))
  assert.equal(renameCall.confirm, false, 'cosmetic rename + lower frequency should not require confirmation')

  const expandCall = toolCall(core, 'automation_manage', JSON.stringify({
    action: 'update', id: sched.id, allowDelegate: true
  }))
  assert.equal(expandCall.confirm, true, 'expanding allowDelegate must require confirmation')

  const createReminderCall = toolCall(core, 'automation_manage', JSON.stringify({
    action: 'create', name: '纯提醒', actionKind: 'reminder', instruction: '站起来走走',
    triggerKind: 'interval', triggerConfig: { intervalMs: 3600_000 }
  }))
  assert.equal(createReminderCall.confirm, false, 'pure reminder create is exempt under routineWrites')

  // 4) 扩权更新会递增 authVersion 并记录 lastChangeKind='expanded'
  const updated = updateSchedule(app.db, sched.id, { allowDelegate: true, budgetConfig: { maxModelCallsTotal: 300 } }, { nowMs: fakeNow + 1000, dir: dataDir })
  assert.equal(updated.authScope.authVersion, 2)
  assert.equal(updated.authScope.lastChangeKind, 'expanded')
  assert.ok(updated.authScope.lastChangeReasons.length >= 2)

  // 5) 计划授权到期后自动暂停，不静默运行
  fakeNow += 200_000
  await app.tickAutomation()
  const afterExpire = app.db.prepare('SELECT state, lastError FROM automation_schedules WHERE id=?').get(sched.id)
  assert.equal(afterExpire.state, 'paused')
  assert.match(String(afterExpire.lastError), /计划授权已到期/)

  // 6) 兼容旧记录：缺少 approvalOrigin 时自动标记 legacy，不凭空补造
  app.db.prepare("UPDATE automation_schedules SET authScope=? WHERE id=?").run(
    JSON.stringify({ actor: 'user', grantedAt: '2026-01-01T00:00:00.000Z', projectId: null }),
    sched.id
  )
  const { body: legacyView } = await api(`/automations/schedules/${sched.id}`)
  assert.equal(legacyView.authScope.approvalOrigin, 'legacy')
  assert.equal(classifyScheduleChange(updated, {
    actionKind: updated.actionKind, triggerKind: updated.triggerKind, triggerConfig: updated.triggerConfig,
    executorBotId: updated.executorBotId, budgetConfig: updated.budgetConfig, authScope: updated.authScope
  }).expanded, false)
})

test('Stage 5: 持续目标等待依赖超 maxWaitMs 自动暂停，常驻 Bot 保持身份，临时 Bot 有未完义务不误归档', async t => {
  let fakeNow = Date.parse('2026-12-02T00:00:00.000Z')
  const { app, dataDir, api } = await startTempServer(t, { clock: () => fakeNow })
  const { body: project } = await api('/projects', { name: '空闲自停测试' })
  const { body: origin } = await api('/threads', { projectId: project.id, title: '主聊' })

  const goal = createGoal(app.db, dataDir, {
    title: '长等待测试目标',
    goalText: '等待外部依赖后继续',
    originThreadId: origin.id,
    projectId: project.id,
    budgetConfig: { maxWaitMs: 60_000 }
  }, { nowMs: fakeNow })

  // 置为 waiting_dependency（模拟卡在长期未响应依赖）
  app.db.prepare("UPDATE goals SET status='waiting_dependency', waitingDependency=? WHERE id=?").run(
    JSON.stringify({ kind: 'event', reason: '等待外部审批', since: new Date(fakeNow).toISOString() }),
    goal.id
  )
  const worker = goalWorker(app.db, dataDir, { clock: () => fakeNow })

  // 30 秒内正常等待，不提前暂停
  fakeNow += 30_000
  worker.tick()
  assert.equal(app.db.prepare('SELECT status FROM goals WHERE id=?').get(goal.id).status, 'waiting_dependency')

  // 超过 60 秒 maxWaitMs 后自动暂停并通知
  fakeNow += 40_000
  worker.tick()
  const pausedGoal = app.db.prepare('SELECT status, pauseReason FROM goals WHERE id=?').get(goal.id)
  assert.equal(pausedGoal.status, 'paused')
  assert.match(String(pausedGoal.pauseReason), /自动暂停/)

  // 常驻 Bot 保持身份且不被自动归档，临时 Bot 无完成任务时也不误归档
  const { body: resident } = await api('/subbots', {
    displayName: '常驻Bot', lifecyclePolicy: 'persistent', personalScope: false, projectIds: [project.id]
  })
  const { body: tempBot } = await api('/subbots', {
    displayName: '临时Bot', lifecyclePolicy: 'ephemeral', personalScope: false, projectIds: [project.id]
  })
  const archived = archiveCompletedEphemeralSubbots(app.db, dataDir)
  assert.equal(archived.includes(resident.id), false)
  assert.equal(archived.includes(tempBot.id), false)
  assert.equal(app.db.prepare('SELECT lifecycleState FROM subbots WHERE id=?').get(resident.id).lifecycleState, 'active')
})
