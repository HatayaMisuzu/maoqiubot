import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { assertSpecsFitBudget, authoritativeProjectSpecs } from '../server/subbots/specs.ts'
import { listBotMessages, sendBotMessage, supervisionOverview } from '../server/subbots/teams.ts'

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
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-mb-st-'))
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

test('项目权威共享规范：毛球与多小毛球一致读取、升级失效旧摘要并标记任务、超预算显式拦截、外接 Agent 派发携带版本快照', async t => {
  const seenPrompts = []
  const provider = {
    name: 'fixture-specs',
    async generate(prompt) {
      seenPrompts.push(prompt)
      return { action: 'reply', text: '已按最新共享规范响应。' }
    }
  }
  const { app, api } = await createApp(t, { chatProvider: provider })
  const projA = await api('/projects', { name: '规范一致性项目A' })
  const projB = await api('/projects', { name: '隔离项目B' })

  const spec = await api(`/projects/${projA.id}/specs`, {
    category: 'constraint',
    title: '输出语言规范',
    body: 'SPEC_TOKEN_V1：所有交付均须附带可核对数据来源。'
  })
  assert.equal(spec.version, 1)

  const subA = await api('/subbots', {
    displayName: '规范小毛球A',
    rolePrompt: '负责需求分析',
    projectIds: [projA.id],
    personalScope: false
  })
  const subB = await api('/subbots', {
    displayName: '规范小毛球B',
    rolePrompt: '负责报告撰写',
    projectIds: [projA.id, projB.id],
    personalScope: false
  })

  // Chat in projA with subA and subB -> BOTH receive exact SPEC_TOKEN_V1
  const thA = await api('/threads', { instanceId: subA.id, projectId: projA.id, title: 'A讨论' })
  const thB = await api('/threads', { instanceId: subB.id, projectId: projA.id, title: 'B讨论' })
  await api(`/threads/${thA.id}/messages`, { text: '确认项目规范' })
  await api(`/threads/${thB.id}/messages`, { text: '再次确认规范' })
  await eventually(async () => {
    const [sA, sB] = await Promise.all([api(`/threads/${thA.id}`), api(`/threads/${thB.id}`)])
    return sA.messages.some(m => m.role === 'assistant') && sB.messages.some(m => m.role === 'assistant')
  })
  assert.ok(seenPrompts.some(p => p.includes('SPEC_TOKEN_V1') && p.includes('规范小毛球A')))
  assert.ok(seenPrompts.some(p => p.includes('SPEC_TOKEN_V1') && p.includes('规范小毛球B')))

  // Register a mock external Agent Bot bound to projA and delegate -> verify specSnapshot embedded!
  app.db.prepare("INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities) VALUES('ext-agent-1','local','外接 Codex','codex','/tmp/ext','[\"message\",\"delegate\"]','2026-12-01T00:00:00Z',1,'{}')").run()
  await api(`/projects/${projA.id}/workspaces`, { instanceId: 'ext-agent-1', workspaceRef: '/tmp/ext', allowAgentAccess: true, agentPermission: 'read' })
  const mainThread = await api('/threads/main')
  const delRes = await api('/tasks', {
    originThreadId: mainThread.id,
    instanceId: 'ext-agent-1',
    projectId: projA.id,
    goal: '按共享规范完成接口模块'
  })
  const taskRow = app.db.prepare('SELECT specSnapshot, supervisionState FROM tasks WHERE id=?').get(delRes.taskId)
  const snap = JSON.parse(taskRow.specSnapshot)
  assert.equal(snap.versions.find(v => v.id === spec.id)?.version, 1)
  const cmdRow = app.db.prepare('SELECT payload FROM commands WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(delRes.taskId)
  assert.ok(String(cmdRow.payload).includes('SPEC_TOKEN_V1'))

  // Seed a stale summary on thA, then update spec to v2 -> summary invalidated, task flagged spec_outdated!
  const lastMsgA = app.db.prepare('SELECT id FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT 1').get(thA.id)
  app.db.prepare("INSERT INTO thread_summaries(threadId,throughMessageId,body,updatedAt) VALUES(?,?,?,'2026-12-01T00:00:00Z')").run(thA.id, lastMsgA.id, '旧摘要包含过时 SPEC_TOKEN_V1')
  const specV2 = await api(`/specs/${spec.id}`, {
    expectedVersion: 1,
    body: 'SPEC_TOKEN_V2：新增性能指标与回退要求。',
    changeNote: '补充指标约束'
  }, { method: 'PATCH' })
  assert.equal(specV2.version, 2)
  assert.equal(app.db.prepare('SELECT body FROM thread_summaries WHERE threadId=?').get(thA.id), undefined)
  const supState = JSON.parse(app.db.prepare('SELECT supervisionState FROM tasks WHERE id=?').get(delRes.taskId).supervisionState)
  assert.equal(supState.specOutdated, true)

  // Next turn in thA must receive SPEC_TOKEN_V2 (not v1)
  seenPrompts.length = 0
  await api(`/threads/${thA.id}/messages`, { text: '读取更新后规范' })
  await eventually(async () => {
    const sA = await api(`/threads/${thA.id}`)
    return sA.messages.filter(m => m.role === 'assistant').length >= 2
  })
  assert.ok(seenPrompts.some(p => p.includes('SPEC_TOKEN_V2')))
  assert.equal(seenPrompts.some(p => p.includes('SPEC_TOKEN_V1')), false)

  // Oversized spec must explicitly fail/block rather than silently drop!
  const currentSnap = authoritativeProjectSpecs(app.db, projA.id)
  assert.throws(() => assertSpecsFitBudget(currentSnap, 20), /项目权威规范总长度.*超出当前模型上下文预算/)
})

test('隔离工作记忆：不同小毛球、不同项目、个人长期记忆严格隔离且拦截敏感凭据', async t => {
  const seenPrompts = []
  const provider = {
    name: 'fixture-mem',
    async generate(prompt) {
      seenPrompts.push(prompt)
      return { action: 'reply', text: '记忆核对完成' }
    }
  }
  const { api } = await createApp(t, { chatProvider: provider })
  const projX = await api('/projects', { name: '项目X' })
  const projY = await api('/projects', { name: '项目Y' })

  // Save a personal long-term memory in main Home -> must NOT leak to subbot with allowPersonalMemory=false!
  await api('/records', { type: 'preference', body: 'OWNER_PRIVATE_PREF_999', confirmation: 'user' })

  const subA = await api('/subbots', {
    displayName: '记忆小毛球A',
    rolePrompt: 'A专属职责',
    projectIds: [projX.id, projY.id],
    personalScope: true,
    permissions: { allowPersonalMemory: false }
  })
  const subB = await api('/subbots', {
    displayName: '记忆小毛球B',
    rolePrompt: 'B专属职责',
    projectIds: [projX.id],
    personalScope: true,
    permissions: { allowPersonalMemory: false }
  })

  await api(`/subbots/${subA.id}/memories`, { projectId: projX.id, kind: 'experience', body: 'SUB_A_PROJX_SECRET_MEM' })
  await api(`/subbots/${subA.id}/memories`, { projectId: projY.id, kind: 'experience', body: 'SUB_A_PROJY_SECRET_MEM' })
  await api(`/subbots/${subB.id}/memories`, { projectId: projX.id, kind: 'experience', body: 'SUB_B_PROJX_SECRET_MEM' })

  // Secret pattern must be blocked!
  await api(`/subbots/${subA.id}/memories`, { projectId: projX.id, kind: 'fact', body: 'my api_key is sk-1234567890abcdef1234' }, { status: 400 })

  // Chat with subA in projX -> sees ONLY SUB_A_PROJX_SECRET_MEM (never projY, never subB, never OWNER_PRIVATE_PREF_999!)
  const thAX = await api('/threads', { instanceId: subA.id, projectId: projX.id, title: 'AX' })
  await api(`/threads/${thAX.id}/messages`, { text: '回忆工作经验' })
  await eventually(async () => (await api(`/threads/${thAX.id}`)).messages.some(m => m.role === 'assistant'))
  const promptAX = seenPrompts.at(-1)
  assert.ok(promptAX.includes('SUB_A_PROJX_SECRET_MEM'))
  assert.equal(promptAX.includes('SUB_A_PROJY_SECRET_MEM'), false)
  assert.equal(promptAX.includes('SUB_B_PROJX_SECRET_MEM'), false)
  assert.equal(promptAX.includes('OWNER_PRIVATE_PREF_999'), false)
})

test('项目协作小组、无环任务依赖、Bot 间结构化通信与唤醒、循环深度拦截及用户直达指令优先级', async t => {
  const executedGoals = []
  const provider = {
    name: 'fixture-team',
    async generate(prompt) {
      if (prompt.includes('步骤1调研')) {
        executedGoals.push('step1')
        return { action: 'reply', text: '步骤1调研已完成，产出基础数据。' }
      }
      if (prompt.includes('步骤2撰写')) {
        executedGoals.push('step2')
        return { action: 'reply', text: '步骤2撰写已基于步骤1完成。' }
      }
      if (prompt.includes('请帮忙核对一下第三章数据')) {
        executedGoals.push('peer_wake')
        return { action: 'reply', text: '收到同组协作消息，第三章数据已核对完毕。' }
      }
      return { action: 'reply', text: '收到指令，已按用户最新要求调整。' }
    }
  }

  const { app, api } = await createApp(t, { chatProvider: provider })
  const proj = await api('/projects', { name: '小组协作项目' })
  const otherProj = await api('/projects', { name: '其他项目' })

  const sub1 = await api('/subbots', {
    displayName: '调研小毛球',
    rolePrompt: '负责前置调研',
    projectIds: [proj.id],
    personalScope: false
  })
  const sub2 = await api('/subbots', {
    displayName: '写作小毛球',
    rolePrompt: '负责后续报告撰写',
    projectIds: [proj.id],
    personalScope: false
  })
  const subOther = await api('/subbots', {
    displayName: '外项目小毛球',
    rolePrompt: '属于其他项目',
    projectIds: [otherProj.id],
    personalScope: false
  })

  // 1. Create team with sub1 & sub2 (subOther rejected because not authorized for proj!)
  await api('/teams', { projectId: proj.id, name: '越权小组', members: [{ botId: subOther.id }] }, { status: 403 })
  const team = await api('/teams', {
    projectId: proj.id,
    name: '交付攻坚小组',
    description: '调研与写作接力',
    members: [
      { botId: sub1.id, role: 'researcher', canDirectCommunicate: true },
      { botId: sub2.id, role: 'writer', canDirectCommunicate: true }
    ]
  })
  assert.equal(team.members.length, 3) // main (lead) + sub1 + sub2

  // 2. Delegate dependent tasks: task2 depends on task1 -> task2 starts in waiting_dependency, then unblocks after task1 completes!
  const mainThread = await api('/threads/main')
  const t1 = await api('/tasks', {
    originThreadId: mainThread.id,
    instanceId: sub1.id,
    projectId: proj.id,
    teamId: team.id,
    goal: '步骤1调研'
  })
  const t2 = await api('/tasks', {
    originThreadId: mainThread.id,
    instanceId: sub2.id,
    projectId: proj.id,
    teamId: team.id,
    goal: '步骤2撰写',
    dependsOnTaskIds: [t1.taskId]
  })
  await eventually(async () => {
    const v1 = await api(`/tasks/${t1.taskId}`)
    const v2 = await api(`/tasks/${t2.taskId}`)
    return v1.task.status === 'completed' && v2.task.status === 'completed'
  }, 8000)
  assert.deepEqual(executedGoals.slice(0, 2), ['step1', 'step2'])

  // 3. Peer-to-peer bot message inside team wakes target subbot; cross-project unauthorized message rejected; depth > 6 loop blocked; dedup idempotent!
  assert.throws(() => sendBotMessage(app.db, {
    projectId: proj.id,
    recipientBotId: subOther.id,
    kind: 'question',
    body: '越权跨项目发消息'
  }, { id: sub1.id, kind: 'subbot' }), /未获准访问该项目|不在同一活跃项目小组/)

  let wokenId = null
  const msgPeer = sendBotMessage(app.db, {
    projectId: proj.id,
    teamId: team.id,
    recipientBotId: sub2.id,
    kind: 'question',
    body: '请帮忙核对一下第三章数据',
    dedupKey: 'dedup-peer-1'
  }, { id: sub1.id, kind: 'subbot' }, {
    onWakeSubbot: (rid) => { wokenId = rid }
  })
  assert.equal(wokenId, sub2.id)

  // Duplicate dedupKey returns existing message without re-sending
  const msgDup = sendBotMessage(app.db, {
    projectId: proj.id,
    teamId: team.id,
    recipientBotId: sub2.id,
    kind: 'question',
    body: '重复消息',
    dedupKey: 'dedup-peer-1'
  }, { id: sub1.id, kind: 'subbot' })
  assert.equal(msgDup.message.id, msgPeer.message.id)
  assert.equal(msgDup.deduplicated, true)
  const anotherScope=sendBotMessage(app.db,{
    projectId:proj.id,teamId:team.id,recipientBotId:sub1.id,kind:'progress',body:'另一个 Bot 使用相同去重键',dedupKey:'dedup-peer-1'
  },{id:sub2.id,kind:'subbot'})
  assert.notEqual(anotherScope.message.id,msgPeer.message.id)
  assert.throws(()=>sendBotMessage(app.db,{taskId:t1.taskId,recipientBotId:'main',kind:'progress',body:'尝试关联项目任务'},
    {id:'owner',kind:'owner'}), /任务与项目或小组范围不匹配/)
  assert.throws(()=>sendBotMessage(app.db,{projectId:proj.id,teamId:team.id,taskId:t1.taskId,runId:t2.runId,
    recipientBotId:'main',kind:'progress',body:'尝试关联另一任务的运行'}, {id:sub1.id,kind:'subbot'}), /运行与任务/)
  const personalMessage=sendBotMessage(app.db,{recipientBotId:'main',kind:'progress',body:'个人范围消息'}, {id:'owner',kind:'owner'})
  assert.deepEqual(listBotMessages(app.db,{projectId:null}).map(item=>item.id),[personalMessage.message.id])
  assert.equal(supervisionOverview(app.db,null).tasks.length,0)
  assert.ok(supervisionOverview(app.db).tasks.some(task=>task.id===t1.taskId))

  // Loop depth guard (> 6 rejected)
  let prevId = msgPeer.message.id
  for (let d = 1; d <= 6; d++) {
    const next = sendBotMessage(app.db, {
      projectId: proj.id,
      teamId: team.id,
      recipientBotId: d % 2 === 1 ? sub1.id : sub2.id,
      kind: 'reply',
      body: `链条第 ${d} 跳`,
      replyTo: prevId
    }, { id: d % 2 === 1 ? sub2.id : sub1.id, kind: 'subbot' })
    prevId = next.message.id
  }
  assert.throws(() => sendBotMessage(app.db, {
    projectId: proj.id,
    teamId: team.id,
    recipientBotId: sub2.id,
    kind: 'reply',
    body: '原发件人不能冒充回复者',
    replyTo: prevId
  }, { id: sub1.id, kind: 'subbot' }), /收发双方不匹配/)
  assert.throws(() => sendBotMessage(app.db, {
    projectId: proj.id,
    teamId: team.id,
    recipientBotId: sub1.id,
    kind: 'reply',
    body: '第 7 跳应被熔断',
    replyTo: prevId
  }, { id: sub2.id, kind: 'subbot' }), /通信深度超过上限/)
  assert.throws(() => sendBotMessage(app.db, {
    projectId: proj.id,
    teamId: team.id,
    recipientBotId: sub1.id,
    kind: 'question',
    body: '省略回复 ID 仍然不能绕过因果链深度'
  }, { id: sub2.id, kind: 'subbot' }, { causedBy: prevId }), /通信深度超过上限/)

  // 4. User direct instruction overrides active task -> records user_override notice to Maoqiu!
  const workTh2 = await api(`/threads/${t2.workThreadId}`)
  // Mark task2 running to test live user direct override notification
  app.db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(t2.taskId)
  await api(`/threads/${workTh2.thread.id}/messages`, { text: '直接听我的：改成简洁清单格式' })
  const overrideMsgs = (await api(`/bot-messages?projectId=${proj.id}&taskId=${t2.taskId}`)).items
  assert.ok(overrideMsgs.some(m => m.kind === 'user_override' && m.recipientBotId === 'main'))

  // 5. Supervision overview returns real tasks, teams, and specs summary
  const superv = await api(`/supervision?projectId=${proj.id}`)
  assert.ok(superv.teams.some(x => x.id === team.id))
  assert.ok(superv.tasks.some(x => x.id === t1.taskId))
})

test('自动协调模型超时会标记失败且只保存安全的超时原因，受阻任务不重复运行', async t => {
  let coordinatorCalls = 0, project
  const goal = '创建一只小毛球，查阅权威规范后向主 Bot 提问并等待项目事实。'
  const secretDiagnostic = 'fixture-private-credential-must-not-be-persisted'
  const { api, app } = await createApp(t, { chatProvider: {
    name: 'fixture-coordination-timeout',
    async generate(prompt) {
      const body = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      if (body.type === 'question') {
        coordinatorCalls++
        throw new DOMException(secretDiagnostic, 'TimeoutError')
      }
      if (body.currentUserRequest === goal) {
        const bots = body.toolResults.filter(receipt => receipt.tool === 'subbot_manage' && receipt.ok).map(receipt => receipt.result)
        if (!bots.length) return { action: 'tool', tool: 'subbot_manage', arguments: JSON.stringify({
          action: 'create', displayName: '等待项目事实小毛球', projectIds: [project.id], personalScope: false
        }) }
        const tasks = body.toolResults.filter(receipt => receipt.tool === 'task_delegate' && receipt.ok)
        if (!tasks.length) return { action: 'tool', tool: 'task_delegate', arguments: JSON.stringify({
          instanceId: bots[0].id, goal: '先查阅项目规范，再向主 Bot 提问等待已确认事实。', coordination: 'assist'
        }) }
        return { action: 'reply', text: '小毛球已派发。' }
      }
      if (prompt.includes('等待项目事实小毛球')) {
        if (!body.toolResults.some(receipt => receipt.tool === 'project_spec_manage')) return {
          action: 'tool', tool: 'project_spec_manage', arguments: JSON.stringify({ action: 'list' })
        }
        if (!body.toolResults.some(receipt => receipt.tool === 'bot_message_send')) return {
          action: 'tool', tool: 'bot_message_send', arguments: JSON.stringify({
            recipientBotId: 'main', kind: 'question', body: '请提供项目中已确认的验收值。'
          })
        }
        return { action: 'reply', text: '已提交问题。' }
      }
      return { action: 'reply', text: '工作已结束。' }
    }
  } })
  project = await api('/projects', { name: '协调超时回执' })
  await api('/records', { projectId: project.id, type: 'requirement', confirmation: 'user', body: '验收值 42' })
  await api('/chat/policy', { subbotManagement: { enabled: true, allowCreate: true, allowFactCoordination: true,
    maxSubbots: 1, allowedProjectIds: [project.id] } })
  const origin = await api('/threads', { projectId: project.id })
  const request = await api(`/threads/${origin.id}/messages`, { text: goal })
  const bot = await eventually(async () => (await api('/subbots')).items.find(item => item.displayName === '等待项目事实小毛球'))
  const assigned = await eventually(() => app.db.prepare('SELECT id AS taskId FROM tasks WHERE instanceId=?').get(bot.id))
  const failed = await eventually(() => app.db.prepare(`SELECT j.* FROM chat_jobs j JOIN messages m ON m.id=j.messageId
    WHERE j.kind='coordination' AND j.status='failed' AND m.taskId=?`).get(assigned.taskId))
  const notification = await eventually(async () => {
    const owner = await api(`/threads/${origin.id}`)
    return owner.messages.find(item => item.data.communicationId === failed.messageId && item.data.coordinationError === 'timeout')
  })
  assert.match(notification.text, /等待模型答复超时/)
  assert.equal(coordinatorCalls, 1)
  assert.equal((await api(`/tasks/${assigned.taskId}`)).task.status, 'blocked')
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE taskId=?').get(assigned.taskId).n, 1)
  assert.equal(app.db.prepare('SELECT 1 FROM messages WHERE text LIKE ? OR data LIKE ?').get(`%${secretDiagnostic}%`, `%${secretDiagnostic}%`), undefined)
  assert.ok(request.messageId)
})

test('毛球自动回复项目事实并继续受阻任务，核对真实文档后推进下游与归档临时小毛球', async t => {
  let fact, project, coordinatorCalls = 0, subbotCalls = 0
  const goal = '请新建写作和核对小毛球，生成 DOCX 文件并接续核对。按已确认的项目事实自动协调。'
  const { api, app, dir } = await createApp(t, { chatProvider: {
    name: 'fixture-supervision-closeout',
    async generate(prompt) {
      const body = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      if (body.currentUserRequest === goal) {
        const created = body.toolResults.filter(receipt => receipt.tool === 'subbot_manage' && receipt.ok).map(receipt => receipt.result)
        const writer=created.find(bot=>bot.displayName==='自动归档写作小毛球')
        const reviewer=created.find(bot=>bot.displayName==='接续小毛球')
        if (!writer || !reviewer) return { action: 'tool', tool: 'subbot_manage', arguments: JSON.stringify({
          action: 'create', displayName: writer ? '接续小毛球' : '自动归档写作小毛球', projectIds: [project.id],
          personalScope: false, lifecyclePolicy: writer ? 'persistent' : 'ephemeral'
        }) }
        const assigned = body.toolResults.filter(receipt => receipt.tool === 'task_delegate' && receipt.ok).map(receipt => receipt.result)
        if (assigned.length < 2) return { action: 'tool', tool: 'task_delegate', arguments: JSON.stringify({
          instanceId: assigned.length ? reviewer.id : writer.id, goal: assigned.length ? '核对上下游分工' : '生成 DOCX 文件', coordination: 'assist',
          ...(assigned.length ? { dependsOnTaskIds: [assigned[0].taskId] } : {})
        }) }
        return { action: 'reply', text: '写作任务已派发，交付后更新。' }
      }
      if (body.type === 'question') {
        coordinatorCalls++
        assert.ok(body.facts.some(entry => entry.id === fact.id))
        return { action: 'tool', tool: 'reply_fact', arguments: JSON.stringify({ recordIds: [fact.id] }) }
      }
      if (prompt.includes('文件写入遇阻小毛球')) {
        if (!body.toolResults.some(receipt => receipt.tool === 'local_files_write')) return {
          action: 'tool', tool: 'local_files_write', arguments: JSON.stringify({
            root: 999, path: 'results.txt', body: '未经授权的目标目录'
          })
        }
        return { action: 'reply', text: '结果已更新。' }
      }
      if (prompt.includes('自动归档写作小毛球')) {
        subbotCalls++
        if (body.currentEvent.instructionOrigin === 'coordination') {
          assert.match(body.currentUserRequest, /confirmedProjectFacts/)
          assert.match(prompt, /之前的提问步骤已执行/)
          assert.match(prompt, /协调事实校验值 42/)
          if (!prompt.includes('协作回执报告')) return {
            action: 'tool', tool: 'deliverable_create', arguments: JSON.stringify({
              format: 'docx', title: '协作回执报告', content: '# 项目事实\n\n协调事实校验值 42。'
            })
          }
          return { action: 'reply', text: '已按已确认的项目事实创建报告。' }
        }
        assert.ok(!prompt.includes('需要毛球确认校验值'), '发出待协作的问题后，应释放小毛球运行而不是继续轮询')
        if (!body.toolResults.some(receipt => receipt.tool === 'project_spec_manage')) return {
          action: 'tool', tool: 'project_spec_manage', arguments: JSON.stringify({ action: 'list' })
        }
        return {
          action: 'tool', tool: 'bot_message_send', arguments: JSON.stringify({
            recipientBotId: 'main', kind: 'question', body: '需要毛球确认校验值。', dedupKey: 'one-question'
          })
        }
      }
      return { action: 'reply', text: '工作已结束。' }
    }
  } })
  project = await api('/projects', { name: '自动闭环验证' })
  fact = await api('/records', { projectId: project.id, type: 'requirement', confirmation: 'user', body: '协调事实校验值 42' })
  const origin = await api('/threads', { projectId: project.id })
  await api('/chat/policy', { subbotManagement: {
    enabled: true, allowCreate: true, allowFactCoordination: true, allowedProjectIds: [project.id]
  } })
  const request = await api(`/threads/${origin.id}/messages`, { text: goal })
  const writer = await eventually(async () => (await api('/subbots')).items.find(item => item.displayName === '自动归档写作小毛球'))
  const downstream = await eventually(async () => (await api('/subbots')).items.find(item => item.displayName === '接续小毛球'))
  assert.equal(writer.createdBy, 'main_bot')
  assert.equal(downstream.createdBy, 'main_bot')
  const first = await eventually(() => app.db.prepare(`SELECT t.id AS taskId,r.id AS runId,t.brief FROM tasks t
    JOIN runs r ON r.taskId=t.id WHERE t.instanceId=? ORDER BY r.rowid LIMIT 1`).get(writer.id))
  assert.equal(JSON.parse(first.brief).coordination.preauthorizedFactCoordination, true)
  const second = await eventually(() => app.db.prepare('SELECT id AS taskId FROM tasks WHERE instanceId=?').get(downstream.id))
  assert.ok(app.db.prepare('SELECT 1 FROM task_dependencies WHERE taskId=? AND dependsOnTaskId=?').get(second.taskId,first.taskId),
    JSON.stringify({first,second,dependencies:app.db.prepare('SELECT * FROM task_dependencies').all()}))

  await eventually(async () => (await api(`/tasks/${first.taskId}`)).task.status === 'completed' &&
    (await api(`/tasks/${second.taskId}`)).task.status === 'completed')
  const task = await api(`/tasks/${first.taskId}`)
  assert.notEqual(task.run.id, first.runId)
  assert.equal(coordinatorCalls, 1)
  assert.equal(subbotCalls, 4)
  const doc = app.db.prepare('SELECT * FROM deliverables WHERE taskId=? AND runId=?').get(first.taskId, task.run.id)
  assert.equal(doc.status, 'verified')
  assert.equal(readFileSync(join(dir, 'attachments', doc.attachmentId)).subarray(0, 2).toString(), 'PK')
  const ownerThread = await eventually(async () => {
    const value = await api(`/threads/${origin.id}`)
    return value.messages.some(item => item.data.deliveryCheck?.deliverables?.some(result => result.id === doc.id && result.status === 'verified')) && value
  })
  assert.ok(ownerThread.messages.some(item => item.data.coordinationAction === 'reply'))
  assert.ok(ownerThread.messages.some(item => item.data.replyTo === request.messageId && item.text.includes('写作任务已派发')))
  assert.ok(!ownerThread.messages.some(item => item.data.replyTo === request.messageId && item.kind === 'proposal'))
  await eventually(async () => (await api(`/subbots/${writer.id}`)).lifecycleState === 'archived', 32_000)
  assert.equal((await api(`/subbots/${downstream.id}`)).lifecycleState, 'active')
  await api(`/subbots/${writer.id}/lifecycle`, { action: 'restore' })
  await sleep(550)
  assert.equal((await api(`/subbots/${writer.id}`)).lifecycleState, 'active')

  const unverified = await api('/subbots', { displayName: '空结果小毛球', projectIds: [project.id], lifecyclePolicy: 'ephemeral' })
  const missing = await api('/tasks', { originThreadId: origin.id, instanceId: unverified.id, projectId: project.id,
    goal: '生成 PDF 文件' })
  await eventually(async () => (await api(`/tasks/${missing.taskId}`)).task.status === 'awaiting_review')
  assert.equal((await api(`/subbots/${unverified.id}`)).lifecycleState, 'active')

  const blockedWriter = await api('/subbots', { displayName: '文件写入遇阻小毛球', projectIds: [project.id], lifecyclePolicy: 'ephemeral' })
  const failedWrite = await api('/tasks', { originThreadId: origin.id, instanceId: blockedWriter.id, projectId: project.id,
    goal: '更新本地结果' })
  await eventually(async () => (await api(`/tasks/${failedWrite.taskId}`)).task.status === 'partial')
  assert.ok(app.db.prepare(`SELECT 1 FROM messages WHERE taskId=? AND kind='tool'
    AND json_extract(data,'$.tool')='local_files_write' AND json_extract(data,'$.ok')=0`).get(failedWrite.taskId))
  assert.equal((await api(`/subbots/${blockedWriter.id}`)).lifecycleState, 'active')
})
