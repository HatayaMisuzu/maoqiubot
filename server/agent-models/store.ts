import { createHash } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required } from '../db/index.ts'

export type AgentAdapterKey = 'codex' | 'dsh' | 'hermes'
export type AgentProviderAuthMode = 'official' | 'api_key' | 'env_key' | 'native'
export type AgentApplyState = 'unconfigured' | 'saved' | 'pending_apply' | 'applied' | 'verified' | 'failed'

export type AgentModelEntry = {
  id: string
  label: string
  source: 'discovered' | 'manual' | 'native'
  supportedEfforts?: string[]
  contextWindow?: number
  disabled?: boolean
  note?: string
}

export type AgentProviderRecord = {
  id: string
  name: string
  adapterKey: AgentAdapterKey
  protocol: string
  authMode: AgentProviderAuthMode
  baseUrl: string | null
  wireApi: string | null
  envKeyName: string | null
  hasCredential: boolean
  credentialOrigin: string | null
  models: AgentModelEntry[]
  cachedModels: AgentModelEntry[]
  cachedAt: string | null
  lastDiscoveryError: string | null
  defaultModel: string | null
  defaultEffort: string | null
  supportedEfforts: string[]
  headers: Record<string, string>
  extraConfig: Record<string, unknown>
  enabled: boolean
  source: string
  sourceFingerprint: string | null
  createdAt: string
  updatedAt: string
}

export type AgentBindingEffective = {
  providerId?: string | null
  modelId?: string | null
  reasoningEffort?: string | null
  source?: string | null
  confirmed?: boolean
  verifiedAt?: string | null
  configPath?: string | null
  overrides?: string[]
  conflicts?: string[]
}

export type AgentTestReport = {
  kind: 'config' | 'handshake' | 'discover' | 'inference'
  ok: boolean
  stage: string
  errorCode?: string | null
  message: string
  requested?: Record<string, unknown>
  effective?: Record<string, unknown>
  testedAt: string
}

export type AgentInstanceBinding = {
  instanceId: string
  adapterKey: AgentAdapterKey
  providerId: string | null
  defaultModel: string | null
  defaultEffort: string | null
  configVersion: number
  appliedVersion: number
  applyState: AgentApplyState
  effective: AgentBindingEffective
  lastTest: AgentTestReport | null
  previousBinding: {
    providerId: string | null
    defaultModel: string | null
    defaultEffort: string | null
    savedAt: string
  } | null
  updatedAt: string
}

export type SavedAgentKey = {
  value: string
  origin: string
  adapterKey: AgentAdapterKey
  updatedAt: string
}

const KEY_FILE = 'agent-model-keys.json'
const ALLOWED_ADAPTERS = new Set<AgentAdapterKey>(['codex', 'dsh', 'hermes'])
const ALLOWED_AUTH_MODES = new Set<AgentProviderAuthMode>(['official', 'api_key', 'env_key', 'native'])
const BUILTIN_PROVIDER_IDS = new Set(['codex-official', 'dsh-native', 'hermes-native'])
const SAFE_HEADER_NAMES = new Set([
  'http-referer',
  'x-title',
  'openai-organization',
  'openai-project',
  'anthropic-version',
  'anthropic-beta',
  'x-api-version'
])

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function readAgentKeyMap(dir: string): Record<string, SavedAgentKey> {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, KEY_FILE), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw Error('本机 Agent 凭据存储文件无法读取')
  }
}

