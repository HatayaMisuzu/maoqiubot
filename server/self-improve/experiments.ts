import { createHash } from 'node:crypto'

export type ExperimentVerdict = 'keep' | 'discard' | 'defer'
export type ExperimentAdoptionStatus = 'adopted' | 'candidate_ready' | 'unverified' | 'discarded' | 'deferred'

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
  /** Host-computed authoritative criteria digest; always takes precedence over model-supplied expectedCriteriaDigest. */
  hostExpectedCriteriaDigest?: string | null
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
  /** Host-verified evidence references bound to this project/candidate. */
  verifiedEvidenceRefs?: string[]
  /** When true (runtime host path), keep verdicts require substantive host-verified evidence. */
  requireHostEvidence?: boolean
  /** True when host verified substantive improvement/non-regression evidence (not merely reading a file or writing a report). */
  hasSubstantiveEvidence?: boolean
  /** True only when candidate may be retained directly as the authorized working baseline (never implies production release). */
  canAdoptDirectly?: boolean
  rejectedHypotheses?: RejectedHypothesisLike[] | null
  verifyNewEvidenceRef?: (ref: string) => boolean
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
  adoptionStatus: ExperimentAdoptionStatus
  hostVerified: boolean
  reason: string
  retryWhen?: string
  evidenceRefs: string[]
  verifiedEvidenceRefs?: string[]
  fingerprint: string
  criteriaDigest?: string
  expectedCriteriaDigest?: string
  complexityDelta?: number
  simplified?: boolean
  tampered?: boolean
  blockedByRejectedHistory?: boolean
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
  newEvidenceRef?: string | null,
  opts: { verifyEvidenceRef?: (ref: string) => boolean } = {}
): { allowed: boolean; prior?: RejectedHypothesisLike; reason: string } {
  const normalized = normalizeText(fingerprint)
  const prior = (rejectedList ?? []).find(item => normalizeText(item.fingerprint) === normalized)
  if (!prior) {
    return { allowed: true, reason: '该假设尚无否决记录，可正常评估。' }
  }
  const ref = typeof newEvidenceRef === 'string' ? newEvidenceRef.trim() : ''
  // When host provides verifyEvidenceRef, trust real DB/workspace lookup; otherwise require a locatable structured ref.
  if (ref && ref.length <= 160 && !/\s/.test(ref)) {
    if (opts.verifyEvidenceRef) {
      if (opts.verifyEvidenceRef(ref)) {
        return {
          allowed: true,
          prior,
          reason: `存在宿主可定位的新证据（${ref}），允许重新评估此前否决的假设。`
        }
      }
      return {
        allowed: false,
        prior,
        reason: `提供的新证据引用（${ref}）无法在当前项目/目标中定位到实质变化，拒绝重复尝试此前已否决的假设。`
      }
    }
    const looksLocatable = ref.length >= 4 && (/[:/#@]/.test(ref) || /^[a-f0-9]{7,40}$/i.test(ref))
    if (looksLocatable) {
      return {
        allowed: true,
        prior,
        reason: `存在可定位的新证据（${ref}），允许重新评估此前否决的假设。`
      }
    }
  }
  return {
    allowed: false,
    prior,
    reason: prior.retryWhen
      ? `该假设此前已否决，需满足重试条件并提供可定位的新证据后再尝试：${prior.retryWhen}`
      : '该假设此前已否决且当前没有可定位的新证据，不再重复尝试。'
  }
}

/**
 * Autoresearch-style baseline-vs-candidate evaluation:
 * - Uses host-computed criteria digest as authoritative truth when present.
 * - Rejects candidates that tamper with or omit the fixed evaluation criteria digest.
 * - Enforces rejected-hypothesis recall guard unless locatable new evidence exists.
 * - Rejects regressions or broken invariants.
 * - Separates evaluation verdict from actual adoptionStatus; never treats unverified model claims as adopted.
 * - Keeps candidates that show real verified improvement OR equivalent outcome with reduced complexity.
 * - Defers uncertain or insufficiently verified candidates while keeping the stable version untouched.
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
  const verifiedEvidenceRefs = Array.isArray(input.verifiedEvidenceRefs)
    ? input.verifiedEvidenceRefs.map(x => String(x || '').trim()).filter(Boolean).slice(0, 16)
    : undefined
  const hostExpectedDigest = input.hostExpectedCriteriaDigest ? String(input.hostExpectedCriteriaDigest).trim() : undefined
  const submittedExpectedDigest = input.expectedCriteriaDigest ? String(input.expectedCriteriaDigest).trim() : undefined
  const expectedCriteriaDigest = hostExpectedDigest || submittedExpectedDigest
  const criteriaDigest = input.candidateCriteriaDigest ? String(input.candidateCriteriaDigest).trim() : undefined
  const complexityDelta = typeof input.complexityDelta === 'number' && Number.isFinite(input.complexityDelta)
    ? input.complexityDelta
    : undefined
  const fingerprint = normalizeHypothesisFingerprint({ baselineRef, problem, hypothesis, reason: input.reason })
  const base: Omit<CandidateExperimentEvaluation, 'verdict' | 'reason' | 'adoptionStatus' | 'hostVerified'> = {
    problem,
    ...(hypothesis ? { hypothesis } : {}),
    baselineRef,
    ...(candidateRef ? { candidateRef } : {}),
    evidenceRefs,
    ...(verifiedEvidenceRefs ? { verifiedEvidenceRefs } : {}),
    fingerprint,
    ...(criteriaDigest ? { criteriaDigest } : {}),
    ...(expectedCriteriaDigest ? { expectedCriteriaDigest } : {}),
    ...(complexityDelta !== undefined ? { complexityDelta } : {}),
    ...(input.retryWhen ? { retryWhen: String(input.retryWhen).trim().slice(0, 300) } : {}),
    ...(input.newEvidenceRef ? { newEvidenceRef: String(input.newEvidenceRef).trim().slice(0, 160) } : {})
  }

  // 1. Criteria integrity guard: host digest is the source of truth; candidates cannot replace or omit it to pass.
  if (hostExpectedDigest && submittedExpectedDigest && submittedExpectedDigest !== hostExpectedDigest) {
    return {
      ...base,
      verdict: 'discard',
      adoptionStatus: 'discarded',
      hostVerified: false,
      tampered: true,
      reason: '候选提供的期望评价标准摘要与宿主固定标准不一致，已拒绝采用。',
      retryWhen: base.retryWhen || '先作为独立变更确认评价标准并用宿主固定标准重新比较'
    }
  }
  if (expectedCriteriaDigest && criteriaDigest && criteriaDigest !== expectedCriteriaDigest) {
    return {
      ...base,
      verdict: 'discard',
      adoptionStatus: 'discarded',
      hostVerified: false,
      tampered: true,
      reason: '候选改动修改或偏离了固定评价标准，已拒绝采用。',
      retryWhen: base.retryWhen || '先作为独立变更确认评价标准并用新旧同一标准重新比较'
    }
  }

  // 2. Rejected hypothesis recall guard: block mechanical retries without locatable new evidence.
  if (input.rejectedHypotheses?.length) {
    const retry = canRetryRejectedHypothesis(input.rejectedHypotheses, fingerprint, input.newEvidenceRef, {
      verifyEvidenceRef: input.verifyNewEvidenceRef
    })
    if (!retry.allowed) {
      return {
        ...base,
        verdict: 'discard',
        adoptionStatus: 'discarded',
        hostVerified: false,
        blockedByRejectedHistory: true,
        reason: retry.reason,
        retryWhen: retry.prior?.retryWhen || base.retryWhen
      }
    }
  }

  // 3. Regression / broken invariant guard.
  if (input.regressionDetected === true || input.invariantsPassed === false) {
    return {
      ...base,
      verdict: 'discard',
      adoptionStatus: 'discarded',
      hostVerified: Boolean(input.requireHostEvidence ? (verifiedEvidenceRefs && verifiedEvidenceRefs.length > 0) : true),
      reason: input.reason?.trim() || '候选改动导致回归或破坏原有关键功能，已舍弃并保留稳定基线。',
      retryWhen: base.retryWhen || '修复回归根因并补充复现样例后重新评估'
    }
  }

  const wantsKeep = input.improvementMeasured === true ||
    (input.equivalentOutcome === true && complexityDelta !== undefined && complexityDelta < 0)

  // Missing criteria digest cannot bypass a fixed expected digest when claiming keep.
  if (wantsKeep && expectedCriteriaDigest && !criteriaDigest) {
    return {
      ...base,
      verdict: 'defer',
      adoptionStatus: 'unverified',
      hostVerified: false,
      reason: '候选未提交与宿主固定评价标准对应的 criteriaDigest，不能绕过固定标准标为已采用，已保留稳定基线。',
      retryWhen: base.retryWhen || '在宿主固定评价标准下补充完整核验后重新评估'
    }
  }

  // Host evidence gate: when running on the host path (or claiming measured improvement without any evidence),
  // require substantive verified evidence bound to this candidate/project before marking keep.
  if (wantsKeep) {
    if (input.requireHostEvidence) {
      const hasVerified = Boolean(verifiedEvidenceRefs && verifiedEvidenceRefs.length > 0 && input.hasSubstantiveEvidence !== false)
      if (!hasVerified) {
        return {
          ...base,
          verdict: 'defer',
          adoptionStatus: 'unverified',
          hostVerified: false,
          reason: '缺少与本项目、本次候选及固定标准绑定的宿主可核验实质证据，未标为已验证采用，已保持稳定基线。',
          retryWhen: base.retryWhen || '补充真实测试退出码、交付核验或可对比运行回执后再评估'
        }
      }
    } else if (input.improvementMeasured === true && evidenceRefs.length === 0) {
      return {
        ...base,
        verdict: 'defer',
        adoptionStatus: 'unverified',
        hostVerified: false,
        reason: '声明取得改善但未提供任何可核验依据（evidenceRefs），暂搁置候选并保留稳定基线。',
        retryWhen: base.retryWhen || '补充可定位的测试或运行证据后重新评估'
      }
    }
  }

  const adoptedState: ExperimentAdoptionStatus = input.canAdoptDirectly ? 'adopted' : 'candidate_ready'
  const isHostVerified = input.requireHostEvidence
    ? Boolean(verifiedEvidenceRefs && verifiedEvidenceRefs.length > 0 && input.hasSubstantiveEvidence !== false)
    : evidenceRefs.length > 0

  // 4. Real measured improvement on fixed baseline.
  if (input.improvementMeasured === true) {
    const simplified = complexityDelta !== undefined && complexityDelta < 0
    return {
      ...base,
      verdict: 'keep',
      adoptionStatus: adoptedState,
      hostVerified: isHostVerified,
      ...(simplified ? { simplified: true } : {}),
      reason: input.reason?.trim() || (simplified
        ? '在固定基线上取得真实改善且降低了实现复杂度，保留候选改动。'
        : '在固定基线上取得可验证的真实改善且无关键退化，保留候选改动。')
    }
  }

  // 5. Simplification advantage: equivalent outcome with lower complexity (deleting redundancy/bloat).
  if (input.equivalentOutcome === true && complexityDelta !== undefined && complexityDelta < 0) {
    return {
      ...base,
      verdict: 'keep',
      adoptionStatus: adoptedState,
      hostVerified: isHostVerified,
      simplified: true,
      reason: input.reason?.trim() || '保持原有效果不变同时删除冗余或降低了维护复杂度，保留简化方案。'
    }
  }

  // 6. Uncertain outcome: keep stable version and defer until new evidence arrives.
  if (input.uncertain === true) {
    return {
      ...base,
      verdict: 'defer',
      adoptionStatus: 'deferred',
      hostVerified: false,
      reason: input.reason?.trim() || '当前证据尚不足以确认收益，暂搁置候选并保留稳定基线。',
      retryWhen: base.retryWhen || '获得更多真实运行样本或用户反馈后重新比较'
    }
  }

  // 7. Default: no measurable gain (including redundant checks/reports or overengineering) -> discard.
  return {
    ...base,
    verdict: 'discard',
    adoptionStatus: 'discarded',
    hostVerified: Boolean(input.requireHostEvidence ? (verifiedEvidenceRefs && verifiedEvidenceRefs.length > 0) : false),
    reason: input.reason?.trim() || '候选改动未带来真实使用收益或仅增加额外复杂度，已舍弃。',
    retryWhen: base.retryWhen || '出现新的真实失败样例、版本变化或用户方向调整后再评估'
  }
}
