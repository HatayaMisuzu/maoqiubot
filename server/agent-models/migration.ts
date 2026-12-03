import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DatabaseSync as DbType } from 'node:sqlite'
import { changed, fail } from '../db/index.ts'
import {
  fingerprintCredential,
  listAgentProviders,
  saveAgentProvider,
  validateProviderBaseUrl,
  type AgentAdapterKey,
  type AgentProviderAuthMode
} from './store.ts'

export type LegacyCcSwitchProviderPreview = {
  sourceDb: string
  sourceId: string
  name: string
  adapterKey: AgentAdapterKey
  protocol: string
  authMode: AgentProviderAuthMode
  baseUrl: string | null
  wireApi: string | null
  envKeyName: string | null
  defaultModel: string | null
  defaultEffort: string | null
  hasCredential: boolean
  enabled: boolean
  fingerprint: string
  duplicateOfId: string | null
  conflictWithId: string | null
  conflictReason: string | null
}

export type LegacyCcSwitchMigrationPreview = {
  scannedRoots: string[]
  sourceFiles: Array<{
    path: string
    readable: boolean
    error: string | null
    providerCount: number
    mcpCount: number
    skillCount: number
    promptCount: number
  }>
  providers: LegacyCcSwitchProviderPreview[]
  mcpServers: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }>
  skills: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }>
  prompts: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }>
  conflicts: Array<{ name: string; adapterKey: AgentAdapterKey; existingId: string; reason: string }>
  diagnostics: string[]
}

export type LegacyCcSwitchImportResult = {
  backupDir: string | null
  importedCount: number
  skippedDuplicates: number
  conflictCount: number
  importedIds: string[]
  conflicts: Array<{ name: string; createdId: string; existingId: string; reason: string }>
  diagnostics: string[]
}

type InternalParsedProvider = LegacyCcSwitchProviderPreview & {
  rawApiKey: string | null
  providerKey: string | null
  extraConfig: Record<string, unknown>
}

function unquoteToml(raw: string): string | null {
  const t = raw.trim()
  const dq = t.match(/^"((?:[^"\\]|\\.)*)"(?:\s*#.*)?$/)
  if (dq) return dq[1].replace(/\\(.)/g, '$1')
  const sq = t.match(/^'([^']*)'(?:\s*#.*)?$/)
  if (sq) return sq[1]
  return null
}

function parseCodexTomlFragment(tomlText: string) {
  let modelProvider: string | null = null
  let model: string | null = null
  let reasoningEffort: string | null = null
  let baseUrl: string | null = null
  let wireApi: string | null = null
  let envKey: string | null = null
  let currentSection = ''

  for (const rawLine of tomlText.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const sec = line.match(/^\[([^\]]+)\](?:\s*#.*)?$/)
    if (sec) {
      currentSection = sec[1].trim()
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!kv) continue
    const [, k, v] = kv
    if (!currentSection) {
      if (k === 'model_provider') modelProvider = unquoteToml(v)
      else if (k === 'model') model = unquoteToml(v)
      else if (k === 'model_reasoning_effort') reasoningEffort = unquoteToml(v)
    } else if (currentSection.startsWith('model_providers.')) {
      if (k === 'base_url' && !baseUrl) baseUrl = unquoteToml(v)
      else if (k === 'wire_api' && !wireApi) wireApi = unquoteToml(v)
      else if (k === 'env_key' && !envKey) envKey = unquoteToml(v)
    }
  }
  return { modelProvider, model, reasoningEffort, baseUrl, wireApi, envKey }
}

function mapAppType(raw: unknown): AgentAdapterKey | null {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === 'codex') return 'codex'
  if (value === 'dsh' || value === 'openclaw' || value === 'claude' || value === 'claudecode') {
    return value === 'dsh' ? 'dsh' : null
  }
  if (value === 'hermes') return 'hermes'
  return null
}

function discoverCcSwitchDbPaths(roots: string[]): string[] {
  const found = new Set<string>()
  const scanDir = (dirPath: string, depth: number) => {
    if (depth > 4 || !existsSync(dirPath)) return
    let stat
    try {
      stat = statSync(dirPath)
    } catch {
      return
    }
    if (stat.isFile()) {
      if (basename(dirPath).toLowerCase() === 'cc-switch.db' || dirPath.toLowerCase().endsWith('.db')) {
        found.add(resolve(dirPath))
      }
      return
    }
    if (!stat.isDirectory()) return
    let entries
    try {
      entries = readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dirPath, entry.name)
      if (entry.isFile() && entry.name.toLowerCase() === 'cc-switch.db') {
        found.add(resolve(full))
      } else if (entry.isDirectory() && !entry.name.startsWith('.git') && entry.name !== 'node_modules') {
        scanDir(full, depth + 1)
      }
    }
  }
  for (const r of roots) {
    if (typeof r === 'string' && r.trim()) scanDir(resolve(r.trim()), 0)
  }
  return [...found]
}

