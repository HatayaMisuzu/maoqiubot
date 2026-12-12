import { createHash } from 'node:crypto'
import type { ModelConfig } from './model-settings.ts'
import type { ChatToolDefinition, HistoryMessage } from './provider.ts'
import { canonicalizeValue } from './protocols.ts'

export type PromptCacheScope = 'main' | 'subbot'

export function buildPromptCacheKey(opts: {
  scope: PromptCacheScope
  threadId: string
  modelId: string
  model: Pick<ModelConfig, 'protocol' | 'baseUrl' | 'model'>
  authorization?: string
  subbotId?: string
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        opts.scope,
        opts.authorization ?? '',
        opts.subbotId ?? '',
        opts.threadId,
        opts.modelId,
        opts.model.protocol,
        opts.model.baseUrl,
        opts.model.model
      ])
    )
    .digest('hex')
    .slice(0, 24)
  return `maoqiu:${opts.scope}:${digest}`
}

export function canonicalizeTools(tools: ChatToolDefinition[]): ChatToolDefinition[] {
  if (!tools.length) return []
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: canonicalizeValue(tool.parameters) as object
    }))
}

export type NativePromptSegments = {
  persona: string
  historyMessages: HistoryMessage[]
  dynamicPayload: Record<string, any>
  payloadJson: string
}

/**
 * Split a built context payload into cache-friendly protocol segments for native API models:
 * - Static persona -> moved to system prompt (removed from dynamic user JSON to avoid duplication)
 * - Authorized recent conversation history -> moved to native protocol message turns (removed from dynamic user JSON)
 * - Remaining dynamic state -> kept in deterministic key order for the current user message
 */
export function prepareNativePromptSegments(payload: Record<string, any>): NativePromptSegments {
  const personaText = typeof payload.persona === 'string' ? payload.persona.trim() : ''
  const historyMessages: HistoryMessage[] = []
  const nonConversationalRecent: any[] = []

  if (Array.isArray(payload.recent)) {
    for (const item of payload.recent) {
      if (!item || typeof item !== 'object') continue
      const role = item.role
      const rawText = typeof item.text === 'string' ? item.text.trim() : ''
      if (!rawText) continue
      if (role === 'user' || role === 'assistant') {
        const sender = item.sender
        const senderTag =
          role === 'user' &&
          sender &&
          typeof sender === 'object' &&
          typeof sender.id === 'string' &&
          sender.kind &&
          !['user', 'owner', 'main_bot'].includes(String(sender.kind))
            ? `[来自 ${sender.id}] `
            : ''
        historyMessages.push({
          role,
          text: senderTag ? `${senderTag}${rawText}` : rawText
        })
      } else {
        nonConversationalRecent.push(item)
      }
    }
  }

  const dynamicPayload: Record<string, any> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'persona' || key === 'recent') continue
    if (value !== undefined) dynamicPayload[key] = value
  }
  if (nonConversationalRecent.length) {
    dynamicPayload.recentEvents = nonConversationalRecent
  }

  return {
    persona: personaText,
    historyMessages,
    dynamicPayload,
    payloadJson: JSON.stringify(dynamicPayload)
  }
}

export type FrozenPromptPrefix = {
  guardKey: string
  persona: string
  historyMessages: HistoryMessage[]
  payloadJson: string
  tools: ChatToolDefinition[]
}

export function buildPrefixGuardKey(parts: {
  modelSnapshot: string
  policySnapshot: string
  contextVersion: number
  pluginRevision: number | undefined
  discoveredTools: ReadonlySet<string>
  toolResultsCount: number
  overflowRetryUsed: boolean
  specDigest?: string | null
  extraRevision?: string
}): string {
  const discovered = [...parts.discoveredTools].sort()
  return createHash('sha256')
    .update(
      JSON.stringify([
        parts.modelSnapshot,
        parts.policySnapshot,
        parts.contextVersion,
        parts.pluginRevision ?? null,
        discovered,
        parts.toolResultsCount,
        parts.overflowRetryUsed,
        parts.specDigest ?? null,
        parts.extraRevision ?? ''
      ])
    )
    .digest('hex')
}

export function canReuseFrozenPrefix(
  frozen: FrozenPromptPrefix | null,
  exchangesCount: number,
  guardKey: string
): frozen is FrozenPromptPrefix {
  return Boolean(frozen && exchangesCount > 0 && frozen.guardKey === guardKey)
}
