import type { DatabaseSync } from 'node:sqlite'
import { assertUnmanagedBackgroundModel, hubBackgroundBinding, assertHubBackgroundBinding, beginHubBackgroundWork, finishHubBackgroundCall } from '../workbench/model-hub.ts'
import { assertIndependentRoleModel, readRole } from '../workbench/roles.ts'
import { changed, fail, now, one, transaction } from '../db/primitives.ts'
import { getThread, message } from '../tasks/index.ts'
import { assertSubbotScopeAllowed, isInternalBotInstance, resolveSubbotModel } from '../subbots/index.ts'
import { effectiveDataSharing } from '../chat/principal.ts'
import { contextReset } from '../chat/context-boundary.ts'
import { agedSubbotWork, claimSubbotExecution } from '../chat/subbot-execution.ts'
import { subbotManagementPolicy } from '../subbots/index.ts'
import { modelSettings, selectedModel, type ModelConfig } from '../chat/model-settings.ts'
import { compatibleProvider } from '../chat/compatible.ts'
import { codexChat, type ChatProvider } from '../chat/provider.ts'
import { chatPolicy } from '../chat/policy.ts'
import type { PluginHost } from '../plugins/host.ts'
import { contextSettings } from './settings.ts'
import { computeBudget, normalizeUsage } from './budget.ts'
import { groupMessagesIntoTurns, selectDynamicRecentTurns } from './builder.ts'
import { latestActiveSegmentRowid, listActiveSegments, localMessageScope, saveSegment, shareScopeFor, validateSegmentPayload, type ContextSegmentRecord, type SegmentPayload } from './segments.ts'
import { projectInactive } from '../home/lifecycle.ts'
import { indexSegment } from './index-store.ts'

const compactionPrompt = '你是小毛球的上下文压缩助手。请将以下连续、完整的历史消息整理为一个严格合法的 JSON 对象（不要包含 Markdown 代码块或额外解释，不调用任何工具，不发出动作）。要求：1. 必须区分用户明确表达(user_explicit)、已确定决策(decision)、约束条件(constraint)、重要事实(important_fact)、工具真实回执(tool_receipt)、工作 Bot 自述(work_bot_report)、模型推断(model_inference)、未决问题(unresolved)。2. 模型推断绝不能升级为用户指令或约束。3. 每个 items 条目必须标注来自输入消息列表的真实 sourceMessageIds。4. 绝不记录密钥、令牌、密码或未提供的凭据。5. 闲聊保留话题连续性与原话语境，不擅自将短期情绪永久化；工作会话突出目标、路径、版本、验收与待办。输出字段：topic, brief, userIntent, decisions[], constraints[], importantFacts[], unresolvedQuestions[], taskRefs[], recentState, items[{kind, text, sourceMessageIds[], observedAt}]。'

const rollupPrompt = '你是小毛球的上下文压缩助手（历史摘要分层合并）。请将以下多条按时间先后排列的历史分段摘要合并为一条更精炼的高层级结构化 JSON 摘要（不要包含 Markdown 代码块或额外解释，不调用任何工具）。要求：1. 完整保留尚有效的决策(decisions)、约束(constraints)、关键事实(importantFacts)、未决问题(unresolvedQuestions)与任务引用(taskRefs)，用新状态覆盖已过时状态但绝不编造新结论。2. 模型推断(model_inference)绝不能升级为用户指令或约束。3. 每个 items 条目必须保留来自原分段或输入消息的真实 sourceMessageIds。4. 绝不记录密钥、令牌或凭据。输出字段：topic, brief, userIntent, decisions[], constraints[], importantFacts[], unresolvedQuestions[], taskRefs[], recentState, items[{kind, text, sourceMessageIds[], observedAt}]。'

// Bind summaries to the actual batch and speaker. Model-provided identifiers
// can never turn a work report into an approval or a verified tool receipt.
function bindSources(payload: SegmentPayload, rows: any[]) {
  const messages = new Map(rows.map(row=>[String(row.id),row]))
  payload.taskRefs = [...new Set(rows.flatMap(row=>row.taskId?[String(row.taskId)]:[]))]
  for(const item of payload.items) {
    const sources = item.sourceMessageIds.map(id=>messages.get(id))
    if(!sources.length || sources.some(s=>!s)) {
      item.kind='model_inference'
      item.sourceMessageIds=[]
      continue
    }
    if((['user_explicit','constraint','decision'].includes(item.kind) && !sources.some(s=>s.role==='user' && s.sender==='user')) ||
        (item.kind==='tool_receipt' && !sources.some(s=>s.kind==='tool' && s.sender==='tool'))) item.kind='model_inference'
    item.observedAt=sources.at(-1).createdAt
  }
}

function getResetInfo(db: DatabaseSync, threadId: string) {
  return one(db, `
    SELECT m.rowid AS sequence, r.version
    FROM thread_context_resets r
    JOIN messages m ON m.id=r.throughMessageId
    WHERE r.threadId=?
  `, threadId) ?? { sequence: 0, version: 0 }
}

function activeChatModel(db: DatabaseSync, dir: string, thread: any, plugins?: PluginHost) {
  const subbot = thread.instanceId === 'main' ? null
    : assertSubbotScopeAllowed(db, String(thread.instanceId), thread.projectId ?? null, false)
  const botModel = subbot ? resolveSubbotModel(dir, subbot, plugins) : null
  const activeId = botModel?.effectiveModelId ?? modelSettings(dir).activeId
  const config = botModel ? botModel.config : activeId.startsWith('plugin:') ? null : selectedModel(dir, activeId)
  return { activeId, config, subbot, available: botModel?.available ?? true }
}

