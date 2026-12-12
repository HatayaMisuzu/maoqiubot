import type { DatabaseSync } from 'node:sqlite'
import { fail, must, required } from '../db/primitives.ts'

// Offset pages are valid only for the current ordering. After a change, replace
// the displayed page with page one; never append overlapping snapshots.
export function listPage(db: DatabaseSync, input: Record<string, any>, kind: 'workboard' | 'model_hub', fallback = 150) {
  const limit = whole(input.limit ?? fallback, '每页数量', 1, 150)
  const requested = whole(input.offset ?? 0, '列表起点', 0, Number.MAX_SAFE_INTEGER)
  const snapshot = String(must(db, "SELECT coalesce(max(cursor),0) AS n FROM events WHERE kind=? OR (?='workboard' AND kind IN ('goal','task','run'))", kind, kind).n)
  const refreshed = requested > 0 && input.snapshot !== undefined && input.snapshot !== snapshot
  return { limit, offset: refreshed ? 0 : requested, snapshot, refreshed }
}

export function body(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(label + '须为对象')
  return value as Record<string, any>
}

export function str(value: unknown, label: string, max = 2000): string {
  const text = required(value, label)
  if (text.length > max) fail(label + '过长')
  if (/(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,})/i.test(text))
    fail(label + '包含疑似凭据，请使用宿主凭据入口', 403)
  return text
}

export function strings(value: unknown, label: string, max = 30, length = 500): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max) fail(label + '须为有效列表')
  return [...new Set(value.map(v => str(v, label, length)))]
}

export function whole(value: unknown, label: string, lo: number, hi: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < lo || value > hi) fail(label + '超出范围')
  return value
}

export function option<const T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(label + '无效')
  return value as T
}

export function instant(value: unknown, label: string): string | null {
  if (value == null || value === '') return null
  const text = str(value, label, 50)
  if (!/(?:[Zz]|[+-]\d{2}:\d{2})$/.test(text) || !Number.isFinite(Date.parse(text))) fail(label + '须包含明确时区')
  return new Date(text).toISOString()
}

export function publicLink(value: unknown): string {
  let url: URL
  try { url = new URL(str(value, '来源链接', 1500)) } catch { fail('来源链接无效') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      [...url.searchParams.keys()].some(key => /(?:token|secret|key|auth|signature|credential|password)/i.test(key)))
    fail('来源链接须为无凭据的 HTTP(S) 链接')
  url.hash = ''
  return url.href
}
