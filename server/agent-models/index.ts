import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, now, one, transaction } from '../db/primitives.ts'
import { importCcSwitchMigration, previewCcSwitchMigration } from './migration.ts'
import {
  applyCodexNativeProviderConfig,
  applyDshNativeProviderConfig,
  applyHermesNativeProviderConfig,
  getDshMutationTargets,
  getHermesMutationTargets,
  readCodexNativeConfig,
  restoreBackedUpFiles,
  upsertCodexMcpServer,
  upsertHermesMcpServer,
  type BackedUpNativeFile
} from './native-config.ts'
import {
  normalizeHomePath,
  readConnectorInstanceHints,
  resolveAgentExecutionPlan,
  type ConnectorInstanceHint,
  type ResolvedExecutionPlan
} from './resolver.ts'
import {
  ensureBuiltinProviders,
  getAgentProvider,
  getCredentialStorageCapabilities,
  getInstanceBinding,
  getLegacyImport,
  listAgentProviders,
  listInstanceBindings,
  listLegacyImports,
  normalizeModelEntries,
  readProviderCredentialForOrigin,
  recordBindingTestResult,
  saveAgentProvider,
  saveInstanceBinding,
  setThreadModelSelection,
  updateLegacyImport,
  updateProviderDiscoveryCache,
  type AgentAdapterKey,
  type AgentModelEntry,
  type AgentProviderRecord,
  type AgentTestReport
} from './store.ts'

export * from './store.ts'
export * from './native-config.ts'
export * from './resolver.ts'
export * from './migration.ts'

export type AgentModelRuntimeHooks = {
  /** Per-instance non-disruptive reload via node WS */
  reloadInstance?: (
    instanceId: string,
    opts?: { allowScopeChange?: boolean }
  ) => Promise<{ ok: boolean; error?: string; models?: any[]; effortOptions?: string[]; runtimeScopeId?: string | null }>
  /** Temporarily pause/resume dispatch for specific affected instances during atomic apply without stopping unrelated instances */
  pauseInstanceDispatch?: (instanceIds: string[], paused: boolean) => void
  /** Desktop bridge hook to sync per-instance connector settings (e.g. codexProviderMode) without global restart */
  syncDesktopInstanceMode?: (input: {
    instanceId: string
    adapterKey: AgentAdapterKey
    codexProviderMode?: 'official' | 'native'
  }) => Promise<{ ok: boolean; error?: string; previousMode?: 'official' | 'native' | null }>
  /** Optional custom fetch for endpoint /models discovery (for tests) */
  fetchFn?: typeof fetch
  /** Legacy CC Switch data roots for migration scan */
  legacyRoots?: () => string[]
  /** Real Agent-path inference verification hook */
  runInferenceProbe?: (input: {
    instanceId: string
    providerId: string | null
    modelId: string | null
    reasoningEffort: string | null
    appliedVersion: number
  }) => Promise<{
    ok: boolean
    errorCode?: string
    message: string
    effectiveModel?: string | null
    effectiveEffort?: string | null
    providerConfirmed?: boolean
    modelConfirmed?: boolean
    effortConfirmed?: boolean
    rerouted?: boolean
  }>
}

type ApplyRecoveryJournal = {
  version: 1 | 2
  id: string
  startedAt: string
  instanceId: string
  adapterKey?: AgentAdapterKey
  affectedInstances: string[]
  /** v2 unified file backups covering Codex, DSH, and Hermes */
  files?: BackedUpNativeFile[]
  /** Legacy v1 Codex fields (kept for backward-compatible recovery on upgrade) */
  codexHome?: string | null
  backupConfigPath?: string | null
  backupAuthPath?: string | null
  configExisted?: boolean
  authExisted?: boolean
  authModified?: boolean
  previousModes: Record<string, 'official' | 'native'>
  previousScopes: Record<string, string | null>
}

const inFlightApplyLocks = new Set<string>()
const LEGACY_RECOVERY_JOURNAL_FILE = 'agent-apply-recovery.json'
const RECOVERY_JOURNALS_DIR = '.agent-apply-journals'
const MAX_DISCOVERY_BODY_BYTES = 2 * 1024 * 1024

