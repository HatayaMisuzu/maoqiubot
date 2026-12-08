import type { ModelPricingConfig, ModelProtocol } from '../chat/model-compat.ts'
import type { ModelConfig } from '../chat/model-settings.ts'
import type { ContextSettings } from './settings.ts'

export type NormalizedUsage = {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cachedInputTokens?: number
  cacheCreationTokens?: number
  uncachedInputTokens?: number
  reasoningTokens?: number
  cacheHitRate?: number
  reported: boolean
}

export type EstimatedUsageCost = {
  estimated: true
  currency: string
  totalCost: number
  inputCost: number
  outputCost: number
  cacheReadCost?: number
  cacheWriteCost?: number
  partial: boolean
}

export const DEFAULT_CONTEXT_WINDOW = 256_000

export type BudgetCalculation = {
  modelId: string
  contextWindow: number
  contextWindowSource: 'configured' | 'default_256k' | 'derived_from_input_chars'
  outputReserve: number
  safetyMargin: number
  availableInputTokens: number
  availableInputChars: number
  softThresholdTokens: number
  hardThresholdTokens: number
  softThresholdChars: number
  hardThresholdChars: number
}

export type TokenMeasurement = {
  estimatedInputTokens: number
  estimatedChars: number
  imageTokens: number
  toolSchemaTokens: number
  reportedUsage: NormalizedUsage | null
  metricKind: 'reported' | 'exact' | 'estimated'
}

const numCount = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e12 ? Math.round(v) : null

const objOrNull = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

function sumNonNull(values: (number | null)[]): number | null {
  let seen = false
  let total = 0
  for (const v of values) {
    if (v !== null) {
      seen = true
      total += v
    }
  }
  return seen ? total : null
}

/**
 * Single authoritative token and cache usage normalizer across all protocols
 * (OpenAI Chat Completions, OpenAI Responses, DeepSeek compatible, Anthropic, Gemini)
 * and already-normalized internal usage objects.
 *
 * Rules:
 * - Anthropic total inputTokens = input_tokens (uncached) + cache_creation_input_tokens + cache_read_input_tokens.
 * - OpenAI/DeepSeek/Gemini inputTokens already include cached tokens; never double-count.
 * - Gemini outputTokens = candidatesTokenCount + thoughtsTokenCount (when thoughtsTokenCount is present).
 * - OpenAI reasoning_tokens are already included in completion_tokens / output_tokens; never double-count.
 * - Missing cache/reasoning fields remain omitted (unknown), NEVER coerced to 0.
 * - cacheHitRate is computed ONLY when both cachedInputTokens and positive inputTokens are known.
 */
