import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readLocal, writeLocal } from '../server/chat/model-settings.ts'

test('本地配置缓存复用解析，隔离调用方，写入和删除后立即失效', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'maoqiu-model-cache-'))
  const file = 'config.json'
  const path = join(dir, file)
  const fallback = { missing: true }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  writeLocal(dir, file, { nested: { value: 1 } })

  const stat = fs.statSync
  t.mock.method(fs, 'statSync', (...args) => {
    const actual = stat(...args)
    return args[0] === path ? { mtimeMs: 1, ctimeMs: 1, size: actual.size } : actual
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

  const parse = t.mock.method(JSON, 'parse')
  const first = readLocal(dir, file, fallback)
  first.nested.value = 9
  assert.deepEqual(readLocal(dir, './config.json', fallback), { nested: { value: 1 } })
  assert.equal(parse.mock.callCount(), 1)

  writeLocal(dir, file, { nested: { value: 2 } })
  assert.deepEqual(readLocal(dir, file, fallback), { nested: { value: 2 } })
  assert.equal(parse.mock.callCount(), 2)
  fs.unlinkSync(path)
  assert.strictEqual(readLocal(dir, file, fallback), fallback)
})
