import { randomUUID } from 'node:crypto'
import { fail } from '../db/primitives.ts'
import { PROTECTED_BODY_FIELDS, REQUIRED_CORE_BODY_FIELDS } from './model-compat.ts'
import type { ModelConfig } from './model-settings.ts'
import type { ChatAttachment, ChatToolDefinition, HistoryMessage, ProtocolReplayData, ToolCall, ToolExchange } from './provider.ts'

type Body = Record<string, unknown>
export type GenerationRuntimeOptions = {
  omitFields?: readonly string[]
  overrideOutputLimitField?: 'max_completion_tokens' | 'max_tokens'
  disableCacheControl?: boolean
  cleanToolSchema?: boolean
}
type Input = {
  system: string
  user: string
  images: ChatAttachment[]
  tools: ChatToolDefinition[]
  exchanges: ToolExchange[]
  stream: boolean
  structured?: object
  history?: HistoryMessage[]
  cacheKey?: string
  runtime?: GenerationRuntimeOptions
}
type Output = {
  text: string
  call?: ToolCall
  calls?: ToolCall[]
  usage?: unknown
  reportedModel?: unknown
  reasoningObserved?: boolean
}

const json = (value: unknown) => JSON.stringify(value ?? null)
const imageUrl = (image: ChatAttachment) => 'data:' + image.contentType + ';base64,' + image.data

export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = canonicalizeValue(v)
    }
    return out
  }
  return value
}

const CLEAN_SCHEMA_STRIP = new Set(['$schema', '$id', '$comment', 'title', 'examples', 'default', 'additionalProperties'])
function normalizeToolSchema(schema: unknown, clean: boolean): unknown {
  if (Array.isArray(schema)) return schema.map(item => normalizeToolSchema(item, clean))
  if (!schema || typeof schema !== 'object') return schema
  const src = schema as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(src).sort()) {
    if (clean && CLEAN_SCHEMA_STRIP.has(key)) continue
    const val = src[key]
    if (val === undefined) continue
    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const props: Record<string, unknown> = {}
      for (const propKey of Object.keys(val as Record<string, unknown>).sort()) {
        props[propKey] = normalizeToolSchema((val as Record<string, unknown>)[propKey], clean)
      }
      out.properties = props
    } else {
      out[key] = normalizeToolSchema(val, clean)
    }
  }
  return out
}

const nativeTools = (tools: ChatToolDefinition[], clean: boolean) =>
  tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters: normalizeToolSchema(parameters, clean) as object
  }))

function normalizeHistory(history?: HistoryMessage[]): HistoryMessage[] {
  if (!Array.isArray(history) || !history.length) return []
  const merged: HistoryMessage[] = []
  for (const item of history) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (!text) continue
    const prev = merged.at(-1)
    if (prev && prev.role === item.role) prev.text += '\n\n' + text
    else merged.push({ role: item.role, text })
  }
  return merged
}

function anthropicHistory(history: HistoryMessage[], cacheControl?: Record<string, unknown>) {
  const turns = normalizeHistory(history)
  while (turns.length && turns[0].role !== 'user') turns.shift()
  if (turns.length && turns.at(-1)!.role === 'user') turns.pop()
  return turns.map((turn, index) => ({
    role: turn.role,
    content: [
      {
        type: 'text',
        text: turn.text,
        ...(cacheControl && index === turns.length - 1 && turns.length >= 2 ? { cache_control: cacheControl } : {})
      }
    ]
  }))
}

function geminiHistory(history: HistoryMessage[]) {
  const turns = normalizeHistory(history)
  while (turns.length && turns[0].role !== 'user') turns.shift()
  if (turns.length && turns.at(-1)!.role === 'user') turns.pop()
  return turns.map(turn => ({
    role: turn.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: turn.text }]
  }))
}

function setHeaderCaseInsensitive(target: Record<string, string>, name: string, value: string) {
  const lower = name.toLowerCase()
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lower && existing !== name) delete target[existing]
  }
  target[name] = value
}

