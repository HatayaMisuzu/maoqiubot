import type { DatabaseSync } from 'node:sqlite'
import { fail, now, one } from '../db/primitives.ts'
import type { ModelConfig } from '../chat/model-settings.ts'
import type { ChatAttachment, ChatToolDefinition, ToolExchange } from '../chat/provider.ts'
import type { PluginHost } from '../plugins/host.ts'
import { computeBudget, estimateImageTokens, estimateValueTokens, type BudgetCalculation, type NormalizedUsage } from './budget.ts'
import { contextSettings } from './settings.ts'
import { historyRangeWithinScope, listActiveSegments, localMessageScope, type ContextSegmentRecord } from './segments.ts'
import { runRetrievalPipeline, type RetrievedItem } from './retrieval.ts'

export type ContextBuildInput = {
  db: DatabaseSync
  dir: string
  thread: any
  current: { id: string; text: string; sequence: number; data?: any }
  currentEvent: Record<string, unknown>
  persona: string
  model?: ModelConfig | null
  modelId: string
  sharing: {
    mayShareProject: boolean
    maySharePersonal: boolean
    mayShareAttachments: boolean
    mayShareHistory: boolean
    personalInProject: boolean
  }
  authoritativeSpecs?: { specs: unknown[] } | null
  availableTools: ChatToolDefinition[]
  toolBudget: { used: number; softLimit: number; hardLimit: number; loopGuard?: unknown }
  toolResults: unknown[]
  exchanges?: ToolExchange[]
  project: unknown
  memory: any[]
  explicitMaterials: any[]
  sharedMaterialIds: string[]
  attachments: any[]
  rawAttachments: ChatAttachment[]
  tasks: any[]
  activeGoals?: any[]
  instances: any[]
  recentWeb: any[]
  skills?: any
  experiences?: unknown[]
  fileRoots?: any
  budgetPausedJobs?: any[]
  goalHandoff?: any
  resetSequence: number
  resetVersion: number
  plugins?: PluginHost
  lastReportedUsage?: NormalizedUsage | null
  signal?: AbortSignal
  skipAutoRecall?: boolean
  emergencyTighten?: boolean
  fallbackInputChars?: number
  allowPersonalMemory?: boolean
  allowHomeRead?: boolean
}

export type ContextBuildOutput = {
  payload: Record<string, any>
  budget: BudgetCalculation
  estimatedInputTokens: number
  estimatedChars: number
  imageTokens: number
  toolSchemaTokens: number
  softExceeded: boolean
  hardExceeded: boolean
  summaryThrough?: string
  recentCount: number
  olderCount: number
  segmentIds: string[]
  recalled: RetrievedItem[]
  layers: Record<string, { tokens: number; items: number }>
  compactionEligible: { fromMessageId: string; throughMessageId: string; count: number; estimatedTokens: number } | null
  rollupEligible: boolean
}

export type TurnGroup<T = any> = {
  messages: T[]
  tokens: number
}

/**
 * Group chronologically ordered conversational rows into logical user->assistant turns
 * so dynamic retention and compaction always split cleanly on complete turn boundaries.
 */
export function groupMessagesIntoTurns<T extends { role?: unknown; text?: unknown }>(rows: T[]): TurnGroup<T>[] {
  const turns: TurnGroup<T>[] = []
  let current: T[] = []
  for (const row of rows) {
    if (String(row.role) === 'user' && current.length > 0) {
      turns.push({
        messages: current,
        tokens: current.reduce((sum, m) => sum + estimateValueTokens(String(m.text ?? '')) + 16, 0)
      })
      current = [row]
    } else {
      current.push(row)
    }
  }
  if (current.length > 0) {
    turns.push({
      messages: current,
      tokens: current.reduce((sum, m) => sum + estimateValueTokens(String(m.text ?? '')) + 16, 0)
    })
  }
  return turns
}

/**
 * Dynamically retain between minRecentTurns and maxRecentTurns (default 20..40) complete recent turns
 * based on actual token consumption within the model's context window.
 */
