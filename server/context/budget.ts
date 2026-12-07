import type { ModelConfig } from '../chat/model-settings.ts'
import type { ContextSettings } from './settings.ts'

export type NormalizedUsage = {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cachedInputTokens?: number
  reported: boolean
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

export function normalizeUsage(raw: unknown): NormalizedUsage {
  if (!raw || typeof raw !== 'object') return { inputTokens: null, outputTokens: null, totalTokens: null, reported: false }
  const u = raw as Record<string, unknown>
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null
  const input = num(u.prompt_tokens) ?? num(u.input_tokens) ?? num(u.promptTokenCount) ?? num(u.inputTokens)
  const output = num(u.completion_tokens) ?? num(u.output_tokens) ?? num(u.candidatesTokenCount) ?? num(u.outputTokens)
  const total = num(u.total_tokens) ?? num(u.totalTokenCount) ?? num(u.totalTokens) ?? (input !== null && output !== null ? input + output : null)
  const promptDetails = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' ? u.prompt_tokens_details as Record<string, unknown> : null
  const inputDetails = u.input_tokens_details && typeof u.input_tokens_details === 'object' ? u.input_tokens_details as Record<string, unknown> : null
  const cachedInputTokens = num(promptDetails?.cached_tokens) ?? num(inputDetails?.cached_tokens) ?? num(u.cache_read_input_tokens) ?? num(u.cachedContentTokenCount) ?? num(u.cachedInputTokens)
  const reported = input !== null || output !== null || total !== null
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    reported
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
    if ((code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF) || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF)) {
      han++
    } else if (code === 123 || code === 125 || code === 91 || code === 93 || code === 58 || code === 44 || code === 34 || code === 92 || code === 10 || code === 60 || code === 62) {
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
  const hasExplicitWindow = typeof model?.contextWindow === 'number' && Number.isSafeInteger(model.contextWindow) && model.contextWindow >= 1024
  const useLegacyChars = !hasExplicitWindow && (
    (model != null && typeof model.inputChars === 'number' && Number.isFinite(model.inputChars) && model.inputChars > 0) ||
    (typeof fallbackInputChars === 'number' && Number.isFinite(fallbackInputChars) && fallbackInputChars > 0)
  )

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
    const requestedOutput = typeof model?.outputTokens === 'number' && Number.isFinite(model.outputTokens) && model.outputTokens > 0
      ? model.outputTokens : defaultOutputReserve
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
