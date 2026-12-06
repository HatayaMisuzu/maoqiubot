import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fail, id } from '../db/primitives.ts'
import { documentExecutable, runDocumentProcess } from '../deliverables/dependencies.ts'
import { authorizedFilePath, hasSecretPath, protectedFileName } from './files.ts'

const editableExtensions = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.log', '.rst', '.yaml', '.yml'])
const maxSearchBytes = 128 * 1024
const maxScanned = 400
type SearchOptions = { mode?: string; regex?: boolean; context?: number; signal?: AbortSignal; dataDir?: string }
type SearchMatch = {
  path: string; bytes: number; matchType: 'filename' | 'content'; snippet?: string; line?: number;
  context?: { line: number; text: string }[]
}

export async function localFilesSearch(root: string, subdir = '', query = '', maxResults = 30, options: SearchOptions = {}) {
  const startDir = authorizedFilePath(root, subdir)
  const st = statSync(startDir)
  if (!st.isDirectory()) fail('搜索起点必须是目录', 400)
  const needle = query.trim().toLowerCase()
  if (needle.length > 500 || needle.includes('\0') || /[\r\n]/.test(needle)) fail('搜索模式须为不超过 500 字符的单行文本')
  const mode = options.mode ?? 'both'
  if (!['both', 'filename', 'content'].includes(mode) || mode === 'filename' && options.regex) fail('正则搜索只用于文件内容')
  const context = options.context ?? 0
  if (!Number.isSafeInteger(context) || context < 0 || context > 3) fail('搜索上下文须在 0 到 3 行以内')
  const limit = Math.max(1, Math.min(80, maxResults))
  const matches: SearchMatch[] = []
  let scanned = 0
  const executable = documentExecutable(options.dataDir ?? '', 'ripgrep')
  const describe = (path: string, bytes: number) => ({ path: relative(root, path).replaceAll('\\', '/'), bytes })
  if (executable) {
    const signal = options.signal
    const deadline = Date.now() + 6000
    const rg = (args: string[]) => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) fail('ripgrep 搜索超时，请缩小目录范围', 504)
      return runDocumentProcess(executable, ['--no-config', ...args], {
        cwd: startDir, signal, timeoutMs: remaining, maxOutputBytes: 1024 * 1024
      })
    }
    const protectedGlobs = ['.git', '.env', '.env.*', '.ssh', '.codex', '.dsh*', 'node_modules',
      '*secret*', '*credential*', '*token*', '*auth*', '*apikey*', '*api-key*', '*api_key*', '*password*', '*私钥*', '*密钥*',
      'chat-model-keys.json', 'project.json']
    const listed = await rg(['--files', '--null', '--no-require-git', '--max-depth', '8',
      ...protectedGlobs.flatMap(glob => ['--iglob', '!' + glob])])
    if (listed.code > 1) fail('ripgrep 无法列出授权目录内的文件', 422)
    const files: { path: string; absolute: string; bytes: number }[] = []
    let truncated = false
    for (const path of listed.stdout.toString('utf8').split('\0')) {
      if (!path || hasSecretPath(path) || !editableExtensions.has(extname(path).toLowerCase())) continue
      if (scanned >= maxScanned) { truncated = true; break }
      let absolute: string, bytes: number
      try {
        absolute = authorizedFilePath(startDir, path)
        const file = lstatSync(absolute)
        if (!file.isFile() || file.isSymbolicLink()) continue
        bytes = file.size
      } catch { continue }
      scanned++
      const nameHit = mode !== 'content' && (!needle || describe(absolute, bytes).path.toLowerCase().includes(needle))
      if (nameHit) {
        matches.push({ ...describe(absolute, bytes), matchType: 'filename' })
        if (matches.length >= limit) { truncated = true; break }
      } else if (mode !== 'filename' && needle && bytes <= maxSearchBytes) {
        files.push({ path, absolute, bytes })
      }
    }
    for (let i = 0; i < files.length && matches.length < limit; i += 12) {
      const batch = files.slice(i, i + 12)
      const params = ['--json', '--ignore-case', '--max-count', '1', '--max-columns', '500', '--max-columns-preview',
        '--max-filesize', '128K', '--context', String(context), ...(options.regex ? [] : ['--fixed-strings']),
        '-e', query.trim(), '--', ...batch.map(file => file.path)]
      const res = await rg(params)
      if (res.code > 1) fail('ripgrep 搜索失败，请检查正则表达式及授权目录', 422)
      const paths = new Map(batch.map(file => [file.path.replaceAll('\\', '/'), file]))
      const contextByPath = new Map<string, { line: number; text: string }[]>()
      for (const rawLine of res.stdout.toString('utf8').split('\n')) {
        if (!rawLine) continue
        const event = JSON.parse(rawLine)
        const value = event.data
        const path = value?.path?.text?.replaceAll('\\', '/')
        const file = paths.get(path)
        if (!file || !Number.isSafeInteger(value.line_number)) continue
        const line = { line: value.line_number as number, text: String(value.lines?.text ?? '').trimEnd().slice(0, 500) }
        if (event.type === 'context') {
          const lines = contextByPath.get(path) ?? []
          lines.push(line)
          contextByPath.set(path, lines)
        }
        if (event.type === 'match') {
          const lines = contextByPath.get(path) ?? []
          contextByPath.set(path, lines)
          matches.push({ ...describe(file.absolute, file.bytes), matchType: 'content', line: line.line, snippet: line.text, context: lines })
        }
      }
    }
    return { root, subdir, query, scannedFiles: scanned, engine: 'ripgrep', truncated: truncated || matches.length >= limit, matches: matches.slice(0, limit) }
  }
  if (options.regex) fail('正则搜索需要安装 ripgrep', 503)

  function walk(dir: string, depth: number) {
    options.signal?.throwIfAborted()
    if (depth > 5 || scanned >= maxScanned || matches.length >= limit) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (scanned >= maxScanned || matches.length >= limit) break
      if (protectedFileName.test(entry.name) || entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      const rel = relative(root, full).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !editableExtensions.has(extname(entry.name).toLowerCase())) continue
      scanned++
      const nameHit = mode !== 'content' && (!needle || rel.toLowerCase().includes(needle))
      if (nameHit) {
        let size = 0
        try { size = statSync(full).size } catch {}
        matches.push({ path: rel, bytes: size, matchType: 'filename' })
        continue
      }
      if (mode === 'filename' || !needle) continue
      try {
        const fstat = statSync(full)
        if (fstat.size > maxSearchBytes) continue
        const text = readFileSync(full, 'utf8')
        if (text.includes('\0')) continue
        const lines = text.split(/\r?\n/)
        const idx = lines.findIndex(line => line.toLowerCase().includes(needle))
        if (idx >= 0) {
          const contextLines = lines.slice(Math.max(0, idx - context), idx + context + 1)
            .map((text, n) => ({ line: Math.max(0, idx - context) + n + 1, text: text.slice(0, 500) }))
            .filter(line => line.line !== idx + 1)
          matches.push({ path: rel, bytes: fstat.size, matchType: 'content', snippet: lines[idx].trim().slice(0, 500),
            line: idx + 1, context: contextLines })
        }
      } catch {}
    }
  }

  walk(startDir, 0)
  return { root, subdir, query, scannedFiles: scanned, engine: 'builtin', truncated: scanned >= maxScanned || matches.length >= limit, matches }
}

