import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection, createServer as createTcpServer } from 'node:net'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { checkedDirectory } from './package-desktop.mjs'

const preview = checkedDirectory(process.argv[2] ?? '.')
const build = resolve(import.meta.dirname, '..', 'build')
const relativePath = relative(build, preview)
assert.ok(relativePath && !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith('..' + sep),
  '只允许测试 build 下的隔离安装')
const executable = join(preview, 'MaoQiu.exe')
const dataDir = join(preview, 'data')
const configFile = join(dataDir, 'desktop-connector.json')
const connectorConfig = readFileSync(configFile, 'utf8')
assert.deepEqual(JSON.parse(connectorConfig).instances, [], '测试需要空白的独立连接器配置')
const run = async (...args) => (await promisify(execFile)(executable, args, {
  encoding: 'utf8', timeout: 90_000, windowsHide: true
})).stdout.trim()
const selected = () => readFileSync(join(preview, 'current'), 'utf8').trim()
const initial = selected()
const { releasePath, releaseFiles, fileDigest } = createRequire(import.meta.url)('../desktop/launcher/release-layout.cjs')
const entryHash = fileDigest(executable)
// Explicitly package intentional synthetic changes. A further, unrecorded
// mutation must be rejected before any candidate code can run.
function packageFixture(directory, migrate = false) {
  const file = join(directory, 'source-revision.json')
  const meta = JSON.parse(readFileSync(file, 'utf8'))
  if (migrate) {
    meta.required.database++
    writeFileSync(join(directory, 'runtime-api.json'), JSON.stringify(meta.required) + '\n')
  }
  meta.files = releaseFiles(directory)
  writeFileSync(file, JSON.stringify(meta) + '\n')
}
const options = process.argv.slice(3)
const verifyConnectorCrash = options.includes('--connector-crash')
const verifyNetworkDrop = options.includes('--network-drop')
const preparedCandidate = options.find(option => !option.startsWith('--'))

function stage(prefix) {
  const release = `${prefix}-${randomUUID().slice(0, 8)}`
  execFileSync(process.execPath, [join(import.meta.dirname, 'install-preview.mjs'), '--stage', preview, release], {
    encoding: 'utf8', timeout: 50_000, windowsHide: true
  })
  return release
}
async function waitFor(label, predicate) {
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline) {
    const result = await predicate()
    if (result) return result
    await delay(100)
  }
  assert.fail('等待超时：' + label)
}
const activeLock = () => JSON.parse(readFileSync(join(dataDir, 'host.lock'), 'utf8'))
const origin = lock => `http://127.0.0.1:${lock.port}`
async function api(path, body, lock = activeLock(), expected = 200) {
  const { ownerToken } = JSON.parse(readFileSync(join(dataDir, 'access.local.json'), 'utf8'))
  const response = await fetch(origin(lock) + '/api/v1' + path, {
    headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000)
  })
  const value = await response.json()
  assert.equal(response.status, expected, value.error)
  return value
}

assert.equal(JSON.parse(await run('status')).running, false, '测试前须停止该隔离预览')
const fixture = join(preview, 'handoff-fixture-' + randomUUID().slice(0, 8))
mkdirSync(fixture)
const nativeLog = join(fixture, 'prompts.log')
const releaseNative = join(fixture, 'resume-native')
const agent = join(fixture, 'acp.cjs')
writeFileSync(agent, String.raw`
const { createInterface } = require('node:readline')
const { appendFileSync, existsSync } = require('node:fs')
const { randomUUID } = require('node:crypto')
const [log, release] = process.argv.slice(2)
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (method === 'session/new') send({ id, result: { sessionId: randomUUID() } })
  if (method === 'session/prompt') {
    appendFileSync(log, params.prompt[0].text + '\n')
    const timer = setInterval(() => {
      if (!existsSync(release)) return
      clearInterval(timer)
      send({ method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native handoff receipt' } } } })
      send({ id, result: { stopReason: 'end_turn' } })
    }, 50)
  }
})
`)
writeFileSync(configFile, JSON.stringify({
  ...JSON.parse(connectorConfig), instances: [{
    id: 'fixture-native', name: 'DSH handoff fixture', adapterKey: 'dsh', workspaceRef: fixture,
    command: join(preview, 'runtime', 'node.exe'), args: [agent, nativeLog, releaseNative],
    env: { DSH_HOME: join(fixture, 'dsh-home') }
  }]
}))

