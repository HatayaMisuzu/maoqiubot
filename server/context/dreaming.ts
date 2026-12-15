import type { DatabaseSync } from 'node:sqlite'
import { changed, id, normalizeFactKey, now, one, transaction } from '../db/primitives.ts'
import { memoryFact } from '../home/index.ts'
import { modelSettings, selectedModel } from '../chat/model-settings.ts'
import { effectiveDataSharing } from '../chat/principal.ts'
import { compatibleProvider } from '../chat/compatible.ts'
import { type ChatProvider } from '../chat/provider.ts'
import { hubBackgroundBinding, assertHubBackgroundBinding, beginHubBackgroundWork, finishHubBackgroundCall } from '../workbench/model-hub.ts'
import { normalizeUsage } from './budget.ts'
import { chatPolicy } from '../chat/policy.ts'
import type { PluginHost } from '../plugins/host.ts'
import { contextSettings } from './settings.ts'
import { projectInactive } from '../home/lifecycle.ts'

const allowedTypes = new Set(['preference', 'note', 'decision', 'requirement'])
const sensitivePattern = /password|api[-_ ]?key|access token|private key|密码|密钥|令牌|私钥|\b(?:sk|ghp|xoxb|AIza)[-_][a-z0-9_-]{12,}/i
const transientPattern = /^(?:今天好累|开心|难过|气死了|测试\s*\d+|价格\s*\d+|版本\s*v?\d+)/i

const dreamingPrompt = '你是小毛球的后台记忆整理助手。请仅从以下授权范围内的真实用户消息中筛选值得长期保留的稳定偏好、长期约定、明确决定或持久项目知识。规则：1. 忽略短期情绪、暂态进度、测试计数、一次性价格/版本号。2. 绝不提取密码、密钥、令牌、私钥或敏感凭据。3. 每条候选必须给出原文证据 evidenceQuote（来自输入消息）以及真实的 sourceMessageIds。4. 不调用工具，仅输出 {"candidates":[{"body":"...","factKey":"...","type":"preference|note|decision|requirement","important":false,"evidenceQuote":"...","sourceMessageIds":["..."],"candidateKind":"preference|decision|project_knowledge|revision"}]}。'

export type DreamingRunResult = {
  scopeKey: string
  scannedMessages: number
  proposedCount: number
  skippedDuplicate: number
  skippedSensitive: number
  status: 'done' | 'skipped' | 'failed'
  error?: string
  candidateIds: string[]
}

function parseDreamingCandidates(raw: unknown): any[] {
  let obj: unknown = raw
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>
    if (Array.isArray(r.candidates)) return r.candidates
    if (typeof r.text === 'string') {
      const cleaned = r.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      try { obj = JSON.parse(cleaned) } catch { return [] }
    }
  } else if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    try { obj = JSON.parse(cleaned) } catch { return [] }
  }
  if (Array.isArray(obj)) return obj
  if (obj && typeof obj === 'object' && Array.isArray((obj as any).candidates)) return (obj as any).candidates
  return []
}

function resolveDreamingProvider(db: DatabaseSync, dir: string, projectId: string | null, providerOverride?: ChatProvider,
  modelId?: string, plugins?: PluginHost, pinnedHub?: ReturnType<typeof hubBackgroundBinding> | null) {
  const settings = contextSettings(dir)
  const activeId = modelSettings(dir).activeId
  let hub: ReturnType<typeof hubBackgroundBinding> | null = null
  let reason = ''
  const preferred = modelId || (settings.compactionModelId !== activeId ? settings.compactionModelId : null) || undefined
  if (!providerOverride) try { hub = pinnedHub === undefined
    ? hubBackgroundBinding(db, dir, plugins, { projectId, modelId: preferred, taskType: 'dreaming' }) : pinnedHub }
  catch (error) { reason = (error as Error).message }
  const targetId = providerOverride ? modelId || settings.compactionModelId || activeId : hub?.modelRef ?? ''
  let config: ReturnType<typeof selectedModel> = null
  try {
    if (!providerOverride && hub) config = selectedModel(dir, hub.modelRef)
  } catch {
    return { provider: null, shareAttachments: false, snapshot: '', hub, reason: '工作资源配置不可用' }
  }
  const sharing = effectiveDataSharing({
    provider: providerOverride ? 'fixture' : config ? 'configured' : 'unknown',
    model: config?.model
  })
  const allowed = projectId ? sharing.shareProject && (!chatPolicy(dir).personalInProject || sharing.sharePersonal) : sharing.sharePersonal
  return {
    provider: allowed ? providerOverride ?? (config ? compatibleProvider(config) : null) : null,
    shareAttachments: sharing.shareAttachments,
    snapshot: JSON.stringify([targetId, config, sharing, allowed, hub?.signature ?? null]), hub,
    reason: reason || '当前工作资源未获准访问该范围历史'
  }
}