export function localFilesEdit(
  root: string,
  relPath: string,
  opts: { mode: 'replace' | 'append' | 'overwrite'; find?: string; replace?: string; body?: string; replaceAll?: boolean }
) {
  const dest = authorizedFilePath(root, relPath, 'write')
  if (!editableExtensions.has(extname(dest).toLowerCase())) {
    fail('仅允许编辑授权目录内的文本/数据文件（txt/md/csv/tsv/json/yaml）', 403)
  }
  const exists = lstatSync(dest, { throwIfNoEntry: false })
  if (exists && (exists.isSymbolicLink() || !exists.isFile())) fail('目标不是普通文件', 403)

  let nextText: string
  if (opts.mode === 'overwrite') {
    if (typeof opts.body !== 'string') fail('overwrite 模式须提供 body')
    nextText = opts.body
  } else if (opts.mode === 'append') {
    if (typeof opts.body !== 'string') fail('append 模式须提供 body')
    const prior = exists ? readFileSync(dest, 'utf8') : ''
    if (prior.includes('\0')) fail('不支持编辑二进制文件', 400)
    nextText = prior + opts.body
  } else if (opts.mode === 'replace') {
    if (!exists) fail('目标文件不存在，无法局部替换', 404)
    if (typeof opts.find !== 'string' || !opts.find.length || typeof opts.replace !== 'string') {
      fail('replace 模式须提供非空的 find 与 replace 文本')
    }
    const prior = readFileSync(dest, 'utf8')
    if (prior.includes('\0')) fail('不支持编辑二进制文件', 400)
    if (!prior.includes(opts.find)) fail('未在目标文件中找到匹配的原文片段', 409)
    nextText = opts.replaceAll ? prior.replaceAll(opts.find, opts.replace) : prior.replace(opts.find, opts.replace)
  } else {
    fail('不支持的文件编辑模式')
  }

  if (nextText.includes('\0') || Buffer.byteLength(nextText, 'utf8') > 128 * 1024) {
    fail('编辑后的文本须为有效 UTF-8 且不超过 128 KiB', 413)
  }

  // Atomic write via sibling temp file + rename
  const temp = dest + '.maoqiu-edit-' + id().slice(0, 8)
  try {
    writeFileSync(temp, nextText, { mode: 0o600 })
    renameSync(temp, dest)
  } finally {
    rmSync(temp, { force: true })
  }
  return { root, path: relPath, mode: opts.mode, bytes: Buffer.byteLength(nextText, 'utf8') }
}