let releaseModel
const modelGate = new Promise(resolve => { releaseModel = resolve })
let modelCalls = 0
const model = createServer(async (request, response) => {
  for await (const _chunk of request) { /* Drain the test body before holding the response. */ }
  modelCalls++
  await modelGate
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message: { content: 'main handoff receipt' }, finish_reason: 'stop' }] }))
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')
let linkUp = true
const sockets = new Set()
const proxy = verifyNetworkDrop ? createTcpServer(inbound => {
  if (!linkUp) return inbound.destroy()
  const outbound = createConnection({ port: activeLock().port, host: '127.0.0.1' })
  for (const [socket, peer] of [[inbound, outbound], [outbound, inbound]]) {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      sockets.delete(socket)
      peer.destroy()
    })
    socket.pipe(peer)
  }
}) : null
if (proxy) {
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
}
let testHost
let originalHost
try {
  const candidate = preparedCandidate ?? stage('handoff')
  const candidateRoot = releasePath(preview, candidate)
  assert.ok(candidateRoot)
  const candidateInfo = JSON.parse(await run('candidates')).candidates.find(item => item.release === candidate)
  if (proxy) {
    testHost = join(candidateRoot, 'scripts', 'installed-host.ts')
    originalHost = readFileSync(testHost, 'utf8')
    const assignment = 'MAOQIU_NODE_URL: `ws://127.0.0.1:${port}/api/v1/node`'
    assert.ok(originalHost.includes(assignment))
    writeFileSync(testHost, originalHost.replace(assignment, `MAOQIU_NODE_URL: dataDir === ${JSON.stringify(dataDir)} ?
      'ws://127.0.0.1:${proxy.address().port}/api/v1/node' : \`ws://127.0.0.1:\${port}/api/v1/node\``))
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim()
  assert.equal(candidateInfo.source.commit, commit)
  const frontend = join(candidateRoot, 'web-demo', 'index.html')
  appendFileSync(frontend, '\n<!-- handoff-candidate-front-end -->\n')
  packageFixture(candidateRoot)
  const invalid = stage('preflight-missing-front')
  writeFileSync(join(releasePath(preview, invalid), 'web-demo', 'index.html'), 'service preflight must reject this')
  const failsLive = stage('live-start-failure')
  const failedHost = join(releasePath(preview, failsLive), 'scripts', 'installed-host.ts')
  writeFileSync(failedHost, `if (process.env.MAOQIU_DATA === ${JSON.stringify(dataDir)}) process.exit(1)\n` + readFileSync(failedHost, 'utf8'))
  packageFixture(releasePath(preview, failsLive))
  const changesSchema = stage('schema-change')
  const migrations = join(releasePath(preview, changesSchema), 'server', 'db', 'index.ts')
  const migrationSource = readFileSync(migrations, 'utf8')
  const lastMigration = migrationSource.match(/\}, migrateBotUsageBreakdownColumns[^\]]*\]\)/)?.[0]
  assert.ok(lastMigration, '测试夹具需要更新至当前数据库迁移入口')
  const migration = `${lastMigration.slice(0, -2)}, db => db.exec("CREATE TABLE installed_schema_fixture (id INTEGER PRIMARY KEY)")])`
  writeFileSync(migrations, migrationSource.replace(lastMigration, migration))
  const schemaRoot = releasePath(preview, changesSchema)
  // First let a migration pass on a new DB but fail on an isolated snapshot.
  const migrationScript = join(schemaRoot, 'scripts', 'installed-host.ts')
  const normalScript = readFileSync(migrationScript, 'utf8')
  writeFileSync(migrationScript, `if (process.env.MAOQIU_DATA?.endsWith("migration-data")) process.exit(2)\n` + normalScript)
  packageFixture(schemaRoot, true)

  await run('background')
  const oldLock = activeLock()
  await waitFor('原生测试 Agent 已登记', async () => (await api('/instances')).some(i => i.id === 'fixture-native' && i.online))
  await assert.rejects(run('update', invalid), /候选文件完整性/)
  assert.equal(activeLock().pid, oldLock.pid)
  packageFixture(releasePath(preview, invalid))
  await assert.rejects(run('update', invalid), /候选版本无法提供前端/)
  assert.equal(activeLock().pid, oldLock.pid)
  assert.equal(selected(), initial)
  await assert.rejects(run('update', changesSchema), /独立宿主未能启动/)
  assert.equal(activeLock().pid, oldLock.pid)
  assert.equal(selected(), initial)
  const existingDatabase = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  try {
    assert.equal(existingDatabase.prepare("SELECT 1 FROM sqlite_schema WHERE name='installed_schema_fixture'").get(), undefined)
  } finally {
    existingDatabase.close()
  }
  console.log('候选在隔离库应用了新迁移。现有数据库及运行宿主保持原版本。')

  if (preparedCandidate) {
    const candidateDependencies = dirname(candidateRoot)
    assert.notEqual(candidateDependencies, dirname(releasePath(preview, initial)))
    const packagePath = join(candidateDependencies, 'node_modules', 'fflate', 'package.json')
    const hiddenPackage = packagePath + '.handoff-check'
    assert.ok(!existsSync(hiddenPackage))
    renameSync(packagePath, hiddenPackage)
    try {
      await assert.rejects(run('update', candidate), /缺少可读的锁定依赖 node_modules\/fflate/)
      assert.equal(activeLock().pid, oldLock.pid)
      assert.equal(selected(), initial)
    } finally {
      renameSync(hiddenPackage, packagePath)
    }
    const hostFile = join(candidateRoot, 'scripts', 'installed-host.ts')
    const actualModule = createRequire(hostFile).resolve('fflate')
    const contained = relative(dirname(packagePath), actualModule)
    assert.ok(!isAbsolute(contained) && contained && contained !== '..' && !contained.startsWith('..' + sep))
    console.log('候选缺少锁定依赖时拒绝更新，原宿主与版本选择保持不变。')
  }

  const native = await api('/threads', { instanceId: 'fixture-native' })
  const nativeWork = await api(`/threads/${native.id}/messages`, { text: 'handoff native run' })
  await waitFor('第一轮原生任务开始', () => existsSync(nativeLog))
  const settingsBefore = await api('/runtime/installed', { action: 'connector-settings', channel: 'connector:settings' })
  const busyConnector = await api('/runtime/installed', { action: 'connector-settings', channel: 'connector:restart' }, oldLock, 409)
  assert.match(busyConnector.error, /仍有运行或待核对操作/)
  const settingsAfter = await api('/runtime/installed', { action: 'connector-settings', channel: 'connector:settings' })
  assert.equal(settingsAfter.connectorGeneration, settingsBefore.connectorGeneration)
  const defer = assert.rejects(run('update', candidate), /交接已延后/)
  await waitFor('旧宿主开始等待交接', async () => (await api('/runtime/installed', undefined, oldLock)).handingOff)
  await api('/projects', { name: 'rejected during handoff' }, oldLock, 503)
  await defer
  assert.equal(activeLock().pid, oldLock.pid)
  assert.equal(selected(), initial)
  assert.ok(['queued', 'running'].includes((await api(`/threads/${native.id}`)).run.status))
  const savedProject = await api('/projects', { name: 'accepted after defer' })
  if (verifyConnectorCrash) {
    await assert.rejects(run('stop'), /交接已延后/)
    const stopped = JSON.parse(await run('status'))
    assert.equal(stopped.pid, oldLock.pid)
    assert.equal(stopped.supervision.paused, false, '拒绝停止后须恢复监督')
  }
  console.log('候选预检失败和活动原生任务超时均保留旧宿主，超时后恢复接单。')

  const { models } = await api('/chat/models', {
    action: 'save', name: 'handoff model fixture', model: 'fixture/handoff',
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'fixture-only', stream: false, structured: false
  })
  await api('/chat/models', { action: 'select', id: models.at(-1).id })
  const main = await api('/threads', { instanceId: 'main' })
  await api(`/threads/${main.id}/messages`, { text: 'handoff main run' })
  await waitFor('主聊已到达模型夹具', () => modelCalls === 1)
  const updating = run('update', candidate)
  void updating.catch(() => {})
  await waitFor('旧宿主再次暂停接单', async () => (await api('/runtime/installed', undefined, oldLock)).handingOff)
  writeFileSync(releaseNative, '')
  await delay(500)
  assert.equal(activeLock().pid, oldLock.pid, '主聊仍活动时不得停止旧宿主')
  releaseModel()

  const result = JSON.parse(await updating)
  assert.equal(result.selectedRelease, candidate)
  const updated = activeLock()
  assert.notEqual(updated.pid, oldLock.pid)
  assert.throws(() => process.kill(oldLock.pid, 0), { code: 'ESRCH' })
  const status = await api('/runtime/installed')
  assert.equal(status.release, candidate)
  assert.deepEqual(status.source, candidateInfo.source)
  assert.equal(status.connector, true)
  assert.equal(status.handingOff, false)
  assert.match(await (await fetch(origin(updated))).text(), /handoff-candidate-front-end/)
  const nativeResult = await api(`/threads/${native.id}`)
  assert.equal(nativeResult.run.status, 'completed')
  assert.ok(nativeResult.messages.some(message => message.text === 'native handoff receipt'))
  assert.ok((await api(`/threads/${main.id}`)).messages.some(message => message.text === 'main handoff receipt'))
  assert.ok((await api('/projects')).items.some(project => project.id === savedProject.id))
  assert.equal(modelCalls, 1)
  assert.equal(readFileSync(nativeLog, 'utf8').split('handoff native run').length - 1, 1)
  const receipts = new DatabaseSync(join(dataDir, 'node-local', 'connector.sqlite'), { readOnly: true })
  try {
    assert.deepEqual(receipts.prepare('SELECT count(*) AS n FROM outbox').get().n, 0)
    const receipt = receipts.prepare(`SELECT c.status, a.status AS confirmed FROM commands c
      JOIN receipt_acks a ON a.id=c.id WHERE json_extract(c.body,'$.runId')=?`).get(nativeWork.runId)
    assert.deepEqual({ ...receipt }, { status: 'done', confirmed: 'done' })
  } finally {
    receipts.close()
  }
  console.log('同一 EXE 更新后启动了新宿主。原生任务和主聊各执行一次，连接器最终回执已落盘确认。')

  await assert.rejects(run('update', failsLive), new RegExp('已恢复版本 ' + candidate))
  assert.equal(selected(), candidate)
  assert.equal((await api('/runtime/installed')).release, candidate)
  assert.ok((await api('/projects')).items.some(project => project.id === savedProject.id))
  console.log('临时盘预检通过、真实数据目录启动失败的候选已自动恢复到上一个可用版本。')

  if (verifyConnectorCrash) {
    const host = activeLock()
    const getConnector = () => api('/runtime/installed', { action: 'connector-settings', channel: 'connector:settings' })
    const before = await getConnector()
    assert.ok(before.connectorGeneration)
    rmSync(releaseNative)
    const interrupted = await api('/threads', { instanceId: 'fixture-native' })
    const interruptedText = 'connector crash after acceptance'
    const work = await api(`/threads/${interrupted.id}/messages`, { text: interruptedText })
    await waitFor('原生任务已接受并记录一次请求', () => readFileSync(nativeLog, 'utf8').includes(interruptedText))
    assert.ok(Number.isSafeInteger(host.pid) && host.pid > 0)
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const source = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${host.pid}' | Where-Object {
      $_.ExecutablePath -eq $env:MAOQIU_TEST_NODE -and $_.CommandLine.Contains($env:MAOQIU_TEST_CONNECTOR)
    } | Select-Object -ExpandProperty ProcessId`
    const connectorPid = Number(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', source], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, env: { ...process.env,
        MAOQIU_TEST_NODE: join(preview, 'runtime', 'node.exe'), MAOQIU_TEST_CONNECTOR: join(candidateRoot, 'connector', 'index.ts') }
    }).trim())
    assert.ok(Number.isSafeInteger(connectorPid) && connectorPid > 0, '只能结束已核对的隔离连接器进程')
    process.kill(connectorPid, 'SIGKILL')
    await waitFor('自动替换连接器并恢复本机 Agent', async () => {
      const after = await getConnector()
      return after.connectorGeneration !== before.connectorGeneration &&
        after.connectorRegistration.instances.some(item => item.id === 'fixture-native' && item.online)
    })
    assert.equal(activeLock().pid, host.pid)
    assert.equal((await api('/runtime/installed')).connectorRecovery.attempts, 1)
    await waitFor('结果不明的原生任务进入待核对', async () => (await api(`/threads/${interrupted.id}`)).run.status === 'uncertain')
    writeFileSync(releaseNative, '')
    await delay(1500)
    assert.equal(readFileSync(nativeLog, 'utf8').split(interruptedText).length - 1, 1)
    const db = new DatabaseSync(join(dataDir, 'node-local', 'connector.sqlite'), { readOnly: true })
    try {
      const receipt = db.prepare(`SELECT c.status, a.status AS confirmed FROM commands c
        JOIN receipt_acks a ON a.id=c.id WHERE json_extract(c.body,'$.runId')=?`).get(work.runId)
      assert.deepEqual({ ...receipt }, { status: 'uncertain', confirmed: 'uncertain' })
    } finally { db.close() }
    console.log('连接器在原生任务已接受后被结束。宿主自动恢复连接，本轮保留待核对回执且请求未重发。')
  }

  if (verifyNetworkDrop) {
    const host = activeLock()
    const getConnector = () => api('/runtime/installed', { action: 'connector-settings', channel: 'connector:settings' })
    const before = await getConnector()
    assert.ok(before.connectorGeneration)
    rmSync(releaseNative)
    const thread = await api('/threads', { instanceId: 'fixture-native' })
    const prompt = 'network drop after acceptance'
    const work = await api(`/threads/${thread.id}/messages`, { text: prompt })
    await waitFor('原生任务已被接受', () => readFileSync(nativeLog, 'utf8').includes(prompt))
    linkUp = false
    for (const socket of sockets) socket.destroy()
    await waitFor('宿主显示网络连接已断开', async () => (await api('/runtime/installed')).connector === false)
    writeFileSync(releaseNative, '')
    const db = new DatabaseSync(join(dataDir, 'node-local', 'connector.sqlite'), { readOnly: true })
    try {
      const saved = db.prepare(`SELECT id,status FROM commands WHERE json_extract(body,'$.runId')=?`)
      const receipt = await waitFor('断网期间的最终结果已持久化', () => {
        const command = saved.get(work.runId)
        return command?.status === 'done' && command
      })
      const pending = db.prepare("SELECT count(*) AS n FROM outbox WHERE json_extract(event,'$.commandId')=?")
      assert.ok(pending.get(receipt.id).n > 0)
      assert.notEqual((await api(`/threads/${thread.id}`)).run.status, 'completed')
      await assert.rejects(run('stop'), /交接已延后/)
      assert.equal(activeLock().pid, host.pid)
      linkUp = true
      await waitFor('同一连接器重连后补送最终回执', () => {
        const ack = db.prepare('SELECT status FROM receipt_acks WHERE id=?').get(receipt.id)
        return ack?.status === 'done' && pending.get(receipt.id).n === 0
      })
    } finally { db.close() }
    const delivered = await api(`/threads/${thread.id}`)
    assert.equal(delivered.run.status, 'completed')
    assert.equal(delivered.messages.filter(message => message.text === 'native handoff receipt').length, 1)
    assert.equal((await getConnector()).connectorGeneration, before.connectorGeneration)
    assert.equal(activeLock().pid, host.pid)
    assert.equal(readFileSync(nativeLog, 'utf8').split(prompt).length - 1, 1)
    console.log('隔离网络中断时原生任务完成并保留最终结果。重连后同一宿主和连接器补送回执，原生请求与交付均只有一次。')
  }

  await run('stop')
  const registeredConfig = readFileSync(configFile, 'utf8')
  const conflictingConfig = JSON.parse(registeredConfig)
  conflictingConfig.instances[0].workspaceRef = dirname(fixture)
  writeFileSync(configFile, JSON.stringify(conflictingConfig))
  await run('background')
  await waitFor('已登记实例的工作区冲突被明确拒绝', async () => {
    const settings = await api('/runtime/installed', { action: 'connector-settings', channel: 'connector:settings' })
    return settings.connectorRegistration.error?.includes('拒绝了本次实例登记')
  })
  await run('stop')
  assert.equal(JSON.parse(await run('status')).running, false)
  console.log('连接器登记被拒时，已确认所有任务和持久回执的宿主仍可正常停止。')
  writeFileSync(configFile, registeredConfig)

  if (preparedCandidate) {
    await run('background')
    await run('update', initial)
    assert.equal(selected(), initial)
    assert.equal((await api('/runtime/installed')).release, initial)
    assert.ok((await api('/projects')).items.some(project => project.id === savedProject.id))
    console.log('使用同一入口切回原版本及其依赖，交接前创建的项目继续可读。')
  }
  writeFileSync(migrationScript, normalScript)
  packageFixture(schemaRoot)
  await run('background')
  const upgraded = JSON.parse(await run('update', changesSchema))
  assert.equal(upgraded.migratedDatabase.to, upgraded.migratedDatabase.from + 1)
  assert.ok(existsSync(join(upgraded.migratedDatabase.preMigrationBackup, 'workbench.sqlite')))
  assert.ok((await api('/projects')).items.some(project => project.id === savedProject.id))
  const migratedHost = activeLock()
  await assert.rejects(run('update', initial), /不支持直接降级/)
  assert.equal(activeLock().pid, migratedHost.pid)
  assert.equal(selected(), changesSchema)
  assert.equal(fileDigest(executable), entryHash)
  const verified = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  try {
    assert.ok(verified.prepare("SELECT 1 FROM sqlite_schema WHERE name='installed_schema_fixture'").get())
    assert.equal(verified.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(verified.prepare('PRAGMA foreign_key_check').get(), undefined)
  } finally { verified.close() }
  console.log('同一入口前向迁移、保留迁移前快照和原项目、拒绝直接降库通过。')
} finally {
  writeFileSync(releaseNative, '')
  releaseModel()
  model.closeAllConnections()
  model.close()
  try {
    linkUp = true
    await run('stop')
  } finally {
    proxy?.close()
    for (const socket of sockets) socket.destroy()
    if (testHost && originalHost) {
      writeFileSync(testHost, originalHost)
      packageFixture(dirname(dirname(testHost)))
    }
    writeFileSync(configFile, connectorConfig)
  }
}
