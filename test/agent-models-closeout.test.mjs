import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  applyInstanceBinding,
  discoverAgentModels,
  getCredentialStorageCapabilities,
  getInstanceBinding,
  listLegacyImports,
  migratePlaintextCredentials,
  processPendingAppliesForInstance,
  recoverInterruptedAgentApply,
  resolveAgentExecutionPlan,
  resolveAndValidateDispatch,
  runLegacyMigration,
  saveAgentProvider,
  selectThreadOrRunModel,
  updateInstanceDefaults,
  validateEnvKeyName
} from '../server/agent-models/index.ts'
import { openDatabase } from '../server/db/index.ts'
import { startServer } from '../server/index.ts'
import { toolCall } from '../server/chat/tools.ts'

/**
 * Writes a controllable Codex App-Server JSON-RPC fixture that reads the ACTUAL
 * CODEX_HOME/config.toml on startup, reports its real `model_provider` & `base_url`
 * on every turn, logs every received turn/start (provider, base_url, model, effort)
 * to a JSONL evidence file, and completes turns cleanly.
 */
function writeCodexFixtureScript(workDir, rootDir) {
  const scriptPath = join(workDir, 'app-server')
  const logPath = join(rootDir, 'codex-fixture-turns.jsonl')
  const code = `
const { appendFileSync, existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

const logPath = ${JSON.stringify(logPath)}
const codexHome = process.env.CODEX_HOME || ''
let modelProvider = 'openai'
let baseUrl = 'https://api.openai.com/v1'
let defaultModel = 'gpt-5-codex'

function readToml() {
  const file = join(codexHome, 'config.toml')
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  let sec = ''
  const providers = {}
  for (const raw of text.split(/\\r?\\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const sm = line.match(/^\\[([^\\]]+)\\]/)
    if (sm) { sec = sm[1].trim(); continue }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\\s*=\\s*"([^"]*)"/)
    if (!kv) continue
    if (!sec) {
      if (kv[1] === 'model_provider') modelProvider = kv[2]
      if (kv[1] === 'model') defaultModel = kv[2]
    } else if (sec.startsWith('model_providers.')) {
      const key = sec.slice('model_providers.'.length)
      providers[key] = providers[key] || {}
      providers[key][kv[1]] = kv[2]
    }
  }
  if (providers[modelProvider]?.base_url) baseUrl = providers[modelProvider].base_url
}
readToml()

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
const threads = new Map()
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const { id, method, params } = msg
  if (!method) return
  if (method === 'initialize') {
    send({ id, result: { userAgent: 'codex-fixture/1.0' } })
  } else if (method === 'initialized') {
    return
  } else if (method === 'config/read') {
    readToml()
    send({ id, result: { config: { model_provider: modelProvider, model: defaultModel, model_providers: { [modelProvider]: { base_url: baseUrl, wire_api: 'responses' } } } } })
  } else if (method === 'account/read') {
    send({ id, result: { account: { type: 'apiKey', email: 'fixture@example.com' }, requiresOpenaiAuth: false } })
  } else if (method === 'model/list') {
    send({ id, result: { data: [
      { model: 'gpt-5-codex', displayName: 'GPT-5 Codex', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { model: 'gpt-5-mini', displayName: 'GPT-5 Mini', supportedReasoningEfforts: ['low', 'medium'] }
    ], nextCursor: null } })
  } else if (method === 'thread/start') {
    const tid = 'sess-' + (++seq)
    threads.set(tid, { id: tid, cwd: params.cwd, modelProvider })
    send({ id, result: { thread: threads.get(tid), model: defaultModel } })
  } else if (method === 'thread/resume') {
    const existing = threads.get(params.threadId) || { id: params.threadId, cwd: params.cwd, modelProvider }
    send({ id, result: { thread: existing, model: defaultModel } })
  } else if (method === 'turn/start') {
    const turnId = 'turn-' + (++seq)
    const chosenModel = params.model || defaultModel
    const chosenEffort = params.effort || null
    appendFileSync(logPath, JSON.stringify({
      modelProvider, baseUrl, threadId: params.threadId, turnId, model: chosenModel, effort: chosenEffort
    }) + '\\n')
    const simulateReroute = typeof params.input?.[0]?.text === 'string' && params.input[0].text.includes('TRIGGER_REROUTE')
    if (simulateReroute) {
      // Emit model/rerouted BEFORE turn/start response to verify late ack never overwrites reroute!
      send({ method: 'turn/started', params: { threadId: params.threadId, turn: { id: turnId, status: 'inProgress' } } })
      send({ method: 'model/rerouted', params: { threadId: params.threadId, turnId, fromModel: chosenModel, toModel: 'rerouted-real-model', reason: 'capacity' } })
    }
    setTimeout(() => {
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      setTimeout(() => {
        send({ method: 'item/completed', params: { threadId: params.threadId, turnId, item: { id: 'msg-' + turnId, type: 'agentMessage', text: 'OK from ' + modelProvider } } })
        send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } })
      }, 25)
    }, simulateReroute ? 20 : 5)
  } else if (method === 'turn/interrupt' || method === 'turn/steer' || method === 'thread/read' || method === 'thread/turns/list' || method === 'thread/fork' || method === 'thread/archive' || method === 'thread/unarchive') {
    send({ id, error: { code: -32602, message: 'missing field threadId' } })
  } else {
    send({ id, error: { code: -32601, message: 'unknown method ' + method } })
  }
})
`
  writeFileSync(scriptPath, code, 'utf8')
  return { scriptPath, logPath }
}

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 50) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw Error('waitFor timed out after ' + timeoutMs + 'ms')
}