export function selectDynamicRecentTurns<T>(
  turns: TurnGroup<T>[],
  opts: {
    minRecentTurns: number
    maxRecentTurns: number
    targetRecentTokens: number
    hardCeilingTokens: number
  }
): { recentTurns: TurnGroup<T>[]; olderTurns: TurnGroup<T>[] } {
  if (!turns.length) return { recentTurns: [], olderTurns: [] }
  const maxTurns = Math.max(1, opts.maxRecentTurns)
  const minTurns = Math.max(1, Math.min(opts.minRecentTurns, maxTurns))
  let keptCount = 0
  let usedTokens = 0
  for (let i = turns.length - 1; i >= 0 && keptCount < maxTurns; i--) {
    const turn = turns[i]
    const nextTokens = usedTokens + turn.tokens
    if (keptCount < minTurns) {
      // Keep at least minRecentTurns unless a massive turn would exceed the hard ceiling
      if (keptCount >= 2 && nextTokens > opts.hardCeilingTokens) break
      usedTokens = nextTokens
      keptCount++
    } else {
      if (nextTokens > opts.targetRecentTokens) break
      usedTokens = nextTokens
      keptCount++
    }
  }
  const splitIdx = Math.max(0, turns.length - keptCount)
  return {
    olderTurns: turns.slice(0, splitIdx),
    recentTurns: turns.slice(splitIdx)
  }
}

function summarizeToolResult(value: unknown, maxChars = 4200): unknown {
  const encoded = JSON.stringify(value ?? null)
  if (encoded.length <= maxChars) return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const resultId = (obj.result as any)?.id ?? (obj.result as any)?.taskId ?? (obj as any).id ?? null
    return {
      tool: obj.tool,
      ok: obj.ok,
      resultId,
      excerpt: encoded.slice(0, maxChars),
      truncated: true,
      note: '完整结果已保留在消息回执或资料中，可按权限读取'
    }
  }
  return { excerpt: encoded.slice(0, maxChars), truncated: true }
}

