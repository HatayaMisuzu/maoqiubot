import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { pluginHost } from '../server/plugins/host.ts'
import { toolCall } from '../server/chat/tools.ts'
import { nativeHubResource } from '../server/workbench/native-resource.ts'
import { saveAgentProvider, saveInstanceBinding } from '../server/agent-models/store.ts'

// Protocol fixture exercises production Tasks -> connector -> ACP. It is not
// evidence of a commercial model's inference or account quota.
const acp = String.raw`
const {createInterface}=require('node:readline');const {randomUUID}=require('node:crypto');
const {appendFileSync}=require('node:fs');
const write=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n');
const options=['work-mini','work-pro'];const sessions=new Map();
const config=currentValue=>({configOptions:[{id:'model',category:'model',type:'select',currentValue,options:options.map(value=>({value,name:value}))}]});
for await(const line of createInterface({input:process.stdin})){
 const q=JSON.parse(line),p=q.params??{},reply=result=>write({id:q.id,result});
 appendFileSync(process.env.MAOQIU_NATIVE_LOG,JSON.stringify({method:q.method})+'\n');
 if(q.method==='initialize')reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:true}}});
 if(q.method==='session/new'){
  const sessionId=randomUUID();sessions.set(sessionId,'work-mini');
  setTimeout(()=>reply({sessionId,...config('work-mini')}),Number(process.env.MAOQIU_PREPARE_DELAY??0));
 }
 if(q.method==='session/resume')reply({sessionId:p.sessionId,...config(sessions.get(p.sessionId)||'work-mini')});
 if(q.method==='session/set_config_option'){
  if(!options.includes(p.value)){write({id:q.id,error:{code:-32602,message:'unsupported model'}});continue}
  sessions.set(p.sessionId,p.value);reply(config(p.value));
 }
 if(q.method==='session/prompt'){
  write({method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Received authorized task using '+sessions.get(p.sessionId)}}}});
  reply({stopReason:'end_turn'});
 }
}
`

async function until(read, label) {
  const end = Date.now() + 15000
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(35) }
  assert.fail(label)
}