function listTables(conn: DatabaseSync): Set<string> {
  const rows = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  return new Set(rows.map(r => String(r.name)))
}

function readLegacyDatabase(dbPath: string): {
  readable: boolean
  error: string | null
  providers: InternalParsedProvider[]
  mcpServers: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }>
  skills: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }>
  prompts: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }>
} {
  let conn: DatabaseSync | null = null
  try {
    conn = new DatabaseSync(dbPath, { open: true, readOnly: true })
    conn.exec('PRAGMA query_only=ON')
    const tables = listTables(conn)
    const providers: InternalParsedProvider[] = []
    const mcpServers: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }> = []
    const skills: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }> = []
    const prompts: Array<{ sourceDb: string; id: string; name: string; enabled: boolean }> = []

    if (tables.has('providers')) {
      const cols = new Set(
        (conn.prepare('PRAGMA table_info(providers)').all() as Array<{ name: string }>).map(c => c.name)
      )
      const rows = conn.prepare('SELECT * FROM providers').all() as Array<Record<string, any>>
      for (const row of rows) {
        const adapterKey = mapAppType(row.app_type)
        if (!adapterKey) continue
        const sourceId = String(row.id || '').trim() || `legacy-${providers.length + 1}`
        const name = String(row.name || sourceId).trim().slice(0, 120)
        const settingsRaw = typeof row.settings_config === 'string' ? row.settings_config : ''
        let settings: Record<string, any> = {}
        if (settingsRaw.trim()) {
          try {
            const parsed = JSON.parse(settingsRaw)
            if (parsed && typeof parsed === 'object') settings = parsed
          } catch {}
        }

        let baseUrl: string | null = null
        let wireApi: string | null = adapterKey === 'codex' ? 'responses' : null
        let envKeyName: string | null = null
        let defaultModel: string | null = null
        let defaultEffort: string | null = null
        let rawApiKey: string | null = null
        let providerKey: string | null = null

        if (typeof settings.config === 'string' && settings.config.trim()) {
          const parsedToml = parseCodexTomlFragment(settings.config)
          baseUrl = parsedToml.baseUrl
          wireApi = parsedToml.wireApi ?? wireApi
          envKeyName = parsedToml.envKey
          defaultModel = parsedToml.model
          defaultEffort = parsedToml.reasoningEffort
          providerKey = parsedToml.modelProvider
        }
        if (!baseUrl && typeof settings.base_url === 'string') baseUrl = settings.base_url.trim()
        if (!baseUrl && typeof settings.baseUrl === 'string') baseUrl = settings.baseUrl.trim()
        if (!defaultModel && typeof settings.model === 'string') defaultModel = settings.model.trim()
        if (settings.auth && typeof settings.auth === 'object') {
          const k = settings.auth.OPENAI_API_KEY ?? settings.auth.api_key ?? settings.auth.apiKey
          if (typeof k === 'string' && k.trim()) rawApiKey = k.trim()
        }
        if (!rawApiKey && typeof settings.api_key === 'string' && settings.api_key.trim()) {
          rawApiKey = settings.api_key.trim()
        }

        // Validate baseUrl safely; keep null if invalid and record diagnostic later
        let normalizedUrl: string | null = null
        if (baseUrl) {
          try {
            normalizedUrl = validateProviderBaseUrl(baseUrl, true)?.href ?? null
          } catch {
            normalizedUrl = null
          }
        }

        const isCurrent = cols.has('is_current') ? Boolean(row.is_current) : true
        const enabled = cols.has('enabled') ? Boolean(row.enabled) : cols.has('disabled') ? !Boolean(row.disabled) : true
        const authMode: AgentProviderAuthMode =
          adapterKey === 'codex'
            ? rawApiKey
              ? 'api_key'
              : envKeyName
                ? 'env_key'
                : normalizedUrl
                  ? 'api_key'
                  : 'official'
            : 'native'
        const protocol = adapterKey === 'codex' ? (authMode === 'official' ? 'official' : 'openai_responses') : 'acp'
        const credFp = fingerprintCredential(rawApiKey) ?? 'none'
        const fingerprint = createHash('sha256')
          .update([adapterKey, protocol, normalizedUrl ?? '', wireApi ?? '', envKeyName ?? '', credFp].join('|'))
          .digest('hex')
          .slice(0, 24)

        providers.push({
          sourceDb: dbPath,
          sourceId,
          name,
          adapterKey,
          protocol,
          authMode,
          baseUrl: normalizedUrl,
          wireApi,
          envKeyName,
          defaultModel,
          defaultEffort,
          hasCredential: Boolean(rawApiKey),
          enabled,
          fingerprint,
          duplicateOfId: null,
          conflictWithId: null,
          conflictReason: null,
          rawApiKey,
          providerKey,
          extraConfig: {
            migratedFromCcSwitch: true,
            legacySourceId: sourceId,
            legacyWasCurrent: isCurrent,
            ...(providerKey ? { providerKey } : {})
          }
        })
      }
    }

    if (tables.has('mcp_servers')) {
      const rows = conn.prepare('SELECT * FROM mcp_servers').all() as Array<Record<string, any>>
      for (const r of rows) {
        mcpServers.push({
          sourceDb: dbPath,
          id: String(r.id || r.name || ''),
          name: String(r.name || r.id || 'unnamed').slice(0, 120),
          enabled: r.enabled === undefined ? true : Boolean(r.enabled)
        })
      }
    }
    if (tables.has('skills')) {
      const rows = conn.prepare('SELECT * FROM skills').all() as Array<Record<string, any>>
      for (const r of rows) {
        skills.push({
          sourceDb: dbPath,
          id: String(r.id || r.name || ''),
          name: String(r.name || r.id || 'unnamed').slice(0, 120),
          enabled: r.enabled === undefined ? true : Boolean(r.enabled)
        })
      }
    }
    if (tables.has('prompts')) {
      const rows = conn.prepare('SELECT * FROM prompts').all() as Array<Record<string, any>>
      for (const r of rows) {
        prompts.push({
          sourceDb: dbPath,
          id: String(r.id || r.name || ''),
          name: String(r.name || r.id || 'unnamed').slice(0, 120),
          enabled: r.enabled === undefined ? true : Boolean(r.enabled)
        })
      }
    }

    return { readable: true, error: null, providers, mcpServers, skills, prompts }
  } catch (error) {
    return {
      readable: false,
      error: `无法读取历史数据库 ${basename(dbPath)}：${(error as Error).message}`,
      providers: [],
      mcpServers: [],
      skills: [],
      prompts: []
    }
  } finally {
    try {
      conn?.close()
    } catch {}
  }
}