export function normalizeUsage(raw: unknown, protocol?: ModelProtocol): NormalizedUsage {
  const u = objOrNull(raw)
  if (!u) return { inputTokens: null, outputTokens: null, totalTokens: null, reported: false }

  const promptDetails = objOrNull(u.prompt_tokens_details)
  const inputDetails = objOrNull(u.input_tokens_details)
  const completionDetails = objOrNull(u.completion_tokens_details)
  const outputDetails = objOrNull(u.output_tokens_details)

  const isAnthropic =
    protocol === 'anthropic' ||
    u.cache_creation_input_tokens !== undefined ||
    u.cache_read_input_tokens !== undefined
  const isGemini =
    protocol === 'gemini' ||
    u.promptTokenCount !== undefined ||
    u.candidatesTokenCount !== undefined ||
    u.totalTokenCount !== undefined ||
    u.cachedContentTokenCount !== undefined ||
    u.thoughtsTokenCount !== undefined

  let inputTokens: number | null = null
  let outputTokens: number | null = null
  let totalTokens: number | null = null
  let cachedInputTokens: number | null = null
  let cacheCreationTokens: number | null = null
  let uncachedInputTokens: number | null = null
  let reasoningTokens: number | null = null

  if (isAnthropic) {
    const rawUncached = numCount(u.input_tokens)
    cacheCreationTokens = numCount(u.cache_creation_input_tokens)
    cachedInputTokens = numCount(u.cache_read_input_tokens)
    uncachedInputTokens = rawUncached
    // Anthropic input_tokens excludes cache_creation and cache_read; sum all three for total input.
    if (rawUncached !== null || cacheCreationTokens !== null || cachedInputTokens !== null) {
      inputTokens = sumNonNull([rawUncached, cacheCreationTokens, cachedInputTokens])
    }
    outputTokens = numCount(u.output_tokens)
    totalTokens =
      inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : numCount(u.total_tokens)
  } else if (isGemini) {
    inputTokens = numCount(u.promptTokenCount)
    cachedInputTokens = numCount(u.cachedContentTokenCount)
    reasoningTokens = numCount(u.thoughtsTokenCount)
    const candidates = numCount(u.candidatesTokenCount)
    outputTokens =
      reasoningTokens !== null && candidates !== null
        ? candidates + reasoningTokens
        : candidates ?? reasoningTokens
    totalTokens =
      numCount(u.totalTokenCount) ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
    if (inputTokens !== null && cachedInputTokens !== null) {
      uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
    }
  } else if (protocol === 'openai-responses' || (u.input_tokens !== undefined && u.prompt_tokens === undefined)) {
    inputTokens = numCount(u.input_tokens)
    outputTokens = numCount(u.output_tokens)
    totalTokens =
      numCount(u.total_tokens) ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
    cachedInputTokens = numCount(inputDetails?.cached_tokens) ?? numCount(u.cachedInputTokens)
    reasoningTokens = numCount(outputDetails?.reasoning_tokens) ?? numCount(u.reasoningTokens)
    if (inputTokens !== null && cachedInputTokens !== null) {
      uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
    }
  } else if (
    protocol === 'openai-compatible' ||
    u.prompt_tokens !== undefined ||
    u.completion_tokens !== undefined ||
    u.prompt_cache_hit_tokens !== undefined ||
    u.prompt_cache_miss_tokens !== undefined
  ) {
    const deepseekHit = numCount(u.prompt_cache_hit_tokens)
    const deepseekMiss = numCount(u.prompt_cache_miss_tokens)
    inputTokens =
      numCount(u.prompt_tokens) ??
      (deepseekHit !== null || deepseekMiss !== null ? sumNonNull([deepseekHit, deepseekMiss]) : null)
    outputTokens = numCount(u.completion_tokens)
    totalTokens =
      numCount(u.total_tokens) ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
    cachedInputTokens =
      numCount(promptDetails?.cached_tokens) ??
      deepseekHit ??
      numCount(u.cachedInputTokens)
    reasoningTokens =
      numCount(completionDetails?.reasoning_tokens) ??
      numCount(u.reasoningTokens)
    if (deepseekMiss !== null) {
      uncachedInputTokens = deepseekMiss
    } else if (inputTokens !== null && cachedInputTokens !== null) {
      uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
    }
  } else {
    // Already-normalized internal shape (e.g. from codex_turn or stored receipt)
    inputTokens = numCount(u.inputTokens)
    outputTokens = numCount(u.outputTokens)
    totalTokens =
      numCount(u.totalTokens) ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
    cachedInputTokens = numCount(u.cachedInputTokens) ?? numCount(u.cached_input_tokens)
    cacheCreationTokens = numCount(u.cacheCreationTokens) ?? numCount(u.cache_creation_tokens)
    reasoningTokens = numCount(u.reasoningTokens) ?? numCount(u.reasoning_output_tokens)
    uncachedInputTokens =
      numCount(u.uncachedInputTokens) ??
      (inputTokens !== null && cachedInputTokens !== null
        ? Math.max(0, inputTokens - cachedInputTokens - (cacheCreationTokens ?? 0))
        : null)
  }

  const cacheHitRate =
    cachedInputTokens !== null && inputTokens !== null && inputTokens > 0
      ? Math.min(1, Math.max(0, cachedInputTokens / inputTokens))
      : null

  const reported = inputTokens !== null || outputTokens !== null || totalTokens !== null
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== null ? { cacheCreationTokens } : {}),
    ...(uncachedInputTokens !== null ? { uncachedInputTokens } : {}),
    ...(reasoningTokens !== null ? { reasoningTokens } : {}),
    ...(cacheHitRate !== null ? { cacheHitRate } : {}),
    reported
  }
}

