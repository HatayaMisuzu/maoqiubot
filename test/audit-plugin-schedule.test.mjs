import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../server/index.ts'
import { createThread } from '../server/tasks/index.ts'
import { pluginHost } from '../server/plugins/host.ts'
import { runRetrievalPipeline } from '../server/context/retrieval.ts'

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-audit-scope-'))
  let nowMs = Date.parse('2026-11-30T00:00:00.000Z')
  let app = startServer({
    dataDir: dir,
    port: 0,
    chat: true,
    clock: () => nowMs,
    chatProvider: options.chatProvider,
    desktop: { notify: () => {} }
  })
  await once(app.server, 'listening')
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const api = async (path, body, method) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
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
  return {
    dir,
    get app() { return app },
    api,
    advance(ms) { nowMs += ms }
  }
}

test('项目 A 检索器不会收到项目 B 或个人查询，包装器再次阻止越界输入', async t => {
  const f = await fixture(t)
  const projectA = await f.api('/projects', { name: '检索范围 A' })
  const projectB = await f.api('/projects', { name: '检索范围 B' })
  const threadA = createThread(f.app.db, f.dir, { instanceId: 'main', projectId: projectA.id, title: '项目 A 查询' })
  const threadB = createThread(f.app.db, f.dir, { instanceId: 'main', projectId: projectB.id, title: '项目 B 查询' })
  const personalThread = createThread(f.app.db, f.dir, { instanceId: 'main', title: '个人查询' })

  const pluginDir = join(f.dir, 'scoped-plugin-store')
  const plugins = pluginHost(pluginDir)
  await plugins.ready
  const manifest = {
    id: 'project-scope-retriever',
    name: 'Project scope retriever',
    version: '1.0.0',
    hostApi: 1,
    description: 'Records which project queries reach this retriever.',
    entry: 'index.mjs',
    capabilities: ['retrievers']
  }
  const staged = await plugins.stageDraft(new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['index.mjs', Buffer.from(`
      import { appendFileSync } from 'node:fs'
      import { join } from 'node:path'
      export function activate(ctx) {
        ctx.registerRetriever({
          id: 'scope',
          async retrieve(input) {
            appendFileSync(join(ctx.dataDir, 'queries.jsonl'), JSON.stringify({ query: input.query, projectId: input.projectId }) + '\\n')
            return []
          }
        })
      }
    `)]
  ]), new AbortController().signal, projectA.id)
  await plugins.manage({ action: 'activate', id: staged.id, digest: staged.digest, trustCode: true }, new AbortController().signal)

  const run = async thread => runRetrievalPipeline({
    db: f.app.db,
    dir: f.dir,
    thread,
    query: '检索回归触发查询内容',
    force: true,
    plugins
  })
  await run(threadB)
  await run(personalThread)
  await run(threadA)

  const callsPath = join(pluginDir, 'plugins', 'data', manifest.id, 'queries.jsonl')
  const calls = readFileSync(callsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls.map(call => call.projectId), [projectA.id])
  assert.equal(calls[0].query, '检索回归触发查询内容')

  const [aRetriever] = plugins.retrievers(projectA.id)
  assert.ok(aRetriever)
  assert.throws(
    () => aRetriever.retrieve({ query: '不应发送给 A 的 B 查询', projectId: projectB.id }),
    /项目范围插件不能检索其他项目或个人范围/
  )
  assert.throws(
    () => aRetriever.retrieve({ query: '不应发送给 A 的个人查询', projectId: null }),
    /项目范围插件不能检索其他项目或个人范围/
  )
  const afterOutOfScope = readFileSync(callsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(afterOutOfScope.length, 1)
})

