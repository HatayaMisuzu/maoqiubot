import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { createAgentManager } = require('../desktop/agent-manager.cjs')

test('原生内置 Agent 管理兼容层不启动独立 EXE、不中断连接器并暴露只读迁移路径', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-agent-manager-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const userData = join(root, 'userData')
  const manager = createAgentManager({ userData })

  assert.deepEqual(manager.status(), { available: true, active: false, native: true })
  const opened = await manager.open('codex-local')
  assert.equal(opened.available, true)
  assert.equal(opened.active, false)
  assert.equal(opened.native, true)
  assert.deepEqual(manager.legacyRoots(), [join(userData, 'agent-manager')])
  await manager.stop()
  assert.equal(manager.status().active, false)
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
  const manager = createAgentManager({ userData })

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