function resolveCompactionProvider(
  db: DatabaseSync,
  dir: string,
  thread: any,
  providerOverride?: ChatProvider,
  plugins?: PluginHost,
  automatic = true,
  pinnedHub?: ReturnType<typeof hubBackgroundBinding> | null
) {
  const settings = contextSettings(dir)
  const chat = activeChatModel(db, dir, thread, plugins)
  const role = chat.subbot && readRole(db, String(thread.instanceId), thread.projectId ?? null)
  if (role) assertIndependentRoleModel(dir, chat.subbot?.modelId ?? null, thread.projectId ?? null)
  const chosenId = role ? chat.activeId : settings.compactionModelId || chat.activeId
  const explicitManualModel = !automatic && Boolean(settings.compactionModelId || chat.subbot?.modelMode === 'explicit')
  const manualPluginSummarizer = !automatic && !chat.subbot && settings.summarizerId && plugins?.summarizer?.(settings.summarizerId)
  let hub = pinnedHub ?? null
  if (pinnedHub === undefined && !providerOverride) {
    try {
      hub = hubBackgroundBinding(db, dir, plugins, { projectId: thread.projectId ?? null,
        ...((settings.compactionModelId || (!automatic && chat.subbot && chat.activeId !== modelSettings(dir).activeId))
          ? { modelId: settings.compactionModelId || chat.activeId } : {}), taskType: 'compaction' })
    } catch (error) {
      // Automatic compaction is ordinary background maintenance. It must wait
      // for a separately authorized resource instead of silently spending the
      // foreground model. Manual selection remains available for an explicitly
      // configured, non-Hub model.
      if (automatic || !explicitManualModel && !manualPluginSummarizer) throw error
    }
  }
  const effectiveId = hub?.modelRef ?? chosenId
  if (!hub && (explicitManualModel || chat.subbot)) assertUnmanagedBackgroundModel(db, thread.projectId ?? null, effectiveId)
  if (!providerOverride && (automatic && !hub || !hub && !chat.available || effectiveId.startsWith('plugin:') || chat.activeId.startsWith('plugin:')))
    fail('当前小毛球模型或压缩模型未具备已确认的历史共享能力', 403)
  const config = providerOverride ? null : selectedModel(dir, effectiveId)
  const sharing = effectiveDataSharing({
    provider: providerOverride ? 'fixture' : config ? 'configured' : 'codex',
    model: config?.model,
    permissions: chat.subbot?.permissions,
    round: providerOverride ? null : effectiveDataSharing({
      provider: chat.config ? 'configured' : 'codex',
      model: chat.config?.model,
      permissions: chat.subbot?.permissions
    })
  })
  if (!(thread.projectId ? sharing.shareProject : sharing.sharePersonal) ||
      (thread.instanceId === 'main' && thread.projectId && chatPolicy(dir).personalInProject && !sharing.sharePersonal))
    fail('所选压缩模型未获准访问当前会话范围的历史，已拒绝压缩', 403)

  const snapshot = JSON.stringify([chat, effectiveId, config, sharing, settings.summarizerId, plugins?.revision, automatic,
    hub?.signature ?? null])
  const mayUsePluginSummarizer = Boolean(!automatic && !chat.subbot && settings.summarizerId && sharing.shareAttachments)
  return {
    provider: providerOverride ?? (config ? compatibleProvider(config) : codexChat),
    modelId: providerOverride ? 'override' : effectiveId,
    model: config?.model ?? null,
    chatModel: chat.config?.model ?? null,
    mayShareAttachments: sharing.shareAttachments,
    maySharePersonal: sharing.sharePersonal,
    mayShareProject: sharing.shareProject,
    mayUsePluginSummarizer,
    hub,
    automatic,
    snapshot
  }
}

async function generateCompaction(resolved: ReturnType<typeof resolveCompactionProvider>, input: {
  db: DatabaseSync; dir: string; thread: any; plugins?: PluginHost; signal: AbortSignal;
  taskType: 'compaction' | 'compaction_rollup'; sourceId: string; prompt: string
}) {
  const reserve = () => resolved.hub ? beginHubBackgroundWork(input.db, input.dir, input.plugins, {
    projectId: input.thread.projectId ?? null, modelId: resolved.hub.modelRef,
    taskType: input.taskType, sourceId: input.sourceId, threadId: String(input.thread.id), signature: resolved.hub.signature
  }) : null
  let call = reserve()
  try {
    const output = await resolved.provider.generate(input.prompt, [], {
      plain: true, systemOverride: input.prompt.startsWith(rollupPrompt) ? rollupPrompt : compactionPrompt,
      tools: [], signal: input.signal, maxRetries: 0, beforeRetry(error) { finishHubBackgroundCall(input.db, call, null, error); call = reserve() }
    })
    finishHubBackgroundCall(input.db, call, normalizeUsage((output as { usage?: unknown })?.usage)?.totalTokens ?? null)
    return output
  } catch (error) {
    finishHubBackgroundCall(input.db, call, null, error)
    throw error
  }
}

async function withLiveCompaction<T>(input: {
  db: DatabaseSync; dir: string; thread: any; providerOverride?: ChatProvider; plugins?: PluginHost; signal?: AbortSignal;
  resolved: ReturnType<typeof resolveCompactionProvider>
}, snapshot: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { db, dir, thread, providerOverride, plugins, signal } = input
  const initialResetVersion = contextReset(db, String(thread.id)).version
  const abort = new AbortController()
  const current = () => {
    if (!db.isOpen) fail('工作台已关闭', 409)
    if (input.resolved.hub) assertHubBackgroundBinding(db, dir, plugins, { projectId: thread.projectId ?? null,
      routeId: input.resolved.hub.routeId, modelId: input.resolved.hub.modelRef,
      taskType: 'compaction', signature: input.resolved.hub.signature })
    if (resolveCompactionProvider(db, dir, thread, providerOverride, plugins, input.resolved.automatic, input.resolved.hub).snapshot !== snapshot)
      fail('压缩期间模型或资料授权已变化', 409)
    const live = one(db, 'SELECT projectId,state,contextRevision FROM threads WHERE id=?', thread.id)
    if (projectInactive(db,thread.projectId) || !live || live.projectId !== thread.projectId || !['active','archived'].includes(String(live.state)) ||
        Number(live.contextRevision ?? 0) !== Number(thread.contextRevision ?? 0) ||
        contextReset(db, String(thread.id)).version !== initialResetVersion)
      throw Object.assign(new Error('会话在压缩期间已变化，候选已丢弃'), { code: 'STALE_CONTEXT' })
  }
  const merged = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  merged.throwIfAborted()
  current()
  const timer = setInterval(() => {
    try { current() } catch (error) { abort.abort(error) }
  }, 150)
  try {
    const result = await run(merged)
    merged.throwIfAborted()
    current()
    return result
  } finally {
    clearInterval(timer)
  }
}

