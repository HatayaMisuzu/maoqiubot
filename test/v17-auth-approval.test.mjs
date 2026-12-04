import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { expireApprovals } from '../server/chat/approval.ts'

async function startTempServer(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-auth-'))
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

async function waitForJob(db, messageId, states, timeoutMs = 6000) {
  const set = new Set(Array.isArray(states) ? states : [states])
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const row = db.prepare('SELECT status, operation, checkpoint FROM chat_jobs WHERE messageId=?').get(messageId)
    if (row && set.has(row.status)) return row
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error(`Timed out waiting for job ${messageId} -> ${[...set].join(',')}`)
}

test('Stage 2: 项目内自主协作预设实现建Bot/写规范/建笔记/归档零弹窗，越界项目与删除操作仍拦截', async t => {
  let step = 0
  let createdSubId = ''
  const { app, api } = await startTempServer(t, {
    chatProvider: {
      name: 'mock-collab',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
        const req = String(ctx.currentUserRequest ?? '')
        if (req === '项目内全流程') {
          const results = ctx.toolResults ?? []
          if (results.length === 0) {
            return {
              action: 'tool', tool: 'subbot_manage',
              arguments: JSON.stringify({ action: 'create', displayName: '项目助手', rolePrompt: '处理资料' })
            }
          }
          if (results.length === 1) {
            createdSubId = results[0]?.result?.id ?? ''
            return {
              action: 'tool', tool: 'project_spec_manage',
              arguments: JSON.stringify({ action: 'create', category: 'requirement', title: '交付标准', body: '输出清晰中文结论' })
            }
          }
          if (results.length === 2) {
            return {
              action: 'tool', tool: 'home_record_save',
              arguments: JSON.stringify({ type: 'note', body: '已建立项目规范与小毛球' })
            }
          }
          if (results.length === 3) {
            return {
              action: 'tool', tool: 'subbot_manage',
              arguments: JSON.stringify({ action: 'archive', id: createdSubId })
            }
          }
          return { action: 'reply', text: '全流程无弹窗完成' }
        }
        if (req === '跨项目越界建Bot') {
          if ((ctx.toolResults ?? []).length === 0) {
            return {
              action: 'tool', tool: 'subbot_manage',
              arguments: JSON.stringify({ action: 'create', displayName: '越界助手', rolePrompt: '越界' })
            }
          }
          return { action: 'reply', text: `结果：${JSON.stringify(ctx.toolResults[0])}` }
        }
        if (req === '删除待办') {
          if ((ctx.toolResults ?? []).length === 0) {
            return { action: 'tool', tool: 'utility_daily', arguments: JSON.stringify({ action: 'delete', id: 'nonexistent' }) }
          }
          return { action: 'reply', text: 'done' }
        }
        step++
        return { action: 'reply', text: `ok ${step}` }
      }
    }
  })

  const { body: projA } = await api('/projects', { name: '获准项目A' })
  const { body: projB } = await api('/projects', { name: '未获准项目B' })

  // 所有者显式应用项目内自主协作预设（限定在 projA）
  const { body: policy } = await api('/chat/policy', {
    authorizationPreset: 'project_autonomous',
    subbotManagement: { allowedProjectIds: [projA.id] }
  })
  assert.equal(policy.routineRouting, true)
  assert.equal(policy.routineWrites, true)
  assert.equal(policy.subbotManagement.enabled, true)
  assert.equal(policy.subbotManagement.allowCreate, true)
  assert.equal(policy.subbotManagement.allowDeleteArchived, false)

  // 1) 项目 A 内完整流程：创建小毛球 -> 建权威规范 -> 写笔记 -> 归档，确认次数 = 0
  const { body: threadA } = await api('/threads', { projectId: projA.id, title: '项目A主聊' })
  const { body: sentA } = await api(`/threads/${threadA.id}/messages`, { text: '项目内全流程' })
  const jobA = await waitForJob(app.db, sentA.messageId, ['done', 'awaiting_approval', 'failed'])
  assert.equal(jobA.status, 'done', 'same-project autonomous flow should complete with zero approvals')
  assert.ok(createdSubId)

  // 2) 项目 B 不在 allowedProjectIds：省略 projectIds 时也必须按当前项目拦截 (403)，不能静默绕过
  const { body: threadB } = await api('/threads', { projectId: projB.id, title: '项目B主聊' })
  const { body: sentB } = await api(`/threads/${threadB.id}/messages`, { text: '跨项目越界建Bot' })
  const jobB = await waitForJob(app.db, sentB.messageId, ['done', 'awaiting_approval', 'failed'])
  assert.equal(jobB.status, 'done')
  const toolFail = app.db.prepare("SELECT data FROM messages WHERE threadId=? AND kind='tool' AND json_extract(data,'$.ok')=0").get(threadB.id)
  assert.ok(toolFail, 'cross-project create should be blocked with failed tool receipt')
  assert.match(String(toolFail.data), /不在毛球预授权的项目范围内/)

  // 3) 即使开启自主预设，删除操作仍需人工确认
  const { body: sentDel } = await api(`/threads/${threadA.id}/messages`, { text: '删除待办' })
  const jobDel = await waitForJob(app.db, sentDel.messageId, 'awaiting_approval')
  assert.equal(jobDel.status, 'awaiting_approval')
  const { body: threadState } = await api(`/threads/${threadA.id}`)
  const proposal = threadState.mainChat.pending.find(p => p.messageId === sentDel.messageId)?.proposal
  assert.equal(proposal.riskLevel, 'high')
  assert.equal(proposal.allowTurnScope, false)

  // 4) 一键撤销恢复保守模式
  const { body: revoked } = await api('/chat/policy', { authorizationPreset: 'conservative' })
  assert.equal(revoked.routineRouting, false)
  assert.equal(revoked.routineWrites, false)
  assert.equal(revoked.subbotManagement.enabled, false)
})

