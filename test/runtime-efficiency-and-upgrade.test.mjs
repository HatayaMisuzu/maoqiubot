import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { startServer } from '../server/index.ts'
import { compatibleProvider } from '../server/chat/compatible.ts'
import {
  canonicalToolFingerprint,
  canRefreshReadReceipt,
  readReceiptRefreshMs
} from '../server/chat/execution-guard.ts'

const execFileAsync = promisify(execFile)
const repoRoot = resolve(import.meta.dirname, '..')

async function waitForJob(db, messageId, states, timeoutMs = 6000) {
  const wanted = new Set(Array.isArray(states) ? states : [states])
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const row = db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(messageId)
    if (row && wanted.has(row.status)) return row
    await delay(25)
  }
  throw new Error(`Timed out waiting for job ${messageId}`)
}

test('跨数据库版本更新与回退：支持前向试迁与预留备份、迁移失败全量回退旧库旧版、拒绝直接降级', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-cross-db-'))
  const dataDir = join(root, 'data')
  const appDir = join(root, 'app')
  const runtimeDir = join(root, 'runtime')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })
  mkdirSync(runtimeDir, { recursive: true })

  copyFileSync(join(repoRoot, 'desktop', 'launcher', 'launcher.cjs'), join(runtimeDir, 'launcher.cjs'))
  copyFileSync(join(repoRoot, 'desktop', 'launcher', 'release-layout.cjs'), join(runtimeDir, 'release-layout.cjs'))
  copyFileSync(join(repoRoot, 'desktop', 'launcher', 'supervisor.cjs'), join(runtimeDir, 'supervisor.cjs'))
  writeFileSync(join(appDir, 'package-lock.json'), JSON.stringify({ packages: {} }))

  const launcherPath = join(runtimeDir, 'launcher.cjs')
  const runLauncher = async (...args) => {
    const res = await execFileAsync(process.execPath, [launcherPath, root, ...args], {
      cwd: root, windowsHide: true, timeout: 30_000
    })
    return res.stdout.trim()
  }

  const installVersionedRelease = (name, schemaVersion, { failOnReal = false } = {}) => {
    const relDir = join(appDir, name)
    mkdirSync(join(relDir, 'scripts'), { recursive: true })
    mkdirSync(join(relDir, 'desktop'), { recursive: true })
    copyFileSync(join(repoRoot, 'desktop', 'installed-client.cjs'), join(relDir, 'desktop', 'installed-client.cjs'))
    const commit = createHash('sha1').update(name).digest('hex')
    writeFileSync(join(relDir, 'source-revision.json'), JSON.stringify({ commit, dirty: false }))

    const hostScript = `
import { createServer } from 'node:http'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dataDir = process.env.MAOQIU_DATA
const release = process.env.MAOQIU_RELEASE
const paused = process.env.MAOQIU_START_PAUSED === '1'
const targetVer = ${schemaVersion}
const failOnReal = ${JSON.stringify(failOnReal)}
const realDataDir = ${JSON.stringify(dataDir)}
const commit = ${JSON.stringify(commit)}

mkdirSync(dataDir, { recursive: true })
const dbPath = join(dataDir, 'workbench.sqlite')
const db = new DatabaseSync(dbPath)
const currentVer = Number(db.prepare('PRAGMA user_version').get().user_version)
if (currentVer > targetVer) {
  db.close()
  process.exit(3)
}
db.exec('CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY, val TEXT)')
if (currentVer < targetVer) {
  if (targetVer >= 3) {
    db.exec('CREATE TABLE IF NOT EXISTS v3_meta(k TEXT PRIMARY KEY, v TEXT)')
    db.prepare("INSERT OR REPLACE INTO v3_meta(k, v) VALUES('migrated_from', ?)").run(String(currentVer))
  }
  db.exec('PRAGMA user_version = ' + targetVer)
}
if (failOnReal && dataDir === realDataDir) {
  // Mutate real DB to v3 and crash before ready -> launcher must restore v1 DB + rel-v1!
  db.prepare("INSERT OR REPLACE INTO items(id, val) VALUES('broken', 'bad-write')").run()
  db.close()
  process.exit(4)
}

const token = 'synthetic-owner-token-1234567890'
writeFileSync(join(dataDir, 'access.local.json'), JSON.stringify({ ownerToken: token, nodes: { local: 'synthetic-node-token-1234567890' } }))
let awaitingActivation = paused
const lockFile = join(dataDir, 'host.lock')
const server = createServer((req, res) => {
  if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<div id="shell">ok</div>')
  if (req.url === '/api/v1/runtime/installed' && req.method === 'GET') {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      pid: process.pid, release, source: { commit, dirty: false },
      handingOff: awaitingActivation, awaitingActivation, connector: true
    }))
  }
  if (req.url === '/api/v1/runtime/installed' && req.method === 'POST') {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (body.action === 'activate') {
        awaitingActivation = false
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ active: true }))
      }
      if (body.action === 'stop' || body.action === 'update') {
        res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ stopping: true }))
        setTimeout(() => { try { db.close() } catch {} rmSync(lockFile, { force: true }); server.close(() => process.exit(0)) }, 20)
        return
      }
      res.writeHead(400).end('{}')
    })
    return
  }
  res.writeHead(404).end('{}')
})
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  writeFileSync(lockFile, JSON.stringify({ host: '127.0.0.1', pid: process.pid, port, startedAt: new Date().toISOString() }))
})
setTimeout(() => { try { db.close() } catch {} process.exit(0) }, 20_000).unref()
`
    writeFileSync(join(relDir, 'scripts', 'installed-host.ts'), hostScript)
  }

  installVersionedRelease('rel-v1', 1)
  installVersionedRelease('rel-v1-bad', 1, { failOnReal: true })
  installVersionedRelease('rel-v3-bad', 3, { failOnReal: true })
  installVersionedRelease('rel-v3-good', 3)

  writeFileSync(join(root, 'current'), 'rel-v1\n')
  const file = join(dataDir, 'workbench.sqlite')
  await assert.rejects(() => runLauncher('update', 'rel-v1-bad'), /已恢复版本 rel-v1/)
  assert.equal(existsSync(file), false, 'first install must not retain a partial database')
  const seed = new DatabaseSync(file)
  seed.exec('CREATE TABLE items(id TEXT PRIMARY KEY, val TEXT); PRAGMA user_version = 1;')
  seed.exec(`CREATE TABLE commands(id TEXT PRIMARY KEY, attachment TEXT, status TEXT);
    INSERT INTO commands VALUES ('c1','a1','pending')`)
  seed.prepare("INSERT INTO items(id, val) VALUES('keep', 'v1-data')").run()
  seed.close()

  t.after(async () => {
    try { await runLauncher('stop') } catch {}
    await delay(100)
    rmSync(root, { recursive: true, force: true })
  })

  // 1) Cross-version migration that passes dry-run but crashes on real dataDir -> full rollback to v1 & rel-v1!
  await assert.rejects(() => runLauncher('update', 'rel-v3-bad'), /已恢复版本 rel-v1/)
  assert.equal(readFileSync(join(root, 'current'), 'utf8').trim(), 'rel-v1')
  const afterFailDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  assert.equal(afterFailDb.prepare('PRAGMA user_version').get().user_version, 1, 'schema version must roll back to v1')
  assert.deepEqual(afterFailDb.prepare('SELECT id, val FROM items').all().map(r => ({ id: r.id, val: r.val })), [{ id: 'keep', val: 'v1-data' }])
  afterFailDb.close()

  const injection = join(root, 'interrupt.cjs')
  const marker = join(root, 'updating.json')
  const fault = async (operation, candidate) => {
    writeFileSync(injection, `
      const fs = require('node:fs')
      const original = fs.${operation}
      const target = ${JSON.stringify(file)}
      fs.${operation} = (from, to, ...args) => {
        if ((to === target && from.startsWith(target + '.restore-')) || to.startsWith(target + '.restore-'))
          throw Object.assign(Error('simulated restore error'), { code: 'EIO' })
        return original(from, to, ...args)
      }`)
    await assert.rejects(execFileAsync(process.execPath, ['--require', injection, launcherPath, root, 'update', candidate],
      { cwd: root, windowsHide: true, timeout: 30_000 }), /simulated restore error|EIO/)
    assert.ok(existsSync(marker), 'rollback failure must preserve updating.json')
    const state = JSON.parse(readFileSync(marker, 'utf8'))
    assert.equal(state.phase, 'restoring')
    assert.equal(state.fromDbVersion, 1)
    assert.ok(existsSync(state.dbBackupPath))
    const status = JSON.parse(await runLauncher('status'))
    assert.equal(status.running, false)
    assert.equal(status.updating.error, 'EIO')
    return state
  }
  for (const [operation, version, online] of [['renameSync', 'rel-v3-bad', false], ['copyFileSync', 'rel-v1-bad', true]]) {
    if (online) await runLauncher('background')
    const { dbBackupPath, wasRunning } = await fault(operation, version)
    assert.equal(wasRunning, online)
    const backup = readFileSync(dbBackupPath)
    rmSync(dbBackupPath)
    await assert.rejects(runLauncher('background'), /备份/)
    assert.equal(existsSync(dbBackupPath), false)
    assert.equal(existsSync(marker), true)
    writeFileSync(dbBackupPath, 'damaged')
    await assert.rejects(runLauncher('repair-update'), /备份/)
    assert.equal(existsSync(marker), true)
    writeFileSync(dbBackupPath, backup)
    const oldHost = join(appDir, 'rel-v1', 'scripts', 'installed-host.ts')
    if (online) {
      const oldSource = readFileSync(oldHost)
      writeFileSync(oldHost, 'process.exit(1)')
      await assert.rejects(runLauncher('repair-update'), /宿主/)
      assert.ok(existsSync(dbBackupPath))
      writeFileSync(oldHost, oldSource)
    }
    await runLauncher('repair-update')
    const status = JSON.parse(await runLauncher('status'))
    await runLauncher('repair-update')
    assert.equal(JSON.parse(await runLauncher('status')).pid, status.pid)
    assert.equal(status.running, online)
    assert.equal(status.selectedRelease, 'rel-v1')
    assert.equal(existsSync(marker), false)
    assert.equal(existsSync(dbBackupPath), false)
    const restored = new DatabaseSync(file, { readOnly: true })
    try {
      assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 1)
      assert.deepEqual(restored.prepare('SELECT val FROM items').all().map(x => x.val), ['v1-data'])
      assert.deepEqual({ ...restored.prepare('SELECT * FROM commands').get() }, { id: 'c1', attachment: 'a1', status: 'pending' })
    } finally { restored.close() }
    if (online) await runLauncher('stop')
  }

  // 2) Healthy cross-version forward upgrade v1 -> v3 succeeds with pre-migration backup
  const okOut = JSON.parse(await runLauncher('update', 'rel-v3-good'))
  assert.equal(okOut.selectedRelease, 'rel-v3-good')
  assert.equal(okOut.migratedDatabase.from, 1)
  assert.equal(okOut.migratedDatabase.to, 3)
  assert.equal(existsSync(join(okOut.migratedDatabase.preMigrationBackup, 'workbench.sqlite')), true)
  const migratedDb = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  assert.equal(migratedDb.prepare('PRAGMA user_version').get().user_version, 3)
  assert.equal(migratedDb.prepare("SELECT v FROM v3_meta WHERE k='migrated_from'").get().v, '1')
  assert.deepEqual(migratedDb.prepare('SELECT id, val FROM items').all().map(r => ({ id: r.id, val: r.val })), [{ id: 'keep', val: 'v1-data' }])
  migratedDb.close()

  // 3) Direct downgrade v3 -> v1 must be explicitly rejected without modifying DB or selection
  await assert.rejects(() => runLauncher('update', 'rel-v1'), /不支持直接降级/)
  assert.equal(readFileSync(join(root, 'current'), 'utf8').trim(), 'rel-v3-good')
})

