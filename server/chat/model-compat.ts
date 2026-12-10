import { createHash } from 'node:crypto'
import { fail } from '../db/primitives.ts'

export const modelProtocols = ['openai-compatible', 'openai-responses', 'anthropic', 'gemini'] as const
export type ModelProtocol = (typeof modelProtocols)[number]

export type ModelAuthMode = 'protocol-default' | 'bearer' | 'raw-header' | 'none'
export type ModelAuthConfig = {
  mode: ModelAuthMode
  headerName?: string
  prefix?: string
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ModelReasoningConfig = {
  enabled?: boolean
  effort?: ReasoningEffort
  budgetTokens?: number
  thinkingType?: 'enabled' | 'adaptive' | 'disabled'
  includeThoughts?: boolean
  preserveReasoningContent?: boolean
}

export type ModelSamplingConfig = {
  topP?: number
  topK?: number
  presencePenalty?: number
  frequencyPenalty?: number
  stop?: string[]
  seed?: number
}

export type ModelCompatConfig = {
  streamOptions?: 'auto' | 'enabled' | 'disabled'
  parallelToolCalls?: 'auto' | 'enabled' | 'disabled' | 'omit'
  store?: 'false' | 'omit'
  toolSchemaMode?: 'standard' | 'clean'
  reasoningFieldName?: string
}

export type ModelPricingConfig = {
  inputPer1M?: number
  outputPer1M?: number
  cacheReadPer1M?: number
  cacheWritePer1M?: number
  currency?: string
}

export type ModelCacheConfig = {
  mode?: 'auto' | 'enabled' | 'disabled'
  promptCacheKey?: boolean
  anthropicTtl?: '5m' | '1h'
  pricing?: ModelPricingConfig
}

export const VISION_PROBE_VERSION = 2

export type ModelProbeStatus = 'pass' | 'fail' | 'partial' | 'unknown'
export type ModelProbeEvidence = {
  capability: string
  status: ModelProbeStatus
  ok: boolean
  testedAt: string
  model: string
  configFingerprint: string
  probeVersion?: number
  reportedModel?: string | null
  detail?: string
  errorCode?: string
  usage?: {
    inputTokens: number | null
    outputTokens: number | null
    totalTokens: number | null
    cachedInputTokens?: number | null
    cacheCreationTokens?: number | null
    reasoningTokens?: number | null
  }
  cacheHitObserved?: boolean | null
  reasoningObserved?: boolean | null
}

export type ModelProviderPreset = {
  id: string
  name: string
  protocol: ModelProtocol
  baseUrl: string
  chatPath?: string
  modelsPath?: string
  defaultHeaders?: Record<string, string>
  outputLimitField?: 'max_completion_tokens' | 'max_tokens'
  compat?: ModelCompatConfig
  reasoning?: Partial<ModelReasoningConfig>
  cache?: Partial<ModelCacheConfig>
  notes: string
}

// Presets only provide suggested defaults; users may override any field and configure arbitrary unknown models.
export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = [
  {
    id: 'openai',
    name: 'OpenAI（Responses）',
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    chatPath: '/responses',
    modelsPath: '/models',
    compat: { store: 'false', parallelToolCalls: 'auto' },
    cache: { mode: 'auto', promptCacheKey: true },
    notes: '官方 OpenAI Responses 接口；支持 prompt_cache_key、reasoning 与原生工具调用。'
  },
  {
    id: 'openai-chat',
    name: 'OpenAI（Chat Completions）',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    outputLimitField: 'max_completion_tokens',
    compat: { streamOptions: 'auto', parallelToolCalls: 'auto' },
    notes: '标准 OpenAI Chat Completions 接口。'
  },
  {
    id: 'anthropic',
    name: 'Anthropic Messages',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    chatPath: '/messages',
    modelsPath: '/models',
    defaultHeaders: { 'anthropic-version': '2023-06-01' },
    cache: { mode: 'auto' },
    notes: '官方 Anthropic Messages 接口；支持 thinking/signature 块与 cache_control 断点。'
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    chatPath: '/models/{model}',
    modelsPath: '/models',
    compat: { toolSchemaMode: 'clean' },
    notes: 'Google Gemini 原生接口；支持 thinkingConfig 与 thoughtSignature 工具闭环回放。'
  },
  {
    id: 'deepseek',
    name: 'DeepSeek（OpenAI 兼容）',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    outputLimitField: 'max_tokens',
    reasoning: { preserveReasoningContent: true },
    compat: { streamOptions: 'auto', parallelToolCalls: 'auto' },
    notes: 'DeepSeek 兼容接口；推理模型工具闭环自动保留 reasoning_content，并核算 prompt_cache_hit_tokens。'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter（OpenAI 兼容）',
    protocol: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    defaultHeaders: { 'x-title': 'MaoQiu Workbench' },
    outputLimitField: 'max_tokens',
    compat: { streamOptions: 'auto', parallelToolCalls: 'auto' },
    notes: 'OpenRouter 聚合网关；可按需在请求头填写 HTTP-Referer 与 X-Title。'
  },
  {
    id: 'kimi',
    name: 'Kimi / Moonshot（OpenAI 兼容）',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    outputLimitField: 'max_tokens',
    reasoning: { preserveReasoningContent: true },
    compat: { streamOptions: 'auto', parallelToolCalls: 'auto' },
    notes: 'Moonshot / Kimi 兼容接口；支持 reasoning_content 回放。'
  },
  {
    id: 'minimax',
    name: 'MiniMax（OpenAI 兼容）',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.minimax.chat/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    outputLimitField: 'max_tokens',
    compat: { streamOptions: 'auto', parallelToolCalls: 'omit' },
    notes: 'MiniMax 兼容接口；默认省略 parallel_tool_calls 以减少网关拒绝。'
  },
  {
    id: 'local',
    name: '本机模型（Ollama / vLLM / LM Studio）',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    outputLimitField: 'max_tokens',
    compat: { streamOptions: 'auto', parallelToolCalls: 'omit' },
    notes: '本机 OpenAI 兼容服务；省略易报错的可选字段，按需在探测后启用工具或流式。'
  },
  {
    id: 'openai-compatible',
    name: '通用 OpenAI 兼容网关',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    outputLimitField: 'max_completion_tokens',
    compat: { streamOptions: 'auto', parallelToolCalls: 'auto' },
    notes: '任意 OpenAI Chat Completions 兼容端点，所有参数与扩展头均可自由调整。'
  }
]

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,80}$/
const HEADER_VALUE_RE = /^[\x20-\x7e]{0,512}$/
const SECRET_HEADER_VALUE_RE = /^[\x20-\x7e]{1,4096}$/
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// Transport, framing, connection, and security-boundary headers cannot be configured by users.
export const FORBIDDEN_TRANSPORT_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
  'cookie',
  'set-cookie',
  'content-type',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'via',
  'expect',
  'origin',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user'
])

