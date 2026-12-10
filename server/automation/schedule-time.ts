import { fail } from '../db/primitives.ts'

export type CronSpec = {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

export function assertValidTimeZone(tz: string): string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 80) fail('时区无效，请使用合法 IANA 时区名称')
  const trimmed = tz.trim()
  if (/^[+-]/.test(trimmed)) fail('时区无效，请使用合法 IANA 时区名称')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date(0))
  } catch {
    fail('不支持的 IANA 时区：' + trimmed)
  }
  return trimmed
}

function parseField(part: string, min: number, max: number, label: string, mapSevenToZero = false): { values: Set<number>; wildcard: boolean } {
  const trimmed = part.trim()
  if (!trimmed) fail('Cron 表达式缺少 ' + label)
  const values = new Set<number>()
  const wildcard = trimmed === '*'
  for (const seg of trimmed.split(',')) {
    if (!/^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/.test(seg)) fail('Cron 字段语法无效：' + seg)
    const [rangePart, stepPart] = seg.split('/')
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1) fail('Cron 步长无效：' + seg)
    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-')
      start = Number(a)
      end = Number(b)
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) fail('Cron 范围无效：' + seg)
    } else {
      start = Number(rangePart)
      end = start
      if (!Number.isSafeInteger(start)) fail('Cron 数值无效：' + seg)
    }
    if (start < min || end > (mapSevenToZero ? 7 : max)) fail('Cron 数值超出范围：' + seg)
    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v)
    }
  }
  if (!values.size) fail('Cron 字段没有匹配值：' + label)
  return { values, wildcard }
}

export function normalizeCronExpression(expr: string): string {
  const raw = expr.trim()
  const presets: Record<string, string> = {
    '@hourly': '0 * * * *',
    '@daily': '0 9 * * *',
    '@weekly': '0 9 * * 1',
    '@weekdays': '0 9 * * 1-5'
  }
  return presets[raw.toLowerCase()] ?? raw
}

export function parseCron(expr: string): CronSpec {
  const normalized = normalizeCronExpression(expr)
  const parts = normalized.split(/\s+/)
  if (parts.length !== 5) fail('Cron 表达式须包含 5 个字段（分 时 日 月 周）')
  const min = parseField(parts[0], 0, 59, '分钟')
  const hour = parseField(parts[1], 0, 23, '小时')
  const dom = parseField(parts[2], 1, 31, '日期')
  const month = parseField(parts[3], 1, 12, '月份')
  const dow = parseField(parts[4], 0, 6, '星期', true)
  return {
    minutes: min.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard
  }
}

type ZonedParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dow: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()
function getFormatter(tz: string) {
  let fmt = formatterCache.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23'
    })
    formatterCache.set(tz, fmt)
  }
  return fmt
}

const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

export function zonedParts(utcMs: number, tz: string): ZonedParts {
  const parts = getFormatter(tz).formatToParts(new Date(utcMs))
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, dow = 0
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) === 24 ? 0 : Number(p.value)
    else if (p.type === 'minute') minute = Number(p.value)
    else if (p.type === 'weekday') dow = dowMap[p.value] ?? 0
  }
  return { year, month, day, hour, minute, dow }
}

function compareWall(a: { year: number; month: number; day: number; hour: number; minute: number },
                     b: { year: number; month: number; day: number; hour: number; minute: number }): number {
  return (a.year - b.year) || (a.month - b.month) || (a.day - b.day) || (a.hour - b.hour) || (a.minute - b.minute)
}

/**
 * Resolve a local wall time (year, month, day, hour, minute) in an IANA timezone to a UTC timestamp (ms).
 * DST policy (explicit and deterministic):
 * - Normal time: exact unique UTC instant.
 * - Fall-back fold (ambiguous repeated local time, e.g. 01:30 twice): returns the FIRST (earlier) UTC occurrence.
 *   Never fires twice for the same local wall time.
 * - Spring-forward gap (non-existent local time, e.g. 02:30 skipped to 03:00): advances to the FIRST valid
 *   instant immediately after the DST gap (e.g. 03:00 local).
 */
