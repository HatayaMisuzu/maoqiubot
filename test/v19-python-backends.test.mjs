import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startServer } from '../server/index.ts'
import { invokeControlledBackend, runControlledProcess } from '../server/plugins/controlled-backend.ts'

const repo = fileURLToPath(new URL('../', import.meta.url))
const environment = join(repo, 'build/v19-plugin-env', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const python = process.env.MAOQIU_TEST_PYTHON ?? (existsSync(environment) ? environment : process.platform === 'win32' ? 'python' : 'python3')
const dependencies = spawnSync(python, ['-B', '-c', 'import duckdb, vl_convert, docx, pptx, openpyxl, pypdf'], { windowsHide: true, stdio: 'ignore' }).status === 0
const decision = (tool, args) => ({ action: 'tool', tool, arguments: JSON.stringify(args) })

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-python-host-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const pending = new Map(), completed = new Map()
  const app = startServer({ dataDir: join(root, 'data'), port: 0, chatProvider: {
    name: 'deterministic decisions with real Python backends', async generate(prompt) {
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const action = pending.get(input.currentUserRequest)
      if (!action) return { action: 'reply', text: 'fixture ready' }
      const results = input.toolResults ?? []
      const receipt = results.find(item => item.tool === action.tool)
      if (receipt) { completed.set(input.currentUserRequest, receipt); return { action: 'reply', text: '已核对真实工具回执' } }
      if (!results.some(item => item.tool === 'tool_catalog_search')) return decision('tool_catalog_search', { query: action.tool })
      if (!results.some(item => item.tool === 'tool_schema_read')) return decision('tool_schema_read', { name: action.tool })
      return decision(action.tool, action.args)
    }
  } })
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  await once(app.server, 'listening')
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const headers = { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' }
  const api = async (path, body, expected = 200) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined })
    const value = await res.json()
    assert.equal(res.status, expected, `${path}: ${JSON.stringify(value)}`)
    return value
  }
  const plugin = body => api('/chat/plugins', body)
  const install = async id => {
    const staged = await plugin({ action: 'stage', path: join(repo, 'plugins/packs/batch1', id) })
    await plugin({ action: 'activate', id, digest: staged.digest, trustCode: true })
    await plugin({ action: 'configure', id, config: { pythonExecutable: python } })
  }
  let serial = 0
  const call = async (tool, args, threadId) => {
    const key = `${tool} ${++serial}`
    pending.set(key, { tool, args })
    threadId ??= (await api('/threads', { title: key })).id
    const sent = await api(`/threads/${threadId}/messages`, { text: key })
    let approvals = 0
    for (let i = 0; i < 1600; i++) {
      if (completed.has(key)) return { ...completed.get(key), threadId, approvals }
      const snapshot = await api(`/threads/${threadId}`)
      const proposal = snapshot.mainChat?.pending.find(item => item.messageId === sent.messageId)?.proposal
      if (proposal) { approvals++; await api('/chat/approve', { messageId: sent.messageId, approvalId: proposal.id, approved: true }) }
      const reply = snapshot.messages.find(item => item.role === 'assistant' && item.data?.replyTo === sent.messageId)
      if (reply && !completed.has(key)) assert.fail(`${key}: ended without receipt: ${reply.text}`)
      await delay(20)
    }
    assert.fail(`${key}: timed out`)
  }
  await api('/chat/policy', { readRoots: [workspace], writeRoots: [workspace], toolBudget: 50, toolHardLimit: 80 })
  return { root, workspace, app, api, plugin, install, call, base, headers }
}

