import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginSandbox } from '../server/plugins/sandbox-client.ts'
import { pluginHost } from '../server/plugins/host.ts'
import { openDatabase } from '../server/db/index.ts'

test('Stage 6: 忽略 AbortSignal 的挂死插件在宽限期后强制回收工作进程，并明确标记并发受影响调用', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-plug-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const entry = join(dir, 'index.mjs')
  writeFileSync(entry, `
    export function activate(ctx) {
      ctx.registerTool({
        name: 'ignore_abort',
        description: 'ignores abort signal forever',
        risk: 'read',
        parameters: { type: 'object' },
        execute() { return new Promise(() => {}) }
      })
      ctx.registerTool({
        name: 'slow_sibling',
        description: 'sibling call running concurrently',
        risk: 'read',
        parameters: { type: 'object' },
        execute(_args, { signal }) {
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve({ ok: true }), 10_000)
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
          })
        }
      })
      ctx.registerTool({
        name: 'cooperative',
        description: 'respects abort signal',
        risk: 'read',
        parameters: { type: 'object' },
        execute(_args, { signal }) {
          return new Promise((resolve, reject) => {
            if (signal.aborted) return reject(new Error('cancelled'))
            const t = setTimeout(() => resolve({ ok: true }), 5000)
            signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')) }, { once: true })
          })
        }
      })
      ctx.registerTool({
        name: 'ping',
        description: 'returns pong',
        risk: 'read',
        parameters: { type: 'object' },
        execute() { return { pong: true } }
      })
    }
  `)

  // 1) 配合 AbortSignal 正常取消的插件保持健康，后续调用仍成功
  const sb1 = createPluginSandbox()
  t.after(() => sb1.stop())
  const reg1 = await sb1.activate({ entryPath: entry, config: {}, dataDir: dir })
  const coopKey = reg1.registrations.find(r => r.kind === 'tool' && r.name === 'cooperative').key
  const pingKey = reg1.registrations.find(r => r.kind === 'tool' && r.name === 'ping').key

  const ac1 = new AbortController()
  const pCoop = sb1.invoke('tool', coopKey, { args: {}, ctx: {} }, ac1.signal, { abortGraceMs: 400 })
  setTimeout(() => ac1.abort(), 50)
  await assert.rejects(() => pCoop)
  await new Promise(r => setTimeout(r, 500))
  // Worker must still be alive after cooperative abort
  const pong = await sb1.invoke('tool', pingKey, { args: {}, ctx: {} })
  assert.deepEqual(pong, { pong: true })

  // 2) 忽略 AbortSignal 的挂死调用在宽限期后强制终止工作进程，并给同行并发调用明确标记 PLUGIN_WORKER_TERMINATED_COLLATERAL
  const sb2 = createPluginSandbox()
  t.after(() => sb2.stop())
  let exitInfo = null
  sb2.onExit(info => { exitInfo = info })
  const reg2 = await sb2.activate({ entryPath: entry, config: {}, dataDir: dir })
  const hangKey = reg2.registrations.find(r => r.kind === 'tool' && r.name === 'ignore_abort').key
  const sibKey = reg2.registrations.find(r => r.kind === 'tool' && r.name === 'slow_sibling').key

  const ac2 = new AbortController()
  const pHang = sb2.invoke('tool', hangKey, { args: {}, ctx: {} }, ac2.signal, { abortGraceMs: 250 })
  const pSibling = sb2.invoke('tool', sibKey, { args: {}, ctx: {} }, undefined, { timeoutMs: 10_000 })
  setTimeout(() => ac2.abort(), 40)

  await assert.rejects(() => pHang)
  await assert.rejects(() => pSibling, err => err.code === 'PLUGIN_WORKER_TERMINATED_COLLATERAL')

  const deadline = Date.now() + 3000
  while (!exitInfo && Date.now() < deadline) await new Promise(r => setTimeout(r, 30))
  assert.ok(exitInfo, 'hung worker must exit after abort grace period')
  assert.equal(exitInfo.expected, false)
})

test('Stage 6: 插件工作进程崩溃后宿主立即注销工具并记录错误状态，支持重新启用恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-v17-host-'))
  const srcDir = join(dir, 'plug-src')
  mkdirSync(srcDir, { recursive: true })
  const db = openDatabase(join(dir, 'data'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  writeFileSync(join(srcDir, 'plugin.json'), JSON.stringify({
    id: 'crash-demo',
    name: 'Crash Demo',
    version: '1.0.0',
    hostApi: 1,
    description: 'Crash recovery test plugin',
    capabilities: ['tools'],
    entry: 'index.mjs'
  }))
  writeFileSync(join(srcDir, 'index.mjs'), `
    export function activate(ctx) {
      ctx.registerTool({
        name: 'boom',
        description: 'crashes worker',
        risk: 'read',
        parameters: { type: 'object' },
        execute() {
          setTimeout(() => process.exit(42), 10)
          return new Promise(() => {})
        }
      })
      ctx.registerTool({
        name: 'ok',
        description: 'works',
        risk: 'read',
        parameters: { type: 'object' },
        execute() { return { alive: true } }
      })
    }
  `)

  const host = pluginHost(join(dir, 'data'), () => {})
  t.after(() => host.close())
  await host.ready

  const sig = new AbortController().signal
  const imported = await host.manage({ action: 'stage', path: srcDir }, sig)
  const review = await host.manage({ action: 'review', id: 'crash-demo', version: 'candidate' }, sig)
  assert.ok(imported)
  await host.manage({ action: 'activate', id: 'crash-demo', digest: review.digest, trustCode: true, allowNetwork: false }, sig)

  const boomTool = host.tools.get('crash_demo__boom')
  assert.ok(boomTool, 'tool should be registered after activation')

  // 触发工作进程崩溃
  await assert.rejects(() => boomTool.execute({ db, dir, thread: { id: 't1', projectId: null }, current: { id: 'm1' }, signal: sig }, {}))

  // 等待 onExit 清理注册项并记录失败状态
  const deadline = Date.now() + 3000
  while (host.tools.has('crash_demo__boom') && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 30))
  }
  assert.equal(host.tools.has('crash_demo__boom'), false, 'crashed plugin tools must be unregistered immediately')
  const listed = host.list().plugins.find(p => p.id === 'crash-demo')
  assert.equal(listed.loaded, false)
  assert.ok(listed.error, 'crashed plugin error must be visible in list()')

  // 重新激活即可恢复正常使用
  await host.manage({ action: 'activate', id: 'crash-demo', digest: review.digest, trustCode: true, allowNetwork: false }, sig)
  const okTool = host.tools.get('crash_demo__ok')
  assert.ok(okTool)
  const res = await okTool.execute({ db, dir, thread: { id: 't1', projectId: null }, current: { id: 'm1' }, signal: sig }, {})
  assert.deepEqual(res, { alive: true })
})