export function resolveLocalWallTime(
  target: { year: number; month: number; day: number; hour: number; minute: number },
  tz: string
): { utcMs: number; dstAdjusted: 'none' | 'spring_forward_gap' | 'fall_back_first' } {
  const naiveUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, 0, 0)
  // Probe offsets around naiveUtc to find exact matches (covers +/-14h IANA offsets + 1-2h DST shifts)
  const probeAt = (guessMs: number) => {
    const p = zonedParts(guessMs, tz)
    const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0)
    return guessMs + (naiveUtc - wallAsUtc)
  }
  const candidates = new Set<number>()
  for (const shiftHours of [-2, -1, 0, 1, 2]) {
    const refined = probeAt(naiveUtc + shiftHours * 3600_000)
    const floored = Math.floor(refined / 60_000) * 60_000
    candidates.add(floored)
    candidates.add(floored - 3600_000)
    candidates.add(floored + 3600_000)
  }
  const exactMatches: number[] = []
  for (const ms of [...candidates].sort((a, b) => a - b)) {
    const p = zonedParts(ms, tz)
    if (compareWall(p, target) === 0) {
      if (!exactMatches.includes(ms)) exactMatches.push(ms)
    }
  }
  if (exactMatches.length >= 2) {
    return { utcMs: exactMatches[0], dstAdjusted: 'fall_back_first' }
  }
  if (exactMatches.length === 1) {
    return { utcMs: exactMatches[0], dstAdjusted: 'none' }
  }
  // Spring-forward gap: binary search the first minute >= target wall time
  let lo = probeAt(naiveUtc - 3 * 3600_000) - 2 * 3600_000
  let hi = probeAt(naiveUtc + 3 * 3600_000) + 2 * 3600_000
  lo = Math.floor(lo / 60_000) * 60_000
  hi = Math.ceil(hi / 60_000) * 60_000
  while (compareWall(zonedParts(lo, tz), target) >= 0) lo -= 3600_000
  while (compareWall(zonedParts(hi, tz), target) < 0) hi += 3600_000
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 120_000) * 60_000
    if (compareWall(zonedParts(mid, tz), target) >= 0) hi = mid
    else lo = mid
  }
  return { utcMs: hi, dstAdjusted: 'spring_forward_gap' }
}

function matchesDay(spec: CronSpec, month: number, day: number, dow: number): boolean {
  if (!spec.months.has(month)) return false
  const domMatch = spec.daysOfMonth.has(day)
  const dowMatch = spec.daysOfWeek.has(dow)
  if (spec.domWildcard && spec.dowWildcard) return true
  if (spec.domWildcard) return dowMatch
  if (spec.dowWildcard) return domMatch
  return domMatch || dowMatch
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function scheduleInstant(value: unknown, label: string): number {
  const match = typeof value === 'string' && /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:[zZ]|[+-]\d\d:\d\d)$/.exec(value)
  const timestamp = match ? Date.parse(value as string) : NaN
  if (!match || !Number.isFinite(timestamp) || Number(match[3]) > daysInMonth(Number(match[1]), Number(match[2]))) {
    fail(`${label}须使用含时区的有效 ISO 时间`)
  }
  return timestamp
}

export function nextCronTime(expr: string, tz: string, afterMs: number): { utcMs: number; dstAdjusted: 'none' | 'spring_forward_gap' | 'fall_back_first' } {
  const validTz = assertValidTimeZone(tz)
  const spec = parseCron(expr)
  const start = zonedParts(afterMs, validTz)
  const sortedHours = [...spec.hours].sort((a, b) => a - b)
  const sortedMinutes = [...spec.minutes].sort((a, b) => a - b)

  let year = start.year
  let month = start.month
  let day = start.day
  const maxDays = 366 * 5 // up to 5 years ahead (covers leap days like Feb 29)

  for (let i = 0; i < maxDays; i++) {
    const noonGuess = Date.UTC(year, month - 1, day, 12, 0, 0, 0)
    const dow = new Date(noonGuess).getUTCDay()
    if (matchesDay(spec, month, day, dow)) {
      for (const hour of sortedHours) {
        for (const minute of sortedMinutes) {
          const resolved = resolveLocalWallTime({ year, month, day, hour, minute }, validTz)
          if (resolved.utcMs > afterMs) {
            return resolved
          }
        }
      }
    }
    day++
    if (day > daysInMonth(year, month)) {
      day = 1
      month++
      if (month > 12) {
        month = 1
        year++
      }
    }
  }
  fail('Cron 表达式在未来 5 年内没有可触发的时间')
}