function selectCompactableBatch(
  db: DatabaseSync,
  threadId: string,
  chatModel: ModelConfig | null,
  resetSequence: number,
  resetVersion: number,
  settings: ReturnType<typeof contextSettings>,
  compactionModel: ModelConfig | null,
  includeAttachments: boolean,
  trigger: 'soft_threshold' | 'hard_threshold' | 'manual' | 'overflow_retry'
): { batch: any[]; hasMore: boolean; maxMessageChars: number } {
  const lastSegRowid = latestActiveSegmentRowid(db, threadId, resetVersion, resetSequence)
  const cutoff = Math.max(resetSequence, lastSegRowid)

  const rows = db.prepare(`
    SELECT m.id, m.rowid AS sequence, m.role, m.kind, m.text, m.createdAt, m.refs, m.data,
           COALESCE(m.taskId,parent.taskId,t.taskId) AS taskId, json_extract(m.data,'$.communication.sender.kind') AS sender,
           parent.kind AS parentKind, parent.rowid AS parentRowid, parent.refs AS parentRefs, parent.data AS parentData
    FROM messages m JOIN threads t ON t.id=m.threadId
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=m.threadId
    WHERE m.threadId=? AND m.kind IN ('message','task_update','tool')
      AND ${localMessageScope}
      AND m.rowid>? AND COALESCE(parent.rowid, m.rowid)>?
      AND COALESCE(parent.kind,'')<>'deleted_message'
      AND (? OR (m.role='user' AND COALESCE(json_array_length(m.refs),0)=0 AND COALESCE(json_array_length(m.data,'$.attachmentIds'),0)=0
        AND COALESCE(json_array_length(parent.refs),0)=0 AND COALESCE(json_array_length(parent.data,'$.attachmentIds'),0)=0))
    ORDER BY m.rowid ASC LIMIT 1200
  `).all(threadId, cutoff, resetSequence, Number(includeAttachments)) as any[]

  const conversational = rows.filter(r => r.kind === 'message' || r.kind === 'task_update')
  const turns = groupMessagesIntoTurns(conversational)
  if (turns.length <= 2) return { batch: [], hasMore: false, maxMessageChars: 8000 }

  const chatBudget = computeBudget(chatModel, settings)
  const compBudget = computeBudget(compactionModel ?? chatModel, settings)
  const batchTokenBudget = Math.max(1200, Math.min(48000, Math.floor(compBudget.availableInputTokens * 0.45)))
  const maxMessageChars = Math.max(2400, Math.min(32000, Math.floor(batchTokenBudget * 1.4)))

  const targetRecentTokens = Math.max(512, Math.floor(chatBudget.availableInputTokens * (trigger === 'overflow_retry' ? 0.32 : 0.62)))
  const hardCeilingTokens = Math.max(768, Math.floor(chatBudget.availableInputTokens * (trigger === 'overflow_retry' ? 0.55 : 0.85)))

  let minTurns = settings.minRecentTurns
  let maxTurns = settings.maxRecentTurns
  if (trigger === 'overflow_retry') {
    minTurns = Math.max(2, Math.min(minTurns, Math.floor(turns.length / 2)))
    maxTurns = Math.max(minTurns, Math.floor(maxTurns / 2))
  }

  let { olderTurns } = selectDynamicRecentTurns(turns, {
    minRecentTurns: minTurns,
    maxRecentTurns: maxTurns,
    targetRecentTokens,
    hardCeilingTokens
  })

  // For manual /compact or overflow_retry, allow compacting even when turn count is below default 20-turn keep window.
  if (!olderTurns.length && (trigger === 'manual' || trigger === 'overflow_retry')) {
    const fallbackKeep = trigger === 'overflow_retry'
      ? Math.max(1, Math.min(2, turns.length - 1))
      : Math.max(2, Math.min(Math.floor(settings.minRecentTurns / 2), Math.max(2, turns.length - 2)))
    if (turns.length > fallbackKeep) {
      olderTurns = turns.slice(0, turns.length - fallbackKeep)
    }
  }
  if (!olderTurns.length) return { batch: [], hasMore: false, maxMessageChars }
  const olderMsgCount = olderTurns.reduce((sum, t) => sum + t.messages.length, 0)
  const olderTotalTokens = olderTurns.reduce((sum, t) => sum + t.tokens, 0)
  const minMessagesForSegment = (trigger === 'manual' || trigger === 'overflow_retry') ? 2 : 4
  if (olderMsgCount < minMessagesForSegment && olderTotalTokens < Math.min(1200, Math.floor(batchTokenBudget * 0.4))) {
    return { batch: [], hasMore: false, maxMessageChars }
  }

  // Pack older turns by dynamic token budget so segments never split mid-turn or exceed model limits.
  const selectedTurns: typeof olderTurns = []
  let batchTokens = 0
  for (const turn of olderTurns) {
    if (selectedTurns.length > 0 && batchTokens + turn.tokens > batchTokenBudget) break
    selectedTurns.push(turn)
    batchTokens += turn.tokens
  }
  const hasMore = selectedTurns.length < olderTurns.length
  const selectedConversational = selectedTurns.flatMap(t => t.messages)
  const minSeq = Number(selectedConversational[0].sequence)
  const maxSeq = Number(selectedConversational.at(-1)!.sequence)
  // Include tool receipts anchored within the selected message range so facts/receipts are preserved.
  const batch = rows.filter(r => Number(r.sequence) >= minSeq && Number(r.sequence) <= maxSeq)
  return { batch, hasMore, maxMessageChars }
}

