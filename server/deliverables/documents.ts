import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'
import { parseHTML } from 'linkedom'
import { allowedRoot, authorizedFilePath } from '../chat/files.ts'
import { fail, inTransaction, must, now, one, required } from '../db/primitives.ts'
import { requireDocumentExecutable, runDocumentProcess } from './dependencies.ts'
import { getDeliverable, readDeliverableBinary, saveConvertedDeliverable, verifyDeliverableBytes } from './index.ts'
import type { DeliverableFormat, DeliverableVerification } from './index.ts'

const inputLimit = 16 * 1024 * 1024
const documentFormats = new Set(['.md', '.txt', '.csv', '.tsv', '.html', '.pdf', '.docx', '.xlsx', '.pptx'])
const officeParts: Record<string, string> = {
  '.docx': 'word/document.xml',
  '.xlsx': 'xl/workbook.xml',
  '.pptx': 'ppt/presentation.xml'
}
const reader = fileURLToPath(new URL('./markitdown-reader.py', import.meta.url))

type DocumentAccess = {
  projectId: string | null
  botId: string
  attachmentIds: readonly string[]
  readRoots: readonly string[]
  taskId?: string | null
  runId?: string | null
  signal?: AbortSignal
  request?: { principalId: string; requestId: string; signature: string }
}

function readBytes(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file?.isFile() || file.isSymbolicLink()) fail('授权文件不存在或不是普通文件', 404)
  if (!file.size) fail('待处理文件为空', 422)
  if (file.size > inputLimit) fail('待处理文档超过 16 MiB', 413)
  return readFileSync(path)
}

function documentInput(db: DatabaseSync, dir: string, input: any, access: DocumentAccess) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('文档参数须为对象')
  const sources = ['deliverableId', 'attachmentId', 'path'].filter(field => input[field] !== undefined)
  if (sources.length !== 1) fail('请指定一个文档来源：deliverableId、attachmentId 或授权路径')
  if (input.deliverableId !== undefined) {
    const id = required(input.deliverableId, '交付物 ID')
    const item = getDeliverable(db, id)
    if (item.projectId !== access.projectId || item.projectId === null && item.botId !== access.botId) {
      fail('交付物不在当前授权范围', 403)
    }
    const { bytes } = readDeliverableBinary(db, dir, id)
    return { bytes, name: item.filename, source: { kind: 'deliverable', id, version: item.version } }
  }
  if (input.attachmentId !== undefined) {
    const id = required(input.attachmentId, '附件 ID')
    if (!/^[\w-]{1,128}$/.test(id)) fail('附件 ID 无效')
    const row = must(db, 'SELECT id,name,acl FROM attachments WHERE id=?', id)
    const acl = JSON.parse(String(row.acl))
    if (access.projectId ? !acl.projects.includes(access.projectId) :
      (acl.projects.length || acl.endpoints.length || !access.attachmentIds.includes(id))) {
      fail('附件不在当前文档操作的授权范围', 403)
    }
    return { bytes: readBytes(join(dir, 'attachments', id)), name: String(row.name), source: { kind: 'attachment', id } }
  }
  const index = input.root ?? 0
  if (!Number.isSafeInteger(index) || !access.readRoots[index]) fail('没有授权该文件目录', 403)
  const root = allowedRoot(access.readRoots[index], dir)
  const path = required(input.path, '相对路径')
  const target = authorizedFilePath(root, path)
  return { bytes: readBytes(target), name: path.split(/[\\/]/).at(-1)!, source: { kind: 'file', path } }
}

