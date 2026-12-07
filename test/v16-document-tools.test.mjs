import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { localFilesSearch } from '../server/chat/data-tools.ts'
import { openDatabase } from '../server/db/index.ts'
import { initMultiBotSchema } from '../server/db/multibot.ts'
import { documentToolStatus, runDocumentProcess } from '../server/deliverables/dependencies.ts'
import { convertDocument, readDocument } from '../server/deliverables/documents.ts'
import { createDeliverable, readDeliverableBinary, readDeliverableContent, updateDeliverable, verifyDeliverableOnDisk } from '../server/deliverables/index.ts'
import { startServer } from '../server/index.ts'

const markdown = `# 中文调研报告

## 样本与方法

第一节说明实际检索过程。

| 指标 | 数量 |
| --- | --- |
| 参考样本 | 42 |

## 可核对的结论

[参考资料](https://example.com/source)
`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'v16-documents-'))
  const data = join(root, 'data')
  const docs = join(root, '中文 资料')
  mkdirSync(docs)
  const db = openDatabase(data)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const owner = { botId: 'main', projectId: null, attachmentIds: [], readRoots: [docs], authorizedWriteRoots: [docs] }
  return { root, data, docs, db, owner }
}

function imageOnlyPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /XObject << /Raster 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\nABC\nendstream'
  ]
  const draw = 'q\n350 0 0 350 25 25 cm\n/Raster Do\nQ\n'
  objects.push('<< /Length ' + draw.length + ' >>\nstream\n' + draw + 'endstream')
  let pdf = '%PDF-1.4\n'
  const offsets = []
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length)
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'
  }
  const xref = pdf.length
  pdf += 'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return Buffer.from(pdf, 'ascii')
}

test('R12 文档、工作表局部更新与恢复以同一预期版本提交，保留原始内容', t => {
  const { db, data, docs, owner } = fixture(t)
  const item = createDeliverable(db, data, {
    title: '定向文档编辑', format: 'docx', content: markdown, localPath: '交付/报告.docx',
    sourceRefs: [{ id: 'source-001', title: '引用校验' }]
  }, owner)
  const original = readDeliverableBinary(db, data, item.id).bytes
  const updated = updateDeliverable(db, data, item.id, {
    expectedVersion: item.version, patches: [{ find: '第一节说明实际检索过程。', replace: '第一节已复核全部 42 份样本。' }]
  }, owner)
  assert.equal(updated.version, 2)
  assert.equal(readDeliverableContent(db, data, item.id, 1).versions.length, 2)
  assert.match(readDeliverableContent(db, data, item.id).textPreview, /复核全部 42 份样本/)
  assert.ok(readFileSync(join(docs, '交付', '报告.docx')).equals(original))
  assert.throws(() => updateDeliverable(db, data, item.id, { expectedVersion: 1, content: '冲突' }, owner), { status: 409 })
  assert.throws(() => updateDeliverable(db, data, item.id, {
    expectedVersion: 2, content: '覆盖旧导出', localPath: '交付/报告.docx'
  }, owner), { status: 409 })
  const restored = updateDeliverable(db, data, item.id, { expectedVersion: 2, restoreVersion: 1 }, owner)
  assert.equal(restored.version, 3)
  assert.ok(readDeliverableBinary(db, data, item.id).bytes.equals(original))
  assert.ok(verifyDeliverableOnDisk(db, data, item.id).ok)
  writeFileSync(join(data, 'attachments', restored.attachmentId), Buffer.from('篡改文件'))
  assert.equal(verifyDeliverableOnDisk(db, data, item.id).ok, false)
  assert.throws(() => readDeliverableBinary(db, data, item.id), { status: 409 })

  const sheet = createDeliverable(db, data, { title: '中文表格', format: 'xlsx',
    sheets: [{ name: '统计', headers: ['指标', '数量'], rows: [['参考样本', 42]] }] }, owner)
  updateDeliverable(db, data, sheet.id, { expectedVersion: 1, patches: [{ sheet: '统计', row: 1, column: 2, value: 43 }] }, owner)
  assert.match(readDeliverableContent(db, data, sheet.id).textPreview, /参考样本 \| 43/)

  const headings = Array.from({ length: 70 }, (_, index) => '## 连续章节 ' + (index + 1)).join('\n')
  const pdf = createDeliverable(db, data, { title: '分页验证', format: 'pdf', content: headings }, owner)
  const pdfContent = readDeliverableContent(db, data, pdf.id)
  assert.ok(pdfContent.verification.details.pageCount > 1)
  for (let i = 1; i <= 70; i++) assert.ok(pdfContent.textPreview.includes('连续章节 ' + i + '\n'))
})

