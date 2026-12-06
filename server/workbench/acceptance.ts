import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { fail, one, unpack } from '../db/index.ts'
import { calculate } from '../chat/daily.ts'
import { checkDelivery } from '../chat/delivery.ts'
import { allowedRoot, authorizedFilePath } from '../chat/files.ts'
import { chatPolicy } from '../chat/tools/shared.ts'
import { canonicalizeOfferUrl } from '../home/spaces.ts'
import { verifyDeliverableBytes, verifyDeliverableOnDisk, type DeliverableFormat } from '../deliverables/index.ts'
import { parseGoalAcceptanceChecks, type AcceptanceCheck } from '../goals/evidence.ts'
import { body, option, publicLink, str, strings, whole } from './inputs.ts'

type TextRules = { contains: string[], excludes: string[], minimum: Record<string, number> }
type ResultSelector = { path: string, equals: string | number | boolean | null }
export type WorkAcceptanceCheck = Exclude<AcceptanceCheck, { kind: 'model' }> & Partial<TextRules> |
  ({ criterion: string, kind: 'deliverable', format: DeliverableFormat, title?: string } & TextRules) |
  { criterion: string, kind: 'tool', tool: string, subject?: ResultSelector[], matches: ResultSelector[] } |
  { criterion: string, kind: 'sources', claims: { url: string, quote: string, publishedAt?: string }[] }
export type WorkAcceptanceResult = { criterion: string, met: boolean, evidence: string }

export function workAcceptanceScope(details: any) {
  return JSON.stringify([
    details.objective, details.next, details.criteria, details.acceptanceChecks ?? [], details.constraints,
    details.steps?.map((step: any) => [step.id, step.title, step.dependsOn, step.executor, step.acceptance, step.state === 'cancelled']) ?? []
  ])
}

export function calculationCriterion(criterion: string) {
  const match = /^计算\s+(.+?)\s*=\s*(-?\d+(?:\/\d+)?)$/.exec(criterion)
  if (!match) return null
  try { return calculate(match[1]).fraction === match[2] ? { expression: match[1], fraction: match[2] } : null }
  catch { return null }
}

const formats: DeliverableFormat[] = ['md', 'docx', 'pdf', 'xlsx', 'html', 'pptx']
function textRules(input: Record<string, any>): TextRules {
  const minimum: Record<string, number> = {}
  for (const [key, value] of Object.entries(input.minimum ?? {})) {
    if (!/^[A-Za-z][\w.]{0,79}$/.test(key)) fail('结构指标名称无效')
    minimum[key] = whole(value, '最低结构指标', 0, Number.MAX_SAFE_INTEGER)
  }
  return { contains: strings(input.contains, '必要内容', 30, 2000), excludes: strings(input.excludes, '禁止内容', 30, 2000), minimum }
}

function resultSelectors(raw: unknown): ResultSelector[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 30) fail('工具验收须指定至多 30 个实际结果字段')
  return raw.map((input: unknown) => {
    const match = body(input, '结果字段')
    const path = str(match.path, '结果字段路径', 300)
    if (!/^\/(?:[^~\/]|~[01])*(?:\/(?:[^~\/]|~[01])*)*$/.test(path) ||
        ![null, 'string', 'number', 'boolean'].includes(match.equals === null ? null : typeof match.equals) ||
        typeof match.equals === 'number' && !Number.isFinite(match.equals)) fail('结果字段须为 JSON Pointer 和确定值')
    return { path, equals: match.equals as string | number | boolean | null }
  })
}

