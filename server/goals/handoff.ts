import type { DatabaseSync } from 'node:sqlite'
import { id, now, one, unpack } from '../db/primitives.ts'
import type { AcceptanceResult } from './evidence.ts'

export type VerifiedAchievement = {
  summary: string
  evidenceKind: 'task_receipt' | 'delivery_check' | 'test_exit' | 'home_record' | 'file_read' | 'tool_receipt'
  refId: string
  exitCode?: number
  verifiedAt: string
  progressKey?: string
  version?: string
  sourceOrder?: number
}

export type UnverifiedClaim = {
  summary: string
  source: 'model' | 'work_bot'
  observedAt: string
}

export type GoalHandoffRecord = {
  id: string
  goalId: string
  goalRevision: number
  iterationNumber: number
  contextEpoch: number
  reason: 'phase_boundary' | 'context_limit' | 'model_switch' | 'bot_handoff' | 'manual'
  phase: string
  verifiedAchievements: VerifiedAchievement[]
  unverifiedClaims: UnverifiedClaim[]
  acceptanceResults: AcceptanceResult[]
  refs: {
    workspaceRef?: string | null
    nativeSessionIds?: string[]
    taskIds?: string[]
    runIds?: string[]
    recordIds?: string[]
    sourceThreadIds?: string[]
  }
  constraints: string[]
  budgetSnapshot: Record<string, unknown>
  blockers: string[]
  nextStep: string | null
  invalidated: boolean
  createdAt: string
}

function hydrateHandoff(row: any): GoalHandoffRecord {
  const unpacked = unpack(row, ['verifiedAchievements', 'unverifiedClaims', 'acceptanceResults', 'refsJson', 'constraintsJson', 'budgetSnapshot', 'blockersJson'])
  return {
    id: String(unpacked.id),
    goalId: String(unpacked.goalId),
    goalRevision: Number(unpacked.goalRevision),
    iterationNumber: Number(unpacked.iterationNumber),
    contextEpoch: Number(unpacked.contextEpoch),
    reason: unpacked.reason,
    phase: String(unpacked.phase),
    verifiedAchievements: Array.isArray(unpacked.verifiedAchievements) ? unpacked.verifiedAchievements : [],
    unverifiedClaims: Array.isArray(unpacked.unverifiedClaims) ? unpacked.unverifiedClaims : [],
    acceptanceResults: Array.isArray(unpacked.acceptanceResults) ? unpacked.acceptanceResults : [],
    refs: unpacked.refsJson && typeof unpacked.refsJson === 'object' ? unpacked.refsJson : {},
    constraints: Array.isArray(unpacked.constraintsJson) ? unpacked.constraintsJson : [],
    budgetSnapshot: unpacked.budgetSnapshot && typeof unpacked.budgetSnapshot === 'object' ? unpacked.budgetSnapshot : {},
    blockers: Array.isArray(unpacked.blockersJson) ? unpacked.blockersJson : [],
    nextStep: unpacked.nextStep == null ? null : String(unpacked.nextStep),
    invalidated: Boolean(unpacked.invalidated),
    createdAt: String(unpacked.createdAt)
  }
}

export function createGoalHandoff(db: DatabaseSync, params: {
  goalId: string
  goalRevision: number
  iterationNumber: number
  contextEpoch: number
  reason: GoalHandoffRecord['reason']
  phase: string
  verifiedAchievements: VerifiedAchievement[]
  unverifiedClaims: UnverifiedClaim[]
  acceptanceResults?: AcceptanceResult[]
  refs: GoalHandoffRecord['refs']
  constraints: string[]
  budgetSnapshot: Record<string, unknown>
  blockers: string[]
  nextStep?: string | null
}): GoalHandoffRecord {
  const handoffId = id()
  const createdAt = now()
  // Strictly require non-empty refId & valid evidenceKind for verifiedAchievements; otherwise downgrade to unverifiedClaims
  const safeVerified: VerifiedAchievement[] = []
  const safeUnverified: UnverifiedClaim[] = [...params.unverifiedClaims]
  for (const item of params.verifiedAchievements) {
    if (item && typeof item.summary === 'string' && item.summary.trim() && typeof item.refId === 'string' && item.refId.trim()) {
      safeVerified.push({
        summary: item.summary.trim().slice(0, 600),
        evidenceKind: item.evidenceKind,
        refId: item.refId.trim().slice(0, 160),
        ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
        verifiedAt: item.verifiedAt || createdAt
      })
    } else if (item?.summary) {
      safeUnverified.push({ summary: String(item.summary).slice(0, 600), source: 'model', observedAt: createdAt })
    }
  }
  db.prepare(`
    INSERT INTO goal_handoffs(
      id, goalId, goalRevision, iterationNumber, contextEpoch, reason, phase,
      verifiedAchievements, unverifiedClaims, refsJson, constraintsJson,
      budgetSnapshot, blockersJson, nextStep, invalidated, createdAt, acceptanceResults
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)
  `).run(
    handoffId, params.goalId, params.goalRevision, params.iterationNumber, params.contextEpoch,
    params.reason, params.phase.slice(0, 120),
    JSON.stringify(safeVerified), JSON.stringify(safeUnverified),
    JSON.stringify(params.refs ?? {}), JSON.stringify(params.constraints.slice(0, 30)),
    JSON.stringify(params.budgetSnapshot ?? {}), JSON.stringify(params.blockers.slice(0, 20)),
    params.nextStep ? params.nextStep.slice(0, 800) : null, createdAt,
    JSON.stringify(params.acceptanceResults ?? [])
  )
  return hydrateHandoff(one(db, 'SELECT * FROM goal_handoffs WHERE id=?', handoffId))
}