function loadHistorySlice(
  db: DatabaseSync,
  threadId: string,
  currentSequence: number,
  resetSequence: number,
  resetVersion: number,
  budget: BudgetCalculation,
  settings: ReturnType<typeof contextSettings>,
  sharing: ContextBuildInput['sharing'],
  emergencyTighten = false,
  taskIds: string[] = []
) {
  const viewer = {
    includeAttachments: sharing.mayShareAttachments,
    includePersonal: sharing.maySharePersonal,
    includeProject: sharing.mayShareProject
  }
  const activeSegments = listActiveSegments(db, threadId, resetVersion, resetSequence, viewer, 200)
    .filter(s => !s.taskRefs.length || s.taskRefs.every(id => taskIds.includes(id)))
  const latestSegmentRowid = activeSegments.at(-1)?.throughRowid ?? 0

  const legacySummary = sharing.mayShareAttachments
    ? one(db, `SELECT s.body, m.rowid AS through FROM thread_summaries s
        JOIN messages m ON m.id=s.throughMessageId JOIN threads t ON t.id=s.threadId
        WHERE s.threadId=? AND ${historyRangeWithinScope('t.id','t.projectId','0','m.rowid')}`, threadId)
    : null
  const legacyThrough = Number(legacySummary?.through ?? 0)
  const cutoff = Math.max(latestSegmentRowid, legacyThrough, resetSequence)
  // Avoid duplicating legacy rolling summary once structured segments have already covered or surpassed it.
  const previousSummary = legacySummary && legacyThrough > resetSequence && latestSegmentRowid < legacyThrough
    ? String(legacySummary.body) : ''

  // Fetch recent uncompacted conversational messages (ordered DESC then reversed so latest turns are never missed).
  const fetchLimit = 1200
  const allRows = db.prepare(`
    SELECT m.id, m.role, m.text, m.createdAt, m.rowid AS sequence,
           COALESCE(parent.rowid, m.rowid) AS anchor,
           json_extract(m.data,'$.communication.sender') AS sender
    FROM messages m JOIN threads t ON t.id=m.threadId
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=m.threadId
    WHERE m.threadId=? AND m.kind IN ('message','task_update')
      AND ${localMessageScope}
      AND (COALESCE(m.taskId,parent.taskId) IS NULL OR COALESCE(m.taskId,parent.taskId) IN (SELECT value FROM json_each(?)))
      AND m.rowid>? AND COALESCE(parent.rowid, m.rowid)>?
      AND COALESCE(parent.kind,'')<>'deleted_message'
      AND (? OR ((m.role='user' OR NOT EXISTS(
        SELECT 1 FROM messages prior WHERE prior.threadId=m.threadId AND prior.rowid>? AND prior.rowid<m.rowid
          AND (prior.kind='tool' OR COALESCE(json_array_length(prior.refs),0)>0
            OR COALESCE(json_array_length(prior.data,'$.attachmentIds'),0)>0)
      )) AND COALESCE(json_array_length(m.refs),0)=0 AND COALESCE(json_array_length(m.data,'$.attachmentIds'),0)=0
        AND COALESCE(json_array_length(parent.refs),0)=0 AND COALESCE(json_array_length(parent.data,'$.attachmentIds'),0)=0))
      AND m.rowid<? AND COALESCE(parent.rowid, m.rowid)<?
    ORDER BY m.rowid DESC LIMIT ?
  `).all(threadId, JSON.stringify(taskIds), cutoff, resetSequence, Number(sharing.mayShareAttachments), resetSequence, currentSequence, currentSequence, fetchLimit).reverse() as any[]

  const tokenLimit = budget.availableInputTokens
  const maxSingleMessageChars = Math.max(4000, Math.min(120000, Math.floor(tokenLimit * 0.35 * 2.5)))
  const formatEntry = (m: any) => {
    const text = String(m.text ?? '')
    return {
      id: String(m.id),
      role: String(m.role),
      sender: m.sender ? JSON.parse(String(m.sender)) : undefined,
      text: text.length > maxSingleMessageChars ? text.slice(0, maxSingleMessageChars) + '…[单条超长历史消息节选]' : text
    }
  }

  const turns = groupMessagesIntoTurns(allRows)
  const effectiveMinTurns = emergencyTighten ? Math.max(2, Math.floor(settings.minRecentTurns / 4)) : settings.minRecentTurns
  const effectiveMaxTurns = emergencyTighten ? Math.max(4, Math.floor(settings.maxRecentTurns / 3)) : settings.maxRecentTurns
  const targetRecentTokens = Math.max(512, Math.floor(tokenLimit * (emergencyTighten ? 0.32 : 0.62)))
  const hardCeilingTokens = Math.max(768, Math.floor(tokenLimit * (emergencyTighten ? 0.55 : 0.85)))

  const { olderTurns, recentTurns } = selectDynamicRecentTurns(turns, {
    minRecentTurns: effectiveMinTurns,
    maxRecentTurns: effectiveMaxTurns,
    targetRecentTokens,
    hardCeilingTokens
  })

  const latest = recentTurns.flatMap(t => t.messages)
  const older = olderTurns.flatMap(t => t.messages)
  const olderTokens = olderTurns.reduce((sum, t) => sum + t.tokens, 0)
  const boundary = latest.length ? Math.min(currentSequence, ...latest.map(m => Number(m.sequence))) : currentSequence

  const update = older.length >= (previousSummary || activeSegments.length ? 8 : 4) ? older : []
  const compactionEligible = (older.length >= 4 || olderTokens >= 1200)
    ? { fromMessageId: String(older[0].id), throughMessageId: String(older.at(-1)!.id), count: older.length, estimatedTokens: olderTokens }
    : null

  const segmentTokens = activeSegments.reduce((sum, s) => sum + s.tokenEstimate, 0)
  const rollupEligible = activeSegments.length >= 6 ||
    (activeSegments.length >= 3 && segmentTokens >= Math.max(3000, Math.floor(tokenLimit * 0.18)))

  return {
    activeSegments,
    previousSummary,
    recent: latest.map(formatEntry),
    olderMessages: older.map(formatEntry),
    through: update.at(-1)?.id ? String(update.at(-1)!.id) : undefined,
    recentStartRowid: boundary,
    compactionEligible,
    rollupEligible
  }
}

