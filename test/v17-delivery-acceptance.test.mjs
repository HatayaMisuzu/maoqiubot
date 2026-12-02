import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { evaluateSubbotTaskAcceptance } from '../server/chat/delivery.ts'

async function startTempServer(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-delivery-'))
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

async function eventually(fn, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise(r => setTimeout(r, 35))
  }
  throw new Error('Timed out waiting for condition')
}

test('Stage 3: 已客观核验真实 DOCX 后最终汇报超时，宿主生成确定性完成回执并放行下游依赖', async t => {
  let docCallCount = 0
  let downstreamStarted = false
  const { app, dataDir, api } = await startTempServer(t, {
    chatProvider: {
      name: 'mock-b09-timeout',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
        const botName = ctx.subbotIdentity?.name ?? ''
        const toolResults = ctx.toolResults ?? []

        if (botName === '文档小毛球') {
          docCallCount++
          if (toolResults.length === 0) {
            return {
              action: 'tool',
              tool: 'deliverable_create',
              arguments: JSON.stringify({
                title: '联机协作报告',
                format: 'docx',
                content: '# 第一章\n\nTEAM_DOC_LIVE\n\n# 第二章\n\n核验正文'
              })
            }
          }
          // 模拟 B09/B11：DOCX 创建并落盘核验后，最终汇报模型请求超时
          throw Object.assign(new Error('模型请求超时'), { status: 504 })
        }

        if (botName === '下游复核小毛球') {
          downstreamStarted = true
          return { action: 'reply', text: '下游任务已成功接力完成' }
        }

        return { action: 'reply', text: 'main ok' }
      }
    }
  })

  const { body: project } = await api('/projects', { name: '交付可靠性验证' })
  const { body: origin } = await api('/threads', { projectId: project.id, title: '主聊' })

  const { body: docBot } = await api('/subbots', {
    displayName: '文档小毛球',
    lifecyclePolicy: 'ephemeral',
    personalScope: false,
    projectIds: [project.id]
  })
  const { body: reviewBot } = await api('/subbots', {
    displayName: '下游复核小毛球',
    lifecyclePolicy: 'ephemeral',
    personalScope: false,
    projectIds: [project.id]
  })

  // 任务 1：生成 DOCX，无人工 doneWhen
  const { body: task1 } = await api('/tasks', {
    originThreadId: origin.id,
    instanceId: docBot.id,
    projectId: project.id,
    goal: '使用工具创建中文 DOCX《联机协作报告》交付物',
    doneWhen: [],
    coordination: 'notify'
  })

  // 任务 2：依赖任务 1
  const { body: task2 } = await api('/tasks', {
    originThreadId: origin.id,
    instanceId: reviewBot.id,
    projectId: project.id,
    goal: '在文档任务完成后汇总下游结论',
    doneWhen: [],
    dependsOnTaskIds: [task1.taskId],
    coordination: 'notify'
  })

  // 任务 1 即使最终汇报超时，也因 DOCX 真实核验通过而进入 completed，并放行任务 2 完成
  await eventually(() => {
    const t1 = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(task1.taskId)
    const t2 = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(task2.taskId)
    return t1?.status === 'completed' && t2?.status === 'completed'
  })

  assert.equal(docCallCount, 2)
  assert.equal(downstreamStarted, true)

  // 验证 DOCX 真实存在且为合法 ZIP/OOXML
  const doc = app.db.prepare("SELECT id, attachmentId, status FROM deliverables WHERE taskId=? AND format='docx'").get(task1.taskId)
  assert.equal(doc?.status, 'verified')
  assert.equal(readFileSync(join(dataDir, 'attachments', doc.attachmentId)).subarray(0, 2).toString(), 'PK')

  // 验证主聊可见宿主客观验收回执
  const hostReceipt = app.db.prepare(
    "SELECT text, data FROM messages WHERE taskId=? AND json_extract(data,'$.hostVerifiedReceipt')=1"
  ).get(task1.taskId)
  assert.ok(hostReceipt, 'deterministic host verified receipt must be recorded')
  assert.match(String(hostReceipt.text), /宿主客观验收通过/)
})