function handoffSourcesValid(db: DatabaseSync, handoff: GoalHandoffRecord): boolean {
  // Ensure none of the referenced threads were deleted/purged/reset after handoff creation,
  // and none of the referenced records were forgotten.
  for (const threadId of handoff.refs.sourceThreadIds ?? []) {
    const t = one(db, 'SELECT state FROM threads WHERE id=?', threadId)
    if (!t || ['deleted', 'purged'].includes(String(t.state))) return false
    const reset = one(db, `
      SELECT m.createdAt AS resetAt FROM thread_context_resets r
      JOIN messages m ON m.id=r.throughMessageId WHERE r.threadId=?
    `, threadId)
    if (reset && String(reset.resetAt) > handoff.createdAt) return false
  }
  for (const recordId of handoff.refs.recordIds ?? []) {
    const r = one(db, 'SELECT forgotten FROM records WHERE id=?', recordId)
    if (!r || Number(r.forgotten) === 1) return false
  }
  const deliverableIds = Array.isArray((handoff.refs as any).deliverableIds) ? (handoff.refs as any).deliverableIds : []
  for (const deliverableId of deliverableIds) {
    const d = one(db, "SELECT status FROM deliverables WHERE id=?", deliverableId)
    if (!d || d.status !== 'verified') return false
  }
  const recordedSpecDigest = typeof (handoff.refs as any).specVersionDigest === 'string' ? (handoff.refs as any).specVersionDigest : null
  if (recordedSpecDigest) {
    const goalRow = one(db, 'SELECT projectId FROM goals WHERE id=?', handoff.goalId) as { projectId?: string | null } | undefined
    if (goalRow?.projectId) {
      const liveSpecs = db.prepare("SELECT id, version FROM project_specs WHERE projectId=? AND status='active' ORDER BY id").all(goalRow.projectId) as { id: string; version: number }[]
      const currentKey = liveSpecs.map(s => `${s.id}@v${s.version}`).join(',')
      if (recordedSpecDigest !== currentKey && recordedSpecDigest !== 'empty') {
        // Only invalidate when recordedSpecDigest used the version-key format or when specs exist after empty
        if (recordedSpecDigest.includes('@v') || liveSpecs.length > 0) return false
      }
    }
  }
  return true
}

export function latestValidGoalHandoff(db: DatabaseSync, goalId: string): GoalHandoffRecord | null {
  const rows = db.prepare(`
    SELECT * FROM goal_handoffs
    WHERE goalId=? AND invalidated=0
    ORDER BY contextEpoch DESC, createdAt DESC LIMIT 10
  `).all(goalId)
  for (const row of rows) {
    const h = hydrateHandoff(row)
    if (handoffSourcesValid(db, h)) return h
    db.prepare('UPDATE goal_handoffs SET invalidated=1 WHERE id=?').run(h.id)
  }
  return null
}

export function listGoalHandoffs(db: DatabaseSync, goalId: string, limit = 20): GoalHandoffRecord[] {
  const rows = db.prepare(`
    SELECT * FROM goal_handoffs
    WHERE goalId=?
    ORDER BY contextEpoch DESC, createdAt DESC LIMIT ?
  `).all(goalId, Math.max(1, Math.min(50, limit)))
  return rows.map(hydrateHandoff)
}