export function protocolHeaders(
  model: ModelConfig,
  key?: string,
  secretHeaders?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (model.protocol === 'anthropic') {
    setHeaderCaseInsensitive(headers, 'anthropic-version', '2023-06-01')
  }
  for (const [k, v] of Object.entries(model.headers ?? {})) {
    setHeaderCaseInsensitive(headers, k, v)
  }
  const authMode = model.auth?.mode ?? 'protocol-default'
  if (key && authMode !== 'none') {
    if (authMode === 'bearer') {
      setHeaderCaseInsensitive(headers, model.auth?.headerName || 'Authorization', 'Bearer ' + key)
    } else if (authMode === 'raw-header' && model.auth?.headerName) {
      setHeaderCaseInsensitive(headers, model.auth.headerName, (model.auth.prefix ?? '') + key)
    } else if (model.protocol === 'anthropic') {
      setHeaderCaseInsensitive(headers, 'x-api-key', key)
    } else if (model.protocol === 'gemini') {
      setHeaderCaseInsensitive(headers, 'x-goog-api-key', key)
    } else {
      setHeaderCaseInsensitive(headers, 'Authorization', 'Bearer ' + key)
    }
  }
  if (secretHeaders) {
    for (const [k, v] of Object.entries(secretHeaders)) {
      if (v) setHeaderCaseInsensitive(headers, k, v)
    }
  }
  return headers
}

function groupExchanges(exchanges: ToolExchange[]): ToolExchange[][] {
  const groups: ToolExchange[][] = []
  for (const ex of exchanges) {
    const batchId = ex.call.batchId
    const prev = groups.at(-1)
    if (batchId && prev && prev[0]?.call.batchId === batchId) {
      prev.push(ex)
    } else {
      groups.push([ex])
    }
  }
  return groups
}

function usableReplay(call: ToolCall, model: ModelConfig): ProtocolReplayData | null {
  if (call.replay) {
    if (call.replay.protocol !== model.protocol) return null
    if (call.replay.model && call.replay.model !== model.model) return null
    return call.replay
  }
  return null
}

function isErrorToolResult(result: unknown): boolean {
  return Boolean(result && typeof result === 'object' && !Array.isArray(result) && (result as { ok?: unknown }).ok === false)
}

function parseJsonOrObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {}
  return {}
}

function deleteBodyField(body: Body, fieldPath: string) {
  if (!fieldPath || REQUIRED_CORE_BODY_FIELDS.has(fieldPath)) return
  if (!fieldPath.includes('.')) {
    delete body[fieldPath]
    return
  }
  const parts = fieldPath.split('.')
  if (parts.some(p => p === '__proto__' || p === 'constructor' || p === 'prototype')) return
  let cursor: any = body
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cursor || typeof cursor !== 'object') return
    cursor = cursor[parts[i]]
  }
  const leaf = parts.at(-1)!
  if (parts[0] === 'generationConfig' && leaf === 'maxOutputTokens') return
  if (cursor && typeof cursor === 'object') delete cursor[leaf]
}

function applyExtensionsAndOmits(body: Body, model: ModelConfig, runtime?: GenerationRuntimeOptions): Body {
  if (model.extraBody) {
    for (const [key, value] of Object.entries(model.extraBody)) {
      if (PROTECTED_BODY_FIELDS.has(key)) continue
      if (value === null) {
        deleteBodyField(body, key)
        continue
      }
      if (key === 'generationConfig' && model.protocol === 'gemini' && value && typeof value === 'object' && !Array.isArray(value)) {
        const currentGen = (body.generationConfig && typeof body.generationConfig === 'object'
          ? body.generationConfig
          : {}) as Record<string, unknown>
        const nextGen: Record<string, unknown> = { ...currentGen }
        for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
          if (subKey === 'maxOutputTokens') continue
          if (subVal === null) delete nextGen[subKey]
          else nextGen[subKey] = structuredClone(subVal)
        }
        body.generationConfig = nextGen
      } else {
        body[key] = structuredClone(value)
      }
    }
  }
  for (const field of [...(model.omitBodyFields ?? []), ...(runtime?.omitFields ?? [])]) {
    deleteBodyField(body, field)
  }
  return body
}

function anthropicThinkingConfig(model: ModelConfig): { thinking?: Record<string, unknown>; disableTemperature: boolean } {
  const r = model.reasoning
  if (!r) return { disableTemperature: false }
  if (r.thinkingType === 'disabled') return { thinking: { type: 'disabled' }, disableTemperature: false }
  if (r.enabled === false) return { disableTemperature: false }
  if (r.thinkingType === 'adaptive') return { thinking: { type: 'adaptive' }, disableTemperature: true }
  if (r.enabled === true || r.thinkingType === 'enabled' || (typeof r.budgetTokens === 'number' && r.budgetTokens > 0)) {
    const requested = typeof r.budgetTokens === 'number' && r.budgetTokens > 0 ? r.budgetTokens : 2048
    const maxSafe = model.outputTokens > 1024 ? model.outputTokens - 1 : requested
    const budget_tokens = Math.max(1024, Math.min(requested, maxSafe))
    if (model.outputTokens > 1024) {
      return { thinking: { type: 'enabled', budget_tokens }, disableTemperature: true }
    }
  }
  return { disableTemperature: false }
}