test('T03 官方 ripgrep 在中文目录中返回行号和上下文，无依赖时走受控退化', async t => {
  const { root, data, docs } = fixture(t)
  const nested = join(docs, '多层 空格')
  const privateRoot = join(root, 'outside')
  mkdirSync(nested)
  mkdirSync(privateRoot)
  writeFileSync(join(nested, '示例 文本.md'), '标题\n共同描述\n结论 数量42\n下一条')
  writeFileSync(join(nested, 'access-token.md'), '结论 数量42')
  writeFileSync(join(docs, '.ignore'), 'noisy.md\n')
  writeFileSync(join(docs, 'noisy.md'), '结论 数量42')
  writeFileSync(join(privateRoot, 'outside.md'), '结论 数量42')
  symlinkSync(privateRoot, join(docs, '越界'), process.platform === 'win32' ? 'junction' : 'dir')
  const rg = (await documentToolStatus(data)).find(tool => tool.id === 'ripgrep')
  if (rg.available) {
    const reply = await localFilesSearch(docs, '', '数量\\d+', 20, { mode: 'content', regex: true, context: 1, dataDir: data })
    assert.equal(reply.engine, 'ripgrep')
    assert.deepEqual(reply.matches.map(({ path, line }) => [path, line]), [['多层 空格/示例 文本.md', 3]])
    assert.deepEqual(reply.matches[0].context.map(line => line.text), ['共同描述', '下一条'])
    assert.equal((await localFilesSearch(docs, '', '完全无匹配', 10, { dataDir: data })).matches.length, 0)
    await assert.rejects(localFilesSearch(docs, '越界', '结论', 10, { dataDir: data }), { status: 403 })
  } else {
    t.diagnostic('本机未安装 ripgrep，实际运行仅验证退化路径')
  }
  const previous = process.env.MAOQIU_RIPGREP_EXECUTABLE
  process.env.MAOQIU_RIPGREP_EXECUTABLE = join(root, 'missing-rg.exe')
  try {
    const fallback = await localFilesSearch(docs, '多层 空格', '数量42', 20, { dataDir: data })
    assert.equal(fallback.engine, 'builtin')
    assert.deepEqual(fallback.matches.map(({ path, line }) => [path, line]), [['多层 空格/示例 文本.md', 3]])
    await assert.rejects(localFilesSearch(docs, '', '42', 20, { regex: true, dataDir: data }), { status: 503 })
  } finally {
    if (previous === undefined) delete process.env.MAOQIU_RIPGREP_EXECUTABLE
    else process.env.MAOQIU_RIPGREP_EXECUTABLE = previous
  }
})

test('T02/T05 实际中文 DOCX、XLSX、PDF、PPTX、HTML 和 Markdown 回转', async t => {
  const { db, data, docs, owner } = fixture(t)
  const status = await documentToolStatus(data)
  if (!status.find(tool => tool.id === 'markitdown').available || !status.find(tool => tool.id === 'pandoc').available) {
    t.skip('可选的 MarkItDown 和 Pandoc 尚未就绪')
    return
  }
  writeFileSync(join(docs, '作者 源稿.md'), markdown)
  const input = { root: 0, path: '作者 源稿.md' }
  const converted = {}
  for (const format of ['docx', 'pptx', 'html']) {
    const result = await convertDocument(db, data, { ...input, format, title: '实际样本' }, owner)
    assert.equal(result.format, format)
    assert.equal(result.verification.valid, true)
    const extraction = await readDocument(db, data, { deliverableId: result.id }, owner)
    assert.equal(extraction.engine, 'markitdown')
    assert.match(extraction.text, /样本与方法/)
    assert.match(extraction.text, /参考样本[^\n]+42/)
    converted[format] = result
  }
  const reversed = await convertDocument(db, data, { deliverableId: converted.docx.id, format: 'md' }, owner)
  assert.match(readDeliverableContent(db, data, reversed.id).textPreview, /https:\/\/example\.com\/source/)
  for (const format of ['pdf', 'xlsx']) {
    const item = createDeliverable(db, data, { format, title: '独立读取验证', content: markdown,
      sheets: [{ name: '统计', headers: ['指标', '数量'], rows: [['参考样本', 42]] }]
    }, owner)
    const extracted = await readDocument(db, data, { deliverableId: item.id }, owner)
    assert.match(extracted.text, /参考样本[^\n]+42/)
    if (format === 'pdf') assert.equal(extracted.pageCount, 1)
  }
  const partial = await readDocument(db, data, { ...input, offset: 2, limit: 5 }, owner)
  assert.equal(partial.nextOffset, 7)
  writeFileSync(join(docs, '仅图像.pdf'), imageOnlyPdf())
  const scan = await readDocument(db, data, { path: '仅图像.pdf' }, owner)
  assert.equal(scan.status, 'no_text')
  assert.equal(scan.pageCount, 1)
  assert.match(scan.message, /OCR/)
  await assert.rejects(readDocument(db, data, input, { ...owner, readRoots: [] }), { status: 403 })
  await assert.rejects(readDocument(db, data, { ...input, path: '../作者 源稿.md' }, owner), { status: 403 })
  await assert.rejects(readDocument(db, data, { attachmentId: converted.docx.attachmentId }, owner), { status: 403 })
  await assert.rejects(readDocument(db, data, { deliverableId: converted.docx.id }, { ...owner, botId: 'other' }), { status: 403 })
  const pinned = { ...owner, request: { principalId: 'owner', requestId: 'repeat-conversion', signature: 'same request' } }
  const first = await convertDocument(db, data, { ...input, format: 'docx' }, pinned)
  const repeat = await convertDocument(db, data, { ...input, format: 'docx' }, pinned)
  assert.equal(first.id, repeat.id)
  assert.throws(() => readDeliverableBinary(db, data, first.id, 55), { status: 404 })
})

