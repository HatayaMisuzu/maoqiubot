import { createHash } from 'node:crypto'

export type ExperimentVerdict = 'keep' | 'discard' | 'defer'

export type ExperimentCriteriaInput = {
  objective: string
  checks: string[]
  invariants?: string[]
  directionDigest?: string | null
}

export type CandidateExperimentInput = {
  problem: string
  hypothesis?: string
  baselineRef: string
  candidateRef?: string
  expectedCriteriaDigest?: string | null
  candidateCriteriaDigest?: string | null
  invariantsPassed?: boolean
  regressionDetected?: boolean
  improvementMeasured?: boolean
  equivalentOutcome?: boolean
  /** Negative means candidate reduced complexity (fewer steps/branches/redundant checks). */
  complexityDelta?: number
  uncertain?: boolean
  evidenceRefs?: string[]
  reason?: string
  retryWhen?: string
  newEvidenceRef?: string | null
}

export type CandidateExperimentEvaluation = {
  problem: string
  hypothesis?: string
  baselineRef: string
  candidateRef?: string
  verdict: ExperimentVerdict
  reason: string
  retryWhen?: string
  evidenceRefs: string[]
  fingerprint: string
  criteriaDigest?: string
  expectedCriteriaDigest?: string
  complexityDelta?: number
  simplified?: boolean
  tampered?: boolean
  newEvidenceRef?: string
}

export type RejectedHypothesisLike = {
  fingerprint: string
  summary: string
  retryWhen?: string
  at: string
}

function normalizeText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s\-_—–:：,，.。;；!！?？()（）[\]【】]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Computes a deterministic digest of the fixed evaluation criteria before a candidate runs,
 * so a candidate cannot mutate evaluation rules or drop invariants to pass comparison.
 */
