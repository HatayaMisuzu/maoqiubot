import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

import { codexEnvironment } from '../contracts/codex-local.ts'
import { agentEnvironment } from '../connector/rpc.ts'
import { sanitizeConnectorConfig, transfer } from '../scripts/backup.ts'
import { openDatabase } from '../server/db/index.ts'
import { createThread, message } from '../server/tasks/index.ts'
import { createGoal } from '../server/goals/index.ts'
import { createSchedule } from '../server/automation/index.ts'
import { startServer } from '../server/index.ts'
import { agentMonitor } from '../server/tasks/agent-monitor.ts'
import { dshSessionUsage } from '../server/tasks/dsh-monitor.ts'

const require = createRequire(import.meta.url)
const {
  normalizeStablePath, connectorSettings, settingsView, validateWorktreeRequest,
  readCodexLocalSummary, switchCodexProviderMode
} = require('../desktop/connector-settings.cjs')
const { discoverHermes } = require('../desktop/hermes-discovery.cjs')

test('环境隔离同时剥离 MAOQIU_PLUGIN_KEY_* 与 MAOQIU_MODEL_KEY_*', () => {
  const dirtyEnv = {
    PATH: 'C:\\Windows\\System32',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    MAOQIU_PLUGIN_KEY_BRAVE: 'plugin-secret',
    MAOQIU_MODEL_KEY_OPENAI: 'model-secret',
    OWNER_TOKEN: 'owner-secret',
    NODE_TOKEN: 'node-secret',
    OPENAI_API_KEY: 'upstream-secret',
    CUSTOM_SAFE_FLAG: 'keep-me'
  }

  const codexCleaned = codexEnvironment(dirtyEnv)
  assert.equal(codexCleaned.MAOQIU_PLUGIN_KEY_BRAVE, undefined)
  assert.equal(codexCleaned.MAOQIU_MODEL_KEY_OPENAI, undefined)
  assert.equal(codexCleaned.OWNER_TOKEN, undefined)
  assert.equal(codexCleaned.NODE_TOKEN, undefined)
  assert.equal(codexCleaned.OPENAI_API_KEY, undefined)
  assert.equal(codexCleaned.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(codexCleaned.CUSTOM_SAFE_FLAG, 'keep-me')

  const prev = process.env.MAOQIU_PLUGIN_KEY_TEMP
  process.env.MAOQIU_PLUGIN_KEY_TEMP = 'host-plugin-secret'
  try {
    const rpcEnv = agentEnvironment({
      id: 'dsh-test',
      name: 'DSH',
      adapterKey: 'dsh',
      profileId: 'default',
      workspaceRef: process.cwd(),
      command: 'dsh',
      args: ['--profile', 'acp'],
      env: {
        DSH_HOME: 'C:\\fixture\\dsh',
        MAOQIU_PLUGIN_KEY_CUSTOM: 'instance-plugin-secret',
        MAOQIU_MODEL_KEY_CUSTOM: 'instance-model-secret',
        ELECTRON_RUN_AS_NODE: '1',
        NODE_OPTIONS: '--inspect'
      }
    })
    assert.equal(rpcEnv.MAOQIU_PLUGIN_KEY_TEMP, undefined)
    assert.equal(rpcEnv.MAOQIU_PLUGIN_KEY_CUSTOM, undefined)
    assert.equal(rpcEnv.MAOQIU_MODEL_KEY_CUSTOM, undefined)
    assert.equal(rpcEnv.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(rpcEnv.NODE_OPTIONS, undefined)
    assert.equal(rpcEnv.DSH_HOME, 'C:\\fixture\\dsh')
  } finally {
    if (prev === undefined) delete process.env.MAOQIU_PLUGIN_KEY_TEMP
    else process.env.MAOQIU_PLUGIN_KEY_TEMP = prev
  }
})

test('备份脱敏保留安全连接器配置并随 save/restore 完整往返', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-backup-reg-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const sanitized = sanitizeConnectorConfig({
    stateDir: join(root, 'node-local'),
    url: 'ws://user:pass@127.0.0.1:4317/api/v1/node?token=secret#frag',
    nodeId: 'local',
    instances: [
      {
        id: 'codex-native',
        name: 'Codex Native',
        adapterKey: 'codex',
        workspaceRef: root,
        profileId: 'default',
        command: 'codex',
        args: ['app-server', '--evil'],
        codexProviderMode: 'native',
        env: {
          CODEX_HOME: 'C:\\safe\\codex',
          HERMES_DATA_DIR_SUFFIX: '-test',
          MAOQIU_PLUGIN_KEY_SECRET: 'strip-me',
          OPENAI_API_KEY: 'strip-me-too'
        },
        worktree: { branch: 'maoqiu/wt1', baseCommit: '0'.repeat(40), sourceId: 'codex-local' }
      },
      {
        id: 'dsh-patch',
        name: 'DSH Patched',
        adapterKey: 'dsh',
        workspaceRef: root,
        profileId: 'acp-custom',
        command: 'dsh',
        args: ['--profile', 'acp', '--patch', 'C:\\patch.yml', '--token', 'inline-placeholder'],
        env: { DSH_HOME: 'C:\\safe\\dsh', NODE_TOKEN: 'strip' }
      }
    ]
  })
  assert.equal(sanitized.url, 'ws://127.0.0.1:4317/api/v1/node')
  assert.deepEqual(sanitized.instances[0].args, ['app-server'])
  assert.equal(sanitized.instances[0].codexProviderMode, 'native')
  assert.deepEqual(sanitized.instances[0].env, { CODEX_HOME: 'C:\\safe\\codex', HERMES_DATA_DIR_SUFFIX: '-test' })
  assert.deepEqual(sanitized.instances[0].worktree, { branch: 'maoqiu/wt1', baseCommit: '0'.repeat(40), sourceId: 'codex-local' })
  assert.deepEqual(sanitized.instances[1].args, ['--profile', 'acp', '--patch', 'C:\\patch.yml'])
  assert.deepEqual(sanitized.instances[1].env, { DSH_HOME: 'C:\\safe\\dsh' })

  const dataDir = join(root, 'data')
  const app = startServer({ port: 0, dataDir, chat: false })
  await once(app.server, 'listening')
  await app.close()

  writeFileSync(join(dataDir, 'desktop-connector.json'), JSON.stringify({
    stateDir: join(dataDir, 'node-local'),
    url: 'ws://127.0.0.1:4317/api/v1/node',
    nodeId: 'local',
    instances: sanitized.instances
  }, null, 2))
  writeFileSync(join(dataDir, 'plugins.json'), JSON.stringify({ entries: {}, revision: 1, mcp: {
    'mcp-local': { kind: 'stdio', enabled: true, command: 'local-executable', args: ['--token', 'inline-placeholder'] },
    'mcp-remote': { kind: 'http', enabled: true, endpoint: 'https://example.com/mcp', keyEnv: 'MAOQIU_MCP_KEY_REMOTE' }
  } }))

  const snapDir = join(root, 'snap')
  const restoredDir = join(root, 'restored')
  transfer(dataDir, snapDir, false, { offline: true })
  const backedUp = JSON.parse(readFileSync(join(snapDir, 'desktop-connector.json'), 'utf8'))
  assert.equal(backedUp.instances[0].codexProviderMode, 'native')
  assert.equal(backedUp.instances[1].args.includes('--patch'), true)
  const backedUpPlugins = JSON.parse(readFileSync(join(snapDir, 'plugins.json'), 'utf8'))
  assert.deepEqual(backedUpPlugins.mcp['mcp-local'].args, [])
  assert.equal(backedUpPlugins.mcp['mcp-local'].command, 'local-executable')
  assert.equal(backedUpPlugins.mcp['mcp-local'].enabled, false)
  assert.equal(backedUpPlugins.mcp['mcp-remote'].keyEnv, 'MAOQIU_MCP_KEY_REMOTE')

  transfer(snapDir, restoredDir, true)
  const restoredCfg = JSON.parse(readFileSync(join(restoredDir, 'desktop-connector.json'), 'utf8'))
  assert.equal(restoredCfg.instances[0].worktree.branch, 'maoqiu/wt1')
  assert.equal(restoredCfg.instances[0].env.HERMES_DATA_DIR_SUFFIX, '-test')
})

test('恢复备份时 --without-access（含 CLI）不复制访问配置，脱敏备份清空原始页令牌', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-restore-access-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const dataDir = join(root, 'data')
  const app = startServer({ port: 0, dataDir, chat: false })
  await once(app.server, 'listening')
  await app.close()

  const runToken = 'synthetic-run-' + randomUUID()
  const communicationToken = 'synthetic-communication-' + randomUUID()
  const db = openDatabase(dataDir)
  try {
    const thread = createThread(db, dataDir, { instanceId: 'main', title: 'synthetic grant fixture' })
    const taskId = randomUUID()
    const runId = randomUUID()
    const at = new Date().toISOString()
    db.prepare(`INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt)
      VALUES(?,?,?,'main',NULL,'fixture','{}','completed',?)`).run(taskId, thread.id, thread.id, at)
    db.prepare(`INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt)
      VALUES(?,?,?,'main','completed',?)`).run(runId, thread.id, taskId, at)
    db.prepare(`INSERT INTO run_grants(runId,tokenHash,token,projectId,instanceId,expiresAt,permission)
      VALUES(?,?,?,NULL,'main',?,'read')`).run(runId, 'hash-' + randomUUID(), runToken, new Date(Date.now() + 60_000).toISOString())
    db.prepare(`INSERT INTO communication_grants(runId,token,tokenHash,expiresAt)
      VALUES(?,?,?,?)`).run(runId, communicationToken, 'hash-' + randomUUID(), new Date(Date.now() + 60_000).toISOString())
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
  } finally {
    db.close()
  }

  writeFileSync(join(dataDir, 'access.local.json'), JSON.stringify({
    ownerToken: 'o'.repeat(32), nodes: { local: 'n'.repeat(32) }
  }))
  const backup = join(root, 'backup')
  const restored = join(root, 'restored')
  const sanitizedDir = join(root, 'sanitized')
  transfer(dataDir, backup, false, { includeAccess: true })
  assert.equal(readFileSync(join(backup, 'access.local.json'), 'utf8').includes('ownerToken'), true)
  const cliRestore = spawnSync(process.execPath,
    ['scripts/backup.ts', 'restore', backup, restored, '--without-access'],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 })
  assert.equal(cliRestore.status, 0, cliRestore.stderr)
  assert.equal(readdirSync(restored).includes('access.local.json'), false)

  transfer(dataDir, sanitizedDir, false, { includeAccess: false })
  const sanitizedDb = new DatabaseSync(join(sanitizedDir, 'workbench.sqlite'), { readOnly: true })
  try {
    assert.equal(sanitizedDb.prepare('SELECT COUNT(*) AS count FROM run_grants').get().count, 0)
    assert.equal(sanitizedDb.prepare('SELECT COUNT(*) AS count FROM communication_grants').get().count, 0)
  } finally {
    sanitizedDb.close()
  }
  const bytes = readFileSync(join(sanitizedDir, 'workbench.sqlite'))
  assert.equal(bytes.includes(Buffer.from(runToken)), false)
  assert.equal(bytes.includes(Buffer.from(communicationToken)), false)
})

