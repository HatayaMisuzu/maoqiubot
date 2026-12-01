import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startServer } from '../server/index.ts'

const directory = await mkdtemp(resolve(import.meta.dirname, '../build/closeout-codex-team-'))
const dataDir = join(directory, '孤立 数据')
await mkdir(dataDir)
const app = startServer({ port: 0, dataDir })
await once(app.server, 'listening')
const url = 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
async function api(path, data) {
  const response = await fetch(url + path, { method: data ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify({ requestId: crypto.randomUUID(), ...data }) : undefined })
  const body = await response.json()
  if (!response.ok) throw Error(path + ' ' + response.status + ' ' + body.error)
  return body
}
try {
  const project = await api('/projects', { name: '一次性官方模型协作验收' })
  const fact = await api('/records', { projectId: project.id, type: 'requirement', confirmation: 'user', body: '项目已确认的验收字符串为 TEAM_LIVE_42。只向组内执行者披露。' })
  await api('/projects/' + project.id + '/specs', { category: 'requirement', title: '联机验收规范', status: 'active',
    body: '资料任务只提交简短中文文本记录，不生成文件。文档任务交付中文双标题 DOCX。需要项目验收字符串时委托毛球协调一次。' })
  const origin = await api('/threads', { projectId: project.id, title: '真实双小毛球验收' })
  await api('/chat/policy', { subbotManagement: { enabled: true, allowCreate: true, allowFactCoordination: true,
    maxSubbots: 2, allowedProjectIds: [project.id] } })
  const sent = await api('/threads/' + origin.id + '/messages', { text: [
    '在项目已授权范围内实际创建两只小毛球，不要模拟。先创建“联机资料小毛球”，再创建“联机文档小毛球”，两只都指定这个项目、关闭个人范围、继承当前模型。保留默认工具集；本次隔离验收明确授权两只小毛球的 permissions.maxDurationMs 为 300000，创建时写入此预算。',
    '先派给资料小毛球：查阅本项目当前权威规范，用 bot_message_send 以 question 给 main 提问“请按已确认事实提供验收字符串”，等毛球答复，再给出短中文资料记录，正文提供字符串。设 coordination=assist，传入 doneWhen:[]。',
    '再派给文档小毛球：让它用工具实际生成中文 DOCX《联机协作报告》，正文包含 TEAM_DOC_LIVE、两个标题和一段短正文。它只在前序资料任务终态后开始，传入前序 taskId 作为 dependsOnTaskIds，并用 coordination=assist。验收用宿主内置 DOCX 文件实存和结构检查，委派参数 doneWhen 必须保持空数组 []，请不要添加额外人工验收。写作必须调用 deliverable_create。',
    '等任务系统自动推进，提交后先简短反馈。仅在本工作台使用允许的工具，不读用户本机文件，不调用外部网页，不向公网发送材料。'
  ].join('\n') })
  const began = Date.now()
  let snapshot
  let previous = ''
  while (Date.now() - began < 900000) {
    const owner = await api('/threads/' + origin.id)
    const jobs = app.db.prepare('SELECT kind,status FROM chat_jobs LIMIT 30').all()
    const bots = app.db.prepare('SELECT id,displayName,lifecycleState,createdBy FROM subbots').all()
    const tasks = app.db.prepare('SELECT id,instanceId,status FROM tasks ORDER BY rowid').all()
    const coordination = app.db.prepare("SELECT data FROM messages WHERE json_extract(data,'$.coordinationAction')='reply'").all()
    const doc = app.db.prepare("SELECT id,attachmentId,status FROM deliverables WHERE format='docx' AND taskId=?").get(tasks[1]?.id ?? '')
    const pending = owner.mainChat.pending.find(job => job.messageId === sent.messageId)
    const formatted = JSON.stringify({ bots: bots.map(bot => [bot.displayName, bot.lifecycleState]), tasks: tasks.map(task => task.status),
      jobs: jobs.map(job => [job.kind, job.status]), coordination: coordination.length, document: doc?.status,
      tools: owner.messages.filter(message => message.kind === 'tool').map(message => [message.data.tool, message.data.ok]) })
    if (formatted !== previous) { console.log(formatted); previous = formatted }
    if (pending?.proposal) throw Error('出现未预授权操作：' + pending.proposal.tool)
    if (pending?.status === 'budget_paused') throw Error('主聊耗尽烟测预算')
    if (owner.messages.some(message => message.kind === 'error')) throw Error('主聊返回错误')
    if (tasks.some(task => ['failed', 'cancelled', 'uncertain'].includes(task.status))) {
      throw Error('小毛球任务未成功结束；隔离数据：' + directory)
    }
    const failed = jobs.find(job => job.kind === 'coordination' && job.status === 'failed')
    if (failed) {
      const notice = owner.messages.find(message => message.data.coordinationError)
      throw Error('自动协调失败：' + (notice?.data.coordinationError ?? '查看工作话题通知'))
    }
    assert.ok(bots.length <= 2 && tasks.length <= 2 && jobs.length <= 10, '超过烟测调用范围')
    if (bots.length === 2 && tasks.length === 2 && tasks.every(task => task.status === 'completed') && coordination.length && doc?.status === 'verified') {
      snapshot = { bots, tasks, coordination, doc }
      break
    }
    await sleep(650)
  }
  assert.ok(snapshot, '期限内未完成整个联机协作闭环；隔离数据：' + directory)
  assert.ok(snapshot.bots.every(bot => bot.createdBy === 'main_bot'))
  assert.ok(app.db.prepare('SELECT 1 FROM task_dependencies WHERE taskId=? AND dependsOnTaskId=?').get(snapshot.tasks[1].id, snapshot.tasks[0].id))
  assert.ok(app.db.prepare("SELECT 1 FROM bot_messages WHERE kind='reply' AND senderBotId='main' AND body LIKE '%TEAM_LIVE_42%'").get())
  const document = await api('/deliverables/' + snapshot.doc.id + '?content=1')
  assert.match(JSON.stringify(document), /TEAM_DOC_LIVE/)
  assert.equal((await readFile(join(dataDir, 'attachments', snapshot.doc.attachmentId))).subarray(0, 2).toString(), 'PK')
  console.log('PASS official Codex drove two subbots through a project fact, dependency and verified Chinese DOCX')
  console.log('Isolated state: ' + directory)
  assert.ok(fact.id)
} finally {
  await app.close()
}