export function accumulateUsage(prev: NormalizedUsage | null, next: NormalizedUsage): NormalizedUsage {
  if (!next.reported) return prev ?? next
  if (!prev || !prev.reported) return { ...next }
  const addOpt = (a: number | null | undefined, b: number | null | undefined): number | undefined => {
    const aOk = typeof a === 'number' && Number.isFinite(a)
    const bOk = typeof b === 'number' && Number.isFinite(b)
    if (!aOk && !bOk) return undefined
    return (aOk ? a : 0) + (bOk ? b : 0)
  }
  const inputTokens = addOpt(prev.inputTokens, next.inputTokens) ?? null
  const outputTokens = addOpt(prev.outputTokens, next.outputTokens) ?? null
  const totalTokens =
    addOpt(prev.totalTokens, next.totalTokens) ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
  const cachedInputTokens = addOpt(prev.cachedInputTokens, next.cachedInputTokens)
  const cacheCreationTokens = addOpt(prev.cacheCreationTokens, next.cacheCreationTokens)
  const uncachedInputTokens = addOpt(prev.uncachedInputTokens, next.uncachedInputTokens)
  const reasoningTokens = addOpt(prev.reasoningTokens, next.reasoningTokens)
  // Only compute aggregate cacheHitRate when BOTH operands reported cachedInputTokens (same denominator!).
  const sameDenominator =
    typeof prev.cachedInputTokens === 'number' &&
    typeof next.cachedInputTokens === 'number' &&
    typeof inputTokens === 'number' &&
    inputTokens > 0
  const cacheHitRate =
    sameDenominator && cachedInputTokens !== undefined
      ? Math.min(1, Math.max(0, cachedInputTokens / inputTokens))
      : undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    reported: true
  }
}

/**
 * Estimate API cost strictly from explicitly configured per-1M token rates.
 * Never guesses unknown pricing or mixes subscription quotas with API cost.
 */
export function estimateUsageCost(
  usage: NormalizedUsage | null | undefined,
  pricing: ModelPricingConfig | undefined
): EstimatedUsageCost | null {
  if (!usage?.reported || !pricing) return null
  if (typeof pricing.inputPer1M !== 'number' || typeof pricing.outputPer1M !== 'number') return null
  if (usage.inputTokens === null || usage.outputTokens === null) return null

  const cached = typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens : 0
  const created = typeof usage.cacheCreationTokens === 'number' ? usage.cacheCreationTokens : 0
  const uncached =
    typeof usage.uncachedInputTokens === 'number'
      ? usage.uncachedInputTokens
      : Math.max(0, usage.inputTokens - cached - created)

  let partial = false
  const inputCost = (uncached / 1_000_000) * pricing.inputPer1M
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputPer1M
  let cacheReadCost: number | undefined
  let cacheWriteCost: number | undefined

  if (cached > 0) {
    if (typeof pricing.cacheReadPer1M === 'number') {
      cacheReadCost = (cached / 1_000_000) * pricing.cacheReadPer1M
    } else {
      partial = true
    }
  }
  if (created > 0) {
    if (typeof pricing.cacheWritePer1M === 'number') {
      cacheWriteCost = (created / 1_000_000) * pricing.cacheWritePer1M
    } else {
      partial = true
    }
  }

  const totalCost = inputCost + outputCost + (cacheReadCost ?? 0) + (cacheWriteCost ?? 0)
  return {
    estimated: true,
    currency: pricing.currency || 'USD',
    totalCost: Number(totalCost.toFixed(6)),
    inputCost: Number(inputCost.toFixed(6)),
    outputCost: Number(outputCost.toFixed(6)),
    ...(cacheReadCost !== undefined ? { cacheReadCost: Number(cacheReadCost.toFixed(6)) } : {}),
    ...(cacheWriteCost !== undefined ? { cacheWriteCost: Number(cacheWriteCost.toFixed(6)) } : {}),
    partial
  }
}