export function computeInitialNextRun(
  triggerKind: 'once' | 'cron' | 'interval' | 'condition' | 'event',
  triggerConfig: Record<string, any>,
  timezone: string,
  nowMs: number,
  allowPastOnce = false
): string | null {
  assertValidTimeZone(timezone)
  if (triggerKind === 'event') return null
  if (triggerKind === 'once') {
    const targetMs = scheduleInstant(triggerConfig.runAt, '单次任务时间')
    if (!allowPastOnce && targetMs <= nowMs) fail('单次自动任务的时间须晚于当前时间')
    return new Date(targetMs).toISOString()
  }
  if (triggerKind === 'cron') {
    const expr = typeof triggerConfig.cron === 'string' ? triggerConfig.cron : ''
    if (!expr.trim()) fail('周期任务缺少 Cron 表达式')
    const next = nextCronTime(expr, timezone, nowMs)
    return new Date(next.utcMs).toISOString()
  }
  if (triggerKind === 'interval' || triggerKind === 'condition') {
    const raw = triggerConfig.intervalMs
    const intervalMs = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 10_000 || intervalMs > 30 * 86400_000) {
      fail('轮询/间隔周期须为 10 秒到 30 天之间的整数毫秒')
    }
    const startAt = triggerConfig.startAt === undefined
      ? nowMs + intervalMs
      : Math.max(nowMs, scheduleInstant(triggerConfig.startAt, '间隔开始时间'))
    return new Date(startAt).toISOString()
  }
  fail('不支持的触发类型')
}

function prevCalendarDay(year: number, month: number, day: number): { year: number; month: number; day: number } {
  if (day > 1) return { year, month, day: day - 1 }
  if (month > 1) return { year, month: month - 1, day: daysInMonth(year, month - 1) }
  return { year: year - 1, month: 12, day: 31 }
}

function compareDateOnly(
  a: { year: number; month: number; day: number },
  b: { year: number; month: number; day: number }
): number {
  return (a.year - b.year) || (a.month - b.month) || (a.day - b.day)
}

const MAX_CRON_SEARCH_DAYS = 366 * 5

function recentCronTimes(
  expr: string,
  tz: string,
  firstDueMs: number,
  nowMs: number,
  limit: number
): number[] {
  const validTz = assertValidTimeZone(tz)
  const spec = parseCron(expr)
  const sortedHours = [...spec.hours].sort((a, b) => a - b)
  const sortedMinutes = [...spec.minutes].sort((a, b) => a - b)
  const endWall = zonedParts(nowMs, validTz)
  const startWall = zonedParts(firstDueMs, validTz)
  const startDay = { year: startWall.year, month: startWall.month, day: startWall.day }

  // Walk backward from endWall's local day (plus 1 day buffer for any extreme offset edge)
  // down to startDay, stopping as soon as `limit` distinct firing times in [firstDueMs, nowMs] are found.
  const collected: number[] = []
  const seenUtc = new Set<number>()
  let cur = { year: endWall.year, month: endWall.month, day: endWall.day }
  const maxDays = MAX_CRON_SEARCH_DAYS * Math.max(1, limit)
  let searchedDays = 0
  let reachedStart = false

  while (searchedDays < maxDays) {
    if (compareDateOnly(cur, startDay) < 0) {
      reachedStart = true
      break
    }
    searchedDays++
    const noonGuess = Date.UTC(cur.year, cur.month - 1, cur.day, 12, 0, 0, 0)
    const dow = new Date(noonGuess).getUTCDay()
    if (matchesDay(spec, cur.month, cur.day, dow)) {
      for (let hi = sortedHours.length - 1; hi >= 0; hi--) {
        const hour = sortedHours[hi]
        // Prune whole hour if even its earliest minute is strictly after nowMs
        if (compareDateOnly(cur, endWall) === 0) {
          const earliestInHour = resolveLocalWallTime(
            { year: cur.year, month: cur.month, day: cur.day, hour, minute: sortedMinutes[0] },
            validTz
          ).utcMs
          if (earliestInHour > nowMs) continue
        }
        for (let mi = sortedMinutes.length - 1; mi >= 0; mi--) {
          const minute = sortedMinutes[mi]
          const resolvedMs = resolveLocalWallTime(
            { year: cur.year, month: cur.month, day: cur.day, hour, minute },
            validTz
          ).utcMs
          if (resolvedMs > nowMs) continue
          if (resolvedMs < firstDueMs) continue
          if (seenUtc.has(resolvedMs)) continue
          seenUtc.add(resolvedMs)
          collected.push(resolvedMs)
          if (collected.length >= limit) break
        }
        if (collected.length >= limit) break
      }
      if (collected.length >= limit) break
    }
    if (compareDateOnly(cur, startDay) === 0) {
      reachedStart = true
      break
    }
    cur = prevCalendarDay(cur.year, cur.month, cur.day)
  }

  if (collected.length < limit && !reachedStart) {
    fail('Cron 补跑窗口超出安全计算边界，无法确认最近应补跑时间')
  }
  if (reachedStart && collected.length < limit && !seenUtc.has(firstDueMs) && firstDueMs <= nowMs) {
    collected.push(firstDueMs)
  }
  collected.sort((a, b) => a - b)
  return collected.slice(-limit)
}