test('N02/N04/N05: 主聊真实CSV汇总/图表/附件与四种文档生成、局部修订及回读', { skip: !dependencies && '请按锁文件安装Python环境，设置MAOQIU_TEST_PYTHON' }, async t => {
  const f = await fixture(t)
  await f.install('data-lab')
  await f.install('document-studio')
  writeFileSync(join(f.workspace, 'sales.csv'), 'team,units,price\nA,2,10\nB,5,3\nA,3,4\nB,1,5\n')
  const query = { readRoot: 0, datasets: [{ name: 'sales', path: 'sales.csv' }], sql: 'SELECT team, SUM(units * price) AS revenue FROM sales GROUP BY team ORDER BY team' }
  const result = await f.call('data_lab__query_files', query)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.result.data.rows, [['A', 32], ['B', 20]])
  const exported = await f.call('data_lab__export_analysis', { ...query, writeRoot: 0, output: 'analysis.json', chart: { x: 'team', y: 'revenue', output: 'analysis.png' } })
  assert.equal(exported.ok, true, JSON.stringify(exported))
  assert.equal(exported.approvals, 0, '明确writeRoots内的已审查新派生产物不重复确认')
  assert.deepEqual(JSON.parse(readFileSync(join(f.workspace, 'analysis.json'), 'utf8')).rows, [['A', 32], ['B', 20]])
  assert.equal(readFileSync(join(f.workspace, 'analysis.png')).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const decoded = spawnSync(python, ['-B', '-c', 'from PIL import Image; import sys; im=Image.open(sys.argv[1]); im.verify(); print(im.format)', join(f.workspace, 'analysis.png')], { windowsHide: true, encoding: 'utf8' })
  assert.equal(decoded.status, 0, decoded.stderr)
  assert.match(decoded.stdout, /PNG/)
  for (const artifact of exported.result.artifacts) {
    const download = await fetch(`http://127.0.0.1:${f.app.server.address().port}${artifact.downloadPath}`, { headers: f.headers })
    assert.equal(download.status, 200)
    assert.equal((await download.arrayBuffer()).byteLength, artifact.bytes)
  }
  for (const format of ['docx', 'xlsx', 'pdf']) {
    const value = await f.call('deliverable_create', { format, title: `Fixture ${format}`, filename: `report.${format}`,
      content: 'Evidence: A=32, B=20. {{replace}}', sheets: [{ name: 'Summary', rows: [['Team', 'Revenue'], ['A', 32], ['B', 20]] }],
      localPath: `report.${format}`, writeRootIndex: 0 })
    assert.equal(value.ok, true, JSON.stringify(value))
    const checked = await f.call('document_studio__inspect_document', { readRoot: 0, source: `report.${format}` })
    assert.equal(checked.ok, true, JSON.stringify(checked))
    assert.ok(checked.result.data.bytes > 100)
    if (format === 'pdf') assert.ok(checked.result.data.pages >= 1)
  }
  const slides = await f.call('document_studio__create_slides', { writeRoot: 0, output: 'report.pptx', slides: [{ title: 'Evidence', body: 'A 32; B 20' }, { title: 'Conclusion', body: 'A exceeds B by 12' }] })
  assert.equal(slides.ok, true, JSON.stringify(slides))
  assert.equal(slides.result.verification[0].slides, 2)
  const edited = await f.call('document_studio__edit_document', { operation: 'docx_template', readRoot: 0, writeRoot: 0, source: 'report.docx', output: 'revised.docx', replacements: { '{{replace}}': 'Verified local revision' } })
  assert.equal(edited.ok, true, JSON.stringify(edited))
  assert.match(edited.result.verification[0].text, /Verified local revision/)
  const table = await f.call('document_studio__edit_document', { operation: 'xlsx_update', readRoot: 0, writeRoot: 0, source: 'report.xlsx', output: 'revised.xlsx', sheet: 'Summary', cells: [{ cell: 'B2', value: 33 }] })
  assert.equal(table.ok, true, JSON.stringify(table))
  const deck = await f.call('document_studio__edit_document', { operation: 'pptx_edit', readRoot: 0, writeRoot: 0, source: 'report.pptx', output: 'revised.pptx', slide: 1, title: 'Verified revision', body: 'A=32; B=20' })
  assert.equal(deck.ok, true, JSON.stringify(deck))
  assert.match(deck.result.verification[0].text, /Verified revision/)
  const denied = await f.call('data_lab__query_files', { ...query, datasets: [{ name: 'sales', path: '../sales.csv' }] })
  assert.equal(denied.ok, false)
  const sqlDenied = await f.call('data_lab__query_files', { ...query, sql: "SELECT * FROM read_csv('C:/Windows/win.ini')" })
  assert.equal(sqlDenied.ok, false)
  const before = readFileSync(join(f.workspace, 'report.docx'))
  const overwrite = await f.call('document_studio__edit_document', { operation: 'docx_template', readRoot: 0, writeRoot: 0, source: 'report.docx', output: 'report.docx', replacements: { Evidence: 'Overwrite' } })
  assert.equal(overwrite.ok, false)
  assert.deepEqual(readFileSync(join(f.workspace, 'report.docx')), before)
})