/**
 * Conservative cross-script token estimator.
 * Never claims character length equals exact tokens.
 * Accounts for CJK (~0.85 tok/char conservatively), ASCII words (~0.30 tok/char),
 * JSON/code punctuation overhead (~0.45 tok/symbol), and structural framing.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let han = 0
  let punct = 0
  let other = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      han++
    } else if (
      code === 123 ||
      code === 125 ||
      code === 91 ||
      code === 93 ||
      code === 58 ||
      code === 44 ||
      code === 34 ||
      code === 92 ||
      code === 10 ||
      code === 60 ||
      code === 62
    ) {
      punct++
    } else {
      other++
    }
  }
  return Math.max(1, Math.ceil(han * 0.85 + punct * 0.45 + other / 3.2))
}

export function estimateValueTokens(value: unknown): number {
  if (value == null) return 0
  if (typeof value === 'string') return estimateTextTokens(value)
  try {
    return estimateTextTokens(JSON.stringify(value))
  } catch {
    return 0
  }
}

export function estimateImageTokens(attachments: { contentType?: string }[], visionEnabled: boolean): number {
  if (!visionEnabled || !attachments?.length) return 0
  const imageCount = attachments.filter(a => ['image/png', 'image/jpeg', 'image/webp'].includes(String(a.contentType ?? ''))).length
  // Conservative estimate per image when model vision tile sizing is unknown.
  return Math.min(imageCount, 3) * 1200
}

export function computeBudget(
  model: Pick<ModelConfig, 'id' | 'inputChars' | 'outputTokens' | 'contextWindow'> | null | undefined,
  settings: ContextSettings,
  fallbackInputChars?: number
): BudgetCalculation {
  const hasExplicitWindow =
    typeof model?.contextWindow === 'number' && Number.isSafeInteger(model.contextWindow) && model.contextWindow >= 1024
  const useLegacyChars =
    !hasExplicitWindow &&
    ((model != null && typeof model.inputChars === 'number' && Number.isFinite(model.inputChars) && model.inputChars > 0) ||
      (typeof fallbackInputChars === 'number' && Number.isFinite(fallbackInputChars) && fallbackInputChars > 0))

  let contextWindow: number
  let contextWindowSource: BudgetCalculation['contextWindowSource']
  let outputReserve: number
  let safetyMargin: number
  let availableInputTokens: number
  let availableInputChars: number

  if (hasExplicitWindow || !useLegacyChars) {
    contextWindow = hasExplicitWindow ? model!.contextWindow! : DEFAULT_CONTEXT_WINDOW
    contextWindowSource = hasExplicitWindow ? 'configured' : 'default_256k'
    const defaultOutputReserve = Math.min(16384, Math.max(1600, Math.round(contextWindow * 0.06)))
    const requestedOutput =
      typeof model?.outputTokens === 'number' && Number.isFinite(model.outputTokens) && model.outputTokens > 0
        ? model.outputTokens
        : defaultOutputReserve
    outputReserve = Math.max(256, Math.min(Math.floor(contextWindow * 0.25), Math.round(requestedOutput)))
    safetyMargin = Math.max(128, Math.min(16384, Math.round(contextWindow * 0.05)))
    availableInputTokens = Math.max(512, contextWindow - outputReserve - safetyMargin)
    // Dynamic char guardrail derived from actual token window (never capped by legacy 24k/50k inputChars).
    availableInputChars = Math.max(2048, Math.floor(availableInputTokens * 4))
  } else {
    const inputChars = model?.inputChars ?? fallbackInputChars!
    outputReserve = model?.outputTokens ?? 1600
    // Conservative char-to-token conversion for legacy models without configured contextWindow.
    const charsDerivedTokens = Math.max(1024, Math.floor(inputChars / 2.2))
    contextWindow = charsDerivedTokens + outputReserve + Math.max(256, Math.round(charsDerivedTokens * 0.08))
    contextWindowSource = 'derived_from_input_chars'
    safetyMargin = Math.max(128, Math.min(4096, Math.round(contextWindow * 0.05)))
    availableInputTokens = Math.max(512, contextWindow - outputReserve - safetyMargin)
    availableInputChars = inputChars
  }

  return {
    modelId: model?.id ?? 'codex',
    contextWindow,
    contextWindowSource,
    outputReserve,
    safetyMargin,
    availableInputTokens,
    availableInputChars,
    softThresholdTokens: Math.max(256, Math.floor(availableInputTokens * settings.softThresholdRatio)),
    hardThresholdTokens: Math.max(384, Math.floor(availableInputTokens * settings.hardThresholdRatio)),
    softThresholdChars: Math.max(1000, Math.floor(availableInputChars * settings.softThresholdRatio)),
    hardThresholdChars: Math.max(1500, Math.floor(availableInputChars * settings.hardThresholdRatio))
  }
}

export function specBudgetChars(
  model: Pick<ModelConfig, 'id' | 'inputChars' | 'outputTokens' | 'contextWindow'> | null | undefined,
  settings: ContextSettings,
  fallbackInputChars?: number
): number {
  const budget = computeBudget(model, settings, fallbackInputChars)
  return Math.max(12_000, Math.floor(budget.availableInputChars * 0.45))
}

export function isContextLengthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; status?: unknown; message?: unknown }
  if (e.code === 'context_length_exceeded') return true
  const msg = typeof e.message === 'string' ? e.message : ''
  return /context[_ -]?length|maximum context|max(?:imum)?[_ -]?tokens|token limit|prompt is too long|too many tokens|超出上下文长度/i.test(msg)
}