function checkOfficePackage(bytes: Buffer, extension: string, officeRender = false) {
  const core = officeParts[extension]
  if (!core) return
  let entries = 0
  let size = 0
  let contents
  try {
    contents = unzipSync(bytes, { filter: part => {
      size += part.originalSize
      const { name } = part
      if (++entries > 2000 || size > 48 * 1024 * 1024 || part.originalSize > 12 * 1024 * 1024) {
        fail('办公包解压尺寸超出限制', 413)
      }
      if (name.includes('\\') || name.startsWith('/') || name.split('/').some(piece => piece === '..')) {
        fail('办公包包含越界路径', 422)
      }
      if (officeRender && /(?:^|\/)(?:vbaProject\.bin|externallinks|embeddings|oleobjects|activex)(?:\/|$)/i.test(name)) {
        fail('办公包含宏、外部数据或嵌入对象，当前无法安全渲染', 422)
      }
      return name === '[Content_Types].xml' || name === core || officeRender && /\.(?:rels|xml)$/i.test(name)
    } })
  } catch (error) {
    if ((error as { status?: number }).status) throw error
    fail('办公文件格式错误，或文件已加密', 422)
  }
  if (!contents['[Content_Types].xml'] || !contents[core]) fail('文件缺少办公格式核心部件', 422)
  if (officeRender) {
    for (const [name, xml] of Object.entries(contents)) {
      const text = Buffer.from(xml).toString('utf8')
      if (/<!DOCTYPE/i.test(text)) fail('办公文件含不支持的 XML 声明', 422)
      if (!name.endsWith('.rels')) {
        if (/\b(?:DDEAUTO|DDE|INCLUDETEXT|INCLUDEPICTURE|WEBSERVICE|RTD)\b/i.test(text)) fail('办公文件含外部内容指令', 422)
        continue
      }
      for (const match of text.matchAll(/<(?:[\w-]+:)?Relationship\b[^>]*>/gi)) {
        if (/TargetMode\s*=\s*["']External["']/i.test(match[0]) && !/Type\s*=\s*["'][^"']+\/hyperlink["']/i.test(match[0])) {
          fail('办公文件含需要访问外部资源的部件', 422)
        }
      }
    }
  }
}

async function extractDocument(dir: string, bytes: Buffer, extension: string, signal?: AbortSignal) {
  const executable = requireDocumentExecutable(dir, 'markitdown')
  checkOfficePackage(bytes, extension)
  const res = await runDocumentProcess(executable, ['-I', reader, extension], { input: bytes, signal })
  if (res.code !== 0) fail('MarkItDown 无法提取文件，请检查格式、加密或缺失依赖', 422)
  return JSON.parse(res.stdout.toString('utf8')) as { text: string; pageCount: number | null; version: string }
}

export async function readDocument(db: DatabaseSync, dir: string, input: any, access: DocumentAccess) {
  const startedAt = Date.now()
  const selected = documentInput(db, dir, input, access)
  const extension = extname(selected.name).toLowerCase()
  if (!documentFormats.has(extension)) fail('不支持读取此文件类型', 422)
  const offset = input.offset ?? 0, limit = input.limit ?? 8000
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20000) {
    fail('文档读取 offset 须非负，limit 须在 1 到 20000 字符之间')
  }
  const { text, pageCount, version } = await extractDocument(dir, selected.bytes, extension, access.signal)
  const slice = text.slice(offset, offset + limit)
  const hasText = text.trim().length > 0
  return {
    ok: hasText, status: hasText ? 'extracted' : 'no_text', text: slice, source: selected.source, filename: selected.name,
    format: extension.slice(1), chars: text.length, pageCount, engine: 'markitdown', version, offset,
    nextOffset: offset + limit < text.length ? offset + limit : null, durationMs: Date.now() - startedAt,
    ...(!hasText ? { message: extension === '.pdf' ? 'PDF 没有可提取的文本，可能是扫描件。此工具未启用 OCR。' : '此文档没有可提取的文本。' } : {})
  }
}

function safeHtml(bytes: Buffer) {
  const { document } = parseHTML(bytes.toString('utf8'))
  for (const node of document.querySelectorAll('script,iframe,object,embed,link,base,form,img,svg,source,audio,video,input,meta[http-equiv]')) node.remove()
  for (const node of document.querySelectorAll('*')) {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase()
      if (name.startsWith('on') || name === 'src' || name === 'srcset' || name === 'style' ||
        name === 'href' && !/^(?:https?:\/\/|#)/i.test(attribute.value)) {
        node.removeAttribute(attribute.name)
      }
    }
  }
  return Buffer.from(document.toString(), 'utf8')
}

async function pandocConvert(dir: string, bytes: Buffer, extension: string, format: DeliverableFormat, term: string,
  title: string, signal?: AbortSignal) {
  if (!(extension === '.md' && ['docx', 'html', 'pptx'].includes(format) || extension === '.docx' && format === 'md')) {
    fail('Pandoc 支持 Markdown 转 DOCX、HTML、PPTX，以及 DOCX 转 Markdown', 422)
  }
  const executable = requireDocumentExecutable(dir, 'pandoc')
  checkOfficePackage(bytes, extension)
  const target = join(term, 'output.' + format)
  const to = format === 'md' ? 'gfm-raw_html' : format === 'html' ? 'html5' : format
  const args = ['--sandbox', '--from', extension === '.md' ? 'gfm-raw_html' : 'docx', '--to', to, '--output', target,
    ...(format === 'html' ? ['--standalone', '--metadata', 'title=' + title] : []),
    '+RTS', '-M512M', '-RTS']
  const res = await runDocumentProcess(executable, args, { cwd: term, input: bytes, signal })
  if (res.code !== 0) fail('Pandoc 转换失败，请检查文档或本机工具版本', 422)
  const output = readBytes(target)
  return format === 'html' ? safeHtml(output) : output
}

