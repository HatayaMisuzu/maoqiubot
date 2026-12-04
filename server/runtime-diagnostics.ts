import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export type RuntimeErrorCategory = 'recoverable' | 'fatal_db' | 'shutdown_race'

export type WorkerHealth = {
  name: string
  okCount: number
  errorCount: number
  consecutiveErrors: number
  lastOkAt: string | null
  lastErrorAt: string | null
  lastError: string | null
  lastCategory: RuntimeErrorCategory | null
  backoffUntil: string | null
}

export type RuntimeDiagnosticEvent = {
  at: string
  runId: string
  pid: number
  level: 'info' | 'warn' | 'error' | 'fatal'
  event: string
  worker?: string
  category?: RuntimeErrorCategory | 'lifecycle' | 'exit'
  errorName?: string
  message?: string
  stack?: string
  suppressedCount?: number
  exitCode?: number | null
  signal?: string | null
  meta?: Record<string, unknown>
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(\/login\?ticket=)[^\s"'<>&#]+/gi, '$1[REDACTED]'],
  [/([?&](?:ticket|token|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|auth)=)[^\s"'<>&#]+/gi, '$1[REDACTED]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/(Authorization\s*:\s*(?:Bearer\s+|Basic\s+)?)[^\r\n"']+/gi, '$1[REDACTED]'],
  [/((?:Set-)?Cookie\s*:\s*[^\r\n]*?maoqiu=)[^;\s\r\n"']+/gi, '$1[REDACTED]'],
  [/\b(maoqiu=)[A-Za-z0-9._~+/=-]{12,}/g, '$1[REDACTED]'],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{12,})\b/g, '[REDACTED_SECRET]'],
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|ownerToken|nodeToken|password|passwd|secret|ticket)\s*["']?\s*[:=]\s*["']?)[^\s"',}&;]{6,}/gi, '$1[REDACTED]']
]

const SENSITIVE_KEY_RE = /^(?:apiKey|api_key|token|ownerToken|nodeToken|accessToken|refreshToken|secret|password|passwd|cookie|authorization|ticket|privateKey|credential|key)$/i

export function redactSensitiveText(input: unknown, maxLen = 2000): string {
  if (input == null) return ''
  let text = typeof input === 'string' ? input : String(input)
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement)
  }
  return text.length > maxLen ? text.slice(0, maxLen) + '…' : text
}

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return redactSensitiveText(value, 600)
  if (depth >= 4) return '[TRUNCATED]'
  if (Array.isArray(value)) {
    return value.slice(0, 30).map(item => redactSensitiveValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 40) break
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSensitiveValue(v, depth + 1)
      }
      count++
    }
    return out
  }
  return redactSensitiveText(value, 300)
}

export function classifyRuntimeError(err: unknown, context?: { closing?: boolean; dbOpen?: boolean }): RuntimeErrorCategory {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  const code = String((err as { code?: unknown; errcode?: unknown })?.code ?? (err as { errcode?: unknown })?.errcode ?? '')
  if (context?.closing || context?.dbOpen === false) {
    if (/database is not open|database connection is not open|closed|工作台已关闭|abort/i.test(msg)) {
      return 'shutdown_race'
    }
  }
  if (
    /SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_IOERR|SQLITE_FULL|SQLITE_CANTOPEN/i.test(code) ||
    /database disk image is malformed|file is not a database|disk I\/O error|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(msg)
  ) {
    return 'fatal_db'
  }
  return 'recoverable'
}

export type RuntimeDiagnosticsOptions = {
  version?: string
  maxLogBytes?: number
  maxRotatedFiles?: number
  aggregateWindowMs?: number
  maxBackoffMs?: number
  fatalDbThreshold?: number
  installProcessMonitor?: boolean
  onFatal?: (info: { category: RuntimeErrorCategory; worker: string; error: unknown }) => void
}