function sanitizeErrorText(raw: string): string {
  return String(raw || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .slice(0, 500)
}

function defaultLegacyRoots(dir: string, hooks?: AgentModelRuntimeHooks): string[] {
  const roots = new Set<string>()
  if (hooks?.legacyRoots) {
    for (const r of hooks.legacyRoots()) if (r) roots.add(r)
  }
  const sibling = join(dirname(dir), 'agent-manager')
  if (existsSync(sibling)) roots.add(sibling)
  const nested = join(dir, 'agent-manager')
  if (existsSync(nested)) roots.add(nested)
  if (process.env.MAOQIU_AGENT_MANAGER_DATA) roots.add(process.env.MAOQIU_AGENT_MANAGER_DATA)
  return [...roots]
}

function activeRunCountFor(db: DatabaseSync, instanceId: string): number {
  const row = one(
    db,
    `SELECT COUNT(*) AS c FROM runs WHERE instanceId=? AND status IN ('queued','running','waiting_input','cancelling','uncertain')`,
    instanceId
  )
  return Number(row?.c ?? 0)
}

function journalPathFor(dir: string, journalId: string): string {
  return join(dir, RECOVERY_JOURNALS_DIR, `${journalId}.json`)
}

function writeJournalAtomic(dir: string, journal: ApplyRecoveryJournal) {
  const jDir = join(dir, RECOVERY_JOURNALS_DIR)
  mkdirSync(jDir, { recursive: true })
  const target = journalPathFor(dir, journal.id)
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(journal, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function clearJournalAndBackups(dir: string, journalId: string, explicitFilePath?: string) {
  rmSync(explicitFilePath ?? journalPathFor(dir, journalId), { force: true })
  rmSync(join(dir, '.agent-apply-backups', journalId), { recursive: true, force: true })
}

function backupNativeTargets(backupDir: string, targetPaths: string[]): BackedUpNativeFile[] {
  mkdirSync(backupDir, { recursive: true })
  return targetPaths.map((targetPath, idx) => {
    const existed = existsSync(targetPath)
    if (!existed) return { targetPath, backupPath: null, existed: false }
    const backupPath = join(backupDir, `file-${idx}.bak`)
    writeFileSync(backupPath, readFileSync(targetPath, 'utf8'), { mode: 0o600 })
    return { targetPath, backupPath, existed: true }
  })
}

function isolateInstancesInDb(db: DatabaseSync, dir: string, instanceIds: string[], reason: string) {
  const hints = readConnectorInstanceHints(dir)
  transaction(db, () => {
    for (const instId of instanceIds) {
      const existing = getInstanceBinding(db, instId)
      const inst = one(db, 'SELECT adapterKey FROM instances WHERE id=?', instId)
      const hint = hints.find(h => h.id === instId)
      const adapterKey = (existing?.adapterKey ?? inst?.adapterKey ?? hint?.adapterKey) as AgentAdapterKey | undefined
      if (!adapterKey || !['codex', 'dsh', 'hermes', 'antigravity'].includes(adapterKey)) continue
      saveInstanceBinding(db, dir, {
        instanceId: instId,
        adapterKey,
        providerId: existing?.providerId ?? existing?.appliedBinding?.providerId ?? null,
        defaultModel: existing?.defaultModel ?? existing?.appliedBinding?.defaultModel ?? null,
        defaultEffort: existing?.defaultEffort ?? existing?.appliedBinding?.defaultEffort ?? null,
        applyState: 'failed',
        isolatedReason: reason,
        clearPendingIntent: true
      })
    }
  })
}

function journalFilesForRecovery(journal: ApplyRecoveryJournal): BackedUpNativeFile[] {
  if (Array.isArray(journal.files)) return journal.files
  const legacy: BackedUpNativeFile[] = []
  if (journal.codexHome) {
    legacy.push({
      targetPath: join(journal.codexHome, 'config.toml'),
      backupPath: journal.backupConfigPath ?? null,
      existed: Boolean(journal.configExisted)
    })
    if (journal.authModified !== false) {
      legacy.push({
        targetPath: join(journal.codexHome, 'auth.json'),
        backupPath: journal.backupAuthPath ?? null,
        existed: Boolean(journal.authExisted)
      })
    }
  }
  return legacy
}

/**
 * Recovers ALL interrupted agent-model apply transactions left over from mid-apply crashes.
 * Each concurrent apply writes its own journal under `.agent-apply-journals/<id>.json` (with
 * legacy single-file fallback), so concurrent applies never overwrite or delete each other.
 * Corrupt journals are quarantined and affected or in-flight local instances are isolated cleanly.
 */
export async function recoverInterruptedAgentApply(
  db: DatabaseSync,
  dir: string,
  hooks?: AgentModelRuntimeHooks
): Promise<{ recovered: boolean; isolated: boolean; recoveredCount: number; isolatedCount: number; detail?: string }> {
  const journalPaths: string[] = []
  const legacyPath = join(dir, LEGACY_RECOVERY_JOURNAL_FILE)
  if (existsSync(legacyPath)) journalPaths.push(legacyPath)
  const jDir = join(dir, RECOVERY_JOURNALS_DIR)
  if (existsSync(jDir)) {
    for (const name of readdirSync(jDir)) {
      if (name.endsWith('.json')) journalPaths.push(join(jDir, name))
    }
  }
  if (!journalPaths.length) {
    return { recovered: false, isolated: false, recoveredCount: 0, isolatedCount: 0 }
  }

  let recoveredCount = 0
  let isolatedCount = 0
  const details: string[] = []

  for (const journalPath of journalPaths) {
    let rawText = ''
    let journal: ApplyRecoveryJournal | null = null
    let parseErr: string | null = null
    try {
      rawText = readFileSync(journalPath, 'utf8')
      journal = JSON.parse(rawText) as ApplyRecoveryJournal
    } catch (error) {
      parseErr = (error as Error).message
    }

    const valid = Boolean(
      !parseErr &&
      journal &&
      (journal.version === 1 || journal.version === 2) &&
      typeof journal.id === 'string' &&
      Array.isArray(journal.affectedInstances) &&
      journal.affectedInstances.length > 0
    )

    if (!valid || !journal) {
      // Quarantine corrupt journal so it doesn't loop forever while preserving forensic evidence
      const stamp = Date.now()
      const corruptDir = join(dir, RECOVERY_JOURNALS_DIR)
      mkdirSync(corruptDir, { recursive: true })
      const quarantinePath = join(corruptDir, `corrupt-${stamp}-${randomUUID().slice(0, 8)}.bak`)
      try {
        renameSync(journalPath, quarantinePath)
      } catch {
        rmSync(journalPath, { force: true })
      }
      // Best-effort extraction of affected instance IDs from corrupt text; fall back to in-flight local bindings
      const extractedIds = new Set<string>()
      const idMatches = rawText.matchAll(/"instanceId"\s*:\s*"([A-Za-z0-9_.-]{1,64})"/g)
      for (const m of idMatches) extractedIds.add(m[1])
      if (!extractedIds.size) {
        for (const b of listInstanceBindings(db)) {
          if (b.applyState === 'saved' || b.applyState === 'pending_apply' || b.applyState === 'failed') {
            extractedIds.add(b.instanceId)
          }
        }
      }
      const reason = `中断恢复日志已损坏（${parseErr || '格式无效'}），已隔离备份至 ${quarantinePath}，请核对原生配置后重新应用或回滚`
      if (extractedIds.size) {
        isolateInstancesInDb(db, dir, [...extractedIds], reason)
        isolatedCount += extractedIds.size
      } else {
        isolatedCount += 1
      }
      details.push(reason)
      continue
    }

    const errors: string[] = []
    const files = journalFilesForRecovery(journal)
    if (files.length) {
      const rb = restoreBackedUpFiles(files)
      if (!rb.ok) errors.push(...rb.errors)
    }

    for (const [instId, prevMode] of Object.entries(journal.previousModes || {})) {
      if (hooks?.syncDesktopInstanceMode) {
        try {
          const res = await hooks.syncDesktopInstanceMode({ instanceId: instId, adapterKey: 'codex', codexProviderMode: prevMode })
          if (!res.ok) errors.push(`恢复实例 ${instId} 模式失败：${res.error || '未知错误'}`)
        } catch (e) {
          errors.push(`恢复实例 ${instId} 模式异常：${(e as Error).message}`)
        }
      }
    }

    for (const [instId, prevScope] of Object.entries(journal.previousScopes || {})) {
      if (prevScope) {
        db.prepare('UPDATE instances SET runtimeScopeId=? WHERE id=?').run(prevScope, instId)
      }
    }

    if (errors.length) {
      const reason = '启动恢复未能完整还原上次中断的配置应用：' + errors.join('；')
      isolateInstancesInDb(db, dir, journal.affectedInstances, reason)
      isolatedCount += journal.affectedInstances.length
      details.push(reason)
      continue
    }

    // Reload any affected instance that happens to be online already
    if (hooks?.reloadInstance) {
      for (const instId of journal.affectedInstances) {
        const instRow = one(db, 'SELECT online FROM instances WHERE id=?', instId)
        if (!instRow?.online) continue
        try {
          const rr = await hooks.reloadInstance(instId, { allowScopeChange: true })
          if (!rr.ok) errors.push(`恢复重载实例 ${instId} 失败：${rr.error || '未知错误'}`)
        } catch (e) {
          errors.push(`恢复重载实例 ${instId} 异常：${(e as Error).message}`)
        }
      }
    }

    if (errors.length) {
      const reason = '启动恢复文件已还原，但重载在线实例失败：' + errors.join('；')
      isolateInstancesInDb(db, dir, journal.affectedInstances, reason)
      isolatedCount += journal.affectedInstances.length
      details.push(reason)
      continue
    }

    clearJournalAndBackups(dir, journal.id, journalPath)
    recoveredCount += 1
    details.push(`已自动恢复实例 ${journal.affectedInstances.join('、')} 上次中断的配置应用。`)
  }

  return {
    recovered: recoveredCount > 0 && isolatedCount === 0,
    isolated: isolatedCount > 0,
    recoveredCount,
    isolatedCount,
    detail: details.join(' ')
  }
}

export function listAgentInstancesOverview(
  db: DatabaseSync,
  dir: string,
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
): {
  providers: AgentProviderRecord[]
  instances: ResolvedExecutionPlan[]
  credentialStorage: ReturnType<typeof getCredentialStorageCapabilities>
  legacyImports: ReturnType<typeof listLegacyImports>
} {
  ensureBuiltinProviders(db)
  const providers = listAgentProviders(db, dir)
  const hints = opts.connectorHints ?? readConnectorInstanceHints(dir)
  const dbInstances = db
    .prepare(`SELECT id, adapterKey FROM instances WHERE id!='main' AND adapterKey IN ('codex','dsh','hermes','antigravity') ORDER BY id ASC`)
    .all() as Array<{ id: string; adapterKey: string }>
  const idSet = new Set<string>()
  for (const row of dbInstances) idSet.add(String(row.id))
  for (const h of hints) idSet.add(h.id)
  for (const b of listInstanceBindings(db)) idSet.add(b.instanceId)

  const instances = [...idSet]
    .sort()
    .map(instanceId => resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints }))
  return {
    providers,
    instances,
    credentialStorage: getCredentialStorageCapabilities(dir),
    legacyImports: listLegacyImports(db)
  }
}

export function manageProviderModels(
  db: DatabaseSync,
  dir: string,
  providerId: string,
  action: 'add' | 'remove' | 'disable' | 'enable' | 'replace',
  payload: { model?: unknown; modelId?: string; models?: unknown }
): AgentProviderRecord {
  const provider = getAgentProvider(db, dir, providerId)
  let next = [...provider.models]
  if (action === 'replace') {
    next = normalizeModelEntries(payload.models, 'manual')
  } else if (action === 'add') {
    const incoming = normalizeModelEntries(Array.isArray(payload.models) ? payload.models : [payload.model ?? payload.modelId], 'manual')
    if (!incoming.length) fail('请提供有效的模型 ID')
    for (const entry of incoming) {
      const idx = next.findIndex(m => m.id === entry.id)
      if (idx >= 0) next[idx] = { ...next[idx], ...entry, disabled: false }
      else next.push(entry)
    }
  } else if (action === 'remove') {
    const targetId = String(payload.modelId || '').trim()
    if (!targetId) fail('请指定要移除的模型 ID')
    next = next.filter(m => m.id !== targetId)
  } else if (action === 'disable' || action === 'enable') {
    const targetId = String(payload.modelId || '').trim()
    if (!targetId) fail('请指定要操作的模型 ID')
    const idx = next.findIndex(m => m.id === targetId)
    if (idx >= 0) {
      next[idx] = { ...next[idx], disabled: action === 'disable' ? true : undefined }
    } else if (action === 'disable') {
      const fromCache = provider.cachedModels.find(m => m.id === targetId)
      next.push({
        id: targetId,
        label: fromCache?.label ?? targetId,
        source: 'manual',
        disabled: true
      })
    }
  }
  return saveAgentProvider(db, dir, {
    id: provider.id,
    name: provider.name,
    adapterKey: provider.adapterKey,
    models: next
  }).provider
}

/**
 * Strictly isolated, read-only model discovery:
 * - NEVER triggers instance reload/restart just to refresh models.
 * - NEVER writes live instance models into a different provider's cache (only when provider === instance's activeProviderId).
 * - HTTP discovery uses redirect:'error', caps response size <= 2 MiB, sanitizes errors, and preserves previous cache on failure.
 */
export async function discoverAgentModels(
  db: DatabaseSync,
  dir: string,
  input: { instanceId?: string; providerId?: string },
  hooks?: AgentModelRuntimeHooks
): Promise<{
  ok: boolean
  source: 'live_connector' | 'provider_http' | 'cache'
  models: AgentModelEntry[]
  cachedAt: string | null
  error: string | null
  emptyReason: string | null
}> {
  ensureBuiltinProviders(db)
  let provider: AgentProviderRecord | null = null
  let planBefore: ResolvedExecutionPlan | null = null
  if (input.instanceId) {
    planBefore = resolveAgentExecutionPlan(db, dir, {
      instanceId: input.instanceId,
      requestedProviderId: input.providerId ?? null
    })
    provider = input.providerId ? getAgentProvider(db, dir, input.providerId) : planBefore.provider
  } else if (input.providerId) {
    provider = getAgentProvider(db, dir, input.providerId)
  }

  // 1. Read-only live connector catalog — ONLY when target provider MATCHES the instance's activeProviderId!
  if (input.instanceId && planBefore) {
    const matchesActive = !provider || provider.id === planBefore.activeProviderId
    if (matchesActive && planBefore.online) {
      const instRow = one(db, 'SELECT capabilities FROM instances WHERE id=?', input.instanceId)
      const caps = instRow?.capabilities ? JSON.parse(String(instRow.capabilities)) : {}
      const liveRaw = Array.isArray(caps?.models) ? caps.models : []
      const liveError = typeof caps?.modelListError === 'string' && caps.modelListError ? caps.modelListError : null
      if (liveError && !liveRaw.length) {
        if (provider) updateProviderDiscoveryCache(db, dir, provider.id, { error: liveError })
        return {
          ok: false,
          source: 'cache',
          models: provider?.cachedModels ?? [],
          cachedAt: provider?.cachedAt ?? null,
          error: liveError,
          emptyReason: null
        }
      }
      if (liveRaw.length > 0) {
        const normalized = normalizeModelEntries(liveRaw, 'discovered')
        if (provider) {
          updateProviderDiscoveryCache(db, dir, provider.id, { models: normalized, error: null })
        }
        return {
          ok: true,
          source: 'live_connector',
          models: normalized,
          cachedAt: now(),
          error: null,
          emptyReason: null
        }
      }
    }
  }

  // 2. If provider has a custom HTTP endpoint (e.g. Codex custom OpenAI-compatible provider), query GET /models safely
  if (provider && provider.baseUrl && (provider.authMode === 'api_key' || provider.authMode === 'env_key')) {
    const expectedOrigin = URL.parse(provider.baseUrl)?.origin ?? null
    const credCheck = readProviderCredentialForOrigin(dir, provider.id, expectedOrigin, {
      protocol: provider.protocol,
      authMode: provider.authMode
    })
    if (credCheck.originMismatch) {
      const msg = '供应商端点域名、协议或认证方式已变更，为保护凭据安全已阻止自动携带旧密钥，请重新保存 API Key 后重试。'
      updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
      return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
    }
    const token =
      provider.authMode === 'env_key'
        ? (provider.envKeyName ? process.env[provider.envKeyName] ?? null : null)
        : (credCheck.value || (provider.envKeyName ? process.env[provider.envKeyName] ?? null : null))
    const headers: Record<string, string> = { Accept: 'application/json' }
    const rawProto = String(provider.protocol || provider.wireApi || '').toLowerCase()
    if (rawProto.includes('anthropic') || rawProto === 'messages') {
      headers['anthropic-version'] = '2023-06-01'
    }
    for (const [k, v] of Object.entries(provider.headers ?? {})) {
      headers[k] = v
    }
    if (token) {
      if (rawProto.includes('anthropic') || rawProto === 'messages') {
        headers['x-api-key'] = token
      } else if (rawProto.includes('gemini') || rawProto.includes('google')) {
        headers['x-goog-api-key'] = token
      } else {
        headers.Authorization = `Bearer ${token}`
      }
    }
    const endpoint = provider.baseUrl.replace(/\/$/, '') + '/models'
    const fetchImpl = hooks?.fetchFn ?? fetch
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 10000)
    try {
      const res = await fetchImpl(endpoint, { method: 'GET', headers, redirect: 'error', signal: ctrl.signal })
      if (!res.ok) {
        const msg = `模型发现请求返回 HTTP ${res.status}`
        updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
        return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
      }
      const rawText = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json())
      if (Buffer.byteLength(rawText, 'utf8') > MAX_DISCOVERY_BODY_BYTES) {
        const msg = '供应商 /models 响应体超过 2 MiB 安全上限，已拒绝解析'
        updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
        return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
      }
      const data = JSON.parse(rawText) as any
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
      const models = normalizeModelEntries(
        list.map((m: any) =>
          typeof m === 'string'
            ? { id: m, label: m, source: 'discovered' }
            : { id: String(m?.id || m?.model || '').trim(), label: String(m?.name || m?.display_name || m?.id || m?.model || '').trim(), source: 'discovered' }
        ),
        'discovered'
      )
      const updated = updateProviderDiscoveryCache(db, dir, provider.id, { models, error: null })
      return {
        ok: true,
        source: 'provider_http',
        models: updated.cachedModels,
        cachedAt: updated.cachedAt,
        error: null,
        emptyReason: models.length ? null : '供应商 /models 返回了空列表；你仍可手动添加模型 ID。'
      }
    } catch (e) {
      const rawMsg = (e as Error).name === 'AbortError' ? '模型发现请求超时（10 秒）' : `模型发现失败：${(e as Error).message}`
      const msg = sanitizeErrorText(rawMsg)
      updateProviderDiscoveryCache(db, dir, provider.id, { error: msg })
      return { ok: false, source: 'cache', models: provider.cachedModels, cachedAt: provider.cachedAt, error: msg, emptyReason: null }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    ok: false,
    source: 'cache',
    models: provider?.cachedModels ?? [],
    cachedAt: provider?.cachedAt ?? null,
    error: input.instanceId && planBefore && provider && provider.id !== planBefore.activeProviderId
      ? '该供应商尚未应用到此实例且不支持独立 HTTP /models 查询，暂无法借用其他供应商的在线模型目录。'
      : input.instanceId
        ? '实例当前离线或原生客户端未返回模型目录。'
        : '当前供应商不支持直接 HTTP 模型发现，请通过已应用该供应商的在线实例发现或手动添加模型 ID。',
    emptyReason: '无可用在线发现途径；可手动添加模型 ID。'
  }
}

