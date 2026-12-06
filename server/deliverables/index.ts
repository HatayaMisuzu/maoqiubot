import { createHash } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { unzipSync, zipSync } from 'fflate'
import { changed, fail, id, inTransaction, must, now, required } from '../db/primitives.ts'
import { allowedRoot, authorizedFilePath } from '../chat/files.ts'

export type DeliverableFormat = 'md' | 'docx' | 'pdf' | 'xlsx' | 'html' | 'pptx'

const formatMime: Record<DeliverableFormat, string> = {
  md: 'text/markdown',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  html: 'text/html',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

export type SpreadsheetSheetInput = {
  name: string
  headers?: string[]
  rows: (string | number | boolean | null)[][]
}

export type DeliverableVerification = {
  valid: boolean
  format: DeliverableFormat
  bytes: number
  sha256: string
  verifiedAt: string
  details: Record<string, unknown>
  excerpt: string
  editableBoundary: string
}

function xmlEscape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function xmlUnescape(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

// ─── Markdown Generator & Verifier ───────────────────────────────────────────

export function generateMarkdownBytes(input: { title: string; content: string; references?: { title?: string; url?: string; id?: string }[] }): Buffer {
  const parts: string[] = []
  const body = input.content.trim()
  if (!body.startsWith('#')) parts.push(`# ${input.title}\n`)
  parts.push(body)
  if (input.references?.length) {
    parts.push('\n## 来源引用\n')
    for (const ref of input.references) {
      const label = ref.title || ref.id || ref.url || '参考资料'
      parts.push(ref.url ? `- [${label}](${ref.url})` : `- ${label}${ref.id ? ` (${ref.id})` : ''}`)
    }
  }
  return Buffer.from(parts.join('\n') + '\n', 'utf8')
}

export function verifyMarkdownBytes(bytes: Buffer): DeliverableVerification {
  const text = bytes.toString('utf8')
  const valid = text.trim().length > 0 && !text.includes('\0')
  const lines = text.split(/\r?\n/)
  const headings = lines.filter(l => /^#{1,6}\s+/.test(l)).length
  return {
    valid,
    format: 'md',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    verifiedAt: now(),
    details: { lineCount: lines.length, headings, charCount: text.length },
    excerpt: text.slice(0, 600),
    editableBoundary: '支持直接全文与局部编辑及重新验证'
  }
}

// ─── DOCX (OOXML) Generator & Verifier ───────────────────────────────────────

function markdownLinesToDocxXml(title: string, content: string, references?: { title?: string; url?: string; id?: string }[]): string {
  const blocks: string[] = []
  const pushPara = (text: string, style?: string, bold = false) => {
    const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''
    const rPr = bold ? '<w:rPr><w:b/></w:rPr>' : ''
    blocks.push(`<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`)
  }
  const pushTable = (rows: string[][]) => {
    const columns = rows.reduce((count, row) => Math.max(count, row.length), 1)
    const width = Math.max(1, Math.floor(9026 / columns))
    const grid = Array.from({ length: columns }, () => `<w:gridCol w:w="${width}"/>`).join('')
    const trXml = rows.map((row, rowIdx) => {
      const cells = row.map(cell => {
        const rPr = rowIdx === 0 ? '<w:rPr><w:b/></w:rPr>' : ''
        return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr><w:p><w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(cell)}</w:t></w:r></w:p></w:tc>`
      }).join('')
      return `<w:tr>${rowIdx === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells}</w:tr>`
    }).join('')
    blocks.push(`<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="DDDDDD"/></w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${trXml}</w:tbl>`)
  }

  const lines = content.replace(/\r\n/g, '\n').split('\n')
  if (!lines[0]?.trim().startsWith('#')) pushPara(title, 'Title', true)

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) { i++; continue }
    // Markdown pipe table detection
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|?$/.test(lines[i + 1].trim())) {
      const parseCells = (raw: string) => raw.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
      const tableRows: string[][] = [parseCells(trimmed)]
      i += 2
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tableRows.push(parseCells(lines[i].trim()))
        i++
      }
      pushTable(tableRows)
      continue
    }
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed)
    if (hMatch) {
      const lvl = hMatch[1].length
      pushPara(hMatch[2].trim(), `Heading${lvl}`, true)
      i++
      continue
    }
    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed)
    if (bulletMatch) {
      pushPara('• ' + bulletMatch[1].trim())
      i++
      continue
    }
    pushPara(trimmed)
    i++
  }

  if (references?.length) {
    pushPara('来源引用', 'Heading2', true)
    for (const ref of references) {
      const label = [ref.title, ref.url, ref.id].filter(Boolean).join(' · ')
      if (label) pushPara('• ' + label)
    }
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${blocks.join('\n    ')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`
}

export function generateDocxBytes(input: { title: string; content: string; references?: { title?: string; url?: string; id?: string }[] }): Buffer {
  const enc = (s: string) => new TextEncoder().encode(s)
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:eastAsia="Microsoft YaHei"/><w:lang w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>`
  const documentXml = markdownLinesToDocxXml(input.title, input.content, input.references)
  const zipped = zipSync({
    '[Content_Types].xml': enc(contentTypes),
    '_rels/.rels': enc(rels),
    'word/_rels/document.xml.rels': enc(docRels),
    'word/styles.xml': enc(styles),
    'word/document.xml': enc(documentXml)
  }, { level: 6 })
  return Buffer.from(zipped)
}

export function verifyDocxBytes(bytes: Buffer, previewLimit = 600): DeliverableVerification {
  try {
    const files = unzipSync(new Uint8Array(bytes))
    const hasTypes = Boolean(files['[Content_Types].xml'])
    const hasRels = Boolean(files['_rels/.rels'])
    const docRaw = files['word/document.xml']
    if (!hasTypes || !hasRels || !docRaw) {
      return {
        valid: false, format: 'docx', bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        verifiedAt: now(), details: { error: 'DOCX 缺少必需的 OOXML 核心部件' }, excerpt: '',
        editableBoundary: '支持通过结构化正文/Markdown 源内容修订后重新生成 DOCX'
      }
    }
    const xml = new TextDecoder('utf-8').decode(docRaw)
    const texts = [...xml.matchAll(/<w:t(?=[\s>])[^>]*>([\s\S]*?)<\/w:t>/g)].map(m => xmlUnescape(m[1]))
    const paragraphs = (xml.match(/<w:p(?:\s|>)/g) ?? []).length
    const tables = (xml.match(/<w:tbl(?:\s|>)/g) ?? []).length
    const joined = texts.join('\n')
    return {
      valid: paragraphs > 0 && joined.trim().length > 0,
      format: 'docx',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verifiedAt: now(),
      details: { parts: Object.keys(files).length, paragraphs, tables, extractedChars: joined.length },
      excerpt: joined.slice(0, previewLimit),
      editableBoundary: '支持通过结构化正文/Markdown 源内容修订后重新生成 DOCX，并校验 OOXML 完整性'
    }
  } catch (e) {
    return {
      valid: false, format: 'docx', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verifiedAt: now(), details: { error: (e as Error).message }, excerpt: '',
      editableBoundary: '支持通过结构化正文/Markdown 源内容修订后重新生成 DOCX'
    }
  }
}

// ─── XLSX (OOXML SpreadsheetML) Generator & Verifier ─────────────────────────

function colLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function sanitizeSheetName(name: string, index: number): string {
  const cleaned = name.replace(/[\\/*?:[\]]/g, '_').trim().slice(0, 31)
  return cleaned || `Sheet${index + 1}`
}

export function generateXlsxBytes(input: { sheets: SpreadsheetSheetInput[] }): Buffer {
  if (!Array.isArray(input.sheets) || !input.sheets.length || input.sheets.length > 20) {
    fail('XLSX 须提供 1 到 20 个工作表')
  }
  const enc = (s: string) => new TextEncoder().encode(s)
  const sharedStrings: string[] = []
  const sharedMap = new Map<string, number>()
  const intern = (s: string) => {
    const existing = sharedMap.get(s)
    if (existing !== undefined) return existing
    const idx = sharedStrings.length
    sharedStrings.push(s)
    sharedMap.set(s, idx)
    return idx
  }

  const zipEntries: Record<string, Uint8Array> = {}
  const sheetMeta: { name: string; relId: string; path: string; sheetId: number }[] = []

  input.sheets.forEach((sheet, idx) => {
    const name = sanitizeSheetName(sheet.name, idx)
    const allRows: (string | number | boolean | null)[][] = []
    if (Array.isArray(sheet.headers) && sheet.headers.length) allRows.push(sheet.headers)
    for (const row of sheet.rows ?? []) {
      if (Array.isArray(row)) allRows.push(row)
    }
    const rowXml = allRows.map((row, rIdx) => {
      const cells = row.map((val, cIdx) => {
        const ref = `${colLetter(cIdx)}${rIdx + 1}`
        if (val === null || val === undefined || val === '') return ''
        if (typeof val === 'number' && Number.isFinite(val)) {
          return `<c r="${ref}"><v>${val}</v></c>`
        }
        if (typeof val === 'boolean') {
          return `<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`
        }
        const sIdx = intern(String(val))
        return `<c r="${ref}" t="s"><v>${sIdx}</v></c>`
      }).filter(Boolean).join('')
      return `<row r="${rIdx + 1}">${cells}</row>`
    }).join('\n    ')
    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowXml}
  </sheetData>
</worksheet>`
    const filePath = `xl/worksheets/sheet${idx + 1}.xml`
    zipEntries[filePath] = enc(sheetXml)
    sheetMeta.push({ name, relId: `rId${idx + 1}`, path: `worksheets/sheet${idx + 1}.xml`, sheetId: idx + 1 })
  })

  const ssXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">
  ${sharedStrings.map(s => `<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`).join('\n  ')}
</sst>`
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`
  const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheetMeta.map(s => `<sheet name="${xmlEscape(s.name)}" sheetId="${s.sheetId}" r:id="${s.relId}"/>`).join('\n    ')}
  </sheets>
</workbook>`
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetMeta.map(s => `<Relationship Id="${s.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${s.path}"/>`).join('\n  ')}
  <Relationship Id="rId${sheetMeta.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
  <Relationship Id="rId${sheetMeta.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheetMeta.map(s => `<Override PartName="/xl/${s.path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`

  zipEntries['[Content_Types].xml'] = enc(contentTypes)
  zipEntries['_rels/.rels'] = enc(rootRels)
  zipEntries['xl/workbook.xml'] = enc(wbXml)
  zipEntries['xl/_rels/workbook.xml.rels'] = enc(wbRels)
  zipEntries['xl/sharedStrings.xml'] = enc(ssXml)
  zipEntries['xl/styles.xml'] = enc(stylesXml)
  return Buffer.from(zipSync(zipEntries, { level: 6 }))
}

export function verifyXlsxBytes(bytes: Buffer, previewLimit = 600): DeliverableVerification {
  try {
    const files = unzipSync(new Uint8Array(bytes))
    const wbRaw = files['xl/workbook.xml']
    const ssRaw = files['xl/sharedStrings.xml']
    if (!files['[Content_Types].xml'] || !wbRaw) {
      return {
        valid: false, format: 'xlsx', bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        verifiedAt: now(), details: { error: 'XLSX 缺少 workbook.xml 或 Content_Types' }, excerpt: '',
        editableBoundary: '支持通过结构化工作表数据更新并重新生成 XLSX'
      }
    }
    const wbXml = new TextDecoder('utf-8').decode(wbRaw)
    const sheetNames = [...wbXml.matchAll(/<sheet[^>]+name="([^"]+)"/g)].map(m => xmlUnescape(m[1]))
    const ssXml = ssRaw ? new TextDecoder('utf-8').decode(ssRaw) : ''
    const sharedStrings = [...ssXml.matchAll(/<t(?=[\s>])[^>]*>([\s\S]*?)<\/t>/g)].map(m => xmlUnescape(m[1]))
    let totalRows = 0
    const previewLines: string[] = []
    let previewLength = 0
    let totalCells = 0
    sheetNames.forEach((name, idx) => {
      const wsRaw = files[`xl/worksheets/sheet${idx + 1}.xml`]
      if (!wsRaw) return
      const wsXml = new TextDecoder('utf-8').decode(wsRaw)
      const rowMatches = [...wsXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)]
      totalRows += rowMatches.length
      previewLines.push(`[${name}] ${rowMatches.length} 行`)
      for (const rm of rowMatches) {
        if (/<c(?=[\s>])/.test(rm[1])) totalCells++
        if (previewLength >= previewLimit) continue
        const vals = [...rm[1].matchAll(/<c([^>]*)><v>([\s\S]*?)<\/v><\/c>/g)].map(cm => {
          const attrs = cm[1]
          const t = attrs.match(/\bt="([^"]+)"/)?.[1]
          const v = cm[2]
          if (t === 's') return sharedStrings[Number(v)] ?? ''
          if (t === 'b') return v === '1' ? 'TRUE' : 'FALSE'
          return v
        })
        if (vals.length) {
          const line = '  ' + vals.join(' | ')
          previewLines.push(line)
          previewLength += line.length
        }
      }
    })
    return {
      valid: sheetNames.length > 0 && totalCells > 0,
      format: 'xlsx',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verifiedAt: now(),
      details: { sheetCount: sheetNames.length, sheetNames, totalRows, sharedStringCount: sharedStrings.length },
      excerpt: previewLines.join('\n').slice(0, previewLimit),
      editableBoundary: '支持通过结构化工作表（sheets/headers/rows）修改并重新生成 XLSX，并校验工作簿与单元格可读性'
    }
  } catch (e) {
    return {
      valid: false, format: 'xlsx', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verifiedAt: now(), details: { error: (e as Error).message }, excerpt: '',
      editableBoundary: '支持通过结构化工作表数据更新并重新生成 XLSX'
    }
  }
}

// ─── PDF 1.4 Generator & Verifier (with UTF-16BE CJK CIDFont Support) ────────

function toUtf16BeHex(text: string): string {
  let hex = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    hex += code.toString(16).padStart(4, '0').toUpperCase()
  }
  return `<${hex}>`
}

function decodeUtf16BeHex(hex: string): string {
  let out = ''
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16))
  }
  return out
}

