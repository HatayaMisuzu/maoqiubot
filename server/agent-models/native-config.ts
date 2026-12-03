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

export type DshNativeConfigSummary = {
  homeDir: string
  nativeProfile: string | null
  profilePatchPath: string | null
  homePatchPath: string | null
  cliPatchArgs: string[]
  overrides: Array<{ source: string; path?: string; model?: string | null; provider?: string | null }>
  effectiveModelHint: string | null
  conflicts: string[]
  error: string | null
}

export type HermesNativeConfigSummary = {
  homeDir: string
  configPath: string | null
  exists: boolean
  hasEnvFile: boolean
  defaultProvider: string | null
  defaultModel: string | null
  reasoningSupported: false
  limitations: string[]
  error: string | null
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
      const provMatch = currentSection.match(/^model_providers\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')$/)
      if (provMatch) {
        const key = provMatch[1].replace(/^["']|["']$/g, '')
        if (!providers[key]) {
          providers[key] = { key, name: null, baseUrl: null, wireApi: null, envKey: null, requiresOpenaiAuth: null }
        }
      }
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!kv) continue
    const k = kv[1]
    const v = kv[2]

    if (!currentSection) {
      if (k === 'model_provider') modelProvider = unquoteTomlValue(v)
      else if (k === 'model') model = unquoteTomlValue(v)
      else if (k === 'model_reasoning_effort') reasoningEffort = unquoteTomlValue(v)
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

  // Optional non-secret safe http_headers sub-table
  const headerEntries = Object.entries(input.headers ?? {}).filter(([k, v]) => Boolean(k && v))
  if (headerEntries.length) {
    const hdrRe = new RegExp(`^\\s*\\[model_providers\\.(?:${input.providerKey}|"${input.providerKey}"|'${input.providerKey}')\\.http_headers\\]\\s*(?:#.*)?$`)
    const hdrStart = restLines.findIndex(l => hdrRe.test(l))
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

function inspectDshPatchFile(filePath: string): { model: string | null; provider: string | null } {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = YAML.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { model: null, provider: null }
    const model =
      typeof (parsed as any).model === 'string'
        ? (parsed as any).model
        : typeof (parsed as any).plugins?.model === 'string'
          ? (parsed as any).plugins.model
          : typeof (parsed as any).agent?.model === 'string'
            ? (parsed as any).agent.model
            : null
    const provider =
      typeof (parsed as any).provider === 'string'
        ? (parsed as any).provider
        : typeof (parsed as any).agent?.provider === 'string'
          ? (parsed as any).agent.provider
          : null
    return { model, provider }
  } catch {
    return { model: null, provider: null }
  }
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
  const profilePatchPath =
    nativeProfile && existsSync(join(dshHome, 'profiles', nativeProfile, 'cordis.patch.yml'))
      ? join(dshHome, 'profiles', nativeProfile, 'cordis.patch.yml')
      : null

  const overrides: DshNativeConfigSummary['overrides'] = []
  let effectiveModelHint: string | null = null
  const conflicts: string[] = []

  if (homePatchPath) {
    const info = inspectDshPatchFile(homePatchPath)
    overrides.push({ source: 'dsh_home_patch', path: homePatchPath, ...info })
    if (info.model) effectiveModelHint = info.model
  }
  if (profilePatchPath) {
    const info = inspectDshPatchFile(profilePatchPath)
    overrides.push({ source: `dsh_profile:${nativeProfile}`, path: profilePatchPath, ...info })
    if (info.model) effectiveModelHint = info.model
  }
  for (const patchArg of cliPatchArgs) {
    const info = existsSync(patchArg) ? inspectDshPatchFile(patchArg) : { model: null, provider: null }
    overrides.push({ source: 'cli_patch_arg', path: patchArg, ...info })
    if (info.model) effectiveModelHint = info.model
    conflicts.push(`启动参数包含 --patch (${patchArg})，其原生配置优先级可能高于默认模型设置；毛球不会自动删除用户自定义补丁。`)
  }
  if (homePatchPath && profilePatchPath) {
    conflicts.push('同时存在 DSH_HOME/cordis.patch.yml 与 profile 补丁文件，请以工作话题实际回读的原生模型为准。')
  }

  return {
    homeDir: dshHome,
    nativeProfile,
    profilePatchPath,
    homePatchPath,
    cliPatchArgs,
    overrides,
    effectiveModelHint,
    conflicts,
    error: null
  }
}

export function readHermesNativeConfig(hermesHome: string): HermesNativeConfigSummary {
  const candidates = [join(hermesHome, 'config.yaml'), join(hermesHome, 'config.yml'), join(hermesHome, 'settings.json')]
  const configPath = candidates.find(p => existsSync(p)) ?? null
  const hasEnvFile = existsSync(join(hermesHome, '.env'))
  let defaultProvider: string | null = null
  let defaultModel: string | null = null
  let error: string | null = null

  if (configPath) {
    try {
      const raw = readFileSync(configPath, 'utf8')
      const parsed = configPath.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw)
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, any>
        if (typeof obj.model === 'string') defaultModel = obj.model
        else if (typeof obj.model?.default === 'string') defaultModel = obj.model.default
        if (typeof obj.provider === 'string') defaultProvider = obj.provider
        else if (typeof obj.model?.provider === 'string') defaultProvider = obj.model.provider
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
    reasoningSupported: false,
    limitations: ['Hermes 通过 ACP 协议接入，模型切换以原生 ACP 会话返回的模型目录与确认回执为准；原生 ACP 未暴露独立推理强度配置项时不支持强行透传。'],
    error
  }
}