test('R01/R03/R04/R06 真实全链路集成：Server + WebSocket Connector + 双供应商 A/B 同名模型、未应用不生效、单实例热重载、真实推理探测、一次性覆盖不泄漏及 reroute 顺序', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-closeout-e2e-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'work')
  const codexHomeA = join(root, 'codex-home-a')
  const codexHomeOther = join(root, 'codex-home-other')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  mkdirSync(codexHomeA, { recursive: true })
  mkdirSync(codexHomeOther, { recursive: true })

  // Seed codex-home-a with Provider A initially
  writeFileSync(join(codexHomeA, 'config.toml'), [
    'model_provider = "prov_a"',
    'model = "gpt-5-codex"',
    '',
    '[model_providers.prov_a]',
    'name = "Provider A"',
    'base_url = "https://provider-a.invalid/v1"',
    'wire_api = "responses"',
    'requires_openai_auth = true',
    ''
  ].join('\n'), 'utf8')
  writeFileSync(join(codexHomeOther, 'config.toml'), [
    'model_provider = "prov_other"',
    'model = "gpt-5-codex"',
    '',
    '[model_providers.prov_other]',
    'name = "Provider Other"',
    'base_url = "https://other.invalid/v1"',
    'wire_api = "responses"',
    'requires_openai_auth = true',
    ''
  ].join('\n'), 'utf8')

  const { logPath } = writeCodexFixtureScript(workDir, root)
  const app = startServer({ dataDir, host: '127.0.0.1', port: 0, chat: false })
  let connProc = null
  t.after(async () => {
    if (connProc && connProc.exitCode === null) {
      if (connProc.connected) connProc.disconnect()
      else connProc.kill()
      await Promise.race([once(connProc, 'exit'), new Promise(r => setTimeout(r, 3000))]).catch(() => {})
      if (connProc.exitCode === null) {
        try { connProc.kill() } catch {}
        await once(connProc, 'exit').catch(() => {})
      }
    }
    await app.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })
  await new Promise(resolve => app.server.once('listening', resolve))
  const port = app.server.address().port

  const connectorConfigPath = join(dataDir, 'desktop-connector.json')
  writeFileSync(connectorConfigPath, JSON.stringify({
    nodeId: 'local',
    url: `ws://127.0.0.1:${port}/api/v1/node`,
    stateDir: join(dataDir, 'node-local'),
    instances: [
      {
        id: 'codex-a', name: 'Codex 主实例', adapterKey: 'codex', workspaceRef: workDir, profileId: 'default',
        codexProviderMode: 'native', command: process.execPath, args: ['app-server'],
        env: { CODEX_HOME: codexHomeA }
      },
      {
        id: 'codex-other', name: 'Codex 独立实例', adapterKey: 'codex', workspaceRef: workDir, profileId: 'other',
        codexProviderMode: 'native', command: process.execPath, args: ['app-server'],
        env: { CODEX_HOME: codexHomeOther }
      }
    ]
  }, null, 2), 'utf8')

  const connLogs = []
  connProc = spawn(process.execPath, [resolve('connector/index.ts'), connectorConfigPath], {
    env: { ...process.env, NODE_TOKEN: app.auth.cfg.nodes.local },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true
  })
  connProc.stdout.on('data', d => connLogs.push(String(d)))
  connProc.stderr.on('data', d => connLogs.push(String(d)))

  // Wait for BOTH real instances to connect & register over WebSocket!
  try {
    await waitFor(() => {
      const rows = app.db.prepare("SELECT id, online, capabilities FROM instances WHERE id IN ('codex-a','codex-other')").all()
      return rows.length === 2 && rows.every(r => Number(r.online) === 1)
    }, 10000)
  } catch (err) {
    const rows = app.db.prepare("SELECT id, online, capabilities FROM instances").all()
    throw Error(`${err.message}\ninstances=${JSON.stringify(rows)}\nlogs=${connLogs.join('')}`)
  }

  const headers = { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' }
  const apiCall = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    return { status: res.status, data: await res.json() }
  }

  // Create two distinguishable providers A and B both offering the SAME model name `gpt-5-codex`
  const provARes = await apiCall('/agent-models/providers', 'POST', {
    id: 'prov_a', name: 'Provider A', adapterKey: 'codex', authMode: 'api_key',
    baseUrl: 'https://provider-a.invalid/v1', apiKey: 'sk-prov-a-secret-1111',
    defaultModel: 'gpt-5-codex', defaultEffort: 'medium', models: ['gpt-5-codex', 'gpt-5-mini'],
    extraConfig: { providerKey: 'prov_a' }
  })
  const provBRes = await apiCall('/agent-models/providers', 'POST', {
    id: 'prov_b', name: 'Provider B', adapterKey: 'codex', authMode: 'api_key',
    baseUrl: 'https://provider-b.invalid/v1', apiKey: 'sk-prov-b-secret-2222',
    defaultModel: 'gpt-5-codex', defaultEffort: 'high', models: ['gpt-5-codex', 'gpt-5-mini'],
    extraConfig: { providerKey: 'prov_b' }
  })
  assert.equal(provARes.status, 200)
  assert.equal(provBRes.status, 200)

  // Apply Provider A to codex-a
  await apiCall('/agent-models/instances/codex-a/defaults', 'POST', { providerId: 'prov_a', defaultModel: 'gpt-5-codex', defaultEffort: 'medium' })
  const appliedA = await apiCall('/agent-models/instances/codex-a/apply', 'POST', {})
  assert.equal(appliedA.status, 200)
  assert.equal(appliedA.data.applied, true)

  // 1. Save Provider B WITHOUT applying -> savedIntent must NOT replace active Provider A!
  await apiCall('/agent-models/instances/codex-a/defaults', 'POST', { providerId: 'prov_b', defaultModel: 'gpt-5-codex', defaultEffort: 'high' })
  const unappliedTest = await apiCall('/agent-models/instances/codex-a/test', 'POST', { kind: 'inference', providerId: 'prov_b' })
  assert.equal(unappliedTest.data.ok, false)
  assert.equal(unappliedTest.data.errorCode, 'PROVIDER_NOT_APPLIED')

  // Explicitly requesting prov_b on codex-a while prov_a is active MUST fail (never misroute to A!)
  const mainThread = app.db.prepare("SELECT id FROM threads WHERE kind='main' LIMIT 1").get()
  const badDelegate = await apiCall('/tasks', 'POST', {
    originThreadId: mainThread.id, instanceId: 'codex-a', goal: 'misroute check',
    providerId: 'prov_b', modelId: 'gpt-5-codex'
  })
  assert.equal(badDelegate.status, 409)

  // 2. Apply Provider B -> real WebSocket reload_instance reloads ONLY codex-a (codex-other stays online untouched!)
  const otherBefore = app.db.prepare("SELECT online, runtimeScopeId FROM instances WHERE id='codex-other'").get()
  const appliedB = await apiCall('/agent-models/instances/codex-a/apply', 'POST', {})
  assert.equal(appliedB.status, 200)
  assert.equal(appliedB.data.applied, true)
  const otherAfter = app.db.prepare("SELECT online, runtimeScopeId FROM instances WHERE id='codex-other'").get()
  assert.equal(otherAfter.online, 1)
  assert.equal(otherAfter.runtimeScopeId, otherBefore.runtimeScopeId)

  // 3. Run REAL inference probe via server's wired runInferenceProbe hook -> reaches Provider B, marks binding verified!
  const probeB = await apiCall('/agent-models/instances/codex-a/test', 'POST', { kind: 'inference' })
  assert.equal(probeB.status, 200)
  assert.equal(probeB.data.ok, true)
  assert.equal(probeB.data.evidence.modelConfirmed, true)
  assert.equal(probeB.data.evidence.providerConfirmed, true)
  assert.equal(getInstanceBinding(app.db, 'codex-a').applyState, 'verified')

  // Verify real fixture log proves Provider B received the exact request (NOT Provider A!)
  const readLogs = () => readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const logsAfterProbe = readLogs()
  assert.equal(logsAfterProbe.at(-1).modelProvider, 'prov_b')
  assert.equal(logsAfterProbe.at(-1).baseUrl, 'https://provider-b.invalid/v1')
  assert.equal(logsAfterProbe.at(-1).model, 'gpt-5-codex')
  assert.equal(logsAfterProbe.at(-1).effort, 'high')

  // Probe thread must be archived cleanly so active work threads are not polluted
  const activeProbes = app.db.prepare("SELECT COUNT(*) AS c FROM threads WHERE title='[探测] 模型推理验证' AND state='active'").get()
  assert.equal(activeProbes.c, 0)

  // 4. One-shot override (scope='run') followed by normal turn restores baseline `gpt-5-codex` without leaking `gpt-5-mini`!
  const workTh = await apiCall('/threads', 'POST', { instanceId: 'codex-a', title: 'oneshot-test' })
  assert.equal(workTh.status, 200)
  const thId = workTh.data.id
  await apiCall(`/agent-models/instances/codex-a/select`, 'POST', { threadId: thId, modelId: 'gpt-5-mini', reasoningEffort: 'low', scope: 'run' })
  const run1 = await apiCall(`/threads/${thId}/messages`, 'POST', { text: 'first turn oneshot' })
  await waitFor(() => app.db.prepare('SELECT status FROM runs WHERE id=?').get(run1.data.runId)?.status === 'completed')
  assert.equal(readLogs().at(-1).model, 'gpt-5-mini')
  assert.equal(readLogs().at(-1).effort, 'low')

  const run2 = await apiCall(`/threads/${thId}/messages`, 'POST', { text: 'second turn baseline' })
  await waitFor(() => app.db.prepare('SELECT status FROM runs WHERE id=?').get(run2.data.runId)?.status === 'completed')
  assert.equal(readLogs().at(-1).model, 'gpt-5-codex')
  assert.equal(readLogs().at(-1).effort, 'high')

  // 5. Late turn/start ack MUST NOT overwrite model/rerouted!
  const run3 = await apiCall(`/threads/${thId}/messages`, 'POST', { text: 'TRIGGER_REROUTE check ordering' })
  await waitFor(() => app.db.prepare('SELECT status FROM runs WHERE id=?').get(run3.data.runId)?.status === 'completed')
  const tmRow = app.db.prepare('SELECT current, effectiveSource FROM thread_models WHERE threadId=?').get(thId)
  assert.equal(tmRow.current, 'rerouted-real-model')
  assert.equal(tmRow.effectiveSource, 'rerouted')
})

