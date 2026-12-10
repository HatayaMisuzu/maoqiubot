import { createHash } from 'node:crypto'
import { verifiedToolResultEvidence } from './progress-evidence.ts'

export type ToolErrorCategory =
  | 'invalid_arguments'
  | 'transient'
  | 'unavailable_or_unconfigured'
  | 'permission_denied'
  | 'uncertain_write'
  | 'rejected_by_user'
  | 'execution_error'

export type RejectedOperationRecord = {
  approvalId: string
  tool: string
  fingerprint: string
  reason: string
  at: string
  objectRevision?: Record<string, number>
}

export type BlockedDependencyRecord = {
  capability: string
  tool: string
  reason: string
  nextAction: string
  at: string
  stateRevision?: string
  category?: ToolErrorCategory
  artifactsAtFailure?: number
}

export type ExecutionProgressState = {
  stage: string
  modelDecisions: number
  toolAttempts: number
  actualExecutions: number
  receiptReplays: number
  effectiveProgressCount: number
  intermediateProgressCount: number
  artifactProgressCount: number
  consecutiveEmptyOrReplay: number
  consecutiveSameError: number
  stepsWithoutProgress: number
  recentProgressEvidence: string[]
  lastErrorKey?: string
  repeatedErrorCounts: Record<string, number>
  blockedDependencies: BlockedDependencyRecord[]
  verifiedArtifacts: Array<{ kind: string; id: string; tool: string; at: string }>
}

export function emptyExecutionProgress(): ExecutionProgressState {
  return {
    stage: 'initial',
    modelDecisions: 0,
    toolAttempts: 0,
    actualExecutions: 0,
    receiptReplays: 0,
    effectiveProgressCount: 0,
    intermediateProgressCount: 0,
    artifactProgressCount: 0,
    consecutiveEmptyOrReplay: 0,
    consecutiveSameError: 0,
    stepsWithoutProgress: 0,
    recentProgressEvidence: [],
    repeatedErrorCounts: {},
    blockedDependencies: [],
    verifiedArtifacts: []
  }
}

export function ensureExecutionProgress(raw: unknown): ExecutionProgressState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyExecutionProgress()
  const r = raw as Partial<ExecutionProgressState>
  return {
    stage: typeof r.stage === 'string' && r.stage ? r.stage : 'initial',
    modelDecisions: Number.isSafeInteger(r.modelDecisions) ? Number(r.modelDecisions) : 0,
    toolAttempts: Number.isSafeInteger(r.toolAttempts) ? Number(r.toolAttempts) : 0,
    actualExecutions: Number.isSafeInteger(r.actualExecutions) ? Number(r.actualExecutions) : 0,
    receiptReplays: Number.isSafeInteger(r.receiptReplays) ? Number(r.receiptReplays) : 0,
    effectiveProgressCount: Number.isSafeInteger(r.effectiveProgressCount) ? Number(r.effectiveProgressCount) : 0,
    intermediateProgressCount: Number.isSafeInteger(r.intermediateProgressCount) ? Number(r.intermediateProgressCount) : 0,
    artifactProgressCount: Number.isSafeInteger(r.artifactProgressCount) ? Number(r.artifactProgressCount) : 0,
    consecutiveEmptyOrReplay: Number.isSafeInteger(r.consecutiveEmptyOrReplay) ? Number(r.consecutiveEmptyOrReplay) : 0,
    consecutiveSameError: Number.isSafeInteger(r.consecutiveSameError) ? Number(r.consecutiveSameError) : 0,
    stepsWithoutProgress: Number.isSafeInteger(r.stepsWithoutProgress) ? Number(r.stepsWithoutProgress) : 0,
    recentProgressEvidence: Array.isArray(r.recentProgressEvidence) ? r.recentProgressEvidence.slice(-64) : [],
    ...(typeof r.lastErrorKey === 'string' ? { lastErrorKey: r.lastErrorKey } : {}),
    repeatedErrorCounts:
      r.repeatedErrorCounts && typeof r.repeatedErrorCounts === 'object' && !Array.isArray(r.repeatedErrorCounts)
        ? { ...(r.repeatedErrorCounts as Record<string, number>) }
        : {},
    blockedDependencies: Array.isArray(r.blockedDependencies) ? r.blockedDependencies.slice(-20) : [],
    verifiedArtifacts: Array.isArray(r.verifiedArtifacts) ? r.verifiedArtifacts.slice(-40) : []
  }
}