test('模型兼容性增强：多字段严格网关自动回退、数组型 content 解析、空参数与缺 ID 兜底', async t => {
  const seenBodies = []
  let mode = 'strict_fallback'
  const srv = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seenBodies.push(body)
      if (mode === 'strict_fallback') {
        if ('stream_options' in body) {
          return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }))
        }
        if ('parallel_tool_calls' in body) {
          return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unsupported parameter: parallel_tool_calls' } }))
        }
        if ('max_completion_tokens' in body) {
          return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unrecognized parameter: max_completion_tokens, use max_tokens' } }))
        }
        if ('temperature' in body) {
          return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'temperature is not supported with this model' } }))
        }
        if (body.tools?.some(tl => tl.function?.parameters?.additionalProperties !== undefined)) {
          return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'additionalProperties is not supported in tool parameters' } }))
        }
        // Return array-style content parts + tool call with empty arguments & missing id
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              content: [{ type: 'text', text: '准备读取时间' }],
              tool_calls: [{ type: 'function', function: { name: 'utility_clock', arguments: '' } }]
            }
          }]
        }))
      }
      // Second mode: array content reply
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: { content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] }
        }]
      }))
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => new Promise(r => { srv.closeAllConnections(); srv.close(r) }))

  const provider = compatibleProvider({
    model: {
      id: 'm-strict', name: 'Strict Gateway', protocol: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, chatPath: '/chat/completions', modelsPath: '/models',
      model: 'strict-1', allowLanHttp: true, outputLimitField: 'max_completion_tokens',
      temperature: 0.7, outputTokens: 256, timeoutMs: 10_000,
      structured: false, tools: true, vision: false, stream: false,
      shareProject: false, sharePersonal: true, shareAttachments: false
    }
  })

  const toolRes = await provider.generate('sys\nhi', [], {
    tools: [{ name: 'utility_clock', description: 'clock', parameters: { type: 'object', properties: {}, additionalProperties: false } }]
  })
  assert.equal(toolRes.action, 'tool')
  assert.equal(toolRes.tool, 'utility_clock')
  assert.equal(toolRes.arguments, '{}')
  assert.ok(toolRes.nativeCall?.id?.startsWith('call_0_'), 'missing tool_call.id should get synthetic fallback id')
  assert.equal(seenBodies.length, 5, 'should adapt across all 4 rejected fields and succeed on 5th attempt')

  mode = 'array_reply'
  const textRes = await provider.generate('sys\nhi', [], { tools: [] })
  assert.equal(textRes.action, 'reply')
  assert.equal(textRes.text, '第一段第二段')
})

