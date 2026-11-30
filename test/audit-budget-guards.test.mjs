import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { createSchedule, recordScheduleUsage } from '../server/automation/index.ts'
import { stopGoal } from '../server/goals/index.ts'

async function fixture(t, provider) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-audit-budget-'))
  const app = startServer({ port: 0, dataDir: dir, chat: true, chatProvider: provider })
  await once(app.server, 'listening')
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${app.auth.cfg.ownerToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  return { app, dir, api }
}

async function waitForGoal(f, goalId, expected, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    await f.app.tickAutomation()
    const goal = await f.api(`/goals/${goalId}`)
    if (goal.status === expected) return goal
    await delay(20)
  }
  assert.fail(`goal ${goalId} did not reach ${expected}`)
}

test('后台目标在累计调用上限前停止工具动作，并为缺失用量的实际调用记账', async t => {
  const calls = new Map()
  const provider = {
    name: 'budget guard fixture',
    async generate(prompt) {
      const context = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
      const goalId = context.currentEvent.goalId
      calls.set(goalId, (calls.get(goalId) ?? 0) + 1)
      return { action: 'tool', tool: 'utility_clock', arguments: '{}' }
    }
  }
  const f = await fixture(t, provider)
  const origin = await f.api('/threads/main')
  const goal = await f.api('/goals', {
    title: '单轮累计调用上限', goalText: '触发一次工具调用决策', originThreadId: origin.id,
    acceptanceCriteria: ['不需要完成'],
    budgetConfig: { maxTotalModelCalls: 1, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const final = await waitForGoal(f, goal.id, 'budget_paused')
  assert.equal(calls.get(goal.id), 1, 'one cumulative model call must prevent a second provider call')
  assert.equal(final.budgetUsed.modelCalls, 1)
  assert.equal(final.budgetUsed.unknownUsageCalls, 1, 'an omitted usage payload still counts as an unknown-cost call')
  assert.equal(final.budgetUsed.toolSteps, 0, 'the call limit must block the proposed tool side effect')
  assert.equal(f.app.db.prepare("SELECT COUNT(*) AS count FROM messages WHERE threadId=? AND kind='tool'").get(goal.workThreadId).count, 0)
})

test('后台目标在 wait 终态前优先写入累计预算暂停', async t => {
  let calls = 0
  const f = await fixture(t, {
    name: 'budget wait fixture',
    async generate() {
      calls++
      return { action: 'wait', text: '依赖尚未完成' }
    }
  })
  const origin = await f.api('/threads/main')
  const goal = await f.api('/goals', {
    title: 'wait预算优先级', goalText: '等待预算边界', originThreadId: origin.id,
    budgetConfig: { maxTotalModelCalls: 1, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const final = await waitForGoal(f, goal.id, 'budget_paused')
  assert.equal(calls, 1)
  assert.equal(final.budgetUsed.modelCalls, 1)
  assert.equal(final.status, 'budget_paused')
})

test('混合报告和缺失的模型用量保留未知调用计数', async t => {
  let calls = 0
  const f = await fixture(t, {
    name: 'mixed usage fixture',
    async generate() {
      calls++
      if (calls === 1) return { action: 'tool', tool: 'utility_clock', arguments: '{}' }
      if (calls === 2) return {
        action: 'tool', tool: 'utility_clock', arguments: '{}',
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
      }
      return {
        action: 'wait', text: '等待实际依赖',
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 }
      }
    }
  })
  const origin = await f.api('/threads/main')
  const goal = await f.api('/goals', {
    title: '混合模型用量', goalText: '混合有用量和缺失用量', originThreadId: origin.id,
    budgetConfig: { maxTotalModelCalls: 5, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const final = await waitForGoal(f, goal.id, 'waiting_dependency')
  assert.equal(calls, 3)
  assert.equal(final.budgetUsed.modelCalls, 3)
  assert.equal(final.budgetUsed.toolSteps, 2)
  assert.equal(final.budgetUsed.totalTokens, 26)
  assert.equal(final.budgetUsed.unknownUsageCalls, 1, 'later reported usage must not erase the first unreported call')
})

test('provider 抛错后已经发出的调用仍进入目标累计预算', async t => {
  let calls = 0
  const f = await fixture(t, {
    name: 'throwing provider fixture',
    async generate() {
      calls++
      throw Error('fixture provider failure')
    }
  })
  const origin = await f.api('/threads/main')
  const goal = await f.api('/goals', {
    title: '异常用量记账', goalText: 'provider异常也要计数', originThreadId: origin.id,
    budgetConfig: { maxTotalModelCalls: 1, maxTotalSteps: 5, maxTotalTokens: null }
  })
  const final = await waitForGoal(f, goal.id, 'budget_paused')
  assert.equal(calls, 1)
  assert.equal(final.budgetUsed.modelCalls, 1)
  assert.equal(final.budgetUsed.unknownUsageCalls, 1)
})

for (const kind of ['goal', 'schedule']) {
  test(`停止${kind}时已发出的模型用量仍入账，且保持取消状态`, async t => {
    let started, release
    const ready = new Promise(resolve => { started = resolve })
    const wait = new Promise(resolve => { release = resolve })
    const f = await fixture(t, {
      name: 'cancelled usage fixture',
      async generate() {
        started()
        await wait
        return { action: 'wait', text: 'already issued response', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
      }
    })
    const origin = await f.api('/threads/main')
    const item = kind === 'goal'
      ? await f.api('/goals', { title: 'stop usage', goalText: 'fixture', originThreadId: origin.id })
      : await f.api('/automations/schedules', {
        name: 'cancel usage', instruction: 'fixture', originThreadId: origin.id, actionKind: 'agent_turn',
        triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 60_000).toISOString() }
      })
    if (kind === 'schedule') await f.api(`/automations/schedules/${item.id}/run`, {})
    await Promise.race([ready, delay(4000).then(() => { throw Error('provider was not called') })])
    const table = kind === 'goal' ? 'goals' : 'automation_schedules'
    const stateKey = kind === 'goal' ? 'status' : 'state'
    try {
      if (kind === 'goal') stopGoal(f.app.db, item.id)
      else await f.api(`/automations/schedules/${item.id}/cancel`, {})
    } finally { release() }
    const end = Date.now() + 4000
    let saved
    do {
      saved = f.app.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(item.id)
      if (JSON.parse(saved.budgetUsed).modelCalls === 1) break
      await delay(20)
    } while (Date.now() < end)
    const used = JSON.parse(saved.budgetUsed)
    assert.equal(saved[stateKey], 'cancelled')
    assert.equal(used.modelCalls, 1)
    assert.equal(used.totalTokens, 12)
    await f.app.tickAutomation()
    assert.equal(JSON.parse(f.app.db.prepare(`SELECT budgetUsed FROM ${table} WHERE id=?`).get(item.id).budgetUsed).modelCalls, 1,
      'usage settles once and cancellation must prevent another turn')
  })
}

test('自动计划的预算累计将混合用量中的缺失调用保留下来', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-audit-schedule-budget-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const app = startServer({ port: 0, dataDir: root, chat: false })
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
  })
  const origin = app.db.prepare("SELECT * FROM threads WHERE instanceId='main' AND projectId IS NULL ORDER BY rowid LIMIT 1").get()
  const schedule = createSchedule(app.db, root, {
    name: 'usage tally', originThreadId: origin.id, actionKind: 'agent_turn', instruction: 'fixture',
    triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 60_000).toISOString() },
    budgetConfig: { maxTokensTotal: 100 }
  })
  recordScheduleUsage(app.db, schedule.id, {
    modelCalls: 1, usage: null, unknownUsageCalls: 1
  })
  recordScheduleUsage(app.db, schedule.id, {
    modelCalls: 1, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, reported: true }, unknownUsageCalls: 0
  })
  const used = JSON.parse(app.db.prepare('SELECT budgetUsed FROM automation_schedules WHERE id=?').get(schedule.id).budgetUsed)
  assert.equal(used.modelCalls, 2)
  assert.equal(used.totalTokens, 7)
  assert.equal(used.unknownUsageCalls, 1)
})
