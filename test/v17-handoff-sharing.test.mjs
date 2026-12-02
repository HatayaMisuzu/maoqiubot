import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { readShareMaterial } from '../server/sessions.ts'

async function startTempServer(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-handoff-'))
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

test('Stage 4: 同项目显式结构化交接、幂等去重、跨项目拒绝、凭据拦截、规范更新告警与引用失效可解释处理', async t => {
  const { app, dataDir, api } = await startTempServer(t)

  const { body: projA } = await api('/projects', { name: '项目A' })
  const { body: projB } = await api('/projects', { name: '项目B' })

  // 在项目A创建权威规范与一条项目事实记录
  const { body: spec } = await api(`/projects/${projA.id}/specs`, {
    category: 'requirement', title: '接口规范', status: 'active', body: '所有接口返回 JSON'
  })
  const { body: record } = await api('/records', {
    projectId: projA.id, type: 'note', body: '前期调研已完成，已选定方案一'
  })

  const { body: threadA1 } = await api('/threads', { projectId: projA.id, title: '主聊会话1' })
  const { body: threadA2 } = await api('/threads', { projectId: projA.id, title: '新会话2' })
  const { body: threadB } = await api('/threads', { projectId: projB.id, title: '项目B会话' })

  // 1) 同项目显式结构化交接
  const payload = {
    targetThreadId: threadA2.id,
    progress: '已完成方案调研，进入实现阶段',
    completed: ['完成接口设计', '登记权威规范'],
    unresolved: ['补齐单元测试'],
    acceptanceCriteria: ['单测全部通过'],
    evidenceRefs: [{ type: 'record', id: record.id }],
    constraints: ['不修改现有数据库表结构']
  }
  const { body: h1 } = await api(`/threads/${threadA1.id}/handoff`, payload)
  assert.equal(h1.ack, 'received')
  assert.equal(h1.deduplicated, false)
  assert.ok(h1.specVersionDigest)

  // 2) 重复交接幂等去重
  const { body: h2 } = await api(`/threads/${threadA1.id}/handoff`, payload)
  assert.equal(h2.deduplicated, true)
  assert.equal(h2.ack, 'duplicate')
  assert.equal(h2.handoffId, h1.handoffId)

  // 3) 跨项目交接默认拒绝 (403)
  await api(`/threads/${threadA1.id}/handoff`, {
    targetThreadId: threadB.id,
    progress: '试图跨项目交接'
  }, 'POST', 403)

  // 4) 疑似凭据/密钥拦截 (403)
  await api(`/threads/${threadA1.id}/handoff`, {
    targetThreadId: threadA2.id,
    progress: '附带密钥 sk-1234567890abcdefghijklmnop'
  }, 'POST', 403)

  // 5) 规范升级 + 原记录被遗忘后，读取交接包时实时重检并给出清晰告警且不泄露失效引用
  await api(`/specs/${spec.id}`, {
    body: '所有接口返回 JSON 且带版本号', expectedVersion: spec.version
  }, 'PATCH')
  await api(`/records/${record.id}`, { expectedRevision: record.revision }, 'DELETE')

  const mat = readShareMaterial(app.db, dataDir, threadA2.id, h1.handoffId)
  const parsed = JSON.parse(mat.text)
  assert.equal(parsed.kind, 'explicit_handoff')
  assert.equal(parsed.evidenceRefs.length, 0, 'forgotten record must be removed from live evidenceRefs')
  assert.equal(parsed.revokedRefs.length, 1, 'forgotten record must be reported in revokedRefs')
  assert.ok(parsed.warnings.some(w => w.includes('项目权威规范已从')), 'spec version drift must produce warning')
  assert.ok(parsed.warnings.some(w => w.includes('已失效或被撤回')), 'revoked ref must produce warning')

  // 6) 来源会话被删除后，读取该交接包明确返回 410
  await api(`/threads/${threadA1.id}/lifecycle`, { action: 'delete' })
  assert.throws(
    () => readShareMaterial(app.db, dataDir, threadA2.id, h1.handoffId),
    err => err.status === 410
  )
})

test('Stage 4: 自然语言工具 thread_handoff 在同项目预授权下免弹窗交接给小毛球，并遵守模型分享限制', async t => {
  let calledHandoff = false
  const { app, api } = await startTempServer(t, {
    chatProvider: {
      name: 'mock-handoff-tool',
      async generate(prompt) {
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
        if (!calledHandoff && ctx.currentUserRequest.includes('交接给助手')) {
          calledHandoff = true
          const sub = ctx.instances.find(i => i.name === '接力小毛球')
          return {
            action: 'tool',
            tool: 'thread_handoff',
            arguments: JSON.stringify({
              newThread: { instanceId: sub.id, title: '接力工作线程' },
              progress: '主聊完成需求澄清，转交小毛球落地',
              completed: ['需求确认'],
              unresolved: ['输出方案草稿']
            })
          }
        }
        return { action: 'reply', text: `交接结果：${JSON.stringify(ctx.toolResults?.[0] ?? null)}` }
      }
    }
  })

  const { body: proj } = await api('/projects', { name: '同项目交接' })
  await api('/chat/policy', { routineWrites: true, routineRouting: true })
  const { body: sub } = await api('/subbots', {
    displayName: '接力小毛球', personalScope: false, projectIds: [proj.id]
  })
  const { body: origin } = await api('/threads', { projectId: proj.id, title: '主聊' })

  const { body: sent } = await api(`/threads/${origin.id}/messages`, { text: '请将当前进展交接给助手' })
  const end = Date.now() + 5000
  while (Date.now() < end) {
    const job = app.db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(sent.messageId)
    if (job?.status === 'done') break
    await new Promise(r => setTimeout(r, 30))
  }
  const finalJob = app.db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(finalJob?.status, 'done', 'same-project thread_handoff should succeed without confirmation popup')
  const toolReceipt = app.db.prepare("SELECT data FROM messages WHERE threadId=? AND kind='tool'").get(origin.id)
  assert.ok(toolReceipt, 'thread_handoff tool receipt should exist')
  assert.equal(JSON.parse(toolReceipt.data).ok, true, `thread_handoff failed: ${toolReceipt.data}`)

  // 验证目标小毛球线程上已创建结构化交接消息
  const handoffRow = app.db.prepare(
    "SELECT m.id, t.instanceId FROM messages m JOIN threads t ON t.id=m.threadId WHERE m.kind='shared_context' AND json_extract(m.data,'$.kind')='explicit_handoff'"
  ).get()
  assert.equal(handoffRow?.instanceId, sub.id)

  // 验证模型禁止 shareProject 时，向绑定该模型的小毛球发起交接必须被 403 拒绝
  const { body: models } = await api('/chat/models', {
    action: 'save', name: '禁项目分享模型', baseUrl: 'http://127.0.0.1:9999', model: 'm1',
    shareProject: false, sharePersonal: true, shareAttachments: false
  })
  const restrictedModel = models.models.find(m => m.name === '禁项目分享模型')
  const { body: restrictedBot } = await api('/subbots', {
    displayName: '受限模型小毛球', personalScope: false, projectIds: [proj.id],
    modelMode: 'explicit', modelId: restrictedModel.id
  })
  await api(`/threads/${origin.id}/handoff`, {
    newThread: { instanceId: restrictedBot.id, title: '受限交接' },
    progress: '测试模型分享限制'
  }, 'POST', 403)
})