// Auth-like headers must not be stored in plaintext ordinary `headers`.
export const SENSITIVE_AUTH_HEADER_NAMES = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-secret-key',
  'x-secret-token'
])

export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.toLowerCase()
  if (SENSITIVE_AUTH_HEADER_NAMES.has(lower)) return true
  return /(?:^|[-_])(?:api[-_]?key|auth(?:orization)?|token|secret|password|credential)(?:$|[-_])/i.test(lower)
}

export function validateHeaderName(raw: unknown, opts: { allowSensitive?: boolean; label?: string } = {}): string {
  const label = opts.label ?? '自定义请求头名称'
  if (typeof raw !== 'string') fail(`${label}无效`)
  const trimmed = raw.trim()
  if (!trimmed || !HEADER_TOKEN_RE.test(trimmed)) fail(`${label}格式无效：${trimmed.slice(0, 40)}`)
  const lower = trimmed.toLowerCase()
  if (FORBIDDEN_TRANSPORT_HEADERS.has(lower)) fail(`禁止覆盖受保护的传输或安全请求头：${trimmed}`)
  if (!opts.allowSensitive && isSensitiveHeaderName(lower)) {
    fail(`敏感认证请求头「${trimmed}」须通过受保护密钥或认证配置填写，不能保存在普通请求头中`)
  }
  return lower
}