function selectRollupCandidates(
  segments: ContextSegmentRecord[],
  availableInputTokens: number,
  batchTokenBudget: number,
  force: boolean
): ContextSegmentRecord[] {
  const keepTail = force ? 1 : 2
  if (segments.length <= keepTail + 1) return []
  const totalSegTokens = segments.reduce((sum, s) => sum + s.tokenEstimate, 0)
  const tokenTrigger = totalSegTokens >= Math.max(3000, Math.floor(availableInputTokens * 0.18))
  const countTrigger = segments.length >= 6
  if (!force && !tokenTrigger && !countTrigger) return []

  const head = segments.slice(0, segments.length - keepTail)
  const minGroup = force ? 2 : 3
  // Find earliest contiguous run of segments with identical shareScope so permission isolation is never weakened.
  for (let start = 0; start < head.length; start++) {
    const scope = head[start].shareScope
    const group: ContextSegmentRecord[] = []
    let usedTokens = 0
    for (let i = start; i < head.length && group.length < 8; i++) {
      if (head[i].shareScope !== scope) break
      const tok = Math.max(120, head[i].tokenEstimate)
      if (group.length >= minGroup && usedTokens + tok > batchTokenBudget) break
      group.push(head[i])
      usedTokens += tok
    }
    if (group.length >= minGroup) return group
  }
  return []
}

async function rollupSegmentsOnce(params: {
  db: DatabaseSync
  dir: string
  thread: any
  startRevision: number
  startResetVersion: number
  startResetSeq: number
  resolved: ReturnType<typeof resolveCompactionProvider>
  settings: ReturnType<typeof contextSettings>
  force: boolean
  plugins?: PluginHost
  providerOverride?: ChatProvider
  signal?: AbortSignal
}): Promise<{ status: 'done' | 'skipped' | 'stale' | 'failed'; segment?: ContextSegmentRecord; error?: string }> {
  const { db, dir, thread, startRevision, startResetVersion, startResetSeq, resolved, settings, force, plugins, signal } = params
  const threadId = String(thread.id)
  const activeSegments = listActiveSegments(db, threadId, startResetVersion, startResetSeq, {
    includeAttachments: resolved.mayShareAttachments, includePersonal: resolved.maySharePersonal, includeProject: resolved.mayShareProject
  }, 200)
  const chatBudget = computeBudget(resolved.chatModel, settings)
  const compBudget = computeBudget(resolved.model ?? resolved.chatModel, settings)
  const batchTokenBudget = Math.max(1500, Math.min(48000, Math.floor(compBudget.availableInputTokens * 0.45)))
  const candidates = selectRollupCandidates(activeSegments, chatBudget.availableInputTokens, batchTokenBudget, force)
  if (!candidates.length) return { status: 'skipped' }

  const first = candidates[0]
  const last = candidates[candidates.length - 1]
  // Collect all valid original message IDs within the rolled-up span for strict provenance verification.
  const spanRows = db.prepare(`
    SELECT m.id, m.role, m.kind, m.createdAt, COALESCE(m.taskId,parent.taskId,t.taskId) AS taskId,
      json_extract(m.data,'$.communication.sender.kind') AS sender FROM messages m JOIN threads t ON t.id=m.threadId
    LEFT JOIN messages parent ON parent.id=COALESCE(json_extract(m.data,'$.replyTo'),json_extract(m.data,'$.communication.replyTo')) AND parent.threadId=m.threadId
    WHERE m.threadId=? AND m.rowid BETWEEN ? AND ? AND m.kind IN ('message','task_update','tool') AND ${localMessageScope}
  `).all(threadId, first.fromRowid, last.throughRowid) as { id: string }[]
  const allowedIds = new Set<string>(spanRows.map(r => String(r.id)))

  const serializedForPrompt = candidates.map(seg => ({
    segmentId: seg.segmentId,
    level: seg.level,
    fromMessageId: seg.fromMessageId,
    throughMessageId: seg.throughMessageId,
    createdAt: seg.createdAt,
    topic: seg.topic,
    brief: seg.brief,
    userIntent: seg.userIntent,
    decisions: seg.decisions,
    constraints: seg.constraints,
    importantFacts: seg.importantFacts,
    unresolvedQuestions: seg.unresolvedQuestions,
    taskRefs: seg.taskRefs,
    recentState: seg.recentState,
    items: seg.items
  }))
  const compatMessages = candidates.map(seg => ({
    id: seg.fromMessageId,
    throughMessageId: seg.throughMessageId,
    role: 'summary',
    kind: 'segment',
    createdAt: seg.createdAt,
    text: `[L${seg.level} 分段摘要] ${seg.topic}\n${seg.brief}` +
      (seg.decisions.length ? `\n决策：${seg.decisions.join('；')}` : '') +
      (seg.constraints.length ? `\n约束：${seg.constraints.join('；')}` : '') +
      (seg.importantFacts.length ? `\n事实：${seg.importantFacts.join('；')}` : '')
  }))

  try {
    signal?.throwIfAborted()
    const pluginSummarizer = resolved.mayUsePluginSummarizer && settings.summarizerId ? plugins?.summarizer?.(settings.summarizerId) : undefined
    let rawOutput: unknown
    if (pluginSummarizer) {
      rawOutput = await withLiveCompaction({ db, dir, thread, providerOverride: params.providerOverride, plugins, signal, resolved }, resolved.snapshot, liveSignal => pluginSummarizer.summarize({
        threadId,
        projectId: thread.projectId ?? null,
        messages: compatMessages,
        signal: liveSignal
      }))
    } else {
      const payload = JSON.stringify({
        mode: 'hierarchical_rollup',
        threadId,
        projectId: thread.projectId ?? null,
        title: thread.title,
        segmentCount: serializedForPrompt.length,
        segments: serializedForPrompt,
        messages: compatMessages
      })
      rawOutput = await withLiveCompaction({ db, dir, thread, providerOverride: params.providerOverride, plugins, signal, resolved }, resolved.snapshot, liveSignal =>
        generateCompaction(resolved, { db, dir, thread, plugins, signal: liveSignal, taskType: 'compaction_rollup',
          sourceId: `compaction-rollup:${threadId}:${first.segmentId}:${last.segmentId}`, prompt: rollupPrompt + '\n' + payload }))
    }
    signal?.throwIfAborted()
    const parsed = parseCompactionOutput(rawOutput)
    const validated = validateSegmentPayload(parsed, allowedIds, last.createdAt)
    validated.userIntent ||= [...candidates].reverse().find(c=>c.userIntent)?.userIntent ?? ''
    if(!validated.items.length) validated.items = candidates.flatMap(c=>c.items)
      .filter(i=>['user_explicit','constraint','decision','unresolved'].includes(i.kind)).slice(-12)
    bindSources(validated,spanRows)
    const nextLevel = Math.max(...candidates.map(c => c.level)) + 1
    validated.level = nextLevel
    validated.mergedSegmentIds = candidates.map(c => c.segmentId)

    return transaction(db, (): { status: 'done' | 'stale'; segment?: ContextSegmentRecord } => {
      const liveThread = one(db, 'SELECT state, contextRevision FROM threads WHERE id=?', threadId)
      const liveReset = getResetInfo(db, threadId)
      if (!liveThread || !['active', 'archived'].includes(String(liveThread.state)) ||
          Number(liveThread.contextRevision ?? 0) !== startRevision ||
          Number(liveReset.version ?? 0) !== startResetVersion) {
        return { status: 'stale' }
      }
      const stillActive = one(db, `
        SELECT count(*) AS n FROM context_segments
        WHERE threadId=? AND status='active' AND segmentId IN (${candidates.map(() => '?').join(',')})
      `, threadId, ...candidates.map(c => c.segmentId))
      if (Number(stillActive?.n ?? 0) < candidates.length) {
        return { status: 'stale' }
      }
      const segment = saveSegment(db, {
        threadId,
        projectId: thread.projectId ?? null,
        fromMessageId: first.fromMessageId,
        throughMessageId: last.throughMessageId,
        fromRowid: first.fromRowid,
        throughRowid: last.throughRowid,
        contextRevision: startRevision,
        resetVersion: startResetVersion,
        modelId: resolved.modelId,
        shareScope: shareScopeFor({
          includeAttachments: resolved.mayShareAttachments,
          includePersonal: resolved.maySharePersonal,
          includeProject: resolved.mayShareProject
        }),
        payload: validated
      })
      indexSegment(db, segment)
      changed(db, 'context', { threadId, action: 'rolled_up', segmentId: segment.segmentId, level: nextLevel })
      return { status: 'done', segment }
    })
  } catch (e) {
    if ((e as { code?: string }).code === 'STALE_CONTEXT') return { status: 'stale' }
    return { status: 'failed', error: (e as Error).message || '历史摘要分层合并失败' }
  }
}

