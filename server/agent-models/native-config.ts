import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import YAML from 'yaml'

export type CodexNativeProviderSection = {
  key: string
  name: string | null
  baseUrl: string | null
  wireApi: string | null
  envKey: string | null
  requiresOpenaiAuth: boolean | null
  httpHeaders?: Record<string, string>
}

export type CodexNativeConfigSummary = {
  configPath: string
  exists: boolean
  digest: string | null
  modelProvider: string | null
  model: string | null
  reasoningEffort: string | null
  providers: Record<string, CodexNativeProviderSection>
  projectOverrides: Array<{ path: string; modelProvider: string | null; model: string | null; reasoningEffort: string | null }>
  auth: {
    exists: boolean
    authMode: string | null
    hasApiKey: boolean
    hasChatgptAccount: boolean
  }
  error: string | null
}

export type DshNativeProviderSummary = {
  key: string
  displayName: string | null
  api: string | null
  baseURL: string | null
  apiKeyEnv: string | null
  reasoning: string | null
  headers?: Record<string, string>
  models: Array<{ id: string; name: string }>
}

export type DshNativeConfigSummary = {
  homeDir: string
  nativeProfile: string | null
  profilePatchPath: string | null
  homePatchPath: string | null
  credentialsPath: string | null
  hasCredentialsFile: boolean
  credentialRefKeys: string[]
  cliPatchArgs: string[]
  defaultProvider: string | null
  defaultModel: string | null
  defaultReasoningEffort: string | null
  providers: Record<string, DshNativeProviderSummary>
  overrides: Array<{ source: string; path?: string; model?: string | null; provider?: string | null }>
  effectiveModelHint: string | null
  conflicts: string[]
  error: string | null
}

export type HermesNativeProviderSummary = {
  key: string
  name: string | null
  baseUrl: string | null
  apiMode: string | null
  keyEnv: string | null
  defaultModel: string | null
  extraHeaders?: Record<string, string>
  models: string[]
}

export type HermesNativeConfigSummary = {
  homeDir: string
  configPath: string | null
  exists: boolean
  hasEnvFile: boolean
  defaultProvider: string | null
  defaultModel: string | null
  defaultReasoningEffort: string | null
  providers: Record<string, HermesNativeProviderSummary>
  reasoningSupported: boolean
  limitations: string[]
  error: string | null
}

export type AntigravityNativeConfigSummary = {
  homeDir: string
  configPath: string
  exists: boolean
  modelProvider: string | null
  defaultModel: string | null
  defaultReasoningEffort: string | null
  error: string | null
}

export type BackedUpNativeFile = {
  targetPath: string
  backupPath: string | null
  existed: boolean
}

function unquoteTomlValue(raw: string): string | null {
  const trimmed = raw.trim()
  const dq = trimmed.match(/^"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)?$/)
  if (dq) return dq[1].replace(/\\(.)/g, '$1')
  const sq = trimmed.match(/^'([^']*)'(?:\s*(?:#.*)?)?$/)
  if (sq) return sq[1]
  return null
}