function wrapTextLines(text: string, maxChars: number): string[] {
  const result: string[] = []
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!rawLine.trim()) { result.push(''); continue }
    let line = ''
    let chars = 0
    for (const ch of rawLine) {
      if (chars >= maxChars) {
        result.push(line)
        line = ''
        chars = 0
      }
      line += ch
      chars++
    }
    if (line) result.push(line)
  }
  return result
}

export function generatePdfBytes(input: { title: string; content: string; references?: { title?: string; url?: string; id?: string }[] }): Buffer {
  const allLines: { text: string; size: number }[] = []
  const append = (text: string, size: number) => {
    for (const line of wrapTextLines(text, Math.floor(487 / size))) allLines.push({ text: line, size })
  }
  append(input.title, 16)
  append('', 10)
  const lines = input.content.trim().split(/\r?\n/)
  if (lines[0]?.match(/^#\s+(.+)$/)?.[1] === input.title) lines.shift()
  for (const raw of lines) {
    const h = /^(#{1,3})\s+(.+)$/.exec(raw.trim())
    if (h) {
      const size = h[1].length === 1 ? 14 : h[1].length === 2 ? 12.5 : 11.5
      append(h[2], size)
    } else {
      append(raw, 10.5)
    }
  }
  if (input.references?.length) {
    allLines.push({ text: '', size: 10 })
    allLines.push({ text: '来源引用', size: 12 })
    for (const ref of input.references) {
      const label = [ref.title, ref.url, ref.id].filter(Boolean).join(' · ')
      if (label) append('- ' + label, 9.5)
    }
  }

  // Paginate onto A4 (595 x 842 pt)
  const pages: { text: string; size: number }[][] = [[]]
  let position = 790
  for (const line of allLines) {
    if (position < 54) {
      pages.push([])
      position = 790
    }
    pages.at(-1)!.push(line)
    position -= Math.round(line.size * 1.55)
  }

  // Build PDF objects:
  // 1: Catalog, 2: Pages, 3: Type0 CJK Font, 4: Descendant CIDFont, 5: FontDescriptor
  // Then per page: Page object + Content stream object
  const objects: string[] = []
  const pageObjIds: number[] = []
  const firstPageObjId = 6

  for (let p = 0; p < pages.length; p++) {
    pageObjIds.push(firstPageObjId + p * 2)
  }

  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  objects.push(`<< /Type /Pages /Kids [${pageObjIds.map(n => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`)
  objects.push('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light-UniGB-UTF16-H /Encoding /UniGB-UTF16-H /DescendantFonts [4 0 R] >>')
  objects.push('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 /FontDescriptor 5 0 R >>')
  objects.push('<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 800 /StemV 80 >>')

  pages.forEach((pageLines, pIdx) => {
    const contentObjId = firstPageObjId + pIdx * 2 + 1
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>`)
    const streamLines: string[] = ['BT']
    let y = 790
    for (const item of pageLines) {
      if (item.text) {
        streamLines.push(`/F1 ${item.size} Tf`)
        streamLines.push(`1 0 0 1 54 ${y} Tm`)
        streamLines.push(`${toUtf16BeHex(item.text)} Tj`)
      }
      y -= Math.round(item.size * 1.55)
    }
    // Footer page number
    streamLines.push('/F1 9 Tf')
    streamLines.push('1 0 0 1 275 30 Tm')
    streamLines.push(`${toUtf16BeHex(`${pIdx + 1} / ${pages.length}`)} Tj`)
    streamLines.push('ET')
    const streamBody = streamLines.join('\n')
    const streamLen = Buffer.byteLength(streamBody, 'utf8')
    objects.push(`<< /Length ${streamLen} >>\nstream\n${streamBody}\nendstream`)
  })

  const chunks: Buffer[] = []
  const offsets: number[] = [0]
  let cursor = 0
  const write = (s: string) => {
    const buf = Buffer.from(s, 'latin1')
    chunks.push(buf)
    cursor += buf.length
  }

  write('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')
  objects.forEach((body, idx) => {
    offsets.push(cursor)
    write(`${idx + 1} 0 obj\n${body}\nendobj\n`)
  })

  const xrefOffset = cursor
  write(`xref\n0 ${objects.length + 1}\n`)
  write('0000000000 65535 f \n')
  for (let i = 1; i < offsets.length; i++) {
    write(String(offsets[i]).padStart(10, '0') + ' 00000 n \n')
  }
  write(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

export function verifyPdfBytes(bytes: Buffer, previewLimit = 600): DeliverableVerification {
  const raw = bytes.toString('latin1')
  const hasHeader = raw.startsWith('%PDF-1.')
  const hasXref = raw.includes('\nxref\n')
  const hasEof = raw.trimEnd().endsWith('%%EOF')
  const pages = (raw.match(/\/Type \/Page\b/g) ?? []).length
  const hexRuns = [...raw.matchAll(/<([0-9A-F]{4,})>\s*Tj/g)].map(m => decodeUtf16BeHex(m[1]))
  const joined = hexRuns.join('\n')
  return {
    valid: hasHeader && hasXref && hasEof && pages > 0 && joined.trim().length > 0,
    format: 'pdf',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    verifiedAt: now(),
    details: { hasHeader, hasXref, hasEof, pageCount: pages, extractedLines: hexRuns.length },
    excerpt: joined.slice(0, previewLimit),
    editableBoundary: 'PDF 不支持任意版式原位编辑；修改需通过更新源正文后重新生成新版本 PDF'
  }
}

export function verifyDeliverableBytes(format: DeliverableFormat, bytes: Buffer, previewLimit = 600): DeliverableVerification {
  if (format === 'md') return { ...verifyMarkdownBytes(bytes), excerpt: bytes.toString('utf8').slice(0, previewLimit) }
  if (format === 'docx') return verifyDocxBytes(bytes, previewLimit)
  if (format === 'xlsx') return verifyXlsxBytes(bytes, previewLimit)
  if (format === 'pdf') return verifyPdfBytes(bytes, previewLimit)
  let text = ''
  let valid = false
  let details: Record<string, unknown> = {}
  if (format === 'html') {
    const html = bytes.toString('utf8')
    text = xmlUnescape((html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? '').replace(/<[^>]+>/g, ' ')).trim()
    valid = html.trimStart().toLowerCase().startsWith('<!doctype html>') && Boolean(text)
  } else {
    try {
      const parts = unzipSync(bytes, { filter: f => /^\[Content_Types\]\.xml$|^ppt\/(?:presentation\.xml|slides\/slide\d+\.xml)$/.test(f.name) })
      const slides = Object.keys(parts).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      text = slides.flatMap(name => [...Buffer.from(parts[name]).toString('utf8').matchAll(/<a:t\b[^>]*>([^<]*)<\/a:t>/g)]
        .map(match => xmlUnescape(match[1]))).join('\n')
      valid = Boolean(parts['[Content_Types].xml'] && parts['ppt/presentation.xml'] && text.trim())
      details = { slideCount: slides.length }
    } catch { details = { error: 'PPTX 缺少可读取的演示文稿结构' } }
  }
  return {
    valid, format, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), verifiedAt: now(),
    details, excerpt: text.slice(0, previewLimit), editableBoundary: '可预览和下载。更新内容时从原始资料重新转换。'
  }
}

// ─── Deliverable Persistence & Service ───────────────────────────────────────

function safeFilename(raw: string, format: DeliverableFormat): string {
  const base = raw.replace(/[\\/:*?"<>|\0]/g, '_').trim().slice(0, 100) || 'deliverable'
  const ext = '.' + format
  return base.toLowerCase().endsWith(ext) ? base : base + ext
}

function hydrateDeliverable(row: any) {
  let sourceRefs: unknown[] = []
  let verification: DeliverableVerification | null = null
  try { sourceRefs = JSON.parse(String(row.sourceRefsJson || '[]')) } catch {}
  try { verification = JSON.parse(String(row.verificationJson || '{}')) } catch {}
  return {
    id: String(row.id),
    projectId: row.projectId == null ? null : String(row.projectId),
    taskId: row.taskId == null ? null : String(row.taskId),
    runId: row.runId == null ? null : String(row.runId),
    botId: String(row.botId),
    format: row.format as DeliverableFormat,
    title: String(row.title),
    filename: String(row.filename),
    version: Number(row.version ?? 1),
    attachmentId: row.attachmentId == null ? null : String(row.attachmentId),
    localPath: row.localPath == null ? null : String(row.localPath),
    sourceRefs,
    verification,
    status: String(row.status),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

function writeAuthorizedLocalDeliverable(
  dir: string,
  authorizedWriteRoots: string[],
  rootIndex: number,
  relPath: string,
  bytes: Buffer,
  format: DeliverableFormat
): string {
  const rootRaw = authorizedWriteRoots[rootIndex]
  if (!rootRaw) fail('目标写入目录不在授权 writeRoots 范围内', 403)
  const root = allowedRoot(rootRaw, dir)
  const dest = authorizedFilePath(root, relPath, 'create-parents')
  if (extname(dest).toLowerCase() !== '.' + format) fail('本地文件扩展名必须与交付格式一致')
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  authorizedFilePath(root, relPath, 'write')
  const temp = dest + '.tmp-' + id().slice(0, 8)
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 })
    linkSync(temp, dest)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('目标文件已经存在，请使用新的导出文件名', 409)
    throw error
  } finally {
    rmSync(temp, { force: true })
  }
  return dest
}

function saveAttachmentBlob(
  db: DatabaseSync,
  dir: string,
  opts: { name: string; contentType: string; bytes: Buffer; projectId: string | null }
): string {
  if (opts.bytes.length > 16 * 1024 * 1024) fail('交付文件超过 16 MiB 上限', 413)
  const attachmentId = id()
  const folder = join(dir, 'attachments')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const dest = join(folder, attachmentId)
  writeFileSync(dest, opts.bytes, { flag: 'wx', mode: 0o600 })
  const acl = JSON.stringify({ projects: opts.projectId ? [opts.projectId] : [], endpoints: [] })
  try {
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?)')
      .run(attachmentId, opts.name, opts.contentType, opts.bytes.length, now(), acl)
  } catch (e) {
    rmSync(dest, { force: true })
    throw e
  }
  return attachmentId
}

type DeliverableReference = { title?: string; url?: string; id?: string }
type RevisionSource = { content: string } | { sheets: SpreadsheetSheetInput[] }
type DeliveryScope = {
  botId: string
  projectId: string | null
  taskId?: string | null
  runId?: string | null
  authorizedWriteRoots?: string[]
}
type Deliverable = ReturnType<typeof hydrateDeliverable>

function referencesFor(b: any, defaultRefs: readonly unknown[] = []): DeliverableReference[] {
  const refs = b.sourceRefs ?? defaultRefs
  if (!Array.isArray(refs) || refs.length > 30) fail('来源引用须是最多 30 条的数组')
  return refs.map((ref) => {
    if (!ref || typeof ref !== 'object') fail('来源引用须为对象')
    return Object.fromEntries(['title', 'url', 'id'].flatMap(key => {
      const value = ref[key]
      if (value === undefined) return []
      if (typeof value !== 'string' || value.length > 2000) fail('引用字段无效')
      return [[key, value]]
    }))
  })
}

function revisionSource(input: any, format: DeliverableFormat): RevisionSource {
  if (format !== 'xlsx') return { content: required(input.content, 'content') }
  if (Array.isArray(input.sheets)) {
    if (input.sheets.some((sheet: SpreadsheetSheetInput) => !sheet || typeof sheet.name !== 'string' ||
      !Array.isArray(sheet.rows) || sheet.rows.some(row => !Array.isArray(row) || row.some(v => v !== null &&
        typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v)))) ||
      sheet.headers !== undefined && (!Array.isArray(sheet.headers) || sheet.headers.some(v => typeof v !== 'string')))) {
      fail('工作表需包含名称、行数组和可选的列标题')
    }
    return { sheets: input.sheets }
  }
  const csv = required(input.content, 'sheets 或 CSV content')
  return { sheets: [{ name: 'Sheet1', rows: csv.split(/\r?\n/).filter(Boolean).map(line => line.split(',').map(c => c.trim())) }] }
}

function generateRevision(format: DeliverableFormat, title: string, source: RevisionSource, references: DeliverableReference[]) {
  const serialized = JSON.stringify({ title, source, references })
  if (Buffer.byteLength(serialized) > 768 * 1024) fail('交付物编辑源超过 768 KiB', 413)
  if (/(?:^|[^\\])(?:\\\\)*\\u00(?:0[0-8bcef]|1[\da-f])/i.test(serialized)) fail('交付物内容含无效控制字符')
  if (format === 'xlsx' && 'sheets' in source) return generateXlsxBytes(source)
  if (!('content' in source)) fail('该交付格式需要文本源')
  const input = { title, ...source, references }
  if (format === 'md') return generateMarkdownBytes(input)
  if (format === 'docx') return generateDocxBytes(input)
  if (format === 'pdf') return generatePdfBytes(input)
  return fail('此格式使用 document_convert 从已有资料生成')
}

function patchedSource(source: RevisionSource, patches: any) {
  if (!Array.isArray(patches) || !patches.length || patches.length > 50) fail('局部修改须提供 1 到 50 个补丁')
  const result = structuredClone(source)
  for (const patch of patches) {
    if (!patch || typeof patch !== 'object') fail('局部修改须为对象')
    if ('content' in result) {
      const { find, replace } = patch
      if (typeof find !== 'string' || !find.length || typeof replace !== 'string') fail('正文修改需要 find 与 replace')
      const start = result.content.indexOf(find)
      if (start === -1 || result.content.indexOf(find, start + 1) !== -1) fail('原文片段缺失或匹配多处，请提供唯一原文', 409)
      result.content = result.content.slice(0, start) + replace + result.content.slice(start + find.length)
    } else {
      const { sheet, row, column, value } = patch
      const table = typeof sheet === 'string' && result.sheets.filter(item => item.name === sheet)
      if (!table || table.length !== 1 || !Number.isSafeInteger(row) || !Number.isSafeInteger(column) ||
        row < 1 || column < 1 || !table[0].rows[row - 1] || column > table[0].rows[row - 1].length) {
        fail('表格修改须指定唯一工作表及已有的数据单元格（行、列从 1 起）')
      }
      if (value !== null && typeof value !== 'string' && typeof value !== 'boolean' &&
        !(typeof value === 'number' && Number.isFinite(value))) fail('单元格值须为文本、数字、布尔或 null')
      table[0].rows[row - 1][column - 1] = value
    }
  }
  return result
}

function versionRow(db: DatabaseSync, deliverableId: string, version: number) {
  if (!Number.isSafeInteger(version) || version < 1) fail('交付物版本无效')
  return must(db, 'SELECT * FROM deliverable_versions WHERE deliverableId=? AND version=?', deliverableId, version)
}

function saveRevision(db: DatabaseSync, item: Deliverable, source: RevisionSource | null) {
  db.prepare(`
    INSERT INTO deliverable_versions(deliverableId,version,botId,title,filename,attachmentId,sourceRefsJson,verificationJson,sourceJson,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run(item.id, item.version, item.botId, item.title, item.filename, item.attachmentId,
    JSON.stringify(item.sourceRefs), JSON.stringify(item.verification), source ? JSON.stringify(source) : null, item.updatedAt)
}

function commitFile<T>(db: DatabaseSync, dir: string, b: any, opts: DeliveryScope, format: DeliverableFormat,
  bytes: Buffer, callback: (attachmentExport: (filename: string) => string, localPath: string | null) => T) {
  if (bytes.length > 16 * 1024 * 1024) fail('交付文件超过 16 MiB 上限', 413)
  let localPath: string | null = null
  let createdAttachment: string | null = null
  try {
    return inTransaction(db, () => {
      if (b.localPath !== undefined && b.localPath !== null) {
        const rootIndex = Number(b.writeRootIndex ?? b.root ?? 0)
        if (!Number.isSafeInteger(rootIndex) || rootIndex < 0) fail('writeRootIndex 无效')
        localPath = writeAuthorizedLocalDeliverable(dir, opts.authorizedWriteRoots ?? [], rootIndex, required(b.localPath, 'localPath'), bytes, format)
      }
      const attachmentExport = (filename: string) => {
        createdAttachment = saveAttachmentBlob(db, dir, {
          name: filename, contentType: formatMime[format], bytes, projectId: opts.projectId
        })
        return createdAttachment
      }
      return callback(attachmentExport, localPath)
    })
  } catch (error) {
    if (createdAttachment) rmSync(join(dir, 'attachments', createdAttachment), { force: true })
    if (localPath) rmSync(localPath, { force: true })
    throw error
  }
}

function recordDeliverable(db: DatabaseSync, dir: string, b: any, opts: DeliveryScope, format: DeliverableFormat,
  title: string, bytes: Buffer, verification: DeliverableVerification, source: RevisionSource | null) {
  if (!verification.valid) fail('交付文件内容或格式未通过回读校验', 422)
  const taskId = opts.taskId ?? null
  const runId = opts.runId ?? null
  if (taskId && must(db, 'SELECT projectId FROM tasks WHERE id=?', taskId).projectId !== opts.projectId) fail('任务不在当前交付范围', 403)
  if (runId && (!taskId || must(db, 'SELECT taskId FROM runs WHERE id=?', runId).taskId !== taskId)) fail('运行与交付任务不一致', 403)
  const filename = safeFilename(typeof b.filename === 'string' && b.filename.trim() ? b.filename : title, format)
  const references = referencesFor(b)
  return commitFile(db, dir, b, opts, format, bytes, (save, localPath) => {
    const deliverableId = 'dlv-' + id().replaceAll('-', '').slice(0, 16)
    const ts = now()
    db.prepare(`
      INSERT INTO deliverables(id,projectId,taskId,runId,botId,format,title,filename,version,
        attachmentId,localPath,sourceRefsJson,verificationJson,status,createdAt,updatedAt)
      VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,'verified',?,?)
    `).run(deliverableId, opts.projectId, taskId, runId, opts.botId, format, title, filename,
      save(filename), localPath, JSON.stringify(references), JSON.stringify(verification), ts, ts)
    const item = getDeliverable(db, deliverableId)
    saveRevision(db, item, source)
    changed(db, 'deliverable', { deliverableId, projectId: opts.projectId, taskId, format, version: 1 })
    return item
  })
}

export function createDeliverable(db: DatabaseSync, dir: string, b: any, opts: DeliveryScope) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('交付参数须为对象')
  const format = required(b.format, 'format').toLowerCase() as DeliverableFormat
  if (!['md', 'docx', 'pdf', 'xlsx'].includes(format)) fail('交付格式须为 md、docx、pdf 或 xlsx，其他格式请使用文档转换')
  const title = required(b.title, 'title').slice(0, 160)
  const source = revisionSource(b, format)
  const bytes = generateRevision(format, title, source, referencesFor(b))
  return recordDeliverable(db, dir, b, opts, format, title, bytes, verifyDeliverableBytes(format, bytes), source)
}

export function saveConvertedDeliverable(db: DatabaseSync, dir: string,
  input: { title: string; sourceRefs: DeliverableReference[] }, opts: DeliveryScope,
  format: DeliverableFormat, bytes: Buffer, verification: DeliverableVerification) {
  return recordDeliverable(db, dir, input, opts, format, input.title, bytes, verification, null)
}

export function updateDeliverable(db: DatabaseSync, dir: string, deliverableId: string, b: any,
  opts: DeliveryScope & { ownerGlobal?: boolean }) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('交付参数须为对象')
  const existing = getDeliverable(db, deliverableId)
  if ((!opts.ownerGlobal || opts.projectId !== null) && existing.projectId !== opts.projectId) fail('无权修改其他范围的交付物', 403)
  if ((b.patches !== undefined || b.restoreVersion !== undefined) && b.expectedVersion === undefined) {
    fail('局部修改或恢复前须读取并提供 expectedVersion', 409)
  }
  if (b.expectedVersion !== undefined && Number(b.expectedVersion) !== existing.version) {
    throw Object.assign(new Error('交付物版本已变化，请刷新核对后再编辑'), { status: 409, current: existing })
  }
  if (b.patches !== undefined && (b.content !== undefined || b.sheets !== undefined)) fail('局部修改须单独提交')
  const format = existing.format
  const title = b.title !== undefined ? required(b.title, 'title').slice(0, 160) : existing.title
  const filename = b.filename !== undefined ? safeFilename(String(b.filename), format) : existing.filename
  const references = referencesFor(b, existing.sourceRefs)

  function publish(next: { title: string; filename: string; sourceRefs: unknown[]; attachmentId: string | null },
    verification: DeliverableVerification, source: RevisionSource | null,
    localPath: string | null) {
    const result = db.prepare(`
      UPDATE deliverables SET title=?, filename=?, version=version+1, botId=?, attachmentId=?, localPath=?,
          sourceRefsJson=?, verificationJson=?, status='verified', updatedAt=? WHERE id=? AND version=?
    `).run(next.title, next.filename, opts.botId, next.attachmentId, localPath, JSON.stringify(next.sourceRefs),
      JSON.stringify(verification), now(), deliverableId, existing.version)
    if (!result.changes) fail('交付物版本已变化，请刷新核对后再编辑', 409)
    const item = getDeliverable(db, deliverableId)
    saveRevision(db, item, source)
    changed(db, 'deliverable', { deliverableId, projectId: item.projectId, format, version: item.version })
    return item
  }

  if (b.restoreVersion !== undefined) {
    if (['localPath', 'patches', 'content', 'sheets', 'title', 'filename', 'sourceRefs'].some(key => b[key] !== undefined)) {
      fail('恢复历史版本须单独提交')
    }
    const row = versionRow(db, deliverableId, Number(b.restoreVersion))
    const next = hydrateDeliverable({ ...row, id: deliverableId, format })
    const bytes = storedBytes(dir, next.attachmentId)
    const verification = checkStored(next, bytes)
    if (!verification.valid || verification.sha256 !== next.verification?.sha256) fail('历史附件已损坏，无法恢复', 409)
    return inTransaction(db, () => publish(next, verification, row.sourceJson ? JSON.parse(String(row.sourceJson)) : null, null))
  }
  let source: RevisionSource
  if (b.patches !== undefined) {
    const version = versionRow(db, deliverableId, existing.version)
    if (!version.sourceJson) fail('此版本没有可编辑的结构化源，请从原始资料重新生成或提交完整正文', 409)
    source = patchedSource(JSON.parse(String(version.sourceJson)), b.patches)
  } else {
    source = revisionSource(b, format)
  }
  const bytes = generateRevision(format, title, source, references)
  const verification = verifyDeliverableBytes(format, bytes)
  if (!verification.valid) fail('更新后的交付文件内容或格式未通过校验', 422)
  return commitFile(db, dir, b, { ...opts, projectId: existing.projectId }, format, bytes,
    (save, localPath) => publish({ title, filename, sourceRefs: references, attachmentId: save(filename) }, verification, source, localPath))
}

function storedBytes(dir: string, attachmentId: string | null) {
  if (!attachmentId || !/^[\w-]{1,128}$/.test(attachmentId)) fail('该交付物没有有效的关联附件', 404)
  const path = join(dir, 'attachments', attachmentId)
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st?.isFile() || st.isSymbolicLink() || st.size > 16 * 1024 * 1024) fail('交付附件缺失或无法读取', 404)
  return readFileSync(path)
}

function checkStored(item: Deliverable, bytes: Buffer, previewLimit = 600) {
  if (item.verification?.details?.engine === 'libreoffice') {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return { ...item.verification, valid: item.verification.valid && sha256 === item.verification.sha256,
      sha256, bytes: bytes.length, verifiedAt: now(), excerpt: item.verification.excerpt.slice(0, previewLimit) }
  }
  return verifyDeliverableBytes(item.format, bytes, previewLimit)
}

export function verifyDeliverableOnDisk(db: DatabaseSync, dir: string, deliverableId: string, previewLimit = 600) {
  const item = getDeliverable(db, deliverableId)
  const bytes = storedBytes(dir, item.attachmentId)
  const check = checkStored(item, bytes, previewLimit)
  let localDiskMatches: boolean | null = null
  if (item.localPath) {
    try {
      const path = realpathSync(item.localPath)
      const samePath = process.platform === 'win32' ? path.toLowerCase() === item.localPath.toLowerCase() : path === item.localPath
      const st = samePath && statSync(path)
      localDiskMatches = Boolean(st && st.isFile() && st.size === bytes.length &&
        createHash('sha256').update(readFileSync(path)).digest('hex') === check.sha256)
    } catch { localDiskMatches = false }
  }
  return { ...item, liveVerification: check, localDiskMatches,
    ok: check.valid && check.sha256 === item.verification?.sha256 && localDiskMatches !== false }
}


export function listDeliverables(
  db: DatabaseSync,
  filter: { projectId?: string | null; hasProjectFilter?: boolean; taskId?: string; botId?: string; format?: string; limit?: number } = {}
) {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 60))
  const clauses: string[] = ['1=1']
  const params: any[] = []
  if (filter.hasProjectFilter) {
    if (filter.projectId == null) clauses.push('projectId IS NULL')
    else { clauses.push('projectId=?'); params.push(filter.projectId) }
  }
  if (filter.taskId) { clauses.push('taskId=?'); params.push(filter.taskId) }
  if (filter.botId) { clauses.push('botId=?'); params.push(filter.botId) }
  if (filter.format) { clauses.push('format=?'); params.push(filter.format.toLowerCase()) }
  params.push(limit)
  return db.prepare(`SELECT * FROM deliverables WHERE ${clauses.join(' AND ')} ORDER BY updatedAt DESC, id DESC LIMIT ?`)
    .all(...params).map(hydrateDeliverable)
}

export function getDeliverable(db: DatabaseSync, deliverableId: string) {
  return hydrateDeliverable(must(db, 'SELECT * FROM deliverables WHERE id=?', deliverableId))
}

export function readDeliverableBinary(db: DatabaseSync, dir: string, deliverableId: string, requestedVersion?: number) {
  const current = getDeliverable(db, deliverableId)
  const version = versionRow(db, deliverableId, requestedVersion ?? current.version)
  const item = (requestedVersion === undefined || requestedVersion === current.version) ? current :
    hydrateDeliverable({ ...current, ...version, id: deliverableId, updatedAt: version.createdAt, localPath: null })
  const bytes = storedBytes(dir, item.attachmentId)
  if (createHash('sha256').update(bytes).digest('hex') !== item.verification?.sha256) {
    fail('交付附件与保存版本的内容不一致', 409)
  }
  return { item, bytes, mime: formatMime[item.format], source: version.sourceJson ? JSON.parse(String(version.sourceJson)) as RevisionSource : null }
}

export function readDeliverableContent(db: DatabaseSync, dir: string, deliverableId: string, requestedVersion?: number) {
  const { item, bytes, mime, source } = readDeliverableBinary(db, dir, deliverableId, requestedVersion)
  const check = checkStored(item, bytes, 32000)
  const versions = db.prepare('SELECT version,title,filename,botId,createdAt FROM deliverable_versions WHERE deliverableId=? ORDER BY version DESC LIMIT 100')
    .all(deliverableId)
  return {
    ...item, bytes: bytes.length, mime, textPreview: check.excerpt, versions, source,
    verification: { ...check, excerpt: check.excerpt.slice(0, 600) }
  }
}