export function selectThreadOrRunModel(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    threadId?: string | null
    providerId?: string | null
    modelId?: string | null
    reasoningEffort?: string | null
    scope?: 'run' | 'thread'
  }
) {
  const plan = resolveAgentExecutionPlan(db, dir, {
    instanceId: input.instanceId,
    threadId: input.threadId,
    requestedProviderId: input.providerId,
    requestedModelId: input.modelId,
    requestedEffort: input.reasoningEffort
  })
  if (plan.isolatedReason) {
    fail(`实例当前处于配置恢复隔离状态（${plan.isolatedReason}），请先恢复配置后再选择模型`, 409)
  }
  if (input.providerId) {
    if (!plan.provider) fail(`指定的供应商「${input.providerId}」不存在`, 404)
    if (plan.provider.adapterKey !== plan.adapterKey) {
      fail(`供应商「${plan.provider.name}」与实例类型 ${plan.adapterKey} 不匹配`, 409)
    }
    if (!plan.provider.enabled) {
      fail(`供应商「${plan.provider.name}」已停用`, 409)
    }
  }
  if (input.modelId) {
    const entry = plan.availableModels.find(m => m.id === input.modelId)
    if (entry?.disabled) fail(`模型「${input.modelId}」已停用，请先启用或选择其他模型`, 409)
  }
  if (input.reasoningEffort && plan.adapterKey === 'hermes' && !plan.supportedEfforts.length) {
    fail('Hermes 原生 ACP 当前未声明推理强度选项，无法设置推理强度', 409)
  }
  if (input.reasoningEffort) {
    const modelEfforts = input.modelId ? plan.availableModels.find(m => m.id === input.modelId)?.supportedEfforts : undefined
    const strictEfforts = modelEfforts?.length ? modelEfforts : plan.provider?.supportedEfforts?.length ? plan.provider.supportedEfforts : null
    if (strictEfforts && !strictEfforts.includes(input.reasoningEffort)) {
      fail(`不支持的推理强度「${input.reasoningEffort}」，可选值：${strictEfforts.join(', ')}`, 400)
    }
  }

  const scope = input.scope ?? 'run'
  if (input.threadId) {
    const thread = one(db, 'SELECT id, instanceId, state FROM threads WHERE id=?', input.threadId)
    if (!thread) fail('话题不存在', 404)
    if (['deleted', 'purged'].includes(String(thread.state))) fail('会话已移出工作台，无法修改模型选择', 410)
    if (thread.instanceId !== input.instanceId) fail('话题与目标实例不匹配', 409)
    setThreadModelSelection(db, input.threadId, {
      providerId: input.providerId !== undefined ? input.providerId : undefined,
      modelId: input.modelId !== undefined ? input.modelId : undefined,
      reasoningEffort: input.reasoningEffort !== undefined ? input.reasoningEffort : undefined,
      scope
    })
    changed(db, 'model', { threadId: input.threadId })
    return {
      scope,
      persisted: true,
      persistedToInstanceDefaults: false,
      plan: resolveAgentExecutionPlan(db, dir, {
        instanceId: input.instanceId,
        threadId: input.threadId
      })
    }
  }

  // Honest contract when no threadId is provided: do NOT claim it was saved or auto-applied!
  return {
    scope,
    persisted: false,
    persistedToInstanceDefaults: false,
    nextTaskParams: {
      instanceId: input.instanceId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      selectionScope: scope
    },
    note: '未指定 threadId，该选择仅作为下一轮 task_delegate 的显式参数方案，尚未写入任何话题或实例默认配置。',
    plan
  }
}

export function updateInstanceDefaults(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    adapterKey?: AgentAdapterKey
    providerId?: string | null
    defaultModel?: string | null
    defaultEffort?: string | null
  }
) {
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
  const adapterKey = input.adapterKey ?? plan.adapterKey
  const binding = saveInstanceBinding(db, dir, {
    instanceId: input.instanceId,
    adapterKey,
    providerId: input.providerId,
    defaultModel: input.defaultModel,
    defaultEffort: input.defaultEffort,
    applyState: 'saved'
  })
  return {
    binding,
    plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId })
  }
}