test('R02/R03 故障注入与安全边界：DSH/Hermes 非原生写入拒绝、中断恢复日志、部分回滚隔离、pending_apply 自动触发', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-closeout-b-'))
  const db = openDatabase(dir)
  t.after(() => {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // 1. DSH custom non-native provider apply MUST fail honestly instead of pretending applied!
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES('dsh-1','local','DSH','dsh',?,'["run"]',?,1,'{}','default',?)`).run(dir, new Date().toISOString(), 'b'.repeat(64))
  const { provider: dshCustom } = saveAgentProvider(db, dir, {
    name: 'DSH 自定义', adapterKey: 'dsh', authMode: 'api_key', baseUrl: 'https://dsh-custom.invalid/v1', apiKey: 'sk-dsh-123'
  })
  updateInstanceDefaults(db, dir, { instanceId: 'dsh-1', providerId: dshCustom.id })
  await assert.rejects(() => applyInstanceBinding(db, dir, 'dsh-1'), /仅支持原生配置/)

  // 2. Partial rollback failure marks instance isolated and blocks subsequent dispatch!
  const codexHome = join(dir, 'codex-iso')
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'config.toml'), 'model_provider = "old"\n', 'utf8')
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES('codex-iso','local','Codex Iso','codex',?,'["run"]',?,1,'{}','default',?)`).run(dir, new Date().toISOString(), 'c'.repeat(64))
  const { provider: pIso } = saveAgentProvider(db, dir, {
    name: 'Iso Prov', adapterKey: 'codex', authMode: 'api_key', baseUrl: 'https://iso.invalid/v1', apiKey: 'sk-iso-123'
  })
  const hints = [{ id: 'codex-iso', adapterKey: 'codex', configurationHome: codexHome, codexProviderMode: 'official', editable: true }]
  updateInstanceDefaults(db, dir, { instanceId: 'codex-iso', providerId: pIso.id })

  let modeCalls = 0
  const failedPartial = await applyInstanceBinding(db, dir, 'codex-iso', {
    syncDesktopInstanceMode: async () => {
      modeCalls++
      if (modeCalls === 1) return { ok: true, previousMode: 'official' }
      return { ok: false, error: '回滚写入连接器配置失败' }
    },
    reloadInstance: async () => ({ ok: false, error: '握手失败' })
  }, { connectorHints: hints })
  assert.equal(failedPartial.applied, false)
  assert.equal(failedPartial.rolledBack, false)
  assert.equal(failedPartial.recoveryRequired, true)
  assert.ok(getInstanceBinding(db, 'codex-iso').isolatedReason)
  assert.throws(() => resolveAndValidateDispatch(db, dir, { instanceId: 'codex-iso', connectorHints: hints }), /恢复隔离状态/)

  // 3. Startup recovery journal restores config.toml & cleans up journal!
  const journalPath = join(dir, 'agent-apply-recovery.json')
  assert.equal(existsSync(journalPath), true)
  const rec = await recoverInterruptedAgentApply(db, dir, {
    syncDesktopInstanceMode: async () => ({ ok: true })
  })
  assert.equal(rec.recovered, true)
  assert.equal(existsSync(journalPath), false)
  assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), 'model_provider = "old"\n')

  // 4. pending_apply automatically applies when active run transitions to completed!
  db.prepare(`INSERT INTO threads(id,title,instanceId,projectId,taskId,sessionId,createdAt,kind,state,source,lastActivity)
    VALUES('th-p','p','codex-iso',NULL,NULL,NULL,?,'native','active','direct',?)`).run(new Date().toISOString(), new Date().toISOString())
  db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,nativeRunId,pendingRequest,createdAt)
    VALUES('run-p','th-p',NULL,'codex-iso','running',NULL,NULL,?)`).run(new Date().toISOString())
  updateInstanceDefaults(db, dir, { instanceId: 'codex-iso', providerId: 'codex-official' })
  const pending = await applyInstanceBinding(db, dir, 'codex-iso', {}, { connectorHints: hints })
  assert.equal(pending.applyState, 'pending_apply')
  db.prepare("UPDATE runs SET status='completed' WHERE id='run-p'").run()
  const autoRes = await processPendingAppliesForInstance(db, dir, 'codex-iso', {
    reloadInstance: async () => ({ ok: true })
  })
  assert.equal(autoRes.triggered, true)
  assert.equal(autoRes.result.applied, true)
  assert.equal(getInstanceBinding(db, 'codex-iso').applyState, 'applied')
})

test('R05/R06/R07 目录严格隔离、跨项目/共享目录越权拦截、无 threadId select 诚实契约、DPAPI 凭据保护与 WAL/空选迁移', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-closeout-cde-'))
  const db = openDatabase(dir)
  t.after(() => {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // 1. Forbidden envKeyName rejected
  assert.throws(() => validateEnvKeyName('OWNER_TOKEN'), /禁止/)
  assert.throws(() => validateEnvKeyName('NODE_TOKEN'), /禁止/)
  assert.throws(() => validateEnvKeyName('MAOQIU_MODEL_KEY_A'), /禁止/)

  // 2. Official A's live models NEVER contaminate custom provider B's cache!
  db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES('codex-1','local','Codex','codex',?,'["run"]',?,1,?,'default',?)`).run(
    dir, new Date().toISOString(), JSON.stringify({ models: [{ id: 'official-only-model', label: 'Official' }] }), 'd'.repeat(64)
  )
  const { provider: provB } = saveAgentProvider(db, dir, {
    name: 'Custom B', adapterKey: 'codex', authMode: 'env_key', envKeyName: 'CUSTOM_VENDOR_KEY', baseUrl: 'https://b.invalid/v1'
  })
  const discB = await discoverAgentModels(db, dir, { instanceId: 'codex-1', providerId: provB.id }, {
    fetchFn: async () => ({ ok: false, status: 500, async text() { return 'err' } })
  })
  assert.equal(discB.ok, false)
  const planB = resolveAgentExecutionPlan(db, dir, { instanceId: 'codex-1', requestedProviderId: provB.id })
  assert.equal(planB.availableModels.some(m => m.id === 'official-only-model'), false)

  // 3. Cross-project threadId access rejected + stateless select returns persisted:false honestly!
  db.prepare(`INSERT INTO projects(id,name,binding,space_id,created_at) VALUES('proj-a','A',NULL,NULL,?)`).run(new Date().toISOString())
  db.prepare(`INSERT INTO projects(id,name,binding,space_id,created_at) VALUES('proj-b','B',NULL,NULL,?)`).run(new Date().toISOString())
  db.prepare(`INSERT INTO threads(id,title,instanceId,projectId,taskId,sessionId,createdAt,kind,state,source,lastActivity)
    VALUES('th-proj-b','B thread','codex-1','proj-b',NULL,NULL,?,'native','active','direct',?)`).run(new Date().toISOString(), new Date().toISOString())
  const ctxA = {
    db, dir, actor: 'user',
    thread: { id: 'main-proj-a', instanceId: 'main', projectId: 'proj-a' },
    current: { id: 'm1' },
    allowedInstances: [{ id: 'codex-1', name: 'Codex', adapterKey: 'codex', online: true }],
    attachmentIds: [], materials: []
  }
  await assert.rejects(
    () => toolCall(ctxA, 'agent_model_manage', JSON.stringify({ action: 'inspect', instanceId: 'codex-1', threadId: 'th-proj-b' })).execute(),
    /禁止跨项目访问/
  )
  const stateless = selectThreadOrRunModel(db, dir, { instanceId: 'codex-1', modelId: 'gpt-5-codex', scope: 'run' })
  assert.equal(stateless.persisted, false)
  assert.equal(stateless.nextTaskParams.modelId, 'gpt-5-codex')

  // 4. Credential storage protection (Windows DPAPI when available) & plaintext migration
  const storageCap = getCredentialStorageCapabilities()
  saveAgentProvider(db, dir, {
    id: 'prov-cred-test', name: 'Cred Test', adapterKey: 'codex', authMode: 'api_key',
    baseUrl: 'https://cred.invalid/v1', apiKey: 'sk-dpapi-secret-xyz'
  })
  const rawKeyFile = readFileSync(join(dir, 'agent-model-keys.json'), 'utf8')
  if (storageCap.mode === 'win_dpapi') {
    assert.equal(rawKeyFile.includes('sk-dpapi-secret-xyz'), false)
    assert.match(rawKeyFile, /"protected": "win_dpapi"/)
  }
  // Simulate a legacy plaintext key entry and migrate it safely
  const keyMap = JSON.parse(rawKeyFile)
  keyMap['legacy-plain'] = { value: 'sk-legacy-plain-888', origin: 'https://legacy.invalid', adapterKey: 'codex', updatedAt: new Date().toISOString() }
  writeFileSync(join(dir, 'agent-model-keys.json'), JSON.stringify(keyMap, null, 2), 'utf8')
  const migCred = migratePlaintextCredentials(dir)
  if (storageCap.mode === 'win_dpapi') {
    assert.equal(migCred.upgraded, 1)
    assert.equal(readFileSync(join(dir, 'agent-model-keys.json'), 'utf8').includes('sk-legacy-plain-888'), false)
  }

  // 5. WAL-mode CC Switch DB backup, empty selectedFingerprints: [] imports 0, MCP/Skills/Prompts actually imported safely!
  const walDir = join(dir, 'wal-legacy')
  mkdirSync(walDir, { recursive: true })
  const walDbPath = join(walDir, 'cc-switch.db')
  const ldb = new DatabaseSync(walDbPath)
  ldb.exec('PRAGMA journal_mode=WAL;')
  ldb.exec(`
    CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, enabled INTEGER DEFAULT 1);
    CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT, enabled INTEGER DEFAULT 1);
    CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER DEFAULT 1);
    CREATE TABLE prompts (id TEXT PRIMARY KEY, name TEXT NOT NULL, content TEXT, enabled INTEGER DEFAULT 1);
  `)
  ldb.prepare('INSERT INTO providers VALUES(?,?,?,?,?)').run('w1', 'codex', 'WAL Provider', '{"base_url":"https://wal.invalid/v1","api_key":"sk-wal-1"}', 1)
  ldb.prepare('INSERT INTO mcp_servers VALUES(?,?,?,?)').run('m1', 'ext-mcp', 'npx mcp', 1)
  ldb.prepare('INSERT INTO skills VALUES(?,?,?)').run('s1', 'ext-skill', 1)
  ldb.prepare('INSERT INTO prompts VALUES(?,?,?,?)').run('pr1', 'ext-prompt', 'be concise', 1)
  ldb.close()

  const emptyImport = runLegacyMigration(db, dir, { roots: [walDir], selectedFingerprints: [] })
  assert.equal(emptyImport.importedCount, 0)
  assert.equal(emptyImport.importedMcpCount, 0)

  const fullImport = runLegacyMigration(db, dir, { roots: [walDir] })
  assert.equal(fullImport.importedCount, 1)
  assert.equal(fullImport.importedMcpCount, 1)
  assert.equal(fullImport.importedSkillCount, 1)
  assert.equal(fullImport.importedPromptCount, 1)
  assert.ok(fullImport.backupDir && existsSync(fullImport.backupDir))
  const legacyItems = listLegacyImports(db)
  assert.equal(legacyItems.length, 3)
  assert.equal(legacyItems.every(i => i.enabled === false), true)
})