// ─── Safe In-Process CSV/TSV/JSON Data Processor ─────────────────────────────

function parseCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ }
      else if (ch === '"') inQuotes = false
      else cur += ch
    } else {
      if (ch === '"') inQuotes = true
      else if (ch === delimiter) { out.push(cur.trim()); cur = '' }
      else cur += ch
    }
  }
  out.push(cur.trim())
  return out
}

function parseTableData(format: 'csv' | 'tsv' | 'json', raw: string): Record<string, unknown>[] {
  if (raw.length > 512 * 1024) fail('输入数据超过 512 KiB 限制', 413)
  if (format === 'json') {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { fail('JSON 数据格式无效') }
    if (!Array.isArray(parsed)) fail('JSON 数据须为对象数组')
    return parsed.slice(0, 5000).map(item => (item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : { value: item }))
  }
  const delimiter = format === 'tsv' ? '\t' : ','
  const lines = raw.replace(/\r\n/g, '\n').split('\n').filter(l => l.trim().length > 0)
  if (!lines.length) return []
  const headers = parseCsvLine(lines[0], delimiter)
  return lines.slice(1, 5001).map(line => {
    const cells = parseCsvLine(line, delimiter)
    const obj: Record<string, unknown> = {}
    headers.forEach((h, i) => {
      const val = cells[i] ?? ''
      const num = val !== '' && /^-?\d+(?:\.\d+)?$/.test(val) ? Number(val) : NaN
      obj[h || `col_${i + 1}`] = Number.isFinite(num) ? num : val
    })
    return obj
  })
}

export function processStructuredData(args: {
  format: 'csv' | 'tsv' | 'json'
  data: string
  filter?: { field: string; op: 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte'; value: string | number }
  groupBy?: string
  aggregate?: { field: string; op: 'count' | 'sum' | 'avg' | 'min' | 'max' }
  sortBy?: { field: string; order?: 'asc' | 'desc' }
  limit?: number
}) {
  if (!['csv', 'tsv', 'json'].includes(args.format)) fail('数据格式须为 csv、tsv 或 json')
  if (typeof args.data !== 'string') fail('缺少待处理的数据正文 data')
  let rows = parseTableData(args.format, args.data)
  const totalInputRows = rows.length

  if (args.filter) {
    const { field, op, value } = args.filter
    rows = rows.filter(row => {
      const actual = row[field]
      if (op === 'eq') return String(actual ?? '') === String(value)
      if (op === 'neq') return String(actual ?? '') !== String(value)
      if (op === 'contains') return String(actual ?? '').toLowerCase().includes(String(value).toLowerCase())
      const aNum = Number(actual), vNum = Number(value)
      if (!Number.isFinite(aNum) || !Number.isFinite(vNum)) return false
      if (op === 'gt') return aNum > vNum
      if (op === 'gte') return aNum >= vNum
      if (op === 'lt') return aNum < vNum
      if (op === 'lte') return aNum <= vNum
      return false
    })
  }

  if (args.sortBy?.field) {
    const { field, order = 'asc' } = args.sortBy
    const dir = order === 'desc' ? -1 : 1
    rows = [...rows].sort((a, b) => {
      const av = a[field], bv = b[field]
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir
    })
  }

  const computeAgg = (items: Record<string, unknown>[], field: string, op: 'count' | 'sum' | 'avg' | 'min' | 'max') => {
    if (op === 'count') return items.length
    const nums = items.map(r => Number(r[field])).filter(n => Number.isFinite(n))
    if (!nums.length) return null
    if (op === 'sum') return Number(nums.reduce((a, b) => a + b, 0).toFixed(6))
    if (op === 'avg') return Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(6))
    if (op === 'min') return Math.min(...nums)
    return Math.max(...nums)
  }

  if (args.groupBy) {
    const groups = new Map<string, Record<string, unknown>[]>()
    for (const row of rows) {
      const key = String(row[args.groupBy] ?? '(空)')
      const list = groups.get(key) ?? []
      list.push(row)
      groups.set(key, list)
    }
    const summary = [...groups.entries()].map(([group, items]) => ({
      [args.groupBy!]: group,
      count: items.length,
      ...(args.aggregate ? { [`${args.aggregate.op}_${args.aggregate.field}`]: computeAgg(items, args.aggregate.field, args.aggregate.op) } : {})
    }))
    return { totalInputRows, matchedRows: rows.length, grouped: summary.slice(0, 200) }
  }

  const limit = Math.max(1, Math.min(200, args.limit ?? 50))
  return {
    totalInputRows,
    matchedRows: rows.length,
    ...(args.aggregate ? { aggregate: { field: args.aggregate.field, op: args.aggregate.op, value: computeAgg(rows, args.aggregate.field, args.aggregate.op) } } : {}),
    rows: rows.slice(0, limit)
  }
}
