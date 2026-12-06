import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, id, inTransaction, must, now, one, required } from '../db/primitives.ts'

export type AgentAdapterKey = 'codex' | 'dsh' | 'hermes'
export type AgentProviderAuthMode = 'official' | 'api_key' | 'env_key' | 'native'
export type AgentApplyState = 'unconfigured' | 'saved' | 'pending_apply' | 'applied' | 'verified' | 'failed'
export type CredentialStorageMode = 'win_dpapi' | 'local_file_restricted'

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
  credentialProtection: CredentialStorageMode | null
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
  modelConfirmed?: boolean
  providerConfirmed?: boolean
  effortConfirmed?: boolean
  configVersion?: number | null
  runtimeScopeId?: string | null
  verifiedAt?: string | null
  configPath?: string | null
  overrides?: string[]
  conflicts?: string[]
}

export type AgentAppliedSnapshot = {
  providerId: string | null
  defaultModel: string | null
  defaultEffort: string | null
  version: number
  codexProviderMode?: 'official' | 'native' | null
  runtimeScopeId?: string | null
  appliedAt: string
}

export type AgentPendingIntent = {
  version: number
  providerId: string | null
  defaultModel: string | null
  defaultEffort: string | null
  requestedAt: string
  autoApply: boolean
}

export type AgentTestReport = {
  kind: 'config' | 'handshake' | 'discover' | 'inference'
  ok: boolean
  stage: string
  errorCode?: string | null
  message: string
  requested?: Record<string, unknown>
  effective?: Record<string, unknown>
  evidence?: {
    requestCompleted?: boolean
    modelConfirmed?: boolean
    providerConfirmed?: boolean
    effortConfirmed?: boolean
    rerouted?: boolean
    matchesAppliedBinding?: boolean
  }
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
  appliedBinding: AgentAppliedSnapshot | null
  pendingIntent: AgentPendingIntent | null
  isolatedReason: string | null
  effective: AgentBindingEffective
  lastTest: AgentTestReport | null
  previousBinding: {
    providerId: string | null
    defaultModel: string | null
    defaultEffort: string | null
    codexProviderMode?: 'official' | 'native' | null
    runtimeScopeId?: string | null
    version?: number
    savedAt: string
  } | null
  updatedAt: string
}

export type SavedAgentKey = {
  protected?: 'win_dpapi' | 'local_file_0600'
  ciphertext?: string
  value?: string
  origin: string
  adapterKey: AgentAdapterKey
  protocol?: string
  authMode?: AgentProviderAuthMode
  updatedAt: string
}

export type AgentLegacyImportRecord = {
  id: string
  kind: 'mcp' | 'skill' | 'prompt'
  name: string
  sourceDb: string
  sourceId: string
  fingerprint: string
  enabled: boolean
  payload: Record<string, unknown>
  status: 'imported' | 'preserved_native' | 'disabled'
  note: string | null
  createdAt: string
  updatedAt: string
}

const KEY_FILE = 'agent-model-keys.json'
const ALLOWED_ADAPTERS = new Set<AgentAdapterKey>(['codex', 'dsh', 'hermes'])
const ALLOWED_AUTH_MODES = new Set<AgentProviderAuthMode>(['official', 'api_key', 'env_key', 'native'])
const BUILTIN_PROVIDER_IDS = new Set(['codex-official', 'codex-native', 'dsh-native', 'hermes-native'])
const SAFE_HEADER_NAMES = new Set([
  'http-referer',
  'x-title',
  'openai-organization',
  'openai-project',
  'anthropic-version',
  'anthropic-beta',
  'x-api-version'
])
const FORBIDDEN_ENV_EXACT = new Set([
  'OWNER_TOKEN',
  'NODE_TOKEN',
  'PATH',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY'
])
const FORBIDDEN_ENV_PREFIXES = ['MAOQIU_', 'ELECTRON_', 'NODE_', 'PLAYWRIGHT_', 'NPM_']

let dpapiAvailableCache: boolean | null = null