export function validatePlainHeaders(raw: unknown, opts: { strict?: boolean } = {}): Record<string, string> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('自定义请求头格式无效')
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 32) fail('自定义请求头数量不能超过 32 项')
  const result: Record<string, string> = {}
  for (const [rawKey, rawVal] of entries) {
    if (DANGEROUS_KEYS.has(rawKey)) fail('自定义请求头包含非法字段名')
    if (opts.strict === false) {
      const trimmed = rawKey.trim()
      if (!trimmed || !HEADER_TOKEN_RE.test(trimmed)) continue
      const lower = trimmed.toLowerCase()
      if (FORBIDDEN_TRANSPORT_HEADERS.has(lower) || isSensitiveHeaderName(lower)) continue
      if (typeof rawVal !== 'string' || !HEADER_VALUE_RE.test(rawVal)) continue
      result[lower] = rawVal
      continue
    }
    const lower = validateHeaderName(rawKey, { allowSensitive: false })
    if (Object.hasOwn(result, lower)) fail(`自定义请求头存在大小写重复冲突：${rawKey}`)
    if (typeof rawVal !== 'string' || !HEADER_VALUE_RE.test(rawVal)) {
      fail(`请求头「${rawKey}」的值须为不超过 512 字符的可打印 ASCII 文本且不含换行`)
    }
    result[lower] = rawVal
  }
  return result
}

export function validateSecretHeadersInput(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('受保护认证请求头格式无效')
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 16) fail('受保护认证请求头数量不能超过 16 项')
  const result: Record<string, string> = {}
  for (const [rawKey, rawVal] of entries) {
    if (DANGEROUS_KEYS.has(rawKey)) fail('受保护认证请求头包含非法字段名')
    const lower = validateHeaderName(rawKey, { allowSensitive: true, label: '受保护认证请求头名称' })
    if (Object.hasOwn(result, lower)) fail(`受保护认证请求头存在大小写重复冲突：${rawKey}`)
    if (typeof rawVal !== 'string' || !SECRET_HEADER_VALUE_RE.test(rawVal)) {
      fail(`受保护认证请求头「${rawKey}」的值须为非空可打印 ASCII 文本（不超过 4096 字符）`)
    }
    result[lower] = rawVal
  }
  return result
}

export function validateSecretHeaderEnvs(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('受保护请求头环境变量映射格式无效')
  const entries = Object.entries(raw as Record<string, unknown>)
  if (!entries.length) return undefined
  if (entries.length > 16) fail('受保护请求头环境变量映射数量不能超过 16 项')
  const result: Record<string, string> = {}
  for (const [rawKey, rawEnv] of entries) {
    if (DANGEROUS_KEYS.has(rawKey)) fail('受保护请求头环境变量映射包含非法字段名')
    const lower = validateHeaderName(rawKey, { allowSensitive: true, label: '受保护认证请求头名称' })
    if (Object.hasOwn(result, lower)) fail(`受保护请求头环境变量存在大小写重复冲突：${rawKey}`)
    if (typeof rawEnv !== 'string' || !/^MAOQIU_MODEL_(?:KEY|HEADER)_[A-Z0-9_]{1,80}$/.test(rawEnv)) {
      fail(`请求头「${rawKey}」的环境变量须以 MAOQIU_MODEL_KEY_ 或 MAOQIU_MODEL_HEADER_ 开头`)
    }
    result[lower] = rawEnv
  }
  return result
}

export function validateAuthConfig(raw: unknown): ModelAuthConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('认证方式配置格式无效')
  const obj = raw as Record<string, unknown>
  const mode = (obj.mode ?? 'protocol-default') as ModelAuthMode
  if (!['protocol-default', 'bearer', 'raw-header', 'none'].includes(mode)) fail('不支持该认证方式')
  if (mode === 'protocol-default' || mode === 'none') {
    if (obj.headerName != null && obj.headerName !== '') fail('当前认证方式不需要指定自定义认证头名称')
    if (obj.prefix != null && obj.prefix !== '') fail('当前认证方式不需要指定认证前缀')
    return mode === 'protocol-default' ? undefined : { mode }
  }
  let headerName: string | undefined
  if (obj.headerName != null && String(obj.headerName).trim() !== '') {
    headerName = validateHeaderName(obj.headerName, { allowSensitive: true, label: '自定义认证头名称' })
  } else if (mode === 'raw-header') {
    fail('raw-header 认证方式必须指定自定义认证头名称')
  }
  let prefix: string | undefined
  if (obj.prefix != null && obj.prefix !== '') {
    if (typeof obj.prefix !== 'string' || obj.prefix.length > 64 || !/^[\x20-\x7e]+$/.test(obj.prefix)) {
      fail('认证前缀须为不超过 64 字符的可打印 ASCII 文本')
    }
    prefix = obj.prefix
  }
  return {
    mode,
    ...(headerName ? { headerName } : {}),
    ...(prefix ? { prefix } : {})
  }
}

