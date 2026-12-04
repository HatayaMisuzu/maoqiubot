import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { addressAllowed } from '../server/plugins/http.ts'
import { defaultSubbotPermissions } from '../server/subbots/index.ts'

const repo = fileURLToPath(new URL('../', import.meta.url))
const packRoot = id => join(repo, 'plugins', 'packs', ['local-workbench', 'repo-workbench', 'web-research'].includes(id) ? 'batch1' : 'batch2', id)
const decision = (tool, args) => ({ action: 'tool', tool, arguments: JSON.stringify(args) })

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-node-host-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const pending = new Map()
  const requests = []
  const completed = new Map()
  const app = startServer({ dataDir: join(root, 'data'), port: 0, chatProvider: {
    name: 'reviewed backend fixture decisions', async generate(prompt, _attachments, wire) {
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const key = pending.has(input.currentUserRequest) ? input.currentUserRequest : input.currentEvent?.scheduleName ?? input.currentEvent?.title
      const action = pending.get(key)
      if (!action) return { action: 'reply', text: 'fixture ready' }
      requests.push({ key, tools: wire.tools.length })
      const results = input.toolResults ?? []
      const receipt = results.find(item => item.tool === action.tool)
      if (receipt) {
        if (input.currentEvent?.kind === 'goal_turn' && receipt.ok && !results.some(item => item.tool === 'home_record_save'))
          return decision('home_record_save', { body: JSON.stringify({ plugin: action.tool, result: receipt.result }), type: 'note' })
        if (input.currentEvent?.kind === 'goal_turn' && receipt.ok) assert.equal(results.find(item => item.tool === 'home_record_save')?.ok, true, '后台记录必须由真实工具写入成功')
        completed.set(key, receipt)
        if (input.currentEvent?.kind === 'goal_turn') return { action: 'propose_complete', text: '真实清单已入库并验收', evidence: [{ evidenceKind: 'home_record', refId: results.find(item => item.tool === 'home_record_save').result.id }] }
        if (input.currentEvent?.kind === 'automation_turn') return { action: 'reply', text: `后台真实目录文件数 ${receipt.result?.files ?? 0}，已保存执行回执` }
        return { action: 'reply', text: receipt.ok ? '已核对宿主真实回执' : '已核对明确错误回执' }
      }
      if (!results.some(item => item.tool === 'tool_catalog_search')) return decision('tool_catalog_search', { query: action.tool })
      if (!results.some(item => item.tool === 'tool_schema_read')) return decision('tool_schema_read', { name: action.tool })
      return decision(action.tool, action.args)
    }
  } })
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }) })
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const headers = { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' }
  async function api(path, body, expected = 200) {
    const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined })
    const result = await response.json()
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const plugin = body => api('/chat/plugins', body)
  async function install(id) {
    const staged = await plugin({ action: 'stage', path: packRoot(id) })
    const review = await plugin({ action: 'review', id, version: 'pending' })
    assert.equal(review.digest, staged.digest)
    await plugin({ action: 'activate', id, digest: staged.digest, trustCode: true, allowNetwork: true })
    return staged.digest
  }
  let serial = 0
  async function call(tool, args, opts = {}) {
    const key = `${tool} ${++serial}`
    pending.set(key, { tool, args })
    const thread = await api('/threads', { title: key })
    const sent = await api(`/threads/${thread.id}/messages`, { text: key })
    let approvals = 0
    let changed = false
    for (let attempt = 0; attempt < 700; attempt++) {
      if (completed.has(key)) return { ...completed.get(key), approvals, threadId: thread.id, messageId: sent.messageId }
      const snapshot = await api(`/threads/${thread.id}`)
      const proposal = snapshot.mainChat?.pending.find(item => item.messageId === sent.messageId)?.proposal
      if (proposal) {
        approvals++
        await api('/chat/approve', { messageId: sent.messageId, approvalId: proposal.id, approved: opts.approve !== false })
      }
      if (!changed && opts.onRunning && snapshot.messages.some(item => item.kind === 'tool' && item.data?.tool === 'tool_schema_read')) {
        changed = true
        await opts.onRunning()
      }
      const reply = snapshot.messages.find(item => item.role === 'assistant' && item.data?.replyTo === sent.messageId)
      if (reply && !completed.has(key)) assert.fail(`${key} ended without tool result: ${reply.text}`)
      if (opts.acceptStopped) {
        const job = app.db.prepare('SELECT status,inFlight FROM chat_jobs WHERE messageId=?').get(sent.messageId)
        if (job && ['failed', 'cancelled'].includes(job.status)) return { stopped: true, job, threadId: thread.id, messageId: sent.messageId }
      }
      await delay(20)
    }
    assert.fail(`${key} did not return a host receipt`)
  }
  await api('/chat/policy', { readRoots: [workspace], writeRoots: [workspace], toolBudget: 50, toolHardLimit: 80 })
  return { root, workspace, app, api, plugin, install, call, requests, base, headers, pending, completed }
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('N04/N06: 真实聊天发现并调用固定进程、Git、办公草稿、存储清单及有限监听，越界与账户负向拒绝', async t => {
  const f = await fixture(t)
  for (const id of ['local-workbench', 'repo-workbench', 'personal-office', 'storage-recovery', 'watch-notify', 'web-research', 'extension-hub']) await f.install(id)
  const process = await f.call('local_workbench__process_check', { root: 0, observeMs: 80 })
  assert.equal(process.ok, true, JSON.stringify(process))
  assert.equal(process.result.running.state, 'running')
  assert.equal(process.result.stopped.state, 'cancelled')
  assert.ok(process.result.started.pid > 0)

  const directory = join(f.workspace, 'repository')
  mkdirSync(directory)
  git(directory, 'init')
  writeFileSync(join(directory, 'sample.txt'), 'before\n')
  git(directory, 'add', '--', 'sample.txt')
  git(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture initial')
  writeFileSync(join(directory, 'sample.txt'), 'after\n')
  for (const operation of ['status', 'diff', 'log', 'branches', 'remotes']) {
    const result = await f.call('repo_workbench__repository_read', { root: 0, path: 'repository', operation })
    assert.equal(result.ok, true, JSON.stringify(result))
    if (operation === 'status') assert.match(result.result.stdout, /sample\.txt/)
    if (operation === 'diff') assert.match(result.result.stdout, /\+after/)
    if (operation === 'log') assert.match(result.result.stdout, /fixture initial/)
  }
  const escaped = await f.call('repo_workbench__repository_read', { root: 0, path: '../outside', operation: 'status' })
  assert.equal(escaped.ok, false)
  writeFileSync(join(directory, '.env'), 'FIXTURE_ONLY=never-return-this\n')
  git(directory, 'add', '-f', '.env')
  const secret = await f.call('repo_workbench__repository_read', { root: 0, path: 'repository', operation: 'diff', staged: true })
  assert.equal(secret.ok, false)
  assert.doesNotMatch(JSON.stringify(secret), /never-return-this/)
  git(directory, 'reset', '--', '.env')
  mkdirSync(join(directory, '中文文件夹'))
  writeFileSync(join(directory, '中文文件夹', '项目密钥.txt'), 'FIXTURE_ONLY_UNICODE_SECRET\n')
  git(directory, 'add', '-f', '中文文件夹/项目密钥.txt')
  const quotedSecret = await f.call('repo_workbench__repository_read', { root: 0, path: 'repository', operation: 'diff', staged: true })
  assert.equal(quotedSecret.ok, false)
  assert.doesNotMatch(JSON.stringify(quotedSecret), /FIXTURE_ONLY_UNICODE_SECRET/)
  assert.equal(readdirSync(f.workspace).some(name => name.startsWith('.repo-workbench-hooks-')), false)

  const draft = await f.call('personal_office__draft_mail', { to: ['recipient@example.invalid'], subject: 'fixture', body: 'draft only' })
  assert.equal(draft.ok, true, JSON.stringify(draft))
  assert.equal(draft.result.sent, false)
  const conflicts = await f.call('personal_office__calendar_conflicts', {
    events: [{ id: 'test', start: '2026-12-05T09:00:00+08:00', end: '2026-12-05T10:00:00+08:00' }],
    proposed: { start: '2026-12-05T09:30:00+08:00', end: '2026-12-05T10:30:00+08:00' }
  })
  assert.equal(conflicts.ok, true)
  assert.equal(conflicts.result.conflicts.length, 1)
  const deniedAccount = await f.call('personal_office__account_query', { accountId: 'unknown', operation: 'mail.read', payload: {} })
  assert.equal(deniedAccount.ok, false)

  const source = join(f.workspace, 'inventory')
  mkdirSync(source)
  writeFileSync(join(source, 'one.txt'), 'one')
  const inventory = await f.call('storage_recovery__inventory', { root: 0, path: 'inventory' })
  assert.equal(inventory.ok, true, JSON.stringify(inventory))
  assert.equal(inventory.result.files, 1)
  assert.match(inventory.result.manifest[0].sha256, /^[a-f0-9]{64}$/)
  writeFileSync(join(source, 'private-token.txt'), 'FIXTURE_CREDENTIAL_MUST_NOT_BE_HASHED')
  const sensitiveInventory = await f.call('storage_recovery__inventory', { root: 0, path: 'inventory' })
  assert.equal(sensitiveInventory.ok, false)
  assert.doesNotMatch(JSON.stringify(sensitiveInventory), /FIXTURE_CREDENTIAL_MUST_NOT_BE_HASHED/)
  rmSync(join(source, 'private-token.txt'))
  mkdirSync(join(source, '.git'))
  writeFileSync(join(source, '.git', 'config'), 'FIXTURE_METADATA_MUST_NOT_BE_READ')
  const gitInventory = await f.call('storage_recovery__inventory', { root: 0, path: 'inventory' })
  assert.equal(gitInventory.ok, false)
  rmSync(join(source, '.git'), { recursive: true })
  writeFileSync(join(f.root, 'outside.txt'), 'FIXTURE_OUTSIDE_AUTHORIZED_ROOT')
  linkSync(join(f.root, 'outside.txt'), join(source, 'ordinary.txt'))
  const hardLinkedInventory = await f.call('storage_recovery__inventory', { root: 0, path: 'inventory' })
  assert.equal(hardLinkedInventory.ok, false)
  assert.doesNotMatch(JSON.stringify(hardLinkedInventory), /FIXTURE_OUTSIDE_AUTHORIZED_ROOT/)
  rmSync(join(source, 'ordinary.txt'))
  const missing = await f.call('storage_recovery__local_backup', { operation: 'copy', sourceRoot: 0, source: 'inventory', destinationRoot: 0, destination: 'copy', dryRun: false })
  assert.equal(missing.ok, false)
  assert.match(JSON.stringify(missing), /missing|缺少|未安装|配置|executable/i)

  writeFileSync(join(f.workspace, 'watched.txt'), 'before')
  const timedOut = await f.call('watch_notify__wait_file_change', { root: 0, path: 'watched.txt', timeoutMs: 100 })
  assert.equal(timedOut.ok, true, JSON.stringify(timedOut))
  assert.equal(timedOut.result.changed, false)
  let modifier
  const changed = await f.call('watch_notify__wait_file_change', { root: 0, path: 'watched.txt', timeoutMs: 3000 }, {
    onRunning: async () => { modifier = setInterval(() => writeFileSync(join(f.workspace, 'watched.txt'), 'changed'), 80) }
  }).finally(() => clearInterval(modifier))
  assert.equal(changed.ok, true, JSON.stringify(changed))
  assert.equal(changed.result.changed, true)
  assert.notEqual(changed.result.digest, changed.result.previousDigest)
  const sourceDenied = await f.call('web_research__archive_sources', { root: 0, output: 'sources.json', sourceIds: ['invented-source'] })
  assert.equal(sourceDenied.ok, false)
  assert.equal(existsSync(join(f.workspace, 'sources.json')), false)
  const ext = await f.call('extension_hub__backend_status', {})
  assert.equal(ext.ok, true)
  assert.equal(ext.result.autoExecuteCandidates, false)
})

test('N04/N05: 真实聊天 FFmpeg 转换、缩放、回读附件与原件保护', async t => {
  const available = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0 &&
    spawnSync('ffprobe', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
  if (!available) { t.skip('FFmpeg/ffprobe 未在本机 PATH 配置'); return }
  const f = await fixture(t)
  await f.install('media-lab')
  const generated = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=800:duration=0.3', '-c:a', 'pcm_s16le', join(f.workspace, 'sample.wav')], { windowsHide: true, encoding: 'utf8' })
  assert.equal(generated.status, 0, generated.stderr)
  const before = readFileSync(join(f.workspace, 'sample.wav'))
  const probe = await f.call('media_lab__probe', { root: 0, input: 'sample.wav' })
  assert.equal(probe.ok, true, JSON.stringify(probe))
  assert.ok(probe.result.durationSeconds > 0.29 && probe.result.durationSeconds < 0.31)
  const converted = await f.call('media_lab__transform', { inputRoot: 0, outputRoot: 0, input: 'sample.wav', output: 'converted.flac', operation: 'transcode', format: 'flac' })
  assert.equal(converted.ok, true, JSON.stringify(converted))
  assert.match(converted.result.artifact.sha256, /^[a-f0-9]{64}$/)
  const download = await fetch(f.base + '/attachments/' + converted.result.artifact.attachmentId + '?download=1', { headers: f.headers })
  assert.equal(download.status, 200)
  assert.equal(Buffer.from(await download.arrayBuffer()).subarray(0, 4).toString(), 'fLaC')
  assert.deepEqual(readFileSync(join(f.workspace, 'sample.wav')), before)
  const overwritten = await f.call('media_lab__transform', { inputRoot: 0, outputRoot: 0, input: 'sample.wav', output: 'sample.wav', operation: 'transcode', format: 'wav' })
  assert.equal(overwritten.ok, false)
  assert.deepEqual(readFileSync(join(f.workspace, 'sample.wav')), before)
  const picture = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:size=80x60', '-frames:v', '1', join(f.workspace, 'image.png')], { windowsHide: true, encoding: 'utf8' })
  assert.equal(picture.status, 0, picture.stderr)
  const resized = await f.call('media_lab__transform', { inputRoot: 0, outputRoot: 0, input: 'image.png', output: 'resized.png', operation: 'resize', width: 40, height: 30 })
  assert.equal(resized.ok, true, JSON.stringify(resized))
  const size = await f.call('media_lab__probe', { root: 0, input: 'resized.png' })
  assert.equal(size.ok, true)
  assert.deepEqual([size.result.streams[0].width, size.result.streams[0].height], [40, 30])
  assert.equal(readdirSync(f.workspace).some(name => name.startsWith('.media-stage-')), false)
})

test('N03/N07: 真实宿主固定账户 GET 与 Service 连接请求、跨账户/方法/重定向边界', async t => {
  const lan = Object.values(networkInterfaces()).flat().find(row => row?.family === 'IPv4' && !row.internal && addressAllowed(row.address, 'lan'))
  if (!lan) { t.skip('本机缺少宿主许可的私网接口；loopback 保持 SSRF 拒绝'); return }
  const calls = []
  const endpoint = createServer((req, res) => {
    calls.push([req.method, req.url])
    if (req.url === '/redirect') { res.writeHead(302, { Location: `http://127.0.0.1:${endpoint.address().port}/forbidden` }); res.end(); return }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ account: 'alpha', values: [3, 4], url: req.url }))
  })
  endpoint.listen(0, lan.address)
  await once(endpoint, 'listening')
  t.after(() => { endpoint.closeAllConnections(); return new Promise(resolve => endpoint.close(resolve)) })
  const f = await fixture(t)
  await f.install('personal-office')
  await f.install('service-connect')
  const httpTool = { name: 'mail_read', description: 'Fixture account read', parameters: properties(),
    endpoint: `http://${lan.address}:${endpoint.address().port}`, privateLan: true, method: 'GET', path: '/accounts/alpha/messages' }
  function properties() { return { type: 'object', additionalProperties: false, properties: {} } }
  await f.plugin({ action: 'configure', id: 'personal-office', allowNetwork: true, config: { httpOperations: [{ accountId: 'alpha', operation: 'mail.read', httpTool }] } })
  const alpha = await f.call('personal_office__account_query', { accountId: 'alpha', operation: 'mail.read' })
  assert.equal(alpha.ok, true, JSON.stringify(alpha))
  assert.equal(alpha.result.result.data.account, 'alpha')
  const beta = await f.call('personal_office__account_query', { accountId: 'beta', operation: 'mail.read' })
  assert.equal(beta.ok, false)
  const before = calls.length
  const send = await f.call('personal_office__account_query', { accountId: 'alpha', operation: 'mail.send' })
  assert.equal(send.ok, false)
  assert.equal(calls.length, before)
  await f.plugin({ action: 'configure', id: 'service-connect', allowNetwork: true, config: { connections: [{ id: 'health', httpTool: { ...httpTool, name: 'health', path: '/health' } },
    { id: 'redirect', httpTool: { ...httpTool, name: 'redirect', path: '/redirect' } }, { id: 'write', httpTool: { ...httpTool, method: 'POST' } }] } })
  const health = await f.call('service_connect__connection_read', { connectionId: 'health' })
  assert.equal(health.ok, true, JSON.stringify(health))
  assert.equal(health.result.result.data.url, '/health')
  const unsafe = await f.call('service_connect__connection_read', { connectionId: 'write' })
  assert.equal(unsafe.ok, false)
  const redirected = await f.call('service_connect__connection_read', { connectionId: 'redirect' })
  assert.equal(redirected.ok, false)
  assert.equal(calls.some(([, url]) => url === '/forbidden'), false)
  assert.deepEqual(calls, [['GET', '/accounts/alpha/messages'], ['GET', '/health'], ['GET', '/redirect']])
})