function dpapiProtect(plaintext: string): string | null {
  if (process.platform !== 'win32' || process.env.MAOQIU_DISABLE_DPAPI === '1') return null
  if (dpapiAvailableCache === false) return null
  try {
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$raw = [Console]::In.ReadToEnd(); ' +
      '$bytes = [Text.Encoding]::UTF8.GetBytes($raw); ' +
      '$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($enc))'
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: plaintext,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 1024 * 1024
    }).trim()
    if (!out) return null
    dpapiAvailableCache = true
    return out
  } catch {
    dpapiAvailableCache = false
    return null
  }
}

function dpapiUnprotect(ciphertext: string): string | null {
  if (process.platform !== 'win32' || !ciphertext) return null
  try {
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b64 = [Console]::In.ReadToEnd().Trim(); ' +
      '$enc = [Convert]::FromBase64String($b64); ' +
      '$dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))'
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: ciphertext,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 1024 * 1024
    })
    return out || null
  } catch {
    return null
  }
}

export function getCredentialStorageCapabilities(): {
  mode: CredentialStorageMode
  label: string
  description: string
} {
  if (process.platform === 'win32' && process.env.MAOQIU_DISABLE_DPAPI !== '1') {
    if (dpapiAvailableCache === null) {
      const probe = dpapiProtect('maoqiu-dpapi-probe')
      dpapiAvailableCache = Boolean(probe && dpapiUnprotect(probe) === 'maoqiu-dpapi-probe')
    }
    if (dpapiAvailableCache) {
      return {
        mode: 'win_dpapi',
        label: 'Windows DPAPI 本机用户保护',
        description: 'API Key 使用当前 Windows 账户 DPAPI 保护后落盘，不存入 SQLite，也不回显明文。'
      }
    }
  }
  return {
    mode: 'local_file_restricted',
    label: '本机受限凭据文件（非加密）',
    description: '当前运行环境无系统级密钥保险库，凭据以受限权限 JSON 文件存于本机数据目录（非加密），请妥善保护本机账户目录，或优先改用环境变量（env_key）。'
  }
}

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
  mkdirSync(dir, { recursive: true })
  const target = join(dir, KEY_FILE)
  const temp = join(dir, '.agent-keys-' + id())
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

function decodeSavedKey(entry: SavedAgentKey | undefined): { value: string | null; protection: CredentialStorageMode | null } {
  if (!entry) return { value: null, protection: null }
  if (entry.protected === 'win_dpapi' && typeof entry.ciphertext === 'string' && entry.ciphertext) {
    const plain = dpapiUnprotect(entry.ciphertext)
    return { value: plain, protection: 'win_dpapi' }
  }
  if (typeof entry.value === 'string' && entry.value) {
    return { value: entry.value, protection: 'local_file_restricted' }
  }
  return { value: null, protection: null }
}

export function saveProviderCredential(
  dir: string,
  providerId: string,
  adapterKey: AgentAdapterKey,
  value: string,
  origin: string,
  meta: { protocol?: string; authMode?: AgentProviderAuthMode } = {}
): string {
  const clean = value.trim()
  if (!clean || clean.length > 4096 || /[\r\n\0]/.test(clean)) {
    fail('凭据内容无效或包含非法控制字符')
  }
  const map = readAgentKeyMap(dir)
  const protectedBlob = dpapiProtect(clean)
  if (protectedBlob && dpapiUnprotect(protectedBlob) === clean) {
    map[providerId] = {
      protected: 'win_dpapi',
      ciphertext: protectedBlob,
      origin,
      adapterKey,
      ...(meta.protocol ? { protocol: meta.protocol } : {}),
      ...(meta.authMode ? { authMode: meta.authMode } : {}),
      updatedAt: now()
    }
  } else {
    map[providerId] = {
      protected: 'local_file_0600',
      value: clean,
      origin,
      adapterKey,
      ...(meta.protocol ? { protocol: meta.protocol } : {}),
      ...(meta.authMode ? { authMode: meta.authMode } : {}),
      updatedAt: now()
    }
  }
  writeAgentKeyMap(dir, map)
  return providerId
}

/**
 * Safely upgrades any legacy plaintext entries in agent-model-keys.json to Windows DPAPI
 * when available, verifying exact readback before atomically replacing the key file.
 */