test('API Bot 动态反映模型离线状态、强制非流式收集完整用量、支持取消并受 /agent-monitor 权限与统计约束', async t => {
  const observedBodies = []
  let slowMode = false
  let releaseSlow
  const model = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    observedBodies.push(parsed)
    if (req.url?.includes('/chat/completions') && parsed.stream) {
      res.setHeader('Content-Type', 'text/event-stream')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    if (slowMode) {
      await new Promise(resolvePromise => {
        releaseSlow = resolvePromise
        req.once('close', resolvePromise)
      })
      if (!res.writableEnded) res.end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '非流式回复' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
    }))
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')

  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-api-reg-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  await once(app.server, 'listening')
  t.after(async () => {
    releaseSlow?.()
    const close = app.close()
    app.server.closeAllConnections()
    await close
    await new Promise(resolveClose => model.close(resolveClose))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const baseUrl = 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  async function callApi(path, body, status = 200, token = app.auth.cfg.ownerToken) {
    const res = await fetch(baseUrl + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const data = await res.json()
    assert.equal(res.status, status, JSON.stringify(data))
    return data
  }

  const saved = await callApi('/chat/models', {
    action: 'save',
    name: '测试兼容模型',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1',
    model: 'compat-1',
    protocol: 'openai-compatible',
    stream: true
  })
  const modelId = saved.models.find(m => m.name === '测试兼容模型').id
  const capRes = await callApi('/chat/models/capability', { id: modelId, capability: 'stream' })
  assert.equal(capRes.ok, true)
  assert.equal(capRes.capability, 'stream')

  const bot = await callApi('/instances/api', { modelId })
  const onlineList = await callApi('/instances')
  const onlineEntry = onlineList.find(i => i.id === bot.id)
  assert.equal(onlineEntry.online, true)
  assert.equal(onlineEntry.availableActions.includes('cancel'), true)

  const { thread } = await callApi('/threads', { instanceId: bot.id, firstMessage: { text: '统计用量验证' } })
  for (let i = 0; i < 100; i++) {
    const snap = await callApi('/threads/' + thread.id)
    if (snap.messages.some(m => m.role === 'assistant' && m.kind === 'message')) break
    await delay(20)
  }
  const apiCallBody = observedBodies.at(-1)
  assert.equal(apiCallBody.stream, false)

  const monitor = await callApi('/agent-monitor?days=30')
  const row = monitor.usage.find(u => u.instanceId === bot.id)
  assert.equal(row.inputTokens, 11)
  assert.equal(row.outputTokens, 7)
  assert.equal(row.totalTokens, 18)

  slowMode = true
  await callApi('/threads/' + thread.id + '/messages', { text: '测试可取消的长请求' })
  let activeRunId
  for (let i = 0; i < 100; i++) {
    const snap = await callApi('/threads/' + thread.id)
    if (snap.run && ['queued', 'running'].includes(snap.run.status)) {
      activeRunId = snap.run.id
      if (snap.run.status === 'running') break
    }
    await delay(20)
  }
  assert.ok(activeRunId)
  await callApi('/runs/' + activeRunId + '/commands', { kind: 'cancel' })
  for (let i = 0; i < 100; i++) {
    const snap = await callApi('/threads/' + thread.id)
    if (snap.run?.status === 'cancelled') break
    await delay(20)
  }
  assert.equal((await callApi('/threads/' + thread.id)).run.status, 'cancelled')
  slowMode = false

  await callApi('/chat/models', { action: 'toggle', id: modelId, disabled: true })
  const afterDisable = (await callApi('/instances')).find(i => i.id === bot.id)
  assert.equal(afterDisable.online, false)
  assert.ok(afterDisable.capabilities.error)

  const proj = await callApi('/projects', { name: '监控权限测试' })
  const grant = await callApi('/grants', { projectId: proj.id })
  await callApi('/agent-monitor', undefined, 403, grant.token)
  await callApi('/instances/' + bot.id + '/usage', undefined, 403, grant.token)
  await callApi('/threads/' + thread.id + '/native', undefined, 403, grant.token)
  const apiUsage = await callApi('/instances/' + bot.id + '/usage', undefined, 200)
  assert.deepEqual(apiUsage, { source: null, fetchedAt: null, windows: [] })
  await callApi('/threads/' + thread.id + '/native', undefined, 409)
})

test('agentMonitor 计入 prepare 命令的活跃/待核对/异常统计且 dshSessionUsage 正确把 NULL cache 视作 0', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-monitor-reg-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  await once(app.server, 'listening')
  t.after(async () => {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  app.db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES('dsh-1','local','DSH 统计','dsh',?, '["run","prepare"]', ?, 1, '{"usage":false}', 'acp', 'scope-1')`)
    .run(dir, new Date().toISOString())
  app.db.prepare(`INSERT INTO threads(id,title,instanceId,projectId,sessionId,createdAt,kind,state,nativeReleased)
    VALUES('t-dsh','DSH 话题','dsh-1',NULL,'native-sess-1',?,'native','active',0)`).run(new Date().toISOString())

  const insertPrepRun = (runId, cmdId, status, createdAt) => {
    app.db.prepare(`INSERT INTO runs(id,taskId,threadId,instanceId,status,createdAt) VALUES(?,NULL,'t-dsh','dsh-1',?,?)`)
      .run(runId, status, createdAt)
    app.db.prepare(`INSERT INTO commands(id,runId,threadId,instanceId,kind,payload,status,createdAt) VALUES(?,?, 't-dsh','dsh-1','prepare','{}','sent',?)`)
      .run(cmdId, runId, createdAt)
  }
  insertPrepRun('r-active', 'c-active', 'running', '2026-11-27T01:00:00.000Z')
  insertPrepRun('r-uncertain', 'c-uncertain', 'uncertain', '2026-11-27T02:00:00.000Z')
  insertPrepRun('r-failed', 'c-failed', 'failed', '2026-11-27T03:00:00.000Z')

  const snap = agentMonitor(app.db, dir, { days: 30 }, [])
  const dshRow = snap.instances.find(i => i.id === 'dsh-1')
  assert.equal(dshRow.activeRuns, 1)
  assert.equal(dshRow.uncertainRuns, 1)
  assert.deepEqual(dshRow.lastFailure, { status: 'failed', startedAt: '2026-11-27T03:00:00.000Z' })

  const dshDbPath = join(dir, 'cc-switch.db')
  const dshDb = new DatabaseSync(dshDbPath)
  dshDb.exec(`CREATE TABLE proxy_request_logs(
    request_id TEXT PRIMARY KEY,
    app_type TEXT,
    data_source TEXT,
    session_id TEXT,
    model TEXT,
    created_at INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_creation_tokens INTEGER
  )`)
  const recentUnix = Math.floor(Date.now() / 1000) - 60
  dshDb.prepare(`INSERT INTO proxy_request_logs VALUES('req-null-cache','dsh','dsh_session','native-sess-1','deepseek-chat',?,25,10,NULL,NULL)`)
    .run(recentUnix)
  dshDb.close()

  const usageRes = dshSessionUsage(app.db, [{ databasePath: dshDbPath, instances: [{ id: 'dsh-1', runtimeScopeId: 'scope-1' }] }], new Date(Date.now() - 86400_000))
  assert.equal(usageRes.rows.length, 1)
  assert.equal(usageRes.rows[0].inputTokens, 25)
  assert.equal(usageRes.rows[0].outputTokens, 10)
  assert.equal(usageRes.rows[0].totalTokens, 35)
})

test('桌面端 normalizeStablePath 支持未创建尾级子目录，validateWorktreeRequest 与 agentManager 准确拦截冲突', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-desktop-reg-'))
  let app
  t.after(async () => {
    if (app) {
      const close = app.close()
      app.server.closeAllConnections()
      await close
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const existingParent = join(root, 'existing-home')
  const otherParent = join(root, 'existing-home-other')
  const alias = join(root, 'home-alias')
  mkdirSync(existingParent)
  mkdirSync(otherParent)
  const canonicalParent = realpathSync.native(existingParent)
  symlinkSync(canonicalParent, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const missingLeaf = join(existingParent, 'profiles', 'custom')
  const canonicalLeaf = join(canonicalParent, 'profiles', 'custom')
  assert.equal(normalizeStablePath(missingLeaf), canonicalLeaf)
  assert.equal(normalizeStablePath(`${existingParent}/profiles/../nested`), join(canonicalParent, 'nested'))
  assert.equal(normalizeStablePath(alias), canonicalParent)
  assert.equal(normalizeStablePath(join(alias, 'profiles', 'custom')), canonicalLeaf)
  assert.equal(normalizeStablePath(join(otherParent, 'profiles', 'custom')), join(realpathSync.native(otherParent), 'profiles', 'custom'))

  const dataDir = join(root, 'data')
  app = startServer({ port: 0, dataDir, chat: false })
  await once(app.server, 'listening')

  const settings = connectorSettings({ root: process.cwd(), workspace: root, dataDir })
  assert.throws(() => validateWorktreeRequest(settings, app.db, 'codex-local', 'main'), /有效且唯一/)
  assert.throws(() => validateWorktreeRequest(settings, app.db, 'codex-local', 'con'), /有效且唯一/)
  assert.throws(() => validateWorktreeRequest(settings, app.db, 'missing-src', 'wt-new'), /请选择本机 Agent 实例/)
  assert.throws(() => validateWorktreeRequest(settings, app.db, 'codex-local', 'CODEX-LOCAL'), /已存在/)
  const validSource = validateWorktreeRequest(settings, app.db, 'codex-local', 'wt-clean')
  assert.equal(validSource.id, 'codex-local')
})

test('首次启动与后续扫描 Hermes 使用同一配置，直到用户确认添加', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-hermes-init-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const saved = {
    HERMES_HOME: process.env.HERMES_HOME,
    Path: process.env.Path,
    PATH: process.env.PATH,
    MAOQIU_CONNECTOR_CONFIG: process.env.MAOQIU_CONNECTOR_CONFIG
  }
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  t.after(restoreEnv)

  delete process.env.MAOQIU_CONNECTOR_CONFIG
  if ('Path' in process.env) process.env.Path = ''
  if ('PATH' in process.env) process.env.PATH = ''

  const fakeHermesHome = join(root, 'Hermes profile with spaces')
  process.env.HERMES_HOME = fakeHermesHome
  const dataDir = join(root, 'workbench')
  mkdirSync(dataDir, { recursive: true })
  const settings = connectorSettings({ root: process.cwd(), workspace: root, dataDir })
  const initial = readFileSync(settings.file, 'utf8')
  assert.deepEqual(discoverHermes(settings).candidates, [])

  const binDir = join(fakeHermesHome, 'bin')
  mkdirSync(binDir, { recursive: true })
  const fakeHermesBin = join(binDir, process.platform === 'win32' ? 'hermes.exe' : 'hermes')
  writeFileSync(fakeHermesBin, '')
  const otherDir = join(root, 'second install')
  mkdirSync(otherDir)
  const otherLauncher = join(otherDir, process.platform === 'win32' ? 'hermes.cmd' : 'hermes')
  writeFileSync(otherLauncher, '')
  process.env.PATH = `"${otherDir}"`
  const discovered = discoverHermes(settings)
  assert.deepEqual(discovered.candidates.map(candidate => candidate.command), [fakeHermesBin, otherLauncher])
  assert.deepEqual(discoverHermes(settings), discovered)
  assert.equal(readFileSync(settings.file, 'utf8'), initial)
  assert.equal(settingsView(settings).instances.some(instance => instance.adapterKey === 'hermes'), false)
})

test('readCodexLocalSummary 只读解析顶层供应商字段并在首个 section 前停止', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-codex-toml-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  assert.deepEqual(readCodexLocalSummary(root), { modelProvider: null, model: null })
  writeFileSync(join(root, 'config.toml'), [
    '# 注释行',
    'model = "gpt-6.1-sol" # 行尾注释',
    "model_provider = 'custom' # 单引号",
    '[model_providers.custom]',
    'model = "must-not-read"',
    'model_provider = "other"',
    'api_key = "TOP-SECRET"'
  ].join('\n'))
  assert.deepEqual(readCodexLocalSummary(root), { modelProvider: 'custom', model: 'gpt-6.1-sol' })
})

test('Codex 供应商切换核对配置与影响范围，同模式保留归档及清除话题', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-codex-switch-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const savedOverride = process.env.MAOQIU_CONNECTOR_CONFIG
  delete process.env.MAOQIU_CONNECTOR_CONFIG
  let app
  t.after(async () => {
    if (savedOverride === undefined) delete process.env.MAOQIU_CONNECTOR_CONFIG
    else process.env.MAOQIU_CONNECTOR_CONFIG = savedOverride
    if (app) {
      const close = app.close()
      app.server.closeAllConnections()
      await close
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  app = startServer({ port: 0, dataDir, chat: false })
  await once(app.server, 'listening')
  const settings = connectorSettings({ root: process.cwd(), workspace: root, dataDir })
  const connectorConfig = JSON.parse(readFileSync(settings.file, 'utf8'))
  connectorConfig.instances.find(item => item.id === 'codex-local').env = { CODEX_HOME: join(root, 'codex-home') }
  writeFileSync(settings.file, JSON.stringify(connectorConfig))

  const codexScope1 = '1'.repeat(64)
  const dshScope = '2'.repeat(64)
  app.db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run('codex-local', 'local', 'Codex', 'codex', root, '["run"]', new Date().toISOString(), 1, '{}', 'default', codexScope1)
  app.db.prepare(`INSERT INTO instances(id,nodeId,name,adapterKey,workspaceRef,availableActions,lastSeen,online,capabilities,profileId,runtimeScopeId)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run('dsh-local', 'local', 'DSH', 'dsh', root, '["run"]', new Date().toISOString(), 1, '{}', 'default', dshScope)

  const officialConfig = readFileSync(settings.file)
  const alreadyOfficial = switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'official' })
  assert.equal(alreadyOfficial.noChange, true)
  assert.deepEqual(readFileSync(settings.file), officialConfig)
  assert.equal(app.db.prepare("SELECT runtimeScopeId FROM instances WHERE id='codex-local'").get().runtimeScopeId, codexScope1)

  // 无绑定原生会话时，同一实例可直接切换并清旧 scope。
  const firstSwitch = switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'native' })
  assert.equal(firstSwitch.applied, true)
  assert.equal(firstSwitch.requiresConfirmation, false)
  assert.equal(firstSwitch.boundThreads, 0)
  assert.equal(settingsView(settings).instances.find(i => i.id === 'codex-local').codexProviderMode, 'native')
  const afterFirst = app.db.prepare('SELECT online, runtimeScopeId FROM instances WHERE id=?').get('codex-local')
  assert.equal(afterFirst.online, 0)
  assert.equal(afterFirst.runtimeScopeId, null)
  assert.equal(app.db.prepare('SELECT runtimeScopeId FROM instances WHERE id=?').get('dsh-local').runtimeScopeId, dshScope)

  // 存在已绑定原生话题时，未确认前不改文件也不改数据库；确认后标记失效并归档旧话题。
  const codexScope2 = '3'.repeat(64)
  app.db.prepare("UPDATE instances SET runtimeScopeId=?, online=1 WHERE id='codex-local'").run(codexScope2)
  const createdAt = new Date().toISOString()
  const insertThread = app.db.prepare(`INSERT INTO threads(id,kind,title,instanceId,state,sessionId,createdAt,nativeReleased,nativeRuntimeScopeId)
    VALUES(?,?,?,?,?,?,?,0,?)`)
  insertThread.run('thread-codex-bound', 'native', '旧 Codex 话题', 'codex-local', 'active', 'native-codex-sess-1', createdAt, codexScope2)
  insertThread.run('thread-codex-purged', 'native', '已清除话题', 'codex-local', 'purged', 'native-codex-sess-2', createdAt, codexScope2)
  insertThread.run('thread-codex-archived', 'native', '已归档话题', 'codex-local', 'archived', 'native-codex-sess-3', createdAt, codexScope2)

  const sameConfig = readFileSync(settings.file)
  const sameMode = switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'native' }, codexScope2)
  assert.deepEqual(sameMode, { applied: false, noChange: true, requiresConfirmation: false, boundThreads: 0 })
  assert.deepEqual(readFileSync(settings.file), sameConfig)
  assert.equal(app.db.prepare("SELECT online FROM instances WHERE id='codex-local'").get().online, 1)
  assert.equal(app.db.prepare("SELECT state FROM threads WHERE id='thread-codex-bound'").get().state, 'active')
  assert.equal(app.db.prepare("SELECT state FROM threads WHERE id='thread-codex-archived'").get().state, 'archived')

  const newNativeScope = 'a'.repeat(64)
  const changedNative = switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'native' }, newNativeScope)
  assert.equal(changedNative.requiresConfirmation, true)
  assert.equal(changedNative.boundThreads, 3)

  const needConfirm = switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'official' })
  assert.equal(needConfirm.requiresConfirmation, true)
  assert.equal(needConfirm.boundThreads, 3)
  assert.equal(settingsView(settings).instances.find(i => i.id === 'codex-local').codexProviderMode, 'native')
  assert.equal(app.db.prepare('SELECT runtimeScopeId FROM instances WHERE id=?').get('codex-local').runtimeScopeId, codexScope2)
  assert.equal(app.db.prepare('SELECT nativeInvalid FROM threads WHERE id=?').get('thread-codex-bound').nativeInvalid, null)

  const codexHome = join(root, 'codex-home')
  mkdirSync(codexHome)
  writeFileSync(join(codexHome, 'config.toml'), 'model_provider = "fixture"\n')
  const afterConfigEdit = switchCodexProviderMode(settings, app.db, {
    instanceId: 'codex-local', codexProviderMode: 'official', confirmationToken: needConfirm.confirmationToken
  })
  assert.equal(afterConfigEdit.requiresConfirmation, true)
  assert.notEqual(afterConfigEdit.confirmationToken, needConfirm.confirmationToken)
  insertThread.run('thread-review-must-refresh', 'native', '确认期间新话题', 'codex-local', 'archived', 'native-codex-sess-4', createdAt, codexScope2)
  const refreshed = switchCodexProviderMode(settings, app.db, {
    instanceId: 'codex-local', codexProviderMode: 'official', confirmationToken: afterConfigEdit.confirmationToken
  })
  assert.equal(refreshed.requiresConfirmation, true)
  assert.equal(refreshed.boundThreads, 4)
  assert.notEqual(refreshed.confirmationToken, afterConfigEdit.confirmationToken)
  const confirmed = switchCodexProviderMode(settings, app.db, {
    instanceId: 'codex-local',
    codexProviderMode: 'official',
    confirmationToken: refreshed.confirmationToken
  })
  assert.equal(confirmed.applied, true)
  assert.equal(confirmed.boundThreads, 4)
  assert.equal(confirmed.invalidatedThreads, 4)
  assert.equal(settingsView(settings).instances.find(i => i.id === 'codex-local').codexProviderMode, 'official')
  const archived = app.db.prepare('SELECT state, nativeInvalid FROM threads WHERE id=?').get('thread-codex-bound')
  assert.equal(archived.state, 'archived')
  assert.match(archived.nativeInvalid, /Codex 供应商配置已切换/)
  const purged = app.db.prepare("SELECT state,nativeReleased,nativeRuntimeScopeId FROM threads WHERE id='thread-codex-purged'").get()
  assert.deepEqual({ ...purged }, { state: 'purged', nativeReleased: 0, nativeRuntimeScopeId: codexScope2 })
  assert.equal(app.db.prepare('SELECT runtimeScopeId FROM instances WHERE id=?').get('codex-local').runtimeScopeId, null)
  const switchedBack = switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'native' })
  assert.equal(switchedBack.applied, true)
  assert.equal(switchedBack.boundThreads, 0)
  const codexScope3 = '4'.repeat(64)
  app.db.prepare("UPDATE instances SET runtimeScopeId=? WHERE id='codex-local'").run(codexScope3)
  const nativeConfig = readFileSync(settings.file)
  assert.equal(switchCodexProviderMode(settings, app.db, { instanceId: 'codex-local', codexProviderMode: 'native' }, newNativeScope).applied, true)
  assert.deepEqual(readFileSync(settings.file), nativeConfig)
  assert.equal(app.db.prepare("SELECT runtimeScopeId FROM instances WHERE id='codex-local'").get().runtimeScopeId, newNativeScope)
  assert.equal(app.db.prepare('SELECT runtimeScopeId FROM instances WHERE id=?').get('dsh-local').runtimeScopeId, dshScope)
})