test('N04/N07: 真实宿主 rclone 本地复制及 restic 加密增量快照、检查与内容恢复', async t => {
  const rclonePath = process.env.RCLONE_TEST_BIN || join(repo, 'build', 'plugin-backend-tools', 'rclone.exe')
  const resticPath = process.env.RESTIC_TEST_BIN || join(repo, 'build', 'plugin-backend-tools', 'restic.exe')
  if (!existsSync(rclonePath) || !existsSync(resticPath)) { t.skip('请配置 RCLONE_TEST_BIN/RESTIC_TEST_BIN 或按锁定官方校验和暂存 CLI 到 build/plugin-backend-tools'); return }
  const f = await fixture(t)
  await f.install('storage-recovery')
  const previous = process.env.MAOQIU_PLUGIN_KEY_V19_STORAGE_FIXTURE
  process.env.MAOQIU_PLUGIN_KEY_V19_STORAGE_FIXTURE = 'isolated-fixture-secret-not-a-real-account'
  t.after(() => { if (previous === undefined) delete process.env.MAOQIU_PLUGIN_KEY_V19_STORAGE_FIXTURE; else process.env.MAOQIU_PLUGIN_KEY_V19_STORAGE_FIXTURE = previous })
  await f.plugin({ action: 'configure', id: 'storage-recovery', config: { rclonePath, resticPath, passwordEnv: 'MAOQIU_PLUGIN_KEY_V19_STORAGE_FIXTURE' } })
  mkdirSync(join(f.workspace, 'source'))
  writeFileSync(join(f.workspace, 'source', 'one.txt'), 'version one\n')
  writeFileSync(join(f.workspace, 'source', 'two.bin'), Buffer.from([0, 1, 2, 253, 254, 255]))
  async function invoke(args) {
    const result = await f.call('storage_recovery__local_backup', args)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(JSON.stringify(result).includes('isolated-fixture-secret-not-a-real-account'), false)
    return result.result
  }
  const copyArgs = { operation: 'copy', sourceRoot: 0, source: 'source', destinationRoot: 0, destination: 'copy' }
  const dry = await invoke(copyArgs)
  assert.equal(dry.operation, 'copy-preview')
  assert.equal(existsSync(join(f.workspace, 'copy')), false)
  const copied = await invoke({ ...copyArgs, dryRun: false })
  assert.equal(copied.verifiedFiles, 2)
  assert.equal(readFileSync(join(f.workspace, 'copy', 'one.txt'), 'utf8'), 'version one\n')
  const repository = { repositoryRoot: 0, repository: 'snapshot-repository' }
  assert.equal((await invoke({ operation: 'init', ...repository })).initialized, true)
  const backup = { operation: 'backup', sourceRoot: 0, source: 'source', ...repository }
  const first = await invoke(backup)
  assert.match(first.snapshotId, /^[a-f0-9]{8,64}$/)
  writeFileSync(join(f.workspace, 'source', 'one.txt'), 'version two updated\n')
  const second = await invoke(backup)
  assert.notEqual(second.snapshotId, first.snapshotId)
  assert.equal((await invoke({ operation: 'snapshots', ...repository })).snapshots.length, 2)
  assert.equal((await invoke({ operation: 'check', ...repository })).repositoryIntegrity, 'verified-by-restic-read-data')
  const restored = await invoke({ operation: 'restore_contents', sourceRoot: 0, source: 'source', ...repository,
    destinationRoot: 0, destination: 'restored', receipt: second })
  assert.equal(restored.verifiedFiles, 2)
  assert.equal(restored.metadataRestored, false)
  assert.equal(readFileSync(join(f.workspace, 'restored', 'one.txt'), 'utf8'), 'version two updated\n')
  assert.deepEqual(readFileSync(join(f.workspace, 'restored', 'two.bin')), readFileSync(join(f.workspace, 'source', 'two.bin')))
  const forbidden = await f.call('storage_recovery__local_backup', { ...copyArgs, destination: '../escape', dryRun: false })
  assert.equal(forbidden.ok, false)
  const overwrite = await f.call('storage_recovery__local_backup', { ...copyArgs, dryRun: false })
  assert.equal(overwrite.ok, false)
  await f.api('/chat/policy', { readRoots: [join(f.workspace, 'source')], writeRoots: [f.workspace] })
  for (const operation of ['snapshots', 'check', 'restore_contents']) {
    const denied = await f.call('storage_recovery__local_backup', { operation, ...repository, destinationRoot: 0, destination: 'forbidden-restore', receipt: second })
    assert.equal(denied.ok, false)
    assert.match(JSON.stringify(denied), /readRoots|write-only/)
  }
})