export async function buildContext(input: ContextBuildInput): Promise<ContextBuildOutput> {
  const settings = contextSettings(input.dir)
  const budget = computeBudget(input.model ?? null, settings, input.fallbackInputChars)
  const useCharBudget = budget.contextWindowSource === 'derived_from_input_chars'
  const charLimit = budget.availableInputChars
  const tokenLimit = input.emergencyTighten ? Math.max(512, Math.floor(budget.availableInputTokens * 0.72)) : budget.availableInputTokens
  const imageTokens = estimateImageTokens(input.rawAttachments, Boolean(input.model ? input.model.vision && input.sharing.mayShareAttachments : true))
  const exchangesTokens = estimateValueTokens(input.exchanges ?? [])

  const taskIds = [...new Set([...input.tasks.map(t=>t.id), input.thread.taskId, input.currentEvent.taskId].filter(Boolean).map(String))]
  const history = input.sharing.mayShareHistory
    ? loadHistorySlice(
        input.db, String(input.thread.id), input.current.sequence,
        input.resetSequence, input.resetVersion, budget, settings, input.sharing, Boolean(input.emergencyTighten), taskIds
      )
    : {
        activeSegments: [] as ContextSegmentRecord[],
        previousSummary: '',
        recent: [] as any[],
        olderMessages: [] as any[],
        through: undefined,
        recentStartRowid: input.current.sequence,
        compactionEligible: null,
        rollupEligible: false
      }

  const recentIds = new Set<string>([
    input.current.id,
    ...history.recent.map(m => m.id),
    ...history.olderMessages.map(m => m.id)
  ])

  // L4 dynamic recall (only when autoRecall enabled, history sharing permitted, and not skipped)
  let recalled: RetrievedItem[] = []
  if (settings.autoRecall && !input.skipAutoRecall && input.sharing.mayShareHistory && input.current.text.trim()) {
    const modelSharing = {
      shareProject: input.sharing.mayShareProject,
      sharePersonal: input.sharing.maySharePersonal,
      shareAttachments: input.sharing.mayShareAttachments
    }
    const topicHint = history.activeSegments.at(-1)?.topic || history.recent.slice(-2).map(m => m.text.slice(0, 80)).join(' ')
    const recall = await runRetrievalPipeline({
      db: input.db,
      dir: input.dir,
      thread: input.thread,
      taskIds,
      query: input.current.text,
      topicHint,
      model: modelSharing,
      includePersonalInProject: input.sharing.personalInProject,
      allowPersonalMemory: input.allowPersonalMemory,
      allowHomeRead: input.allowHomeRead,
      excludeMessageIds: recentIds,
      excludeBeforeRowid: history.recentStartRowid,
      plugins: input.plugins,
      allowExternalQuery: input.sharing.mayShareAttachments || !(input.current.data?.attachmentIds?.length || input.explicitMaterials?.length),
      signal: input.signal
    })
    // Deduplicate against already injected memories, project facts, authoritative specs, and active segments
    const projectFactIds = new Set(
      Array.isArray((input.project as any)?.facts)
        ? ((input.project as any).facts as any[]).map((f: any) => String(f.id))
        : []
    )
    const specKeys = new Set(
      Array.isArray(input.authoritativeSpecs?.specs)
        ? (input.authoritativeSpecs!.specs as any[]).map((s: any) => 'spec:' + String(s.id).toLowerCase())
        : []
    )
    const memoryIds = new Set((input.memory ?? []).map((m: any) => String(m.id)))
    const segmentIdSet = new Set(history.activeSegments.map(s => s.segmentId))
    recalled = recall.items.filter(item => {
      if (item.kind === 'memory') {
        if (memoryIds.has(item.id) || projectFactIds.has(item.id)) return false
        if (item.factKey && specKeys.has(String(item.factKey).toLowerCase())) return false
      }
      if (item.kind === 'segment' && segmentIdSet.has(item.id)) return false
      return true
    })
  }

  // Build payload in strict L0 -> L1 -> L2 -> L3 -> L4 -> L5 priority order.
  // L0 + L1 fixed core MUST NOT be silently truncated.
  const out: Record<string, any> = {
    currentUserRequest: input.current.text,
    currentEvent: input.currentEvent,
    persona: ''
  }

  const fixedChars = JSON.stringify(out).length
  const fixedTokens = estimateValueTokens(out) + imageTokens
  if ((useCharBudget && fixedChars > charLimit) || fixedTokens > tokenLimit) {
    fail('当前请求已超过模型可用的上下文预算，请缩短消息或调整设置')
  }

  // Fit persona (L0) with bounded room
  const remainingPersonaChars = Math.max(0, charLimit - JSON.stringify(out).length)
  out.persona = input.persona.slice(0, Math.min(input.persona.length, Math.floor(remainingPersonaChars / 2)))
  while (((useCharBudget && JSON.stringify(out).length > charLimit) || estimateValueTokens(out) + imageTokens > tokenLimit) && out.persona.length) {
    out.persona = out.persona.slice(0, Math.floor(out.persona.length / 2))
  }

  const fits = (candidate: Record<string, any>) => {
    const encoded = JSON.stringify(candidate)
    if (useCharBudget && encoded.length > charLimit) return false
    const totalTok = estimateValueTokens(encoded) + imageTokens + exchangesTokens +
      (input.model?.tools && input.model.contextWindow ? estimateValueTokens(candidate.availableTools ?? []) : 0)
    return totalTok <= tokenLimit
  }

  const add = (key: string, value: any, newest = false) => {
    if (value === undefined) return
    if (fits({ ...out, [key]: value })) {
      out[key] = value
      return
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 1; i--) {
        const slice = newest ? value.slice(-i) : value.slice(0, i)
        if (fits({ ...out, [key]: slice })) {
          out[key] = slice
          return
        }
      }
      out[key] = []
    }
  }

  if (input.authoritativeSpecs?.specs.length) {
    if (!input.sharing.mayShareProject) fail('当前模型未获准读取项目权威规范', 403)
    if (!fits({ ...out, authoritativeSpecs: input.authoritativeSpecs }))
      fail('项目权威规范超出当前模型的可用上下文，请调整模型预算或缩减规范', 409)
    out.authoritativeSpecs = input.authoritativeSpecs
    // The authoritative copy is reserved above and should not also consume optional context.
    if (input.project && typeof input.project === 'object' && 'authoritativeSpecs' in input.project) {
      const { authoritativeSpecs: _specs, ...metadata } = input.project
      input = { ...input, project: metadata }
    }
  }

  // L0/L1 tools (bounded to <=45% of input budget so tool schemas never starve recent turns & segments)
  if (input.availableTools.length) {
    const toolsCharCap = Math.floor(charLimit * 0.45)
    const toolsTokCap = Math.floor(tokenLimit * 0.45)
    let kept = input.availableTools
    while (kept.length > 0) {
      const enc = JSON.stringify(kept)
      if ((!useCharBudget || enc.length <= toolsCharCap) && estimateValueTokens(enc) <= toolsTokCap && fits({ ...out, availableTools: kept })) break
      kept = kept.slice(0, Math.max(0, Math.floor(kept.length * 0.75)))
    }
    out.availableTools = kept
  } else {
    out.availableTools = []
  }
  add('toolBudget', input.toolBudget)
  if (input.goalHandoff) add('goalHandoff', input.goalHandoff)
  if (input.activeGoals?.length) add('activeGoals', input.activeGoals)
  const boundedToolResults = input.toolResults.slice(-6).reverse().map(r => summarizeToolResult(r))
  add('toolResults', boundedToolResults)
  add('recentWeb', input.recentWeb)

  // L2: Recent complete turns (newest first priority)
  add('recent', history.recent, true)

  // L5/L1 explicit user materials, attachments, project, memory
  const projectFactIdSet = new Set(
    Array.isArray((input.project as any)?.facts)
      ? ((input.project as any).facts as any[]).map((f: any) => String(f.id))
      : []
  )
  const specKeySet = new Set(
    Array.isArray(input.authoritativeSpecs?.specs)
      ? (input.authoritativeSpecs!.specs as any[]).map((s: any) => 'spec:' + String(s.id).toLowerCase())
      : []
  )
  const dedupedMemory = (input.memory ?? []).filter((m: any) => {
    if (projectFactIdSet.has(String(m?.id))) return false
    if (m?.factKey && specKeySet.has(String(m.factKey).toLowerCase())) return false
    return true
  })
  add('memory', dedupedMemory)
  if (input.project && typeof input.project === 'object' && !Array.isArray(input.project)) {
    if (fits({ ...out, project: input.project })) {
      out.project = input.project
    } else {
      // Graceful budget-aware degradation: trim optional facts/handoffs/openItems rather than silently dropping project metadata.
      const proj = input.project as Record<string, any>
      const compact: Record<string, any> = {
        project: proj.project,
        facts: [],
        handoffs: [],
        openItems: [],
        pendingVerification: [],
        ...(Array.isArray(proj.conflicts) && proj.conflicts.length ? { conflicts: proj.conflicts.slice(0, 4) } : {}),
        moreFacts: true,
        degradedByBudget: true,
        hint: '项目普通资料超出当前剩余上下文预算，已按预算精简；可调用 home_search / home_get 按需读取更多细节'
      }
      if (fits({ ...out, project: compact })) {
        const fillArr = (key: string, source: any[]) => {
          for (const item of source) {
            const next = { ...compact, [key]: [...compact[key], item] }
            if (!fits({ ...out, project: next })) break
            compact[key] = next[key]
          }
        }
        if (Array.isArray(proj.handoffs)) fillArr('handoffs', proj.handoffs)
        if (Array.isArray(proj.facts)) fillArr('facts', proj.facts)
        if (Array.isArray(proj.openItems)) fillArr('openItems', proj.openItems)
        if (Array.isArray(proj.pendingVerification)) fillArr('pendingVerification', proj.pendingVerification)
        out.project = compact
      }
    }
  } else {
    add('project', input.project)
  }
  add('explicitMaterials', input.explicitMaterials)
  add('sharedMaterialIds', input.sharedMaterialIds)
  add('attachments', input.attachments)
  add('skills', input.skills)
  if (input.experiences?.length) add('recalledExperiences', input.experiences)
  add('tasks', input.tasks)
  add('budgetPausedJobs', input.budgetPausedJobs)
  add('instances', input.instances)
  add('fileRoots', input.fileRoots)

  // L3: Rolling summary (backward compatibility) + structured archived segments (supports hierarchical rollup levels)
  const compactSegments = history.activeSegments.map(s => ({
    segmentId: s.segmentId,
    ...(s.level > 1 ? { level: s.level } : {}),
    fromMessageId: s.fromMessageId,
    throughMessageId: s.throughMessageId,
    topic: s.topic,
    brief: s.brief,
    ...(s.userIntent ? {userIntent:s.userIntent} : {}),
    ...(s.taskRefs.length ? {taskRefs:s.taskRefs} : {}),
    ...(s.items.length ? {items:s.items.filter(i=>i.sourceMessageIds.length).slice(-12).map(i=>({
      kind:i.kind, text:i.text.slice(0,320), sourceMessageIds:i.sourceMessageIds.slice(0,4)
    }))} : {}),
    decisions: s.decisions,
    constraints: s.constraints,
    importantFacts: s.importantFacts,
    unresolvedQuestions: s.unresolvedQuestions,
    recentState: s.recentState,
    createdAt: s.createdAt
  }))
  add('previousSummary', history.previousSummary)
  if (compactSegments.length) add('segments', compactSegments, true)

  // L4: Dynamically recalled historical excerpts & segments (with recall budget cap)
  if (recalled.length) {
    const recallTokenBudget = Math.max(256, Math.floor(tokenLimit * settings.recallBudgetRatio))
    let usedRecallTokens = 0
    const selectedRecall: any[] = []
    for (const item of recalled) {
      const compact = {
        id: item.id,
        kind: item.kind,
        threadId: item.threadId,
        createdAt: item.createdAt,
        role: item.role,
        text: item.text.slice(0, 900),
        channels: item.channels,
        sourceMessageIds: item.sourceMessageIds,
        ...(item.historical ? { historical: true, revision: item.revision } : {}),
        ...(item.neighbors?.length ? { neighbors: item.neighbors.map(n => ({ id: n.id, role: n.role, text: n.text.slice(0, 300) })) } : {})
      }
      const tok = estimateValueTokens(compact)
      if (usedRecallTokens + tok > recallTokenBudget && selectedRecall.length > 0) break
      selectedRecall.push(compact)
      usedRecallTokens += tok
    }
    add('recalledHistory', selectedRecall)
  }

  // Remaining uncompacted older messages (backward compatibility for legacy rolling summary & pre-compaction turns)
  add('olderMessages', history.olderMessages)

  const encoded = JSON.stringify(out)
  const estimatedChars = encoded.length
  const toolSchemaTokens = estimateValueTokens(out.availableTools)
  const estimatedInputTokens = estimateValueTokens(encoded) + imageTokens + exchangesTokens +
    (input.model?.tools && input.model.contextWindow ? toolSchemaTokens : 0)
  const droppedHistory = (out.recent?.length ?? 0) < history.recent.length || (out.olderMessages?.length ?? 0) < history.olderMessages.length

  const softExceeded =
    estimatedInputTokens >= budget.softThresholdTokens ||
    (useCharBudget && estimatedChars >= budget.softThresholdChars)
  const hardExceeded =
    droppedHistory ||
    estimatedInputTokens >= budget.hardThresholdTokens ||
    (useCharBudget && estimatedChars >= budget.hardThresholdChars)

  const layers = {
    L0_rules: { tokens: estimateValueTokens(out.persona) + toolSchemaTokens, items: out.availableTools.length },
    L1_current: { tokens: estimateValueTokens(out.currentUserRequest) + estimateValueTokens(out.activeGoals ?? []) + estimateValueTokens(out.goalHandoff ?? null), items: 1 + (out.activeGoals?.length ?? 0) },
    L2_recent: { tokens: estimateValueTokens(out.recent ?? []) + estimateValueTokens(out.toolResults ?? []) + exchangesTokens, items: (out.recent?.length ?? 0) + (out.toolResults?.length ?? 0) },
    L3_summaries: { tokens: estimateValueTokens(out.previousSummary ?? '') + estimateValueTokens(out.segments ?? []), items: (out.segments?.length ?? 0) + (out.previousSummary ? 1 : 0) },
    L4_recalled: { tokens: estimateValueTokens(out.recalledHistory ?? []) + estimateValueTokens(out.olderMessages ?? []), items: (out.recalledHistory?.length ?? 0) + (out.olderMessages?.length ?? 0) },
    L5_home: { tokens: estimateValueTokens(out.memory ?? []) + estimateValueTokens(out.project ?? null) + estimateValueTokens(out.explicitMaterials ?? []) + imageTokens, items: (out.memory?.length ?? 0) + (out.explicitMaterials?.length ?? 0) }
  }

  const usedRecalledIds = new Set((out.recalledHistory ?? []).map((r: any) => r.id))
  const finalRecalled = recalled.filter(r => usedRecalledIds.has(r.id))

  // Persist observability snapshot in context_runs (best-effort inside/outside tx)
  try {
    const existingRun = one(input.db, 'SELECT lastCompactionStatus, lastCompactionAt, lastCompactionError FROM context_runs WHERE threadId=?', input.thread.id)
    const budgetSnapshot = {
      ...budget,
      estimatedInputTokens,
      estimatedChars,
      imageTokens,
      toolSchemaTokens,
      reportedUsage: input.lastReportedUsage ?? null,
      metricKind: input.lastReportedUsage?.reported ? 'reported' : 'estimated',
      softExceeded,
      hardExceeded
    }
    const layersSnapshot = {
      layers,
      recentCount: out.recent?.length ?? 0,
      olderCount: out.olderMessages?.length ?? 0,
      segmentIds: (out.segments ?? []).map((s: any) => s.segmentId),
      recalledSources: finalRecalled.map(r => ({
        id: r.id,
        kind: r.kind,
        threadId: r.threadId,
        threadTitle: r.threadTitle,
        createdAt: r.createdAt,
        excerpt: r.excerpt,
        channels: r.channels,
        sourceMessageIds: r.sourceMessageIds,
        score: r.score
      })),
      memorySources: (out.memory ?? []).map((m: any) => ({
        id: m.id,
        type: m.type,
        revision: m.revision,
        projectId: m.projectId ?? null,
        excerpt: String(m.body ?? '').slice(0, 160)
      }))
    }
    input.db.prepare(`
      INSERT INTO context_runs(threadId, modelId, budgetJson, layersJson, lastCompactionStatus, lastCompactionAt, lastCompactionError, updatedAt)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(threadId) DO UPDATE SET
        modelId=excluded.modelId,
        budgetJson=excluded.budgetJson,
        layersJson=excluded.layersJson,
        updatedAt=excluded.updatedAt
    `).run(
      input.thread.id,
      input.modelId,
      JSON.stringify(budgetSnapshot),
      JSON.stringify(layersSnapshot),
      existingRun?.lastCompactionStatus ?? null,
      existingRun?.lastCompactionAt ?? null,
      existingRun?.lastCompactionError ?? null,
      now()
    )
  } catch {
    // Observability persistence must never break chat generation
  }