function parseBoolTomlValue(raw: string): boolean | null {
  const clean = raw.replace(/#.*$/, '').trim().toLowerCase()
  if (clean === 'true') return true
  if (clean === 'false') return false
  return null
}

function parseCodexTomlText(text: string): {
  modelProvider: string | null
  model: string | null
  reasoningEffort: string | null
  providers: Record<string, CodexNativeProviderSection>
} {
  let modelProvider: string | null = null
  let model: string | null = null
  let reasoningEffort: string | null = null
  const providers: Record<string, CodexNativeProviderSection> = {}
  let currentSection = ''

  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const secMatch = line.match(/^\[([^\]]+)\](?:\s*#.*)?$/)
    if (secMatch) {
      currentSection = secMatch[1].trim()
      const provMatch = currentSection.match(/^model_providers\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')(?:\.http_headers)?$/)
      if (provMatch) {
        const key = provMatch[1].replace(/^["']|["']$/g, '')
        if (!providers[key]) {
          providers[key] = { key, name: null, baseUrl: null, wireApi: null, envKey: null, requiresOpenaiAuth: null }
        }
      }
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/)
    if (!kv) continue
    const k = kv[1].replace(/^["']|["']$/g, '')
    const v = kv[2]

    if (!currentSection) {
      if (k === 'model_provider') modelProvider = unquoteTomlValue(v)
      else if (k === 'model') model = unquoteTomlValue(v)
      else if (k === 'model_reasoning_effort') reasoningEffort = unquoteTomlValue(v)
      continue
    }
    const hdrMatch = currentSection.match(/^model_providers\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\.http_headers$/)
    if (hdrMatch) {
      const key = hdrMatch[1].replace(/^["']|["']$/g, '')
      const target = providers[key]
      const val = unquoteTomlValue(v)
      if (target && val !== null) {
        target.httpHeaders = { ...(target.httpHeaders ?? {}), [k]: val }
      }
      continue
    }
    const provMatch = currentSection.match(/^model_providers\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')$/)
    if (provMatch) {
      const key = provMatch[1].replace(/^["']|["']$/g, '')
      const target = providers[key]
      if (!target) continue
      if (k === 'name') target.name = unquoteTomlValue(v)
      else if (k === 'base_url') target.baseUrl = unquoteTomlValue(v)
      else if (k === 'wire_api') target.wireApi = unquoteTomlValue(v)
      else if (k === 'env_key') target.envKey = unquoteTomlValue(v)
      else if (k === 'requires_openai_auth') target.requiresOpenaiAuth = parseBoolTomlValue(v)
    }
  }
  return { modelProvider, model, reasoningEffort, providers }
}

export function readCodexNativeConfig(codexHome: string, workspaceRef?: string | null): CodexNativeConfigSummary {
  const configPath = join(codexHome, 'config.toml')
  const summary: CodexNativeConfigSummary = {
    configPath,
    exists: false,
    digest: null,
    modelProvider: null,
    model: null,
    reasoningEffort: null,
    providers: {},
    projectOverrides: [],
    auth: { exists: false, authMode: null, hasApiKey: false, hasChatgptAccount: false },
    error: null
  }
  try {
    const meta = statSync(configPath, { throwIfNoEntry: false })
    if (meta?.isFile()) {
      if (meta.size > 2 * 1024 * 1024) {
        summary.error = 'Codex config.toml 体积超过 2MB，无法安全解析'
      } else {
        const text = readFileSync(configPath, 'utf8')
        summary.exists = true
        summary.digest = createHash('sha256').update(text).digest('hex').slice(0, 16)
        const parsed = parseCodexTomlText(text)
        summary.modelProvider = parsed.modelProvider
        summary.model = parsed.model
        summary.reasoningEffort = parsed.reasoningEffort
        summary.providers = parsed.providers
      }
    }
  } catch (error) {
    summary.error = '读取 Codex config.toml 失败：' + (error as Error).message
  }

  // Inspect project-level .codex/config.toml overrides walking up from workspaceRef
  if (workspaceRef && typeof workspaceRef === 'string') {
    try {
      let cwd = workspaceRef
      const visited = new Set<string>()
      for (let i = 0; i < 12; i++) {
        if (visited.has(cwd)) break
        visited.add(cwd)
        const projFile = join(cwd, '.codex', 'config.toml')
        const meta = statSync(projFile, { throwIfNoEntry: false })
        if (meta?.isFile() && meta.size <= 512 * 1024) {
          const parsed = parseCodexTomlText(readFileSync(projFile, 'utf8'))
          if (parsed.modelProvider || parsed.model || parsed.reasoningEffort) {
            summary.projectOverrides.push({
              path: projFile,
              modelProvider: parsed.modelProvider,
              model: parsed.model,
              reasoningEffort: parsed.reasoningEffort
            })
          }
        }
        const parent = dirname(cwd)
        if (parent === cwd) break
        cwd = parent
      }
    } catch {}
  }

  // Sanitized auth.json presence & mode check (NEVER reads or returns raw keys/tokens!)
  const authPath = join(codexHome, 'auth.json')
  try {
    const meta = statSync(authPath, { throwIfNoEntry: false })
    if (meta?.isFile() && meta.size <= 1024 * 1024) {
      summary.auth.exists = true
      const raw = JSON.parse(readFileSync(authPath, 'utf8'))
      if (raw && typeof raw === 'object') {
        summary.auth.authMode = typeof raw.auth_mode === 'string' ? raw.auth_mode : null
        summary.auth.hasApiKey = typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0
        summary.auth.hasChatgptAccount = Boolean(raw.tokens?.account_id || raw.auth_mode === 'chatgpt')
      }
    }
  } catch {}

  return summary
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value)
}

function atomicWriteFile(path: string, content: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  const stage = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(stage, content, { encoding: 'utf8', mode, flag: 'wx' })
    renameSync(stage, path)
  } finally {
    rmSync(stage, { force: true })
  }
}

/**
 * Surgically updates Codex's config.toml top-level model_provider/model/model_reasoning_effort
 * and only the managed keys inside [model_providers.<providerKey>], while preserving all unrelated
 * TOML sections, sub-tables (e.g. [model_providers.<key>.http_headers], MCP servers, profiles),
 * custom fields, and user comments.
 * Respects authMode: api_key sets requires_openai_auth=true and updates OPENAI_API_KEY in auth.json
 * without wiping ChatGPT tokens; env_key sets env_key + requires_openai_auth=false without touching auth.json.
 */
export function applyCodexNativeProviderConfig(
  codexHome: string,
  input: {
    providerKey: string
    providerName: string
    baseUrl: string
    authMode?: 'api_key' | 'env_key'
    wireApi?: string | null
    envKey?: string | null
    headers?: Record<string, string>
    model?: string | null
    reasoningEffort?: string | null
    apiKey?: string | null
  }
): {
  configPath: string
  authPath: string
  previousConfigText: string | null
  previousAuthText: string | null
  authModified: boolean
  digest: string
} {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.providerKey)) {
    throw Error('Codex model_provider 键名须为字母、数字、下划线或连字符')
  }
  const authMode = input.authMode ?? (input.envKey && !input.apiKey ? 'env_key' : 'api_key')
  const configPath = join(codexHome, 'config.toml')
  const authPath = join(codexHome, 'auth.json')
  const previousConfigText = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null
  const previousAuthText = existsSync(authPath) ? readFileSync(authPath, 'utf8') : null

  const lines = (previousConfigText ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  let firstSectionIdx = lines.findIndex(line => /^\s*\[/.test(line))
  if (firstSectionIdx < 0) firstSectionIdx = lines.length

  const topLines = lines.slice(0, firstSectionIdx)
  const restLines = lines.slice(firstSectionIdx)

  const upsertKey = (arr: string[], key: string, value: string | boolean | null | undefined, insertAtEnd = false) => {
    const idx = arr.findIndex(l => new RegExp(`^\\s*${key}\\s*=`).test(l))
    if (value === undefined) return
    if (value === null || value === '') {
      if (idx >= 0) arr.splice(idx, 1)
      return
    }
    const formatted = typeof value === 'boolean' ? String(value) : escapeTomlString(value)
    const line = `${key} = ${formatted}`
    if (idx >= 0) arr[idx] = line
    else if (insertAtEnd) arr.push(line)
    else arr.unshift(line)
  }

  upsertKey(topLines, 'model_provider', input.providerKey)
  if (input.model !== undefined) upsertKey(topLines, 'model', input.model)
  if (input.reasoningEffort !== undefined) upsertKey(topLines, 'model_reasoning_effort', input.reasoningEffort)

  // Surgically update keys inside [model_providers.<providerKey>] while preserving custom fields & sub-tables!
  const headerRe = new RegExp(`^\\s*\\[model_providers\\.(?:${input.providerKey}|"${input.providerKey}"|'${input.providerKey}')\\]\\s*(?:#.*)?$`)
  const secStart = restLines.findIndex(l => headerRe.test(l))
  if (secStart >= 0) {
    let secEnd = restLines.length
    for (let i = secStart + 1; i < restLines.length; i++) {
      if (/^\s*\[/.test(restLines[i])) {
        secEnd = i
        break
      }
    }
    const sectionBody = restLines.slice(secStart + 1, secEnd)
    // Trim trailing blank lines inside body before upserting
    while (sectionBody.length && sectionBody[sectionBody.length - 1].trim() === '') sectionBody.pop()
    upsertKey(sectionBody, 'name', input.providerName, true)
    upsertKey(sectionBody, 'base_url', input.baseUrl, true)
    upsertKey(sectionBody, 'wire_api', input.wireApi || 'responses', true)
    if (authMode === 'env_key') {
      upsertKey(sectionBody, 'env_key', input.envKey ?? null, true)
      upsertKey(sectionBody, 'requires_openai_auth', false, true)
    } else {
      upsertKey(sectionBody, 'env_key', input.envKey ? input.envKey : null, true)
      upsertKey(sectionBody, 'requires_openai_auth', true, true)
    }
    restLines.splice(secStart, secEnd - secStart, `[model_providers.${input.providerKey}]`, ...sectionBody, '')
  } else {
    const newSectionLines = [
      `[model_providers.${input.providerKey}]`,
      `name = ${escapeTomlString(input.providerName)}`,
      `base_url = ${escapeTomlString(input.baseUrl)}`,
      `wire_api = ${escapeTomlString(input.wireApi || 'responses')}`,
      ...(input.envKey ? [`env_key = ${escapeTomlString(input.envKey)}`] : []),
      `requires_openai_auth = ${authMode === 'env_key' ? 'false' : 'true'}`
    ]
    if (restLines.length && restLines[restLines.length - 1].trim() !== '') restLines.push('')
    restLines.push(...newSectionLines, '')
  }

  // Optional non-secret safe http_headers sub-table (replace or remove cleanly when input.headers is provided)
  if (input.headers !== undefined) {
    const headerEntries = Object.entries(input.headers).filter(([k, v]) => Boolean(k && v))
    const hdrRe = new RegExp(`^\\s*\\[model_providers\\.(?:${input.providerKey}|"${input.providerKey}"|'${input.providerKey}')\\.http_headers\\]\\s*(?:#.*)?$`)
    const hdrStart = restLines.findIndex(l => hdrRe.test(l))
    if (headerEntries.length) {
      const hdrLines = [
        `[model_providers.${input.providerKey}.http_headers]`,
        ...headerEntries.map(([k, v]) => `${escapeTomlString(k)} = ${escapeTomlString(v)}`)
      ]
      if (hdrStart >= 0) {
        let hdrEnd = restLines.length
        for (let i = hdrStart + 1; i < restLines.length; i++) {
          if (/^\s*\[/.test(restLines[i])) {
            hdrEnd = i
            break
          }
        }
        restLines.splice(hdrStart, hdrEnd - hdrStart, ...hdrLines, '')
      } else {
        if (restLines.length && restLines[restLines.length - 1].trim() !== '') restLines.push('')
        restLines.push(...hdrLines, '')
      }
    } else if (hdrStart >= 0) {
      let hdrEnd = restLines.length
      for (let i = hdrStart + 1; i < restLines.length; i++) {
        if (/^\s*\[/.test(restLines[i])) {
          hdrEnd = i
          break
        }
      }
      restLines.splice(hdrStart, hdrEnd - hdrStart)
    }
  }

  const nextConfigText = [...topLines.filter((l, i, arr) => !(l.trim() === '' && i === arr.length - 1)), '', ...restLines]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd() + '\n'

  atomicWriteFile(configPath, nextConfigText, 0o600)

  let authModified = false
  if (authMode === 'api_key' && typeof input.apiKey === 'string' && input.apiKey.trim()) {
    let authObj: Record<string, unknown> = {}
    if (previousAuthText) {
      try {
        const parsed = JSON.parse(previousAuthText)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) authObj = { ...parsed }
      } catch {}
    }
    authObj.OPENAI_API_KEY = input.apiKey.trim()
    atomicWriteFile(authPath, JSON.stringify(authObj, null, 2) + '\n', 0o600)
    authModified = true
  }

  return {
    configPath,
    authPath,
    previousConfigText,
    previousAuthText,
    authModified,
    digest: createHash('sha256').update(nextConfigText).digest('hex').slice(0, 16)
  }
}

export function rollbackCodexNativeConfig(
  codexHome: string,
  snapshot: { previousConfigText: string | null; previousAuthText: string | null; authModified?: boolean }
): { ok: boolean; error?: string } {
  const configPath = join(codexHome, 'config.toml')
  const authPath = join(codexHome, 'auth.json')
  try {
    if (snapshot.previousConfigText === null) {
      rmSync(configPath, { force: true })
      if (existsSync(configPath)) return { ok: false, error: '回滚删除新建的 config.toml 失败' }
    } else {
      atomicWriteFile(configPath, snapshot.previousConfigText, 0o600)
      if (readFileSync(configPath, 'utf8') !== snapshot.previousConfigText) {
        return { ok: false, error: '回滚后的 config.toml 内容校验不一致' }
      }
    }
    if (snapshot.authModified !== false) {
      if (snapshot.previousAuthText === null) {
        rmSync(authPath, { force: true })
        if (existsSync(authPath)) return { ok: false, error: '回滚删除新建的 auth.json 失败' }
      } else {
        atomicWriteFile(authPath, snapshot.previousAuthText, 0o600)
        if (readFileSync(authPath, 'utf8') !== snapshot.previousAuthText) {
          return { ok: false, error: '回滚后的 auth.json 内容校验不一致' }
        }
      }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

/**
 * Restores an ordered list of backed-up native files atomically and verifies exact disk readback.
 * Works identically for Codex (config.toml / auth.json), DSH (cordis.patch.yml / .credentials.yaml),
 * and Hermes (config.yaml / .env), including partial mid-write rollbacks and crash recovery.
 */
export function restoreBackedUpFiles(files: BackedUpNativeFile[]): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  for (const item of files) {
    try {
      if (!item.existed) {
        if (existsSync(item.targetPath)) {
          rmSync(item.targetPath, { force: true })
          if (existsSync(item.targetPath)) {
            errors.push(`回滚删除新建文件失败：${item.targetPath}`)
          }
        }
      } else {
        if (!item.backupPath || !existsSync(item.backupPath)) {
          errors.push(`缺少回滚备份文件：${item.targetPath}`)
          continue
        }
        const expected = readFileSync(item.backupPath, 'utf8')
        atomicWriteFile(item.targetPath, expected, 0o600)
        const actual = readFileSync(item.targetPath, 'utf8')
        if (actual !== expected) {
          errors.push(`回滚后文件校验不一致：${item.targetPath}`)
        }
      }
    } catch (error) {
      errors.push(`回滚文件 ${item.targetPath} 失败：${(error as Error).message}`)
    }
  }
  return { ok: errors.length === 0, errors }
}

function resolveDshProfileName(args: string[] = []): string {
  const at = args.indexOf('--profile')
  const selected = at >= 0 ? args[at + 1] : args.find(arg => typeof arg === 'string' && arg.startsWith('--profile='))?.slice(10) ?? args[0]
  return typeof selected === 'string' && /^[\w-]+$/.test(selected) ? selected : 'acp'
}

function stripDshTupleModel(model: string | null | undefined): { providerFromTuple: string | null; bareModel: string | null } {
  if (!model || typeof model !== 'string') return { providerFromTuple: null, bareModel: null }
  const trimmed = model.trim()
  if (!trimmed) return { providerFromTuple: null, bareModel: null }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return { providerFromTuple: parsed[0].trim() || null, bareModel: parsed[1].trim() || null }
      }
    } catch {}
  }
  return { providerFromTuple: null, bareModel: trimmed }
}

function mapDshApiProtocol(protocol?: string | null, wireApi?: string | null): 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai' {
  const raw = String(wireApi || protocol || '').trim().toLowerCase()
  if (raw === 'responses' || raw === 'openai-responses' || raw === 'openai_responses' || raw === 'codex_responses') {
    return 'openai-responses'
  }
  if (raw.includes('anthropic') || raw === 'messages') {
    return 'anthropic-messages'
  }
  if (raw.includes('google') || raw.includes('gemini')) {
    return 'google-generative-ai'
  }
  return 'openai-completions'
}

function inspectDshPatchFile(filePath: string): {
  model: string | null
  provider: string | null
  reasoningEffort: string | null
  providers: Record<string, DshNativeProviderSummary>
} {
  const providers: Record<string, DshNativeProviderSummary> = {}
  let model: string | null = null
  let provider: string | null = null
  let reasoningEffort: string | null = null
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = YAML.parse(raw)
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') continue
        const id = typeof entry.id === 'string' ? entry.id : ''
        const cfg = entry.config && typeof entry.config === 'object' ? entry.config : null
        if (!cfg) continue
        if (id === 'llm-pi-ai' && cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers)) {
          for (const [key, val] of Object.entries(cfg.providers as Record<string, any>)) {
            if (!val || typeof val !== 'object') continue
            const models = Array.isArray(val.models)
              ? val.models
                  .filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
                  .map((m: any) => ({ id: String(m.id).trim(), name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : String(m.id).trim() }))
              : []
            const parsedHeaders =
              val.headers && typeof val.headers === 'object' && !Array.isArray(val.headers)
                ? Object.fromEntries(
                    Object.entries(val.headers as Record<string, unknown>).filter(
                      ([hk, hv]) => typeof hk === 'string' && typeof hv === 'string'
                    ) as [string, string][]
                  )
                : undefined
            providers[key] = {
              key,
              displayName: typeof val.displayName === 'string' ? val.displayName : null,
              api: typeof val.api === 'string' ? val.api : null,
              baseURL: typeof val.baseURL === 'string' ? val.baseURL : null,
              apiKeyEnv: typeof val.apiKeyEnv === 'string' ? val.apiKeyEnv : null,
              reasoning: typeof val.reasoning === 'string' ? val.reasoning : null,
              ...(parsedHeaders && Object.keys(parsedHeaders).length ? { headers: parsedHeaders } : {}),
              models
            }
          }
        } else if (id === 'agent-default-model' || id === 'acp') {
          if (typeof cfg.provider === 'string' && cfg.provider.trim()) provider = cfg.provider.trim()
          if (typeof cfg.model === 'string' && cfg.model.trim()) model = cfg.model.trim()
          if (typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort.trim()) reasoningEffort = cfg.reasoningEffort.trim()
        }
      }
      return { model, provider, reasoningEffort, providers }
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as any
      model = typeof obj.model === 'string' ? obj.model : typeof obj.plugins?.model === 'string' ? obj.plugins.model : typeof obj.agent?.model === 'string' ? obj.agent.model : null
      provider = typeof obj.provider === 'string' ? obj.provider : typeof obj.agent?.provider === 'string' ? obj.agent.provider : null
    }
  } catch {}
  return { model, provider, reasoningEffort, providers }
}

export function readDshNativeConfig(dshHome: string, args: string[] = []): DshNativeConfigSummary {
  const at = args.indexOf('--profile')
  const selected = at >= 0 ? args[at + 1] : args.find(arg => typeof arg === 'string' && arg.startsWith('--profile='))?.slice(10) ?? args[0]
  const nativeProfile = typeof selected === 'string' && /^[\w-]+$/.test(selected) ? selected : null
  const cliPatchArgs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--patch' && typeof args[i + 1] === 'string') {
      cliPatchArgs.push(args[i + 1])
      i++
    } else if (typeof a === 'string' && a.startsWith('--patch=')) {
      cliPatchArgs.push(a.slice(8))
    }
  }
  const homePatchPath = existsSync(join(dshHome, 'cordis.patch.yml')) ? join(dshHome, 'cordis.patch.yml') : null
  const resolvedProfile = nativeProfile ?? 'acp'
  const profilePatchCandidate = join(dshHome, 'profiles', resolvedProfile, 'cordis.patch.yml')
  const profilePatchPath = existsSync(profilePatchCandidate) ? profilePatchCandidate : null
  const credentialsPath = join(dshHome, '.credentials.yaml')
  const hasCredentialsFile = existsSync(credentialsPath)
  const credentialRefKeys: string[] = []
  if (hasCredentialsFile) {
    try {
      const parsedCred = YAML.parse(readFileSync(credentialsPath, 'utf8'))
      if (parsedCred?.refs && typeof parsedCred.refs === 'object') {
        credentialRefKeys.push(...Object.keys(parsedCred.refs))
      }
    } catch {}
  }

  const overrides: DshNativeConfigSummary['overrides'] = []
  const providers: Record<string, DshNativeProviderSummary> = {}
  let defaultProvider: string | null = null
  let defaultModel: string | null = null
  let defaultReasoningEffort: string | null = null
  let effectiveModelHint: string | null = null
  const conflicts: string[] = []

  const mergeInfo = (source: string, path: string, info: ReturnType<typeof inspectDshPatchFile>) => {
    Object.assign(providers, info.providers)
    overrides.push({ source, path, model: info.model, provider: info.provider })
    if (info.provider) defaultProvider = info.provider
    if (info.model) {
      defaultModel = info.model
      effectiveModelHint = info.provider ? JSON.stringify([info.provider, info.model]) : info.model
    }
    if (info.reasoningEffort) defaultReasoningEffort = info.reasoningEffort
  }

  if (profilePatchPath) mergeInfo(`dsh_profile:${resolvedProfile}`, profilePatchPath, inspectDshPatchFile(profilePatchPath))
  if (homePatchPath) mergeInfo('dsh_home_patch', homePatchPath, inspectDshPatchFile(homePatchPath))
  for (const patchArg of cliPatchArgs) {
    const info = existsSync(patchArg)
      ? inspectDshPatchFile(patchArg)
      : { model: null, provider: null, reasoningEffort: null, providers: {} }
    mergeInfo('cli_patch_arg', patchArg, info)
    conflicts.push(`启动参数包含 --patch (${patchArg})，其原生配置优先级可能高于默认模型设置；毛球不会自动删除用户自定义补丁。`)
  }
  if (homePatchPath && profilePatchPath) {
    conflicts.push('同时存在 DSH_HOME/cordis.patch.yml 与 profile 补丁文件，请以工作话题实际回读的原生模型为准。')
  }

  return {
    homeDir: dshHome,
    nativeProfile: nativeProfile ?? (profilePatchPath ? resolvedProfile : null),
    profilePatchPath,
    homePatchPath,
    credentialsPath: hasCredentialsFile ? credentialsPath : null,
    hasCredentialsFile,
    credentialRefKeys,
    cliPatchArgs,
    defaultProvider,
    defaultModel,
    defaultReasoningEffort,
    providers,
    overrides,
    effectiveModelHint,
    conflicts,
    error: null
  }
}

export function getDshMutationTargets(dshHome: string, args: string[] = [], authMode: 'native' | 'api_key' | 'env_key'): {
  profileName: string
  patchPath: string
  credentialsPath: string
  willTouchCredentials: boolean
} {
  const profileName = resolveDshProfileName(args)
  return {
    profileName,
    patchPath: join(dshHome, 'profiles', profileName, 'cordis.patch.yml'),
    credentialsPath: join(dshHome, '.credentials.yaml'),
    willTouchCredentials: authMode === 'api_key'
  }
}

/**
 * Surgically upserts a DSH custom provider into `$DSH_HOME/profiles/<profile>/cordis.patch.yml`
 * (`llm-pi-ai`, `agent-default-model`, `acp` Cordis patch entries) and optionally updates
 * `$DSH_HOME/.credentials.yaml` `refs` for `api_key` mode while preserving ALL existing providers,
 * Cordis entries, and DeepSeek account grants.
 */
export function applyDshNativeProviderConfig(
  dshHome: string,
  input: {
    args?: string[]
    providerKey: string
    providerName: string
    authMode: 'native' | 'api_key' | 'env_key'
    protocol?: string | null
    wireApi?: string | null
    baseUrl?: string | null
    envKey?: string | null
    apiKey?: string | null
    headers?: Record<string, string>
    models?: Array<{ id: string; label?: string; disabled?: boolean }>
    model?: string | null
    reasoningEffort?: string | null
  }
): {
  patchPath: string
  credentialsPath: string
  credentialsModified: boolean
  effectiveEnvKey: string | null
  digest: string
} {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.providerKey)) {
    throw Error('DSH 供应商键名须为字母、数字、下划线或连字符')
  }
  const { patchPath, credentialsPath } = getDshMutationTargets(dshHome, input.args ?? [], input.authMode)
  let entries: any[] = []
  if (existsSync(patchPath)) {
    const raw = readFileSync(patchPath, 'utf8')
    if (raw.trim()) {
      const parsed = YAML.parse(raw)
      if (!Array.isArray(parsed)) {
        throw Error(`DSH 配置文件 ${patchPath} 不是有效的 Cordis patch 列表，已拒绝覆盖`)
      }
      entries = parsed
    }
  }

  let effectiveEnvKey: string | null = input.envKey?.trim() || null
  let credentialsModified = false
  const { providerFromTuple, bareModel } = stripDshTupleModel(input.model)
  const targetDefaultProvider = input.authMode === 'native' ? (providerFromTuple || null) : input.providerKey

  if (input.authMode === 'api_key' || input.authMode === 'env_key') {
    if (!input.baseUrl) throw Error('自定义 DSH 供应商缺少 Base URL')
    if (input.authMode === 'api_key' && !effectiveEnvKey) {
      effectiveEnvKey = `${input.providerKey.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
    }
    if (input.authMode === 'env_key' && !effectiveEnvKey) {
      throw Error('DSH env_key 模式供应商缺少环境变量名（envKeyName）')
    }

    let llmEntry = entries.find(e => e && typeof e === 'object' && e.id === 'llm-pi-ai')
    if (!llmEntry) {
      llmEntry = { id: 'llm-pi-ai', config: { providers: {} } }
      entries.push(llmEntry)
    }
    if (!llmEntry.config || typeof llmEntry.config !== 'object') llmEntry.config = {}
    if (!llmEntry.config.providers || typeof llmEntry.config.providers !== 'object' || Array.isArray(llmEntry.config.providers)) {
      llmEntry.config.providers = {}
    }

    const prevProv =
      llmEntry.config.providers[input.providerKey] && typeof llmEntry.config.providers[input.providerKey] === 'object'
        ? { ...llmEntry.config.providers[input.providerKey] }
        : {}

    const modelListMap = new Map<string, Record<string, unknown>>()
    if (Array.isArray(prevProv.models)) {
      for (const m of prevProv.models) {
        if (m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim()) {
          modelListMap.set(m.id.trim(), { ...m })
        }
      }
    }
    for (const m of input.models ?? []) {
      if (m.disabled) continue
      const { bareModel: bm } = stripDshTupleModel(m.id)
      if (!bm) continue
      const prevM = modelListMap.get(bm) ?? {}
      modelListMap.set(bm, { ...prevM, id: bm, name: m.label || prevM.name || bm })
    }
    if (bareModel) {
      const prevM = modelListMap.get(bareModel) ?? {}
      modelListMap.set(bareModel, { ...prevM, id: bareModel, name: prevM.name || bareModel })
    }

    const nextProv: Record<string, unknown> = {
      ...prevProv,
      displayName: input.providerName,
      apiKeyEnv: effectiveEnvKey,
      api: mapDshApiProtocol(input.protocol, input.wireApi),
      baseURL: input.baseUrl,
      models: [...modelListMap.values()]
    }
    if (input.reasoningEffort) {
      nextProv.reasoning = input.reasoningEffort
    }
    if (input.headers !== undefined) {
      if (Object.keys(input.headers).length) {
        nextProv.headers = { ...input.headers }
      } else {
        delete nextProv.headers
      }
    }
    llmEntry.config.providers[input.providerKey] = nextProv
  }

  // Upsert default provider/model for both `agent-default-model` and `acp` if a target provider+model is known
  if (targetDefaultProvider && bareModel) {
    const upsertPatch = (id: string, cfg: Record<string, unknown>) => {
      const existing = entries.find(e => e && typeof e === 'object' && e.id === id)
      if (existing) {
        existing.config = { ...(existing.config && typeof existing.config === 'object' ? existing.config : {}), ...cfg }
      } else {
        entries.push({ id, config: cfg })
      }
    }
    upsertPatch('agent-default-model', {
      provider: targetDefaultProvider,
      model: bareModel,
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {})
    })
    upsertPatch('acp', { provider: targetDefaultProvider, model: bareModel })
  }

  const nextYaml = YAML.stringify(entries)
  atomicWriteFile(patchPath, nextYaml, 0o600)

  if (input.authMode === 'api_key' && effectiveEnvKey && typeof input.apiKey === 'string' && input.apiKey.trim()) {
    let credObj: Record<string, any> = { version: 1, refs: {}, records: {} }
    if (existsSync(credentialsPath)) {
      try {
        const parsed = YAML.parse(readFileSync(credentialsPath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          credObj = { version: parsed.version ?? 1, ...parsed, refs: { ...(parsed.refs ?? {}) } }
        }
      } catch {}
    }
    credObj.refs[effectiveEnvKey] = input.apiKey.trim()
    atomicWriteFile(credentialsPath, YAML.stringify(credObj), 0o600)
    credentialsModified = true
  }

  return {
    patchPath,
    credentialsPath,
    credentialsModified,
    effectiveEnvKey,
    digest: createHash('sha256').update(nextYaml).digest('hex').slice(0, 16)
  }
}

function mapHermesApiMode(protocol?: string | null, wireApi?: string | null): 'chat_completions' | 'codex_responses' | 'anthropic_messages' {
  const raw = String(wireApi || protocol || '').trim().toLowerCase()
  if (raw === 'responses' || raw === 'openai-responses' || raw === 'openai_responses' || raw === 'codex_responses') {
    return 'codex_responses'
  }
  if (raw.includes('anthropic') || raw === 'messages') {
    return 'anthropic_messages'
  }
  return 'chat_completions'
}

export function readHermesNativeConfig(hermesHome: string): HermesNativeConfigSummary {
  const candidates = [join(hermesHome, 'config.yaml'), join(hermesHome, 'config.yml'), join(hermesHome, 'settings.json')]
  const configPath = candidates.find(p => existsSync(p)) ?? null
  const hasEnvFile = existsSync(join(hermesHome, '.env'))
  let defaultProvider: string | null = null
  let defaultModel: string | null = null
  let defaultReasoningEffort: string | null = null
  const providers: Record<string, HermesNativeProviderSummary> = {}
  let error: string | null = null

  if (configPath) {
    try {
      const raw = readFileSync(configPath, 'utf8')
      const parsed = configPath.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw)
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, any>
        if (typeof obj.model === 'string') defaultModel = obj.model
        else if (obj.model && typeof obj.model === 'object') {
          if (typeof obj.model.default === 'string') defaultModel = obj.model.default
          else if (typeof obj.model.model === 'string') defaultModel = obj.model.model
          if (typeof obj.model.provider === 'string') defaultProvider = obj.model.provider
          if (typeof obj.model.reasoning_effort === 'string') defaultReasoningEffort = obj.model.reasoning_effort
        }
        if (!defaultProvider && typeof obj.provider === 'string') defaultProvider = obj.provider
        if (obj.providers && typeof obj.providers === 'object' && !Array.isArray(obj.providers)) {
          for (const [key, entry] of Object.entries(obj.providers as Record<string, any>)) {
            if (!entry || typeof entry !== 'object') continue
            const modelIds: string[] = []
            if (Array.isArray(entry.models)) {
              for (const m of entry.models) {
                if (typeof m === 'string' && m.trim()) modelIds.push(m.trim())
                else if (m && typeof m === 'object' && typeof m.id === 'string') modelIds.push(m.id.trim())
              }
            } else if (entry.models && typeof entry.models === 'object') {
              for (const mk of Object.keys(entry.models)) {
                if (!mk.startsWith('__')) modelIds.push(mk)
              }
            }
            const parsedExtraHeaders =
              entry.extra_headers && typeof entry.extra_headers === 'object' && !Array.isArray(entry.extra_headers)
                ? Object.fromEntries(
                    Object.entries(entry.extra_headers as Record<string, unknown>).filter(
                      ([hk, hv]) => typeof hk === 'string' && typeof hv === 'string'
                    ) as [string, string][]
                  )
                : undefined
            providers[key] = {
              key,
              name: typeof entry.name === 'string' ? entry.name : key,
              baseUrl: typeof entry.base_url === 'string' ? entry.base_url : typeof entry.api === 'string' ? entry.api : typeof entry.url === 'string' ? entry.url : null,
              apiMode: typeof entry.api_mode === 'string' ? entry.api_mode : typeof entry.transport === 'string' ? entry.transport : null,
              keyEnv: typeof entry.key_env === 'string' ? entry.key_env : typeof entry.api_key_env === 'string' ? entry.api_key_env : null,
              defaultModel: typeof entry.default_model === 'string' ? entry.default_model : typeof entry.model === 'string' ? entry.model : null,
              ...(parsedExtraHeaders && Object.keys(parsedExtraHeaders).length ? { extraHeaders: parsedExtraHeaders } : {}),
              models: modelIds
            }
          }
        }
      }
    } catch (e) {
      error = '读取 Hermes 本地配置失败：' + (e as Error).message
    }
  }

  return {
    homeDir: hermesHome,
    configPath,
    exists: Boolean(configPath),
    hasEnvFile,
    defaultProvider,
    defaultModel,
    defaultReasoningEffort,
    providers,
    reasoningSupported: Boolean(defaultReasoningEffort),
    limitations: ['Hermes 通过 ACP 协议接入，自定义供应商写入 config.yaml 与 .env 并局部重载生效；单轮推理强度仅在原生 ACP 声明对应配置项时实时下发。'],
    error
  }
}

export function getHermesMutationTargets(hermesHome: string, authMode: 'native' | 'api_key' | 'env_key'): {
  configPath: string
  envPath: string
  willTouchEnv: boolean
} {
  const existing = [join(hermesHome, 'config.yaml'), join(hermesHome, 'config.yml')].find(p => existsSync(p))
  return {
    configPath: existing ?? join(hermesHome, 'config.yaml'),
    envPath: join(hermesHome, '.env'),
    willTouchEnv: authMode === 'api_key'
  }
}

function upsertEnvFileKey(envPath: string, key: string, value: string): void {
  if (!/^[A-Z_][A-Z0-9_]{1,63}$/.test(key)) throw Error(`无效的环境变量名：${key}`)
  if (/[\r\n\0]/.test(value)) throw Error('环境变量值包含非法换行符')
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
  const lines = existing ? existing.replace(/^\uFEFF/, '').split(/\r?\n/) : []
  const escapedVal = /[\s#'"]/.test(value) ? JSON.stringify(value) : value
  const nextLine = `${key}=${escapedVal}`
  const idx = lines.findIndex(line => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line))
  if (idx >= 0) lines[idx] = nextLine
  else lines.push(nextLine)
  const out = lines.filter((l, i, arr) => !(i === arr.length - 1 && l === '')).join('\n') + '\n'
  atomicWriteFile(envPath, out, 0o600)
}

/**
 * Surgically updates `$HERMES_HOME/config.yaml` (`providers.<key>` + `model:` section) using
 * `YAML.parseDocument` to preserve comments and all unrelated Hermes settings, and upserts the
 * provider API key into `$HERMES_HOME/.env` when `authMode === 'api_key'`.
 */
export function applyHermesNativeProviderConfig(
  hermesHome: string,
  input: {
    providerKey: string
    providerName: string
    authMode: 'native' | 'api_key' | 'env_key'
    protocol?: string | null
    wireApi?: string | null
    baseUrl?: string | null
    envKey?: string | null
    apiKey?: string | null
    headers?: Record<string, string>
    models?: Array<{ id: string; label?: string; disabled?: boolean }>
    model?: string | null
    reasoningEffort?: string | null
  }
): {
  configPath: string
  envPath: string
  envModified: boolean
  effectiveEnvKey: string | null
  digest: string
} {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.providerKey)) {
    throw Error('Hermes 供应商键名须为字母、数字、下划线或连字符')
  }
  const { configPath, envPath } = getHermesMutationTargets(hermesHome, input.authMode)
  const raw = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const doc = raw.trim() ? YAML.parseDocument(raw) : new YAML.Document({})
  if (doc.errors.length) {
    throw Error(`解析 Hermes 配置文件 ${configPath} 失败：${doc.errors[0].message}`)
  }
  if (!doc.contents || typeof (doc.contents as any).set !== 'function') {
    doc.contents = doc.createNode({})
  }

  let effectiveEnvKey: string | null = input.envKey?.trim() || null
  let envModified = false
  const stripHermesPrefix = (rawModel: string | null | undefined): string | null => {
    if (!rawModel || typeof rawModel !== 'string') return null
    const t = rawModel.trim()
    if (!t) return null
    const customPrefix = `custom:${input.providerKey}:`
    if (t.toLowerCase().startsWith(customPrefix.toLowerCase())) return t.slice(customPrefix.length)
    const directPrefix = `${input.providerKey}:`
    if (t.toLowerCase().startsWith(directPrefix.toLowerCase())) return t.slice(directPrefix.length)
    return t
  }
  const bareModel = stripHermesPrefix(input.model)

  if (input.authMode === 'api_key' || input.authMode === 'env_key') {
    if (!input.baseUrl) throw Error('自定义 Hermes 供应商缺少 Base URL')
    if (input.authMode === 'api_key' && !effectiveEnvKey) {
      effectiveEnvKey = `HERMES_${input.providerKey.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
    }
    if (input.authMode === 'env_key' && !effectiveEnvKey) {
      throw Error('Hermes env_key 模式供应商缺少环境变量名（envKeyName）')
    }
    const apiMode = mapHermesApiMode(input.protocol, input.wireApi)
    const existingProviders = doc.get('providers', true) as any
    if (!existingProviders || typeof existingProviders.set !== 'function') {
      doc.set('providers', doc.createNode({}))
    }
    const existingEntry = doc.getIn(['providers', input.providerKey], true) as any
    const prevObj = existingEntry && typeof existingEntry.toJSON === 'function' ? existingEntry.toJSON() : {}
    const modelsMap: Record<string, unknown> =
      prevObj?.models && typeof prevObj.models === 'object' && !Array.isArray(prevObj.models) ? { ...prevObj.models } : {}
    for (const m of input.models ?? []) {
      if (m.disabled) continue
      const bm = stripHermesPrefix(m.id)
      if (bm && !(bm in modelsMap)) modelsMap[bm] = {}
    }
    if (bareModel && !(bareModel in modelsMap)) modelsMap[bareModel] = {}

    const nextEntry: Record<string, unknown> = {
      ...(prevObj && typeof prevObj === 'object' ? prevObj : {}),
      name: input.providerName,
      base_url: input.baseUrl,
      api_mode: apiMode,
      key_env: effectiveEnvKey,
      ...(bareModel ? { default_model: bareModel } : {}),
      ...(Object.keys(modelsMap).length ? { models: modelsMap } : {})
    }
    delete nextEntry.api_key // Prefer key_env + .env so raw API keys stay out of config.yaml
    if (input.headers !== undefined) {
      if (Object.keys(input.headers).length) {
        nextEntry.extra_headers = { ...input.headers }
      } else {
        delete nextEntry.extra_headers
      }
    }
    doc.setIn(['providers', input.providerKey], doc.createNode(nextEntry))

    const existingModel = doc.get('model', true) as any
    const prevModelObj =
      existingModel && typeof existingModel.toJSON === 'function' && typeof existingModel.toJSON() === 'object' && existingModel.toJSON() !== null
        ? existingModel.toJSON()
        : {}
    const nextModelObj: Record<string, unknown> = {
      ...prevModelObj,
      provider: input.providerKey,
      base_url: input.baseUrl,
      api_mode: apiMode,
      key_env: effectiveEnvKey,
      ...(bareModel ? { default: bareModel } : {}),
      ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {})
    }
    doc.set('model', doc.createNode(nextModelObj))
  } else if (bareModel || input.reasoningEffort) {
    // Native mode: only update model.default / model.reasoning_effort without disturbing existing provider
    const existingModel = doc.get('model', true) as any
    const prevModelObj =
      existingModel && typeof existingModel.toJSON === 'function' && typeof existingModel.toJSON() === 'object' && existingModel.toJSON() !== null
        ? existingModel.toJSON()
        : {}
    doc.set(
      'model',
      doc.createNode({
        ...prevModelObj,
        ...(bareModel ? { default: bareModel } : {}),
        ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {})
      })
    )
  }

  const nextYaml = doc.toString()
  atomicWriteFile(configPath, nextYaml, 0o600)

  if (input.authMode === 'api_key' && effectiveEnvKey && typeof input.apiKey === 'string' && input.apiKey.trim()) {
    upsertEnvFileKey(envPath, effectiveEnvKey, input.apiKey.trim())
    envModified = true
  }

  return {
    configPath,
    envPath,
    envModified,
    effectiveEnvKey,
    digest: createHash('sha256').update(nextYaml).digest('hex').slice(0, 16)
  }
}

