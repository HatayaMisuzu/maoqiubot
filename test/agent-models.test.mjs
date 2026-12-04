import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  applyInstanceBinding,
  deleteAgentProvider,
  discoverAgentModels,
  getInstanceBinding,
  listAgentProviders,
  manageProviderModels,
  previewLegacyMigration,
  readCodexNativeConfig,
  readConnectorInstanceHints,
  resetAgentSelectionOrBinding,
  resolveAgentExecutionPlan,
  rollbackInstanceBinding,
  runLegacyMigration,
  saveAgentProvider,
  selectThreadOrRunModel,
  testAgentInstance,
  updateInstanceDefaults
} from '../server/agent-models/index.ts'
import { openDatabase } from '../server/db/index.ts'
import { startServer } from '../server/index.ts'
import { forbiddenSubbotTools } from '../server/subbots/index.ts'
import { toolCall, toolsFor } from '../server/chat/tools.ts'
import { Codex } from '../connector/adapters/codex.ts'
import { Acp } from '../connector/adapters/acp.ts'

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-agent-models-'))
  const db = openDatabase(dir)
  t.after(() => {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, db }
}

function seedInstance(db, { id, name = id, adapterKey = 'codex', workspaceRef = 'E:\\repo', online = 1, capabilities = {} }) {
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'local', name, adapterKey, workspaceRef, JSON.stringify(['run', 'prepare', 'cancel', 'answer']),
    new Date().toISOString(), online, JSON.stringify(capabilities), 'default', 'a'.repeat(64)
  )
}

test('供应商目录独立于多目录哈希，凭据按域名绑定且不落 SQLite 明文', t => {
  const { dir, db } = makeEnv(t)
  const saved = saveAgentProvider(db, dir, {
    name: '自定义 Codex 中转',
    adapterKey: 'codex',
    authMode: 'api_key',
    baseUrl: 'https://relay-a.example.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-super-secret-alpha-1234',
    defaultModel: 'gpt-5-codex',
    defaultEffort: 'high',
    models: ['gpt-5-codex', 'o3-mini']
  })
  assert.equal(saved.created, true)
  assert.equal(saved.provider.hasCredential, true)
  assert.equal(JSON.stringify(saved).includes('sk-super-secret'), false)

  // Verify SQLite never stores raw secret
  const rawRow = db.prepare('SELECT * FROM agent_providers WHERE id=?').get(saved.provider.id)
  assert.equal(JSON.stringify(rawRow).includes('sk-super-secret'), false)

  // Changing endpoint origin clears old credential so it is never sent to a new domain
  const updated = saveAgentProvider(db, dir, {
    id: saved.provider.id,
    name: '自定义 Codex 中转',
    adapterKey: 'codex',
    baseUrl: 'https://relay-b.example.com/v1'
  })
  assert.equal(updated.credentialClearedOnOriginChange, true)
  assert.equal(updated.provider.hasCredential, false)

  // Built-in providers cannot be deleted
  assert.throws(() => deleteAgentProvider(db, dir, 'codex-official'), /不可删除/)

  // Catalog remains intact regardless of connector DSH/Hermes home changes
  const hintsA = [
    { id: 'codex-1', adapterKey: 'codex', configurationHome: join(dir, 'codex-a') },
    { id: 'dsh-1', adapterKey: 'dsh', configurationHome: join(dir, 'dsh-a') }
  ]
  const hintsB = [
    { id: 'codex-1', adapterKey: 'codex', configurationHome: join(dir, 'codex-a') },
    { id: 'dsh-1', adapterKey: 'dsh', configurationHome: join(dir, 'dsh-changed') }
  ]
  seedInstance(db, { id: 'codex-1', adapterKey: 'codex' })
  updateInstanceDefaults(db, dir, { instanceId: 'codex-1', providerId: saved.provider.id, defaultModel: 'gpt-5-codex' })
  const planA = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-1', connectorHints: hintsA })
  const planB = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-1', connectorHints: hintsB })
  assert.equal(planA.savedIntent.providerId, saved.provider.id)
  assert.equal(planB.savedIntent.providerId, saved.provider.id)
})