export function classifyToolError(
  tool: string,
  error: unknown
): { category: ToolErrorCategory; retryable: boolean; hint: string; capability?: string } {
  const status = (error as { status?: number })?.status
  const code = String((error as { code?: string })?.code ?? '')
  const msg = error instanceof Error ? error.message : String(error ?? '')

  if (/被用户拒绝|已拒绝本次操作|已拒绝这项操作/.test(msg)) {
    return {
      category: 'rejected_by_user',
      retryable: false,
      hint: '用户已明确拒绝该操作，请勿重复调用或变相绕过；请在允许的范围内调整方案或说明阻塞。'
    }
  }
  if (code === 'DEPENDENCY_MISSING' || /DEPENDENCY_MISSING|未安装.*(?:python|ffmpeg|ffprobe|rclone|restic)|缺少.*(?:依赖|模型权重)/i.test(msg)) {
    return {
      category: 'unavailable_or_unconfigured', retryable: false, capability: tool,
      hint: '本机后端缺少明确的依赖或模型权重。请按插件依赖说明安装或配置后再试；不要反复启动或自动下载，先继续其他已就绪工作。'
    }
  }
  if (/缺少配置的密钥环境变量|API 密钥未配置|请先配置|请在网页插件设置里配置|未配置.*(?:Brave|SearXNG|搜索|provider)|搜索服务未配置/i.test(msg)) {
    const cap = tool.startsWith('web__') ? 'web_search' : tool === 'workbench_model_manage' ? 'model_credential' : tool
    return {
      category: 'unavailable_or_unconfigured',
      retryable: false,
      capability: cap,
      hint: tool.startsWith('web__')
        ? '联网搜索缺少可用配置（如 Brave API Key 或 SearXNG 端点）。不要重复查询目录或反复调用搜索；请先推进不依赖联网的工作，并一次性向用户说明所需配置。'
        : '目标条目缺少密钥或必要配置，属于局部不可用；不要重复探测同一条目，请使用当前已就绪的配置或说明缺失项。'
    }
  }
  if (/未启用|已停用|安全模式暂停|不可用|不存在或已停用|离线|没有可用的连接测试|未加载/.test(msg)) {
    return {
      category: 'unavailable_or_unconfigured',
      retryable: false,
      capability: tool,
      hint: '该能力当前未启用或不可用，请检查替代已授权工具，或向用户说明具体缺口。'
    }
  }
  if (/无法核对送达状态|状态未明|结果不确定/.test(msg)) {
    return {
      category: 'uncertain_write',
      retryable: false,
      hint: '该写操作结果不确定，请先用只读工具核对实际对象状态，切勿盲目重试导致重复写入。'
    }
  }
  if (
    status === 408 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /超时|timeout|限流|暂时不可用|连接中断|ECONNRESET|ETIMEDOUT|正在启动/.test(msg)
  ) {
    return {
      category: 'transient',
      retryable: true,
      hint: '属于临时网络或超时故障；若是安全只读查询可在退避后有限重试或改用替代来源。'
    }
  }
  if (
    status === 400 ||
    status === 422 ||
    /请选择明确的插件版本|资料类型或范围不支持|参数|须为|缺少|无效|格式|Schema|expectedRevision|版本不匹配/.test(msg)
  ) {
    let hint = '参数、版本或范围不合法，请先检查工具 Schema（可用 tool_schema_read）或查询最新状态后修正参数，不要原样重复调用。'
    if (tool === 'plugin_review' || tool === 'plugin_source_read') {
      hint = '请使用 version="current" | "pending" | "previous"（或提供唯一匹配的 semver 与对应摘要），并可先用 plugin_list 查看 selector。'
    } else if (tool === 'home_get') {
      hint = 'home_get 在个人主聊查询项目 brief/space/record 时请显式传入已授权的 projectId；合法 kind 为 brief | space | record | source | attachment。'
    }
    return {
      category: 'invalid_arguments',
      retryable: false,
      hint
    }
  }
  if (status === 401 || status === 403 || /未授权|禁止|超出.*范围|不允许|不属于当前|越权|不能切换/.test(msg)) {
    return {
      category: 'permission_denied',
      retryable: false,
      hint: '权限或范围不足，不得绕过或反复尝试同一越权调用；请调整到已授权范围或向用户说明阻塞。'
    }
  }
  return {
    category: 'execution_error',
    retryable: false,
    hint: '工具执行失败，请根据错误信息调整参数、改用其他已授权途径，或记录阻塞状态。'
  }
}

