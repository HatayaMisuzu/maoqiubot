import type { DatabaseSync } from 'node:sqlite'
import type { ModelProtocol } from '../chat/model-settings.ts'
import { normalizeUsage } from '../context/budget.ts'

export type BotUsageSource = 'api_response' | 'codex_turn'
type Counts = {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cachedInputTokens?: number
  cacheCreationTokens?: number
  uncachedInputTokens?: number
  reasoningTokens?: number
  cacheHitRate?: number
}

export function initBotUsage(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_usage_receipts (
    runId TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    recordedAt TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('api_response', 'codex_turn')),
    model TEXT,
    inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER,
    cachedInputTokens INTEGER, cacheCreationTokens INTEGER, reasoningTokens INTEGER
  );
  CREATE INDEX IF NOT EXISTS bot_usage_receipts_recent ON bot_usage_receipts(recordedAt);
  CREATE INDEX IF NOT EXISTS bot_usage_by_instance ON runs(instanceId,status);
  CREATE INDEX IF NOT EXISTS bot_usage_by_command ON commands(runId,kind);`)
}

export function migrateBotUsageBreakdownColumns(db: DatabaseSync) {
  const cols = new Set((db.prepare('PRAGMA table_info(bot_usage_receipts)').all() as any[]).map(c => String(c.name)))
  if (!cols.size) return
  if (!cols.has('cachedInputTokens')) db.exec('ALTER TABLE bot_usage_receipts ADD COLUMN cachedInputTokens INTEGER')
  if (!cols.has('cacheCreationTokens')) db.exec('ALTER TABLE bot_usage_receipts ADD COLUMN cacheCreationTokens INTEGER')
  if (!cols.has('reasoningTokens')) db.exec('ALTER TABLE bot_usage_receipts ADD COLUMN reasoningTokens INTEGER')
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1e12 ? value : null
const usageObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function addCounts(first: number | null, second: number | null): number | null {
  return first === null || second === null ? null : count(first + second)
}

export function apiResponseUsage(protocol: ModelProtocol, value: unknown): Counts {
  const normalized = normalizeUsage(value, protocol)
  return {
    inputTokens: normalized.inputTokens,
    outputTokens: normalized.outputTokens,
    totalTokens: normalized.totalTokens,
    ...(normalized.cachedInputTokens !== undefined ? { cachedInputTokens: normalized.cachedInputTokens } : {}),
    ...(normalized.cacheCreationTokens !== undefined ? { cacheCreationTokens: normalized.cacheCreationTokens } : {}),
    ...(normalized.uncachedInputTokens !== undefined ? { uncachedInputTokens: normalized.uncachedInputTokens } : {}),
    ...(normalized.reasoningTokens !== undefined ? { reasoningTokens: normalized.reasoningTokens } : {}),
    ...(normalized.cacheHitRate !== undefined ? { cacheHitRate: normalized.cacheHitRate } : {})
  }
}

export function recordBotUsage(db: DatabaseSync, runId: string, recordedAt: string, source: BotUsageSource, value: unknown) {
  const usage = usageObject(value)
  const inputTokens = count(usage.inputTokens),
    outputTokens = count(usage.outputTokens)
  const totalTokens = count(usage.totalTokens) ?? addCounts(inputTokens, outputTokens)
  if (inputTokens === null && outputTokens === null && totalTokens === null) return
  const cachedInputTokens = count(usage.cachedInputTokens)
  const cacheCreationTokens = count(usage.cacheCreationTokens)
  const reasoningTokens = count(usage.reasoningTokens)
  const model = typeof usage.model === 'string' && usage.model.trim().length > 0 ? usage.model.trim().slice(0, 256) : null
  db.prepare(
    `INSERT INTO bot_usage_receipts(runId,recordedAt,source,model,inputTokens,outputTokens,totalTokens,cachedInputTokens,cacheCreationTokens,reasoningTokens)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(runId) DO NOTHING`
  ).run(runId, recordedAt, source, model, inputTokens, outputTokens, totalTokens, cachedInputTokens, cacheCreationTokens, reasoningTokens)
}