test('主 Bot 防重复调用与推进效率：规范化指纹、长窗口读缓存、目录搜索直曝工具、坏参数自纠及连续空搜提示', async t => {
  // 1) Unit checks for canonical fingerprint & refresh windows
  assert.notEqual(
    canonicalToolFingerprint('home_search', '{"limit":10,"query":"  Alpha   Beta "}'),
    canonicalToolFingerprint('home_search', '{"query":"alpha beta","limit":10}')
  )
  assert.equal(readReceiptRefreshMs('tool_catalog_search'), 120_000)
  assert.equal(readReceiptRefreshMs('home_search'), 120_000)
  assert.equal(readReceiptRefreshMs('task_progress'), 5_000)
  assert.equal(
    canRefreshReadReceipt(
      { ok: true, stateRevision: 'r1', executedAt: 1000 },
      { retrySafe: true, stateRevision: 'r1', now: 15_000, refreshAfterMs: readReceiptRefreshMs('home_search') }
    ),
    false,
    'static search receipt must stay cached within same turn when stateRevision is unchanged'
  )

  // 2) End-to-end mainWorker turn:
  //    Step 1: tool_catalog_search("计算") -> auto-exposes utility_calculate without needing tool_schema_read!
  //    Step 2: malformed JSON args for utility_calculate -> recovers gracefully instead of 502!
  //    Step 3: valid utility_calculate(expression="6*7") -> executes once
  //    Step 4: duplicate home_search with reordered JSON keys + whitespace -> replayed from cache!
  //    Step 5: two consecutive empty home_search queries -> 2nd empty result carries stop-searching hint!
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-eff-'))
  let step = 0
  const seenToolResults = []
  let sawCalcAutoExposed = false
  const app = startServer({
    port: 0,
    dataDir: dir,
    chatProvider: {
      name: 'mock-efficiency',
      async generate(prompt, _att, options) {
        step++
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        if (ctx.toolResults?.length) seenToolResults.push(ctx.toolResults[0])
        if (step === 1) {
          return { action: 'tool', tool: 'tool_catalog_search', arguments: JSON.stringify({ query: '计算' }) }
        }
        if (step === 2) {
          sawCalcAutoExposed = (options?.tools ?? ctx.availableTools ?? []).some(tl => tl.name === 'utility_calculate')
          // Single malformed JSON tool call should recover gracefully
          return {
            action: 'tool', tool: 'utility_calculate', arguments: '{bad json',
            toolCalls: [{ tool: 'utility_calculate', arguments: '{bad json', invalidArguments: true }]
          }
        }
        if (step === 3) {
          return { action: 'tool', tool: 'utility_calculate', arguments: JSON.stringify({ expression: '6*7' }) }
        }
        if (step === 4) {
          return { action: 'tool', tool: 'home_search', arguments: '{"query":"不存在词A","limit":5}' }
        }
        if (step === 5) {
          // Semantically identical query with reordered keys & extra spaces -> must replay from cache!
          return { action: 'tool', tool: 'home_search', arguments: '{"limit": 5, "query": "不存在词A"}' }
        }
        if (step === 6) {
          // 2nd distinct empty search -> must include stop-searching hint!
          return { action: 'tool', tool: 'home_search', arguments: '{"query":"不存在词B","limit":5}' }
        }
        return { action: 'reply', text: '全部完成：42' }
      }
    }
  })
  await once(app.server, 'listening')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const threadRes = await fetch(base + '/threads', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'content-type': 'application/json' },
    body: JSON.stringify({ title: '效率回归测试' })
  })
  assert.equal(threadRes.status, 200)
  const thread = await threadRes.json()
  const sendRes = await fetch(`${base}/threads/${thread.id}/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '帮我查一下工具并算一下' })
  })
  assert.equal(sendRes.status, 200)
  const sent = await sendRes.json()
  const doneJob = await waitForJob(app.db, sent.messageId, ['done', 'failed'])
  assert.equal(doneJob.status, 'done', 'turn should recover from malformed tool args and complete cleanly')
  assert.equal(sawCalcAutoExposed, true, 'tool_catalog_search should auto-expose matched tool on the next step')

  const badArgOutcome = seenToolResults.find(r => r.errorCategory === 'invalid_arguments')
  assert.ok(badArgOutcome, 'malformed single tool call should return invalid_arguments guidance')

  const replayedDup = seenToolResults.find(r => r.tool === 'home_search' && r.duplicateReceipt === true)
  assert.ok(replayedDup, 'reordered-key duplicate search must be replayed instead of re-executed')

  const secondEmpty = seenToolResults.find(r => r.tool === 'home_search' && r.executed === true && typeof r.hint === 'string' && r.hint.includes('停止重复换词搜索'))
  assert.ok(secondEmpty, '2nd consecutive empty search should include stop-searching hint')

  const replyMsg = app.db.prepare("SELECT text FROM messages WHERE threadId=? AND role='assistant' ORDER BY rowid DESC LIMIT 1").get(thread.id)
  assert.equal(replyMsg.text, '全部完成：42')
})