async function fixture(t, prepareDelay = 0, nativeMayChange = false) {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-native-hub-'))
  const dir = join(root, 'host'), home = join(root, 'native'), log = join(root, 'native.jsonl')
  mkdirSync(dir); mkdirSync(join(home, 'profiles', 'acp'), { recursive: true })
  const nativeConfig = join(home, 'profiles', 'acp', 'cordis.patch.yml')
  const nativeContent = '# Native user configuration must remain unchanged\n[]\n'
  writeFileSync(nativeConfig, nativeContent)
  const app = startServer({ port: 0, host: '127.0.0.1', dataDir: dir, chat: false })
  await once(app.server, 'listening')
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  const api = async (path, body, expected = 200) => {
    const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: {
      Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify({ ...body, requestId: crypto.randomUUID() }) : undefined })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  const catalog = await api('/chat/plugins/catalog')
  await api('/chat/plugins/catalog', { action: 'stage', ids: ['workboard', 'model-hub'],
    expectedDigests: Object.fromEntries(catalog.packages.map(p => [p.id, p.digest])) })
  for (const id of ['workboard', 'model-hub']) {
    const review = await api('/chat/plugins', { action: 'review', id })
    await api('/chat/plugins', { action: 'activate', id, digest: review.digest })
  }
  const config = join(dir, 'desktop-connector.json')
  writeFileSync(config, JSON.stringify({ url: base.replace('http:', 'ws:') + '/node', nodeId: 'local', stateDir: join(root, 'node'),
    instances: [{ id: 'native', name: 'Controlled native adapter', adapterKey: 'dsh', workspaceRef: root,
      env: { DSH_HOME: home, MAOQIU_NATIVE_LOG: log, MAOQIU_PREPARE_DELAY: String(prepareDelay) },
      command: process.execPath, args: ['--input-type=commonjs', '-e', '(async()=>{' + acp + '})()'] }] }))
  const child = spawn(process.execPath, ['connector/index.ts', config], { env: { ...process.env, NODE_TOKEN: app.auth.cfg.nodes.local },
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  let toolPlugins
  t.after(async () => {
    await toolPlugins?.close()
    if (child.connected) child.disconnect()
    await Promise.race([exited, delay(2000)])
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    const closing = app.close(); app.server.closeAllConnections(); await closing
    if (!nativeMayChange) assert.equal(readFileSync(nativeConfig, 'utf8'), nativeContent)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await until(async () => (await api('/instances')).find(i => i.id === 'native' && i.online), 'native connector not online')
  await api('/agent-models/providers')
  const main = await api('/threads/main')
  const channel = await api('/model-hub', { action: 'channel', details: { name: 'Existing controlled account', state: 'available', paid: false } })
  return { root, dir, app, api, main, channel, nativeConfig,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    async toolContext() {
      toolPlugins ??= pluginHost(dir); await toolPlugins.ready
      return { db: app.db, dir, plugins: toolPlugins, actor: 'user', thread: main, current: { id: 'owner-resource-request' },
        signal: new AbortController().signal, allowedInstances: [{ id: 'native', adapterKey: 'dsh' }], materials: [], attachmentIds: [] }
    }
  }
}

test('Model Hub native tool reads actual session options, registers route without applying settings, then production dispatch succeeds', async t => {
  const f = await fixture(t)
  const before = f.app.db.prepare("SELECT updatedAt FROM agent_providers WHERE id='dsh-native'").get().updatedAt
  const call = toolCall(await f.toolContext(), 'model_hub_manage', JSON.stringify({ action: 'provision_native', channelId: f.channel.id,
    details: { instanceId: 'native', name: 'Native work model', modelRef: 'work-pro' } }))
  assert.equal(call.confirm, false)
  const result = await call.execute()
  assert.equal(result.source, 'native_session_options')
  assert.equal(result.inferencePerformed, false)
  assert.equal(result.route.details.modelRef, 'work-pro')
  assert.equal(f.calls().some(c => c.method === 'session/prompt'), false)
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM agent_instance_bindings').get().n, 0)
  const provider = f.app.db.prepare("SELECT updatedAt,cachedAt,cachedModelsJson FROM agent_providers WHERE id='dsh-native'").get()
  assert.equal(provider.updatedAt, before, 'catalog refresh is not a provider configuration change')
  assert.ok(provider.cachedAt)
  assert.ok(JSON.parse(provider.cachedModelsJson).some(m => m.id === 'work-pro'))
  const direct = await f.api('/threads', { instanceId: 'native', modelId: 'work-pro', providerId: 'dsh-native' })
  assert.equal((await f.api('/threads/' + direct.id)).model.selected, 'work-pro')
  const item = await f.api('/workboard', { threadId: f.main.id, action: 'create', details: {
    title: 'Normal native task', objective: 'Review the authorized task metadata', criteria: ['Return a response'], routeId: result.route.id } })
  const dispatched = await f.api('/workboard', { threadId: f.main.id, action: 'dispatch', id: item.id, expectedRevision: item.revision })
  await until(() => f.app.db.prepare("SELECT id FROM runs WHERE id=? AND status='completed'").get(dispatched.result.runId), 'Hub-dispatched native task did not complete')
  assert.equal(f.app.db.prepare('SELECT routeId FROM model_hub_runs WHERE runId=?').get(dispatched.result.runId).routeId, result.route.id)
  assert.equal(f.calls().filter(c => c.method === 'session/prompt').length, 1)
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM runs WHERE instanceId='main'").get().n, 0)
})

test('A refused work API hands the same task to an ACP Agent, then another verified route opens a fresh native session', async t => {
  const f = await fixture(t)
  let requests = 0
  const endpoint = createServer((req, res) => { requests++; req.resume(); res.writeHead(403).end('{}') })
  endpoint.listen(0, '127.0.0.1')
  t.after(() => { endpoint.closeAllConnections(); endpoint.close() })
  await once(endpoint, 'listening')
  const model = (await f.api('/chat/models', { action: 'save', name: 'Rejected fixture', model: 'refused', sharePersonal: true,
    baseUrl: 'http://127.0.0.1:' + endpoint.address().port + '/v1', apiKey: 'fixture-key' })).models.find(m => m.model === 'refused')
  const apiInstance = await f.api('/instances/api', { modelId: model.id })
  await f.api(`/instances/${apiInstance.id}/settings`, { allowDelegate: true })
  const route = await f.api('/model-hub', { action: 'route', channelId: f.channel.id, details: { name: 'Refused work',
    enabled: true, instanceId: apiInstance.id, modelRef: model.id, modelVersion: 'refused' } })
  const nativeRoutes = []
  for (const modelRef of ['work-pro', 'work-mini']) nativeRoutes.push((await f.api('/model-hub', { action: 'provision_native',
    channelId: f.channel.id, details: { instanceId: 'native', modelRef, name: modelRef } })).route)
  const work = (b, status) => f.api('/workboard', { threadId: f.main.id, ...b }, status)
  const criterion = '核对实物与报告'
  let item = await work({ action: 'create', details: { title: '专业协作交接', objective: '整理核验结论', criteria: [criterion], routeId: route.id } })
  const dispatch = await work({ action: 'dispatch', id: item.id, expectedRevision: item.revision })
  const taskId = dispatch.result.taskId
  const response = await until(() => f.app.db.prepare("SELECT status,detail FROM commands WHERE runId=? AND kind='run' AND status IN ('failed','done','uncertain')")
    .get(dispatch.result.runId), '403 was not settled')
  assert.equal(f.app.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status, 'failed', response.detail)
  const choice = await f.api('/model-hub', { action: 'choose', details: { routeId: route.id } })
  assert.equal(choice.selected, null)
  assert.match(choice.excluded[0].reason, /403/)
  assert.equal(requests, 1)
  item = await work({ action: 'get', id: item.id })
  let previous = item.run.id
  let originalSession
  for (const candidate of nativeRoutes) {
    const next = await work({ action: 'continue', id: item.id, expectedRevision: item.revision, handoff: true,
      routeId: candidate.id, runId: previous, reason: '补充独立核对依据' })
    assert.equal(next.result.taskId, taskId)
    assert.equal(next.result.handoff.fromRunId, previous)
    await until(() => f.app.db.prepare("SELECT id FROM commands WHERE runId=? AND kind='run' AND status='done'").get(next.result.runId),
      'handed-off ACP prompt did not finish')
    const read = await f.api('/threads/' + next.result.workThreadId)
    assert.equal(read.model.current, candidate.details.modelRef)
    assert.ok(read.thread.sessionId)
    if (originalSession) assert.notEqual(read.thread.sessionId, originalSession)
    originalSession = read.thread.sessionId
    item = await work({ action: 'get', id: item.id })
    await work({ action: 'review', id: item.id, expectedRevision: item.revision, details: { runId: next.result.runId,
      checks: [{ criterion, met: false, evidence: '需要进一步核对' }] } })
    previous = next.result.runId
  }
  assert.equal(f.calls().filter(call => call.method === 'session/prompt').length, 2)
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM runs WHERE instanceId='main'").get().n, 0)
})

test('Native Hub registration refuses unavailable models/provider mismatch and does not publish a fabricated route', async t => {
  const f = await fixture(t)
  // A historically configured provider may contain stale/manual catalog items.
  // Those are not evidence that this newly opened native session supports them.
  await f.api('/agent-models/providers/dsh-native/models', { action: 'add', modelId: 'invented-model' })
  await f.api('/agent-models/instances/native/defaults', { providerId: 'dsh-native', defaultModel: null, defaultEffort: null })
  await f.api('/agent-models/instances/native/apply', {})
  const request = details => f.api('/model-hub', { action: 'provision_native', channelId: f.channel.id, details: { instanceId: 'native', ...details } }, 409)
  const failed = await request({ modelRef: 'invented-model' })
  assert.match(failed.error, /真实原生会话目录/)
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_routes').get().n, 0)
  const prepared = f.calls().filter(c => c.method === 'session/new').length
  const mismatch = await request({ providerId: 'different-provider' })
  assert.match(mismatch.error, /当前生效供应商/)
  assert.equal(f.calls().filter(c => c.method === 'session/new').length, prepared)
  const ctx = await f.toolContext(); ctx.allowedInstances = []
  const unauthorized = toolCall(ctx, 'model_hub_manage', JSON.stringify({ action: 'discover_native', details: { instanceId: 'native' } }))
  await assert.rejects(() => unauthorized.execute(), /不在授权范围/)
  assert.equal(f.calls().some(c => c.method === 'session/prompt'), false)
})

test('Native Hub discovery waits for real readback and refuses a busy instance or plugin removal during setup', async t => {
  const f = await fixture(t, 500)
  const pending = f.api('/model-hub', { action: 'provision_native', channelId: f.channel.id, details: { instanceId: 'native' } }, 409)
  await until(() => f.app.db.prepare("SELECT id FROM runs WHERE instanceId='native' AND status IN ('queued','running')").get(), 'native prepare did not start')
  const busy = await f.api('/model-hub', { action: 'discover_native', details: { instanceId: 'native' } }, 409)
  assert.match(busy.error, /实例忙/)
  await f.api('/chat/plugins', { action: 'disable', id: 'model-hub' })
  assert.match((await pending).error, /资源中心已停用/)
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_routes').get().n, 0)
  assert.equal(f.calls().some(c => c.method === 'session/prompt'), false)
})

test('Native Hub configuration reuses the existing apply and reload path before publishing the actual session route', async t => {
  const f = await fixture(t)
  saveInstanceBinding(f.app.db, f.dir, { instanceId: 'native', adapterKey: 'dsh', providerId: 'dsh-native',
    applyState: 'failed', isolatedReason: 'Controlled previous configuration failure; explicit reapply is required' })
  const result = await f.api('/model-hub', { action: 'configure_native', channelId: f.channel.id,
    details: { instanceId: 'native', providerId: 'dsh-native', modelRef: 'work-pro' } })
  assert.equal(result.configuration.applied, true)
  assert.equal(result.configuration.applyState, 'applied')
  assert.equal(result.route.details.providerId, 'dsh-native')
  assert.equal(result.route.details.modelRef, 'work-pro')
  assert.equal(result.source, 'native_session_options')
  assert.equal(result.inferencePerformed, false)
  const binding = f.app.db.prepare('SELECT appliedBindingJson FROM agent_instance_bindings WHERE instanceId=?').get('native')
  assert.equal(JSON.parse(binding.appliedBindingJson).providerId, 'dsh-native')
  assert.equal(f.app.db.prepare('SELECT isolatedReason FROM agent_instance_bindings WHERE instanceId=?').get('native').isolatedReason, null)
  assert.equal(f.calls().some(c => c.method === 'session/prompt'), false)
})

test('Native Hub configuration preserves pending busy work and restores files on an existing apply failure', async t => {
  const f = await fixture(t, 500)
  const context = await f.toolContext()
  const pending = f.api('/model-hub', { action: 'discover_native', details: { instanceId: 'native' } }, 409)
  await until(() => f.app.db.prepare("SELECT id FROM runs WHERE instanceId='native' AND status IN ('queued','running')").get(), 'prepare not started')
  let reloads = 0
  const deferred = await nativeHubResource(f.app.db, f.dir, context.plugins, null,
    { action: 'configure_native', channelId: f.channel.id, details: { instanceId: 'native', providerId: 'dsh-native' } },
    new Set(['native']), undefined, { reloadInstance: async () => { reloads++; throw Error('busy work must not reload') } })
  assert.equal(deferred.state, 'pending_apply')
  assert.equal(deferred.configuration.deferred, true)
  assert.equal(deferred.route, null)
  assert.equal(reloads, 0)
  assert.match((await pending).error, /配置或运行范围已变化/)
  saveAgentProvider(f.app.db, f.dir, { id: 'configured-work', adapterKey: 'dsh', name: 'Saved work provider',
    authMode: 'env_key', envKeyName: 'XIAOMAOQIU_TEST_NATIVE_KEY', baseUrl: 'https://example.com/v1',
    protocol: 'openai-compatible', models: [{ id: 'work-pro' }], defaultModel: 'work-pro' })
  let observedWrittenConfiguration = false
  const failed = await nativeHubResource(f.app.db, f.dir, context.plugins, null,
    { action: 'configure_native', channelId: f.channel.id, details: { instanceId: 'native', providerId: 'configured-work' } },
    new Set(['native']), undefined, { reloadInstance: async () => {
      observedWrittenConfiguration = readFileSync(f.nativeConfig, 'utf8').includes('https://example.com/v1')
      return { ok: false, error: 'controlled handshake failure' }
    } })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.configuration.rolledBack, true)
  assert.equal(observedWrittenConfiguration, true)
  assert.match(failed.configuration.message, /controlled handshake failure/)
  assert.equal(failed.route, null)
  assert.equal(f.app.db.prepare('SELECT count(*) n FROM model_hub_routes').get().n, 0)
  assert.equal(f.calls().some(c => c.method === 'session/prompt'), false)
})

test('Native Hub configures a saved compatible supplier with the existing native writer and reads the reloaded session', async t => {
  const f = await fixture(t, 0, true)
  saveAgentProvider(f.app.db, f.dir, { id: 'saved-work', adapterKey: 'dsh', name: 'Saved compatible supplier',
    authMode: 'env_key', envKeyName: 'XIAOMAOQIU_TEST_NATIVE_KEY', baseUrl: 'https://example.com/v1',
    protocol: 'openai-compatible', models: [{ id: 'work-pro' }], defaultModel: 'work-pro' })
  const configured = await f.api('/model-hub', { action: 'configure_native', channelId: f.channel.id,
    details: { instanceId: 'native', providerId: 'saved-work', modelRef: 'work-pro' } })
  assert.equal(configured.configuration.applied, true)
  assert.equal(configured.route.details.providerId, 'saved-work')
  assert.equal(configured.route.details.modelRef, 'work-pro')
  assert.equal(configured.inferencePerformed, false)
  const actual = readFileSync(f.nativeConfig, 'utf8')
  assert.match(actual, /https:\/\/example.com\/v1/)
  assert.match(actual, /XIAOMAOQIU_TEST_NATIVE_KEY/)
  assert.match(actual, /provider: saved-work/)
  assert.match(actual, /model: work-pro/)
  assert.ok(f.calls().some(c => c.method === 'session/new'))
  assert.equal(f.calls().some(c => c.method === 'session/prompt'), false)
})
