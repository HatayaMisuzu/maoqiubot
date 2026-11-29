import type { DatabaseSync } from 'node:sqlite'
import { fail, now, one } from '../db/index.ts'
import type { ModelConfig } from '../chat/model-settings.ts'
import type { ChatAttachment, ChatToolDefinition, ToolExchange } from '../chat/provider.ts'
import type { PluginHost } from '../plugins/host.ts'
import { computeBudget, estimateImageTokens, estimateValueTokens, type BudgetCalculation, type NormalizedUsage } from './budget.ts'
import { contextSettings } from './settings.ts'
import { listActiveSegments, type ContextSegmentRecord } from './segments.ts'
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
  availableTools: ChatToolDefinition[]
  toolBudget: { used: number; softLimit: number; hardLimit: number }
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
  fileRoots?: any
  budgetPausedJobs?: any[]
  goalHandoff?: any
  resetSequence: number
  resetVersion: number
  plugins?: PluginHost
  lastReportedUsage?: NormalizedUsage | null
  signal?: AbortSignal
  skipAutoRecall?: boolean
  fallbackInputChars?: number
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
  compactionEligible: { fromMessageId: string; throughMessageId: string; count: number } | null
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
  budgetChars: number,
  settings: ReturnType<typeof contextSettings>,
  sharing: ContextBuildInput['sharing']
) {
  const viewer = {
    includeAttachments: sharing.mayShareAttachments,
    includePersonal: sharing.maySharePersonal,
    includeProject: sharing.mayShareProject
  }
  const activeSegments = listActiveSegments(db, threadId, resetVersion, resetSequence, viewer, 24)
  const latestSegmentRowid = activeSegments.at(-1)?.throughRowid ?? 0

  const legacySummary = sharing.mayShareAttachments
    ? one(db, `SELECT s.body, m.rowid AS through FROM thread_summaries s
        JOIN messages m ON m.id=s.throughMessageId WHERE s.threadId=?`, threadId)
    : null
  const legacyThrough = Number(legacySummary?.through ?? 0)
  const cutoff = Math.max(latestSegmentRowid, legacyThrough, resetSequence)

  // Reserve 2 messages per turn for minRecentTurns..maxRecentTurns
  const targetRecentMessages = Math.max(
    settings.minRecentTurns * 2,
    Math.min(settings.maxRecentTurns * 2, Math.max(8, Math.min(64, Math.floor(budgetChars / 750))))
  )
  const historyLimit = Math.max(16, Math.min(160, Math.floor(budgetChars / 350)))
  const textLimit = Math.max(1200, Math.min(10000, Math.floor(budgetChars / 6)))

  const latest = db.prepare(`
    SELECT m.id, m.role, m.text, m.createdAt, m.rowid AS sequence,
           COALESCE(parent.rowid, m.rowid) AS anchor,
           json_extract(m.data,'$.communication.sender') AS sender
    FROM messages m
    LEFT JOIN messages parent ON parent.id=json_extract(m.data,'$.replyTo') AND parent.threadId=m.threadId
    WHERE m.threadId=? AND m.kind IN ('message','task_update')
      AND m.rowid>? AND COALESCE(parent.rowid, m.rowid)>?
      AND COALESCE(parent.kind,'')<>'deleted_message'
      AND (? OR (COALESCE(json_array_length(m.refs),0)=0 AND COALESCE(json_array_length(m.data,'$.attachmentIds'),0)=0
        AND COALESCE(json_array_length(parent.refs),0)=0 AND COALESCE(json_array_length(parent.data,'$.attachmentIds'),0)=0))
      AND COALESCE(parent.rowid, m.rowid)<?
    ORDER BY m.rowid DESC LIMIT ?
  `).all(threadId, cutoff, resetSequence, Number(sharing.mayShareAttachments), currentSequence, targetRecentMessages).reverse() as any[]

  const boundary = latest.length ? Math.min(currentSequence, ...latest.map(m => Number(m.sequence))) : currentSequence

  const older = db.prepare(`
    SELECT m.id, m.role, m.text, m.createdAt, m.rowid AS sequence,
           json_extract(m.data,'$.communication.sender') AS sender
    FROM messages m
    LEFT JOIN messages parent ON parent.id=json_extract(m.data,'$.replyTo') AND parent.threadId=m.threadId
    WHERE m.threadId=? AND m.kind IN ('message','task_update')
      AND m.rowid>? AND COALESCE(parent.rowid, m.rowid)>?
      AND COALESCE(parent.kind,'')<>'deleted_message'
      AND (? OR (COALESCE(json_array_length(m.refs),0)=0 AND COALESCE(json_array_length(m.data,'$.attachmentIds'),0)=0
        AND COALESCE(json_array_length(parent.refs),0)=0 AND COALESCE(json_array_length(parent.data,'$.attachmentIds'),0)=0))
      AND m.rowid<? AND COALESCE(parent.rowid, m.rowid)<?
    ORDER BY m.rowid ASC LIMIT ?
  `).all(threadId, cutoff, resetSequence, Number(sharing.mayShareAttachments), boundary, currentSequence, historyLimit) as any[]

  const formatEntry = (m: any) => {
    const text = String(m.text ?? '')
    return {
      id: String(m.id),
      role: String(m.role),
      sender: m.sender ? JSON.parse(String(m.sender)) : undefined,
      text: text.length > textLimit ? text.slice(0, textLimit) + '…[历史消息节选]' : text
    }
  }

  const update = older.length >= (legacySummary || activeSegments.length ? 12 : 4) ? older : []
  const compactionEligible = older.length >= 4
    ? { fromMessageId: String(older[0].id), throughMessageId: String(older.at(-1)!.id), count: older.length }
    : null

  return {
    activeSegments,
    previousSummary: legacySummary && legacyThrough > resetSequence ? String(legacySummary.body) : '',
    recent: latest.map(formatEntry),
    olderMessages: older.map(formatEntry),
    through: update.at(-1)?.id ? String(update.at(-1)!.id) : undefined,
    recentStartRowid: boundary,
    compactionEligible
  }
}