function parseCompactionOutput(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (typeof obj.topic === 'string' && typeof obj.brief === 'string') return obj
    if (typeof obj.text === 'string') {
      const cleaned = obj.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      return JSON.parse(cleaned)
    }
    if (typeof obj.summary === 'string' && obj.summary.trim()) {
      const cleaned = obj.summary.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      try { return JSON.parse(cleaned) } catch { return { topic: '会话片段摘要', brief: obj.summary.trim(), items: [] } }
    }
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    return JSON.parse(cleaned)
  }
  fail('压缩模型未返回可解析的结构化摘要', 502)
}

export function queueCompaction(
  db: DatabaseSync,
  threadId: string,
  trigger: 'soft_threshold' | 'hard_threshold' | 'manual' | 'overflow_retry'
): { jobId: number; status: string } | null {
  const thread = getThread(db, threadId)
  if (projectInactive(db,thread.projectId) || !isInternalBotInstance(db, String(thread.instanceId)) || !['active', 'archived'].includes(String(thread.state))) return null
  const existing = one(db, "SELECT id, status FROM context_compaction_jobs WHERE threadId=? AND status IN ('queued','working') ORDER BY id DESC LIMIT 1", threadId)
  if (existing) return { jobId: Number(existing.id), status: String(existing.status) }
  const reset = getResetInfo(db, threadId)
  const at = now()
  const inserted = db.prepare(`
    INSERT INTO context_compaction_jobs(threadId, status, trigger, expectedContextRevision, expectedResetVersion, createdAt, updatedAt)
    VALUES(?, 'queued', ?, ?, ?, ?, ?)
  `).run(threadId, trigger, Number(thread.contextRevision ?? 0), Number(reset.version ?? 0), at, at)
  return { jobId: Number(inserted.lastInsertRowid), status: 'queued' }
}

function updateContextRunCompaction(db: DatabaseSync, threadId: string, status: string, error: string | null = null) {
  const existing = one(db, 'SELECT threadId FROM context_runs WHERE threadId=?', threadId)
  const at = now()
  if (existing) {
    db.prepare('UPDATE context_runs SET lastCompactionStatus=?, lastCompactionAt=?, lastCompactionError=?, updatedAt=? WHERE threadId=?')
      .run(status, at, error, at, threadId)
  } else {
    db.prepare(`
      INSERT INTO context_runs(threadId, modelId, budgetJson, layersJson, lastCompactionStatus, lastCompactionAt, lastCompactionError, updatedAt)
      VALUES(?, NULL, '{}', '{}', ?, ?, ?, ?)
    `).run(threadId, status, at, error, at)
  }
}