export async function applyInstanceBinding(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks,
  opts: { connectorHints?: ConnectorInstanceHint[]; autoApplyWhenIdle?: boolean } = {}
): Promise<{
  applied: boolean
  applyState: string
  deferred: boolean
  busyInstances: string[]
  affectedInstances: string[]
  rolledBack: boolean
  recoveryRequired: boolean
  message: string
  plan: ResolvedExecutionPlan
}> {
  const hints = opts.connectorHints ?? readConnectorInstanceHints(dir)
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
  const hint = hints.find(h => h.id === instanceId)

  // Guard 1: Remote nodes cannot have local files written from this host
  if (plan.nodeId !== 'local') {
    fail(`实例「${plan.instanceName}」位于远端节点（${plan.nodeId}），本机无法直接写入远端配置；请在目标节点维护其原生配置`, 409)
  }

  const binding = plan.binding ?? saveInstanceBinding(db, dir, {
    instanceId,
    adapterKey: plan.adapterKey,
    providerId: plan.resolved.providerId,
    defaultModel: plan.resolved.modelId,
    defaultEffort: plan.resolved.reasoningEffort,
    applyState: 'saved'
  })
  const provider = binding.providerId ? getAgentProvider(db, dir, binding.providerId) : null
  if (!provider) fail('目标供应商不存在，无法应用', 404)
  if (!provider.enabled) fail(`供应商「${provider.name}」已停用，无法应用`, 409)

  // Guard 2: Local native home is required for writing custom DSH / Hermes providers
  const isCustomWrite = provider.authMode === 'api_key' || provider.authMode === 'env_key'
  if (plan.adapterKey === 'antigravity' && isCustomWrite) {
    fail('Antigravity 通过本机 agy CLI 登录与原生 settings.json 管理凭据，请使用原生配置（antigravity-native）并在 agy CLI 中完成认证', 409)
  }
  if ((plan.adapterKey === 'dsh' || plan.adapterKey === 'hermes') && isCustomWrite && !hint?.configurationHome) {
    fail(
      `${plan.adapterKey.toUpperCase()} 未配置本机原生配置目录（${plan.adapterKey === 'dsh' ? 'DSH_HOME' : 'HERMES_HOME'}），无法写入自定义供应商配置`,
      409
    )
  }

  // Guard 3: Read-only external connector JSON cannot sync codexProviderMode changes
  const desiredCodexMode: 'official' | 'native' | null =
    plan.adapterKey === 'codex'
      ? (provider.authMode === 'official' ? 'official' : 'native')
      : null
  const currentCodexMode = hint?.codexProviderMode ?? 'official'
  if (plan.adapterKey === 'codex' && hint?.editable === false && desiredCodexMode !== currentCodexMode) {
    fail('当前使用只读独立连接器 JSON（MAOQIU_CONNECTOR_CONFIG），无法自动切换 codexProviderMode，请在原配置文件中修改', 409)
  }

  // Acquire per-home/instance concurrency lock to prevent concurrent apply races on the SAME home!
  const lockKey = normalizeHomePath(hint?.configurationHome) || `inst:${instanceId}`
  if (inFlightApplyLocks.has(lockKey)) {
    fail('同一配置目录或实例正在执行配置应用，请稍候重试', 409)
  }
  inFlightApplyLocks.add(lockKey)

  // Pause new dispatches ONLY for affectedInstances during busy-check -> write -> reload!
  hooks?.pauseInstanceDispatch?.(plan.affectedInstances, true)

  const journalId = randomUUID()
  const previousModes: Record<string, 'official' | 'native'> = {}
  const previousScopes: Record<string, string | null> = {}
  let backedUpFiles: BackedUpNativeFile[] = []
  let filesTouched = false
  let configPath: string | null = null
  let modeChangedInstances: string[] = []
  let reloadedInstances: string[] = []
  let journalWritten = false

  try {
    // Check busy runs across target + shared-home siblings AFTER pausing new dispatches (zero race window!)
    const busyInstances = plan.affectedInstances.filter(id => activeRunCountFor(db, id) > 0)
    if (busyInstances.length) {
      saveInstanceBinding(db, dir, {
        instanceId,
        adapterKey: plan.adapterKey,
        providerId: binding.providerId,
        defaultModel: binding.defaultModel,
        defaultEffort: binding.defaultEffort,
        applyState: 'pending_apply',
        pendingAutoApply: opts.autoApplyWhenIdle !== false
      })
      return {
        applied: false,
        applyState: 'pending_apply',
        deferred: true,
        busyInstances,
        affectedInstances: plan.affectedInstances,
        rolledBack: false,
        recoveryRequired: false,
        message: `实例 ${busyInstances.join('、')} 当前有运行中或待核对任务，已挂起为待生效（pending_apply），不会中断正在执行的任务；空闲后可自动或手动应用。`,
        plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
      }
    }

    // Record previous scopes & modes before touching anything
    for (const targetId of plan.affectedInstances) {
      const row = one(db, 'SELECT runtimeScopeId FROM instances WHERE id=?', targetId)
      previousScopes[targetId] = row?.runtimeScopeId ? String(row.runtimeScopeId) : null
      const tHint = hints.find(h => h.id === targetId)
      if (plan.adapterKey === 'codex') {
        previousModes[targetId] = tHint?.codexProviderMode ?? 'official'
      }
    }

    // Determine exact native target files for Codex / DSH / Hermes & back them up BEFORE any write!
    const backupDir = join(dir, '.agent-apply-backups', journalId)
    const targetFilePaths: string[] = []
    const needsCodexFileWrite =
      plan.adapterKey === 'codex' &&
      isCustomWrite &&
      Boolean(hint?.configurationHome)
    const needsDshFileWrite =
      plan.adapterKey === 'dsh' &&
      Boolean(hint?.configurationHome) &&
      (isCustomWrite || Boolean(binding.defaultModel))
    const needsHermesFileWrite =
      plan.adapterKey === 'hermes' &&
      Boolean(hint?.configurationHome) &&
      (isCustomWrite || Boolean(binding.defaultModel) || Boolean(binding.defaultEffort))

    if (needsCodexFileWrite && hint?.configurationHome) {
      targetFilePaths.push(join(hint.configurationHome, 'config.toml'))
      if (provider.authMode === 'api_key') targetFilePaths.push(join(hint.configurationHome, 'auth.json'))
    } else if (needsDshFileWrite && hint?.configurationHome) {
      const dshTargets = getDshMutationTargets(hint.configurationHome, hint.args ?? [], provider.authMode as 'native' | 'api_key' | 'env_key')
      targetFilePaths.push(dshTargets.patchPath)
      if (dshTargets.willTouchCredentials) targetFilePaths.push(dshTargets.credentialsPath)
    } else if (needsHermesFileWrite && hint?.configurationHome) {
      const hermesTargets = getHermesMutationTargets(hint.configurationHome, provider.authMode as 'native' | 'api_key' | 'env_key')
      targetFilePaths.push(hermesTargets.configPath)
      if (hermesTargets.willTouchEnv) targetFilePaths.push(hermesTargets.envPath)
    }

    if (targetFilePaths.length) {
      backedUpFiles = backupNativeTargets(backupDir, targetFilePaths)
    }

    // Write per-transaction recovery journal BEFORE any disk/mode mutation
    const journal: ApplyRecoveryJournal = {
      version: 2,
      id: journalId,
      startedAt: now(),
      instanceId,
      adapterKey: plan.adapterKey,
      affectedInstances: plan.affectedInstances,
      files: backedUpFiles,
      previousModes,
      previousScopes
    }
    writeJournalAtomic(dir, journal)
    journalWritten = true

    // Step 1: Write adapter-specific native config safely (Codex TOML, DSH Cordis YAML, Hermes YAML/.env)
    const resolveCustomCredential = () => {
      if (!provider.baseUrl) fail(`自定义 ${plan.adapterKey.toUpperCase()} 供应商缺少 Base URL，无法写入原生配置`, 400)
      const expectedOrigin = URL.parse(provider.baseUrl)?.origin ?? null
      const cred = provider.authMode === 'api_key'
        ? readProviderCredentialForOrigin(dir, provider.id, expectedOrigin, { protocol: provider.protocol, authMode: provider.authMode })
        : { value: null, originMismatch: false, protection: null }
      if (cred.originMismatch) {
        fail('供应商 Base URL 域名、协议或认证方式已变更，为防止凭据误发已阻止应用，请重新保存 API Key', 409)
      }
      if (provider.authMode === 'env_key' && !provider.envKeyName) {
        fail('env_key 模式供应商缺少环境变量名（envKeyName）', 400)
      }
      return cred.value ?? undefined
    }
    const providerKey = String(provider.extraConfig?.providerKey || provider.id.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64)

    if (needsCodexFileWrite && hint?.configurationHome) {
      const apiKey = resolveCustomCredential()
      filesTouched = true
      const res = applyCodexNativeProviderConfig(hint.configurationHome, {
        providerKey,
        providerName: provider.name,
        baseUrl: provider.baseUrl!,
        authMode: provider.authMode as 'api_key' | 'env_key',
        wireApi: provider.wireApi || 'responses',
        envKey: provider.envKeyName,
        headers: provider.headers,
        model: binding.defaultModel ?? provider.defaultModel ?? undefined,
        reasoningEffort: binding.defaultEffort ?? provider.defaultEffort ?? undefined,
        apiKey
      })
      configPath = res.configPath
    } else if (needsDshFileWrite && hint?.configurationHome) {
      const apiKey = isCustomWrite ? resolveCustomCredential() : undefined
      filesTouched = true
      const res = applyDshNativeProviderConfig(hint.configurationHome, {
        args: hint.args ?? [],
        providerKey,
        providerName: provider.name,
        authMode: provider.authMode as 'native' | 'api_key' | 'env_key',
        protocol: provider.protocol,
        wireApi: provider.wireApi,
        baseUrl: provider.baseUrl,
        envKey: provider.envKeyName,
        apiKey,
        headers: provider.headers,
        models: [...provider.models, ...provider.cachedModels],
        model: binding.defaultModel ?? provider.defaultModel ?? undefined,
        reasoningEffort: binding.defaultEffort ?? provider.defaultEffort ?? undefined
      })
      configPath = res.patchPath
    } else if (needsHermesFileWrite && hint?.configurationHome) {
      const apiKey = isCustomWrite ? resolveCustomCredential() : undefined
      filesTouched = true
      const res = applyHermesNativeProviderConfig(hint.configurationHome, {
        providerKey,
        providerName: provider.name,
        authMode: provider.authMode as 'native' | 'api_key' | 'env_key',
        protocol: provider.protocol,
        wireApi: provider.wireApi,
        baseUrl: provider.baseUrl,
        envKey: provider.envKeyName,
        apiKey,
        headers: provider.headers,
        models: [...provider.models, ...provider.cachedModels],
        model: binding.defaultModel ?? provider.defaultModel ?? undefined,
        reasoningEffort: binding.defaultEffort ?? provider.defaultEffort ?? undefined
      })
      configPath = res.configPath
    }

    // Step 2: Sync desktop connector codexProviderMode across ALL affected shared-home instances
    if (plan.adapterKey === 'codex' && desiredCodexMode && hooks?.syncDesktopInstanceMode) {
      for (const targetId of plan.affectedInstances) {
        const modeRes = await hooks.syncDesktopInstanceMode({
          instanceId: targetId,
          adapterKey: 'codex',
          codexProviderMode: desiredCodexMode
        })
        if (!modeRes.ok) throw Error(modeRes.error || `同步实例 ${targetId} 模式失败`)
        modeChangedInstances.push(targetId)
      }
    }

    // Step 3: Per-instance non-disruptive local reload (ONLY affectedInstances, NEVER stopping unrelated instances!)
    const scopeChanged = Boolean(
      (plan.adapterKey === 'codex' && (provider.id !== plan.activeProviderId || desiredCodexMode !== currentCodexMode || needsCodexFileWrite)) ||
      (plan.adapterKey === 'dsh' && needsDshFileWrite) ||
      (plan.adapterKey === 'hermes' && needsHermesFileWrite)
    )
    const newScopes: Record<string, string | null> = {}
    let reloadConfirmed = false
    if (hooks?.reloadInstance) {
      for (const targetId of plan.affectedInstances) {
        const instRow = one(db, 'SELECT online FROM instances WHERE id=?', targetId)
        if (!instRow?.online) continue
        const reloadRes = await hooks.reloadInstance(targetId, { allowScopeChange: scopeChanged })
        if (!reloadRes.ok) throw Error(reloadRes.error || `实例 ${targetId} 局部重载失败`)
        reloadedInstances.push(targetId)
        newScopes[targetId] = reloadRes.runtimeScopeId ?? previousScopes[targetId] ?? null
        if (targetId === instanceId) {
          reloadConfirmed = true
          if (Array.isArray(reloadRes.models)) {
            updateProviderDiscoveryCache(db, dir, provider.id, {
              models: normalizeModelEntries(reloadRes.models, 'discovered'),
              error: null
            })
          }
        }
      }
    }

    // Step 4: Atomically persist appliedBinding across ALL affected shared-home instances in ONE SQLite transaction!
    transaction(db, () => {
      for (const targetId of plan.affectedInstances) {
        const targetBinding = targetId === instanceId ? binding : getInstanceBinding(db, targetId)
        saveInstanceBinding(db, dir, {
          instanceId: targetId,
          adapterKey: plan.adapterKey,
          providerId: binding.providerId,
          defaultModel: targetId === instanceId ? binding.defaultModel : (targetBinding?.defaultModel ?? binding.defaultModel),
          defaultEffort: targetId === instanceId ? binding.defaultEffort : (targetBinding?.defaultEffort ?? binding.defaultEffort),
          markApplied: true,
          applyState: 'applied',
          appliedCodexMode: desiredCodexMode,
          appliedRuntimeScopeId: newScopes[targetId] ?? previousScopes[targetId] ?? null,
          effective: {
            providerId: binding.providerId,
            modelId: targetId === instanceId ? (binding.defaultModel ?? provider.defaultModel ?? null) : (targetBinding?.defaultModel ?? provider.defaultModel ?? null),
            reasoningEffort: targetId === instanceId ? (binding.defaultEffort ?? provider.defaultEffort ?? null) : (targetBinding?.defaultEffort ?? provider.defaultEffort ?? null),
            source: reloadConfirmed ? 'local_reload' : 'config_written',
            confirmed: false,
            modelConfirmed: false,
            providerConfirmed: reloadConfirmed,
            effortConfirmed: false,
            runtimeScopeId: newScopes[targetId] ?? previousScopes[targetId] ?? null,
            configPath
          }
        })
      }
    })

    clearJournalAndBackups(dir, journalId)
    journalWritten = false

    return {
      applied: true,
      applyState: 'applied',
      deferred: false,
      busyInstances: [],
      affectedInstances: plan.affectedInstances,
      rolledBack: false,
      recoveryRequired: false,
      message: reloadConfirmed
        ? `已局部应用到实例「${plan.instanceName}」${plan.sharedHomeInstances.length ? `（及共享目录实例 ${plan.sharedHomeInstances.join('、')}）` : ''}并完成轻量重载，未中断其他运行中实例。`
        : `已保存并写入实例「${plan.instanceName}」绑定配置（待在线连接或真实推理探测验证生效）。`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  } catch (error) {
    const failureMsg = sanitizeErrorText((error as Error).message)
    const rollbackErrors: string[] = []

    // Rollback 1: Restore ALL backed-up native files from pre-write disk backups (covers mid-write exceptions too!)
    if (filesTouched && backedUpFiles.length) {
      const rb = restoreBackedUpFiles(backedUpFiles)
      if (!rb.ok) rollbackErrors.push(...rb.errors)
    }

    // Rollback 2: Restore desktop connector mode for all modified instances
    if (modeChangedInstances.length && hooks?.syncDesktopInstanceMode) {
      for (const targetId of modeChangedInstances) {
        const prevMode = previousModes[targetId]
        if (!prevMode) continue
        try {
          const res = await hooks.syncDesktopInstanceMode({ instanceId: targetId, adapterKey: 'codex', codexProviderMode: prevMode })
          if (!res.ok) rollbackErrors.push(`恢复实例 ${targetId} 模式失败：${res.error || '未知错误'}`)
        } catch (e) {
          rollbackErrors.push(`恢复实例 ${targetId} 模式异常：${(e as Error).message}`)
        }
      }
    }

    // Rollback 3: Restore previous runtimeScopeId and reload previously reloaded instances so runtime matches restored files
    for (const targetId of reloadedInstances) {
      if (previousScopes[targetId]) {
        db.prepare('UPDATE instances SET runtimeScopeId=? WHERE id=?').run(previousScopes[targetId], targetId)
      }
      if (hooks?.reloadInstance) {
        try {
          const rr = await hooks.reloadInstance(targetId, { allowScopeChange: true })
          if (!rr.ok) rollbackErrors.push(`恢复重载实例 ${targetId} 失败：${rr.error || '未知错误'}`)
        } catch (e) {
          rollbackErrors.push(`恢复重载实例 ${targetId} 异常：${(e as Error).message}`)
        }
      }
    }

    const rollbackFullyOk = rollbackErrors.length === 0
    const isolatedReason = rollbackFullyOk
      ? null
      : `应用失败且自动回滚不完整：${rollbackErrors.join('；')}`

    if (rollbackFullyOk && journalWritten) {
      clearJournalAndBackups(dir, journalId)
    }

    // Atomically mark failed/isolated state WITHOUT corrupting existing appliedBinding!
    transaction(db, () => {
      saveInstanceBinding(db, dir, {
        instanceId,
        adapterKey: plan.adapterKey,
        providerId: binding.providerId,
        defaultModel: binding.defaultModel,
        defaultEffort: binding.defaultEffort,
        applyState: 'failed',
        isolatedReason,
        clearPendingIntent: true
      })
      if (isolatedReason && plan.sharedHomeInstances.length) {
        for (const siblingId of plan.sharedHomeInstances) {
          const sb = getInstanceBinding(db, siblingId)
          saveInstanceBinding(db, dir, {
            instanceId: siblingId,
            adapterKey: sb?.adapterKey ?? plan.adapterKey,
            providerId: sb?.providerId ?? sb?.appliedBinding?.providerId ?? null,
            defaultModel: sb?.defaultModel ?? null,
            defaultEffort: sb?.defaultEffort ?? null,
            applyState: 'failed',
            isolatedReason
          })
        }
      }
    })

    return {
      applied: false,
      applyState: 'failed',
      deferred: false,
      busyInstances: [],
      affectedInstances: plan.affectedInstances,
      rolledBack: rollbackFullyOk && Boolean(filesTouched || modeChangedInstances.length || reloadedInstances.length),
      recoveryRequired: !rollbackFullyOk,
      message: rollbackFullyOk
        ? `应用失败：${failureMsg}${filesTouched || modeChangedInstances.length ? '（已完整回滚配置、模式与连接状态）' : ''}`
        : `应用失败：${failureMsg}；自动回滚未完全成功（${rollbackErrors.join('；')}），受影响实例已隔离，请核对后重试恢复。`,
      plan: resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
    }
  } finally {
    hooks?.pauseInstanceDispatch?.(plan.affectedInstances, false)
    inFlightApplyLocks.delete(lockKey)
  }
}

/**
 * Checks whether an instance (or any sibling sharing its home) has an eligible `pending_apply`
 * intent whose version matches current configVersion and all affected instances are now idle.
 * Called automatically when runs reach terminal state.
 */
export async function processPendingAppliesForInstance(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks
): Promise<{ triggered: boolean; instanceId?: string; result?: Awaited<ReturnType<typeof applyInstanceBinding>> }> {
  const hints = readConnectorInstanceHints(dir)
  const plan = resolveAgentExecutionPlan(db, dir, { instanceId, connectorHints: hints })
  const candidates = plan.affectedInstances
  for (const candId of candidates) {
    const b = getInstanceBinding(db, candId)
    if (!b || b.applyState !== 'pending_apply' || !b.pendingIntent?.autoApply) continue
    if (b.pendingIntent.version !== b.configVersion) continue
    const candPlan = resolveAgentExecutionPlan(db, dir, { instanceId: candId, connectorHints: hints })
    const anyBusy = candPlan.affectedInstances.some(id => activeRunCountFor(db, id) > 0)
    if (anyBusy) continue
    const res = await applyInstanceBinding(db, dir, candId, hooks, { connectorHints: hints })
    return { triggered: true, instanceId: candId, result: res }
  }
  return { triggered: false }
}

export async function rollbackInstanceBinding(
  db: DatabaseSync,
  dir: string,
  instanceId: string,
  hooks?: AgentModelRuntimeHooks,
  opts: { connectorHints?: ConnectorInstanceHint[] } = {}
) {
  const existing = getInstanceBinding(db, instanceId)
  if (!existing) {
    fail('当前实例没有可回滚的上一份已应用配置快照', 409)
  }
  // Unambiguous rollback target selection:
  // 1. If a newer draft / failed / isolated intent differs from appliedBinding (or apply failed), restore appliedBinding.
  // 2. If currently running on appliedBinding (e.g. A -> B succeeded), roll back to previousBinding (A).
  let target: { providerId: string | null; defaultModel: string | null; defaultEffort: string | null } | null = null
  const hasUnappliedOrFailedDraft = Boolean(
    existing.appliedBinding &&
    (existing.applyState === 'failed' ||
      existing.applyState === 'saved' ||
      existing.applyState === 'pending_apply' ||
      existing.isolatedReason ||
      existing.providerId !== existing.appliedBinding.providerId ||
      existing.defaultModel !== existing.appliedBinding.defaultModel ||
      existing.defaultEffort !== existing.appliedBinding.defaultEffort)
  )
  if (hasUnappliedOrFailedDraft && existing.appliedBinding) {
    target = existing.appliedBinding
  } else if (existing.previousBinding) {
    target = existing.previousBinding
  } else if (existing.appliedBinding) {
    target = existing.appliedBinding
  }
  if (!target) {
    fail('当前实例没有可回滚的上一份已应用配置快照', 409)
  }
  const priorIsolation = existing.isolatedReason
  saveInstanceBinding(db, dir, {
    instanceId,
    adapterKey: existing.adapterKey,
    providerId: target.providerId,
    defaultModel: target.defaultModel,
    defaultEffort: target.defaultEffort,
    applyState: 'saved',
    isolatedReason: priorIsolation
  })
  return await applyInstanceBinding(db, dir, instanceId, hooks, opts)
}

export function resetAgentSelectionOrBinding(
  db: DatabaseSync,
  dir: string,
  input: { instanceId: string; threadId?: string | null; scope: 'thread' | 'instance' }
) {
  if (input.scope === 'thread') {
    if (!input.threadId) fail('重置话题选择需要提供 threadId')
    const thread = one(db, 'SELECT id, instanceId FROM threads WHERE id=?', input.threadId)
    if (!thread) fail('话题不存在', 404)
    if (thread.instanceId !== input.instanceId) fail('话题与目标实例不匹配', 409)
    setThreadModelSelection(db, input.threadId, {
      modelId: null,
      providerId: null,
      reasoningEffort: null,
      scope: null,
      baselineModel: null,
      baselineEffort: null,
      restoreBaselineNext: false
    })
    return {
      resetScope: 'thread',
      plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, threadId: input.threadId })
    }
  }
  const hints = readConnectorInstanceHints(dir)
  const hint = hints.find(h => h.id === input.instanceId)
  const current = resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, connectorHints: hints })
  const builtinId =
    current.adapterKey === 'codex'
      ? (hint?.codexProviderMode === 'native' ? 'codex-native' : 'codex-official')
      : current.adapterKey === 'dsh'
        ? 'dsh-native'
        : current.adapterKey === 'hermes'
          ? 'hermes-native'
          : 'antigravity-native'
  saveInstanceBinding(db, dir, {
    instanceId: input.instanceId,
    adapterKey: current.adapterKey,
    providerId: builtinId,
    defaultModel: null,
    defaultEffort: null,
    applyState: 'saved',
    isolatedReason: null
  })
  return {
    resetScope: 'instance',
    plan: resolveAgentExecutionPlan(db, dir, { instanceId: input.instanceId, connectorHints: hints })
  }
}