/**
 * Surgically inserts or updates a sanitized MCP server entry into Codex `config.toml`
 * (`[mcp_servers.<name>]`) without touching provider settings or other sections.
 */
export function upsertCodexMcpServer(
  codexHome: string,
  serverKey: string,
  spec: { command?: string; args?: string[]; url?: string }
): { configPath: string } {
  const safeKey = serverKey.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64)
  if (!safeKey) throw Error('MCP 服务名称无效')
  if (!spec.command && !spec.url) throw Error('MCP 配置缺少 command 或 url')
  const configPath = join(codexHome, 'config.toml')
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const lines = existing ? existing.replace(/^\uFEFF/, '').split(/\r?\n/) : []
  const headerRe = new RegExp(`^\\s*\\[mcp_servers\\.(?:${safeKey}|"${safeKey}"|'${safeKey}')\\]\\s*(?:#.*)?$`)
  const secLines = [`[mcp_servers.${safeKey}]`]
  if (spec.command) secLines.push(`command = ${escapeTomlString(spec.command)}`)
  if (Array.isArray(spec.args) && spec.args.length) {
    secLines.push(`args = [${spec.args.map(a => escapeTomlString(String(a))).join(', ')}]`)
  }
  if (spec.url) secLines.push(`url = ${escapeTomlString(spec.url)}`)
  const start = lines.findIndex(l => headerRe.test(l))
  if (start >= 0) {
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) {
        end = i
        break
      }
    }
    lines.splice(start, end - start, ...secLines, '')
  } else {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('')
    lines.push(...secLines, '')
  }
  atomicWriteFile(configPath, lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n', 0o600)
  return { configPath }
}