export async function runCompactionOnce(params: {
  db: DatabaseSync
  dir: string
  threadId: string
  trigger: 'soft_threshold' | 'hard_threshold' | 'manual' | 'overflow_retry'
  jobId?: number
  providerOverride?: ChatProvider
  plugins?: PluginHost
  signal?: AbortSignal
}): Promise<{ status: 'done' | 'skipped' | 'stale' | 'failed'; segment?: ContextSegmentRecord; rolledUp?: ContextSegmentRecord; batchesCompleted?: number; error?: string; reason?: string }> {
  const { db, dir, threadId, trigger, providerOverride, plugins, signal } = params
  const settings = contextSettings(dir)

  // Phase 1: Read snapshot outside any long write transaction
  const thread = getThread(db, threadId)
  if (projectInactive(db,thread.projectId) || !isInternalBotInstance(db, String(thread.instanceId)) || !['active', 'archived'].includes(String(thread.state))) {
    if(params.jobId) db.prepare("UPDATE context_compaction_jobs SET status='stale',updatedAt=? WHERE id=?").run(now(),params.jobId)
    return { status: 'skipped', reason: '会话不可压缩' }
  }
  const startRevision = Number(thread.contextRevision ?? 0)
  const reset = getResetInfo(db, threadId)
  const startResetVersion = Number(reset.version ?? 0)
  const startResetSeq = Number(reset.sequence ?? 0)

  let resolved: ReturnType<typeof resolveCompactionProvider>
  try {
    resolved = resolveCompactionProvider(db, dir, thread, providerOverride, plugins, trigger !== 'manual')
  } catch (e) {
    const err = (e as Error).message
    if (params.jobId) {
      db.prepare("UPDATE context_compaction_jobs SET status='failed', error=?, updatedAt=? WHERE id=?").run(err, now(), params.jobId)
    }
    updateContextRunCompaction(db, threadId, 'failed', err)
    return { status: 'failed', error: err }
  }

  const maxBatches = (trigger === 'hard_threshold' || trigger === 'overflow_retry') ? 3 : 1
  let lastSegment: ContextSegmentRecord | undefined
  let batchesCompleted = 0

  for (let pass = 0; pass < maxBatches; pass++) {
    const { batch, hasMore, maxMessageChars } = selectCompactableBatch(
      db, threadId, resolved.chatModel, startResetSeq, startResetVersion,
      settings, resolved.model, resolved.mayShareAttachments, trigger
    )
    if (!batch.length) break

    const fromMsg = batch[0]
    const throughMsg = batch[batch.length - 1]
    if (params.jobId) {
      db.prepare('UPDATE context_compaction_jobs SET fromMessageId=?, throughMessageId=?, updatedAt=? WHERE id=?')
        .run(fromMsg.id, throughMsg.id, now(), params.jobId)
    }

    const allowedIds = new Set<string>(batch.map(m => String(m.id)))
    const serializedMessages = batch.map(m => {
      const text = String(m.text ?? '')
      return {
        id: String(m.id),
        taskId: m.taskId ?? undefined,
        sender: m.sender ?? undefined,
        role: String(m.role),
        kind: String(m.kind),
        createdAt: String(m.createdAt),
        text: text.length > maxMessageChars ? text.slice(0, maxMessageChars) + '…[单条超长消息节选]' : text
      }
    })

    // Phase 2: Invoke summarizer / model WITHOUT holding SQLite write lock
    let rawOutput: unknown
    try {
      signal?.throwIfAborted()
      const pluginSummarizer = resolved.mayUsePluginSummarizer && settings.summarizerId ? plugins?.summarizer?.(settings.summarizerId) : undefined
      if (pluginSummarizer) {
        rawOutput = await withLiveCompaction({ db, dir, thread, providerOverride: params.providerOverride, plugins, signal, resolved }, resolved.snapshot, liveSignal => pluginSummarizer.summarize({
          threadId,
          projectId: thread.projectId ?? null,
          messages: serializedMessages,
          signal: liveSignal
        }))
      } else {
        const payload = JSON.stringify({
          threadId,
          projectId: thread.projectId ?? null,
          title: thread.title,
          messageCount: serializedMessages.length,
          messages: serializedMessages
        })
        rawOutput = await withLiveCompaction({ db, dir, thread, providerOverride, plugins, signal, resolved }, resolved.snapshot, liveSignal =>
          generateCompaction(resolved, { db, dir, thread, plugins, signal: liveSignal, taskType: 'compaction',
            sourceId: `compaction:${threadId}:${params.jobId ?? `${startRevision}:${pass}`}:${fromMsg.id}:${throughMsg.id}`,
            prompt: compactionPrompt + '\n' + payload }))
      }
      signal?.throwIfAborted()
      const parsed = parseCompactionOutput(rawOutput)
      const validated = validateSegmentPayload(parsed, allowedIds, String(throughMsg.createdAt))
      bindSources(validated,batch)
      validated.level = 1

      // Phase 3: Re-verify version, reset boundary, thread state, and source existence atomically before commit
      const committed = transaction(db, (): { status: 'done' | 'stale'; segment?: ContextSegmentRecord } => {
        const liveThread = one(db, 'SELECT state, contextRevision FROM threads WHERE id=?', threadId)
        const liveReset = getResetInfo(db, threadId)
        if (!liveThread || !['active', 'archived'].includes(String(liveThread.state)) ||
            Number(liveThread.contextRevision ?? 0) !== startRevision ||
            Number(liveReset.version ?? 0) !== startResetVersion) {
          if (params.jobId) {
            db.prepare("UPDATE context_compaction_jobs SET status='stale', error='会话在压缩期间已变化，候选已丢弃', updatedAt=? WHERE id=?")
              .run(now(), params.jobId)
          }
          updateContextRunCompaction(db, threadId, 'stale', '会话在压缩期间已变化，候选已丢弃')
          return { status: 'stale' }
        }
        // Verify boundary messages still exist and were not deleted
        const stillValid = one(db, `
          SELECT count(*) AS n FROM messages
          WHERE threadId=? AND id IN (?, ?) AND kind<>'deleted_message'
        `, threadId, fromMsg.id, throughMsg.id)
        const expectedCount = fromMsg.id === throughMsg.id ? 1 : 2
        if (Number(stillValid?.n ?? 0) < expectedCount) {
          if (params.jobId) {
            db.prepare("UPDATE context_compaction_jobs SET status='stale', error='来源消息已变更，候选已丢弃', updatedAt=? WHERE id=?")
              .run(now(), params.jobId)
          }
          updateContextRunCompaction(db, threadId, 'stale', '来源消息已变更，候选已丢弃')
          return { status: 'stale' }
        }

        const shareScope = shareScopeFor({
          includeAttachments: resolved.mayShareAttachments,
          includePersonal: resolved.maySharePersonal,
          includeProject: resolved.mayShareProject
        })
        const segment = saveSegment(db, {
          threadId,
          projectId: thread.projectId ?? null,
          fromMessageId: String(fromMsg.id),
          throughMessageId: String(throughMsg.id),
          fromRowid: Number(fromMsg.sequence),
          throughRowid: Number(throughMsg.sequence),
          contextRevision: startRevision,
          resetVersion: startResetVersion,
          modelId: resolved.modelId,
          shareScope,
          payload: validated
        })
        indexSegment(db, segment)
        if (params.jobId) {
          db.prepare("UPDATE context_compaction_jobs SET status='done', segmentId=?, error=NULL, updatedAt=? WHERE id=?")
            .run(segment.segmentId, now(), params.jobId)
        }
        updateContextRunCompaction(db, threadId, 'done', null)
        changed(db, 'context', { threadId, action: 'compacted', segmentId: segment.segmentId })
        return { status: 'done', segment }
      })
      if (committed.status === 'stale') return committed
      lastSegment = committed.segment
      batchesCompleted++
      if (!hasMore) break
    } catch (e) {
      if ((e as { code?: string }).code === 'STALE_CONTEXT') {
        if (params.jobId) db.prepare("UPDATE context_compaction_jobs SET status='stale', error=?, updatedAt=? WHERE id=?").run((e as Error).message, now(), params.jobId)
        updateContextRunCompaction(db, threadId, 'stale', (e as Error).message)
        return { status: 'stale' }
      }
      if (batchesCompleted > 0 && lastSegment) break
      const err = signal?.aborted ? '压缩任务已取消' : ((e as Error).message || '上下文压缩失败')
      if (db.isOpen) {
        if (params.jobId) {
          db.prepare('UPDATE context_compaction_jobs SET status=?, error=?, updatedAt=? WHERE id=?')
            .run(signal?.aborted ? 'cancelled' : 'failed', err, now(), params.jobId)
        }
        updateContextRunCompaction(db, threadId, signal?.aborted ? 'cancelled' : 'failed', err)
      }
      return { status: 'failed', error: err }
    }
  }

  // Phase 4: Hierarchical segment rollup when older leaf summaries accumulate (or when no raw batch was eligible).
  const forceRollup = batchesCompleted === 0 && (trigger === 'manual' || trigger === 'overflow_retry')
  const rollup = await rollupSegmentsOnce({
    db, dir, thread, startRevision, startResetVersion, startResetSeq,
    resolved, settings, force: forceRollup, plugins, providerOverride, signal
  })

  if (batchesCompleted > 0 && lastSegment) {
    return {
      status: 'done',
      segment: lastSegment,
      ...(rollup.status === 'done' && rollup.segment ? { rolledUp: rollup.segment } : {}),
      batchesCompleted
    }
  }

  if (rollup.status === 'done' && rollup.segment) {
    if (params.jobId) {
      db.prepare("UPDATE context_compaction_jobs SET status='done', segmentId=?, error=NULL, updatedAt=? WHERE id=?")
        .run(rollup.segment.segmentId, now(), params.jobId)
    }
    updateContextRunCompaction(db, threadId, 'done', null)
    return { status: 'done', segment: rollup.segment, rolledUp: rollup.segment, batchesCompleted: 0 }
  }
  if (rollup.status === 'stale') {
    if (params.jobId) {
      db.prepare("UPDATE context_compaction_jobs SET status='stale', error='会话在合并摘要期间已变化，候选已丢弃', updatedAt=? WHERE id=?")
        .run(now(), params.jobId)
    }
    updateContextRunCompaction(db, threadId, 'stale', '会话在合并摘要期间已变化，候选已丢弃')
    return { status: 'stale' }
  }
  if (rollup.status === 'failed' && forceRollup) {
    const err = rollup.error ?? '历史摘要合并失败'
    if (params.jobId) {
      db.prepare("UPDATE context_compaction_jobs SET status='failed', error=?, updatedAt=? WHERE id=?")
        .run(err, now(), params.jobId)
    }
    updateContextRunCompaction(db, threadId, 'failed', err)
    return { status: 'failed', error: err }
  }

  if (params.jobId) {
    db.prepare("UPDATE context_compaction_jobs SET status='done', updatedAt=? WHERE id=?").run(now(), params.jobId)
  }
  updateContextRunCompaction(db, threadId, 'skipped', null)
  return { status: 'skipped', reason: '当前没有足够的可压缩历史片段' }
}