export async function testAgentInstance(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    kind: 'config' | 'handshake' | 'discover' | 'inference'
    threadId?: string | null
    providerId?: string | null
    modelId?: string | null
    reasoningEffort?: string | null
  },
  hooks?: AgentModelRuntimeHooks
): Promise<AgentTestReport> {
  const plan = resolveAgentExecutionPlan(db, dir, {
    instanceId: input.instanceId,
    threadId: input.threadId,
    requestedProviderId: input.providerId,
    requestedModelId: input.modelId,
    requestedEffort: input.reasoningEffort
  })
  const testedAt = now()
  const requested = {
    providerId: plan.resolved.providerId,
    modelId: plan.resolved.modelId,
    reasoningEffort: plan.resolved.reasoningEffort
  }

  let report: AgentTestReport
  let allowMarkVerified = false

  if (input.kind === 'config') {
    const issues: string[] = [...plan.conflicts]
    if (plan.provider && plan.provider.authMode === 'api_key') {
      const origin = plan.provider.baseUrl ? URL.parse(plan.provider.baseUrl)?.origin ?? null : null
      const cred = readProviderCredentialForOrigin(dir, plan.provider.id, origin, {
        protocol: plan.provider.protocol,
        authMode: plan.provider.authMode
      })
      if (cred.originMismatch) issues.push('凭据域名、协议或认证方式与当前配置不匹配，请重新输入 API Key')
      else if (!cred.value && !(plan.provider.envKeyName && process.env[plan.provider.envKeyName])) {
        issues.push('缺少可用的 API Key 或环境变量凭据')
      }
    }
    if (plan.adapterKey === 'codex' && (plan.provider?.authMode === 'api_key' || plan.provider?.authMode === 'env_key') && !plan.provider?.baseUrl) {
      issues.push('自定义 Codex 供应商缺少 Base URL')
    }
    if (plan.adapterKey === 'codex' && plan.nativeConfig && 'error' in plan.nativeConfig && plan.nativeConfig.error) {
      issues.push(plan.nativeConfig.error)
    }
    report = {
      kind: 'config',
      ok: issues.length === 0,
      stage: 'config_validation',
      errorCode: issues.length ? 'CONFIG_CONFLICT_OR_INCOMPLETE' : null,
      message: issues.length ? issues.join('；') : '配置合法性与本地覆盖检查通过。',
      requested,
      testedAt
    }
  } else if (input.kind === 'handshake') {
    const inst = one(db, 'SELECT * FROM instances WHERE id=?', input.instanceId)
    const caps = inst?.capabilities ? JSON.parse(String(inst.capabilities)) : {}
    const actions = inst?.availableActions ? JSON.parse(String(inst.availableActions)) : []
    if (!inst || !inst.online) {
      report = {
        kind: 'handshake',
        ok: false,
        stage: 'connector_handshake',
        errorCode: 'INSTANCE_OFFLINE',
        message: caps?.error ? `实例未在线：${caps.error}` : '实例当前离线，未完成原生连接器握手。',
        requested,
        testedAt
      }
    } else if (!actions.includes('run')) {
      report = {
        kind: 'handshake',
        ok: false,
        stage: 'connector_handshake',
        errorCode: 'RUN_ACTION_UNAVAILABLE',
        message: '实例已连接，但当前未开放 run 执行能力。',
        requested,
        testedAt
      }
    } else {
      report = {
        kind: 'handshake',
        ok: true,
        stage: 'connector_handshake',
        errorCode: null,
        message: `实例在线，原生协议握手正常${caps?.version ? `（版本 ${caps.version}）` : ''}（注意：握手通过不代表真实模型推理已验证）。`,
        requested,
        evidence: { requestCompleted: false, modelConfirmed: false, providerConfirmed: false, effortConfirmed: false },
        testedAt
      }
    }
  } else if (input.kind === 'discover') {
    const disc = await discoverAgentModels(db, dir, { instanceId: input.instanceId, providerId: plan.resolved.providerId ?? undefined }, hooks)
    report = {
      kind: 'discover',
      ok: disc.ok,
      stage: 'model_discovery',
      errorCode: disc.ok ? null : 'DISCOVERY_FAILED',
      message: disc.ok
        ? disc.models.length
          ? `发现 ${disc.models.length} 个模型（来源：${disc.source}）。`
          : disc.emptyReason || '模型目录为空。'
        : disc.error || '模型发现失败。',
      requested,
      testedAt
    }
  } else {
    // Level 4: Real Agent-path inference verification (strictly rejects unapplied provider & checks evidence!)
    if (plan.isolatedReason) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INSTANCE_ISOLATED',
        message: `实例处于恢复隔离状态（${plan.isolatedReason}），禁止推理验证。`,
        requested,
        testedAt
      }
    } else if (!plan.online) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INSTANCE_OFFLINE',
        message: '实例当前离线，无法执行真实 Agent 推理验证。',
        requested,
        testedAt
      }
    } else if (plan.resolved.providerId && plan.resolved.providerId !== plan.activeProviderId) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'PROVIDER_NOT_APPLIED',
        message: `目标供应商「${plan.resolved.providerName ?? plan.resolved.providerId}」尚未应用到实例（当前生效：${plan.activeProviderId}），不能拿旧供应商验证新供应商；请先点击「局部应用」。`,
        requested,
        testedAt
      }
    } else if (!hooks?.runInferenceProbe) {
      report = {
        kind: 'inference',
        ok: false,
        stage: 'agent_inference',
        errorCode: 'INFERENCE_PROBE_UNAVAILABLE',
        message: '当前运行环境未挂载实时 Agent 推理探测通道；请通过实际话题发送一条短消息验证真实推理生效。',
        requested,
        testedAt
      }
    } else {
      try {
        const probe = await hooks.runInferenceProbe({
          instanceId: input.instanceId,
          providerId: plan.activeProviderId,
          modelId: plan.resolved.modelId,
          reasoningEffort: plan.resolved.reasoningEffort,
          appliedVersion: plan.binding?.appliedVersion ?? 0
        })
        const effectiveModel = probe.effectiveModel ?? null
        const effectiveEffort = probe.effectiveEffort ?? null
        const rerouted = probe.rerouted === true || Boolean(effectiveModel && plan.resolved.modelId && effectiveModel !== plan.resolved.modelId)
        const matchesAppliedBinding = Boolean(
          plan.binding &&
          plan.binding.appliedVersion > 0 &&
          plan.binding.appliedVersion === plan.binding.configVersion &&
          plan.binding.appliedBinding?.providerId === plan.activeProviderId &&
          (!input.modelId || input.modelId === (plan.binding.appliedBinding?.defaultModel ?? plan.resolved.modelId)) &&
          (!input.reasoningEffort || input.reasoningEffort === (plan.binding.appliedBinding?.defaultEffort ?? plan.resolved.reasoningEffort))
        )
        // STRICT confirmation: NEVER promote accepted-only probes to confirmed!
        const modelConfirmed = probe.modelConfirmed === true
        const providerConfirmed = probe.providerConfirmed === true
        const effortConfirmed = probe.effortConfirmed === true
        const effectiveConfirmed = Boolean(probe.ok && modelConfirmed && (!plan.resolved.reasoningEffort || effortConfirmed))
        allowMarkVerified = Boolean(probe.ok && matchesAppliedBinding && modelConfirmed && !rerouted && (!plan.resolved.reasoningEffort || effortConfirmed))
        report = {
          kind: 'inference',
          ok: probe.ok,
          stage: 'agent_inference',
          errorCode: probe.ok ? null : (probe.errorCode || 'INFERENCE_FAILED'),
          message: sanitizeErrorText(probe.message) + (rerouted ? `（注意：请求模型 ${plan.resolved.modelId}，实际回传 ${effectiveModel}）` : ''),
          requested,
          effective: {
            providerId: plan.activeProviderId,
            modelId: effectiveModel,
            reasoningEffort: effectiveEffort,
            source: modelConfirmed ? 'inference_probe_confirmed' : 'inference_probe_accepted',
            confirmed: effectiveConfirmed,
            modelConfirmed,
            providerConfirmed,
            effortConfirmed,
            runtimeScopeId: one(db, 'SELECT runtimeScopeId FROM instances WHERE id=?', input.instanceId)?.runtimeScopeId ?? null
          },
          evidence: {
            requestCompleted: probe.ok,
            modelConfirmed,
            providerConfirmed,
            effortConfirmed,
            rerouted,
            matchesAppliedBinding
          },
          testedAt
        }
      } catch (e) {
        report = {
          kind: 'inference',
          ok: false,
          stage: 'agent_inference',
          errorCode: 'INFERENCE_EXCEPTION',
          message: `推理验证异常：${sanitizeErrorText((e as Error).message)}`,
          requested,
          testedAt
        }
      }
    }
  }

  recordBindingTestResult(db, input.instanceId, report, { allowMarkVerified })
  return report
}