/**
 * Surgically inserts or updates a sanitized MCP server entry into Hermes `config.yaml`
 * (`mcp_servers.<name>`) while preserving comments and other settings.
 */
export function upsertHermesMcpServer(
  hermesHome: string,
  serverKey: string,
  spec: { command?: string; args?: string[]; url?: string }
): { configPath: string } {
  const safeKey = serverKey.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64)
  if (!safeKey) throw Error('MCP 服务名称无效')
  if (!spec.command && !spec.url) throw Error('MCP 配置缺少 command 或 url')
  const { configPath } = getHermesMutationTargets(hermesHome, 'native')
  const raw = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const doc = raw.trim() ? YAML.parseDocument(raw) : new YAML.Document({})
  if (!doc.contents || typeof (doc.contents as any).set !== 'function') doc.contents = doc.createNode({})
  if (!doc.get('mcp_servers', true)) doc.set('mcp_servers', doc.createNode({}))
  const entry: Record<string, unknown> = {}
  if (spec.command) entry.command = spec.command
  if (Array.isArray(spec.args) && spec.args.length) entry.args = spec.args.map(String)
  if (spec.url) entry.url = spec.url
  doc.setIn(['mcp_servers', safeKey], doc.createNode(entry))
  atomicWriteFile(configPath, doc.toString(), 0o600)
  return { configPath }
}

export function readAntigravityNativeConfig(antigravityHome: string): AntigravityNativeConfigSummary {
  const configPath = join(antigravityHome, 'settings.json')
  const base: AntigravityNativeConfigSummary = {
    homeDir: antigravityHome,
    configPath,
    exists: false,
    modelProvider: null,
    defaultModel: null,
    defaultReasoningEffort: null,
    error: null
  }
  if (!existsSync(configPath)) return base
  try {
    const stat = statSync(configPath)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      base.error = 'Antigravity settings.json 超过读取限制或不是普通文件'
      return base
    }
    const raw = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''))
    base.exists = true
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if (typeof raw.modelProvider === 'string' && raw.modelProvider.trim()) base.modelProvider = raw.modelProvider.trim()
      if (typeof raw.model === 'string' && raw.model.trim()) base.defaultModel = raw.model.trim()
      const effort = raw.thinkingLevel ?? raw.thoughtLevel ?? raw.reasoningEffort
      if (typeof effort === 'string' && effort.trim()) base.defaultReasoningEffort = effort.trim()
    }
    return base
  } catch (error) {
    base.exists = true
    base.error = '读取 Antigravity settings.json 失败：' + (error instanceof Error ? error.message : String(error))
    return base
  }
}