export function compactionWorker(db: DatabaseSync, dir: string, providerOverride?: ChatProvider, plugins?: PluginHost) {
  let busy = false
  let activeAbort: AbortController | null = null

  // Recover any stale 'working' compaction jobs left over from crash/restart
  db.prepare("UPDATE context_compaction_jobs SET status='queued', updatedAt=? WHERE status='working'").run(now())

  async function tick() {
    if (busy || !db.isOpen) return
    const jobs = db.prepare(`SELECT j.*,t.instanceId FROM context_compaction_jobs j
      JOIN threads t ON t.id=j.threadId WHERE j.status='queued' ORDER BY j.id`).all()
    let release: (() => void) | null = null
    const job = jobs.find(row => {
      if (row.instanceId === 'main') return true
      if (agedSubbotWork(db).size) return
      release = claimSubbotExecution(db, String(row.instanceId), String(row.threadId), subbotManagementPolicy(dir).maxConcurrentSubbots)
      return release !== null
    })
    if (!job) return
    const releaseClaim = release as (() => void) | null
    busy = true
    const abort = new AbortController()
    activeAbort = abort
    try {
      db.prepare("UPDATE context_compaction_jobs SET status='working', updatedAt=? WHERE id=?").run(now(), job.id)
      await runCompactionOnce({
        db,
        dir,
        threadId: String(job.threadId),
        trigger: job.trigger as Parameters<typeof runCompactionOnce>[0]['trigger'],
        jobId: Number(job.id),
        providerOverride,
        plugins,
        signal: abort.signal
      })
    } finally {
      releaseClaim?.()
      busy = false
      activeAbort = null
    }
  }

  return {
    tick,
    abort() {
      activeAbort?.abort()
    }
  }
}