test('Stage 3 反例：未产出交付物 / 存在 doneWhen / 未恢复失败写入 / 规范过期 / 需外发时，超时绝不误判 completed', async t => {
  let scenario = 'no_file'
  const { app, dataDir, api } = await startTempServer(t, {
    chatProvider: {
      name: 'mock-b09-counterexamples',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
        const toolResults = ctx.toolResults ?? []
        if (scenario === 'no_file') {
          throw Object.assign(new Error('模型请求超时'), { status: 504 })
        }
        if (scenario === 'with_doneWhen' || scenario === 'external_publish') {
          if (toolResults.length === 0) {
            return {
              action: 'tool',
              tool: 'deliverable_create',
              arguments: JSON.stringify({ title: '反例文档', format: 'docx', content: '# 标题\n\n正文' })
            }
          }
          throw Object.assign(new Error('模型请求超时'), { status: 504 })
        }
        if (scenario === 'failed_write') {
          if (toolResults.length === 0) {
            return {
              action: 'tool',
              tool: 'local_files_write',
              arguments: JSON.stringify({ root: 0, path: 'forbidden.txt', body: 'x' })
            }
          }
          if (toolResults.length === 1) {
            return {
              action: 'tool',
              tool: 'deliverable_create',
              arguments: JSON.stringify({ title: '含失败副作用文档', format: 'docx', content: '# 标题\n\n正文' })
            }
          }
          throw Object.assign(new Error('模型请求超时'), { status: 504 })
        }
        return { action: 'reply', text: 'ok' }
      }
    }
  })

  const { body: project } = await api('/projects', { name: '反例项目' })
  const { body: origin } = await api('/threads', { projectId: project.id, title: '主聊' })
  const { body: bot } = await api('/subbots', {
    displayName: '反例小毛球',
    personalScope: false,
    projectIds: [project.id],
    permissions: {
      allowedTools: ['deliverable_create', 'deliverable_verify', 'local_files_write'],
      maxSteps: 10, maxToolCalls: 10, maxDurationMs: 30_000
    }
  })

  // 反例 1：没产出交付物就超时 -> failed
  scenario = 'no_file'
  const { body: t1 } = await api('/tasks', {
    originThreadId: origin.id, instanceId: bot.id, projectId: project.id,
    goal: '创建 DOCX 报告文件', doneWhen: []
  })
  const r1 = await eventually(() => {
    const row = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(t1.taskId)
    return row?.status === 'failed' ? row : null
  })
  assert.equal(r1.status, 'failed')

  // 反例 2：产出了已核验 DOCX 但存在人工 doneWhen -> awaiting_review（不是 completed）
  scenario = 'with_doneWhen'
  const { body: t2 } = await api('/tasks', {
    originThreadId: origin.id, instanceId: bot.id, projectId: project.id,
    goal: '创建 DOCX 报告文件', doneWhen: ['主管审阅措辞风格']
  })
  const r2 = await eventually(() => {
    const row = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(t2.taskId)
    return row?.status === 'awaiting_review' ? row : null
  })
  assert.equal(r2.status, 'awaiting_review')

  // 反例 3：产出了 DOCX 但此前写入工具失败未恢复 -> partial（不是 completed）
  scenario = 'failed_write'
  const { body: t3 } = await api('/tasks', {
    originThreadId: origin.id, instanceId: bot.id, projectId: project.id,
    goal: '创建 DOCX 报告文件', doneWhen: []
  })
  const r3 = await eventually(() => {
    const row = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(t3.taskId)
    return row?.status === 'partial' ? row : null
  })
  assert.equal(r3.status, 'partial')

  // 反例 4：规范已更新（supervisionState.specOutdated=true）-> evaluateSubbotTaskAcceptance 绝不返回 completed
  app.db.prepare("UPDATE tasks SET supervisionState=? WHERE id=?").run(JSON.stringify({ specOutdated: true }), t2.taskId)
  const run2 = app.db.prepare('SELECT id FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(t2.taskId)
  const task2Row = await api(`/tasks/${t2.taskId}`)
  const accOutdated = evaluateSubbotTaskAcceptance(app.db, dataDir, { ...task2Row.body.task, brief: { doneWhen: [] } }, run2.id, { reportTimedOut: true })
  assert.equal(accOutdated.status, 'awaiting_review')
  assert.equal(accOutdated.objectiveSatisfied, false)

  // 反例 5：目标要求对外发布/发送邮件，即使有已核验 DOCX，超时也绝不自动完成 -> failed
  scenario = 'external_publish'
  const { body: t5 } = await api('/tasks', {
    originThreadId: origin.id, instanceId: bot.id, projectId: project.id,
    goal: '创建 DOCX 报告并发送邮件给客户', doneWhen: []
  })
  const r5 = await eventually(() => {
    const row = app.db.prepare('SELECT status FROM tasks WHERE id=?').get(t5.taskId)
    return row?.status === 'failed' ? row : null
  })
  assert.equal(r5.status, 'failed')
})