// Reuse Goals' existing file/test/metric contract; additional checks describe evidence,
// not task categories. Arbitrary prose remains an explicit review requirement.
export function parseWorkAcceptanceChecks(raw: unknown, criteria: string[]): WorkAcceptanceCheck[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > 30) fail('自动验收规则须为至多 30 项的数组')
  const seen = new Set<string>()
  return raw.map(value => {
    const rule = body(value, '验收规则')
    const criterion = str(rule.criterion, '原始验收条件', 500)
    if (!criteria.includes(criterion) || seen.has(criterion)) fail('自动验收规则须对应一条不同的原始验收条件')
    seen.add(criterion)
    if (['file', 'test', 'metric'].includes(rule.kind)) {
      const parsed = parseGoalAcceptanceChecks([rule], criteria)[0]
      if (parsed.kind === 'model') return fail('此处须使用可核对的客观验收规则')
      return { ...parsed, ...(parsed.kind === 'file' ? textRules(rule) : {}) }
    }
    if (rule.kind === 'deliverable') return { criterion, kind: 'deliverable',
      format: option(rule.format, formats, '交付格式'), title: rule.title ? str(rule.title, '交付标题', 300) : undefined, ...textRules(rule) }
    if (rule.kind === 'tool') {
      const tool = str(rule.tool, '工具名', 150)
      if (!/^[A-Za-z][\w.-]*$/.test(tool) || !Array.isArray(rule.matches) || !rule.matches.length || rule.matches.length > 30)
        fail('工具验收须指定工具和实际结果字段')
      const matches = resultSelectors(rule.matches)
      return { criterion, kind: 'tool', tool, matches,
        ...(rule.subject === undefined ? {} : { subject: resultSelectors(rule.subject) }) }
    }
    if (rule.kind === 'sources') {
      if (!Array.isArray(rule.claims) || !rule.claims.length || rule.claims.length > 20) fail('资料验收须指定待核查的来源和原文')
      return { criterion, kind: 'sources', claims: rule.claims.map((input: unknown) => {
        const claim = body(input, '来源核查')
        return { url: publicLink(claim.url), quote: str(claim.quote, '核查原文', 2000),
          ...(claim.publishedAt ? { publishedAt: str(claim.publishedAt, '来源原始日期', 80) } : {}) }
      }) }
    }
    return fail('未知客观验收规则；语义判断须由已授权工作资源或用户核对')
  })
}

export function canAutoVerify(criteria: string[], rules: WorkAcceptanceCheck[]) {
  return criteria.length > 0 && !semanticCriteria(criteria, rules).length
}

export function semanticCriteria(criteria: string[], rules: WorkAcceptanceCheck[]) {
  return criteria.filter(criterion => !calculationCriterion(criterion) && !rules.some(rule => rule.criterion === criterion))
}

export function semanticDeliverables(db: DatabaseSync, dir: string, taskId: string, projectId: string | null, runId: string, maxChars: number) {
  const files = db.prepare(`SELECT d.id FROM deliverables d WHERE d.taskId=? AND d.projectId IS ? AND d.runId=?
    AND d.status='verified' AND NOT EXISTS (SELECT 1 FROM deliverables newer WHERE newer.taskId=d.taskId AND newer.runId=d.runId
      AND newer.title=d.title AND newer.format=d.format AND (newer.updatedAt>d.updatedAt OR newer.updatedAt=d.updatedAt AND newer.rowid>d.rowid))
    ORDER BY d.id`).all(taskId, projectId, runId)
  if (!files.length) fail('缺少本次运行中可回读的已核验交付物', 409)
  return files.map(({ id }) => {
    const actual = verifyDeliverableOnDisk(db, dir, String(id), maxChars + 1)
    const { excerpt, sha256 } = actual.liveVerification
    if (!actual.ok || !excerpt.trim() || excerpt.length > maxChars || actual.verification?.details?.engine === 'libreoffice')
      fail('交付物内容缺失、超出审阅容量或磁盘版本已变化', 409)
    return { id: actual.id, version: actual.version, sha256, text: excerpt }
  })
}