export function contextStatus(db: DatabaseSync, dir: string, threadId: string, plugins?: PluginHost) {
  const thread = getThread(db, threadId)
  if (!isInternalBotInstance(db, String(thread.instanceId))) fail('仅主聊、侧聊与小毛球会话支持上下文状态视图', 409)
  const settings = contextSettings(dir)
  let model: ModelConfig | null = null
  try { model = activeChatModel(db, dir, thread, plugins).config?.model ?? null } catch {}
  const fallbackBudget = computeBudget(model, settings)
  const reset = getResetInfo(db, threadId)
  const segments = listActiveSegments(db, threadId, Number(reset.version ?? 0), Number(reset.sequence ?? 0), undefined, 200)
  const runRow = one(db, 'SELECT * FROM context_runs WHERE threadId=?', threadId)
  const lastJob = one(db, 'SELECT * FROM context_compaction_jobs WHERE threadId=? ORDER BY id DESC LIMIT 1', threadId)
  const messageCount = Number(one(db, `
    SELECT count(*) AS n FROM messages
    WHERE threadId=? AND kind IN ('message','task_update') AND rowid>?
  `, threadId, Number(reset.sequence ?? 0))?.n ?? 0)
  const indexedCount = Number(one(db, 'SELECT count(*) AS n FROM history_index_entries WHERE threadId=?', threadId)?.n ?? 0)
  const embeddingCount = Number(one(db, `
    SELECT count(*) AS n FROM history_embeddings v
    JOIN history_index_entries e ON e.key=v.entryKey
    WHERE e.threadId=?
  `, threadId)?.n ?? 0)

  const parsedBudget = runRow?.budgetJson && runRow.budgetJson !== '{}' ? JSON.parse(String(runRow.budgetJson)) : {
    ...fallbackBudget,
    estimatedInputTokens: 0,
    estimatedChars: 0,
    imageTokens: 0,
    toolSchemaTokens: 0,
    reportedUsage: null,
    metricKind: 'estimated',
    softExceeded: false,
    hardExceeded: false
  }
  const parsedLayers = runRow?.layersJson && runRow.layersJson !== '{}' ? JSON.parse(String(runRow.layersJson)) : {
    layers: {},
    recentCount: messageCount,
    olderCount: 0,
    segmentIds: segments.map(s => s.segmentId),
    recalledSources: [],
    memorySources: []
  }

  return {
    threadId,
    projectId: thread.projectId ?? null,
    contextRevision: Number(thread.contextRevision ?? 0),
    resetVersion: Number(reset.version ?? 0),
    messageCount,
    indexedCount,
    embeddingCount,
    semanticEnabled: Boolean(settings.embeddingModelId),
    settings,
    budget: parsedBudget,
    layers: parsedLayers.layers ?? {},
    recentCount: parsedLayers.recentCount ?? messageCount,
    olderCount: parsedLayers.olderCount ?? 0,
    recalledSources: parsedLayers.recalledSources ?? [],
    memorySources: parsedLayers.memorySources ?? [],
    segments: segments.map(s => ({
      segmentId: s.segmentId,
      level: s.level,
      mergedSegmentIds: s.mergedSegmentIds,
      fromMessageId: s.fromMessageId,
      throughMessageId: s.throughMessageId,
      topic: s.topic,
      brief: s.brief,
      decisions: s.decisions,
      constraints: s.constraints,
      importantFacts: s.importantFacts,
      unresolvedQuestions: s.unresolvedQuestions,
      recentState: s.recentState,
      items: s.items,
      modelId: s.modelId,
      tokenEstimate: s.tokenEstimate,
      createdAt: s.createdAt
    })),
    lastCompaction: {
      status: runRow?.lastCompactionStatus ?? lastJob?.status ?? null,
      at: runRow?.lastCompactionAt ?? lastJob?.updatedAt ?? null,
      error: runRow?.lastCompactionError ?? lastJob?.error ?? null,
      jobId: lastJob?.id ?? null
    },
    availablePlugins: {
      summarizers: plugins?.summarizers?.().map(s => ({ id: s.id, name: s.name })) ?? [],
      embeddings: plugins?.embeddingProviders?.().map(e => ({ id: e.id, name: e.name, model: e.model })) ?? [],
      retrievers: plugins?.retrievers?.().map(r => ({ id: r.id, name: r.name })) ?? []
    }
  }
}

export async function handleCompactCommand(params: {
  db: DatabaseSync
  dir: string
  threadId: string
  providerOverride?: ChatProvider
  plugins?: PluginHost
  signal?: AbortSignal
}) {
  const result = await runCompactionOnce({
    db: params.db,
    dir: params.dir,
    threadId: params.threadId,
    trigger: 'manual',
    providerOverride: params.providerOverride,
    plugins: params.plugins,
    signal: params.signal
  })
  const text = result.status === 'done'
    ? `已完成上下文压缩：生成分段「${result.segment?.topic}」（来源 ${result.segment?.fromMessageId.slice(0, 8)}…${result.segment?.throughMessageId.slice(0, 8)}），原始消息完整保留。`
    : result.status === 'skipped'
      ? `上下文无需压缩：${result.reason ?? '当前历史尚未达到可分段范围'}。`
      : result.status === 'stale'
        ? '上下文在压缩期间已变化，本次压缩候选已丢弃，原有消息与摘要未受影响。'
        : `上下文压缩未完成：${result.error ?? '请检查当前模型授权或稍后重试'}。`
  const receiptId = message(params.db, params.threadId, 'system', 'activity', text, {
    command: '/compact',
    compactionStatus: result.status,
    segmentId: result.segment?.segmentId ?? null
  })
  return { ...result, receiptMessageId: receiptId, text }
}