test('模型发现成功缓存、失败不清空旧缓存、支持手动增删停用与禁用拦截', async t => {
  const { dir, db } = makeEnv(t)
  const { provider } = saveAgentProvider(db, dir, {
    name: 'HTTP 发现供应商',
    adapterKey: 'codex',
    authMode: 'api_key',
    baseUrl: 'https://models.example.com/v1',
    apiKey: 'sk-test-discover-9999'
  })

  const okFetch = async (url, init) => {
    assert.equal(url, 'https://models.example.com/v1/models')
    assert.equal(init.headers.Authorization, 'Bearer sk-test-discover-9999')
    return {
      ok: true,
      status: 200,
      async json() { return { data: [{ id: 'gpt-5-codex' }, { id: 'gpt-5-mini' }] } }
    }
  }
  const first = await discoverAgentModels(db, dir, { providerId: provider.id }, { fetchFn: okFetch })
  assert.equal(first.ok, true)
  assert.equal(first.models.length, 2)

  // Subsequent failure MUST keep cached models intact
  const failFetch = async () => ({ ok: false, status: 503, async json() { return {} } })
  const second = await discoverAgentModels(db, dir, { providerId: provider.id }, { fetchFn: failFetch })
  assert.equal(second.ok, false)
  assert.match(second.error, /503/)
  assert.equal(second.models.length, 2)

  // Manual add + disable blocks selecting disabled model
  manageProviderModels(db, dir, provider.id, 'add', { model: { id: 'custom-preview', label: 'Custom Preview' } })
  manageProviderModels(db, dir, provider.id, 'disable', { modelId: 'gpt-5-mini' })
  seedInstance(db, { id: 'codex-1', adapterKey: 'codex' })
  updateInstanceDefaults(db, dir, { instanceId: 'codex-1', providerId: provider.id })

  const plan = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-1', requestedProviderId: provider.id })
  assert.ok(plan.availableModels.some(m => m.id === 'custom-preview' && !m.disabled))
  assert.throws(
    () => selectThreadOrRunModel(db, dir, { instanceId: 'codex-1', providerId: provider.id, modelId: 'gpt-5-mini' }),
    /已停用/
  )
})