export function migratePlaintextCredentials(dir: string): { upgraded: number; remainingPlaintext: number; mode: CredentialStorageMode } {
  const caps = getCredentialStorageCapabilities()
  const map = readAgentKeyMap(dir)
  let upgraded = 0
  let remainingPlaintext = 0
  let changedAny = false
  for (const [k, entry] of Object.entries(map)) {
    if (!entry || entry.protected === 'win_dpapi') continue
    if (typeof entry.value !== 'string' || !entry.value) continue
    if (caps.mode !== 'win_dpapi') {
      remainingPlaintext++
      continue
    }
    const blob = dpapiProtect(entry.value)
    if (blob && dpapiUnprotect(blob) === entry.value) {
      map[k] = {
        protected: 'win_dpapi',
        ciphertext: blob,
        origin: entry.origin,
        adapterKey: entry.adapterKey,
        ...(entry.protocol ? { protocol: entry.protocol } : {}),
        ...(entry.authMode ? { authMode: entry.authMode } : {}),
        updatedAt: now()
      }
      upgraded++
      changedAny = true
    } else {
      remainingPlaintext++
    }
  }
  if (changedAny) writeAgentKeyMap(dir, map)
  return { upgraded, remainingPlaintext, mode: caps.mode }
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
  expectedOrigin: string | null,
  expectedMeta?: { protocol?: string | null; authMode?: AgentProviderAuthMode | null }
): { value: string | null; originMismatch: boolean; protection: CredentialStorageMode | null } {
  const map = readAgentKeyMap(dir)
  const saved = map[providerId]
  if (!saved) return { value: null, originMismatch: false, protection: null }
  if (expectedOrigin && saved.origin && saved.origin !== expectedOrigin) {
    return { value: null, originMismatch: true, protection: null }
  }
  if (expectedMeta?.protocol && saved.protocol && saved.protocol !== expectedMeta.protocol) {
    return { value: null, originMismatch: true, protection: null }
  }
  if (expectedMeta?.authMode && saved.authMode && saved.authMode !== expectedMeta.authMode) {
    return { value: null, originMismatch: true, protection: null }
  }
  const decoded = decodeSavedKey(saved)
  return { value: decoded.value, originMismatch: false, protection: decoded.protection }
}

export function hasProviderCredential(dir: string, providerId: string, expectedOrigin: string | null): { has: boolean; protection: CredentialStorageMode | null } {
  const map = readAgentKeyMap(dir)
  const saved = map[providerId]
  if (!saved) return { has: false, protection: null }
  if (expectedOrigin && saved.origin && saved.origin !== expectedOrigin) {
    return { has: false, protection: null }
  }
  if (saved.protected === 'win_dpapi' && typeof saved.ciphertext === 'string' && saved.ciphertext.length > 0) {
    return { has: true, protection: 'win_dpapi' }
  }
  if (typeof saved.value === 'string' && saved.value.length > 0) {
    return { has: true, protection: 'local_file_restricted' }
  }
  return { has: false, protection: null }
}

export function fingerprintCredential(value: string | null | undefined): string | null {
  if (!value || !value.trim()) return null
  return createHash('sha256').update(value.trim()).digest('hex').slice(0, 16)
}

export function validateEnvKeyName(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') fail('环境变量名无效')
  const cleanEnv = raw.trim()
  if (!/^[A-Z][A-Z0-9_]{1,80}$/.test(cleanEnv)) {
    fail('环境变量名须为大写字母、数字和下划线组成')
  }
  if (FORBIDDEN_ENV_EXACT.has(cleanEnv) || FORBIDDEN_ENV_PREFIXES.some(prefix => cleanEnv.startsWith(prefix))) {
    fail(`禁止将工作台或系统内部环境变量「${cleanEnv}」用作供应商凭据键`)
  }
  return cleanEnv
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
  const stored = row.credentialRef ? hasProviderCredential(dir, String(row.credentialRef), expectedOrigin) : { has: false, protection: null }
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
    hasCredential: authMode === 'official' || authMode === 'native' ? true : authMode === 'env_key' ? hasEnvKey : stored.has || hasEnvKey,
    credentialOrigin: row.credentialOrigin ? String(row.credentialOrigin) : null,
    credentialProtection: stored.has ? stored.protection : null,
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
    appliedBinding: safeJsonParse<AgentAppliedSnapshot | null>(row.appliedBindingJson, null),
    pendingIntent: safeJsonParse<AgentPendingIntent | null>(row.pendingIntentJson, null),
    isolatedReason: row.isolatedReason ? String(row.isolatedReason) : null,
    effective: safeJsonParse<AgentBindingEffective>(row.effectiveJson, {}),
    lastTest: safeJsonParse<AgentTestReport | null>(row.lastTestJson, null),
    previousBinding: safeJsonParse<AgentInstanceBinding['previousBinding']>(row.previousBindingJson, null),
    updatedAt: String(row.updatedAt)
  }
}