const REASONING_EFFORTS = new Set<ReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export function validateReasoningConfig(raw: unknown): ModelReasoningConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('推理配置格式无效')
  const obj = raw as Record<string, unknown>
  const out: ModelReasoningConfig = {}
  if (obj.enabled !== undefined && obj.enabled !== null) {
    if (typeof obj.enabled !== 'boolean') fail('推理启用开关须为布尔值')
    out.enabled = obj.enabled
  }
  if (obj.effort !== undefined && obj.effort !== null && obj.effort !== '') {
    if (typeof obj.effort !== 'string' || !REASONING_EFFORTS.has(obj.effort as ReasoningEffort)) {
      fail('不支持该推理强度档位')
    }
    out.effort = obj.effort as ReasoningEffort
  }
  if (obj.budgetTokens !== undefined && obj.budgetTokens !== null && obj.budgetTokens !== '') {
    if (typeof obj.budgetTokens !== 'number' || !Number.isSafeInteger(obj.budgetTokens) || obj.budgetTokens < 0 || obj.budgetTokens > 200000) {
      fail('思考预算令牌数须为 0 到 200000 的整数')
    }
    out.budgetTokens = obj.budgetTokens
  }
  if (obj.thinkingType !== undefined && obj.thinkingType !== null && obj.thinkingType !== '') {
    if (!['enabled', 'adaptive', 'disabled'].includes(String(obj.thinkingType))) {
      fail('不支持该思考模式类型')
    }
    out.thinkingType = obj.thinkingType as ModelReasoningConfig['thinkingType']
  }
  if (obj.includeThoughts !== undefined && obj.includeThoughts !== null) {
    if (typeof obj.includeThoughts !== 'boolean') fail('includeThoughts 须为布尔值')
    out.includeThoughts = obj.includeThoughts
  }
  if (obj.preserveReasoningContent !== undefined && obj.preserveReasoningContent !== null) {
    if (typeof obj.preserveReasoningContent !== 'boolean') fail('preserveReasoningContent 须为布尔值')
    out.preserveReasoningContent = obj.preserveReasoningContent
  }
  return Object.keys(out).length ? out : undefined
}

export function validateSamplingConfig(raw: unknown): ModelSamplingConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('采样参数格式无效')
  const obj = raw as Record<string, unknown>
  const out: ModelSamplingConfig = {}
  if (obj.topP != null && obj.topP !== '') {
    if (typeof obj.topP !== 'number' || !Number.isFinite(obj.topP) || obj.topP < 0 || obj.topP > 1) fail('topP 须在 0 与 1 之间')
    out.topP = obj.topP
  }
  if (obj.topK != null && obj.topK !== '') {
    if (typeof obj.topK !== 'number' || !Number.isSafeInteger(obj.topK) || obj.topK < 1 || obj.topK > 1000) fail('topK 须为 1 到 1000 的整数')
    out.topK = obj.topK
  }
  if (obj.presencePenalty != null && obj.presencePenalty !== '') {
    if (typeof obj.presencePenalty !== 'number' || !Number.isFinite(obj.presencePenalty) || obj.presencePenalty < -2 || obj.presencePenalty > 2) {
      fail('presencePenalty 须在 -2 与 2 之间')
    }
    out.presencePenalty = obj.presencePenalty
  }
  if (obj.frequencyPenalty != null && obj.frequencyPenalty !== '') {
    if (typeof obj.frequencyPenalty !== 'number' || !Number.isFinite(obj.frequencyPenalty) || obj.frequencyPenalty < -2 || obj.frequencyPenalty > 2) {
      fail('frequencyPenalty 须在 -2 与 2 之间')
    }
    out.frequencyPenalty = obj.frequencyPenalty
  }
  if (obj.seed != null && obj.seed !== '') {
    if (typeof obj.seed !== 'number' || !Number.isSafeInteger(obj.seed) || obj.seed < 0 || obj.seed > 2147483647) fail('seed 须为有效非负整数')
    out.seed = obj.seed
  }
  if (obj.stop != null) {
    if (!Array.isArray(obj.stop) || obj.stop.length > 8 || !obj.stop.every(s => typeof s === 'string' && s.length > 0 && s.length <= 128)) {
      fail('stop 须为最多 8 条非空停止词字符串')
    }
    if (obj.stop.length) out.stop = obj.stop
  }
  return Object.keys(out).length ? out : undefined
}