test('启动恢复保留中断的后台轮次，标记需核对的自动执行并暂停关联计划', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-audit-recovery-'))
  let app
  t.after(async () => {
    if (app) {
      app.server.closeAllConnections()
      await app.close()
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const dataDir = join(root, 'data')
  const db = openDatabase(dataDir)
  let goalId, goalJobId, iterationId, scheduleId, scheduleJobId, occurrenceId
  try {
    const origin = createThread(db, dataDir, { instanceId: 'main', title: 'recovery source' })
    const goal = createGoal(db, dataDir, {
      title: 'interrupted goal', goalText: 'synthetic recovery fixture', originThreadId: origin.id,
      startImmediately: true
    })
    goalId = goal.id
    iterationId = randomUUID()
    goalJobId = Number(db.prepare(`INSERT INTO chat_jobs(threadId,messageId,status,kind,payload)
      VALUES(?,?,'working','goal_turn',?)`).run(goal.workThreadId,
      db.prepare('SELECT id FROM messages WHERE threadId=? ORDER BY rowid DESC LIMIT 1').get(goal.workThreadId).id,
      JSON.stringify({ goalId, iterationId, goalRevision: goal.revision, iterationNumber: 1, contextEpoch: 1 })).lastInsertRowid)
    db.prepare(`INSERT INTO goal_iterations(id,goalId,goalRevision,iterationNumber,triggerKind,triggerKey,status,chatJobId,createdAt)
      VALUES(?,?,1,1,'manual',?,'running',?,?)`).run(iterationId, goalId, 'crashed-goal-' + iterationId, goalJobId, new Date().toISOString())
    db.prepare("UPDATE goals SET status='running' WHERE id=?").run(goalId)

    const schedule = createSchedule(db, dataDir, {
      name: 'interrupted automation', originThreadId: origin.id, actionKind: 'agent_turn',
      instruction: 'synthetic recovery fixture', triggerKind: 'once',
      triggerConfig: { runAt: new Date(Date.now() + 86_400_000).toISOString() }, timezone: 'UTC'
    })
    scheduleId = schedule.id
    occurrenceId = randomUUID()
    const scheduleThread = schedule.workThreadId
    const scheduleMessageId = message(db, scheduleThread, 'system', 'activity', 'synthetic scheduled turn')
    scheduleJobId = Number(db.prepare(`INSERT INTO chat_jobs(threadId,messageId,status,kind,payload)
      VALUES(?,?,'working','automation_turn',?)`).run(scheduleThread, scheduleMessageId,
      JSON.stringify({ scheduleId, occurrenceId, scheduleRevision: schedule.revision })).lastInsertRowid)
    db.prepare(`INSERT INTO automation_occurrences(id,scheduleId,triggerKey,plannedAt,startedAt,status,chatJobId,createdAt)
      VALUES(?,?,?, ?,?,'running',?,?)`).run(occurrenceId, scheduleId, 'crashed-occurrence-' + occurrenceId,
      new Date().toISOString(), new Date().toISOString(), scheduleJobId, new Date().toISOString())
  } finally {
    db.close()
  }

  app = startServer({ port: 0, dataDir, chat: false })
  await once(app.server, 'listening')
  assert.equal(app.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(goalJobId).status, 'failed')
  assert.equal(app.db.prepare('SELECT status FROM chat_jobs WHERE id=?').get(scheduleJobId).status, 'failed')
  assert.equal(app.db.prepare('SELECT status FROM goal_iterations WHERE id=?').get(iterationId).status, 'failed')
  const interrupted = app.db.prepare('SELECT status,error,finishedAt FROM automation_occurrences WHERE id=?').get(occurrenceId)
  assert.equal(interrupted.status, 'uncertain')
  assert.match(interrupted.error, /核对执行结果/)
  assert.ok(interrupted.finishedAt)
  assert.equal(app.db.prepare('SELECT state FROM automation_schedules WHERE id=?').get(scheduleId).state, 'paused')
  assert.equal(app.db.prepare('SELECT status FROM goals WHERE id=?').get(goalId).status, 'paused')
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM chat_jobs WHERE kind IN ('goal_turn','automation_turn') AND status='queued'").get().count, 0)
})