test('局部安全应用：写入原子 TOML 保留原段、忙碌挂起 pending_apply、失败自动回滚且支持手动回滚', async t => {
  const { dir, db } = makeEnv(t)
  const codexHome = join(dir, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  const originalToml = [
    '# 用户原有注释',
    'model_provider = "legacy"',
    'model = "old-model"',
    '',
    '[mcp_servers.docs]',
    'command = "node"',
    'args = ["docs.js"]',
    ''
  ].join('\n')
  writeFileSync(join(codexHome, 'config.toml'), originalToml, 'utf8')
  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: 'old-key' }), 'utf8')

  const { provider: provA } = saveAgentProvider(db, dir, {
    name: '中转 A',
    adapterKey: 'codex',
    authMode: 'api_key',
    baseUrl: 'https://relay-a.example.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-relay-a-secret',
    defaultModel: 'gpt-5-codex',
    defaultEffort: 'high'
  })
  const { provider: provB } = saveAgentProvider(db, dir, {
    name: '中转 B',
    adapterKey: 'codex',
    authMode: 'api_key',
    baseUrl: 'https://relay-b.example.com/v1',
    wireApi: 'responses',
    apiKey: 'sk-relay-b-secret',
    defaultModel: 'gpt-5-pro',
    defaultEffort: 'xhigh'
  })

  seedInstance(db, { id: 'codex-1', adapterKey: 'codex', online: 1 })
  seedInstance(db, { id: 'dsh-1', adapterKey: 'dsh', online: 1 })
  const hints = [
    { id: 'codex-1', adapterKey: 'codex', configurationHome: codexHome, codexProviderMode: 'native' },
    { id: 'dsh-1', adapterKey: 'dsh', configurationHome: join(dir, 'dsh-home') }
  ]

  // 1. Busy instance defers to pending_apply without touching config.toml or interrupting run
  db.prepare(`INSERT INTO threads(id,title,instanceId,projectId,taskId,sessionId,createdAt,kind,state,source,lastActivity)
    VALUES('th-busy','busy','codex-1',NULL,NULL,NULL,?, 'native','active','direct',?)`).run(new Date().toISOString(), new Date().toISOString())
  db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,nativeRunId,pendingRequest,createdAt)
    VALUES('run-busy','th-busy',NULL,'codex-1','running',NULL,NULL,?)`).run(new Date().toISOString())

  updateInstanceDefaults(db, dir, { instanceId: 'codex-1', providerId: provA.id, defaultModel: 'gpt-5-codex', defaultEffort: 'high' })
  const deferred = await applyInstanceBinding(db, dir, 'codex-1', {
    reloadInstance: async () => { throw Error('should not reload while busy') }
  }, { connectorHints: hints })
  assert.equal(deferred.applied, false)
  assert.equal(deferred.deferred, true)
  assert.equal(deferred.applyState, 'pending_apply')
  assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), originalToml)

  // 2. Finish run -> apply succeeds, only codex-1 reloads (dsh-1 untouched!), MCP section preserved
  db.prepare("UPDATE runs SET status='completed' WHERE id='run-busy'").run()
  const reloaded = []
  const appliedA = await applyInstanceBinding(db, dir, 'codex-1', {
    reloadInstance: async instanceId => {
      reloaded.push(instanceId)
      return { ok: true, models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }
    }
  }, { connectorHints: hints })
  assert.equal(appliedA.applied, true)
  assert.deepEqual(reloaded, ['codex-1'])
  const tomlAfterA = readFileSync(join(codexHome, 'config.toml'), 'utf8')
  assert.match(tomlAfterA, /\[mcp_servers\.docs\]/)
  assert.match(tomlAfterA, /# 用户原有注释/)
  assert.match(tomlAfterA, /base_url = "https:\/\/relay-a\.example\.com\/v1"/)
  assert.match(tomlAfterA, /model_reasoning_effort = "high"/)

  // 3. Apply B with simulated reload failure -> automatically rolls back config.toml & auth.json to A
  updateInstanceDefaults(db, dir, { instanceId: 'codex-1', providerId: provB.id, defaultModel: 'gpt-5-pro', defaultEffort: 'xhigh' })
  const failedB = await applyInstanceBinding(db, dir, 'codex-1', {
    reloadInstance: async () => ({ ok: false, error: '上游握手失败' })
  }, { connectorHints: hints })
  assert.equal(failedB.applied, false)
  assert.equal(failedB.rolledBack, true)
  assert.equal(failedB.applyState, 'failed')
  assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), tomlAfterA)

  // 4. Manual rollback restores previousBinding (provA) cleanly
  const rolledBack = await rollbackInstanceBinding(db, dir, 'codex-1', {
    reloadInstance: async () => ({ ok: true })
  }, { connectorHints: hints })
  assert.equal(rolledBack.applied, true)
  assert.equal(getInstanceBinding(db, 'codex-1').providerId, provA.id)

  // 5. Native config read surfaces project .codex/config.toml override conflict
  const projDir = join(dir, 'repo-override')
  mkdirSync(join(projDir, '.codex'), { recursive: true })
  writeFileSync(join(projDir, '.codex', 'config.toml'), 'model = "override-model"\n', 'utf8')
  const nativeSummary = readCodexNativeConfig(codexHome, projDir)
  assert.equal(nativeSummary.projectOverrides.filter(item => item.path === join(projDir, '.codex', 'config.toml')).length, 1)
  assert.equal(nativeSummary.projectOverrides[0].path, join(projDir, '.codex', 'config.toml'))
  assert.equal(nativeSummary.projectOverrides[0].model, 'override-model')
})

test('优先级解析、临时覆盖隔离、共享目录告警与分层验证', async t => {
  const { dir, db } = makeEnv(t)
  const sharedHome = join(dir, 'shared-codex')
  mkdirSync(sharedHome, { recursive: true })
  seedInstance(db, { id: 'codex-a', adapterKey: 'codex', online: 1, capabilities: { version: '1.2.3', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] } })
  seedInstance(db, { id: 'codex-b', adapterKey: 'codex', online: 1 })
  db.prepare(`INSERT INTO threads(id,title,instanceId,projectId,taskId,sessionId,createdAt,kind,state,source,lastActivity)
    VALUES('th-1','t','codex-a',NULL,NULL,NULL,?, 'native','active','direct',?)`).run(new Date().toISOString(), new Date().toISOString())

  updateInstanceDefaults(db, dir, { instanceId: 'codex-a', providerId: 'codex-official', defaultModel: 'gpt-5-codex', defaultEffort: 'medium' })
  await applyInstanceBinding(db, dir, 'codex-a', {}, {
    connectorHints: [
      { id: 'codex-a', adapterKey: 'codex', configurationHome: sharedHome, codexProviderMode: 'official' },
      { id: 'codex-b', adapterKey: 'codex', configurationHome: sharedHome, codexProviderMode: 'official' }
    ]
  })
  // Thread override MUST NOT overwrite persistent instance defaults
  selectThreadOrRunModel(db, dir, { instanceId: 'codex-a', threadId: 'th-1', modelId: 'gpt-5-codex', reasoningEffort: 'high', scope: 'thread' })
  assert.equal(getInstanceBinding(db, 'codex-a').defaultEffort, 'medium')

  const hints = [
    { id: 'codex-a', adapterKey: 'codex', configurationHome: sharedHome, codexProviderMode: 'official' },
    { id: 'codex-b', adapterKey: 'codex', configurationHome: sharedHome, codexProviderMode: 'official' }
  ]
  const fromThread = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-a', threadId: 'th-1', connectorHints: hints })
  assert.equal(fromThread.resolved.reasoningEffort, 'high')
  assert.equal(fromThread.sources.reasoningEffort, 'thread_override')
  assert.deepEqual(fromThread.sharedHomeInstances, ['codex-b'])

  const fromRun = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-a', threadId: 'th-1', requestedEffort: 'xhigh', connectorHints: hints })
  assert.equal(fromRun.resolved.reasoningEffort, 'xhigh')
  assert.equal(fromRun.sources.reasoningEffort, 'explicit_request')

  // Reset thread clears thread override without changing instance binding
  resetAgentSelectionOrBinding(db, dir, { instanceId: 'codex-a', threadId: 'th-1', scope: 'thread' })
  const afterReset = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-a', threadId: 'th-1', connectorHints: hints })
  assert.equal(afterReset.resolved.reasoningEffort, 'medium')
  assert.equal(afterReset.sources.reasoningEffort, 'applied_instance_binding')

  // Layered tests: handshake passes, inference fails honestly without probe, succeeds & verifies with probe
  const hs = await testAgentInstance(db, dir, { instanceId: 'codex-a', kind: 'handshake' })
  assert.equal(hs.ok, true)
  const noProbe = await testAgentInstance(db, dir, { instanceId: 'codex-a', kind: 'inference' })
  assert.equal(noProbe.ok, false)
  assert.equal(noProbe.errorCode, 'INFERENCE_PROBE_UNAVAILABLE')
  const withProbe = await testAgentInstance(db, dir, { instanceId: 'codex-a', kind: 'inference' }, {
    runInferenceProbe: async () => ({ ok: true, message: 'OK', effectiveModel: 'gpt-5-codex', effectiveEffort: 'medium', modelConfirmed: true, providerConfirmed: true, effortConfirmed: true })
  })
  assert.equal(withProbe.ok, true)
  assert.equal(getInstanceBinding(db, 'codex-a').applyState, 'verified')
})

test('Codex 适配器支持 model/list 分页、错误透出、自定义模型与 effort 透传及 rerouted 回执', async () => {
  const adapter = Object.create(Codex.prototype)
  adapter.instance = { id: 'codex-1', name: 'Codex', adapterKey: 'codex', workspaceRef: process.cwd(), codexProviderMode: 'native', command: 'codex', args: [] }
  adapter.active = new Map()
  adapter.sessions = new Set(['sess-1'])
  adapter.sessionModels = new Map()
  adapter.sessionEfforts = new Map()
  adapter.models = []
  adapter.effortOptions = ['low', 'medium', 'high', 'xhigh']
  adapter.endings = new Map()
  adapter.starts = new Map()
  adapter.turnUsage = new WeakMap()
  adapter.reroutedModel = new WeakMap()
  adapter.confirmedModel = new WeakMap()
  adapter.confirmedEffort = new WeakMap()
  adapter.turnStartTimeoutMs = 5000
  adapter.finish = () => {}

  const rpcCalls = []
  const rpc = Object.assign(new EventEmitter(), {
    async request(method, params) {
      rpcCalls.push({ method, params })
      if (method === 'initialize') return { userAgent: 'codex-test/1.0' }
      if (method === 'config/read') return { config: { model_provider: 'relay', model: 'manual-codex-v1', model_providers: { relay: { base_url: 'https://relay.example.com/v1' } } } }
      if (method === 'account/read') return { account: { type: 'apiKey' }, requiresOpenaiAuth: false }
      if (method === 'model/list') {
        if (!params.cursor) return { data: [{ model: 'm-page-1', displayName: 'Model 1', supportedReasoningEfforts: ['low', 'high'] }], nextCursor: 'c2' }
        return { data: [{ model: 'm-page-2', displayName: 'Model 2' }], nextCursor: null }
      }
      if (method === 'turn/start') return { turn: { id: 'turn-1' } }
      throw Object.assign(Error('missing field threadId'), { code: -32602 })
    },
    async write() {},
    send() {}
  })
  adapter.rpc = rpc

  const caps = await adapter.probe()
  assert.equal(caps.models.some(m => m.id === 'm-page-1'), true)
  assert.equal(caps.models.some(m => m.id === 'm-page-2'), true)
  assert.equal(caps.models.some(m => m.id === 'manual-codex-v1'), true)
  assert.equal(caps.modelListError, undefined)

  // Run with custom manual model ID (not in model/list!) + reasoningEffort='high'
  const emitted = []
  const runObj = {
    command: { id: 'c1', runId: 'r1', threadId: 't1', instanceId: 'codex-1', kind: 'run', payload: { modelId: 'custom-unlisted-model', reasoningEffort: 'high' } },
    sessionId: 'sess-1',
    emit(kind, data) { emitted.push({ kind, data }) }
  }
  const runPromise = adapter.run(runObj, { text: 'hello', files: [] })
  await new Promise(r => setTimeout(r, 20))
  const startCall = rpcCalls.find(c => c.method === 'turn/start')
  assert.equal(startCall.params.model, 'custom-unlisted-model')
  assert.equal(startCall.params.effort, 'high')

  // Simulate model/rerouted and turn/completed
  adapter.incoming({ method: 'model/rerouted', params: { threadId: 'sess-1', turnId: 'turn-1', fromModel: 'custom-unlisted-model', toModel: 'fallback-model' } })
  adapter.incoming({ method: 'turn/completed', params: { threadId: 'sess-1', turn: { id: 'turn-1', status: 'completed' } } })
  await runPromise

  const reroutedState = emitted.find(e => e.kind === 'model_state' && e.data.rerouted === true)
  assert.ok(reroutedState)
  assert.equal(reroutedState.data.current, 'fallback-model')
  assert.equal(reroutedState.data.requestedModel, 'custom-unlisted-model')
})

test('ACP 适配器保留 DSH JSON 元组 wire ID，支持推理强度配置项并在不支持时显式报错', async () => {
  const adapter = Object.create(Acp.prototype)
  adapter.instance = { id: 'dsh-1', name: 'DSH', adapterKey: 'dsh', workspaceRef: process.cwd(), command: 'dsh', args: [] }
  adapter.active = new Map()
  adapter.sessions = new Set(['s-1'])
  adapter.accepted = new Set()
  adapter.messages = new Map()
  adapter.cancelBeforePrompt = new Set()
  adapter.selectingModel = new Map()
  adapter.modelPermissions = new Map()
  adapter.finish = () => {}

  const tupleId = '["openai","gpt-5"]'
  const setCalls = []
  adapter.rpc = {
    async request(method, params) {
      if (method === 'session/set_config_option') {
        setCalls.push(params)
        return {
          configOptions: [
            { id: 'model', category: 'model', type: 'select', currentValue: params.configId === 'model' ? params.value : tupleId, options: [{ value: tupleId, name: 'GPT-5' }] },
            { id: 'reasoning_effort', category: 'reasoning', type: 'select', currentValue: params.configId === 'reasoning_effort' ? params.value : 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }
          ]
        }
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    },
    async write() {},
    send() {}
  }

  // Prime state with DSH JSON tuple + reasoning option
  adapter.modelState = new Map([['s-1', {
    configId: 'model',
    current: null,
    options: [{ id: tupleId, label: 'GPT-5 · openai' }],
    effortConfigId: 'reasoning_effort',
    currentEffort: 'medium',
    effortOptions: ['medium', 'high']
  }]])

  const emitted = []
  await adapter.run({
    command: { id: 'c1', runId: 'r1', threadId: 't1', instanceId: 'dsh-1', kind: 'run', payload: { modelId: tupleId, reasoningEffort: 'high' } },
    sessionId: 's-1',
    emit(k, d) { emitted.push({ k, d }) }
  }, { text: 'hi', files: [] })

  assert.equal(setCalls.length, 2)
  assert.equal(setCalls[0].value, tupleId)
  assert.equal(setCalls[1].value, 'high')

  // When ACP session does NOT advertise reasoning option (e.g. Hermes), requesting effort must fail explicitly
  adapter.modelState.set('s-2', { configId: 'model', current: 'hermes-default', options: [{ id: 'hermes-default', label: 'Hermes' }] })
  await assert.rejects(
    () => adapter.run({
      command: { id: 'c2', runId: 'r2', threadId: 't2', instanceId: 'hermes-1', kind: 'run', payload: { reasoningEffort: 'high' } },
      sessionId: 's-2',
      emit() {}
    }, { text: 'hi', files: [] }),
    /未声明推理强度选项/
  )
})

test('毛球 agent_model_manage 工具与 task_delegate 完整串联，且严格执行权限与子 Bot 边界', async t => {
  const { dir, db } = makeEnv(t)
  assert.equal(forbiddenSubbotTools.has('agent_model_manage'), true)

  seedInstance(db, { id: 'codex-1', name: 'Codex 助手', adapterKey: 'codex', workspaceRef: dir, online: 1, capabilities: { models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] } })
  seedInstance(db, { id: 'codex-unauth', name: '未授权 Codex', adapterKey: 'codex', workspaceRef: dir, online: 1 })
  const mainThreadRow = db.prepare("SELECT id FROM threads WHERE kind='main' LIMIT 1").get()
  const mainThreadId = String(mainThreadRow.id)
  db.prepare(`INSERT INTO messages(id,threadId,role,kind,text,data,refs,taskId,createdAt)
    VALUES('msg-1',?,'user','text','请切高推理查一下','{}','[]',NULL,?)`).run(mainThreadId, new Date().toISOString())

  const ctx = {
    db, dir, actor: 'user',
    thread: { id: mainThreadId, instanceId: 'main', projectId: null },
    current: { id: 'msg-1' },
    allowedInstances: [{ id: 'codex-1', name: 'Codex 助手', adapterKey: 'codex', online: true }],
    attachmentIds: [], materials: [],
    agentModelHooks: {
      reloadInstance: async () => ({ ok: true, models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] })
    }
  }

  assert.ok(toolsFor(ctx).some(item => item.name === 'agent_model_manage'))

  // 1. Unauthorized instance rejected
  const unauth = toolCall(ctx, 'agent_model_manage', JSON.stringify({ action: 'inspect', instanceId: 'codex-unauth' }))
  await assert.rejects(() => unauth.execute(), /不在当前授权范围/)

  // 2. Inspect + resolve work without confirmation
  const inspectedCall = toolCall(ctx, 'agent_model_manage', JSON.stringify({ action: 'inspect', instanceId: 'codex-1' }))
  assert.equal(inspectedCall.confirm, false)
  const inspected = await inspectedCall.execute()
  assert.equal(inspected.instanceId, 'codex-1')

  // 3. update_defaults requires confirmation
  const updateCall = toolCall(ctx, 'agent_model_manage', JSON.stringify({ action: 'update_defaults', instanceId: 'codex-1', modelId: 'gpt-5-codex', reasoningEffort: 'high' }))
  assert.equal(updateCall.confirm, true)

  // 4. task_delegate with modelId + reasoningEffort freezes them into command payload & task brief
  const delCall = toolCall(ctx, 'task_delegate', JSON.stringify({
    instanceId: 'codex-1',
    goal: '排查构建失败原因',
    modelId: 'gpt-5-codex',
    reasoningEffort: 'high'
  }))
  const delResult = await delCall.execute()
  const cmd = db.prepare('SELECT payload FROM commands WHERE runId=?').get(delResult.runId)
  const payload = JSON.parse(String(cmd.payload))
  assert.equal(payload.modelId, 'gpt-5-codex')
  assert.equal(payload.reasoningEffort, 'high')
  const task = db.prepare('SELECT brief FROM tasks WHERE id=?').get(delResult.taskId)
  assert.deepEqual(JSON.parse(String(task.brief)).runtimeSelection, { modelId: 'gpt-5-codex', reasoningEffort: 'high', providerId: null })
})

test('CC Switch 历史数据库迁移：只读预览脱敏、先备份后导入、保留停用态、同名冲突不覆盖、坏库不崩溃、重复导入幂等', t => {
  const { dir, db } = makeEnv(t)
  const legacyDir = join(dir, 'legacy-cc-switch')
  const goodSub = join(legacyDir, 'scope-a')
  const badSub = join(legacyDir, 'scope-corrupt')
  mkdirSync(goodSub, { recursive: true })
  mkdirSync(badSub, { recursive: true })

  // Corrupt DB must not crash preview or import
  writeFileSync(join(badSub, 'cc-switch.db'), 'not-a-valid-sqlite-database', 'utf8')

  const legacyDb = new DatabaseSync(join(goodSub, 'cc-switch.db'))
  legacyDb.exec(`
    CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, is_current INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1);
    CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER DEFAULT 1);
    CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER DEFAULT 1);
    CREATE TABLE prompts (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER DEFAULT 1);
  `)
  legacyDb.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)').run(
    'p1', 'codex', '公司中转',
    JSON.stringify({
      config: 'model_provider = "corp"\nmodel = "gpt-5-codex"\nmodel_reasoning_effort = "high"\n[model_providers.corp]\nbase_url = "https://corp-migrated.example.com/v1"\nwire_api = "responses"\n',
      auth: { OPENAI_API_KEY: 'sk-legacy-secret-do-not-leak' }
    }),
    1, 1
  )
  legacyDb.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)').run(
    'p2', 'codex', '停用旧中转',
    JSON.stringify({ base_url: 'https://disabled.example.com/v1', api_key: 'sk-disabled-secret' }),
    0, 0
  )
  legacyDb.prepare('INSERT INTO mcp_servers VALUES(?,?,?)').run('m1', 'docs-mcp', 1)
  legacyDb.prepare('INSERT INTO skills VALUES(?,?,?)').run('s1', 'audit-skill', 1)
  legacyDb.prepare('INSERT INTO prompts VALUES(?,?,?)').run('pr1', 'review-prompt', 1)
  legacyDb.close()

  // Seed an existing provider with the SAME name ('公司中转') but DIFFERENT baseUrl to verify conflict handling
  const existing = saveAgentProvider(db, dir, {
    name: '公司中转',
    adapterKey: 'codex',
    authMode: 'api_key',
    baseUrl: 'https://existing-different.example.com/v1'
  })

  // 1. Preview is sanitized and flags both conflict and corrupt DB diagnostic
  const preview = previewLegacyMigration(db, dir, [legacyDir])
  assert.equal(JSON.stringify(preview).includes('sk-legacy-secret'), false)
  assert.equal(JSON.stringify(preview).includes('sk-disabled-secret'), false)
  assert.equal(preview.sourceFiles.length, 2)
  assert.equal(preview.sourceFiles.filter(f => !f.readable).length, 1)
  assert.equal(preview.providers.length, 2)
  assert.equal(preview.conflicts.length, 1)
  assert.equal(preview.mcpServers.length, 1)

  // 2. First import backs up source DBs, imports both, preserves disabled state & keeps distinct ID on conflict
  const firstImport = runLegacyMigration(db, dir, { roots: [legacyDir] })
  assert.ok(firstImport.backupDir && existsSync(firstImport.backupDir))
  assert.equal(firstImport.importedCount, 2)
  assert.equal(firstImport.conflictCount, 1)
  const allProviders = listAgentProviders(db, dir, { adapterKey: 'codex' })
  const migratedConflict = allProviders.find(p => p.name === '公司中转 (迁移)')
  const migratedDisabled = allProviders.find(p => p.name === '停用旧中转')
  assert.ok(migratedConflict && migratedConflict.id !== existing.provider.id && migratedConflict.hasCredential)
  assert.ok(migratedDisabled && migratedDisabled.enabled === false)

  // 3. Second import is 100% idempotent
  const secondImport = runLegacyMigration(db, dir, { roots: [legacyDir] })
  assert.equal(secondImport.importedCount, 0)
  assert.equal(secondImport.skippedDuplicates, 2)
})

test('HTTP /api/v1/agent-models/* 接口完整可用且绝不泄露凭据', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-am-http-'))
  const app = startServer({ dataDir, host: '127.0.0.1', port: 0, chat: false })
  t.after(async () => {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await new Promise(resolve => app.server.once('listening', resolve))
  const port = app.server.address().port
  const headers = { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' }
  const call = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    return { status: res.status, data: await res.json() }
  }

  const created = await call('/agent-models/providers', 'POST', {
    name: 'HTTP 测试供应商',
    adapterKey: 'codex',
    authMode: 'api_key',
    baseUrl: 'https://http-test.example.com/v1',
    apiKey: 'sk-http-secret-7777',
    models: ['gpt-5-codex']
  })
  assert.equal(created.status, 200)
  assert.equal(JSON.stringify(created.data).includes('sk-http-secret'), false)

  const overview = await call('/agent-models/overview')
  assert.equal(overview.status, 200)
  assert.ok(overview.data.providers.some(p => p.id === created.data.provider.id))
  assert.equal(JSON.stringify(overview.data).includes('sk-http-secret'), false)
})

test('既有 v17 数据库平滑升级至 v18，补齐 agent_providers / agent_instance_bindings 与 thread_models 新列不报 500', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-am-v17-upgrade-'))
  // 1. Seed a database and downgrade it to an exact v17 fixture (missing v18 tables & columns)
  const seeded = openDatabase(dataDir)
  seeded.exec(`
    DROP TABLE agent_instance_bindings;
    DROP TABLE agent_providers;
    CREATE TABLE thread_models_v17(threadId TEXT PRIMARY KEY REFERENCES threads(id), selected TEXT, current TEXT, options TEXT);
    INSERT INTO thread_models_v17(threadId, selected, current, options) SELECT threadId, selected, current, options FROM thread_models;
    DROP TABLE thread_models;
    ALTER TABLE thread_models_v17 RENAME TO thread_models;
    PRAGMA user_version = 17;
  `)
  seeded.close()

  // 2. Start server against the v17 DB -> must migrate to v18 and serve both /threads/:id and /agent-models/overview
  const app = startServer({ dataDir, host: '127.0.0.1', port: 0, chat: false })
  t.after(async () => {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await new Promise(resolve => app.server.once('listening', resolve))
  assert.equal(app.db.prepare('PRAGMA user_version').get().user_version, 19)

  const port = app.server.address().port
  const headers = { Authorization: 'Bearer ' + app.auth.cfg.ownerToken }
  const mainThread = app.db.prepare("SELECT id FROM threads WHERE kind='main' LIMIT 1").get()
  const threadRes = await fetch(`http://127.0.0.1:${port}/api/v1/threads/${encodeURIComponent(String(mainThread.id))}`, { headers })
  assert.equal(threadRes.status, 200)
  const overviewRes = await fetch(`http://127.0.0.1:${port}/api/v1/agent-models/overview`, { headers })
  assert.equal(overviewRes.status, 200)
  const overview = await overviewRes.json()
  assert.ok(overview.providers.some(p => p.id === 'codex-official'))
})

test('readConnectorInstanceHints 兼容真实 desktop-connector.json 的 env HOME 与缺省 official 模式', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-am-hints-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const codexHome = join(dir, 'custom-codex-home')
  writeFileSync(join(dir, 'desktop-connector.json'), JSON.stringify({
    nodeId: 'local',
    instances: [
      { id: 'codex-local', name: 'Codex', adapterKey: 'codex', workspaceRef: dir, env: { CODEX_HOME: codexHome } },
      { id: 'dsh-local', name: 'DSH', adapterKey: 'dsh', workspaceRef: dir, args: ['--profile', 'work'] }
    ]
  }), 'utf8')
  const hints = readConnectorInstanceHints(dir)
  assert.equal(hints.length, 2)
  const codex = hints.find(h => h.id === 'codex-local')
  const dsh = hints.find(h => h.id === 'dsh-local')
  assert.equal(codex.configurationHome, codexHome)
  assert.equal(codex.codexProviderMode, 'official')
  assert.ok(dsh.configurationHome && dsh.configurationHome.length > 0)
  assert.deepEqual(dsh.args, ['--profile', 'work'])
})