const CACHE_PREFIX_KEY_ORDER = [
  'persona',
  'authoritativeSpecs',
  'availableTools',
  'fileRoots',
  'skills',
  'instances',
  'project',
  'previousSummary',
  'segments',
  'recent',
  'memory',
  'tasks',
  'activeGoals',
  'recalledExperiences',
  'recalledHistory',
  'olderMessages',
  'budgetPausedJobs',
  'goalHandoff',
  'recentWeb',
  'explicitMaterials',
  'sharedMaterialIds',
  'attachments',
  'toolResults',
  'toolBudget',
  'currentEvent',
  'currentUserRequest'
] as const

function orderPayloadForPromptCache(raw: Record<string, any>): Record<string, any> {
  const ordered: Record<string, any> = {}
  for (const key of CACHE_PREFIX_KEY_ORDER) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) ordered[key] = raw[key]
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(ordered, key) && raw[key] !== undefined) ordered[key] = raw[key]
  }
  return ordered
}

  return {
    payload: orderPayloadForPromptCache(out),
    budget,
    estimatedInputTokens,
    estimatedChars,
    imageTokens,
    toolSchemaTokens,
    softExceeded,
    hardExceeded,
    summaryThrough: out.olderMessages?.at(-1)?.id ?? history.through,
    recentCount: out.recent?.length ?? 0,
    olderCount: out.olderMessages?.length ?? 0,
    segmentIds: (out.segments ?? []).map((s: any) => s.segmentId),
    recalled: finalRecalled,
    layers,
    compactionEligible: history.compactionEligible,
    rollupEligible: history.rollupEligible
  }
}

export function recordReportedUsage(db: DatabaseSync, threadId: string, usage: NormalizedUsage) {
  if (!usage.reported) return
  const row = one(db, 'SELECT budgetJson FROM context_runs WHERE threadId=?', threadId)
  if (!row) return
  try {
    const parsed = JSON.parse(String(row.budgetJson))
    parsed.reportedUsage = usage
    parsed.metricKind = 'reported'
    db.prepare('UPDATE context_runs SET budgetJson=?, updatedAt=? WHERE threadId=?').run(JSON.stringify(parsed), now(), threadId)
  } catch {}
}