function samePath(a: string, b: string) {
  const canonical = (p: string) => normalize(p.replace(/\\/g, '/'))
  return process.platform === 'win32' ? canonical(a).toLowerCase() === canonical(b).toLowerCase() : canonical(a) === canonical(b)
}
function pointer(value: any, path: string): any {
  return path.split('/').slice(1).reduce((at, key) => at && typeof at === 'object' && Object.hasOwn(at, key.replace(/~1/g, '/').replace(/~0/g, '~'))
    ? at[key.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined, value)
}
function textMatches(text: string, details: Record<string, any>, rules: Partial<TextRules>) {
  return (rules.contains ?? []).every(part => text.includes(part)) && (rules.excludes ?? []).every(part => !text.includes(part)) &&
    Object.entries(rules.minimum ?? {}).every(([key, minimum]) => typeof details[key] === 'number' && details[key] >= minimum)
}
function compare(value: number, operator: string, expected: number) {
  return operator === '<' ? value < expected : operator === '<=' ? value <= expected : operator === '=' ? value === expected :
    operator === '>=' ? value >= expected : value > expected
}

// A successful model turn, an agent-written exit code, or a message from a different
// task is never a command receipt. These are the same native provenance boundaries
// used by Goals: connector event, executing instance, workspace and exact run.
function commandReceipts(db: DatabaseSync, task: any, run: any, messages: any[]) {
  const instance = one(db, "SELECT nodeId,workspaceRef FROM instances WHERE id=? AND adapterKey='codex'", run.instanceId)
  if (!instance) return []
  return messages.filter(receipt => {
    const data = receipt.data, execution = data.commandResult
    return receipt.kind === 'activity' && receipt.role === 'assistant' && data.communication?.sender?.kind === 'work_bot' &&
      data.communication.sender.id === run.instanceId && typeof data.nativeCommandEventKey === 'string' &&
      typeof execution?.command === 'string' && Number.isSafeInteger(execution.exitCode) &&
      execution.metrics && typeof execution.metrics === 'object' && !Array.isArray(execution.metrics) &&
      typeof instance.nodeId === 'string' && typeof execution.cwd === 'string' && samePath(execution.cwd, instance.workspaceRef) && samePath(execution.cwd, task.brief.workspaceRef) &&
      one(db, 'SELECT 1 FROM node_events WHERE nodeId=? AND runId=? AND eventKey=?', instance.nodeId, run.id, data.nativeCommandEventKey)
  })
}

export function workEvidenceBlocker(db: DatabaseSync, task: any, runId: string) {
  if (one(db, `SELECT 1 FROM bot_messages b WHERE b.taskId=? AND b.runId=? AND b.kind IN ('question','blocked')
    AND NOT EXISTS(SELECT 1 FROM bot_messages a WHERE a.replyTo=b.id AND a.kind='reply') LIMIT 1`, task.id, runId)) return '存在未答复的实际阻塞事项'
  if (Number(task.supervisionState?.specOutdated ?? 0)) return '项目权威规范已变化'
  if (one(db, `SELECT 1 FROM messages started WHERE started.taskId=? AND json_extract(started.data,'$.runId')=?
    AND json_extract(started.data,'$.started')=1 AND json_extract(started.data,'$.ok') IS NULL
    AND NOT EXISTS(SELECT 1 FROM messages settled WHERE settled.rowid>started.rowid AND settled.taskId=started.taskId
      AND json_extract(settled.data,'$.runId')=? AND json_extract(settled.data,'$.fingerprint')=json_extract(started.data,'$.fingerprint')
      AND json_extract(settled.data,'$.ok') IS NOT NULL) LIMIT 1`, task.id, runId, runId)) return '存在结果未明的异步工具操作，不能重复执行或自动通过'
  const failed = db.prepare(`SELECT rowid AS receiptRowid,data FROM messages WHERE taskId=? AND json_extract(data,'$.runId')=? AND kind='tool'
    AND json_extract(data,'$.ok')=0 ORDER BY rowid DESC`).all(task.id, runId).map(row => unpack(row, ['data']))
  for (const { data, receiptRowid } of failed) {
    if (!/(?:write|edit|create|update|save|convert|send|publish|delete|remove|install|adopt)/i.test(data.tool ?? '')) continue
    if (!one(db, `SELECT 1 FROM messages WHERE taskId=? AND json_extract(data,'$.runId')=? AND kind='tool'
      AND json_extract(data,'$.ok')=1 AND json_extract(data,'$.fingerprint')=? AND rowid>?`, task.id, runId, data.fingerprint, receiptRowid))
      return '存在未恢复的写入或外部操作失败，保留现场等待核对'
  }
  return null
}

function evaluateRunAcceptance(db: DatabaseSync, dir: string, task: any, run: any,
  criteria: string[], rules: WorkAcceptanceCheck[]) {
  const messages = db.prepare(`SELECT id,role,kind,text,data FROM messages WHERE taskId=? AND threadId=?
    AND json_extract(data,'$.runId')=? ORDER BY rowid DESC`).all(task.id, task.workThreadId, run.id).map(row => unpack(row, ['data']))
  const tools = messages.filter(receipt => receipt.role === 'system' && receipt.kind === 'tool' && receipt.data.ok === true)
  const commands = commandReceipts(db, task, run, messages)
  const delivery = checkDelivery(db, dir, task, run.id, chatPolicy(dir).readRoots, false, true)
  const report = messages.filter(receipt => receipt.role === 'assistant' && ['message', 'completed', 'communication'].includes(receipt.kind))
    .map(receipt => receipt.text).join('\n')
  const attempted = new Set<string>()
  const checks = criteria.map(criterion => {
    const missing = (why: string): WorkAcceptanceResult => ({ criterion, met: false, evidence: why })
    const passed = (evidence: string): WorkAcceptanceResult => ({ criterion, met: true, evidence })
    const calculation = calculationCriterion(criterion)
    if (calculation) {
      if (tools.some(receipt => receipt.data.tool === 'utility_calculate' && receipt.data.expression === calculation.expression)) attempted.add(criterion)
      const receipt = tools.find(receipt => receipt.data.tool === 'utility_calculate' && receipt.data.expression === calculation.expression &&
        receipt.data.result?.fraction === calculation.fraction)
      return receipt ? passed('本次宿主计算回执 ' + receipt.id) : missing('本次运行缺少对应的计算回执')
    }
    const rule = rules.find(rule => rule.criterion === criterion)
    if (!rule) return missing('此验收条件尚无已授权的客观核验规则')
    if (rule.kind === 'tool') {
      // Identity selects independent outputs; expected values do not select an
      // older success. An error without a usable output identity blocks reuse.
      const relevant = (receipt: any) => {
        if (receipt.role !== 'system' || receipt.kind !== 'tool' || receipt.data.tool !== rule.tool) return false
        const values = rule.subject?.map(match => pointer(receipt.data.result, match.path))
        return !values || receipt.data.ok !== true || receipt.data.result?.truncated || values.some(value => value === undefined) ||
          rule.subject!.every((match, i) => Object.is(values[i], match.equals))
      }
      if (messages.some(relevant)) attempted.add(criterion)
      const latest = messages.find(relevant)
      const receipt = latest?.data.ok === true && !latest.data.result?.truncated && rule.matches.every(match =>
        Object.is(pointer(latest.data.result, match.path), match.equals)) ? latest : null
      return receipt ? passed('本次宿主工具实际结果 ' + receipt.id) : missing('工具回执未满足指定结果字段')
    }
    if (rule.kind === 'sources') {
      const cited = (report.match(/https?:\/\/[^\s<>\]\)]+/g) ?? []).map(url => canonicalizeOfferUrl(url.replace(/[。，,；;！!]+$/, '')))
      const unique = new Set(cited)
      if (rule.claims.some(claim => unique.has(canonicalizeOfferUrl(claim.url)) || tools.some(receipt => {
        const result = receipt.data.result
        return ['web__read', 'web__read_many'].includes(receipt.data.tool) &&
          (Array.isArray(result?.results) ? result.results : [result]).some((page: any) =>
            typeof page?.url === 'string' && canonicalizeOfferUrl(page.url) === canonicalizeOfferUrl(claim.url))
      }))) attempted.add(criterion)
      const receipts = rule.claims.map(claim => tools.find(receipt => {
        if (!['web__read', 'web__read_many'].includes(receipt.data.tool) || receipt.data.result?.truncated) return false
        const result = receipt.data.result
        const pages = Array.isArray(result?.results) ? result.results : [result]
        return pages.some((page: any) => {
          if (!page || page.error || page.truncated || typeof page.url !== 'string' || typeof page.body !== 'string' ||
              canonicalizeOfferUrl(page.url) !== canonicalizeOfferUrl(claim.url) || !page.body.includes(claim.quote) ||
              claim.publishedAt && page.publicationDate !== claim.publishedAt) return false
          return unique.has(canonicalizeOfferUrl(claim.url))
        })
      }))
      return receipts.every(Boolean) && unique.size === cited.length ? passed('当次实际读取且引用去重的来源 ' + receipts.map(r => r.id).join('、')) :
        missing('来源原文、日期或实际引用不匹配，或含重复引用')
    }
    if (rule.kind === 'deliverable') {
      if (one(db, `SELECT 1 FROM deliverables WHERE taskId=? AND runId=? AND format=? AND (? IS NULL OR title=?) LIMIT 1`,
        task.id, run.id, rule.format, rule.title ?? null, rule.title ?? null)) attempted.add(criterion)
      const candidates = db.prepare(`SELECT id,title,status FROM deliverables WHERE taskId=? AND runId=? AND projectId IS ?
        AND format=? AND (? IS NULL OR title=?) ORDER BY updatedAt DESC,rowid DESC`)
        .all(task.id, run.id, task.projectId, rule.format, rule.title ?? null, rule.title ?? null)
      const seen = new Set<string>()
      const match = candidates.find(item => {
        if (seen.has(String(item.title))) return false
        seen.add(String(item.title))
        if (item.status !== 'verified') return false
        try {
          const actual = verifyDeliverableOnDisk(db, dir, String(item.id), Number.MAX_SAFE_INTEGER)
          return actual.ok && textMatches(actual.liveVerification.excerpt, actual.liveVerification.details, rule)
        } catch { return false }
      })
      return match ? passed('本轮交付物实际格式、内容及结构校验 ' + match.id) :
        missing('缺少满足指定内容和结构的本轮已核验交付物')
    }
    if (rule.kind === 'file') {
      const paths = delivery.files.map(file => ({ path: file.path, receiptId: file.receiptId, root: task.brief.workspaceRef }))
      for (const receipt of tools) {
        const result = receipt.data.result
        if (result && !result.truncated && typeof result.root === 'string' && typeof result.path === 'string')
          paths.push({ path: result.path, root: result.root, receiptId: receipt.id })
      }
      for (const file of paths) try {
        if (typeof file.root !== 'string' || !isAbsolute(file.root)) continue
        const absolute = isAbsolute(file.path) ? resolve(file.path) : resolve(file.root, file.path)
        const expectedAbsolute = isAbsolute(rule.path) ? resolve(rule.path) : null
        if (expectedAbsolute ? !samePath(expectedAbsolute, absolute) : !samePath(rule.path, isAbsolute(file.path) ? relative(file.root, file.path) : file.path)) continue
        for (const rawRoot of chatPolicy(dir).readRoots) {
          const root = allowedRoot(rawRoot, dir), rel = relative(root, absolute)
          if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) continue
          const path = authorizedFilePath(root, rel)
          if (!statSync(path).isFile()) continue
          const bytes = readFileSync(path), format = extname(path).slice(1).toLowerCase()
          if (!bytes.length) continue
          const verification = formats.includes(format as DeliverableFormat)
            ? verifyDeliverableBytes(format as DeliverableFormat, bytes, Math.max(600, bytes.length * 4)) : null
          if (verification && !verification.valid) continue
          const text = verification?.excerpt ?? bytes.toString('utf8')
          if (text.includes('\0') || !textMatches(text, verification?.details ?? {}, rule)) continue
          return passed('本次文件回执 ' + file.receiptId + ' · 磁盘内容 SHA-256 ' + createHash('sha256').update(bytes).digest('hex'))
        }
      } catch {}
      return missing('本次文件未在授权目录中通过内容、格式及结构核验')
    }
    const receipt = commands.find(receipt => receipt.data.commandResult.command === rule.command)
    if (receipt) attempted.add(criterion)
    if (!receipt) return missing('缺少本次原生执行器的对应命令回执')
    const execution = receipt.data.commandResult
    const met = rule.kind === 'test' ? execution.exitCode === 0 : execution.exitCode === 0 &&
      typeof execution.metrics[rule.metric] === 'number' && compare(execution.metrics[rule.metric], rule.operator, rule.value)
    return { criterion, met, evidence: '本次原生命令回执 ' + receipt.id + ' · 退出码 ' + execution.exitCode }
  })
  return { checks, attempted }
}

