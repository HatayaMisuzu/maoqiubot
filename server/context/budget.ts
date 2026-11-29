import type { ModelConfig } from '../chat/model-settings.ts'
import type { ContextSettings } from './settings.ts'

export type NormalizedUsage = {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  reported: boolean
}

export type BudgetCalculation = {
  modelId: string
  contextWindow: number
  contextWindowSource: 'configured' | 'derived_from_input_chars'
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
  const reported = input !== null || output !== null || total !== null
  return { inputTokens: input, outputTokens: output, totalTokens: total, reported }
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
  fallbackInputChars = 50000
): BudgetCalculation {
  const inputChars = model?.inputChars ?? fallbackInputChars
  const outputReserve = model?.outputTokens ?? 1600
  const hasExplicitWindow = typeof model?.contextWindow === 'number' && Number.isSafeInteger(model.contextWindow) && model.contextWindow >= 1024
  // Conservative char-to-token conversion when contextWindow is not configured: ~2.2 chars/token average for mixed CJK/JSON.
  const charsDerivedTokens = Math.max(1024, Math.floor(inputChars / 2.2))
  const contextWindow = hasExplicitWindow ? model!.contextWindow! : charsDerivedTokens + outputReserve + Math.max(256, Math.round(charsDerivedTokens * 0.08))
  const safetyMargin = Math.max(128, Math.min(2048, Math.round(contextWindow * 0.06)))
  const windowAvailable = Math.max(512, contextWindow - outputReserve - safetyMargin)
  // Always respect legacy inputChars limit as well so older model configs remain bounded and compatible.
  const availableInputTokens = hasExplicitWindow ? Math.min(windowAvailable, Math.max(512, Math.floor(inputChars / 1.5))) : windowAvailable
  const availableInputChars = hasExplicitWindow ? Math.min(inputChars, Math.floor(availableInputTokens * 3.2)) : inputChars
  return {
    modelId: model?.id ?? 'codex',
    contextWindow,
    contextWindowSource: hasExplicitWindow ? 'configured' : 'derived_from_input_chars',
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

export function isContextLengthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; status?: unknown; message?: unknown }
  if (e.code === 'context_length_exceeded') return true
  const msg = typeof e.message === 'string' ? e.message : ''
  return /context[_ -]?length|maximum context|max(?:imum)?[_ -]?tokens|token limit|prompt is too long|too many tokens|超出上下文长度/i.test(msg)
}