test('T06 PDF 办公渲染失败时保留输入，依赖可用时验证输出页数和中文正文', async t => {
  const { db, data, owner } = fixture(t)
  const input = createDeliverable(db, data, { title: '中文独立页', format: 'docx', content: markdown }, owner)
  const bytes = readDeliverableBinary(db, data, input.id).bytes
  const status = await documentToolStatus(data)
  if (status.find(tool => tool.id === 'libreoffice').available && status.find(tool => tool.id === 'markitdown').available) {
    const rendered = await convertDocument(db, data, { deliverableId: input.id, format: 'pdf' }, owner)
    assert.match(rendered.verification.excerpt, /中文调研报告/)
    assert.ok(rendered.verification.details.pageCount > 0)
    assert.ok(verifyDeliverableOnDisk(db, data, rendered.id).ok)
  } else {
    await assert.rejects(convertDocument(db, data, { deliverableId: input.id, format: 'pdf' }, owner), { status: 503 })
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM deliverables').get().count, 1)
    t.diagnostic('LibreOffice 或 PDF 抽取依赖未就绪，已验证依赖错误与源文件保留')
  }
  assert.ok(readDeliverableBinary(db, data, input.id).bytes.equals(bytes))
})

test('v15 交付附件升级可核验、下载和恢复，不需要重写旧文件', t => {
  const { db, data, owner } = fixture(t)
  const item = createDeliverable(db, data, { format: 'md', title: 'v15 已生成文档', content: markdown }, owner)
  const bytes = readDeliverableBinary(db, data, item.id).bytes
  const raw = new DatabaseSync(join(data, 'workbench.sqlite'))
  try {
    raw.exec('CREATE TEMP TABLE legacy_items AS SELECT * FROM deliverables; DROP TABLE deliverable_versions; DROP TABLE deliverables;')
    initMultiBotSchema(raw)
    raw.exec(`INSERT INTO deliverables SELECT * FROM legacy_items;
      PRAGMA user_version=15;
      CREATE VIEW deliverable_versions AS SELECT 1 AS invalid;`)
    assert.throws(() => openDatabase(data), /deliverable_versions/)
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 15)
    assert.equal(raw.prepare('SELECT attachmentId FROM deliverables WHERE id=?').get(item.id).attachmentId, item.attachmentId)
    assert.doesNotMatch(raw.prepare("SELECT sql FROM sqlite_master WHERE name='deliverables'").get().sql, /'pptx'/)
    raw.exec('DROP VIEW deliverable_versions')
  } finally { raw.close() }
  const upgraded = openDatabase(data)
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 23)
    assert.ok(verifyDeliverableOnDisk(upgraded, data, item.id).ok)
    assert.ok(readDeliverableBinary(upgraded, data, item.id, 1).bytes.equals(bytes))
    assert.equal(readDeliverableContent(upgraded, data, item.id).source, null)
    const restored = updateDeliverable(upgraded, data, item.id, { expectedVersion: 1, restoreVersion: 1 }, owner)
    assert.equal(restored.version, 2)
    assert.ok(readDeliverableBinary(upgraded, data, item.id).bytes.equals(bytes))
  } finally { upgraded.close() }
  const reopened = openDatabase(data)
  try {
    assert.equal(reopened.prepare('SELECT count(*) AS count FROM deliverable_versions WHERE deliverableId=?').get(item.id).count, 2)
    assert.ok(readDeliverableBinary(reopened, data, item.id, 1).bytes.equals(bytes))
  } finally { reopened.close() }
})