test('N10: 真实 Automation Worker 调用新增非 Web 存储后端、持久回执，撤权后无法再读', async t => {
  const f = await fixture(t)
  const digest = await f.install('storage-recovery')
  mkdirSync(join(f.workspace, 'worker-source'))
  writeFileSync(join(f.workspace, 'worker-source', 'value.txt'), 'worker actual file')
  const name = '后台受控插件真实清单'
  const tool = 'storage_recovery__inventory'
  f.pending.set(name, { tool, args: { root: 0, path: 'worker-source' } })
  const grant = { action: 'grant_background', id: 'storage-recovery', digest, tools: [tool], principalKind: 'system', allowExternalCode: true }
  await f.plugin(grant)
  const project = await f.api('/projects', { name: '受控插件后台隔离项目' })
  const thread = await f.api('/threads', { title: name, projectId: project.id })
  const schedule = await f.api('/automations/schedules', { name, originThreadId: thread.id, actionKind: 'agent_turn',
    instruction: '核对真实目录并保存执行回执', triggerKind: 'interval', triggerConfig: { intervalMs: 600000 }, allowedTools: [tool] })
  async function run() {
    const receipt = await f.api(`/automations/schedules/${schedule.id}/run`, {})
    await f.app.tickAutomation()
    for (let i = 0; i < 400; i++) {
      const row = f.app.db.prepare('SELECT * FROM automation_occurrences WHERE id=?').get(receipt.occurrenceId)
      if (row && !['queued', 'running'].includes(row.status)) return row
      await delay(25)
    }
    assert.fail('真实插件计划未结算')
  }
  const done = await run()
  assert.equal(done.status, 'completed', JSON.stringify(done))
  assert.match(done.resultSummary, /文件数 1/)
  assert.equal(f.completed.get(name).result.manifest[0].path, 'value.txt')
  f.completed.delete(name)
  await f.plugin({ action: 'revoke_background', id: 'storage-recovery' })
  const revoked = await run()
  assert.equal(revoked.status, 'failed', JSON.stringify(revoked))
  assert.match(revoked.error, /阻塞|授权|storage_recovery__inventory/)
  assert.equal(f.completed.get(name).ok, false, '模型观察到的也必须是实际拒绝回执')
})

