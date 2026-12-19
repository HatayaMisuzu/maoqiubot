import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { initAgentModelsAntigravitySchema } from '../server/db/nextgen.ts'
import { ensureBuiltinProviders, saveInstanceBinding } from '../server/agent-models/store.ts'
import { listAgentInstancesOverview } from '../server/agent-models/index.ts'
import { message } from '../server/tasks/thread-store.ts'
import settings from '../desktop/connector-settings.cjs'
import { discoverAntigravity, probeAntigravity } from '../desktop/antigravity-discovery.cjs'
import { validateIpcPayload } from '../desktop/ipc-schemas.cjs'

const agent = String.raw`
const {createInterface}=require('node:readline')
const {appendFileSync}=require('node:fs')
const log=(...row)=>appendFileSync(process.env.TEST_ACP_CALLS,JSON.stringify(row)+'\n')
const native='agy-session'
const cwd=process.cwd()
const available=['gemini-4-neon','gemini-4-hydrogen'].map(value=>({value,name:value}))
const efforts=['low','medium','high'].map(value=>({value,name:value}))
const config=(modelValue,effortValue='medium')=>({
  configOptions:[
    {id:'model',category:'model',type:'select',currentValue:modelValue,options:available},
    {id:'thought_level',category:'thought_level',type:'select',currentValue:effortValue,options:efforts}
  ]
})
const write=frame=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...frame})+'\n')
const update=text=>write({method:'session/update',params:{sessionId:native,
  update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
const permission=(id,title)=>write({id,method:'session/request_permission',params:{sessionId:native,
  toolCall:{title},options:[{optionId:'allow_once',name:'Allow once'}]}})
;(async()=>{
  let currentModel='gemini-4-neon', currentEffort='medium', promptRequest
  log('home',process.env.ANTIGRAVITY_HOME)
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params,result}=JSON.parse(line)
    const reply=value=>write({id,result:value})
    if(method==='initialize')reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.0-fixture'},
      agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},resume:{},fork:{}}}})
    if(method==='session/new'){log('new',params.cwd);reply({sessionId:native,...config(currentModel,currentEffort)})}
    if(method==='session/list'){
      log('list',params.cwd)
      reply({sessions:[{sessionId:'foreign',cwd:cwd+'/unrelated'},
        {sessionId:native,cwd,title:'Antigravity session',updatedAt:'2026-12-19T00:00:00Z'}]})
    }
    if(method==='session/load'){
      log('load',params.sessionId,params.cwd)
      reply(config(currentModel,currentEffort))
    }
    if(method==='session/set_config_option'){
      log('config',params.configId,params.value)
      if(params.configId==='model')currentModel=params.value
      if(params.configId==='thought_level')currentEffort=params.value
      reply(config(currentModel,currentEffort))
    }
    if(method==='session/prompt'){
      const text=params.prompt[0].text.replace(/^工作台通信 [^\n]*\n\n/,'')
      log('prompt',params.sessionId,text)
      if(text==='wait for cancel'){promptRequest=id;continue}
      if(text==='authorize tool'){promptRequest=id;permission('tool-permission','Authorize Antigravity tool');continue}
      update('Antigravity reply')
      reply({stopReason:'end_turn'})
    }
    if(id==='tool-permission'){
      log('tool permission',result.outcome.optionId)
      update('Antigravity tool approved')
      write({id:promptRequest,result:{stopReason:'end_turn'}})
    }
    if(method==='session/cancel'){
      log('cancel',params.sessionId)
      write({id:promptRequest,result:{stopReason:'cancelled'}})
    }
  }
})()
`