export function computeCriteriaDigest(criteria: ExperimentCriteriaInput): string {
  const payload = {
    objective: normalizeText(criteria.objective || ''),
    checks: (criteria.checks || []).map(c => normalizeText(c)).filter(Boolean).sort(),
    invariants: (criteria.invariants || []).map(c => normalizeText(c)).filter(Boolean).sort(),
    directionDigest: criteria.directionDigest ? String(criteria.directionDigest).trim() : ''
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

/**
 * Builds a canonical hypothesis fingerprint so a discarded approach cannot be retried
 * merely by rephrasing its title without new evidence.
 */
export function normalizeHypothesisFingerprint(input: {
  baselineRef?: string
  problem?: string
  hypothesis?: string
  reason?: string
  fingerprint?: string
}): string {
  if (input.fingerprint && input.fingerprint.trim()) {
    return normalizeText(input.fingerprint).slice(0, 120)
  }
  const tokens = normalizeText([input.problem, input.hypothesis || input.reason].filter(Boolean).join(' '))
    .split(' ')
    .filter(t => t.length > 1)
  const uniqueTokens = [...new Set(tokens)].sort().slice(0, 12).join('_')
  const base = normalizeText(input.baselineRef || 'baseline').slice(0, 40)
  return `${base}:${uniqueTokens || 'unnamed'}`.slice(0, 120)
}

export function canRetryRejectedHypothesis(
  rejectedList: RejectedHypothesisLike[] | undefined | null,
  fingerprint: string,
  newEvidenceRef?: string | null
): { allowed: boolean; prior?: RejectedHypothesisLike; reason: string } {
  const normalized = normalizeText(fingerprint)
  const prior = (rejectedList ?? []).find(item => normalizeText(item.fingerprint) === normalized)
  if (!prior) {
    return { allowed: true, reason: '该假设尚无否决记录，可正常评估。' }
  }
  if (newEvidenceRef && newEvidenceRef.trim()) {
    return {
      allowed: true,
      prior,
      reason: `存在新证据（${newEvidenceRef.trim()}），允许重新评估此前否决的假设。`
    }
  }
  return {
    allowed: false,
    prior,
    reason: prior.retryWhen
      ? `该假设此前已否决，需满足重试条件并提供新证据后再尝试：${prior.retryWhen}`
      : '该假设此前已否决且当前没有新证据，不再重复尝试。'
  }
}

/**
 * Autoresearch-style baseline-vs-candidate evaluation:
 * - Rejects candidates that tamper with the fixed evaluation criteria digest.
 * - Rejects regressions or broken invariants.
 * - Keeps candidates that show real measured improvement OR equivalent outcome with reduced complexity.
 * - Defers uncertain candidates while keeping the stable version untouched.
 * - Discards bloat / zero-gain additions (e.g. extra checks/reports with no actual benefit).
 */
export function evaluateCandidateExperiment(input: CandidateExperimentInput): CandidateExperimentEvaluation {
  const baselineRef = String(input.baselineRef || '').trim()
  if (!baselineRef) {
    throw Error('候选实验必须指定固定的基线引用 baselineRef')
  }
  const problem = String(input.problem || '').trim().slice(0, 300)
  const hypothesis = input.hypothesis ? String(input.hypothesis).trim().slice(0, 300) : undefined
  const candidateRef = input.candidateRef ? String(input.candidateRef).trim().slice(0, 160) : undefined
  const evidenceRefs = Array.isArray(input.evidenceRefs)
    ? input.evidenceRefs.map(x => String(x || '').trim()).filter(Boolean).slice(0, 16)
    : []
  const expectedCriteriaDigest = input.expectedCriteriaDigest ? String(input.expectedCriteriaDigest).trim() : undefined
  const criteriaDigest = input.candidateCriteriaDigest ? String(input.candidateCriteriaDigest).trim() : undefined
  const complexityDelta = typeof input.complexityDelta === 'number' && Number.isFinite(input.complexityDelta)
    ? input.complexityDelta
    : undefined
  const fingerprint = normalizeHypothesisFingerprint({ baselineRef, problem, hypothesis, reason: input.reason })
  const base: Omit<CandidateExperimentEvaluation, 'verdict' | 'reason'> = {
    problem,
    ...(hypothesis ? { hypothesis } : {}),
    baselineRef,
    ...(candidateRef ? { candidateRef } : {}),
    evidenceRefs,
    fingerprint,
    ...(criteriaDigest ? { criteriaDigest } : {}),
    ...(expectedCriteriaDigest ? { expectedCriteriaDigest } : {}),
    ...(complexityDelta !== undefined ? { complexityDelta } : {}),
    ...(input.retryWhen ? { retryWhen: String(input.retryWhen).trim().slice(0, 300) } : {}),
    ...(input.newEvidenceRef ? { newEvidenceRef: String(input.newEvidenceRef).trim().slice(0, 160) } : {})
  }

  // 1. Criteria integrity guard: candidates must not win by altering evaluation rules.
  if (expectedCriteriaDigest && criteriaDigest && criteriaDigest !== expectedCriteriaDigest) {
    return {
      ...base,
      verdict: 'discard',
      tampered: true,
      reason: '候选改动修改或偏离了固定评价标准，已拒绝采用。',
      retryWhen: base.retryWhen || '先作为独立变更确认评价标准并用新旧同一标准重新比较'
    }
  }

  // 2. Regression / broken invariant guard.
  if (input.regressionDetected === true || input.invariantsPassed === false) {
    return {
      ...base,
      verdict: 'discard',
      reason: input.reason?.trim() || '候选改动导致回归或破坏原有关键功能，已舍弃并保留稳定基线。',
      retryWhen: base.retryWhen || '修复回归根因并补充复现样例后重新评估'
    }
  }

  // 3. Real measured improvement on fixed baseline.
  if (input.improvementMeasured === true) {
    const simplified = complexityDelta !== undefined && complexityDelta < 0
    return {
      ...base,
      verdict: 'keep',
      ...(simplified ? { simplified: true } : {}),
      reason: input.reason?.trim() || (simplified
        ? '在固定基线上取得真实改善且降低了实现复杂度，采用候选改动。'
        : '在固定基线上取得可验证的真实改善且无关键退化，采用候选改动。')
    }
  }

  // 4. Simplification advantage: equivalent outcome with lower complexity (deleting redundancy/bloat).
  if (input.equivalentOutcome === true && complexityDelta !== undefined && complexityDelta < 0) {
    return {
      ...base,
      verdict: 'keep',
      simplified: true,
      reason: input.reason?.trim() || '保持原有效果不变同时删除冗余或降低了维护复杂度，采用简化方案。'
    }
  }

  // 5. Uncertain outcome: keep stable version and defer until new evidence arrives.
  if (input.uncertain === true) {
    return {
      ...base,
      verdict: 'defer',
      reason: input.reason?.trim() || '当前证据尚不足以确认收益，暂搁置候选并保留稳定基线。',
      retryWhen: base.retryWhen || '获得更多真实运行样本或用户反馈后重新比较'
    }
  }

  // 6. Default: no measurable gain (including redundant checks/reports or overengineering) -> discard.
  return {
    ...base,
    verdict: 'discard',
    reason: input.reason?.trim() || '候选改动未带来真实使用收益或仅增加额外复杂度，已舍弃。',
    retryWhen: base.retryWhen || '出现新的真实失败样例、版本变化或用户方向调整后再评估'
  }
}