function geminiThinkingConfig(model: ModelConfig): Record<string, unknown> | undefined {
  const r = model.reasoning
  if (!r) return undefined
  const cfg: Record<string, unknown> = {}
  if (r.enabled === false || r.effort === 'none') {
    cfg.thinkingBudget = 0
  } else if (typeof r.budgetTokens === 'number') {
    cfg.thinkingBudget = r.budgetTokens
  } else if (r.effort) {
    const levelMap: Record<string, string> = {
      minimal: 'MINIMAL',
      low: 'LOW',
      medium: 'MEDIUM',
      high: 'HIGH',
      xhigh: 'HIGH',
      max: 'HIGH'
    }
    if (levelMap[r.effort]) cfg.thinkingLevel = levelMap[r.effort]
  }
  if (typeof r.includeThoughts === 'boolean') cfg.includeThoughts = r.includeThoughts
  return Object.keys(cfg).length ? cfg : undefined
}

export function generationRequest(model: ModelConfig, i: Input): { path: string; body: Body } {
  const { system, user, images, tools, exchanges, stream, structured, history, cacheKey, runtime } = i
  const cleanHistory = normalizeHistory(history)
  const cleanSchema = model.compat?.toolSchemaMode === 'clean' || runtime?.cleanToolSchema === true
  const preparedTools = nativeTools(tools, cleanSchema)
  const exchangeGroups = groupExchanges(exchanges)
  const cacheDisabled = model.cache?.mode === 'disabled' || runtime?.disableCacheControl === true
  const parallelMode = model.compat?.parallelToolCalls ?? 'auto'
  const sampling = model.sampling
  const temperature = model.temperature === undefined ? {} : { temperature: model.temperature }
  const request = (body: Body, path = model.chatPath) => ({
    body: applyExtensionsAndOmits(body, model, runtime),
    path
  })

  switch (model.protocol) {
    case 'openai-responses': {
      const usePromptCacheKey = Boolean(cacheKey && !cacheDisabled && model.cache?.promptCacheKey !== false)
      const reasoningEffort = model.reasoning?.enabled === false ? undefined : model.reasoning?.effort
      const reasoningObj = reasoningEffort && reasoningEffort !== 'none' ? { effort: reasoningEffort } : undefined
      const includeEncrypted = Boolean(reasoningObj && model.reasoning?.preserveReasoningContent === true)
      const parallelField =
        preparedTools.length > 0 && parallelMode !== 'omit'
          ? { parallel_tool_calls: parallelMode === 'enabled' }
          : {}
      return request({
        model: model.model,
        ...(model.compat?.store === 'omit' ? {} : { store: false }),
        instructions: system,
        max_output_tokens: model.outputTokens,
        stream,
        ...temperature,
        ...(sampling?.topP !== undefined ? { top_p: sampling.topP } : {}),
        ...(reasoningObj ? { reasoning: reasoningObj } : {}),
        ...(includeEncrypted ? { include: ['reasoning.encrypted_content'] } : {}),
        ...(usePromptCacheKey ? { prompt_cache_key: cacheKey } : {}),
        input: [
          ...cleanHistory.map(turn => ({
            role: turn.role,
            content: [{ type: turn.role === 'assistant' ? 'output_text' : 'input_text', text: turn.text }]
          })),
          {
            role: 'user',
            content: [
              { type: 'input_text', text: user },
              ...images.map(a => ({ type: 'input_image', image_url: imageUrl(a), detail: 'auto' }))
            ]
          },
          ...exchangeGroups.flatMap(group => {
            const first = group[0]
            const replay = usableReplay(first.call, model)
            const assistantItems = Array.isArray(replay?.items)
              ? structuredClone(replay.items)
              : Array.isArray(first.call.assistant)
                ? structuredClone(first.call.assistant as unknown[])
                : group.map(g => ({
                    type: 'function_call',
                    call_id: g.call.id,
                    name: g.call.name,
                    arguments: g.call.arguments
                  }))
            const outputs = group.map(g => ({
              type: 'function_call_output',
              call_id: g.call.id,
              output: json(g.result)
            }))
            return [...assistantItems, ...outputs]
          })
        ],
        ...parallelField,
        ...(preparedTools.length
          ? { tools: preparedTools.map(t => ({ type: 'function', ...t, strict: false })) }
          : {}),
        ...(structured
          ? { text: { format: { type: 'json_schema', name: 'maoqiu_decision', schema: structured, strict: true } } }
          : {})
      })
    }
    case 'anthropic': {
      const cacheControl = cacheDisabled
        ? undefined
        : model.cache?.anthropicTtl === '1h'
          ? { type: 'ephemeral', ttl: '1h' }
          : { type: 'ephemeral' }
      const mappedTools = preparedTools.map(({ parameters, ...t }, index, list) => ({
        ...t,
        input_schema: parameters,
        ...(cacheControl && index === list.length - 1 ? { cache_control: cacheControl } : {})
      }))
      const { thinking, disableTemperature } = anthropicThinkingConfig(model)
      const toolChoice =
        mappedTools.length === 0
          ? {}
          : parallelMode === 'omit'
            ? { tool_choice: { type: 'auto' } }
            : { tool_choice: { type: 'auto', disable_parallel_tool_use: parallelMode !== 'enabled' } }
      return request({
        model: model.model,
        system: [{ type: 'text', text: system, ...(cacheControl ? { cache_control: cacheControl } : {}) }],
        max_tokens: model.outputTokens,
        stream,
        ...(disableTemperature ? {} : temperature),
        ...(sampling?.topP !== undefined && !disableTemperature ? { top_p: sampling.topP } : {}),
        ...(sampling?.topK !== undefined ? { top_k: sampling.topK } : {}),
        ...(sampling?.stop?.length ? { stop_sequences: sampling.stop } : {}),
        ...(thinking ? { thinking } : {}),
        messages: [
          ...anthropicHistory(cleanHistory, cacheControl),
          {
            role: 'user',
            content: [
              { type: 'text', text: user },
              ...images.map(a => ({ type: 'image', source: { type: 'base64', media_type: a.contentType, data: a.data } }))
            ]
          },
          ...exchangeGroups.flatMap(group => {
            const first = group[0]
            const replay = usableReplay(first.call, model)
            const assistantContent = Array.isArray(replay?.blocks)
              ? structuredClone(replay.blocks)
              : Array.isArray(first.call.assistant)
                ? structuredClone(first.call.assistant as unknown[])
                : group.map(g => ({
                    type: 'tool_use',
                    id: g.call.id,
                    name: g.call.name,
                    input: parseJsonOrObject(g.call.arguments)
                  }))
            const toolResults = group.map(g => ({
              type: 'tool_result',
              tool_use_id: g.call.id,
              content: json(g.result),
              ...(isErrorToolResult(g.result) ? { is_error: true } : {})
            }))
            return [
              { role: 'assistant', content: assistantContent },
              { role: 'user', content: toolResults }
            ]
          })
        ],
        ...toolChoice,
        ...(mappedTools.length ? { tools: mappedTools } : {}),
        ...(structured ? { output_config: { format: { type: 'json_schema', schema: structured } } } : {})
      })
    }
    case 'gemini': {
      const path =
        model.chatPath.replace('{model}', encodeURIComponent(model.model.replace(/^models\//, ''))) +
        (stream ? ':streamGenerateContent?alt=sse' : ':generateContent')
      const thinkingConfig = geminiThinkingConfig(model)
      return request(
        {
          systemInstruction: { parts: [{ text: system }] },
          generationConfig: {
            maxOutputTokens: model.outputTokens,
            ...temperature,
            ...(sampling?.topP !== undefined ? { topP: sampling.topP } : {}),
            ...(sampling?.topK !== undefined ? { topK: sampling.topK } : {}),
            ...(sampling?.stop?.length ? { stopSequences: sampling.stop } : {}),
            ...(sampling?.seed !== undefined ? { seed: sampling.seed } : {}),
            ...(thinkingConfig ? { thinkingConfig } : {}),
            ...(structured ? { responseMimeType: 'application/json', responseJsonSchema: structured } : {})
          },
          contents: [
            ...geminiHistory(cleanHistory),
            {
              role: 'user',
              parts: [{ text: user }, ...images.map(a => ({ inlineData: { mimeType: a.contentType, data: a.data } }))]
            },
            ...exchangeGroups.flatMap(group => {
              const first = group[0]
              const replay = usableReplay(first.call, model)
              const modelParts = Array.isArray(replay?.parts)
                ? structuredClone(replay.parts)
                : Array.isArray(first.call.assistant)
                  ? structuredClone(first.call.assistant as unknown[])
                  : group.map(g => ({
                      functionCall: {
                        name: g.call.name,
                        ...(g.call.id ? { id: g.call.id } : {}),
                        args: parseJsonOrObject(g.call.arguments)
                      }
                    }))
              const responseParts = group.map(g => ({
                functionResponse: {
                  name: g.call.name,
                  ...(g.call.id ? { id: g.call.id } : {}),
                  response: { result: g.result }
                }
              }))
              return [
                { role: 'model', parts: modelParts },
                { role: 'user', parts: responseParts }
              ]
            })
          ],
          ...(preparedTools.length
            ? {
                tools: [
                  {
                    functionDeclarations: preparedTools.map(({ parameters, ...t }) => ({
                      ...t,
                      parametersJsonSchema: parameters
                    }))
                  }
                ]
              }
            : {})
        },
        path
      )
    }
    default: {
      const outputField = runtime?.overrideOutputLimitField ?? model.outputLimitField ?? 'max_completion_tokens'
      const sendStreamOptions = stream && (model.compat?.streamOptions ?? 'auto') !== 'disabled'
      const parallelField =
        preparedTools.length > 0 && parallelMode !== 'omit'
          ? { parallel_tool_calls: parallelMode === 'enabled' }
          : {}
      const reasoningEffort =
        model.reasoning?.enabled === false
          ? model.reasoning.effort === 'none'
            ? 'none'
            : undefined
          : model.reasoning?.effort
      const preserveReasoning = model.reasoning?.preserveReasoningContent !== false
      const reasoningKey = model.compat?.reasoningFieldName || 'reasoning_content'
      return request({
        model: model.model,
        messages: [
          { role: 'system', content: system },
          ...cleanHistory.map(turn => ({ role: turn.role, content: turn.text })),
          {
            role: 'user',
            content: images.length
              ? [{ type: 'text', text: user }, ...images.map(a => ({ type: 'image_url', image_url: { url: imageUrl(a) } }))]
              : user
          },
          ...exchangeGroups.flatMap(group => {
            const first = group[0]
            const replay = usableReplay(first.call, model)
            let assistantMsg: Record<string, unknown>
            if (replay?.assistantMessage && typeof replay.assistantMessage === 'object') {
              const raw = structuredClone(replay.assistantMessage)
              if (!preserveReasoning) {
                delete raw.reasoning_content
                delete raw.reasoning
                delete raw.reasoning_details
                delete raw[reasoningKey]
              }
              if (!Array.isArray(raw.tool_calls) || !raw.tool_calls.length) {
                raw.tool_calls = group.map(g => ({
                  id: g.call.id,
                  type: 'function',
                  function: { name: g.call.name, arguments: g.call.arguments }
                }))
              }
              assistantMsg = { role: 'assistant', content: raw.content ?? null, ...raw }
            } else {
              assistantMsg = {
                role: 'assistant',
                content: null,
                tool_calls: group.map(g => ({
                  id: g.call.id,
                  type: 'function',
                  function: { name: g.call.name, arguments: g.call.arguments }
                }))
              }
            }
            const toolMsgs = group.map(g => ({
              role: 'tool',
              tool_call_id: g.call.id,
              content: json(g.result)
            }))
            return [assistantMsg, ...toolMsgs]
          })
        ],
        [outputField]: model.outputTokens,
        stream,
        ...temperature,
        ...(sampling?.topP !== undefined ? { top_p: sampling.topP } : {}),
        ...(sampling?.presencePenalty !== undefined ? { presence_penalty: sampling.presencePenalty } : {}),
        ...(sampling?.frequencyPenalty !== undefined ? { frequency_penalty: sampling.frequencyPenalty } : {}),
        ...(sampling?.stop?.length ? { stop: sampling.stop } : {}),
        ...(sampling?.seed !== undefined ? { seed: sampling.seed } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(sendStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(structured
          ? { response_format: { type: 'json_schema', json_schema: { name: 'maoqiu_decision', strict: true, schema: structured } } }
          : {}),
        ...(preparedTools.length ? { tools: preparedTools.map(tool => ({ type: 'function', function: tool })) } : {}),
        ...parallelField
      })
    }
  }
}

function incomplete(): never {
  return fail('模型回复未完整结束，请调整输出预算或检查供应商限制', 502)
}

function attachBatchMetadata(calls: ToolCall[], replay?: ProtocolReplayData, legacyAssistant?: unknown): ToolCall[] {
  if (!calls.length) return []
  const batchId = calls.length > 1 ? randomUUID() : undefined
  return calls.map((call, index) => ({
    ...call,
    ...(index === 0 && legacyAssistant !== undefined ? { assistant: legacyAssistant } : {}),
    ...(index === 0 && replay ? { replay } : {}),
    ...(batchId ? { batchId, batchIndex: index, batchSize: calls.length } : {})
  }))
}

export function protocolAnswer(
  protocol: ModelConfig['protocol'],
  stream: boolean,
  delta?: (text: string) => void,
  opts?: { model?: string; reasoningFieldName?: string }
) {
  let response: any
  let finish: string | undefined
  let usage: unknown
  let text = ''
  let reportedModel: unknown
  let reasoningObserved = false

  // OpenAI-compatible streaming accumulators
  const compatCalls = new Map<number, { id: string; type: string; name: string; arguments: string }>()
  let compatReasoningKey: string | null = null
  let compatReasoningText = ''
  let compatReasoningDetails: unknown[] = []

  // OpenAI Responses streaming fallback accumulator
  const responseItems: any[] = []

  // Anthropic & Gemini block accumulators
  const blocks: any[] = []
  const stagedArgs = new Map<number, string>()

  const customReasoningField = opts?.reasoningFieldName || 'reasoning_content'

  function captureCompatReasoning(obj: Record<string, unknown> | undefined) {
    if (!obj || typeof obj !== 'object') return
    for (const candidateKey of [customReasoningField, 'reasoning_content', 'reasoning']) {
      const val = obj[candidateKey]
      if (typeof val === 'string' && val.length > 0) {
        compatReasoningKey ??= candidateKey
        compatReasoningText += val
        reasoningObserved = true
        break
      }
    }
    if (Array.isArray(obj.reasoning_details) && obj.reasoning_details.length) {
      compatReasoningDetails.push(...obj.reasoning_details)
      reasoningObserved = true
    }
  }

  function extractCompatText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    let out = ''
    for (const part of content) {
      if (typeof part === 'string') out += part
      else if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        const t = (part as { type?: unknown }).type
        if (!t || t === 'text' || t === 'output_text') out += (part as { text: string }).text
      }
    }
    return out
  }

  function normalizeCompatArguments(raw: unknown): string {
    if (typeof raw === 'string') return raw.trim() ? raw : '{}'
    return json(raw ?? {})
  }

  function frame(raw: any) {
    if (raw.error || ['error', 'response.failed', 'response.incomplete'].includes(raw.type)) incomplete()
    if (!stream) {
      response = raw
      return
    }
    let chunk = ''
    if (protocol === 'openai-compatible') {
      if (typeof raw.model === 'string') reportedModel = raw.model
      const choice = raw.choices?.[0]
      finish = choice?.finish_reason ?? finish
      usage = raw.usage ?? usage
      const d = choice?.delta
      if (d && typeof d === 'object') {
        captureCompatReasoning(d)
        chunk = extractCompatText(d.content)
        if (Array.isArray(d.tool_calls)) {
          for (const tool of d.tool_calls) {
            const idx = typeof tool?.index === 'number' && Number.isSafeInteger(tool.index) && tool.index >= 0 ? tool.index : 0
            const entry = compatCalls.get(idx) ?? { id: '', type: 'function', name: '', arguments: '' }
            if (typeof tool.id === 'string' && tool.id) entry.id = tool.id
            if (typeof tool.type === 'string' && tool.type) entry.type = tool.type
            if (typeof tool.function?.name === 'string') entry.name += tool.function.name
            if (typeof tool.function?.arguments === 'string') entry.arguments += tool.function.arguments
            compatCalls.set(idx, entry)
          }
        }
      }
    } else if (protocol === 'openai-responses') {
      if (raw.type === 'response.output_text.delta') chunk = raw.delta ?? ''
      if (raw.type === 'response.output_item.done' && raw.item) {
        responseItems.push(raw.item)
        if (raw.item.type === 'reasoning') reasoningObserved = true
      }
      if (raw.type === 'response.completed') response = raw.response
    } else if (protocol === 'anthropic') {
      if (raw.type === 'message_start') {
        usage = raw.message?.usage ?? usage
        reportedModel = raw.message?.model ?? reportedModel
      }
      if (raw.type === 'content_block_start') {
        const block = structuredClone(raw.content_block)
        if (block?.type === 'text' && typeof block.text !== 'string') block.text = ''
        if (block?.type === 'thinking' && typeof block.thinking !== 'string') block.thinking = ''
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') reasoningObserved = true
        blocks[raw.index] = block
        chunk = block?.type === 'text' ? block.text ?? '' : ''
      }
      if (raw.type === 'content_block_delta') {
        const block = blocks[raw.index],
          part = raw.delta
        if (!block || !part) incomplete()
        if (part.type === 'text_delta') {
          block.text = (block.text ?? '') + (part.text ?? '')
          chunk = part.text ?? ''
        }
        if (part.type === 'input_json_delta') {
          stagedArgs.set(raw.index, (stagedArgs.get(raw.index) ?? '') + (part.partial_json ?? ''))
        }
        if (part.type === 'thinking_delta') {
          block.thinking = (block.thinking ?? '') + (part.thinking ?? '')
          reasoningObserved = true
        }
        if (part.type === 'signature_delta') {
          block.signature = (block.signature ?? '') + (part.signature ?? '')
        }
      }
      if (raw.type === 'message_delta') {
        finish = raw.delta?.stop_reason ?? finish
        if (raw.usage && typeof raw.usage === 'object') usage = { ...(usage as object), ...raw.usage }
      }
      if (raw.type === 'message_stop') response = { content: blocks, stop_reason: finish, usage, model: reportedModel }
    } else {
      if (raw.promptFeedback?.blockReason) incomplete()
      if (typeof raw.modelVersion === 'string') reportedModel = raw.modelVersion
      const candidate = raw.candidates?.[0]
      for (const part of candidate?.content?.parts ?? []) {
        blocks.push(part)
        if (part.thought === true || part.thoughtSignature) reasoningObserved = true
        if (!part.thought && typeof part.text === 'string') chunk += part.text
      }
      finish = candidate?.finishReason ?? finish
      usage = raw.usageMetadata ?? usage
      response = { candidates: [{ content: { parts: blocks }, finishReason: finish }], usageMetadata: usage, modelVersion: reportedModel }
    }
    if (typeof chunk === 'string' && chunk) {
      text += chunk
      delta?.(chunk)
    }
  }

  function answer(): Output {
    if (protocol === 'openai-compatible') {
      let rawCalls: { id: string; type: string; name: string; arguments: string }[] = []
      let rawAssistantMessage: Record<string, unknown> | undefined
      if (!stream) {
        const choice = response?.choices?.[0]
        finish = choice?.finish_reason
        usage = response?.usage
        reportedModel = response?.model
        const msg = choice?.message
        text = extractCompatText(msg?.content)
        if (msg && typeof msg === 'object') {
          captureCompatReasoning(msg)
          if (Array.isArray(msg.tool_calls)) {
            rawCalls = msg.tool_calls
              .filter((t: any) => t?.function?.name)
              .map((t: any, idx: number) => ({
                id: typeof t.id === 'string' && t.id ? t.id : `call_${idx}_${randomUUID().slice(0, 8)}`,
                type: typeof t.type === 'string' ? t.type : 'function',
                name: String(t.function.name),
                arguments: normalizeCompatArguments(t.function.arguments)
              }))
          }
          if (rawCalls.length) {
            rawAssistantMessage = {
              role: 'assistant',
              content: msg.content ?? null,
              ...(compatReasoningKey && compatReasoningText ? { [compatReasoningKey]: compatReasoningText } : {}),
              ...(compatReasoningDetails.length ? { reasoning_details: compatReasoningDetails } : {}),
              tool_calls: rawCalls.map(c => ({
                id: c.id,
                type: c.type || 'function',
                function: { name: c.name, arguments: c.arguments }
              }))
            }
          }
        }
      } else {
        rawCalls = [...compatCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, entry], idx) => ({
            ...entry,
            id: entry.id || `call_${idx}_${randomUUID().slice(0, 8)}`,
            arguments: normalizeCompatArguments(entry.arguments)
          }))
          .filter(entry => entry.name)
        if (rawCalls.length) {
          rawAssistantMessage = {
            role: 'assistant',
            content: text || null,
            ...(compatReasoningKey && compatReasoningText ? { [compatReasoningKey]: compatReasoningText } : {}),
            ...(compatReasoningDetails.length ? { reasoning_details: compatReasoningDetails } : {}),
            tool_calls: rawCalls.map(c => ({
              id: c.id,
              type: c.type || 'function',
              function: { name: c.name, arguments: c.arguments }
            }))
          }
        }
      }
      if ((stream && !finish) || ['length', 'content_filter'].includes(finish ?? '')) incomplete()
      if (rawCalls.length && finish && !['tool_calls', 'function_call', 'stop'].includes(finish)) incomplete()
      const replay: ProtocolReplayData | undefined = rawAssistantMessage
        ? {
            protocol: 'openai-compatible',
            model: typeof reportedModel === 'string' ? reportedModel : opts?.model,
            assistantMessage: rawAssistantMessage
          }
        : undefined
      const calls = attachBatchMetadata(
        rawCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })),
        replay
      )
      return {
        text,
        usage,
        reportedModel,
        reasoningObserved,
        ...(calls.length ? { call: calls[0], calls } : {})
      }
    }

    if (!response) incomplete()

    if (protocol === 'openai-responses') {
      if (response.status !== 'completed') incomplete()
      const output = Array.isArray(response.output) && response.output.length ? (response.output as any[]) : responseItems
      if (!Array.isArray(output)) incomplete()
      if (output.some(part => part?.type === 'reasoning')) reasoningObserved = true
      const rawTools = output.filter(part => part?.type === 'function_call')
      text = output
        .filter(part => part?.type === 'message')
        .flatMap(part => part.content ?? [])
        .filter(part => part?.type === 'output_text')
        .map(part => part.text ?? '')
        .join('')
      for (const tool of rawTools) {
        if (!tool.call_id || (tool.status && tool.status !== 'completed')) incomplete()
      }
      const replay: ProtocolReplayData | undefined = rawTools.length
        ? {
            protocol: 'openai-responses',
            model: typeof response.model === 'string' ? response.model : opts?.model,
            items: output
          }
        : undefined
      const calls = attachBatchMetadata(
        rawTools.map(tool => ({ id: tool.call_id, name: tool.name, arguments: tool.arguments })),
        replay,
        output
      )
      return {
        text,
        usage: response.usage,
        reportedModel: response.model,
        reasoningObserved,
        ...(calls.length ? { call: calls[0], calls } : {})
      }
    }

    if (protocol === 'anthropic') {
      const { content, stop_reason, usage: anthUsage } = response
      if (!['end_turn', 'stop_sequence', 'tool_use'].includes(stop_reason) || !Array.isArray(content)) incomplete()
      for (const [index, input] of stagedArgs) {
        if (!content[index]) incomplete()
        if (!input.trim()) {
          content[index].input = {}
          continue
        }
        try {
          content[index].input = JSON.parse(input)
        } catch {
          incomplete()
        }
      }
      if (content.some((part: any) => part?.type === 'thinking' || part?.type === 'redacted_thinking')) {
        reasoningObserved = true
      }
      text = content
        .filter((part: any) => part?.type === 'text')
        .map((part: any) => part.text ?? '')
        .join('')
      const rawTools = content.filter((part: any) => part?.type === 'tool_use')
      for (const tool of rawTools) {
        if (!tool.id || stop_reason !== 'tool_use') incomplete()
      }
      const replay: ProtocolReplayData | undefined = rawTools.length
        ? {
            protocol: 'anthropic',
            model: typeof response.model === 'string' ? response.model : opts?.model,
            blocks: content
          }
        : undefined
      const calls = attachBatchMetadata(
        rawTools.map((tool: any) => ({ id: tool.id, name: tool.name, arguments: json(tool.input ?? {}) })),
        replay,
        content
      )
      return {
        text,
        usage: anthUsage,
        reportedModel: response.model,
        reasoningObserved,
        ...(calls.length ? { call: calls[0], calls } : {})
      }
    }

    // Gemini
    const candidate = response.candidates?.[0]
    const parts: any[] = candidate?.content?.parts ?? []
    const rawTools = parts.filter(part => part?.functionCall)
    const allowedFinish = candidate?.finishReason === 'STOP' || (rawTools.length > 0 && !candidate?.finishReason)
    if (!allowedFinish) incomplete()
    if (parts.some(part => part?.thought === true || Boolean(part?.thoughtSignature))) reasoningObserved = true
    text = parts
      .filter(part => !part.thought && typeof part.text === 'string')
      .map(part => part.text)
      .join('')
    const replay: ProtocolReplayData | undefined = rawTools.length
      ? {
          protocol: 'gemini',
          model: typeof response.modelVersion === 'string' ? response.modelVersion : opts?.model,
          parts
        }
      : undefined
    const calls = attachBatchMetadata(
      rawTools.map(part => ({
        id: part.functionCall.id ?? '',
        name: part.functionCall.name,
        arguments: json(part.functionCall.args ?? {})
      })),
      replay,
      parts
    )
    return {
      text,
      usage: response.usageMetadata,
      reportedModel: response.modelVersion,
      reasoningObserved,
      ...(calls.length ? { call: calls[0], calls } : {})
    }
  }

  return { frame, answer }
}