export function isEmptyToolResult(tool: string, result: unknown): boolean {
  if (result == null) return true
  if (Array.isArray(result)) return result.length === 0
  if (typeof result === 'object') {
    const obj = result as Record<string, unknown>
    if (Array.isArray(obj.items) && obj.items.length === 0) return true
    if (Array.isArray(obj.results) && obj.results.length === 0) return true
    if (obj.found === false) return true
    if (tool === 'tool_catalog_search' && Array.isArray(obj.items) && obj.items.length === 0) return true
  }
  return false
}

const LIVE_POLLING_READ_TOOLS = new Set([
  'task_progress',
  'task_list',
  'task_communications',
  'task_coordination_status',
  'supervision_overview',
  'bot_messages_list',
  'utility_clock',
  'desktop_windows_list'
])

const SAME_TURN_STATIC_READ_TOOLS = new Set([
  'tool_catalog_search',
  'tool_schema_read',
  'skill_list',
  'skill_read',
  'web__search',
  'web__read',
  'home_search',
  'home_get',
  'memory_search',
  'local_files_read',
  'local_files_search',
  'workbench_config_get'
])

export const SEARCH_TOOLS = new Set([
  'tool_catalog_search',
  'home_search',
  'memory_search',
  'web__search',
  'local_files_search',
  'skill_list'
])

export function readReceiptRefreshMs(tool: string): number {
  if (LIVE_POLLING_READ_TOOLS.has(tool)) return 5_000
  if (SAME_TURN_STATIC_READ_TOOLS.has(tool)) return 120_000
  return 30_000
}

function canonicalizeArgsValue(value: unknown, normalizeSearchStrings: boolean, key?: string): unknown {
  if (typeof value === 'string') {
    if (normalizeSearchStrings && (key === 'query' || key === 'q' || key === 'keyword' || key === 'category')) {
      return value.trim().replace(/\s+/g, ' ').toLowerCase()
    }
    return value
  }
  if (Array.isArray(value)) return value.map(item => canonicalizeArgsValue(item, normalizeSearchStrings))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k]
      if (v !== undefined) out[k] = canonicalizeArgsValue(v, normalizeSearchStrings, k)
    }
    return out
  }
  return value
}

export function canonicalToolFingerprint(tool: string, rawArgs: string): string {
  let normalized = rawArgs
  try {
    const parsed = JSON.parse(rawArgs)
    if (parsed && typeof parsed === 'object') {
      normalized = JSON.stringify(canonicalizeArgsValue(parsed, SEARCH_TOOLS.has(tool)))
    }
  } catch {}
  return createHash('sha256').update(tool + '\u0000' + normalized).digest('hex')
}

export function findBlockedDependencyForTool(
  progress: ExecutionProgressState,
  tool: string,
  currentStateRevision: string
): BlockedDependencyRecord | null {
  const cap = tool.startsWith('web__') ? 'web_search' : tool
  for (let i = progress.blockedDependencies.length - 1; i >= 0; i--) {
    const dep = progress.blockedDependencies[i]
    if (dep.category !== 'unavailable_or_unconfigured') continue
    if (dep.stateRevision && dep.stateRevision !== currentStateRevision) continue
    if (dep.tool === tool || (tool === 'web__search' && dep.capability === cap)) return dep
  }
  return null
}

export function canRefreshReadReceipt(receipt: Record<string, unknown>, options: {
  retrySafe: boolean; stateRevision: string; now: number; refreshAfterMs?: number
}): boolean {
  if (!options.retrySafe || receipt.ok !== true || receipt.rejectedByUser === true) return false
  const changed = typeof receipt.stateRevision === 'string' && receipt.stateRevision !== options.stateRevision
  const aged = typeof receipt.executedAt === 'number' && options.now - receipt.executedAt >= (options.refreshAfterMs ?? 5000)
  return changed || aged
}

const SUBSTANTIVE_PROGRESS_TOOLS = new Set([
  'home_project_create',
  'home_dynamic_space_setup',
  'home_space_change',
  'home_record_save',
  'home_record_update',
  'home_collection_entries',
  'subbot_manage',
  'team_manage',
  'project_spec_manage',
  'task_delegate',
  'task_control',
  'goal_manage',
  'automation_manage',
  'deliverable_create',
  'deliverable_update',
  'deliverable_verify',
  'document_convert',
  'bot_message_send',
  'web_archive',
  'local_files_write',
  'local_files_edit',
  'utility_daily',
  'memory_save',
  'memory_update',
  'plugin_activate',
  'plugin_switch'
])

const READ_ONLY_SUB_ACTIONS = new Set(['list', 'get', 'status', 'history', 'impact', 'memories', 'discover', 'test', 'probe_capability'])