export async function buildContext(input: ContextBuildInput): Promise<ContextBuildOutput> {
  const settings = contextSettings(input.dir)
  const budget = computeBudget(input.model ?? null, settings, input.fallbackInputChars ?? 50000)
  const charLimit = budget.availableInputChars
  const tokenLimit = budget.availableInputTokens
  const imageTokens = estimateImageTokens(input.rawAttachments, Boolean(input.model ? input.model.vision && input.sharing.mayShareAttachments : true))
  const toolSchemaTokens = estimateValueTokens(input.availableTools)
  const exchangesTokens = estimateValueTokens(input.exchanges ?? [])

  const history = input.sharing.mayShareHistory
    ? loadHistorySlice(
        input.db, String(input.thread.id), input.current.sequence,
        input.resetSequence, input.resetVersion, charLimit, settings, input.sharing
      )
    : {
        activeSegments: [] as ContextSegmentRecord[],
        previousSummary: '',
        recent: [] as any[],
        olderMessages: [] as any[],
        through: undefined,
        recentStartRowid: input.current.sequence,
        compactionEligible: null
      }

  const recentIds = new Set<string>([
    input.current.id,
    ...history.recent.map(m => m.id),
    ...history.olderMessages.map(m => m.id)
  ])

  // L4 dynamic recall (only when autoRecall enabled, history sharing permitted, and not skipped)
  let recalled: RetrievedItem[] = []
  if (settings.autoRecall && !input.skipAutoRecall && input.sharing.mayShareHistory && input.current.text.trim()) {
    const modelSharing = input.model
      ? {
          shareProject: input.sharing.mayShareProject,
          sharePersonal: input.sharing.maySharePersonal,
          shareAttachments: input.sharing.mayShareAttachments
        }
      : undefined
    const topicHint = history.activeSegments.at(-1)?.topic || history.recent.slice(-2).map(m => m.text.slice(0, 80)).join(' ')
    const recall = await runRetrievalPipeline({
      db: input.db,
      dir: input.dir,
      thread: input.thread,
      query: input.current.text,
      topicHint,
      model: modelSharing,
      includePersonalInProject: input.sharing.personalInProject,
      excludeMessageIds: recentIds,
      excludeBeforeRowid: history.recentStartRowid,
      plugins: input.plugins,
      signal: input.signal
    })
    // Deduplicate against already injected memories and active segments
    const memoryIds = new Set((input.memory ?? []).map((m: any) => String(m.id)))
    const segmentIdSet = new Set(history.activeSegments.map(s => s.segmentId))
    recalled = recall.items.filter(item => {
      if (item.kind === 'memory' && memoryIds.has(item.id)) return false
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
  if (fixedChars > charLimit || fixedTokens > tokenLimit) {
    fail('当前请求已超过模型可用的上下文预算，请缩短消息或调整设置')
  }

  // Fit persona (L0) with bounded room
  const remainingPersonaChars = Math.max(0, charLimit - JSON.stringify(out).length)
  out.persona = input.persona.slice(0, Math.min(input.persona.length, Math.floor(remainingPersonaChars / 2)))
  while ((JSON.stringify(out).length > charLimit || estimateValueTokens(out) + imageTokens > tokenLimit) && out.persona.length) {
    out.persona = out.persona.slice(0, Math.floor(out.persona.length / 2))
  }

  const fits = (candidate: Record<string, any>) => {
    const encoded = JSON.stringify(candidate)
    if (encoded.length > charLimit) return false
    const totalTok = estimateValueTokens(encoded) + imageTokens + exchangesTokens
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

  // L0/L1 tools (bounded to <=45% of input budget so tool schemas never starve recent turns & segments)
  if (input.availableTools.length) {
    const toolsCharCap = Math.floor(charLimit * 0.45)
    const toolsTokCap = Math.floor(tokenLimit * 0.45)
    let kept = input.availableTools
    while (kept.length > 0) {
      const enc = JSON.stringify(kept)
      if (enc.length <= toolsCharCap && estimateValueTokens(enc) <= toolsTokCap) break
      kept = kept.slice(0, Math.max(0, Math.floor(kept.length * 0.75)))
    }
    add('availableTools', kept)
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
  add('memory', input.memory)
  add('project', input.project)
  add('explicitMaterials', input.explicitMaterials)
  add('sharedMaterialIds', input.sharedMaterialIds)
  add('attachments', input.attachments)
  add('skills', input.skills)
  add('tasks', input.tasks)
  add('budgetPausedJobs', input.budgetPausedJobs)
  add('instances', input.instances)
  add('fileRoots', input.fileRoots)

  // L3: Rolling summary (backward compatibility) + structured archived segments
  const compactSegments = history.activeSegments.map(s => ({
    segmentId: s.segmentId,
    fromMessageId: s.fromMessageId,
    throughMessageId: s.throughMessageId,
    topic: s.topic,
    brief: s.brief,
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
  const estimatedInputTokens = estimateValueTokens(encoded) + imageTokens + exchangesTokens
  const droppedHistory = (out.recent?.length ?? 0) < history.recent.length || (out.olderMessages?.length ?? 0) < history.olderMessages.length

  const softExceeded =
    estimatedInputTokens >= budget.softThresholdTokens ||
    estimatedChars >= budget.softThresholdChars
  const hardExceeded =
    droppedHistory ||
    estimatedInputTokens >= budget.hardThresholdTokens ||
    estimatedChars >= budget.hardThresholdChars

  const layers = {
    L0_rules: { tokens: estimateValueTokens(out.persona) + toolSchemaTokens, items: input.availableTools.length },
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

  return {
    payload: out,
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
    compactionEligible: history.compactionEligible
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
