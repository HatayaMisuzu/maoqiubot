import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { verifyDeliverableBytes } from '../server/deliverables/index.ts'
import { toolsFor, toolCall } from '../server/chat/tools.ts'
import { subbotPrincipal } from '../server/chat/principal.ts'

async function eventually(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(20)
  }
  throw Error('等待测试条件超时')
}

async function createApp(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-mb-ad-'))
  let fakeNow = opts.initialNow ?? Date.parse('2026-08-01T09:00:00+08:00')
  const app = startServer({
    port: 0,
    dataDir: dir,
    chat: opts.chat ?? true,
    chatProvider: opts.chatProvider,
    clock: () => fakeNow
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
  return { app, dir, base, api, advance(ms) { fakeNow += ms } }
}

test('小毛球绑定自动计划与持续目标：以小毛球身份执行，小毛球暂停/解绑/停用模型时自动暂停计划与目标且不悄悄切换执行者', async t => {
  const prompts = []
  const provider = {
    name: 'fixture-auto-sub',
    async generate(prompt) {
      prompts.push(prompt)
      if (prompt.includes('goal_turn')) {
        return {
          action: 'schedule_next',
          text: '小毛球完成本轮目标核对',
          phase: 'checking',
          progressed: true,
          nextStep: '等待下一轮',
          delayMs: 60_000
        }
      }
      return { action: 'reply', text: '小毛球已执行定时巡检报告。' }
    }
  }

  const { app, api, advance } = await createApp(t, { chatProvider: provider })
  const proj = await api('/projects', { name: '自动化多Bot项目' })
  await api(`/projects/${proj.id}/specs`, {
    category: 'requirement',
    title: '巡检标准',
    body: 'AUTO_SPEC_CHECK_42'
  })

  const sub = await api('/subbots', {
    displayName: '巡检小毛球',
    rolePrompt: '我是专职巡检小毛球，负责定时健康检查。',
    projectIds: [proj.id],
    personalScope: false
  })
  const team = await api('/teams', {
    projectId: proj.id,
    name: '巡检小组',
    members: [{ botId: sub.id, role: 'inspector' }]
  })

  // 1. Schedule bound to subbot executes under subbot role & project spec
  const subThread = await api('/threads', { instanceId: sub.id, projectId: proj.id, title: '巡检来源会话' })
  const sched = await api('/automations/schedules', {
    name: '小毛球定时巡检',
    originThreadId: subThread.id,
    projectId: proj.id,
    executorBotId: sub.id,
    actionKind: 'agent_turn',
    instruction: '检查项目状态并汇报',
    triggerKind: 'once',
    triggerConfig: { runAt: new Date(Date.parse('2026-08-01T09:05:00+08:00')).toISOString() },
    notifyPolicy: 'always'
  })
  assert.equal(sched.executorBotId, sub.id)

  advance(6 * 60_000)
  await app.tickAutomation()
  await eventually(async () => {
    const occs = (await api(`/automations/schedules/${sched.id}/occurrences`)).items
    return occs.some(o => o.status === 'completed')
  })
  assert.ok(prompts.some(p => p.includes('专职巡检小毛球') && p.includes('AUTO_SPEC_CHECK_42')))

  // 2. Goal bound to subbot + team advances cleanly
  const goal = await api('/goals', {
    title: '持续巡检优化',
    goalText: '持续跟踪项目巡检质量',
    mode: 'iteration',
    originThreadId: subThread.id,
    projectId: proj.id,
    executorBotId: sub.id,
    teamId: team.id
  })
  assert.equal(goal.executorBotId, sub.id)
  assert.equal(goal.teamId, team.id)
  await app.tickAutomation()
  await eventually(async () => {
    const g = await api(`/goals/${goal.id}`)
    return g.iterationCount >= 1
  })

  // 3. Create an active recurring schedule + keep goal active -> pause subbot -> BOTH auto-pause with explicit reason!
  const recurring = await api('/automations/schedules', {
    name: '每分钟巡检',
    originThreadId: subThread.id,
    projectId: proj.id,
    executorBotId: sub.id,
    actionKind: 'agent_turn',
    instruction: '周期巡检',
    triggerKind: 'interval',
    triggerConfig: { intervalMs: 60_000 }
  })
  await api(`/subbots/${sub.id}/lifecycle`, { action: 'pause' })

  const pausedSched = await api(`/automations/schedules/${recurring.id}`)
  const pausedGoal = await api(`/goals/${goal.id}`)
  assert.equal(pausedSched.state, 'paused')
  assert.match(pausedSched.lastError || '', /暂停/)
  assert.equal(pausedSched.executorBotId, sub.id, '不得悄悄切换执行者为 main')
  assert.equal(pausedGoal.status, 'paused')
  assert.match(pausedGoal.pauseReason || '', /暂停/)
  assert.equal(pausedGoal.executorBotId, sub.id)

  // Resuming schedule or goal while subbot is still paused MUST fail (409) instead of falling back to main!
  await api(`/automations/schedules/${recurring.id}/resume`, {}, { status: 409 })
  await api(`/goals/${goal.id}/resume`, {}, { status: 409 })

  // Resume subbot, then unbind proj from subbot -> active bound schedules/goals pause again!
  await api(`/subbots/${sub.id}/lifecycle`, { action: 'resume' })
  await api(`/automations/schedules/${recurring.id}/resume`, {})
  await api(`/subbots/${sub.id}`, { personalScope: true, projectIds: [] }, { method: 'PATCH' })
  const unboundSched = await api(`/automations/schedules/${recurring.id}`)
  assert.equal(unboundSched.state, 'paused')
  assert.match(unboundSched.lastError || '', /解除该项目授权|移除项目/)
})

test('交付物真实生成与校验（MD / DOCX / PDF 中文 / XLSX）、HTTP 下载、路径边界、多 Bot 版本并发锁与工具目录隔离', async t => {
  const outRoot = mkdtempSync(join(tmpdir(), 'maoqiu-deliv-out-'))
  t.after(() => rmSync(outRoot, { recursive: true, force: true }))

  const { app, dir, base, api } = await createApp(t)
  await api('/chat/policy', { readRoots: [outRoot], writeRoots: [outRoot] })
  const proj = await api('/projects', { name: '交付物验证项目' })

  // 1. Markdown deliverable + local authorized write + readback verification
  const md = await api('/deliverables', {
    projectId: proj.id,
    title: '架构设计文档',
    format: 'md',
    localPath: 'design.md',
    writeRootIndex: 0,
    content: '# 架构设计\n\n核心结论：支持多 Bot 协作。',
    sourceRefs: [{ title: '项目规范', id: 'spec-1' }]
  })
  assert.equal(md.version, 1)
  assert.equal(md.status, 'verified')
  assert.ok(statSync(join(outRoot, 'design.md')).size > 20)
  assert.ok(readFileSync(join(outRoot, 'design.md'), 'utf8').includes('核心结论'))

  // 2. Real DOCX (OOXML ZIP) generation + structural readback verification + HTTP download
  const docx = await api('/deliverables', {
    projectId: proj.id,
    title: '项目周报',
    format: 'docx',
    content: '# 本周进展\n\n- 完成多 Bot 体系升级\n- 通过全部自动化校验'
  })
  const docxVerify = await api(`/deliverables/${docx.id}/verify`, {})
  assert.equal(docxVerify.ok, true)
  assert.equal(docxVerify.liveVerification.valid, true)
  assert.ok(docxVerify.liveVerification.excerpt.includes('完成多 Bot 体系升级'))
  const dlDocx = await fetch(`${base}/deliverables/${docx.id}/download`, {
    headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken }
  })
  assert.equal(dlDocx.status, 200)
  const docxBytes = Buffer.from(await dlDocx.arrayBuffer())
  assert.equal(verifyDeliverableBytes('docx', docxBytes).valid, true)

  // 3. Real PDF (with Chinese CJK CIDFont!) generation + verification
  const pdf = await api('/deliverables', {
    projectId: proj.id,
    title: '中文验收报告',
    format: 'pdf',
    content: '# 中文验收报告\n\n第一项：所有测试通过。\nSecond item: ASCII and UTF-16BE supported.'
  })
  const pdfVerify = await api(`/deliverables/${pdf.id}/verify`, {})
  assert.equal(pdfVerify.ok, true)
  assert.equal(pdfVerify.liveVerification.format, 'pdf')
  assert.ok(pdfVerify.liveVerification.bytes > 200)

  // 4. Real XLSX (OOXML ZIP spreadsheet) generation + sheet/cell verification
  const xlsx = await api('/deliverables', {
    projectId: proj.id,
    title: '指标对比表',
    format: 'xlsx',
    sheets: [{
      name: '汇总',
      headers: ['模块', '通过数', '耗时ms'],
      rows: [['生命周期', 12, 340], ['运行时', 18, 520]]
    }]
  })
  const xlsxVerify = await api(`/deliverables/${xlsx.id}/verify`, {})
  assert.equal(xlsxVerify.ok, true)
  assert.ok(xlsxVerify.liveVerification.excerpt.includes('生命周期'))

  // 5. Optimistic locking (expectedVersion conflict prevents silent overwrite across multiple bots!)
  const mdV2 = await api(`/deliverables/${md.id}`, {
    expectedVersion: 1,
    content: '# 架构设计 v2\n\n新增团队协作与交付校验。'
  }, { method: 'PATCH' })
  assert.equal(mdV2.version, 2)
  await api(`/deliverables/${md.id}`, {
    expectedVersion: 1,
    content: '过时版本覆盖尝试'
  }, { method: 'PATCH', status: 409 })

  // 6. Unauthorized path traversal on deliverable write MUST fail!
  await api('/deliverables', {
    projectId: proj.id,
    title: '越权路径测试',
    format: 'md',
    localPath: '../escape.md',
    writeRootIndex: 0,
    content: '不应该写入授权目录之外'
  }, { status: 403 })

  // 7. Tool catalog discovery hides unauthorized tools & plugins for subbots
  const restrictedSub = await api('/subbots', {
    displayName: '受限目录小毛球',
    rolePrompt: '只允许查时间和目录',
    personalScope: true,
    permissions: {
      allowedTools: ['tool_catalog_search', 'tool_schema_read', 'utility_clock'],
      allowedPlugins: []
    }
  })
  const th = await api('/threads', { instanceId: restrictedSub.id, title: '目录测试' })
  const principal = subbotPrincipal({
    subbotId: restrictedSub.id,
    subbotRevision: restrictedSub.revision,
    initiator: 'owner',
    instructionOrigin: 'user_direct',
    projectId: null,
    permissions: restrictedSub.permissions
  })
  const core = {
    db: app.db,
    dir,
    thread: th,
    current: { id: 'm-cat', text: '查目录' },
    allowedInstances: [],
    materials: [],
    attachmentIds: [],
    actor: 'subbot',
    principal,
    discoveredTools: new Set()
  }
  const visible = toolsFor(core).map(x => x.name)
  assert.deepEqual(visible.sort(), ['tool_catalog_search', 'tool_schema_read', 'utility_clock'])
  const searchRes = toolCall(core, 'tool_catalog_search', JSON.stringify({ query: '' })).execute()
  assert.equal(searchRes.totalAuthorized, 3)
  assert.equal(searchRes.items.some(i => i.name === 'subbot_manage' || i.name === 'local_files_write'), false)
  assert.throws(() => toolCall(core, 'tool_schema_read', JSON.stringify({ name: 'local_files_write' })).execute(), /不在当前授权范围/)
})