test('workbench connects Antigravity over ACP, tracks models/thought_level, approvals, cancellation, and error message ops', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'maoqiu-antigravity-test-'))
  const config = join(temp, 'node.json')
  const calls = join(temp, 'calls')
  const home = join(temp, 'agy-profile')
  const app = startServer({ port: 0, dataDir: join(temp, 'server'), chat: false })
  let child, exit
  async function stopConnector() {
    if (child?.connected) child.disconnect()
    if (!exit) return
    const stopped = await Promise.race([exit.then(() => true), delay(2000, false, { ref: false })])
    if (!stopped) child.kill()
    await exit
  }
  try {
    await once(app.server, 'listening')
    const address = '127.0.0.1:' + app.server.address().port
    writeFileSync(join(temp, 'acp'), agent)
    mkdirSync(home)
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ modelProvider: 'gemini', model: 'gemini-4-neon', thinkingLevel: 'high' }))
    writeFileSync(config, JSON.stringify({
      url: 'ws://' + address + '/api/v1/node',
      nodeId: 'local',
      stateDir: join(temp, 'node'),
      instances: [{
        id: 'antigravity-local',
        name: 'Antigravity',
        adapterKey: 'antigravity',
        workspaceRef: temp,
        command: process.execPath,
        args: ['acp'],
        env: { ANTIGRAVITY_HOME: home, TEST_ACP_CALLS: calls }
      }]
    }))
    writeFileSync(join(temp, 'server', 'desktop-connector.json'), readFileSync(config))

    function startConnector() {
      child = spawn(process.execPath, ['connector/index.ts', config], {
        env: { ...process.env, NODE_TOKEN: app.auth.cfg.nodes.local, MAOQIU_CONNECTOR_GENERATION: randomUUID() },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        windowsHide: true
      })
      exit = once(child, 'exit')
    }
    async function request(path, body, expected = 200) {
      const response = await fetch('http://' + address + '/api/v1' + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body)
      })
      const value = await response.json()
      assert.equal(response.status, expected, JSON.stringify(value))
      return value
    }
    async function wait(label, check) {
      const end = Date.now() + 10000
      while (Date.now() < end) {
        const value = await check()
        if (value) return value
        await delay(40)
      }
      assert.fail('Timed out: ' + label)
    }

    startConnector()
    const instance = await wait('Antigravity handshake', async () =>
      (await request('/instances')).find(i => i.id === 'antigravity-local' && i.online)
    )
    assert.equal(instance.adapterKey, 'antigravity')
    assert.equal(instance.capabilities.version, '1.0-fixture')

    const overview = listAgentInstancesOverview(app.db, join(temp, 'server'))
    assert.ok(overview.providers.some(p => p.id === 'antigravity-native' && p.adapterKey === 'antigravity'))
    const agyPlan = overview.instances.find(i => i.instanceId === 'antigravity-local')
    assert.ok(agyPlan)
    assert.equal(agyPlan.activeProviderId, 'antigravity-native')
    assert.equal(agyPlan.nativeConfig?.defaultModel, 'gemini-4-neon')

    const catalog = await request('/instances/antigravity-local/sessions')
    assert.deepEqual(catalog.items.map(item => item.id), ['agy-session'])

    const thread = await request('/threads', { instanceId: 'antigravity-local' })
    const path = '/threads/' + thread.id
    const snapshot = (runId, status) => wait(status, async () => {
      const state = await request(path)
      return state.run?.id === runId && state.run.status === status && state
    })

    const prepared = await request(path + '/model', { prepare: true })
    await snapshot(prepared.runId, 'completed')

    await request(path + '/model', { modelId: 'gemini-4-hydrogen', reasoningEffort: 'high' })
    const first = await request(path + '/messages', { text: 'authorize tool' })
    const tool = await snapshot(first.runId, 'waiting_input')
    assert.equal(tool.run.pendingRequest.text, 'Authorize Antigravity tool')
    await request('/runs/' + first.runId + '/commands', {
      kind: 'answer',
      nativeRequestId: tool.run.pendingRequest.requestId,
      choice: 'allow_once'
    })
    const completed = await snapshot(first.runId, 'completed')
    assert.equal(completed.thread.sessionId, 'agy-session')
    assert.ok(completed.messages.some(m => m.text === 'Antigravity tool approved'))

    const cancelRun = await request(path + '/messages', { text: 'wait for cancel' })
    await wait('prompt submission', async () =>
      (await request(path)).messages.some(m => m.data.runId === cancelRun.runId && m.data.controlReady)
    )
    await request('/runs/' + cancelRun.runId + '/commands', { kind: 'cancel' })
    await snapshot(cancelRun.runId, 'cancelled')

    // Verify workbench error message in external thread can be deleted while normal native message stays protected
    const extErrId = message(app.db, thread.id, 'system', 'error', '原生模型预读异常提示', { runId: first.runId })
    const nativeMsg = completed.messages.find(m => m.kind === 'message')
    assert.ok(nativeMsg)
    await request(path + '/lifecycle', { action: 'deleteMessage', messageId: nativeMsg.id }, 409)
    await request(path + '/lifecycle', { action: 'deleteMessage', messageId: extErrId }, 200)
    const deletedExt = (await request(path)).messages.find(m => m.id === extErrId)
    assert.equal(deletedExt?.kind, 'deleted_message')
    assert.equal(deletedExt?.text, '')

    const wire = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(wire.filter(([op]) => ['home', 'config', 'tool permission', 'cancel'].includes(op)), [
      ['home', home],
      ['config', 'model', 'gemini-4-hydrogen'],
      ['config', 'thought_level', 'high'],
      ['tool permission', 'allow_once'],
      ['cancel', 'agy-session']
    ])
  } finally {
    await stopConnector()
    await app.close()
    rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
})