/**
 * Seeds built-in baseline provider entries for Codex official login, Codex native config.toml,
 * DSH native config, and Hermes native config without overwriting any user customizations.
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
      id: 'codex-native',
      name: 'Codex 原生配置（跟随本机 config.toml）',
      adapterKey: 'codex',
      protocol: 'native',
      authMode: 'native',
      wireApi: 'responses',
      extraConfig: { codexProviderMode: 'native', followNative: true }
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

  const envKeyName: string | null = input.envKeyName !== undefined
    ? validateEnvKeyName(input.envKeyName)
    : (existing?.envKeyName ?? null)

  let credentialRef: string | null = existingRow?.credentialRef ? String(existingRow.credentialRef) : null
  let credentialOrigin: string | null = existing?.credentialOrigin ?? null
  let credentialClearedOnOriginChange = false

  // Security guard: changing endpoint origin, protocol, or authMode NEVER silently reuses an old saved key!
  const originChanged = Boolean(existing && credentialRef && credentialOrigin && urlInfo?.origin && credentialOrigin !== urlInfo.origin)
  const protocolOrAuthChanged = Boolean(existing && credentialRef && (existing.protocol !== protocol || existing.authMode !== authMode))
  if ((originChanged || protocolOrAuthChanged) && !input.apiKey) {
    deleteProviderCredential(dir, credentialRef!)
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
    credentialRef = saveProviderCredential(dir, providerId, adapterKey, input.apiKey, origin, { protocol, authMode })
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
  for (const forbidden of ['apiKey', 'api_key', 'token', 'access_token', 'OPENAI_API_KEY', 'secret', 'password', 'authorization', 'Authorization']) {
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
  const bound = one(
    db,
    `SELECT instanceId FROM agent_instance_bindings
     WHERE providerId=? OR json_extract(appliedBindingJson,'$.providerId')=? LIMIT 1`,
    providerId,
    providerId
  )
  if (bound) fail(`该供应商正被实例「${bound.instanceId}」绑定或生效使用，请先切换并应用其他供应商后再删除`, 409)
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
  // cachedAt records observation time. A catalog refresh is not a credential
  // or provider configuration change and must not invalidate in-flight routes.
  db.prepare(`
    UPDATE agent_providers SET cachedModelsJson=?, cachedAt=?, lastDiscoveryError=? WHERE id=?
  `).run(JSON.stringify(nextCached), nextCachedAt, nextError, providerId)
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
    appliedCodexMode?: 'official' | 'native' | null
    appliedRuntimeScopeId?: string | null
    pendingAutoApply?: boolean
    isolatedReason?: string | null
    clearPendingIntent?: boolean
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

  // If provider changed and caller didn't explicitly supply a new defaultModel/defaultEffort, clear stale incompatible defaults
  const providerChanged = Boolean(existing && existing.providerId !== providerId)
  const defaultModel = input.defaultModel !== undefined
    ? (input.defaultModel ? String(input.defaultModel).trim().slice(0, 256) : null)
    : (providerChanged ? null : (existing?.defaultModel ?? null))
  const defaultEffort = input.defaultEffort !== undefined
    ? (input.defaultEffort ? String(input.defaultEffort).trim().slice(0, 32) : null)
    : (providerChanged ? null : (existing?.defaultEffort ?? null))
  if (defaultEffort && !/^[\w.-]{1,32}$/.test(defaultEffort)) fail('推理强度参数格式无效')

  const changedIntent = !existing ||
    existing.providerId !== providerId ||
    existing.defaultModel !== defaultModel ||
    existing.defaultEffort !== defaultEffort
  const nextVersion = existing ? (changedIntent ? existing.configVersion + 1 : existing.configVersion) : 1
  const nextAppliedVersion = input.markApplied ? nextVersion : (existing?.appliedVersion ?? 0)
  const nextState: AgentApplyState = input.applyState ?? (input.markApplied ? 'applied' : changedIntent ? 'saved' : (existing?.applyState ?? 'saved'))
  const ts = now()

  // Separate appliedBinding snapshot from saved intent: NEVER promote saved/failed intent into appliedBinding!
  let nextAppliedBinding: AgentAppliedSnapshot | null = existing?.appliedBinding ?? null
  let nextPreviousBinding = existing?.previousBinding ?? null
  if (input.markApplied) {
    if (existing?.appliedBinding) {
      const sameAsPrev =
        existing.appliedBinding.providerId === providerId &&
        existing.appliedBinding.defaultModel === defaultModel &&
        existing.appliedBinding.defaultEffort === defaultEffort
      if (!sameAsPrev) {
        nextPreviousBinding = {
          providerId: existing.appliedBinding.providerId,
          defaultModel: existing.appliedBinding.defaultModel,
          defaultEffort: existing.appliedBinding.defaultEffort,
          codexProviderMode: existing.appliedBinding.codexProviderMode ?? null,
          runtimeScopeId: existing.appliedBinding.runtimeScopeId ?? null,
          version: existing.appliedBinding.version,
          savedAt: existing.appliedBinding.appliedAt
        }
      }
    }
    nextAppliedBinding = {
      providerId,
      defaultModel,
      defaultEffort,
      version: nextVersion,
      codexProviderMode: input.appliedCodexMode ?? existing?.appliedBinding?.codexProviderMode ?? null,
      runtimeScopeId: input.appliedRuntimeScopeId ?? existing?.appliedBinding?.runtimeScopeId ?? null,
      appliedAt: ts
    }
  }

  let nextPendingIntent: AgentPendingIntent | null = existing?.pendingIntent ?? null
  if (input.markApplied || input.clearPendingIntent) {
    nextPendingIntent = null
  } else if (nextState === 'pending_apply') {
    nextPendingIntent = {
      version: nextVersion,
      providerId,
      defaultModel,
      defaultEffort,
      requestedAt: ts,
      autoApply: input.pendingAutoApply !== false
    }
  } else if (changedIntent) {
    // A newer saved intent supersedes any older pending_apply intent
    nextPendingIntent = null
  }

  const nextIsolatedReason = input.isolatedReason !== undefined
    ? input.isolatedReason
    : (input.markApplied ? null : (existing?.isolatedReason ?? null))

  const nextEffective: AgentBindingEffective = input.effective !== undefined
    ? { ...input.effective, configVersion: input.markApplied ? nextVersion : (input.effective.configVersion ?? existing?.effective?.configVersion ?? null) }
    : (existing?.effective ?? {})

  db.prepare(`
    INSERT INTO agent_instance_bindings(
      instanceId, adapterKey, providerId, defaultModel, defaultEffort,
      configVersion, appliedVersion, applyState, appliedBindingJson, pendingIntentJson,
      isolatedReason, effectiveJson, lastTestJson, previousBindingJson, updatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(instanceId) DO UPDATE SET
      adapterKey=excluded.adapterKey,
      providerId=excluded.providerId,
      defaultModel=excluded.defaultModel,
      defaultEffort=excluded.defaultEffort,
      configVersion=excluded.configVersion,
      appliedVersion=excluded.appliedVersion,
      applyState=excluded.applyState,
      appliedBindingJson=excluded.appliedBindingJson,
      pendingIntentJson=excluded.pendingIntentJson,
      isolatedReason=excluded.isolatedReason,
      effectiveJson=excluded.effectiveJson,
      previousBindingJson=excluded.previousBindingJson,
      updatedAt=excluded.updatedAt
  `).run(
    instanceId, input.adapterKey, providerId, defaultModel, defaultEffort,
    nextVersion, nextAppliedVersion, nextState,
    nextAppliedBinding ? JSON.stringify(nextAppliedBinding) : null,
    nextPendingIntent ? JSON.stringify(nextPendingIntent) : null,
    nextIsolatedReason,
    JSON.stringify(nextEffective),
    existing?.lastTest ? JSON.stringify(existing.lastTest) : null,
    nextPreviousBinding ? JSON.stringify(nextPreviousBinding) : null,
    ts
  )
  changed(db, 'agent_binding', { instanceId, providerId, applyState: nextState, configVersion: nextVersion, appliedVersion: nextAppliedVersion })
  return getInstanceBinding(db, instanceId)!
}

export function recordBindingTestResult(
  db: DatabaseSync,
  instanceId: string,
  report: AgentTestReport,
  opts: { allowMarkVerified?: boolean; nextState?: AgentApplyState } = {}
) {
  const existing = getInstanceBinding(db, instanceId)
  if (!existing) return null
  const ts = now()
  // Only mark binding 'verified' when real inference succeeded AND target matches currently applied binding!
  const canVerify = Boolean(
    opts.allowMarkVerified &&
    report.ok &&
    report.kind === 'inference' &&
    report.evidence?.matchesAppliedBinding === true &&
    existing.appliedVersion > 0 &&
    existing.appliedVersion === existing.configVersion &&
    !existing.isolatedReason
  )
  const state = opts.nextState ?? (canVerify ? 'verified' : existing.applyState)
  const effective: AgentBindingEffective = report.effective && canVerify
    ? {
        ...existing.effective,
        ...(report.effective as AgentBindingEffective),
        configVersion: existing.appliedVersion,
        verifiedAt: report.testedAt
      }
    : existing.effective
  db.prepare(`
    UPDATE agent_instance_bindings SET lastTestJson=?, applyState=?, effectiveJson=?, updatedAt=? WHERE instanceId=?
  `).run(JSON.stringify(report), state, JSON.stringify(effective), ts, instanceId)
  changed(db, 'agent_binding', { instanceId, action: 'tested', ok: report.ok, kind: report.kind, verified: canVerify })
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
    baselineModel?: string | null
    baselineEffort?: string | null
    restoreBaselineNext?: boolean
  }
) {
  const ts = now()
  const existing = one(db, 'SELECT * FROM thread_models WHERE threadId=?', threadId)
  const nextModel = selection.modelId !== undefined ? selection.modelId : (existing?.selected ?? null)
  const nextProvider = selection.providerId !== undefined ? selection.providerId : (existing?.selectedProviderId ?? null)
  const nextEffort = selection.reasoningEffort !== undefined ? selection.reasoningEffort : (existing?.selectedEffort ?? null)
  const nextScope = selection.scope !== undefined ? selection.scope : (existing?.selectionScope ?? (nextModel || nextEffort || nextProvider ? 'run' : null))
  const nextBaselineModel = selection.baselineModel !== undefined ? selection.baselineModel : (existing?.baselineModel ?? null)
  const nextBaselineEffort = selection.baselineEffort !== undefined ? selection.baselineEffort : (existing?.baselineEffort ?? null)
  const nextRestore = selection.restoreBaselineNext !== undefined ? Number(selection.restoreBaselineNext) : Number(existing?.restoreBaselineNext ?? 0)
  db.prepare(`
    INSERT INTO thread_models(
      threadId, selected, selectedProviderId, selectedEffort, selectionScope,
      baselineModel, baselineEffort, restoreBaselineNext, updatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(threadId) DO UPDATE SET
      selected=excluded.selected,
      selectedProviderId=excluded.selectedProviderId,
      selectedEffort=excluded.selectedEffort,
      selectionScope=excluded.selectionScope,
      baselineModel=excluded.baselineModel,
      baselineEffort=excluded.baselineEffort,
      restoreBaselineNext=excluded.restoreBaselineNext,
      updatedAt=excluded.updatedAt
  `).run(threadId, nextModel, nextProvider, nextEffort, nextScope, nextBaselineModel, nextBaselineEffort, nextRestore, ts)
  changed(db, 'model', { threadId })
  return one(db, 'SELECT * FROM thread_models WHERE threadId=?', threadId)
}

export function getLegacyImport(db: DatabaseSync, importId: string): AgentLegacyImportRecord {
  const row = one(db, 'SELECT * FROM agent_legacy_imports WHERE id=?', importId)
  if (!row) fail('历史迁移条目不存在', 404)
  return {
    id: String(row.id),
    kind: row.kind as 'mcp' | 'skill' | 'prompt',
    name: String(row.name),
    sourceDb: String(row.sourceDb),
    sourceId: String(row.sourceId),
    fingerprint: String(row.fingerprint),
    enabled: Boolean(row.enabled),
    payload: safeJsonParse<Record<string, unknown>>(row.payloadJson, {}),
    status: row.status as 'imported' | 'preserved_native' | 'disabled',
    note: row.note ? String(row.note) : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }
}

export function updateLegacyImport(
  db: DatabaseSync,
  importId: string,
  patch: { enabled?: boolean; status?: 'imported' | 'preserved_native' | 'disabled'; note?: string | null }
): AgentLegacyImportRecord {
  const existing = getLegacyImport(db, importId)
  const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled
  const nextStatus = patch.status ?? existing.status
  const nextNote = patch.note !== undefined ? patch.note : existing.note
  const ts = now()
  db.prepare('UPDATE agent_legacy_imports SET enabled=?, status=?, note=?, updatedAt=? WHERE id=?')
    .run(Number(nextEnabled), nextStatus, nextNote ? nextNote.slice(0, 300) : null, ts, importId)
  changed(db, 'agent_legacy_import', { id: importId, kind: existing.kind })
  return getLegacyImport(db, importId)
}

export function listLegacyImports(db: DatabaseSync, kind?: 'mcp' | 'skill' | 'prompt'): AgentLegacyImportRecord[] {
  const rows = kind
    ? db.prepare('SELECT * FROM agent_legacy_imports WHERE kind=? ORDER BY updatedAt DESC, rowid ASC').all(kind)
    : db.prepare('SELECT * FROM agent_legacy_imports ORDER BY kind ASC, updatedAt DESC, rowid ASC').all()
  return rows.map((row: any) => ({
    id: String(row.id),
    kind: row.kind as 'mcp' | 'skill' | 'prompt',
    name: String(row.name),
    sourceDb: String(row.sourceDb),
    sourceId: String(row.sourceId),
    fingerprint: String(row.fingerprint),
    enabled: Boolean(row.enabled),
    payload: safeJsonParse<Record<string, unknown>>(row.payloadJson, {}),
    status: row.status as 'imported' | 'preserved_native' | 'disabled',
    note: row.note ? String(row.note) : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt)
  }))
}

export function saveLegacyImport(
  db: DatabaseSync,
  input: {
    kind: 'mcp' | 'skill' | 'prompt'
    name: string
    sourceDb: string
    sourceId: string
    fingerprint: string
    enabled: boolean
    payload: Record<string, unknown>
    status: 'imported' | 'preserved_native' | 'disabled'
    note?: string | null
  }
): { created: boolean; id: string } {
  const existing = one(db, 'SELECT id FROM agent_legacy_imports WHERE fingerprint=?', input.fingerprint)
  if (existing) return { created: false, id: String(existing.id) }
  const recordId = `legacy-${input.kind}-${id().slice(0, 8)}`
  const ts = now()
  // Sanitize payload defensively against secret-like fields
  const cleanPayload: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input.payload || {})) {
    if (/key|token|secret|password|auth/i.test(k)) continue
    cleanPayload[k] = v
  }
  db.prepare(`
    INSERT INTO agent_legacy_imports(id, kind, name, sourceDb, sourceId, fingerprint, enabled, payloadJson, status, note, createdAt, updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    recordId, input.kind, input.name.slice(0, 120), input.sourceDb, input.sourceId.slice(0, 120),
    input.fingerprint, Number(input.enabled), JSON.stringify(cleanPayload), input.status,
    input.note ? input.note.slice(0, 300) : null, ts, ts
  )
  changed(db, 'agent_legacy_import', { id: recordId, kind: input.kind })
  return { created: true, id: recordId }
}