function writeAgentKeyMap(dir: string, data: Record<string, SavedAgentKey>) {
  const target = join(dir, KEY_FILE)
  const temp = join(dir, '.agent-keys-' + id())
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

export function saveProviderCredential(
  dir: string,
  providerId: string,
  adapterKey: AgentAdapterKey,
  value: string,
  origin: string
): string {
  const clean = value.trim()
  if (!clean || clean.length > 4096 || /[\r\n\0]/.test(clean)) {
    fail('凭据内容无效或包含非法控制字符')
  }
  const map = readAgentKeyMap(dir)
  map[providerId] = { value: clean, origin, adapterKey, updatedAt: now() }
  writeAgentKeyMap(dir, map)
  return providerId
}

export function deleteProviderCredential(dir: string, providerId: string) {
  const map = readAgentKeyMap(dir)
  if (!Object.hasOwn(map, providerId)) return
  delete map[providerId]
  writeAgentKeyMap(dir, map)
}

export function readProviderCredentialForOrigin(
  dir: string,
  providerId: string,
  expectedOrigin: string | null
): { value: string | null; originMismatch: boolean } {
  const map = readAgentKeyMap(dir)
  const saved = map[providerId]
  if (!saved || typeof saved.value !== 'string' || !saved.value) {
    return { value: null, originMismatch: false }
  }
  if (expectedOrigin && saved.origin && saved.origin !== expectedOrigin) {
    return { value: null, originMismatch: true }
  }
  return { value: saved.value, originMismatch: false }
}

export function hasProviderCredential(dir: string, providerId: string, expectedOrigin: string | null): boolean {
  const res = readProviderCredentialForOrigin(dir, providerId, expectedOrigin)
  return Boolean(res.value)
}

export function fingerprintCredential(value: string | null | undefined): string | null {
  if (!value || !value.trim()) return null
  return createHash('sha256').update(value.trim()).digest('hex').slice(0, 16)
}

export function validateProviderBaseUrl(raw: unknown, allowLanHttp = false): { href: string; origin: string } | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || raw.length > 1000 || /[\r\n\0]/.test(raw)) {
    fail('供应商端点 Base URL 格式无效')
  }
  const parsed = URL.parse(raw.trim())
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail('供应商端点须为标准 URL，且不能包含认证信息、查询参数或片段')
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  const isLan = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d+(?:\.\d+){0,2}$/.test(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (isLocal || (isLan && allowLanHttp)))) {
    fail('供应商端点须使用 HTTPS（本机回环或显式允许的私网 HTTP 除外）')
  }
  return { href: parsed.href.replace(/\/$/, ''), origin: parsed.origin }
}

export function normalizeModelEntries(raw: unknown, defaultSource: AgentModelEntry['source'] = 'manual'): AgentModelEntry[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: AgentModelEntry[] = []
  for (const item of raw) {
    if (out.length >= 200) break
    let modelId = ''
    let label = ''
    let source: AgentModelEntry['source'] = defaultSource
    let supportedEfforts: string[] | undefined
    let contextWindow: number | undefined
    let disabled: boolean | undefined
    let note: string | undefined
    if (typeof item === 'string') {
      modelId = item.trim()
      label = modelId
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      modelId = typeof obj.id === 'string' ? obj.id.trim() : ''
      label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 160) : modelId
      if (obj.source === 'discovered' || obj.source === 'manual' || obj.source === 'native') source = obj.source
      if (Array.isArray(obj.supportedEfforts)) {
        supportedEfforts = obj.supportedEfforts
          .filter((v): v is string => typeof v === 'string' && /^[\w.-]{1,32}$/.test(v.trim()))
          .map(v => v.trim())
          .slice(0, 12)
      }
      if (typeof obj.contextWindow === 'number' && Number.isSafeInteger(obj.contextWindow) && obj.contextWindow >= 1024 && obj.contextWindow <= 4_000_000) {
        contextWindow = obj.contextWindow
      }
      if (obj.disabled === true) disabled = true
      if (typeof obj.note === 'string' && obj.note.trim()) note = obj.note.trim().slice(0, 200)
    }
    if (!modelId || modelId.length > 256 || /[\r\n\0]/.test(modelId) || seen.has(modelId)) continue
    seen.add(modelId)
    out.push({
      id: modelId,
      label: label.slice(0, 160),
      source,
      ...(supportedEfforts?.length ? { supportedEfforts } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(disabled ? { disabled: true } : {}),
      ...(note ? { note } : {})
    })
  }
  return out
}

export function normalizeEffortList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return [
    ...new Set(
      raw
        .filter((v): v is string => typeof v === 'string' && /^[\w.-]{1,32}$/.test(v.trim()))
        .map(v => v.trim())
    )
  ].slice(0, 12)
}