test('desktop stores the Antigravity ACP entrypoint, validates IPC, and discovers/probes agy launchers', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'maoqiu-agy-settings-'))
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const launcherName = process.platform === 'win32' ? 'agy.cmd' : 'agy'
  const install = join(temp, 'agy install')
  const broken = join(temp, 'agy broken')
  mkdirSync(install)
  mkdirSync(broken)
  const goodPath = join(install, launcherName)
  const brokenPath = join(broken, launcherName)
  const script = join(install, 'fixture.cjs')
  const calls = join(temp, 'calls.jsonl')
  writeFileSync(script, `const {createInterface}=require('node:readline');
    createInterface({input:process.stdin}).on('line',line=>{
      const {method,id}=JSON.parse(line);
      require('node:fs').appendFileSync(process.env.TEST_ACP_CALLS,JSON.stringify({method,home:process.env.ANTIGRAVITY_HOME})+'\\n');
      process.stdout.write(JSON.stringify({id,result:{protocolVersion:1,agentInfo:{name:'antigravity'}}})+'\\n');
    });`)
  writeFileSync(goodPath, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 })
  writeFileSync(brokenPath, process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 })

  const file = join(temp, 'desktop-connector.json')
  writeFileSync(file, JSON.stringify({ stateDir: join(temp, 'node'), instances: [] }))
  const config = { file, workspace: temp, editable: true }
  const db = { prepare: () => ({ get: () => undefined }) }
  const instance = { id: 'antigravity-local', name: 'Antigravity', adapterKey: 'antigravity', profileId: 'default', command: goodPath, workspaceRef: temp }
  validateIpcPayload('connector:save', instance)
  const view = settings.saveInstance(config, db, instance)
  assert.ok(isAbsolute(view.instances[0].workspaceRef))
  assert.equal(view.instances[0].detectedCommand, goodPath)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).instances[0].args, ['acp'])
  assert.throws(() => settings.saveInstance(config, db, { ...instance, command: 'node' }), /官方可执行程序/)

  const standalone = join(temp, 'standalone.json')
  const configurationHome = join(temp, 'Antigravity custom profile')
  const entry = {
    id: 'configured-agy',
    name: 'Custom Antigravity',
    adapterKey: 'antigravity',
    workspaceRef: temp,
    profileId: 'custom',
    command: goodPath,
    args: ['acp'],
    env: { ANTIGRAVITY_HOME: configurationHome, TEST_ACP_CALLS: calls }
  }
  writeFileSync(standalone, JSON.stringify({
    stateDir: join(temp, 'node'),
    instances: [entry, { ...entry, id: 'broken-agy', command: brokenPath }, { ...entry, id: 'missing-agy', command: join(temp, 'missing', launcherName) }]
  }))
  const roConfig = { file: standalone, workspace: temp, editable: false }
  const discovery = discoverAntigravity(roConfig)
  assert.equal(discovery.editable, false)
  const [good, bad, missing] = discovery.candidates
  assert.deepEqual(good, { instanceId: 'configured-agy', name: 'Custom Antigravity', command: goodPath, configurationHome, profileId: 'custom', found: true })
  assert.equal(missing.found, false)
  validateIpcPayload('connector:antigravity-discover', undefined)
  validateIpcPayload('connector:antigravity-probe', good)
  assert.equal((await probeAntigravity(roConfig, missing)).status, 'missing')
  assert.equal((await probeAntigravity(roConfig, { ...good, command: script })).status, 'missing')
  assert.equal((await probeAntigravity(roConfig, good)).status, 'ready')
  assert.equal((await probeAntigravity(roConfig, bad)).status, 'failed')
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [{ method: 'initialize', home: configurationHome }])
})