test('文档工具经 HTTP 默认鉴权和版本回执可用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'v16-document-http-'))
  const app = startServer({ port: 0, dataDir: root, chat: false })
  await once(app.server, 'listening')
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }) })
  const address = 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  const headers = { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' }
  const post = (path, body, method = 'POST') => fetch(address + path, { method, headers, body: JSON.stringify(body) })
  const first = await post('/deliverables', { title: 'HTTP 交付', format: 'md', content: markdown })
  assert.equal(first.status, 200)
  const item = await first.json()
  const path = '/deliverables/' + item.id
  const update = await post(path, { expectedVersion: 1, patches: [{ find: '数量', replace: '访问数' }] }, 'PATCH')
  assert.equal(update.status, 200)
  const originalDownload = await fetch(address + path + '/download?version=1', { headers })
  assert.equal(originalDownload.status, 200)
  assert.match(await originalDownload.text(), /\| 指标 \| 数量 \|/)
  const last = await fetch(address + path + '?content=1', { headers })
  assert.equal(last.status, 200)
  assert.match((await last.json()).textPreview, /访问数/)
  const pandoc = (await documentToolStatus(root)).find(tool => tool.id === 'pandoc')
  if (pandoc.available) {
    const payload = { deliverableId: item.id, format: 'docx', requestId: 'convert-once' }
    const converted = await post('/deliverables/convert', payload)
    assert.equal(converted.status, 200)
    const output = await converted.json()
    assert.ok(output.attachmentId && output.verification.valid)
    const repeated = await post('/deliverables/convert', payload)
    assert.equal((await repeated.json()).id, output.id)
    assert.equal((await post('/deliverables/convert', { ...payload, format: 'html' })).status, 409)
  }
})

test('主聊通过真实工具调用取得 ripgrep 行号和 MarkItDown 提取内容', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'v16-document-chat-'))
  const data = join(dir, 'data')
  const docs = join(dir, '资料 工作区')
  mkdirSync(docs)
  writeFileSync(join(docs, '中文 报告.md'), '标题\n检索正文：结果四十二\n')
  const inFixture = await documentToolStatus(data)
  if (!inFixture.find(tool => tool.id === 'ripgrep').available || !inFixture.find(tool => tool.id === 'markitdown').available) {
    rmSync(dir, { recursive: true, force: true })
    t.skip('可选的 MarkItDown 或 ripgrep 尚未就绪')
    return
  }
  const chatProvider = { async generate(prompt) {
    const context = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
    const useSearch = context.currentUserRequest === '检索已授权资料'
    const name = useSearch ? 'local_files_search' : 'document_read'
    const receipt = context.toolResults?.find(item => item.tool === name)
    if (receipt) return { action: 'reply', text: JSON.stringify(receipt) }
    if (!context.availableTools.some(tool => tool.name === name)) {
      return { action: 'tool', tool: 'tool_schema_read', arguments: JSON.stringify({ name }) }
    }
    return { action: 'tool', tool: name, arguments: JSON.stringify(useSearch
      ? { root: 0, query: '结果四十二', mode: 'content' }
      : { root: 0, path: '中文 报告.md' }) }
  } }
  const app = startServer({ port: 0, dataDir: data, chatProvider })
  await once(app.server, 'listening')
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/v1'
  const headers = { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' }
  const api = async (path, body) => {
    const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  await api('/chat/policy', { readRoots: [docs] })
  const thread = await api('/threads', { title: '资料工具聊天验收' })
  for (const [text, tool, engine] of [
    ['检索已授权资料', 'local_files_search', 'ripgrep'],
    ['读取已授权资料', 'document_read', 'markitdown']
  ]) {
    const receipt = await api('/threads/' + thread.id + '/messages', { text })
    const deadline = Date.now() + 10000
    let snapshot
    do {
      snapshot = await api('/threads/' + thread.id)
      if (snapshot.messages.find(m => m.role === 'assistant' && m.data?.replyTo === receipt.messageId)) break
      await sleep(25)
    } while (Date.now() < deadline)
    const record = snapshot.messages.find(m => m.kind === 'tool' && m.data?.tool === tool &&
      m.data?.replyTo === receipt.messageId && typeof m.data.ok === 'boolean')
    const reply = snapshot.messages.find(m => m.role === 'assistant' && m.data?.replyTo === receipt.messageId)
    assert.equal(record?.data?.ok, true, JSON.stringify(snapshot.messages))
    assert.match(reply?.text ?? '', new RegExp(engine))
    assert.match(reply.text, /结果四十二/)
    if (engine === 'ripgrep') assert.match(reply.text, /"line":2/)
  }
})

test('外部工具进程不继承凭据，超时会结束实际子进程', async () => {
  const name = 'MAOQIU_MCP_KEY_DOCUMENT_TEST'
  process.env[name] = 'fixture-token'
  try {
    const response = await runDocumentProcess(process.execPath, ['-e', 'process.stdout.write(String(process.env[process.argv[1]]))', name])
    assert.equal(response.stdout.toString('utf8'), 'undefined')
    await assert.rejects(runDocumentProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 }), { status: 504 })
  } finally { delete process.env[name] }
})