function scanAndClassify(
  db: DbType,
  dir: string,
  roots: string[]
): { preview: LegacyCcSwitchMigrationPreview; internalProviders: InternalParsedProvider[] } {
  const existing = listAgentProviders(db, dir)
  const byFingerprint = new Map<string, string>()
  const byNameAdapter = new Map<string, { id: string; baseUrl: string | null }>()
  for (const p of existing) {
    if (p.sourceFingerprint) byFingerprint.set(p.sourceFingerprint, p.id)
    byNameAdapter.set(`${p.adapterKey}:${p.name.toLowerCase()}`, { id: p.id, baseUrl: p.baseUrl })
  }

  const dbPaths = discoverCcSwitchDbPaths(roots)
  const sourceFiles: LegacyCcSwitchMigrationPreview['sourceFiles'] = []
  const internalProviders: InternalParsedProvider[] = []
  const mcpServers: LegacyCcSwitchMigrationPreview['mcpServers'] = []
  const skills: LegacyCcSwitchMigrationPreview['skills'] = []
  const prompts: LegacyCcSwitchMigrationPreview['prompts'] = []
  const conflicts: LegacyCcSwitchMigrationPreview['conflicts'] = []
  const diagnostics: string[] = []
  const seenBatchFingerprints = new Map<string, string>()

  if (!dbPaths.length) {
    diagnostics.push('未在扫描目录中发现历史 CC Switch 数据库（cc-switch.db）。')
  }

  for (const dbPath of dbPaths) {
    const res = readLegacyDatabase(dbPath)
    sourceFiles.push({
      path: dbPath,
      readable: res.readable,
      error: res.error,
      providerCount: res.providers.length,
      mcpCount: res.mcpServers.length,
      skillCount: res.skills.length,
      promptCount: res.prompts.length
    })
    if (!res.readable && res.error) {
      diagnostics.push(res.error)
      continue
    }
    mcpServers.push(...res.mcpServers)
    skills.push(...res.skills)
    prompts.push(...res.prompts)

    for (const item of res.providers) {
      const existingByFp = byFingerprint.get(item.fingerprint) ?? seenBatchFingerprints.get(item.fingerprint) ?? null
      if (existingByFp) {
        item.duplicateOfId = existingByFp
      } else {
        seenBatchFingerprints.set(item.fingerprint, item.sourceId)
        const sameName = byNameAdapter.get(`${item.adapterKey}:${item.name.toLowerCase()}`)
        if (sameName) {
          item.conflictWithId = sameName.id
          item.conflictReason = `已存在同名供应商（ID: ${sameName.id}，端点: ${sameName.baseUrl ?? '默认'}），导入时将保留独立 ID 并追加「(迁移)」后缀以避免覆盖。`
          conflicts.push({
            name: item.name,
            adapterKey: item.adapterKey,
            existingId: sameName.id,
            reason: item.conflictReason
          })
        }
      }
      internalProviders.push(item)
    }
  }

  const sanitizedProviders: LegacyCcSwitchProviderPreview[] = internalProviders.map(
    ({ rawApiKey: _secret, providerKey: _pk, extraConfig: _ec, ...rest }) => rest
  )

  return {
    preview: {
      scannedRoots: roots,
      sourceFiles,
      providers: sanitizedProviders,
      mcpServers,
      skills,
      prompts,
      conflicts,
      diagnostics
    },
    internalProviders
  }
}

