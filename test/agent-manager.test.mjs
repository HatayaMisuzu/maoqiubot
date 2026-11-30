import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { agentManagerEnvironment, createAgentManager } = require('../desktop/agent-manager.cjs')

test('内置 Agent 管理器只继承运行所需环境与可选主题，不接收工作台访问密钥', () => {
  const env = agentManagerEnvironment({
    Path: 'C:\\Windows\\System32',
    USERPROFILE: 'C:\\Users\\fixture',
    HTTPS_PROXY: 'http://proxy.invalid:8080',
    OWNER_TOKEN: 'owner-secret',
    NODE_TOKEN: 'node-secret',
    OPENAI_API_KEY: 'provider-secret',
    MAOQIU_NODE_URL: 'http://127.0.0.1:1234',
    ELECTRON_RUN_AS_NODE: '1'
  }, { DSH_HOME: 'C:\\fixture\\dsh' }, 'C:\\fixture\\manager-data')

  assert.equal(env.Path, 'C:\\Windows\\System32')
  assert.equal(env.USERPROFILE, 'C:\\Users\\fixture')
  assert.equal(env.HTTPS_PROXY, 'http://proxy.invalid:8080')
  assert.equal(env.DSH_HOME, 'C:\\fixture\\dsh')
  assert.equal(env.MAOQIU_AGENT_MANAGER_DATA, 'C:\\fixture\\manager-data')
  assert.equal(env.MAOQIU_THEME, undefined)
  assert.equal(env.OWNER_TOKEN, undefined)
  assert.equal(env.NODE_TOKEN, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.MAOQIU_NODE_URL, undefined)
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)

  const darkEnv = agentManagerEnvironment({
    Path: 'C:\\Windows\\System32',
    OWNER_TOKEN: 'secret-owner'
  }, { CODEX_HOME: 'C:\\fixture\\codex' }, 'C:\\fixture\\data', 'dark')
  assert.equal(darkEnv.MAOQIU_THEME, 'dark')
  assert.equal(darkEnv.OWNER_TOKEN, undefined)
})

test('Windows 桌面管理器可打开随包可执行文件、拦截重复切换并正常退出', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-agent-manager-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const directory = join(root, 'build', 'agent-manager')
  mkdirSync(directory, { recursive: true })
  copyFileSync(process.execPath, join(directory, 'agent-manager.exe'))
  let stopped = 0
  const manager = createAgentManager({
    root,
    resourcesPath: '',
    packaged: false,
    userData: join(root, 'userData'),
    stopConnector: async () => { stopped++ },
    resumeConnector: () => {},
    assertIdle: () => {},
    instanceHomes: () => ({
      CODEX_HOME: join(root, 'codex'),
      DSH_HOME: join(root, 'dsh'),
      HERMES_HOME: join(root, 'hermes')
    })
  })

  assert.equal(manager.status().available, true)
  assert.deepEqual(await manager.open('dsh'), { available: true, active: true, instanceId: 'dsh' })
  assert.equal(stopped, 1)
  await assert.rejects(() => manager.open('codex-local'), /先关闭当前管理窗口后再切换/)
  await manager.stop()
  assert.equal(manager.status().active, false)
  assert.equal(manager.status().instanceId, undefined)
})

test('createAgentManager.codexProviders 仅读取非敏感供应商摘要且缺库时返回空数组', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-am-codex-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const userData = join(root, 'userData')
  const homes = {
    CODEX_HOME: join(root, 'codex-home'),
    DSH_HOME: join(root, 'dsh-home'),
    HERMES_HOME: join(root, 'hermes-home')
  }
  const manager = createAgentManager({
    root,
    resourcesPath: '',
    packaged: false,
    userData,
    stopConnector: async () => {},
    resumeConnector: () => {},
    assertIdle: () => {},
    instanceHomes: () => homes
  })

  assert.deepEqual(manager.codexProviders(homes), [])

  const scope = values => createHash('sha256')
    .update(JSON.stringify(values.map(p => process.platform === 'win32' ? p.toLowerCase() : p)))
    .digest('hex')
  const dbDir = join(userData, 'agent-manager', scope([homes.DSH_HOME]), scope([homes.CODEX_HOME, homes.HERMES_HOME]))
  mkdirSync(dbDir, { recursive: true })
  const db = new DatabaseSync(join(dbDir, 'cc-switch.db'))
  db.exec(`CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    app_type TEXT NOT NULL,
    name TEXT NOT NULL,
    settings_config TEXT NOT NULL,
    category TEXT,
    is_current BOOLEAN NOT NULL DEFAULT 0
  )`)
  db.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)')
    .run('codex-official', 'codex', 'OpenAI Official', '{"auth":{"token":"SECRET-TOKEN"}}', 'official', 0)
  db.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)')
    .run('default', 'codex', 'default', '{"env":{"OPENAI_API_KEY":"SECRET-KEY"}}', 'custom', 1)
  db.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)')
    .run('dsh-1', 'dsh', 'DSH Provider', '{"api_key":"SECRET-DSH"}', 'custom', 1)
  db.close()

  const listed = manager.codexProviders(homes)
  assert.deepEqual(listed, [
    { id: 'default', name: 'default', category: 'custom', isCurrent: true },
    { id: 'codex-official', name: 'OpenAI Official', category: 'official', isCurrent: false }
  ])
  assert.equal(JSON.stringify(listed).includes('SECRET'), false)
})