export function previewLegacyMigration(
  db: DatabaseSync,
  dir: string,
  customRoots?: string[],
  hooks?: AgentModelRuntimeHooks
) {
  const roots = customRoots?.length ? customRoots : defaultLegacyRoots(dir, hooks)
  return previewCcSwitchMigration(db, dir, roots)
}

export function runLegacyMigration(
  db: DatabaseSync,
  dir: string,
  input: { roots?: string[]; selectedFingerprints?: string[]; includeResources?: boolean } = {},
  hooks?: AgentModelRuntimeHooks
) {
  const roots = input.roots?.length ? input.roots : defaultLegacyRoots(dir, hooks)
  return importCcSwitchMigration(db, dir, roots, {
    selectedFingerprints: input.selectedFingerprints,
    includeResources: input.includeResources
  })
}

export function detectCodexNativeProviders(codexHome: string) {
  return readCodexNativeConfig(codexHome)
}

/**
 * Autonomous task routing helper for Maoqiu:
 * 1. Prefers an already-configured, online, idle, non-isolated authorized instance matching the requested adapter/provider/model.
 * 2. If none currently has the target provider active and `allowLocalSwitch !== false`, picks an idle authorized instance of the
 *    matching adapter (verifying all shared-home siblings are authorized & idle) and locally switches it without disturbing busy instances.
 * 3. Returns exact `nextTaskParams` for `task_delegate`, or an honest `ready: false` explanation if no safe target is available.
 */