test('项目范围包不能注册无法表达项目范围的全局扩展', async t => {
  const f = await fixture(t)
  const project = await f.api('/projects', { name: '全局扩展隔离' })
  const plugins = pluginHost(join(f.dir, 'global-contribution-scope'))
  await plugins.ready
  const contributions = [
    ['summarizers', "ctx.registerSummarizer({ id: 'scope', async summarize() { return {} } })"],
    ['embeddings', "ctx.registerEmbeddingProvider({ id: 'scope', model: 'fixture', async embed() { return [] } })"],
    ['condition_checkers', "ctx.registerConditionChecker({ id: 'scope', async check() { return { matched: false } } })"],
    ['event_adapters', "ctx.registerEventAdapter({ id: 'scope', eventTypes: ['fixture.event'] })"],
    ['events', "ctx.on('tool.finished', () => {})"]
  ]
  for (const [capability, registration] of contributions) {
    const staged = await plugins.stageDraft(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({
        id: 'scoped-' + capability.replaceAll('_', '-'), name: 'Scope regression ' + capability,
        description: 'Reject global contributions from a project-scoped package.',
        version: '1.0.0', hostApi: 1, entry: 'index.mjs', capabilities: [capability]
      }))],
      ['index.mjs', Buffer.from(`export function activate(ctx) { ${registration} }`)]
    ]), new AbortController().signal, project.id)
    await assert.rejects(
      plugins.manage({ action: 'activate', id: staged.id, digest: staged.digest, trustCode: true }, new AbortController().signal),
      /项目范围插件不能注册全局/,
      capability + ' must be rejected before another project can deliver input'
    )
  }
  assert.equal(plugins.summarizers().length, 0)
  assert.equal(plugins.embeddingProviders().length, 0)
  assert.equal(plugins.conditionCheckers().length, 0)
  assert.equal(plugins.eventAdapters().length, 0)
})

test('编辑计划执行方式会改变实际行为并建立所需工作话题', async t => {
  let providerCalls = 0
  const f = await fixture(t, {
    chatProvider: {
      name: 'schedule action switch fixture',
      async generate() {
        providerCalls++
        return { action: 'reply', text: 'agent-turn ran' }
      }
    }
  })
  const origin = await f.api('/threads/main')
  const dueAt = () => new Date(Date.parse('2026-11-30T00:00:00.000Z') + 60_000).toISOString()

  const agentToReminder = await f.api('/automations/schedules', {
    name: 'agent 改提醒',
    originThreadId: origin.id,
    actionKind: 'agent_turn',
    instruction: '改成不调用模型的提醒',
    triggerKind: 'once',
    triggerConfig: { runAt: dueAt() },
    notifyPolicy: 'silent'
  })
  assert.ok(agentToReminder.workThreadId)
  const savedReminder = await f.api(`/automations/schedules/${agentToReminder.id}`, {
    expectedRevision: agentToReminder.revision,
    actionKind: 'reminder'
  }, 'PATCH')
  assert.equal(savedReminder.actionKind, 'reminder')
  assert.equal(savedReminder.workThreadId, null)
  f.advance(61_000)
  await f.app.tickAutomation()
  assert.equal(providerCalls, 0)
  const reminderOccurrences = await f.api(`/automations/schedules/${agentToReminder.id}/occurrences`)
  assert.equal(reminderOccurrences.items[0].status, 'completed')

  const reminderToAgent = await f.api('/automations/schedules', {
    name: '提醒改 agent',
    originThreadId: origin.id,
    actionKind: 'reminder',
    instruction: '切换后应真实执行模型轮次',
    triggerKind: 'once',
    triggerConfig: { runAt: new Date(Date.parse('2026-11-30T00:01:01.000Z') + 60_000).toISOString() },
    notifyPolicy: 'silent'
  })
  assert.equal(reminderToAgent.workThreadId, null)
  const savedAgent = await f.api(`/automations/schedules/${reminderToAgent.id}`, {
    expectedRevision: reminderToAgent.revision,
    actionKind: 'agent_turn'
  }, 'PATCH')
  assert.equal(savedAgent.actionKind, 'agent_turn')
  assert.ok(savedAgent.workThreadId)
  assert.notEqual(savedAgent.workThreadId, origin.id)
  f.advance(61_000)
  await f.app.tickAutomation()
  const deadline = Date.now() + 3_000
  while (providerCalls === 0 && Date.now() < deadline) await delay(10)
  assert.equal(providerCalls, 1)
  const agentOccurrences = await f.api(`/automations/schedules/${reminderToAgent.id}/occurrences`)
  assert.equal(agentOccurrences.items[0].status, 'completed')
})