test('N10: 真实 Goal 内部小毛球 Worker 调用受控文件后端，工具写入真实记录并验收', async t => {
  const f = await fixture(t)
  const digest = await f.install('storage-recovery')
  mkdirSync(join(f.workspace, 'goal-source'))
  writeFileSync(join(f.workspace, 'goal-source', 'goal.txt'), 'goal worker actual bytes')
  const title = '内部小毛球受控插件后台验收'
  const name = 'storage_recovery__inventory'
  f.pending.set(title, { tool: name, args: { root: 0, path: 'goal-source' } })
  const project = await f.api('/projects', { name: title })
  const thread = await f.api('/threads', { title, projectId: project.id })
  const permissions = defaultSubbotPermissions()
  const bot = await f.api('/subbots', { displayName: '受控文件核验员', rolePrompt: '核对实际文件清单并用工具入库', projectIds: [project.id],
    permissions: { ...permissions, allowedPlugins: ['storage-recovery'], allowedTools: [...permissions.allowedTools, name], readRoots: [f.workspace] } })
  await f.plugin({ action: 'grant_background', id: 'storage-recovery', digest, projectId: project.id, principalKind: 'any', tools: [name], allowExternalCode: true })
  const goal = await f.api('/goals', { title, goalText: '读取真实目录，入库清单并核验记录', originThreadId: thread.id,
    executorBotId: bot.id, startImmediately: false, allowedTools: [name, 'home_record_save'] })
  await f.api(`/goals/${goal.id}/resume`, {})
  await f.app.tickAutomation()
  let current
  for (let i = 0; i < 400; i++) {
    current = await f.api(`/goals/${goal.id}`)
    if (['completed', 'failed', 'blocked'].includes(current.status)) break
    await delay(25)
  }
  assert.equal(current.status, 'completed', JSON.stringify(current))
  assert.equal(current.executorBotId, bot.id)
  assert.equal(f.completed.get(title).result.manifest[0].path, 'goal.txt')
  const record = f.app.db.prepare("SELECT snapshot AS body FROM record_revisions WHERE snapshot LIKE '%storage_recovery__inventory%'").get()
  assert.ok(record)
  assert.match(record.body, /goal\.txt/)
  const stopped = await f.api('/work/stop', { projectId: project.id })
  assert.equal(stopped.verifiedClear, true)
})