export async function runDreamingPass(params: {
  db: DatabaseSync
  dir: string
  projectId?: string | null
  threadId?: string
  providerOverride?: ChatProvider
  plugins?: PluginHost
  force?: boolean
  limit?: number
  signal?: AbortSignal
  modelId?: string
  isCurrent?: () => boolean
  onModelCall?: () => void
}): Promise<DreamingRunResult> {
  const { db, dir, providerOverride, signal } = params
  const settings = contextSettings(dir)
  const policy = chatPolicy(dir)
  const thread = params.threadId ? one(db, 'SELECT instanceId,projectId FROM threads WHERE id=?', params.threadId) : null
  const projectId = thread ? thread.projectId ?? null : params.projectId ?? null
  const scopeKey = params.threadId ? `thread:${params.threadId}` : projectId ? `project:${projectId}` : 'personal'

  if (projectInactive(db,projectId) || (!params.force && (!settings.dreamingEnabled || !policy.memory || !policy.memoryCandidates))) {
    return { scopeKey, scannedMessages: 0, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: 0, status: 'skipped', candidateIds: [] }
  }
  if (!policy.memory) {
    return { scopeKey, scannedMessages: 0, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: 0, status: 'failed', error: '当前未开启记忆权限', candidateIds: [] }
  }

  if (params.threadId && (!thread || thread.instanceId !== 'main' ||
      (params.projectId != null && params.projectId !== projectId))) {
    return { scopeKey, scannedMessages: 0, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: 0,
      status: 'failed', error: '记忆整理仅可读取指定范围中毛球的真实用户留言', candidateIds: [] }
  }
  const resolved = resolveDreamingProvider(db, dir, projectId, providerOverride, params.modelId, params.plugins)
  const cursorRow = one(db, 'SELECT * FROM dreaming_state WHERE scopeKey=?', scopeKey)
  const lastRowid = Number(cursorRow?.lastMessageRowid ?? 0)
  const limit = Math.max(4, Math.min(80, params.limit ?? 30))

  // Scan ONLY authorized user messages after reset boundary and cursor
  const messages = db.prepare(`
    SELECT m.rowid AS sequence, m.id, m.threadId, m.text, m.createdAt, t.projectId,t.contextRevision,COALESCE(r.version,0) AS resetVersion
    FROM messages m
    JOIN threads t ON t.id=m.threadId
    LEFT JOIN thread_context_resets r ON r.threadId=m.threadId
    LEFT JOIN messages anchor ON anchor.id=r.throughMessageId
    WHERE t.instanceId='main' AND t.state IN ('active','archived')
      AND m.role='user' AND m.kind='message'
      AND json_extract(m.data,'$.routedProject') IS NULL
      AND NOT EXISTS(SELECT 1 FROM chat_jobs j WHERE j.messageId=m.id AND j.status NOT IN ('done','failed','cancelled'))
      AND COALESCE(json_extract(m.data,'$.communication.sender.kind'),'user')='user'
      AND COALESCE(json_extract(m.data,'$.communication.visibility'),'user_visible')='user_visible'
      AND (m.taskId IS NULL OR EXISTS(SELECT 1 FROM tasks task WHERE task.id=m.taskId AND task.projectId IS t.projectId))
      AND m.rowid>? AND m.rowid>COALESCE(anchor.rowid, 0)
      AND (? IS NULL OR m.threadId=?)
      AND t.projectId IS ?
      AND (? OR (COALESCE(json_array_length(m.refs),0)=0 AND COALESCE(json_array_length(m.data,'$.attachmentIds'),0)=0))
    ORDER BY m.rowid ASC LIMIT ?
  `).all(lastRowid, params.threadId ?? null, params.threadId ?? null, projectId, Number(resolved.shareAttachments), limit) as any[]

  if (!messages.length) {
    return { scopeKey, scannedMessages: 0, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: 0, status: 'skipped', candidateIds: [] }
  }

  if (!resolved.provider) {
    const err = resolved.reason
    db.prepare(`
      INSERT INTO dreaming_state(scopeKey, lastMessageRowid, lastRunAt, lastStatus, lastError, extractedCount)
      VALUES(?,?,?,'failed',?,0)
      ON CONFLICT(scopeKey) DO UPDATE SET lastRunAt=excluded.lastRunAt, lastStatus='failed', lastError=excluded.lastError
    `).run(scopeKey, lastRowid, now(), err)
    return { scopeKey, scannedMessages: 0, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: 0, status: 'failed', error: err, candidateIds: [] }
  }

  const safeMessages = messages.filter(m => !sensitivePattern.test(String(m.text ?? '')))
  const skippedSensitiveFromInput = messages.length - safeMessages.length
  const maxRowid = Number(messages.at(-1)!.sequence)

  if (!safeMessages.length) {
    db.prepare(`
      INSERT INTO dreaming_state(scopeKey, lastMessageRowid, lastRunAt, lastStatus, lastError, extractedCount)
      VALUES(?,?,?,'done',NULL,0)
      ON CONFLICT(scopeKey) DO UPDATE SET lastMessageRowid=excluded.lastMessageRowid, lastRunAt=excluded.lastRunAt, lastStatus='done', lastError=NULL
    `).run(scopeKey, maxRowid, now())
    return { scopeKey, scannedMessages: messages.length, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: skippedSensitiveFromInput, status: 'done', candidateIds: [] }
  }

  try {
    signal?.throwIfAborted()
    const payload = JSON.stringify({
      scope: projectId ? { projectId } : { personal: true },
      messages: safeMessages.map(m => ({ id: String(m.id), threadId: String(m.threadId), createdAt: String(m.createdAt), text: String(m.text).slice(0, 1200) }))
    })
    const sourceId = 'dreaming:' + scopeKey + ':' + id()
    const reserve = () => resolved.hub ? beginHubBackgroundWork(db, dir, params.plugins, { projectId, modelId: resolved.hub.modelRef,
      taskType: 'dreaming', sourceId: sourceId, threadId: params.threadId ?? null, signature: resolved.hub.signature }) : null
    let call = reserve()
    let output: unknown
    try {
      params.onModelCall?.()
      output = await resolved.provider.generate(dreamingPrompt + '\n' + payload, [], {
        plain: true, systemOverride: dreamingPrompt, tools: [], signal, maxRetries: 0, beforeRetry(error) { finishHubBackgroundCall(db, call, null, error); call = reserve() }
      })
      finishHubBackgroundCall(db, call, normalizeUsage((output as { usage?: unknown })?.usage, resolved.hub?.config.protocol)?.totalTokens ?? null)
    } catch (error) { finishHubBackgroundCall(db, call, null, error); throw error }
    signal?.throwIfAborted()
    if (params.isCurrent && !params.isCurrent()) throw new Error('计划已修改，原记忆整理轮次已中止')
    if (resolved.hub) assertHubBackgroundBinding(db, dir, params.plugins, { projectId, modelId: resolved.hub.modelRef,
      routeId: resolved.hub.routeId, taskType: 'dreaming', signature: resolved.hub.signature })
    if (resolveDreamingProvider(db, dir, projectId, providerOverride, params.modelId, params.plugins, resolved.hub).snapshot !== resolved.snapshot || !chatPolicy(dir).memory)
      throw new Error('记忆整理期间模型或资料授权已变化')

    const rawCandidates = parseDreamingCandidates(output).slice(0, 12)
    // Revalidate every source, including sources the model used indirectly.
    const live = db.prepare(`SELECT m.text, t.contextRevision, COALESCE(r.version,0) AS resetVersion FROM messages m
      JOIN threads t ON t.id=m.threadId LEFT JOIN thread_context_resets r ON r.threadId=t.id
      WHERE m.id=? AND t.instanceId='main' AND t.projectId IS ? AND t.state IN ('active','archived')
      AND m.role='user' AND m.kind='message' AND json_extract(m.data,'$.routedProject') IS NULL`)
    if (projectInactive(db,projectId) || safeMessages.some(m => {
      const current = live.get(m.id,projectId)
      return !current || current.text!==m.text || current.contextRevision!==m.contextRevision || current.resetVersion!==m.resetVersion
    })) throw new Error('整理期间来源已变化，已丢弃候选')
    const msgById = new Map<string, any>(safeMessages.map(m => [String(m.id), m]))
    let proposedCount = 0
    let skippedDuplicate = 0
    let skippedSensitive = skippedSensitiveFromInput
    const candidateIds: string[] = []

    transaction(db, () => {
      for (const item of rawCandidates) {
        if (!item || typeof item !== 'object') continue
        const body = typeof item.body === 'string' ? item.body.trim() : ''
        const type = allowedTypes.has(String(item.type)) ? String(item.type) : 'preference'
        const factKey = typeof item.factKey === 'string' && item.factKey.trim() ? normalizeFactKey(item.factKey) : null
        const evidenceQuote = typeof item.evidenceQuote === 'string' ? item.evidenceQuote.trim().slice(0, 480) : ''
        const sourceIds = Array.isArray(item.sourceMessageIds)
          ? item.sourceMessageIds.filter((mid: unknown): mid is string => typeof mid === 'string' && msgById.has(mid))
          : []
        if (!sourceIds.length || body.length < 3 || body.length > 480 || (factKey?.length ?? 0) > 120) continue
        if (sensitivePattern.test(body + ' ' + (factKey ?? '') + ' ' + evidenceQuote)) {
          skippedSensitive++
          continue
        }
        if (transientPattern.test(body)) continue

        const anchor = msgById.get(sourceIds[0])!
        // Require evidence quote to appear in one of the cited real user messages!
        const hasRealEvidence = evidenceQuote.length >= 2 && sourceIds.some((mid: string) => String(msgById.get(mid)?.text ?? '').includes(evidenceQuote))
        if (!hasRealEvidence) continue

        const msgProjectId = anchor.projectId ?? null
        const existingFact = factKey ? memoryFact(db, msgProjectId, type, factKey) : undefined
        if (existingFact && existingFact.body === body) {
          skippedDuplicate++
          continue
        }
        // Check duplicate pending candidate by body or factKey
        const dup = one(db, `
          SELECT id FROM memory_candidates
          WHERE projectId IS ? AND status='pending'
            AND (body=? OR (? IS NOT NULL AND factKey=? AND recordType=?))
          LIMIT 1
        `, msgProjectId, body, factKey, factKey, type)
        if (dup) {
          skippedDuplicate++
          continue
        }
        // Also ensure unique messageId constraint isn't violated if a candidate already exists on anchor message
        const existingOnMessage = one(db, 'SELECT id FROM memory_candidates WHERE messageId=?', anchor.id)
        if (existingOnMessage) {
          skippedDuplicate++
          continue
        }

        const cid = id()
        const inserted = db.prepare(`
          INSERT OR IGNORE INTO memory_candidates(id, threadId, messageId, projectId, body, factKey, recordType, important, status, createdAt)
          VALUES(?,?,?,?,?,?,?,?,'pending',?)
        `).run(cid, anchor.threadId, anchor.id, msgProjectId, body, factKey, type, item.important === true ? 1 : 0, now())
        if (!inserted.changes) {
          skippedDuplicate++
          continue
        }
        const candidateKind = existingFact ? 'revision' : (typeof item.candidateKind === 'string' ? item.candidateKind.slice(0, 40) : 'dreaming')
        db.prepare(`
          INSERT OR REPLACE INTO memory_candidate_meta(candidateId, sourceKind, evidenceQuote, sourceMessageIds, candidateKind, conflictRecordId, proposedRevision)
          VALUES(?,?,?,?,?,?,?)
        `).run(
          cid,
          'dreaming',
          evidenceQuote,
          JSON.stringify(sourceIds),
          candidateKind,
          existingFact?.id ?? null,
          existingFact ? `原确认事实（v${existingFact.revision}）：${String(existingFact.body).slice(0, 300)}` : null
        )
        changed(db, 'memory_candidate', { threadId: anchor.threadId, id: cid, source: 'dreaming' })
        proposedCount++
        candidateIds.push(cid)
      }

      db.prepare(`
        INSERT INTO dreaming_state(scopeKey, lastMessageRowid, lastRunAt, lastStatus, lastError, extractedCount)
        VALUES(?,?,?,'done',NULL,?)
        ON CONFLICT(scopeKey) DO UPDATE SET
          lastMessageRowid=excluded.lastMessageRowid,
          lastRunAt=excluded.lastRunAt,
          lastStatus='done',
          lastError=NULL,
          extractedCount=dreaming_state.extractedCount + excluded.extractedCount
      `).run(scopeKey, maxRowid, now(), proposedCount)
    })

    return { scopeKey, scannedMessages: messages.length, proposedCount, skippedDuplicate, skippedSensitive, status: 'done', candidateIds }
  } catch (e) {
    const err = (e as Error).message || '后台记忆整理失败'
    if (db.isOpen && !signal?.aborted && (!params.isCurrent || params.isCurrent())) {
      db.prepare(`
        INSERT INTO dreaming_state(scopeKey, lastMessageRowid, lastRunAt, lastStatus, lastError, extractedCount)
        VALUES(?,?,?,'failed',?,0)
        ON CONFLICT(scopeKey) DO UPDATE SET lastRunAt=excluded.lastRunAt, lastStatus='failed', lastError=excluded.lastError
      `).run(scopeKey, lastRowid, now(), err)
    }
    return { scopeKey, scannedMessages: messages.length, proposedCount: 0, skippedDuplicate: 0, skippedSensitive: skippedSensitiveFromInput, status: 'failed', error: err, candidateIds: [] }
  }
}

export function dreamingStatus(db: DatabaseSync, dir: string) {
  const settings = contextSettings(dir)
  const states = db.prepare('SELECT * FROM dreaming_state ORDER BY lastRunAt DESC LIMIT 20').all()
  return {
    enabled: settings.dreamingEnabled,
    intervalMinutes: settings.dreamingIntervalMinutes,
    scopes: states
  }
}