// Compare content rather than transport metadata. Array order, timestamps and
// freshly allocated receipt IDs cannot turn the same answer into new evidence.
function stableEvidence(value: unknown, depth = 0): unknown {
  if (depth > 16) return null
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean' || value == null) return value
  if (Array.isArray(value)) return value.slice(0, 1000).map(item => stableEvidence(item, depth + 1))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  if (typeof value !== 'object') return null
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !/^(?:id|.*Id|uuid|nonce|timestamp|.*At|created_at|updated_at|retrieved_at|lastModified|[mc]time(?:Ms)?|duration(?:Ms)?|elapsed(?:Ms)?|progress|ok|success|summary|message|sql|query|arguments|request)$/i.test(key))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, stableEvidence(item, depth + 1)]))
}

function hasMeaningfulEvidence(value: unknown): boolean {
  if (typeof value === 'string') return value.length >= 8
  if (Array.isArray(value)) return value.some(item => typeof item === 'number' || hasMeaningfulEvidence(item))
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, item]) =>
    !/^(?:path|url|attachments?|references?|filename|name|version|state|status|changed|found|count|offset|limit|total|nextOffset)$/i.test(key) &&
    (typeof item === 'number' || hasMeaningfulEvidence(item)))
}

export function recordToolProgress(progress: ExecutionProgressState, tool: string, args: Record<string, unknown>, result: unknown,
  options?: { readOnly?: boolean }): boolean {
  progress.stepsWithoutProgress++
  const data = result && typeof result === 'object' ? result as Record<string, unknown> : null
  if (isEmptyToolResult(tool, result) || data?.error || data?.changed === false || data?.upsertOutcome === 'unchanged') return false
  let evidence: unknown
  let intermediate = false
  const verified = verifiedToolResultEvidence(result)
  let freshVerified = verified
  let fingerprints: string[] = []
  if (verified.length) {
    const seen = new Set(progress.recentProgressEvidence)
    // Deduplicate each checked artifact independently. Regrouping old files or
    // attaching a new state receipt must not count those files as new output.
    freshVerified = verified.filter(item => {
      const fingerprint = createHash('sha256').update(JSON.stringify(item.kind === 'artifact'
        ? [tool, item.kind, item.digest] : [tool, item.kind, item.identity, item.digest])).digest('hex')
      if (seen.has(fingerprint)) return false
      seen.add(fingerprint)
      fingerprints.push(fingerprint)
      return true
    })
    if (!freshVerified.length) return false
  } else if (tool.startsWith('web__')) {
    const refs = Array.isArray(data?.references) ? data.references : []
    if (!refs.some(ref => ref?.url)) return false
    evidence = stableEvidence(result)
  } else if (tool === 'utility_calculate' || tool === 'local_files_read') {
    evidence = stableEvidence(result)
  } else if (SUBSTANTIVE_PROGRESS_TOOLS.has(tool) && !READ_ONLY_SUB_ACTIONS.has(String(args.action ?? ''))) {
    const artifact = extractArtifactRef(tool, result)
    const objectId = artifact?.id ?? data?.id ?? data?.taskId
    if (!objectId && !data?.path && !data?.attachmentId) return false
    evidence = [objectId, data?.path, data?.attachmentId, data?.state, data?.status, data?.version]
  } else if (options?.readOnly) {
    evidence = stableEvidence(data?.data ?? result)
    if (!hasMeaningfulEvidence(evidence)) return false
    intermediate = true
  } else {
    return false
  }
  if (!verified.length) {
    const fingerprint = createHash('sha256').update(JSON.stringify([tool, evidence])).digest('hex')
    if (progress.recentProgressEvidence.includes(fingerprint)) return false
    fingerprints = [fingerprint]
  }
  progress.recentProgressEvidence = [...progress.recentProgressEvidence, ...fingerprints].slice(-64)
  progress.stepsWithoutProgress = 0
  if (intermediate) progress.intermediateProgressCount++
  else progress.effectiveProgressCount++
  const artifactRefs: Array<{ kind: string; id: string }> = freshVerified.filter(item => item.kind === 'artifact').map(item => ({ kind: item.kind, id: item.identity }))
  const builtinArtifact = !verified.length ? extractArtifactRef(tool, result) : null
  if (builtinArtifact) artifactRefs.push(builtinArtifact)
  if (artifactRefs.length) {
    progress.artifactProgressCount++
    progress.verifiedArtifacts = [...progress.verifiedArtifacts, ...artifactRefs.map(item => ({ ...item, tool, at: new Date().toISOString() }))].slice(-40)
  }
  return true
}