test('N03/N13: 主聊真实在途文件等待撤回根授权、进程诊断停用后中止并释放', async t => {
  const f = await fixture(t)
  await f.install('watch-notify')
  await f.install('local-workbench')
  writeFileSync(join(f.workspace, 'cancel-watch.txt'), 'real file')
  async function waitInvoked(id) {
    for (let i = 0; i < 100; i++) {
      const listing = await f.api('/chat/plugins')
      if (listing.plugins.find(item => item.id === id)?.metrics.invokeCount > 0) return
      await delay(10)
    }
    assert.fail(`${id} 未真正进入后端执行`)
  }
  const startWait = Date.now()
  const stoppedWatch = await f.call('watch_notify__wait_file_change', { root: 0, path: 'cancel-watch.txt', timeoutMs: 30000 }, {
    acceptStopped: true,
    onRunning: async () => {
      await waitInvoked('watch-notify')
      await delay(40)
      await f.api('/chat/policy', { readRoots: [] })
    }
  })
  assert.ok(stoppedWatch.ok === false || stoppedWatch.stopped === true)
  if (stoppedWatch.job) assert.equal(stoppedWatch.job.inFlight, null)
  assert.ok(Date.now() - startWait < 8000, '真实等待应在撤权后结束，而不是等待30秒超时')
  await f.api('/chat/policy', { readRoots: [f.workspace] })
  const processPids = () => {
    if (process.platform !== 'win32') return []
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*maoqiu-runtime-ready*' } | Select-Object -ExpandProperty ProcessId"], { windowsHide: true, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim().split(/\s+/).filter(Boolean).map(Number)
  }
  const before = new Set(processPids())
  let observed = []
  const stoppedProcess = await f.call('local_workbench__process_check', { root: 0, observeMs: 2000 }, {
    acceptStopped: true,
    onRunning: async () => {
      await waitInvoked('local-workbench')
      await delay(100)
      observed = processPids().filter(pid => !before.has(pid))
      await f.plugin({ action: 'disable', id: 'local-workbench' })
    }
  })
  assert.ok(stoppedProcess.ok === false || stoppedProcess.stopped === true)
  if (stoppedProcess.job) assert.equal(stoppedProcess.job.inFlight, null)
  if (process.platform === 'win32') {
    assert.ok(observed.length > 0, '需观察到实际诊断子进程，不能在调用前停用冒充取消')
    const remaining = new Set(processPids())
    for (const pid of observed) assert.equal(remaining.has(pid), false, `本次诊断子进程 ${pid} 应已退出`)
  }
  assert.equal((await f.api('/chat/plugins')).plugins.find(item => item.id === 'local-workbench').enabled, false)
})