test('Stage 2: 审批过期不丢失进度与检查点、绝不自动通过、支持显式刷新确认与同轮同类合并授权', async t => {
  let calcCalls = 0
  const { app, api } = await startTempServer(t, {
    chatProvider: {
      name: 'mock-approval-expiry',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
        const results = ctx.toolResults ?? []
        if (ctx.currentUserRequest === '先算再建两个待办') {
          if (results.length === 0) {
            calcCalls++
            return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: '6*7' }) }
          }
          if (results.length === 1) {
            return { action: 'tool', tool: 'utility_daily', arguments: JSON.stringify({ action: 'create', kind: 'todo', body: '待办一' }) }
          }
          if (results.length === 2) {
            return { action: 'tool', tool: 'utility_daily', arguments: JSON.stringify({ action: 'create', kind: 'todo', body: '待办二' }) }
          }
          return { action: 'reply', text: '两个待办都已建立' }
        }
        return { action: 'reply', text: 'ok' }
      }
    }
  })

  await api('/chat/policy', { authorizationPreset: 'conservative' })
  const { body: thread } = await api('/threads', { title: '审批过期恢复测试' })
  const { body: sent } = await api(`/threads/${thread.id}/messages`, { text: '先算再建两个待办' })
  const paused = await waitForJob(app.db, sent.messageId, 'awaiting_approval')
  assert.equal(calcCalls, 1)

  // 模拟审批过期并运行 expireApprovals 两次（只通知一次，且保持 awaiting_approval 与 checkpoint）
  const op = JSON.parse(paused.operation)
  op.expires = Date.now() - 1000
  app.db.prepare('UPDATE chat_jobs SET operation=? WHERE messageId=?').run(JSON.stringify(op), sent.messageId)
  expireApprovals(app.db)
  expireApprovals(app.db)

  const afterExpire = app.db.prepare('SELECT status, operation, checkpoint FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(afterExpire.status, 'awaiting_approval', 'expiry must preserve awaiting_approval instead of cancelling turn')
  assert.equal(JSON.parse(afterExpire.checkpoint).steps, 1, 'completed step checkpoint must be preserved')
  const expireNotices = app.db.prepare("SELECT id FROM messages WHERE threadId=? AND json_extract(data,'$.approvalExpired')=1").all(thread.id)
  assert.equal(expireNotices.length, 1, 'expiry notification must be sent only once')

  // 不带 refresh: true 的普通批准必须被 409 拒绝（不得自动放行过期审批）
  await api('/chat/approve', { messageId: sent.messageId, approvalId: op.id, approved: true }, 'POST', 409)

  // 带 refresh: true + scope: 'turn_tool_scope' 显式重新核对确认 -> 从检查点继续，不重放 utility_calculate，且第二个同类待办不再重复弹窗
  await api('/chat/approve', {
    messageId: sent.messageId, approvalId: op.id, approved: true, refresh: true, scope: 'turn_tool_scope'
  })
  const finished = await waitForJob(app.db, sent.messageId, 'done')
  assert.equal(finished.status, 'done')
  assert.equal(calcCalls, 1, 'completed calculation must not be replayed on resume')
  const daily = await api(`/chat/daily?threadId=${thread.id}`)
  assert.equal(daily.body.items.length, 2)
})