export function extractArtifactRef(tool: string, result: unknown): { kind: string; id: string } | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const r = result as Record<string, unknown>
  if (typeof r.projectId === 'string' && r.projectId && (tool === 'home_project_create' || tool === 'home_dynamic_space_setup')) {
    return { kind: 'project', id: r.projectId }
  }
  if (typeof r.id === 'string' && r.id) {
    if (tool === 'home_project_create') return { kind: 'project', id: r.id }
    if (tool === 'subbot_manage') return { kind: 'subbot', id: r.id }
    if (tool === 'team_manage') return { kind: 'team', id: r.id }
    if (tool === 'project_spec_manage') return { kind: 'spec', id: r.id }
    if (tool === 'goal_manage') return { kind: 'goal', id: r.id }
    if (tool === 'automation_manage') return { kind: 'schedule', id: r.id }
    if (tool === 'deliverable_create' || tool === 'deliverable_update') return { kind: 'deliverable', id: r.id }
    if (tool === 'home_record_save' || tool === 'home_record_update') return { kind: 'record', id: r.id }
    if (tool === 'home_collection_entries') return { kind: 'entry', id: r.id }
  }
  const taskId = typeof r.taskId === 'string' ? r.taskId : typeof (r.task as any)?.id === 'string' ? String((r.task as any).id) : null
  if (taskId && tool === 'task_delegate') return { kind: 'task', id: taskId }
  return null
}

export type LoopGuardVerdict =
  | { stop: false; guidance?: { reason: string; strategies: string[]; stepsWithoutProgress: number } }
  | { stop: true; reason: string; blockedCapability?: string; nextAction?: string }

export function evaluateLoopGuard(
  progress: ExecutionProgressState,
  opts?: { maxConsecutiveEmptyOrReplay?: number; maxSameError?: number }
): LoopGuardVerdict {
  const maxEmptyOrReplay = opts?.maxConsecutiveEmptyOrReplay ?? 5
  const maxSameError = opts?.maxSameError ?? 3
  if (progress.consecutiveSameError >= maxSameError) {
    const dep = progress.blockedDependencies.at(-1)
    return {
      stop: true,
      reason: dep
        ? `连续重复触发同一阻塞（${dep.capability}：${dep.reason}），已停止无进展重试。${dep.nextAction}`
        : '连续重复遇到相同工具错误且参数或环境未变化，已停止无效循环。请查看回执并补充缺失信息或调整目标。',
      blockedCapability: dep?.capability,
      nextAction: dep?.nextAction
    }
  }
  if (progress.consecutiveEmptyOrReplay >= maxEmptyOrReplay) {
    const dep = progress.blockedDependencies.at(-1)
    return {
      stop: true,
      reason: dep
        ? `连续多步停留在重复自查或空回执（已真实执行 ${progress.actualExecutions} 次、回执重放 ${progress.receiptReplays} 次），且存在未解决依赖「${dep.capability}」：${dep.reason}。${dep.nextAction}`
        : `连续 ${progress.consecutiveEmptyOrReplay} 步仅返回空结果或重复缓存回执（已真实执行 ${progress.actualExecutions} 次、重放 ${progress.receiptReplays} 次），没有新的业务进展，已提前中止空转并保留当前进度。`,
      blockedCapability: dep?.capability,
      nextAction: dep?.nextAction
    }
  }
  if (progress.stepsWithoutProgress >= 24) {
    const dependency = progress.blockedDependencies.at(-1)
    return {
      stop: true,
      reason: dependency
        ? `多步未取得新成果，当前依赖「${dependency.capability}」仍未解决：${dependency.reason}`
        : '连续多个步骤未取得可核对的新来源、状态变化或成果，已保留现有回执并停止空转。',
      blockedCapability: dependency?.capability,
      nextAction: dependency?.nextAction
    }
  }
  if (progress.stepsWithoutProgress >= 6) {
    return { stop: false, guidance: {
      reason: '近期操作尚未产生可核对的新内容。请直接利用已有回执推进下一步或向用户交付结果，避免重复搜索或重复读取。',
      strategies: ['使用已有结果并推进处理或交付', '修正查询或参数，读取尚未取得的新内容',
        '核对缺少的依赖并改用已授权替代能力', '仅将无法推进的部分标记为阻塞；不要重复不确定写入或绕过用户拒绝'],
      stepsWithoutProgress: progress.stepsWithoutProgress
    } }
  }
  return { stop: false }
}