export function createRuntimeDiagnostics(dataDir: string, opts: RuntimeDiagnosticsOptions = {}) {
  const runId = randomUUID()
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const diagDir = join(dataDir, 'diagnostics')
  const logFile = join(diagDir, 'runtime.log')
  const maxLogBytes = Math.max(16 * 1024, opts.maxLogBytes ?? 2 * 1024 * 1024)
  const maxRotatedFiles = Math.max(1, Math.min(5, opts.maxRotatedFiles ?? 2))
  const aggregateWindowMs = Math.max(1000, opts.aggregateWindowMs ?? 60_000)
  const maxBackoffMs = Math.max(1000, opts.maxBackoffMs ?? 30_000)
  const fatalDbThreshold = Math.max(2, opts.fatalDbThreshold ?? 5)

  let lastEffectiveEvent: { at: string; event: string; worker?: string } | null = null
  let exitRecorded = false
  let fatalTriggered = false
  let consecutiveDbErrors = 0

  const workers = new Map<string, WorkerHealth>()
  const recentErrors: Array<{ at: string; worker: string; category: RuntimeErrorCategory; message: string; count: number }> = []
  const errorAggregation = new Map<string, { lastLoggedAt: number; suppressed: number }>()
  const activeAsync = new Set<string>()

  function ensureDir() {
    try {
      mkdirSync(diagDir, { recursive: true, mode: 0o700 })
    } catch {}
  }

  function rotateIfNeeded() {
    try {
      if (!existsSync(logFile)) return
      const st = statSync(logFile)
      if (st.size < maxLogBytes) return
      for (let i = maxRotatedFiles; i >= 1; i--) {
        const dst = `${logFile}.${i}`
        const src = i === 1 ? logFile : `${logFile}.${i - 1}`
        if (existsSync(dst) && i === maxRotatedFiles) {
          try { unlinkSync(dst) } catch {}
        }
        if (existsSync(src)) {
          try { renameSync(src, dst) } catch {}
        }
      }
    } catch {}
  }

  function writeEvent(ev: RuntimeDiagnosticEvent) {
    try {
      ensureDir()
      rotateIfNeeded()
      const line = JSON.stringify(ev) + '\n'
      appendFileSync(logFile, line, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Diagnostic logging must never crash the host.
    }
  }

  function workerState(name: string): WorkerHealth {
    let w = workers.get(name)
    if (!w) {
      w = {
        name,
        okCount: 0,
        errorCount: 0,
        consecutiveErrors: 0,
        lastOkAt: null,
        lastErrorAt: null,
        lastError: null,
        lastCategory: null,
        backoffUntil: null
      }
      workers.set(name, w)
    }
    return w
  }

  function recordLifecycle(event: string, meta?: Record<string, unknown>) {
    const at = new Date().toISOString()
    lastEffectiveEvent = { at, event }
    writeEvent({
      at,
      runId,
      pid: process.pid,
      level: 'info',
      event,
      category: 'lifecycle',
      ...(meta ? { meta: redactSensitiveValue(meta) as Record<string, unknown> } : {})
    })
  }

  function recordExit(category: 'graceful_shutdown' | 'signal' | 'fatal_exception' | 'fatal_db' | 'unknown', detail?: {
    exitCode?: number | null
    signal?: string | null
    error?: unknown
  }) {
    if (exitRecorded) return
    exitRecorded = true
    const at = new Date().toISOString()
    const err = detail?.error
    writeEvent({
      at,
      runId,
      pid: process.pid,
      level: category === 'graceful_shutdown' ? 'info' : 'fatal',
      event: `exit:${category}`,
      category: 'exit',
      exitCode: detail?.exitCode ?? null,
      signal: detail?.signal ?? null,
      ...(err ? {
        errorName: err instanceof Error ? err.name : 'Error',
        message: redactSensitiveText(err instanceof Error ? err.message : String(err), 1000),
        stack: err instanceof Error && err.stack ? redactSensitiveText(err.stack, 2000) : undefined
      } : {})
    })
  }

  function handleWorkerError(worker: string, err: unknown, ctx?: { closing?: boolean; dbOpen?: boolean }) {
    const category = classifyRuntimeError(err, ctx)
    if (category === 'shutdown_race') return
    const nowMs = Date.now()
    const at = new Date(nowMs).toISOString()
    const w = workerState(worker)
    const msg = redactSensitiveText(err instanceof Error ? err.message : String(err), 600)
    const errName = err instanceof Error ? err.name : 'Error'
    w.errorCount++
    w.consecutiveErrors++
    w.lastErrorAt = at
    w.lastError = msg
    w.lastCategory = category

    const isDbError = category === 'fatal_db' || /SQLITE_|database is locked|database disk image/i.test(msg)
    if (isDbError) consecutiveDbErrors++

    const backoffMs = Math.min(maxBackoffMs, 500 * Math.pow(2, Math.min(6, w.consecutiveErrors - 1)))
    w.backoffUntil = new Date(nowMs + backoffMs).toISOString()

    const aggKey = `${worker}:${errName}:${msg.slice(0, 120)}`
    const agg = errorAggregation.get(aggKey)
    let suppressedCount = 0
    let shouldLog = true
    if (agg && nowMs - agg.lastLoggedAt < aggregateWindowMs && category !== 'fatal_db') {
      agg.suppressed++
      shouldLog = false
    } else {
      suppressedCount = agg?.suppressed ?? 0
      errorAggregation.set(aggKey, { lastLoggedAt: nowMs, suppressed: 0 })
      if (errorAggregation.size > 200) {
        const firstKey = errorAggregation.keys().next().value
        if (firstKey !== undefined) errorAggregation.delete(firstKey)
      }
    }

    const lastRecent = recentErrors[recentErrors.length - 1]
    if (lastRecent && lastRecent.worker === worker && lastRecent.message === msg) {
      lastRecent.count++
      lastRecent.at = at
    } else {
      recentErrors.push({ at, worker, category, message: msg, count: 1 })
      if (recentErrors.length > 40) recentErrors.shift()
    }

    if (shouldLog) {
      writeEvent({
        at,
        runId,
        pid: process.pid,
        level: category === 'fatal_db' ? 'fatal' : 'error',
        event: 'worker_error',
        worker,
        category,
        errorName: errName,
        message: msg,
        stack: err instanceof Error && err.stack ? redactSensitiveText(err.stack, 1500) : undefined,
        ...(suppressedCount > 0 ? { suppressedCount } : {})
      })
    }

    if ((category === 'fatal_db' || consecutiveDbErrors >= fatalDbThreshold) && !fatalTriggered) {
      fatalTriggered = true
      recordExit('fatal_db', { error: err })
      opts.onFatal?.({ category: 'fatal_db', worker, error: err })
    }
  }

  function handleWorkerOk(worker: string) {
    const at = new Date().toISOString()
    const w = workerState(worker)
    w.okCount++
    w.consecutiveErrors = 0
    w.backoffUntil = null
    w.lastOkAt = at
    consecutiveDbErrors = 0
    lastEffectiveEvent = { at, event: 'worker_ok', worker }
  }

  function runIsolatedSync(worker: string, fn: () => unknown, ctx?: { closing?: boolean; dbOpen?: boolean; skipBackoff?: boolean }) {
    if (ctx?.closing) return
    const w = workerState(worker)
    if (!ctx?.skipBackoff && w.backoffUntil && Date.now() < Date.parse(w.backoffUntil)) return
    try {
      const result = fn()
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        if (activeAsync.has(worker)) return
        activeAsync.add(worker)
        void Promise.resolve(result)
          .then(() => handleWorkerOk(worker))
          .catch(err => handleWorkerError(worker, err, ctx))
          .finally(() => activeAsync.delete(worker))
      } else {
        handleWorkerOk(worker)
      }
    } catch (err) {
      handleWorkerError(worker, err, ctx)
    }
  }

  function runIsolatedAsync(worker: string, fn: () => Promise<unknown> | unknown, ctx?: { closing?: boolean; dbOpen?: boolean; skipBackoff?: boolean }) {
    if (ctx?.closing || activeAsync.has(worker)) return
    const w = workerState(worker)
    if (!ctx?.skipBackoff && w.backoffUntil && Date.now() < Date.parse(w.backoffUntil)) return
    activeAsync.add(worker)
    let promise: Promise<unknown>
    try {
      promise = Promise.resolve(fn())
    } catch (err) {
      activeAsync.delete(worker)
      handleWorkerError(worker, err, ctx)
      return
    }
    void promise
      .then(() => handleWorkerOk(worker))
      .catch(err => handleWorkerError(worker, err, ctx))
      .finally(() => activeAsync.delete(worker))
  }

  const onUncaughtMonitor = (err: Error, origin: string) => {
    recordExit('fatal_exception', { error: err })
    writeEvent({
      at: new Date().toISOString(),
      runId,
      pid: process.pid,
      level: 'fatal',
      event: 'uncaught_exception_monitor',
      category: 'exit',
      errorName: err?.name ?? 'Error',
      message: redactSensitiveText(err?.message ?? String(err), 1000),
      stack: err?.stack ? redactSensitiveText(err.stack, 2000) : undefined,
      meta: { origin }
    })
  }

  if (opts.installProcessMonitor) {
    process.on('uncaughtExceptionMonitor', onUncaughtMonitor)
  }

  function close() {
    if (opts.installProcessMonitor) {
      process.off('uncaughtExceptionMonitor', onUncaughtMonitor)
    }
    recordExit('graceful_shutdown', { exitCode: 0 })
  }

  function snapshot() {
    const mem = process.memoryUsage()
    return {
      runId,
      pid: process.pid,
      version: opts.version ?? '0.1.0',
      platform: process.platform,
      nodeVersion: process.version,
      startedAt,
      uptimeMs: Date.now() - startedMs,
      logPath: logFile,
      fatalTriggered,
      lastEffectiveEvent,
      memoryBytes: {
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal
      },
      workers: [...workers.values()],
      recentErrors: [...recentErrors]
    }
  }

  recordLifecycle('server_start', {
    version: opts.version ?? '0.1.0',
    platform: process.platform,
    nodeVersion: process.version
  })

  return {
    runId,
    logFile,
    runIsolatedSync,
    runIsolatedAsync,
    recordLifecycle,
    recordExit,
    snapshot,
    close
  }
}

export function writeLocalLoginTicketFile(dataDir: string, info: { url: string; expiresAt: number; pid: number }) {
  const file = join(dataDir, 'login-ticket.local.json')
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      file,
      JSON.stringify(
        {
          url: info.url,
          expiresAt: new Date(info.expiresAt).toISOString(),
          createdAt: new Date().toISOString(),
          pid: info.pid,
          note: '一次性本机登录链接；使用一次或过期后将自动失效。请勿分享或提交到日志。'
        },
        null,
        2
      ),
      { mode: 0o600 }
    )
  } catch {}
  return file
}

export function clearLocalLoginTicketFile(dataDir: string) {
  const file = join(dataDir, 'login-ticket.local.json')
  try {
    if (existsSync(file)) unlinkSync(file)
  } catch {}
}