export async function routeAgentTaskTarget(
  db: DatabaseSync,
  dir: string,
  input: {
    allowedInstanceIds: string[]
    adapterKey?: AgentAdapterKey | null
    providerId?: string | null
    modelId?: string | null
    reasoningEffort?: string | null
    preferredInstanceId?: string | null
    allowLocalSwitch?: boolean
    connectorHints?: ConnectorInstanceHint[]
  },
  hooks?: AgentModelRuntimeHooks
): Promise<{
  ready: boolean
  switched: boolean
  instanceId: string | null
  adapterKey: AgentAdapterKey | null
  providerId: string | null
  modelId: string | null
  reasoningEffort: string | null
  reason: string
  nextTaskParams: {
    instanceId: string
    providerId?: string
    modelId?: string
    reasoningEffort?: string
    selectionScope: 'run'
  } | null
  applyResult?: Awaited<ReturnType<typeof applyInstanceBinding>>
  candidates: Array<{ instanceId: string; adapterKey: AgentAdapterKey; online: boolean; busy: boolean; activeProviderId: string | null; isolated: boolean }>
}> {
  ensureBuiltinProviders(db)
  const allowedSet = new Set(input.allowedInstanceIds)
  const hints = input.connectorHints ?? readConnectorInstanceHints(dir)
  let targetProvider: AgentProviderRecord | null = null
  if (input.providerId) {
    targetProvider = getAgentProvider(db, dir, input.providerId)
    if (!targetProvider.enabled) fail(`目标供应商「${targetProvider.name}」已停用`, 409)
  }
  const requiredAdapter = targetProvider?.adapterKey ?? input.adapterKey ?? null
  if (targetProvider && input.adapterKey && targetProvider.adapterKey !== input.adapterKey) {
    fail(`供应商「${targetProvider.name}」适配 ${targetProvider.adapterKey}，与请求的 ${input.adapterKey} 不匹配`, 409)
  }
  if (targetProvider && input.modelId) {
    const modelEntry = [...targetProvider.models, ...targetProvider.cachedModels].find(m => m.id === input.modelId)
    if (modelEntry?.disabled) fail(`模型「${input.modelId}」已在供应商「${targetProvider.name}」中停用`, 409)
  }

  const overview = listAgentInstancesOverview(db, dir, { connectorHints: hints })
  const plans = overview.instances.filter(p => allowedSet.has(p.instanceId) && (!requiredAdapter || p.adapterKey === requiredAdapter))
  // Prefer user/caller's preferredInstanceId first when tie-breaking
  plans.sort((a, b) => {
    if (input.preferredInstanceId) {
      if (a.instanceId === input.preferredInstanceId && b.instanceId !== input.preferredInstanceId) return -1
      if (b.instanceId === input.preferredInstanceId && a.instanceId !== input.preferredInstanceId) return 1
    }
    if (a.online !== b.online) return a.online ? -1 : 1
    if (a.busy !== b.busy) return a.busy ? 1 : -1
    return a.instanceId.localeCompare(b.instanceId)
  })

  const candidates = plans.map(p => ({
    instanceId: p.instanceId,
    adapterKey: p.adapterKey,
    online: p.online,
    busy: p.busy,
    activeProviderId: p.activeProviderId,
    isolated: Boolean(p.isolatedReason)
  }))

  const supportsEffortFor = (plan: ResolvedExecutionPlan) => {
    if (!input.reasoningEffort) return true
    if (plan.adapterKey === 'hermes' && !plan.supportedEfforts.length) return false
    return true
  }

  // Priority 1: Already-configured, online, non-isolated, idle instance matching providerId (or adapterKey + model)
  const readyMatch = plans.find(p =>
    p.online &&
    !p.isolatedReason &&
    !p.busy &&
    (!targetProvider || p.activeProviderId === targetProvider.id) &&
    supportsEffortFor(p) &&
    (!input.modelId || !p.availableModels.find(m => m.id === input.modelId)?.disabled)
  )
  if (readyMatch) {
    const chosenProvider = targetProvider?.id ?? readyMatch.activeProviderId
    const chosenModel = input.modelId ?? readyMatch.resolved.modelId
    const chosenEffort = input.reasoningEffort ?? readyMatch.resolved.reasoningEffort
    return {
      ready: true,
      switched: false,
      instanceId: readyMatch.instanceId,
      adapterKey: readyMatch.adapterKey,
      providerId: chosenProvider,
      modelId: chosenModel,
      reasoningEffort: chosenEffort,
      reason: `命中已就绪且空闲的实例「${readyMatch.instanceName}」（当前供应商：${chosenProvider ?? '默认'}），无需改动配置或重载。`,
      nextTaskParams: {
        instanceId: readyMatch.instanceId,
        ...(chosenProvider ? { providerId: chosenProvider } : {}),
        ...(chosenModel ? { modelId: chosenModel } : {}),
        ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        selectionScope: 'run'
      },
      candidates
    }
  }

  // Priority 2: If a specific provider was requested and local switch is allowed, switch an idle authorized local instance!
  if (targetProvider && input.allowLocalSwitch !== false) {
    const switchCandidate = plans.find(p => {
      if (!p.online || p.busy || p.isolatedReason || p.nodeId !== 'local') return false
      if (!supportsEffortFor(p)) return false
      // Ensure ALL shared-home siblings are authorized and idle so we never disrupt another running task!
      const siblingsOk = p.affectedInstances.every(id => allowedSet.has(id) && activeRunCountFor(db, id) === 0)
      return siblingsOk
    })
    if (switchCandidate) {
      updateInstanceDefaults(db, dir, {
        instanceId: switchCandidate.instanceId,
        adapterKey: switchCandidate.adapterKey,
        providerId: targetProvider.id,
        defaultModel: input.modelId ?? targetProvider.defaultModel ?? switchCandidate.resolved.modelId,
        defaultEffort: input.reasoningEffort ?? targetProvider.defaultEffort ?? switchCandidate.resolved.reasoningEffort
      })
      const applyResult = await applyInstanceBinding(db, dir, switchCandidate.instanceId, hooks, {
        connectorHints: hints,
        autoApplyWhenIdle: true
      })
      if (applyResult.applied) {
        const chosenModel = input.modelId ?? targetProvider.defaultModel ?? applyResult.plan.resolved.modelId
        const chosenEffort = input.reasoningEffort ?? targetProvider.defaultEffort ?? applyResult.plan.resolved.reasoningEffort
        return {
          ready: true,
          switched: true,
          instanceId: switchCandidate.instanceId,
          adapterKey: switchCandidate.adapterKey,
          providerId: targetProvider.id,
          modelId: chosenModel,
          reasoningEffort: chosenEffort,
          reason: `已将空闲授权实例「${switchCandidate.instanceName}」局部安全切换至供应商「${targetProvider.name}」，未中断其他运行中任务。`,
          nextTaskParams: {
            instanceId: switchCandidate.instanceId,
            providerId: targetProvider.id,
            ...(chosenModel ? { modelId: chosenModel } : {}),
            ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
            selectionScope: 'run'
          },
          applyResult,
          candidates
        }
      }
      return {
        ready: false,
        switched: false,
        instanceId: switchCandidate.instanceId,
        adapterKey: switchCandidate.adapterKey,
        providerId: targetProvider.id,
        modelId: input.modelId ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        reason: applyResult.message,
        nextTaskParams: null,
        applyResult,
        candidates
      }
    }
  }

  // Priority 3: Check if a busy instance already matches (can queue without switching!)
  const busyMatch = plans.find(p =>
    p.online &&
    !p.isolatedReason &&
    (!targetProvider || p.activeProviderId === targetProvider.id) &&
    supportsEffortFor(p)
  )
  if (busyMatch) {
    const chosenProvider = targetProvider?.id ?? busyMatch.activeProviderId
    const chosenModel = input.modelId ?? busyMatch.resolved.modelId
    const chosenEffort = input.reasoningEffort ?? busyMatch.resolved.reasoningEffort
    return {
      ready: true,
      switched: false,
      instanceId: busyMatch.instanceId,
      adapterKey: busyMatch.adapterKey,
      providerId: chosenProvider,
      modelId: chosenModel,
      reasoningEffort: chosenEffort,
      reason: `匹配实例「${busyMatch.instanceName}」已绑定目标供应商（当前忙碌中，可排队等待其空闲后执行）。`,
      nextTaskParams: {
        instanceId: busyMatch.instanceId,
        ...(chosenProvider ? { providerId: chosenProvider } : {}),
        ...(chosenModel ? { modelId: chosenModel } : {}),
        ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        selectionScope: 'run'
      },
      candidates
    }
  }

  return {
    ready: false,
    switched: false,
    instanceId: null,
    adapterKey: requiredAdapter,
    providerId: targetProvider?.id ?? null,
    modelId: input.modelId ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    reason: plans.length
      ? `当前授权范围内没有可直接执行${targetProvider ? `供应商「${targetProvider.name}」` : '目标组合'}的在线空闲实例（已有实例均在忙、离线、隔离或不支持所选推理强度）。`
      : '当前授权范围内没有符合条件的外接 Agent 实例。',
    nextTaskParams: null,
    candidates
  }
}