async function libreOfficePdf(dir: string, bytes: Buffer, extension: string, temp: string, signal?: AbortSignal) {
  if (!officeParts[extension]) fail('LibreOffice PDF 渲染只接受 DOCX、XLSX 或 PPTX', 422)
  const executable = requireDocumentExecutable(dir, 'libreoffice')
  requireDocumentExecutable(dir, 'markitdown')
  checkOfficePackage(bytes, extension, true)
  const sourcePath = join(temp, 'source' + extension)
  writeFileSync(sourcePath, bytes, { flag: 'wx', mode: 0o600 })
  const profile = join(temp, 'profile')
  mkdirSync(join(profile, 'user'), { recursive: true, mode: 0o700 })
  writeFileSync(join(profile, 'user', 'registrymodifications.xcu'), `<oor:items xmlns:oor="http://openoffice.org/2001/registry">
    <item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
    <item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item>
    <item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item>
  </oor:items>`, { mode: 0o600 })
  const { code } = await runDocumentProcess(executable, [
    '-env:UserInstallation=' + pathToFileURL(profile).href, '--headless', '--nologo', '--norestore', '--nodefault',
    '--convert-to', 'pdf', '--outdir', temp, sourcePath
  ], { cwd: temp, signal, timeoutMs: 45000, windowsTree: true })
  if (code !== 0) fail('LibreOffice 渲染失败', 422)
  const output = readBytes(join(temp, 'source.pdf'))
  const extracted = await extractDocument(dir, output, '.pdf', signal)
  const result: DeliverableVerification = {
    valid: output.subarray(0, 5).toString('ascii') === '%PDF-' && Boolean(extracted.pageCount && extracted.text.trim()),
    format: 'pdf', bytes: output.length, sha256: createHash('sha256').update(output).digest('hex'), verifiedAt: now(),
    details: { engine: 'libreoffice', pageCount: extracted.pageCount, extractedChars: extracted.text.length },
    excerpt: extracted.text.slice(0, 32000),
    editableBoundary: '可预览和下载 PDF。内容改动请修改办公源文件后重新渲染。'
  }
  return { output, result }
}

export async function convertDocument(db: DatabaseSync, dir: string, input: any, access: DocumentAccess) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('转换参数须为对象')
  const request = access.request
  const cachedResult = () => {
    if (!request) return undefined
    const previous = one(db, 'SELECT signature,result FROM requests WHERE principal=? AND requestId=?', request.principalId, request.requestId)
    if (!previous) return undefined
    if (previous.signature !== request.signature) fail('相同 requestId 的内容不同', 409)
    return JSON.parse(previous.result)
  }
  const cached = cachedResult()
  if (cached) return cached
  const start = Date.now()
  const selected = documentInput(db, dir, input, access)
  const format = required(input.format, '输出格式').toLowerCase() as DeliverableFormat
  const extension = extname(selected.name).toLowerCase()
  if (!documentFormats.has(extension)) fail('不支持转换此输入类型', 422)
  const title = required(input.title ?? selected.name.slice(0, -extension.length), '交付物标题').slice(0, 160)
  access.signal?.throwIfAborted()
  const temp = mkdtempSync(join(tmpdir(), 'maoqiu-document-'))
  try {
    const conversion = format === 'pdf'
      ? await libreOfficePdf(dir, selected.bytes, extension, temp, access.signal)
      : await (async () => {
        const output = await pandocConvert(dir, selected.bytes, extension, format, temp, title, access.signal)
        return { output, result: verifyDeliverableBytes(format, output) }
      })()
    access.signal?.throwIfAborted()
    return inTransaction(db, () => {
      const existing = cachedResult()
      if (existing) return existing
      const item = saveConvertedDeliverable(db, dir,
        { title, sourceRefs: [{ title: selected.name, id: 'id' in selected.source ? selected.source.id : undefined }] },
        access, format, conversion.output, conversion.result)
      const result = { ...item, ok: true, deliverableId: item.id, source: selected.source,
        engine: format === 'pdf' ? 'libreoffice' : 'pandoc', durationMs: Date.now() - start }
      if (request) db.prepare('INSERT INTO requests(principal,requestId,signature,result,createdAt) VALUES(?,?,?,?,?)')
        .run(request.principalId, request.requestId, request.signature, JSON.stringify(result), now())
      return result
    })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