export function evaluateWorkAcceptance(db: DatabaseSync, dir: string, task: any, run: any,
  criteria: string[], rules: WorkAcceptanceCheck[]): WorkAcceptanceResult[] {
  const current = evaluateRunAcceptance(db, dir, task, run, criteria, rules)
  // Recovery must not replay already verified work just to obtain a new receipt.
  // Only reuse a host-reviewed completed run of this exact task and work session;
  // re-evaluate its real evidence, including current on-disk bytes. New conflicting
  // evidence takes precedence, so an old pass cannot hide a failed replacement.
  const currentBinding = one(db, 'SELECT routeId,binding FROM model_hub_runs WHERE runId=?', run.id)
  if (!currentBinding) return current.checks
  const item = one(db, 'SELECT details FROM workboard_items WHERE taskId=? AND projectId IS ?', task.id, task.projectId ?? null)
  if (!item) return current.checks
  const scope = workAcceptanceScope(unpack(item, ['details']).details)
  const reviews = db.prepare(`SELECT r.id,r.instanceId,m.data FROM messages m JOIN runs r ON r.id=json_extract(m.data,'$.runId')
    JOIN model_hub_runs h ON h.runId=r.id
    WHERE m.taskId=? AND m.threadId=? AND m.kind='review' AND m.role='system' AND json_extract(m.data,'$.source')='host'
    AND r.taskId=m.taskId AND r.threadId=m.threadId AND r.status='completed'
    AND r.instanceId=? AND h.routeId=? AND h.binding=?
    AND json_extract(m.data,'$.workboardScope')=?
    AND r.rowid<(SELECT rowid FROM runs WHERE id=?) ORDER BY r.rowid DESC,m.rowid DESC`)
    .all(task.id, task.workThreadId, run.instanceId, currentBinding.routeId, currentBinding.binding, scope, run.id).map(row => unpack(row, ['data']))
  for (const result of current.checks) {
    if (result.met || current.attempted.has(result.criterion)) continue
    for (const prior of reviews) {
      const reviewed = prior.data.checks?.find((check: any) => check.criterion === result.criterion)
      if (!reviewed) continue
      if (reviewed.met !== true || workEvidenceBlocker(db, task, String(prior.id))) break
      const verified = evaluateRunAcceptance(db, dir, task, prior, [result.criterion], rules)
      if (verified.checks[0].met) {
        Object.assign(result, { ...verified.checks[0], evidence: '复核原运行 ' + prior.id + ' · ' + verified.checks[0].evidence })
        break
      }
      if (verified.attempted.has(result.criterion)) break
    }
  }
  return current.checks
}