test('N03/N06: 主聊预览/执行/回退真实文件计划；变更源、跨话题句柄、越界与撤权拒绝', async t => {
  const f = await fixture(t)
  await f.install('file-workbench')
  writeFileSync(join(f.workspace, 'original.txt'), 'fixture content')
  const inventory = await f.call('file_workbench__inventory', { readRoot: 0 })
  assert.equal(inventory.ok, true, JSON.stringify(inventory))
  assert.equal(inventory.result.files.length, 1)
  const plan = await f.call('file_workbench__plan_batch', { writeRoot: 0, operations: [{ op: 'move', source: 'original.txt', target: 'arranged.txt' }] })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  const cross = await f.call('file_workbench__apply_batch', { planId: plan.result.planId })
  assert.equal(cross.ok, false)
  const applied = await f.call('file_workbench__apply_batch', { planId: plan.result.planId }, plan.threadId)
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(existsSync(join(f.workspace, 'original.txt')), false)
  assert.equal(readFileSync(join(f.workspace, 'arranged.txt'), 'utf8'), 'fixture content')
  const rollback = await f.call('file_workbench__apply_batch', { planId: applied.result.rollbackPlanId }, plan.threadId)
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(readFileSync(join(f.workspace, 'original.txt'), 'utf8'), 'fixture content')
  const stale = await f.call('file_workbench__plan_batch', { writeRoot: 0, operations: [{ op: 'move', source: 'original.txt', target: 'stale.txt' }] })
  writeFileSync(join(f.workspace, 'original.txt'), 'changed after preview')
  const refused = await f.call('file_workbench__apply_batch', { planId: stale.result.planId }, stale.threadId)
  assert.equal(refused.ok, false)
  assert.equal(existsSync(join(f.workspace, 'stale.txt')), false)
  writeFileSync(join(f.workspace, '.env'), 'SYNTHETIC_FIXTURE_ONLY=must-not-read')
  const protectedScan = await f.call('file_workbench__inventory', { readRoot: 0 })
  assert.equal(protectedScan.ok, false)
  assert.doesNotMatch(JSON.stringify(protectedScan), /must-not-read/)
  await f.api('/chat/policy', { readRoots: [], writeRoots: [] })
  const revoked = await f.call('file_workbench__inventory', { readRoot: 0 })
  assert.equal(revoked.ok, false)
})

test('N03/N13: 受控真实进程输出、缺依赖、超时、取消和secret环境隔离', async () => {
  const signal = new AbortController().signal
  const value = await runControlledProcess(process.execPath, ['-e', "process.stdout.write('中文完整输出')"], { cwd: tmpdir(), signal })
  assert.equal(value.stdout, '中文完整输出')
  await assert.rejects(runControlledProcess('maoqiu-missing-reviewed-backend', [], { cwd: tmpdir(), signal }), /DEPENDENCY_MISSING/)
  await assert.rejects(runControlledProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: tmpdir(), signal, timeoutMs: 80 }), /BACKEND_TIMEOUT/)
  const controller = new AbortController()
  const running = runControlledProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: tmpdir(), signal: controller.signal })
  setTimeout(() => controller.abort(), 80)
  await assert.rejects(running, /BACKEND_CANCELLED/)
  process.env.MAOQIU_TEST_PRIVATE_TOKEN = 'fixture-never-forward'
  try {
    const sanitized = await runControlledProcess(process.execPath, ['-e', "process.stdout.write(String(process.env.MAOQIU_TEST_PRIVATE_TOKEN))"], { cwd: tmpdir(), signal })
    assert.equal(sanitized.stdout, 'undefined')
  } finally { delete process.env.MAOQIU_TEST_PRIVATE_TOKEN }
})


test('N03: 原子输出遇到并发同名用户文件时拒绝且只清理自己的暂存文件', async t => {
  const f = await fixture(t)
  let staged
  const core = { db: f.app.db, dir: join(f.root, 'data'), thread: { id: 'fixture', projectId: null }, current: { id: 'fixture', text: '' }, actor: 'user' }
  await assert.rejects(invokeControlledBackend({
    name: 'fixture', description: 'fixture', parameters: {}, risk: 'confirm', file: 'write',
    async execute(ctx) {
      staged = ctx.stage(0, 'raced.txt')
      writeFileSync(staged, 'generated output', { flag: 'wx' })
      writeFileSync(join(f.workspace, 'raced.txt'), 'user created this concurrently', { flag: 'wx' })
      return { artifact: ctx.publish(0, 'raced.txt') }
    }
  }, { core, packageRoot: f.workspace, config: {}, pluginId: 'fixture', signal: new AbortController().signal, assertAuthorized() {} }, {}), /EEXIST/)
  assert.equal(readFileSync(join(f.workspace, 'raced.txt'), 'utf8'), 'user created this concurrently')
  assert.equal(existsSync(staged), false)
})