export function sanitizeHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim().toLowerCase()
    if (!SAFE_HEADER_NAMES.has(key)) continue
    if (typeof v !== 'string' || v.length > 256 || !/^[\x20-\x7e]+$/.test(v)) continue
    out[key] = v
  }
  return out
}

function hydrateProvider(dir: string, row: any): AgentProviderRecord {
  const baseUrl = row.baseUrl ? String(row.baseUrl) : null
  const expectedOrigin = baseUrl ? URL.parse(baseUrl)?.origin ?? null : null
  const envKeyName = row.envKeyName ? String(row.envKeyName) : null
  const authMode = row.authMode as AgentProviderAuthMode
  const hasStoredKey = row.credentialRef ? hasProviderCredential(dir, String(row.credentialRef), expectedOrigin) : false
  const hasEnvKey = Boolean(envKeyName && process.env[envKeyName])
  return {
    id: String(row.id),
    name: String(row.name),
    adapterKey: row.adapterKey as AgentAdapterKey,
    protocol: String(row.protocol || 'native'),
    authMode,
    baseUrl,
    wireApi: row.wireApi ? String(row.wireApi) : null,
    envKeyName,
    hasCredential: authMode === 'official' || authMode === 'native' ? true : authMode === 'env_key' ? hasEnvKey : hasStoredKey || hasEnvKey,
    credentialOrigin: row.credentialOrigin ? String(row.credentialOrigin) : null,
    models: safeJsonParse<AgentModelEntry[]>(row.modelsJson, []),
    cachedModels: safeJsonParse<AgentModelEntry[]>(row.cachedModelsJson, []),
    cachedAt: row.cachedAt ? String(row.cachedAt) : null,
    lastDiscoveryError: row.lastDiscoveryError ? String(row.lastDiscoveryError) : null,
    defaultModel: row.defaultModel ? String(row.defaultModel) : null,
    defaultEffort: row.defaultEffort ? String(row.defaultEffort) : null,
    supportedEfforts: safeJsonParse<string[]>(row.supportedEffortsJson, []),
    headers: safeJsonParse<Record<string, string>>(row.headersJson, {}),
    extraConfig: safeJsonParse<Record<string, unknown>>(row.extraConfigJson, {}),
    enabled: Boolean(row.enabled),
    source: String(row.source || 'user'),
    sourceFingerprint: row.sourceFingerprint ? String(row.sourceFingerprint) : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

function hydrateBinding(row: any): AgentInstanceBinding {
  return {
    instanceId: String(row.instanceId),
    adapterKey: row.adapterKey as AgentAdapterKey,
    providerId: row.providerId ? String(row.providerId) : null,
    defaultModel: row.defaultModel ? String(row.defaultModel) : null,
    defaultEffort: row.defaultEffort ? String(row.defaultEffort) : null,
    configVersion: Number(row.configVersion ?? 1),
    appliedVersion: Number(row.appliedVersion ?? 0),
    applyState: (row.applyState || 'saved') as AgentApplyState,
    effective: safeJsonParse<AgentBindingEffective>(row.effectiveJson, {}),
    lastTest: safeJsonParse<AgentTestReport | null>(row.lastTestJson, null),
    previousBinding: safeJsonParse<AgentInstanceBinding['previousBinding']>(row.previousBindingJson, null),
    updatedAt: String(row.updatedAt)
  }
}

/**
 * Seeds built-in baseline provider entries for Codex official login, DSH native config,
 * and Hermes native config without overwriting any user customizations.
 */
export function ensureBuiltinProviders(db: DatabaseSync) {
  const ts = now()
  const builtins: Array<{
    id: string
    name: string
    adapterKey: AgentAdapterKey
    protocol: string
    authMode: AgentProviderAuthMode
    wireApi: string | null
    extraConfig: Record<string, unknown>
  }> = [
    {
      id: 'codex-official',
      name: 'Codex 官方 ChatGPT 登录',
      adapterKey: 'codex',
      protocol: 'official',
      authMode: 'official',
      wireApi: 'responses',
      extraConfig: { codexProviderMode: 'official', providerKey: 'openai' }
    },
    {
      id: 'dsh-native',
      name: 'DSH 原生配置（跟随本机 Profile / Patch）',
      adapterKey: 'dsh',
      protocol: 'acp',
      authMode: 'native',
      wireApi: null,
      extraConfig: { followNative: true }
    },
    {
      id: 'hermes-native',
      name: 'Hermes 原生配置（跟随本机 ACP）',
      adapterKey: 'hermes',
      protocol: 'acp',
      authMode: 'native',
      wireApi: null,
      extraConfig: { followNative: true }
    }
  ]
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO agent_providers(
      id, name, adapterKey, protocol, authMode, baseUrl, wireApi, envKeyName,
      credentialRef, credentialOrigin, modelsJson, cachedModelsJson, cachedAt, lastDiscoveryError,
      defaultModel, defaultEffort, supportedEffortsJson, headersJson, extraConfigJson,
      enabled, source, sourceFingerprint, createdAt, updatedAt
    ) VALUES(?,?,?,?,?,NULL,?,NULL,NULL,NULL,'[]','[]',NULL,NULL,NULL,NULL,'[]','{}',?,1,'builtin',NULL,?,?)
  `)
  for (const item of builtins) {
    stmt.run(item.id, item.name, item.adapterKey, item.protocol, item.authMode, item.wireApi, JSON.stringify(item.extraConfig), ts, ts)
  }
}

export function listAgentProviders(
  db: DatabaseSync,
  dir: string,
  filter: { adapterKey?: AgentAdapterKey; enabledOnly?: boolean } = {}
): AgentProviderRecord[] {
  ensureBuiltinProviders(db)
  const where: string[] = []
  const params: any[] = []
  if (filter.adapterKey) {
    where.push('adapterKey=?')
    params.push(filter.adapterKey)
  }
  if (filter.enabledOnly) {
    where.push('enabled=1')
  }
  const sql = `SELECT * FROM agent_providers ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY CASE source WHEN 'builtin' THEN 0 ELSE 1 END, enabled DESC, updatedAt DESC, rowid ASC`
  return db.prepare(sql).all(...params).map(row => hydrateProvider(dir, row))
}

export function getAgentProvider(db: DatabaseSync, dir: string, providerId: string): AgentProviderRecord {
  ensureBuiltinProviders(db)
  const row = must(db, 'SELECT * FROM agent_providers WHERE id=?', providerId)
  return hydrateProvider(dir, row)
}

export function saveAgentProvider(
  db: DatabaseSync,
  dir: string,
  input: {
    id?: string
    name: string
    adapterKey: AgentAdapterKey
    protocol?: string
    authMode?: AgentProviderAuthMode
    baseUrl?: string | null
    allowLanHttp?: boolean
    wireApi?: string | null
    envKeyName?: string | null
    apiKey?: string | null
    clearCredential?: boolean
    models?: unknown
    defaultModel?: string | null
    defaultEffort?: string | null
    supportedEfforts?: unknown
    headers?: unknown
    extraConfig?: Record<string, unknown>
    enabled?: boolean
    source?: string
    sourceFingerprint?: string | null
  }
): { provider: AgentProviderRecord; created: boolean; credentialClearedOnOriginChange: boolean } {
  ensureBuiltinProviders(db)
  const adapterKey = input.adapterKey
  if (!ALLOWED_ADAPTERS.has(adapterKey)) fail('adapterKey 须为 codex、dsh 或 hermes')
  const name = required(input.name, '供应商显示名').slice(0, 120)
  const existingRow = input.id ? one(db, 'SELECT * FROM agent_providers WHERE id=?', input.id) : null
  const existing = existingRow ? hydrateProvider(dir, existingRow) : null
  const providerId = existing ? existing.id : (input.id && /^[\w.-]{1,64}$/.test(input.id.trim()) ? input.id.trim() : `prov-${adapterKey}-${id().slice(0, 8)}`)
  if (existing && BUILTIN_PROVIDER_IDS.has(existing.id)) {
    // Built-in providers only allow updating display metadata/models/defaultModel/defaultEffort/supportedEfforts, never turning official into an arbitrary endpoint.
    const nextModels = input.models !== undefined ? normalizeModelEntries(input.models, 'manual') : existing.models
    const nextEfforts = input.supportedEfforts !== undefined ? normalizeEffortList(input.supportedEfforts) : existing.supportedEfforts
    const defaultModel = input.defaultModel !== undefined ? (input.defaultModel ? String(input.defaultModel).trim().slice(0, 256) : null) : existing.defaultModel
    const defaultEffort = input.defaultEffort !== undefined ? (input.defaultEffort ? String(input.defaultEffort).trim().slice(0, 32) : null) : existing.defaultEffort
    const ts = now()
    db.prepare(`UPDATE agent_providers SET name=?, modelsJson=?, defaultModel=?, defaultEffort=?, supportedEffortsJson=?, updatedAt=? WHERE id=?`)
      .run(name, JSON.stringify(nextModels), defaultModel, defaultEffort, JSON.stringify(nextEfforts), ts, existing.id)
    changed(db, 'agent_provider', { providerId: existing.id, action: 'updated' })
    return { provider: getAgentProvider(db, dir, existing.id), created: false, credentialClearedOnOriginChange: false }
  }

  const authMode: AgentProviderAuthMode = input.authMode ?? existing?.authMode ?? (adapterKey === 'codex' ? 'api_key' : 'native')
  if (!ALLOWED_AUTH_MODES.has(authMode)) fail('供应商认证方式无效')
  const allowLanHttp = input.allowLanHttp === true || Boolean((existing?.extraConfig as any)?.allowLanHttp)
  const urlInfo = input.baseUrl !== undefined
    ? validateProviderBaseUrl(input.baseUrl, allowLanHttp)
    : (existing?.baseUrl ? { href: existing.baseUrl, origin: URL.parse(existing.baseUrl)?.origin ?? '' } : null)
  const protocol = typeof input.protocol === 'string' && input.protocol.trim()
    ? input.protocol.trim().slice(0, 40)
    : (existing?.protocol ?? (adapterKey === 'codex' ? 'openai_responses' : 'acp'))
  const wireApi = input.wireApi !== undefined
    ? (input.wireApi ? String(input.wireApi).trim().slice(0, 40) : null)
    : (existing?.wireApi ?? (adapterKey === 'codex' ? 'responses' : null))

  let envKeyName: string | null = existing?.envKeyName ?? null
  if (input.envKeyName !== undefined) {
    if (!input.envKeyName) envKeyName = null
    else {
      const cleanEnv = String(input.envKeyName).trim()
      if (!/^[A-Z][A-Z0-9_]{1,80}$/.test(cleanEnv)) fail('环境变量名须为大写字母、数字和下划线组成')
      envKeyName = cleanEnv
    }
  }

  let credentialRef: string | null = existingRow?.credentialRef ? String(existingRow.credentialRef) : null
  let credentialOrigin: string | null = existing?.credentialOrigin ?? null
  let credentialClearedOnOriginChange = false

  // Security guard: changing endpoint origin NEVER silently sends an old saved credential to the new domain!
  if (existing && credentialRef && credentialOrigin && urlInfo?.origin && credentialOrigin !== urlInfo.origin && !input.apiKey) {
    deleteProviderCredential(dir, credentialRef)
    credentialRef = null
    credentialOrigin = null
    credentialClearedOnOriginChange = true
  }

  if (input.clearCredential === true && credentialRef) {
    deleteProviderCredential(dir, credentialRef)
    credentialRef = null
    credentialOrigin = null
  }
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const origin = urlInfo?.origin || 'native'
    credentialRef = saveProviderCredential(dir, providerId, adapterKey, input.apiKey, origin)
    credentialOrigin = origin
  }

  const models = input.models !== undefined ? normalizeModelEntries(input.models, 'manual') : (existing?.models ?? [])
  const supportedEfforts = input.supportedEfforts !== undefined ? normalizeEffortList(input.supportedEfforts) : (existing?.supportedEfforts ?? [])
  const headers = input.headers !== undefined ? sanitizeHeaders(input.headers) : (existing?.headers ?? {})
  const defaultModel = input.defaultModel !== undefined
    ? (input.defaultModel ? String(input.defaultModel).trim().slice(0, 256) : null)
    : (existing?.defaultModel ?? null)
  const defaultEffort = input.defaultEffort !== undefined
    ? (input.defaultEffort ? String(input.defaultEffort).trim().slice(0, 32) : null)
    : (existing?.defaultEffort ?? null)
  const extraConfig: Record<string, unknown> = {
    ...(existing?.extraConfig ?? {}),
    ...(input.extraConfig && typeof input.extraConfig === 'object' && !Array.isArray(input.extraConfig) ? input.extraConfig : {}),
    ...(allowLanHttp ? { allowLanHttp: true } : {})
  }
  // Never store secret-looking fields inside SQLite extraConfigJson
  for (const forbidden of ['apiKey', 'api_key', 'token', 'access_token', 'OPENAI_API_KEY', 'secret', 'password']) {
    delete extraConfig[forbidden]
  }
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true)
  const source = input.source ?? existing?.source ?? 'user'
  const sourceFingerprint = input.sourceFingerprint !== undefined ? input.sourceFingerprint : (existing?.sourceFingerprint ?? null)
  const ts = now()

  if (existing) {
    db.prepare(`
      UPDATE agent_providers
      SET name=?, protocol=?, authMode=?, baseUrl=?, wireApi=?, envKeyName=?,
          credentialRef=?, credentialOrigin=?, modelsJson=?, defaultModel=?, defaultEffort=?,
          supportedEffortsJson=?, headersJson=?, extraConfigJson=?, enabled=?, sourceFingerprint=?, updatedAt=?
      WHERE id=?
    `).run(
      name, protocol, authMode, urlInfo?.href ?? null, wireApi, envKeyName,
      credentialRef, credentialOrigin, JSON.stringify(models), defaultModel, defaultEffort,
      JSON.stringify(supportedEfforts), JSON.stringify(headers), JSON.stringify(extraConfig),
      Number(enabled), sourceFingerprint, ts, providerId
    )
    changed(db, 'agent_provider', { providerId, action: 'updated' })
    return { provider: getAgentProvider(db, dir, providerId), created: false, credentialClearedOnOriginChange }
  }

  db.prepare(`
    INSERT INTO agent_providers(
      id, name, adapterKey, protocol, authMode, baseUrl, wireApi, envKeyName,
      credentialRef, credentialOrigin, modelsJson, cachedModelsJson, cachedAt, lastDiscoveryError,
      defaultModel, defaultEffort, supportedEffortsJson, headersJson, extraConfigJson,
      enabled, source, sourceFingerprint, createdAt, updatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'[]',NULL,NULL,?,?,?,?,?,?,?, ?,?,?)
  `).run(
    providerId, name, adapterKey, protocol, authMode, urlInfo?.href ?? null, wireApi, envKeyName,
    credentialRef, credentialOrigin, JSON.stringify(models), defaultModel, defaultEffort,
    JSON.stringify(supportedEfforts), JSON.stringify(headers), JSON.stringify(extraConfig),
    Number(enabled), source, sourceFingerprint, ts, ts
  )
  changed(db, 'agent_provider', { providerId, action: 'created' })
  return { provider: getAgentProvider(db, dir, providerId), created: true, credentialClearedOnOriginChange }
}

export function deleteAgentProvider(db: DatabaseSync, dir: string, providerId: string) {
  ensureBuiltinProviders(db)
  if (BUILTIN_PROVIDER_IDS.has(providerId)) fail('内置引导供应商不可删除', 403)
  const row = must(db, 'SELECT id, credentialRef FROM agent_providers WHERE id=?', providerId)
  const bound = one(db, 'SELECT instanceId FROM agent_instance_bindings WHERE providerId=? LIMIT 1', providerId)
  if (bound) fail(`该供应商正被实例「${bound.instanceId}」绑定使用，请先切换实例供应商后再删除`, 409)
  inTransaction(db, () => {
    db.prepare('DELETE FROM agent_providers WHERE id=?').run(providerId)
  })
  if (row.credentialRef) deleteProviderCredential(dir, String(row.credentialRef))
  changed(db, 'agent_provider', { providerId, action: 'deleted' })
  return { id: providerId, deleted: true }
}

export function updateProviderDiscoveryCache(
  db: DatabaseSync,
  dir: string,
  providerId: string,
  update: { models?: AgentModelEntry[]; error?: string | null; at?: string }
): AgentProviderRecord {
  const current = getAgentProvider(db, dir, providerId)
  const ts = update.at ?? now()
  // Never erase previously discovered models when a subsequent discovery fails!
  const nextCached = update.models !== undefined ? normalizeModelEntries(update.models, 'discovered') : current.cachedModels
  const nextCachedAt = update.models !== undefined ? ts : current.cachedAt
  const nextError = update.error !== undefined ? (update.error ? update.error.slice(0, 500) : null) : current.lastDiscoveryError
  db.prepare(`
    UPDATE agent_providers SET cachedModelsJson=?, cachedAt=?, lastDiscoveryError=?, updatedAt=? WHERE id=?
  `).run(JSON.stringify(nextCached), nextCachedAt, nextError, ts, providerId)
  changed(db, 'agent_provider', { providerId, action: 'discovery_updated' })
  return getAgentProvider(db, dir, providerId)
}

export function listInstanceBindings(db: DatabaseSync): AgentInstanceBinding[] {
  ensureBuiltinProviders(db)
  return db.prepare('SELECT * FROM agent_instance_bindings ORDER BY instanceId ASC').all().map(hydrateBinding)
}

export function getInstanceBinding(db: DatabaseSync, instanceId: string): AgentInstanceBinding | null {
  ensureBuiltinProviders(db)
  const row = one(db, 'SELECT * FROM agent_instance_bindings WHERE instanceId=?', instanceId)
  return row ? hydrateBinding(row) : null
}

export function saveInstanceBinding(
  db: DatabaseSync,
  dir: string,
  input: {
    instanceId: string
    adapterKey: AgentAdapterKey
    providerId?: string | null
    defaultModel?: string | null
    defaultEffort?: string | null
    applyState?: AgentApplyState
    effective?: AgentBindingEffective
    markApplied?: boolean
  }
): AgentInstanceBinding {
  ensureBuiltinProviders(db)
  if (!ALLOWED_ADAPTERS.has(input.adapterKey)) fail('adapterKey 无效')
  const instanceId = required(input.instanceId, 'instanceId').slice(0, 64)
  const existing = getInstanceBinding(db, instanceId)

  let providerId = input.providerId !== undefined ? (input.providerId || null) : (existing?.providerId ?? null)
  if (providerId) {
    const prov = getAgentProvider(db, dir, providerId)
    if (prov.adapterKey !== input.adapterKey) {
      fail(`供应商「${prov.name}」适配 ${prov.adapterKey}，与实例类型 ${input.adapterKey} 不匹配`, 409)
    }
    if (!prov.enabled) {
      fail(`供应商「${prov.name}」当前已停用，请先启用后再绑定`, 409)
    }
  } else {
    providerId = input.adapterKey === 'codex' ? 'codex-official' : input.adapterKey === 'dsh' ? 'dsh-native' : 'hermes-native'
  }

  const defaultModel = input.defaultModel !== undefined
    ? (input.defaultModel ? String(input.defaultModel).trim().slice(0, 256) : null)
    : (existing?.defaultModel ?? null)
  const defaultEffort = input.defaultEffort !== undefined
    ? (input.defaultEffort ? String(input.defaultEffort).trim().slice(0, 32) : null)
    : (existing?.defaultEffort ?? null)
  if (defaultEffort && !/^[\w.-]{1,32}$/.test(defaultEffort)) fail('推理强度参数格式无效')

  const changedIntent = !existing ||
    existing.providerId !== providerId ||
    existing.defaultModel !== defaultModel ||
    existing.defaultEffort !== defaultEffort
  const nextVersion = existing ? (changedIntent ? existing.configVersion + 1 : existing.configVersion) : 1
  const nextAppliedVersion = input.markApplied ? nextVersion : (existing?.appliedVersion ?? 0)
  const nextState: AgentApplyState = input.applyState ?? (input.markApplied ? 'applied' : changedIntent ? 'saved' : (existing?.applyState ?? 'saved'))
  const nextEffective: AgentBindingEffective = input.effective !== undefined ? input.effective : (existing?.effective ?? {})
  const previousBinding = existing && changedIntent && ['applied', 'verified'].includes(existing.applyState)
    ? {
        providerId: existing.providerId,
        defaultModel: existing.defaultModel,
        defaultEffort: existing.defaultEffort,
        savedAt: existing.updatedAt
      }
    : (existing?.previousBinding ?? null)
  const ts = now()

  db.prepare(`
    INSERT INTO agent_instance_bindings(
      instanceId, adapterKey, providerId, defaultModel, defaultEffort,
      configVersion, appliedVersion, applyState, effectiveJson, lastTestJson, previousBindingJson, updatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(instanceId) DO UPDATE SET
      adapterKey=excluded.adapterKey,
      providerId=excluded.providerId,
      defaultModel=excluded.defaultModel,
      defaultEffort=excluded.defaultEffort,
      configVersion=excluded.configVersion,
      appliedVersion=excluded.appliedVersion,
      applyState=excluded.applyState,
      effectiveJson=excluded.effectiveJson,
      previousBindingJson=excluded.previousBindingJson,
      updatedAt=excluded.updatedAt
  `).run(
    instanceId, input.adapterKey, providerId, defaultModel, defaultEffort,
    nextVersion, nextAppliedVersion, nextState, JSON.stringify(nextEffective),
    existing?.lastTest ? JSON.stringify(existing.lastTest) : null,
    previousBinding ? JSON.stringify(previousBinding) : null,
    ts
  )
  changed(db, 'agent_binding', { instanceId, providerId, applyState: nextState, configVersion: nextVersion })
  return getInstanceBinding(db, instanceId)!
}

export function recordBindingTestResult(db: DatabaseSync, instanceId: string, report: AgentTestReport, nextState?: AgentApplyState) {
  const existing = getInstanceBinding(db, instanceId)
  if (!existing) return null
  const ts = now()
  const state = nextState ?? (report.ok && report.kind === 'inference' ? 'verified' : existing.applyState)
  const effective: AgentBindingEffective = report.effective
    ? { ...existing.effective, ...(report.effective as AgentBindingEffective), verifiedAt: report.ok ? report.testedAt : existing.effective.verifiedAt }
    : existing.effective
  db.prepare(`
    UPDATE agent_instance_bindings SET lastTestJson=?, applyState=?, effectiveJson=?, updatedAt=? WHERE instanceId=?
  `).run(JSON.stringify(report), state, JSON.stringify(effective), ts, instanceId)
  changed(db, 'agent_binding', { instanceId, action: 'tested', ok: report.ok, kind: report.kind })
  return getInstanceBinding(db, instanceId)
}

export function setThreadModelSelection(
  db: DatabaseSync,
  threadId: string,
  selection: {
    modelId?: string | null
    providerId?: string | null
    reasoningEffort?: string | null
    scope?: 'run' | 'thread' | null
  }
) {
  const ts = now()
  const existing = one(db, 'SELECT * FROM thread_models WHERE threadId=?', threadId)
  const nextModel = selection.modelId !== undefined ? selection.modelId : (existing?.selected ?? null)
  const nextProvider = selection.providerId !== undefined ? selection.providerId : (existing?.selectedProviderId ?? null)
  const nextEffort = selection.reasoningEffort !== undefined ? selection.reasoningEffort : (existing?.selectedEffort ?? null)
  const nextScope = selection.scope !== undefined ? selection.scope : (existing?.selectionScope ?? (nextModel || nextEffort || nextProvider ? 'run' : null))
  db.prepare(`
    INSERT INTO thread_models(threadId, selected, selectedProviderId, selectedEffort, selectionScope, updatedAt)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(threadId) DO UPDATE SET
      selected=excluded.selected,
      selectedProviderId=excluded.selectedProviderId,
      selectedEffort=excluded.selectedEffort,
      selectionScope=excluded.selectionScope,
      updatedAt=excluded.updatedAt
  `).run(threadId, nextModel, nextProvider, nextEffort, nextScope, ts)
  changed(db, 'model', { threadId })
  return one(db, 'SELECT * FROM thread_models WHERE threadId=?', threadId)
}