export function previewCcSwitchMigration(db: DbType, dir: string, roots: string[]): LegacyCcSwitchMigrationPreview {
  return scanAndClassify(db, dir, roots).preview
}

export function importCcSwitchMigration(
  db: DbType,
  dir: string,
  roots: string[],
  options: { selectedFingerprints?: string[] } = {}
): LegacyCcSwitchImportResult {
  const { preview, internalProviders } = scanAndClassify(db, dir, roots)
  const readableFiles = preview.sourceFiles.filter(f => f.readable)
  const diagnostics = [...preview.diagnostics]

  let backupDir: string | null = null
  if (readableFiles.length) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupDir = join(dir, 'backups', `cc-switch-migration-${stamp}`)
    mkdirSync(backupDir, { recursive: true })
    readableFiles.forEach((file, idx) => {
      try {
        copyFileSync(file.path, join(backupDir!, `cc-switch-${idx + 1}.db`))
      } catch (error) {
        fail(`迁移前备份源数据库失败，已中止导入：${(error as Error).message}`, 500)
      }
    })
  }

  const allowSet = Array.isArray(options.selectedFingerprints) && options.selectedFingerprints.length
    ? new Set(options.selectedFingerprints)
    : null

  let importedCount = 0
  let skippedDuplicates = 0
  const importedIds: string[] = []
  const conflicts: LegacyCcSwitchImportResult['conflicts'] = []

  for (const item of internalProviders) {
    if (allowSet && !allowSet.has(item.fingerprint)) continue
    if (item.duplicateOfId) {
      skippedDuplicates++
      continue
    }
    const targetName = item.conflictWithId ? `${item.name} (迁移)` : item.name
    const isLanHttp = Boolean(item.baseUrl && item.baseUrl.startsWith('http://'))
    const saved = saveAgentProvider(db, dir, {
      name: targetName,
      adapterKey: item.adapterKey,
      protocol: item.protocol,
      authMode: item.authMode,
      baseUrl: item.baseUrl,
      allowLanHttp: isLanHttp,
      wireApi: item.wireApi,
      envKeyName: item.envKeyName,
      apiKey: item.rawApiKey,
      defaultModel: item.defaultModel,
      defaultEffort: item.defaultEffort,
      extraConfig: item.extraConfig,
      enabled: item.enabled,
      source: 'migrated_cc_switch',
      sourceFingerprint: item.fingerprint
    })
    importedCount++
    importedIds.push(saved.provider.id)
    if (item.conflictWithId && item.conflictReason) {
      conflicts.push({
        name: targetName,
        createdId: saved.provider.id,
        existingId: item.conflictWithId,
        reason: item.conflictReason
      })
    }
  }

  if (importedCount > 0) {
    changed(db, 'agent_provider', { action: 'migrated_cc_switch', importedCount })
  }

  return {
    backupDir,
    importedCount,
    skippedDuplicates,
    conflictCount: conflicts.length,
    importedIds,
    conflicts,
    diagnostics
  }
}