export function advanceScheduleTimes(params: {
  triggerKind: 'once' | 'cron' | 'interval' | 'condition' | 'event'
  triggerConfig: Record<string, any>
  timezone: string
  currentNextRunAt: string
  nowMs: number
  misfirePolicy: 'skip' | 'coalesce' | 'catch_up'
  maxCatchUp: number
}): { plannedTimes: string[]; nextRunAt: string | null } {
  const { triggerKind, triggerConfig, timezone, currentNextRunAt, nowMs, misfirePolicy } = params
  const cap = Math.max(1, Math.min(10, params.maxCatchUp || 1))
  const firstDueMs = Date.parse(currentNextRunAt)
  if (!Number.isFinite(firstDueMs) || firstDueMs > nowMs) {
    return { plannedTimes: [], nextRunAt: currentNextRunAt }
  }

  if (triggerKind === 'once') {
    // Misfire check: if missed by > 5 minutes and policy is 'skip', skip firing
    const missed = nowMs - firstDueMs > 5 * 60_000
    if (missed && misfirePolicy === 'skip') return { plannedTimes: [], nextRunAt: null }
    return { plannedTimes: [new Date(firstDueMs).toISOString()], nextRunAt: null }
  }

  // For interval with intervalMode='after_complete', only fire once and wait until completion to set nextRunAt
  if (triggerKind === 'interval' && triggerConfig.intervalMode === 'after_complete') {
    return { plannedTimes: [new Date(firstDueMs).toISOString()], nextRunAt: null }
  }

  if (triggerKind === 'cron') {
    const expr = typeof triggerConfig.cron === 'string' ? triggerConfig.cron : ''
    if (!expr.trim()) fail('周期任务缺少 Cron 表达式')
    const nextRunMs = nextCronTime(expr, timezone, nowMs).utcMs
    const nextRunIso = new Date(nextRunMs).toISOString()

    if (misfirePolicy === 'skip') {
      if (nowMs - firstDueMs > 60_000) return { plannedTimes: [], nextRunAt: nextRunIso }
      const secondDueMs = nextCronTime(expr, timezone, firstDueMs).utcMs
      if (secondDueMs <= nowMs) return { plannedTimes: [], nextRunAt: nextRunIso }
      return { plannedTimes: [new Date(firstDueMs).toISOString()], nextRunAt: nextRunIso }
    }

    const need = misfirePolicy === 'coalesce' ? 1 : cap
    const recent = recentCronTimes(expr, timezone, firstDueMs, nowMs, need)
    return {
      plannedTimes: recent.map(ms => new Date(ms).toISOString()),
      nextRunAt: nextRunIso
    }
  }

  // Fixed interval / condition: O(1) calculation preserving the original anchor phase
  const rawInterval = Number(triggerConfig.intervalMs)
  const intervalMs = Number.isFinite(rawInterval) && rawInterval > 0 ? Math.max(10_000, rawInterval) : 60_000
  const lastStep = Math.floor((nowMs - firstDueMs) / intervalMs)
  const nextRunMs = firstDueMs + (lastStep + 1) * intervalMs
  const nextRunIso = new Date(nextRunMs).toISOString()

  if (lastStep === 0) {
    const late = nowMs - firstDueMs > 60_000
    if (late && misfirePolicy === 'skip') return { plannedTimes: [], nextRunAt: nextRunIso }
    return { plannedTimes: [new Date(firstDueMs).toISOString()], nextRunAt: nextRunIso }
  }

  if (misfirePolicy === 'skip') {
    return { plannedTimes: [], nextRunAt: nextRunIso }
  }
  if (misfirePolicy === 'coalesce') {
    return { plannedTimes: [new Date(firstDueMs + lastStep * intervalMs).toISOString()], nextRunAt: nextRunIso }
  }
  // Limited catch_up: at most `cap` most recent due instances in chronological order
  const count = Math.min(cap, lastStep + 1)
  const startStep = lastStep - count + 1
  const plannedTimes: string[] = []
  for (let k = startStep; k <= lastStep; k++) {
    plannedTimes.push(new Date(firstDueMs + k * intervalMs).toISOString())
  }
  return {
    plannedTimes,
    nextRunAt: nextRunIso
  }
}