test('SQLite migration upgrades legacy agent_providers and agent_instance_bindings to allow antigravity without data loss', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-agy-migrate-'))
  const db = new DatabaseSync(join(dir, 'legacy.sqlite'))
  t.after(() => {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  db.exec('PRAGMA foreign_keys=ON')
  db.exec(`
    CREATE TABLE events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, body TEXT);
    CREATE TABLE agent_providers(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, adapterKey TEXT NOT NULL CHECK(adapterKey IN ('codex','dsh','hermes')),
      protocol TEXT NOT NULL DEFAULT 'native', authMode TEXT NOT NULL DEFAULT 'native' CHECK(authMode IN ('official','api_key','env_key','native')),
      baseUrl TEXT, wireApi TEXT, envKeyName TEXT, credentialRef TEXT, credentialOrigin TEXT,
      modelsJson TEXT NOT NULL DEFAULT '[]', cachedModelsJson TEXT NOT NULL DEFAULT '[]', cachedAt TEXT, lastDiscoveryError TEXT,
      defaultModel TEXT, defaultEffort TEXT, supportedEffortsJson TEXT NOT NULL DEFAULT '[]', headersJson TEXT NOT NULL DEFAULT '{}',
      extraConfigJson TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'user',
      sourceFingerprint TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE TABLE agent_instance_bindings(
      instanceId TEXT PRIMARY KEY, adapterKey TEXT NOT NULL CHECK(adapterKey IN ('codex','dsh','hermes')),
      providerId TEXT REFERENCES agent_providers(id) ON DELETE SET NULL,
      defaultModel TEXT, defaultEffort TEXT, configVersion INTEGER NOT NULL DEFAULT 1, appliedVersion INTEGER NOT NULL DEFAULT 0,
      applyState TEXT NOT NULL DEFAULT 'saved' CHECK(applyState IN ('unconfigured','saved','pending_apply','applied','verified','failed')),
      effectiveJson TEXT NOT NULL DEFAULT '{}', lastTestJson TEXT, previousBindingJson TEXT, updatedAt TEXT NOT NULL,
      appliedBindingJson TEXT, pendingIntentJson TEXT, isolatedReason TEXT
    );
    INSERT INTO agent_providers(id,name,adapterKey,createdAt,updatedAt) VALUES('codex-official','Codex','codex','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    INSERT INTO agent_instance_bindings(instanceId,adapterKey,providerId,updatedAt) VALUES('codex-local','codex','codex-official','2026-01-01T00:00:00Z');
  `)
  initAgentModelsAntigravitySchema(db)
  ensureBuiltinProviders(db)
  const binding = saveInstanceBinding(db, dir, { instanceId: 'agy-1', adapterKey: 'antigravity', providerId: 'antigravity-native' })
  assert.equal(binding.providerId, 'antigravity-native')
  const preserved = db.prepare('SELECT instanceId, providerId FROM agent_instance_bindings ORDER BY instanceId').all()
  assert.deepEqual(preserved.map(r => [r.instanceId, r.providerId]), [['agy-1', 'antigravity-native'], ['codex-local', 'codex-official']])
})

test('workbench error output in main chat supports quoting, archiving, and deleting like normal assistant output', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-error-actions-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  t.after(async () => {
    const close = app.close()
    app.server.closeAllConnections()
    await close
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await once(app.server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + app.server.address().port
  const api = async (path, body, expected = 200) => {
    const res = await fetch(baseUrl + '/api/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const data = await res.json()
    assert.equal(res.status, expected, JSON.stringify(data))
    return data
  }

  const main = (await api('/threads')).find(item => item.kind === 'main')
  const errText = '模型接口返回 503：upstream temporarily unavailable'
  const errId = message(app.db, main.id, 'system', 'error', errText, { replyTo: 'u-1' })

  // 1. Quote the error output in a follow-up message
  const quoted = await api('/threads/' + main.id + '/messages', {
    text: '帮我排查这条报错',
    materialRefs: [{ type: 'message', id: errId }]
  })
  const threadAfterQuote = await api('/threads/' + main.id)
  const sentMsg = threadAfterQuote.messages.find(m => m.id === quoted.messageId)
  assert.equal(sentMsg.refs.length, 1)
  assert.equal(sentMsg.refs[0].id, errId)
  assert.equal(sentMsg.refs[0].text, errText)

  // 2. Archive the error output to Home materials
  const archived = await api('/submissions', {
    source: { title: errText.slice(0, 40), text: errText, author: '执行错误', platform: '小毛球 Bot 工作台', attachmentIds: [] }
  })
  assert.ok(archived.source?.id || archived.id)

  // 3. Delete the error output
  await api('/threads/' + main.id + '/lifecycle', { action: 'deleteMessage', messageId: errId })
  const threadAfterDelete = await api('/threads/' + main.id)
  const deletedErr = threadAfterDelete.messages.find(m => m.id === errId)
  assert.equal(deletedErr?.kind, 'deleted_message')
  assert.equal(deletedErr?.text, '')
})