export function validateCompatConfig(raw: unknown): ModelCompatConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('兼容开关格式无效')
  const obj = raw as Record<string, unknown>
  const out: ModelCompatConfig = {}
  if (obj.streamOptions != null && obj.streamOptions !== '') {
    if (!['auto', 'enabled', 'disabled'].includes(String(obj.streamOptions))) fail('streamOptions 须为 auto/enabled/disabled')
    out.streamOptions = obj.streamOptions as ModelCompatConfig['streamOptions']
  }
  if (obj.parallelToolCalls != null && obj.parallelToolCalls !== '') {
    if (!['auto', 'enabled', 'disabled', 'omit'].includes(String(obj.parallelToolCalls))) {
      fail('parallelToolCalls 须为 auto/enabled/disabled/omit')
    }
    out.parallelToolCalls = obj.parallelToolCalls as ModelCompatConfig['parallelToolCalls']
  }
  if (obj.store != null && obj.store !== '') {
    if (!['false', 'omit'].includes(String(obj.store))) fail('Responses store 仅允许 false 或 omit，禁止开启远端持久化')
    out.store = obj.store as ModelCompatConfig['store']
  }
  if (obj.toolSchemaMode != null && obj.toolSchemaMode !== '') {
    if (!['standard', 'clean'].includes(String(obj.toolSchemaMode))) fail('toolSchemaMode 须为 standard 或 clean')
    out.toolSchemaMode = obj.toolSchemaMode as ModelCompatConfig['toolSchemaMode']
  }
  if (obj.reasoningFieldName != null && obj.reasoningFieldName !== '') {
    if (typeof obj.reasoningFieldName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(obj.reasoningFieldName)) {
      fail('reasoningFieldName 须为合法字段名')
    }
    out.reasoningFieldName = obj.reasoningFieldName
  }
  return Object.keys(out).length ? out : undefined
}

export function validateCacheConfig(raw: unknown): ModelCacheConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('缓存配置格式无效')
  const obj = raw as Record<string, unknown>
  const out: ModelCacheConfig = {}
  if (obj.mode != null && obj.mode !== '') {
    if (!['auto', 'enabled', 'disabled'].includes(String(obj.mode))) fail('缓存模式须为 auto/enabled/disabled')
    out.mode = obj.mode as ModelCacheConfig['mode']
  }
  if (obj.promptCacheKey !== undefined && obj.promptCacheKey !== null) {
    if (typeof obj.promptCacheKey !== 'boolean') fail('promptCacheKey 须为布尔值')
    out.promptCacheKey = obj.promptCacheKey
  }
  if (obj.anthropicTtl != null && obj.anthropicTtl !== '') {
    if (!['5m', '1h'].includes(String(obj.anthropicTtl))) fail('Anthropic 缓存 TTL 仅支持 5m 或 1h')
    out.anthropicTtl = obj.anthropicTtl as ModelCacheConfig['anthropicTtl']
  }
  if (obj.pricing != null) {
    if (typeof obj.pricing !== 'object' || Array.isArray(obj.pricing)) fail('价格配置格式无效')
    const p = obj.pricing as Record<string, unknown>
    const pricing: ModelPricingConfig = {}
    for (const key of ['inputPer1M', 'outputPer1M', 'cacheReadPer1M', 'cacheWritePer1M'] as const) {
      if (p[key] != null && p[key] !== '') {
        if (typeof p[key] !== 'number' || !Number.isFinite(p[key]) || (p[key] as number) < 0 || (p[key] as number) > 100000) {
          fail(`${key} 须为 0 到 100000 之间的非负数值`)
        }
        pricing[key] = p[key] as number
      }
    }
    if (p.currency != null && p.currency !== '') {
      if (typeof p.currency !== 'string' || !/^[A-Za-z¥$€£]{1,8}$/.test(p.currency.trim())) fail('币种格式无效')
      pricing.currency = p.currency.trim()
    }
    if (Object.keys(pricing).length) out.pricing = pricing
  }
  return Object.keys(out).length ? out : undefined
}

// Host-controlled top-level body fields that extraBody MUST NOT overwrite or inject.
export const PROTECTED_BODY_FIELDS = new Set([
  'model',
  'messages',
  'input',
  'contents',
  'system',
  'instructions',
  'systemInstruction',
  'tools',
  'functions',
  'function_call',
  'stream',
  'store',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'api_key',
  'apiKey',
  'authorization',
  'headers',
  'previous_response_id',
  'background',
  'prompt',
  'mcp_servers',
  'code_execution',
  'web_search',
  'containers'
])