/**
 * Safely reuses a migrated historical CC Switch resource (MCP / Skill / Prompt) ONLY on explicit action:
 * - `mcp`: writes sanitized server metadata (command/args/url) into a target local Codex/Hermes config without touching secrets or other sections.
 * - `skill`: materializes a sanitized Markdown skill reference under `<dataDir>/legacy-skills/<safe-name>.md` (non-executable).
 * - `prompt`: exports a sanitized Markdown prompt file under `<dataDir>/legacy-prompts/<safe-name>.md` and returns its text for reuse.
 */
export function reuseLegacyImport(
  db: DatabaseSync,
  dir: string,
  input: {
    id: string
    action: 'enable' | 'disable' | 'apply_native' | 'export'
    targetInstanceId?: string | null
    connectorHints?: ConnectorInstanceHint[]
  }
): {
  item: ReturnType<typeof getLegacyImport>
  appliedPath?: string | null
  content?: string | null
  message: string
} {
  const item = getLegacyImport(db, input.id)
  if (input.action === 'disable') {
    const updated = updateLegacyImport(db, item.id, { enabled: false, status: 'disabled' })
    return { item: updated, message: `已停用历史条目「${item.name}」。` }
  }
  if (input.action === 'enable') {
    const updated = updateLegacyImport(db, item.id, { enabled: true, status: 'imported' })
    return { item: updated, message: `已标记历史条目「${item.name}」为可用。` }
  }

  const safeSlug = item.name.replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || item.id
  if (item.kind === 'mcp') {
    const p = item.payload || {}
    let cfg: any = p
    if (typeof p.server_config === 'string') {
      try { cfg = JSON.parse(p.server_config) } catch {}
    } else if (typeof p.config === 'string') {
      try { cfg = JSON.parse(p.config) } catch {}
    } else if (p.server_config && typeof p.server_config === 'object') {
      cfg = p.server_config
    } else if (p.config && typeof p.config === 'object') {
      cfg = p.config
    }
    const command = typeof cfg.command === 'string' && cfg.command.trim() ? cfg.command.trim() : undefined
    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : undefined
    const url = typeof cfg.url === 'string' && /^https?:\/\//i.test(cfg.url.trim()) ? cfg.url.trim() : undefined
    if (!command && !url) {
      fail(`历史 MCP 条目「${item.name}」缺少可安全复用的 command 或 url 字段`, 400)
    }
    if (input.action === 'apply_native') {
      if (!input.targetInstanceId) fail('应用历史 MCP 到原生 Agent 需要指定 targetInstanceId', 400)
      const hints = input.connectorHints ?? readConnectorInstanceHints(dir)
      const plan = resolveAgentExecutionPlan(db, dir, { instanceId: input.targetInstanceId, connectorHints: hints })
      const hint = hints.find(h => h.id === input.targetInstanceId)
      if (plan.nodeId !== 'local' || !hint?.configurationHome) {
        fail('只能向本机具有原生配置目录的 Agent 实例写入历史 MCP 配置', 409)
      }
      let appliedPath: string
      if (plan.adapterKey === 'codex') {
        appliedPath = upsertCodexMcpServer(hint.configurationHome, item.name, { command, args, url }).configPath
      } else if (plan.adapterKey === 'hermes') {
        appliedPath = upsertHermesMcpServer(hint.configurationHome, item.name, { command, args, url }).configPath
      } else {
        fail(`当前暂不支持自动向 ${plan.adapterKey.toUpperCase()} 写入历史 MCP，可使用导出功能手动核对`, 409)
      }
      const updated = updateLegacyImport(db, item.id, {
        enabled: true,
        status: 'preserved_native',
        note: `已手动应用至 ${plan.instanceName} (${appliedPath})`
      })
      return { item: updated, appliedPath, message: `已将脱敏后的 MCP「${item.name}」写入 ${plan.instanceName} 原生配置（不含旧密钥）。` }
    }
    // Export sanitized JSON snippet
    const outDir = join(dir, 'legacy-mcp')
    mkdirSync(outDir, { recursive: true })
    const outPath = join(outDir, `${safeSlug}.json`)
    const content = JSON.stringify({ name: item.name, ...(command ? { command } : {}), ...(args ? { args } : {}), ...(url ? { url } : {}) }, null, 2) + '\n'
    writeFileSync(outPath, content, { encoding: 'utf8', mode: 0o600 })
    const updated = updateLegacyImport(db, item.id, { enabled: true, status: 'imported', note: `已导出至 ${outPath}` })
    return { item: updated, appliedPath: outPath, content, message: `已将历史 MCP「${item.name}」脱敏导出至 ${outPath}。` }
  }

  // Skill or Prompt -> extract sanitized text content & materialize safely as Markdown
  const p = item.payload || {}
  const rawContent =
    typeof p.content === 'string' ? p.content
      : typeof p.prompt === 'string' ? p.prompt
        : typeof p.body === 'string' ? p.body
          : typeof p.description === 'string' ? p.description
            : JSON.stringify(p, null, 2)
  const folder = item.kind === 'skill' ? 'legacy-skills' : 'legacy-prompts'
  const outDir = join(dir, folder)
  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, `${safeSlug}.md`)
  const md = `# ${item.name}\n\n> 来源：历史 CC Switch ${item.kind} 归档（已脱敏）\n\n${rawContent}\n`
  writeFileSync(outPath, md, { encoding: 'utf8', mode: 0o600 })
  const updated = updateLegacyImport(db, item.id, {
    enabled: true,
    status: 'preserved_native',
    note: `已安全导出为可复用 Markdown：${outPath}`
  })
  return {
    item: updated,
    appliedPath: outPath,
    content: md,
    message: `已将历史 ${item.kind === 'skill' ? 'Skill' : '提示词'}「${item.name}」安全导出至 ${outPath}，可直接复用。`
  }
}