test('N06: Windows真实UIA仅操作自建测试窗口，按进程身份授权，密码和跨PID拒绝', async t => {
  if (process.platform !== 'win32') { t.skip('Windows交互桌面专用'); return }
  const python = process.env.MAOQIU_TEST_UIA_PYTHON || join(repo, 'build', 'v19-uia-env', 'Scripts', 'python.exe')
  if (!existsSync(python)) { t.skip('请在隔离虚拟环境按requirements-windows.lock安装并配置MAOQIU_TEST_UIA_PYTHON'); return }
  const source = join(packRoot('local-workbench'), 'src', 'windows-uia.py')
  const probe = spawnSync(python, ['-I', '-B', '-c', 'import runpy,sys;runpy.run_path(sys.argv[1])["available"]();print("UIA_READY")', source], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  if (probe.status !== 0) { t.skip('真实UIA依赖或OpenInputDesktop不可用：' + String(probe.stderr).slice(-500)); return }
  const processes = []
  t.after(async () => {
    for (const child of processes) {
      if (child.exitCode !== null) continue
      const closed = once(child, 'close')
      child.kill()
      await closed
    }
  })
  const f = await fixture(t)
  await f.install('local-workbench')
  await f.api('/chat/policy', { desktop: true })
  const script = join(f.workspace, 'uia-fixture.ps1')
  writeFileSync(script, `param([string]$StatePath)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class FixtureNative{[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int n);[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);}'
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Maoqiu isolated UIA fixture'
$form.Size = New-Object System.Drawing.Size(380,190)
$edit = New-Object System.Windows.Forms.TextBox
$edit.AccessibleName = 'Fixture input'
$edit.Location = New-Object System.Drawing.Point(20,20)
$edit.Size = New-Object System.Drawing.Size(300,25)
$edit.Text = 'before'
$password = New-Object System.Windows.Forms.TextBox
$password.AccessibleName = 'Fixture password'
$password.Location = New-Object System.Drawing.Point(20,65)
$password.UseSystemPasswordChar = $true
$password.Text = 'FIXTURE_PASSWORD_NEVER_READ'
$form.Controls.Add($edit)
$form.Controls.Add($password)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 80
$timer.Add_Tick({
  $process = [System.Diagnostics.Process]::GetCurrentProcess()
  $data = @{pid=$PID;handle=$form.Handle.ToInt64();creationTime=$process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString();text=$edit.Text;visible=[FixtureNative]::IsWindowVisible($form.Handle)}
  [System.IO.File]::WriteAllText($StatePath,($data | ConvertTo-Json -Compress),(New-Object System.Text.UTF8Encoding($false)))
})
$form.Add_Shown({[FixtureNative]::ShowWindow($form.Handle,1);$timer.Start();$form.Activate()})
[System.Windows.Forms.Application]::Run($form)
$timer.Stop()
$timer.Dispose()
$form.Dispose()
`, 'utf8')
  async function launch(number) {
    const state = join(f.workspace, `uia-state-${number}.json`)
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-StatePath', state], { windowsHide: true, stdio: 'ignore' })
    processes.push(child)
    for (let i = 0; i < 150; i++) {
      try { const value = JSON.parse(readFileSync(state, 'utf8')); if (value.handle && value.pid) return { ...value, state } } catch {}
      if (child.exitCode !== null) assert.fail('自建WinForms测试窗口提前退出')
      await delay(50)
    }
    assert.fail('自建WinForms测试窗口未就绪')
  }
  const first = await launch(1)
  const second = await launch(2)
  const config = { uia: { pythonPath: python, targets: [{ pid: first.pid, creationTime: first.creationTime }], actions: ['windows', 'tree', 'type_text', 'focus', 'close'] } }
  await f.plugin({ action: 'configure', id: 'local-workbench', config })
  const windows = await f.call('local_workbench__uia_operation', { action: 'windows' })
  assert.equal(windows.ok, true, JSON.stringify(windows))
  assert.ok(windows.result.windows.some(window => window.handle === first.handle && window.pid === first.pid), JSON.stringify({ windows, first }))
  assert.equal(windows.result.windows.some(window => window.pid === second.pid), false)
  const tree = await f.call('local_workbench__uia_operation', { action: 'tree', handle: first.handle })
  assert.equal(tree.ok, true, JSON.stringify(tree))
  assert.doesNotMatch(JSON.stringify(tree), /FIXTURE_PASSWORD_NEVER_READ/)
  const edit = tree.result.controls.find(control => control.type === 'Edit' && control.name === 'Fixture input')
  const password = tree.result.controls.find(control => control.name === '[password control]')
  assert.ok(edit, JSON.stringify(tree))
  assert.ok(password, JSON.stringify(tree))
  const literal = 'literal+%{}中文'
  const typed = await f.call('local_workbench__uia_operation', { action: 'type_text', handle: first.handle, index: edit.index, text: literal })
  assert.equal(typed.ok, true, JSON.stringify(typed))
  let actualText
  for (let i = 0; i < 50; i++) {
    try { actualText = JSON.parse(readFileSync(first.state, 'utf8')).text } catch {}
    if (actualText === literal) break
    await delay(30)
  }
  assert.equal(actualText, literal)
  const passwordDenied = await f.call('local_workbench__uia_operation', { action: 'type_text', handle: first.handle, index: password.index, text: 'must-not-change' })
  assert.equal(passwordDenied.ok, false)
  const otherPid = await f.call('local_workbench__uia_operation', { action: 'tree', handle: second.handle })
  assert.equal(otherPid.ok, false)
  await f.plugin({ action: 'configure', id: 'local-workbench', config: { uia: { ...config.uia, targets: [{ pid: first.pid, creationTime: '100000000000000000' }] } } })
  const reusedPid = await f.call('local_workbench__uia_operation', { action: 'windows' })
  assert.equal(reusedPid.ok, false, 'PID相同但启动身份不同必须拒绝')
})

test('N13: Electron发行运行时的固定Node进程诊断保持ELECTRON_RUN_AS_NODE且可正常结束', t => {
  const electron = process.env.MAOQIU_TEST_ELECTRON_BIN || join(repo, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!existsSync(electron)) { t.skip('本机未安装Electron运行时'); return }
  const directory = mkdtempSync(join(tmpdir(), 'maoqiu-electron-process-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const script = join(directory, 'diagnose.mjs')
  const managerModule = pathToFileURL(join(packRoot('local-workbench'), 'src', 'process-manager.mjs')).href
  writeFileSync(script, `import { ProcessManager } from ${JSON.stringify(managerModule)};
const manager = new ProcessManager({roots:[${JSON.stringify(directory)}],recipes:{runtime:{executable:process.execPath,cwd:${JSON.stringify(directory)},args:['--version']}}});
try{const started=await manager.start('runtime');const ended=await manager.wait(started.id);console.log(JSON.stringify({electron:process.versions.electron,ended,output:manager.tail(started.id).output}));}finally{await manager.close();}
`, 'utf8')
  const result = spawnSync(electron, [script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 0, result.stderr)
  const data = JSON.parse(result.stdout.trim())
  assert.ok(data.electron)
  assert.equal(data.ended.state, 'exited')
  assert.equal(data.ended.exitCode, 0)
  assert.match(data.output, /^v\d+\./)
})