// Fields that MUST NOT be deleted via omitBodyFields.
export const REQUIRED_CORE_BODY_FIELDS = new Set([
  'model',
  'messages',
  'input',
  'contents',
  'system',
  'instructions',
  'systemInstruction',
  'stream',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens'
])

function validateExtraValue(value: unknown, depth: number, path: string): void {
  if (depth > 6) fail(`自定义请求体扩展嵌套层级过深：${path}`)
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    if (typeof value === 'string' && value.length > 4096) fail(`自定义请求体字段值过长：${path}`)
    return
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`自定义请求体数值无效：${path}`)
    return
  }
  if (Array.isArray(value)) {
    if (value.length > 64) fail(`自定义请求体数组过长：${path}`)
    for (let i = 0; i < value.length; i++) validateExtraValue(value[i], depth + 1, `${path}[${i}]`)
    return
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > 40) fail(`自定义请求体对象键数过多：${path}`)
    for (const [k, v] of entries) {
      if (DANGEROUS_KEYS.has(k)) fail(`自定义请求体包含非法键名：${k}`)
      if (path === 'generationConfig' && k === 'maxOutputTokens') {
        fail('自定义请求体禁止覆盖 generationConfig.maxOutputTokens')
      }
      validateExtraValue(v, depth + 1, path ? `${path}.${k}` : k)
    }
    return
  }
  fail(`自定义请求体包含不支持的值类型：${path}`)
}

export function validateExtraBody(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('自定义请求体扩展须为 JSON 对象')
  const obj = raw as Record<string, unknown>
  const entries = Object.entries(obj)
  if (!entries.length) return undefined
  if (entries.length > 40) fail('自定义请求体扩展顶层字段不能超过 40 个')
  for (const [key, value] of entries) {
    if (DANGEROUS_KEYS.has(key)) fail(`自定义请求体包含非法键名：${key}`)
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key)) fail(`自定义请求体字段名格式无效：${key}`)
    if (PROTECTED_BODY_FIELDS.has(key)) {
      fail(`自定义请求体禁止覆盖宿主受控字段：${key}`)
    }
    validateExtraValue(value, 1, key)
  }
  const encoded = JSON.stringify(obj)
  if (encoded.length > 16384) fail('自定义请求体扩展大小不能超过 16KB')
  return JSON.parse(encoded) as Record<string, unknown>
}

export function validateOmitBodyFields(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) fail('禁发请求体字段列表须为字符串数组')
  if (!raw.length) return undefined
  if (raw.length > 32) fail('禁发请求体字段列表最多 32 项')
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(item.trim())) {
      fail(`禁发请求体字段名格式无效：${String(item)}`)
    }
    const field = item.trim()
    if (DANGEROUS_KEYS.has(field) || REQUIRED_CORE_BODY_FIELDS.has(field)) {
      fail(`禁止移除核心宿主控制字段：${field}`)
    }
    if (!seen.has(field)) {
      seen.add(field)
      out.push(field)
    }
  }
  return out
}

export function modelConfigFingerprint(model: {
  protocol: string
  baseUrl: string
  chatPath: string
  model: string
  auth?: ModelAuthConfig
  headers?: Record<string, string>
  secretHeaderNames?: string[]
  secretHeaderEnvs?: Record<string, string>
  outputLimitField?: string
  reasoning?: ModelReasoningConfig
  compat?: ModelCompatConfig
  cache?: ModelCacheConfig
  extraBody?: Record<string, unknown>
  omitBodyFields?: string[]
}): string {
  const headerKeys = Object.keys(model.headers ?? {}).sort()
  const secretKeys = [...(model.secretHeaderNames ?? []), ...Object.keys(model.secretHeaderEnvs ?? {})].sort()
  return createHash('sha256')
    .update(
      JSON.stringify({
        protocol: model.protocol,
        baseUrl: model.baseUrl,
        chatPath: model.chatPath,
        model: model.model,
        auth: model.auth ?? null,
        headerKeys,
        secretKeys,
        outputLimitField: model.outputLimitField ?? null,
        reasoning: model.reasoning ?? null,
        compat: model.compat ?? null,
        cache: model.cache ? { mode: model.cache.mode, promptCacheKey: model.cache.promptCacheKey, anthropicTtl: model.cache.anthropicTtl } : null,
        extraBody: model.extraBody ?? null,
        omitBodyFields: model.omitBodyFields ?? null
      })
    )
    .digest('hex')
    .slice(0, 20)
}
