import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readProviderCredentialForOrigin, saveProviderCredential } from '../server/agent-models/store.ts'
import { readLocal, selectedModel, updateModelSettings, writeLocal } from '../server/chat/model-settings.ts'
import { loadLegacyDesktopSecrets, protectLocalSecret } from '../server/db/secret-protection.ts'
import { startServer } from '../server/index.ts'

const baseUrl = 'https://fixture.example'
const configuration = { action: 'save', name: 'Fixture model', model: 'fixture-model', baseUrl }
const chatKeys = 'chat-model-keys.json'
const agentKeys = 'agent-model-keys.json'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-secret-protection-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function desktopStorage() {
  const key = randomBytes(32)
  return {
    status: () => ({}),
    restart: async () => ({}),
    save: () => ({}),
    openPath: async () => '',
    protectSecret(value) {
      if (value === 'fixture-migration-reject') throw Error(value)
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([cipher.update(value), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
    },
    unprotectSecret(value) {
      const ciphertext = Buffer.from(value, 'base64')
      const cipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12))
      cipher.setAuthTag(ciphertext.subarray(12, 28))
      return Buffer.concat([cipher.update(ciphertext.subarray(28)), cipher.final()]).toString()
    }
  }
}

test('桌面桥接迁移历史主聊密钥并在重启后解密，保存失败不泄露凭据', async t => {
  const dir = fixture(t)
  const desktop = desktopStorage()
  const create = name => updateModelSettings(dir, { ...configuration, name }).models.at(-1).id
  const stringId = create('Legacy string')
  const objectId = create('Legacy object')
  const failedId = create('Unreadable')
  const protocol = 'openai-compatible'
  const broken = { baseUrl, protocol, protected: 'win_dpapi', ciphertext: 'invalid-fixture-blob' }
  writeLocal(dir, chatKeys, {
    [stringId]: 'fixture-legacy-string',
    [objectId]: { value: 'fixture-legacy-object', baseUrl, protocol },
    [failedId]: broken
  })
  writeFileSync(join(dir, agentKeys), JSON.stringify({
    legacy: { protected: 'local_file_0600', value: 'fixture-agent-legacy', origin: baseUrl, adapterKey: 'codex' },
    failed: { protected: 'local_file_0600', value: 'fixture-migration-reject', origin: baseUrl, adapterKey: 'codex' }
  }), { mode: 0o600 })
  let app
  try {
    for (let run = 0; run < 2; run++) {
      app = startServer({ dataDir: dir, port: 0, chat: false, desktop })
      await once(app.server, 'listening')
      assert.equal(selectedModel(dir, stringId).apiKey, 'fixture-legacy-string')
      assert.equal(selectedModel(dir, objectId).apiKey, 'fixture-legacy-object')
      assert.throws(() => selectedModel(dir, failedId), /无法读取已保存的主聊模型密钥/)
      const persisted = readLocal(dir, chatKeys, {})
      assert.equal(persisted[stringId].protected, 'electron_safe_storage')
      assert.equal(persisted[objectId].protected, 'electron_safe_storage')
      assert.deepEqual(persisted[failedId], broken)
      assert.equal(readProviderCredentialForOrigin(dir, 'legacy', baseUrl).value, 'fixture-agent-legacy')
      assert.equal(readProviderCredentialForOrigin(dir, 'failed', baseUrl).protection, 'local_file_restricted')
      const url = `http://127.0.0.1:${app.server.address().port}/api/v1/chat/models`
      const headers = { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' }
      const response = await fetch(url, { headers })
      assert.equal(response.status, 200)
      assert.doesNotMatch(await response.text(), /fixture-legacy-|ciphertext|invalid-fixture-blob/)
      const failure = await fetch(url, { method: 'POST', headers, body: JSON.stringify({
        ...configuration, apiKey: 'fixture-migration-reject'
      }) })
      assert.equal(failure.status, 503)
      assert.doesNotMatch(await failure.text(), /fixture-migration-reject/)
      assert.doesNotMatch(readFileSync(join(dir, 'diagnostics', 'runtime.log'), 'utf8'), /fixture-legacy-|fixture-migration-reject/)
      assert.doesNotMatch(readFileSync(join(dir, chatKeys), 'utf8'), /fixture-legacy-/)
      assert.doesNotMatch(readFileSync(join(dir, agentKeys), 'utf8'), /fixture-agent-legacy/)
      await app.close()
      app = undefined
    }
  } finally { await app?.close() }
})

test('禁用 DPAPI 时桌面和主聊均回退到受限文件', async t => {
  const dir = fixture(t)
  const previous = process.env.MAOQIU_DISABLE_DPAPI
  process.env.MAOQIU_DISABLE_DPAPI = '1'
  try {
    const desktop = desktopStorage()
    desktop.protectSecret = () => { assert.fail('protection bridge should not be called') }
    const app = startServer({ dataDir: dir, port: 0, chat: false, desktop })
    try {
      await once(app.server, 'listening')
      const id = updateModelSettings(dir, { ...configuration, apiKey: 'fixture-local-chat' }).models.at(-1).id
      saveProviderCredential(dir, 'local-agent', 'codex', 'fixture-local-agent', baseUrl)
      assert.equal(readLocal(dir, chatKeys, {})[id].protected, 'local_file_0600')
      assert.equal(readLocal(dir, agentKeys, {})['local-agent'].protected, 'local_file_0600')
      assert.equal(selectedModel(dir, id).apiKey, 'fixture-local-chat')
    } finally { await app.close() }
  } finally {
    if (previous === undefined) delete process.env.MAOQIU_DISABLE_DPAPI
    else process.env.MAOQIU_DISABLE_DPAPI = previous
  }
})

test('Windows 原始 DPAPI 凭据在桌面与 safeStorage 格式并存', { skip: process.platform !== 'win32' }, async t => {
  const dir = fixture(t)
  const legacy = protectLocalSecret(dir, 'fixture-native-dpapi')
  assert.equal(legacy.protected, 'win_dpapi')
  writeLocal(dir, agentKeys, { legacy: { ...legacy, origin: baseUrl, adapterKey: 'codex' } })
  const desktop = { ...desktopStorage(), unprotectLegacySecret: await loadLegacyDesktopSecrets(dir) }
  const app = startServer({ dataDir: dir, port: 0, chat: false, desktop })
  try {
    await once(app.server, 'listening')
    saveProviderCredential(dir, 'current', 'codex', 'fixture-desktop-current', baseUrl)
    assert.equal(readProviderCredentialForOrigin(dir, 'legacy', baseUrl).value, 'fixture-native-dpapi')
    assert.deepEqual(readProviderCredentialForOrigin(dir, 'current', baseUrl), {
      value: 'fixture-desktop-current', originMismatch: false, protection: 'electron_safe_storage'
    })
  } finally { await app.close() }
})
