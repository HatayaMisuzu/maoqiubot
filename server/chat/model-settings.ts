import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fail, id, now, required } from '../db/primitives.ts'
import { protectLocalSecret, secretProtectionMode, unprotectLocalSecret, type StoredSecret } from '../db/secret-protection.ts'
import {
  MODEL_PROVIDER_PRESETS,
  modelConfigFingerprint,
  VISION_PROBE_VERSION,
  modelProtocols,
  validateAuthConfig,
  validateCacheConfig,
  validateCompatConfig,
  validateExtraBody,
  validateOmitBodyFields,
  validatePlainHeaders,
  validateReasoningConfig,
  validateSamplingConfig,
  validateSecretHeaderEnvs,
  validateSecretHeadersInput,
  type ModelAuthConfig,
  type ModelCacheConfig,
  type ModelCompatConfig,
  type ModelProbeEvidence,
  type ModelProtocol,
  type ModelReasoningConfig,
  type ModelSamplingConfig
} from './model-compat.ts'

export { MODEL_PROVIDER_PRESETS, modelConfigFingerprint }
export type {
  ModelAuthConfig,
  ModelCacheConfig,
  ModelCompatConfig,
  ModelProbeEvidence,
  ModelProtocol,
  ModelReasoningConfig,
  ModelSamplingConfig
}
export const protocols = modelProtocols
const defaultPaths: Record<ModelProtocol, string> = {
  'openai-compatible': '/chat/completions',
  'openai-responses': '/responses',
  anthropic: '/messages',
  gemini: '/models/{model}'
}
export type ModelConfig = {
  id: string
  name: string
  providerPreset?: string
  protocol: ModelProtocol
  baseUrl: string
  model: string
  chatPath: string
  modelsPath: string
  auth?: ModelAuthConfig
  headers: Record<string, string>
  secretHeaderNames?: string[]
  secretHeaderEnvs?: Record<string, string>
  keyEnv?: string
  inputChars: number
  contextWindow?: number
  outputTokens: number
  timeoutMs: number
  connectTimeoutMs?: number
  streamIdleTimeoutMs?: number
  outputLimitField?: 'max_completion_tokens' | 'max_tokens'
  structured: boolean
  tools: boolean
  vision: boolean
  stream: boolean
  disabled?: boolean
  allowLanHttp?: boolean
  temperature?: number
  sampling?: ModelSamplingConfig
  reasoning?: ModelReasoningConfig
  compat?: ModelCompatConfig
  cache?: ModelCacheConfig
  extraBody?: Record<string, unknown>
  omitBodyFields?: string[]
  probeResults?: Record<string, ModelProbeEvidence>
  shareProject: boolean
  sharePersonal: boolean
  shareAttachments: boolean
}
type Settings = { activeId: string; models: ModelConfig[] }
type StoredModelKey = Partial<StoredSecret> & {
  baseUrl: string
  protocol: ModelProtocol
  authTarget?: string
  secretHeaders?: Record<string, StoredSecret>
  updatedAt?: string
}
type SavedKey = string | StoredModelKey
const localCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; value: unknown }>()
export function readLocal<T>(dir: string, name: string, fallback: T): T {
  const path = resolve(dir, name)
  try {
    const { mtimeMs, ctimeMs, size } = statSync(path)
    const cached = localCache.get(path)
    if (cached && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && cached.size === size)
      return structuredClone(cached.value) as T
    const value = JSON.parse(readFileSync(path, 'utf8')) as T
    localCache.delete(path)
    if (localCache.size >= 128) localCache.delete(localCache.keys().next().value!)
    localCache.set(path, { mtimeMs, ctimeMs, size, value })
    return structuredClone(value)
  } catch (e) {
    localCache.delete(path)
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('本机主聊配置无法读取')
    return fallback
  }
}
export function writeLocal(dir: string, name: string, data: unknown) {
  const path = resolve(dir, name),
    temp = join(dir, '.chat-' + id())
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
    localCache.delete(path)
  } finally {
    rmSync(temp, { force: true })
  }
}
const configFile = 'chat-models.json',
  keyFile = 'chat-model-keys.json'
const settings = (dir: string) => readLocal<Settings>(dir, configFile, { activeId: 'codex', models: [] })
const keys = (dir: string) => readLocal<Record<string, SavedKey>>(dir, keyFile, {})
const authTargetKey = (model: Pick<ModelConfig, 'baseUrl' | 'protocol' | 'auth'>) =>
  JSON.stringify([model.baseUrl, model.protocol, model.auth ?? null])
function matchesKeyTarget(saved: StoredModelKey | undefined, model: Pick<ModelConfig, 'baseUrl' | 'protocol' | 'auth'>) {
  if (!saved || saved.baseUrl !== model.baseUrl || saved.protocol !== model.protocol) return false
  if (saved.authTarget !== undefined) return saved.authTarget === authTargetKey(model)
  return !model.auth || model.auth.mode === 'protocol-default'
}
function credential(dir: string, saved: SavedKey | undefined, model: ModelConfig) {
  if (typeof saved === 'string') return saved
  if (!matchesKeyTarget(saved, model)) return undefined
  if (!saved?.value && !saved?.ciphertext) return undefined
  return unprotectLocalSecret(dir, saved as StoredSecret) ?? undefined
}
function savedSecretHeaders(
  dir: string,
  saved: SavedKey | undefined,
  model: ModelConfig
): { headers: Record<string, string>; unreadable: boolean } {
  if (!saved || typeof saved === 'string' || !matchesKeyTarget(saved, model) || !saved.secretHeaders) {
    return { headers: {}, unreadable: false }
  }
  const headers: Record<string, string> = {}
  let unreadable = false
  for (const [name, entry] of Object.entries(saved.secretHeaders)) {
    const plain = unprotectLocalSecret(dir, entry)
    if (plain) headers[name] = plain
    else if (entry?.ciphertext) unreadable = true
  }
  return { headers, unreadable }
}
function saveKeyEntry(
  dir: string,
  value: string | undefined,
  model: Pick<ModelConfig, 'baseUrl' | 'protocol' | 'auth'>,
  secretHeaders?: Record<string, StoredSecret>
): StoredModelKey | undefined {
  const hasSecrets = Boolean(secretHeaders && Object.keys(secretHeaders).length)
  if (!value && !hasSecrets) return undefined
  return {
    ...(value ? protectLocalSecret(dir, value) : {}),
    baseUrl: model.baseUrl,
    protocol: model.protocol,
    authTarget: authTargetKey(model),
    ...(hasSecrets ? { secretHeaders } : {}),
    updatedAt: now()
  }
}
function needsSecretUpgrade(entry: StoredSecret | undefined) {
  return Boolean(entry && (!entry.protected || entry.protected === 'local_file_0600') && typeof entry.value === 'string')
}
export function migratePlaintextChatModelKeys(dir: string) {
  const privateKeys = keys(dir)
  if (
    !Object.values(privateKeys).some(
      entry =>
        typeof entry === 'string' ||
        (entry &&
          (needsSecretUpgrade(entry as StoredSecret) ||
            Object.values(entry.secretHeaders ?? {}).some(secret => needsSecretUpgrade(secret))))
    )
  )
    return
  if (secretProtectionMode(dir) === 'local_file_0600') return
  const models = settings(dir).models
  let upgraded = false
  for (const [key, entry] of Object.entries(privateKeys)) {
    if (!entry) continue
    const model = typeof entry === 'string' ? models.find(model => model.id === key) : entry
    if (!model) continue
    const value = typeof entry === 'string' ? entry : needsSecretUpgrade(entry as StoredSecret) ? entry.value : undefined
    let nextEntry: StoredModelKey | undefined = typeof entry === 'string' ? undefined : { ...entry }
    if (value) {
      try {
        const encrypted = protectLocalSecret(dir, value)
        if (encrypted.ciphertext) {
          nextEntry = {
            ...(nextEntry ?? {}),
            ...encrypted,
            baseUrl: model.baseUrl,
            protocol: model.protocol,
            authTarget: typeof entry === 'string' ? authTargetKey(model) : entry.authTarget,
            updatedAt: now()
          }
          delete nextEntry.value
          upgraded = true
        }
      } catch {
        // Keep the original key and keep trying other entries.
      }
    }
    if (typeof entry !== 'string' && entry.secretHeaders) {
      const nextHeaders: Record<string, StoredSecret> = { ...entry.secretHeaders }
      let headersUpgraded = false
      for (const [hName, hEntry] of Object.entries(entry.secretHeaders)) {
        if (!needsSecretUpgrade(hEntry) || !hEntry.value) continue
        try {
          const encrypted = protectLocalSecret(dir, hEntry.value)
          if (encrypted.ciphertext) {
            nextHeaders[hName] = encrypted
            headersUpgraded = true
          }
        } catch {}
      }
      if (headersUpgraded && nextEntry) {
        nextEntry.secretHeaders = nextHeaders
        nextEntry.updatedAt = now()
        upgraded = true
      }
    }
    if (nextEntry) privateKeys[key] = nextEntry
  }
  if (upgraded) writeLocal(dir, keyFile, privateKeys)
}
function bounded(value: unknown, name: string, min: number, max: number, fallback: number) {
  if (value == null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    fail(name + ' 须为 ' + min + ' 到 ' + max + ' 的整数')
  return value
}
function pathSuffix(value: unknown, fallback: string, templated = false) {
  if (value == null) return fallback
  if (
    typeof value !== 'string' ||
    !/^\/[\w/-]+$/.test(templated ? value.replace('{model}', 'model') : value) ||
    value.includes('//') ||
    value.length > 120
  )
    fail('接口路径须为本站路径')
  return value
}
function normalized(b: any, key: string): ModelConfig {
  const name = required(b.name, '显示名'),
    model = required(b.model, '模型 ID')
  if (name.length > 80 || model.length > 200) fail('显示名或模型 ID 过长')
  const protocol: ModelProtocol = b.protocol ?? 'openai-compatible'
  if (!protocols.includes(protocol)) fail('不支持该主聊模型协议')
  if (protocol === 'gemini' && !/^(?:models\/)?[\w.-]+$/.test(model)) fail('Gemini 模型 ID 无效')
  const base = URL.parse(required(b.baseUrl, 'Base URL'))
  const local = base && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
  const lan = base && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d+(?:\.\d+){0,2}$/.test(base.hostname)
  if (
    !base ||
    (base.protocol !== 'https:' && !(base.protocol === 'http:' && (local || (lan && b.allowLanHttp === true)))) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    fail('端点须为 HTTPS 或本机 HTTP，地址中不能包含认证信息、查询参数或片段')
  const keyEnv = b.keyEnv || undefined
  if (keyEnv && (typeof keyEnv !== 'string' || !/^MAOQIU_MODEL_KEY_[A-Z0-9_]{1,80}$/.test(keyEnv)))
    fail('密钥环境变量须使用 MAOQIU_MODEL_KEY_ 前缀')
  if (b.outputLimitField != null && !['max_completion_tokens', 'max_tokens'].includes(b.outputLimitField)) fail('不支持此输出预算字段')
  const providerPreset = typeof b.providerPreset === 'string' && b.providerPreset.trim() ? b.providerPreset.trim().slice(0, 48) : undefined
  if (providerPreset && !/^[a-z0-9_-]+$/.test(providerPreset)) fail('供应商预设标识格式无效')
  const auth = validateAuthConfig(b.auth)
  const headers = validatePlainHeaders(b.headers)
  const secretHeaderEnvs = validateSecretHeaderEnvs(b.secretHeaderEnvs)
  const sampling = validateSamplingConfig(b.sampling)
  const reasoning = validateReasoningConfig(b.reasoning)
  const compat = validateCompatConfig(b.compat)
  const cache = validateCacheConfig(b.cache)
  const extraBody = validateExtraBody(b.extraBody)
  const omitBodyFields = validateOmitBodyFields(b.omitBodyFields)
  if (
    b.temperature != null &&
    (typeof b.temperature !== 'number' || !Number.isFinite(b.temperature) || b.temperature < 0 || b.temperature > 2)
  )
    fail('温度须在 0 与 2 之间')
  let contextWindow: number | undefined
  if (b.contextWindow != null && b.contextWindow !== '') {
    if (
      typeof b.contextWindow !== 'number' ||
      !Number.isSafeInteger(b.contextWindow) ||
      b.contextWindow < 1024 ||
      b.contextWindow > 2000000
    )
      fail('上下文窗口令牌数须为 1024 到 2000000 的整数')
    contextWindow = b.contextWindow
  }
  let connectTimeoutMs: number | undefined
  if (b.connectTimeoutMs != null && b.connectTimeoutMs !== '') {
    connectTimeoutMs = bounded(b.connectTimeoutMs, '连接探测超时毫秒数', 250, 60000, 30000)
  }
  let streamIdleTimeoutMs: number | undefined
  if (b.streamIdleTimeoutMs != null && b.streamIdleTimeoutMs !== '') {
    streamIdleTimeoutMs = bounded(b.streamIdleTimeoutMs, '流式空闲超时毫秒数', 250, 600000, 120000)
  }
  const defaultOutputTokens = contextWindow !== undefined && contextWindow >= 32768 ? 4096 : 1600
  return {
    id: key,
    name,
    ...(providerPreset ? { providerPreset } : {}),
    protocol,
    baseUrl: base.href.replace(/\/$/, ''),
    model,
    allowLanHttp: b.allowLanHttp === true,
    temperature: b.temperature ?? undefined,
    ...(sampling ? { sampling } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(compat ? { compat } : {}),
    ...(cache ? { cache } : {}),
    ...(extraBody ? { extraBody } : {}),
    ...(omitBodyFields ? { omitBodyFields } : {}),
    chatPath: pathSuffix(b.chatPath, defaultPaths[protocol], protocol === 'gemini'),
    modelsPath: pathSuffix(b.modelsPath, '/models'),
    ...(auth ? { auth } : {}),
    headers,
    ...(secretHeaderEnvs ? { secretHeaderEnvs } : {}),
    keyEnv,
    inputChars: bounded(b.inputChars, '上下文字符预算', 4000, 1000000, 24000),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    outputTokens: bounded(b.outputTokens, '输出令牌预算', 64, 131072, defaultOutputTokens),
    timeoutMs: bounded(b.timeoutMs, '模型超时毫秒数', 250, 1800000, 300000),
    ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    outputLimitField: b.outputLimitField ?? 'max_completion_tokens',
    structured: b.structured === true,
    tools: b.tools === true,
    vision: b.vision === true,
    stream: b.stream === true,
    shareProject: b.shareProject === true,
    sharePersonal: b.sharePersonal === true,
    shareAttachments: b.shareAttachments === true
  }
}
export function modelSettings(dir: string, plugins: { id: string; name: string }[] = []) {
  const data = settings(dir),
    privateKeys = keys(dir)
  const models = [
    {
      id: 'codex',
      name: '本机 Codex',
      protocol: 'codex',
      layer: 'codex_local',
      configStatus: 'ready',
      structured: true,
      tools: false,
      vision: true,
      stream: false
    },
    ...data.models.map(m => {
      const hasEnvKey = Boolean(m.keyEnv && process.env[m.keyEnv]?.trim())
      const hasSavedKey = Boolean(credential(dir, privateKeys[m.id], m))
      const hasKey = hasEnvKey || hasSavedKey
      const keyEnvMissing = Boolean(m.keyEnv && !hasEnvKey)
      const savedEntry = privateKeys[m.id]
      const storedSecretNames =
        savedEntry && typeof savedEntry !== 'string' && matchesKeyTarget(savedEntry, m) && savedEntry.secretHeaders
          ? Object.keys(savedEntry.secretHeaders).sort()
          : []
      const envSecretNames = Object.keys(m.secretHeaderEnvs ?? {}).sort()
      const missingSecretHeaderEnvs = Object.entries(m.secretHeaderEnvs ?? {})
        .filter(([, envName]) => !process.env[envName]?.trim())
        .map(([headerName]) => headerName)
      const secretHeaderNames = [...new Set([...storedSecretNames, ...envSecretNames])].sort()
      const configFingerprint = modelConfigFingerprint({ ...m, secretHeaderNames })
      const probeResults: Record<string, ModelProbeEvidence & { stale?: boolean; staleReason?: string }> = {}
      for (const [cap, rawEvidence] of Object.entries(m.probeResults ?? {})) {
        const evidence = rawEvidence as ModelProbeEvidence | undefined
        if (!evidence || typeof evidence !== 'object') continue
        const legacyVision = cap === 'vision' && Number(evidence.probeVersion ?? 1) < VISION_PROBE_VERSION
        const stale = evidence.configFingerprint !== configFingerprint || evidence.model !== m.model || legacyVision
        probeResults[cap] = stale
          ? {
              ...evidence,
              stale: true,
              ...(legacyVision
                ? {
                    ok: false,
                    status: 'unknown' as const,
                    staleReason: '旧版视觉探针存在假阳性风险，已降级为待重测（需手动重新实测）',
                    detail: '旧版视觉探针存在假阳性风险，已降级为待重测（不会自动发起网络请求）'
                  }
                : {})
            }
          : evidence
      }
      const configStatus = m.disabled ? 'disabled' : keyEnvMissing || missingSecretHeaderEnvs.length > 0 ? 'missing_key_env' : 'ready'
      return {
        ...m,
        secretHeaderNames,
        missingSecretHeaderEnvs,
        configFingerprint,
        probeResults,
        hasKey,
        keyEnvMissing,
        configStatus,
        layer: 'independent_api'
      }
    }),
    ...plugins.map(({ id, name }) => ({
      id,
      name,
      protocol: 'plugin',
      layer: 'plugin_provider',
      configStatus: 'ready',
      structured: false,
      tools: false,
      vision: false,
      stream: false
    }))
  ]
  const activeEntry = models.find(m => m.id === data.activeId)
  return {
    activeId: data.activeId,
    activeLayer: activeEntry?.layer ?? 'unknown',
    activeReady: activeEntry?.configStatus === 'ready',
    presets: MODEL_PROVIDER_PRESETS,
    models
  }
}
export function recordModelProbeResult(dir: string, modelId: string, evidence: ModelProbeEvidence) {
  const data = settings(dir)
  const target = data.models.find(m => m.id === modelId)
  if (!target) return
  target.probeResults = {
    ...(target.probeResults ?? {}),
    [evidence.capability]: evidence
  }
  writeLocal(dir, configFile, data)
}
export function updateModelSettings(dir: string, b: any, plugins: { id: string; name: string }[] = []) {
  const data = settings(dir),
    privateKeys = keys(dir)
  if (b.action === 'select') {
    if (b.id === 'codex') {
      data.activeId = 'codex'
    } else if (typeof b.id === 'string' && b.id.startsWith('plugin:')) {
      if (!plugins.some(p => p.id === b.id)) fail('所选插件模型不存在或已停用，已保留原主聊模型', 409)
      data.activeId = b.id
    } else {
      const target = data.models.find(m => m.id === b.id)
      if (!target || target.disabled) fail('主聊模型配置不存在或已停用，已保留原主聊模型', 404)
      if (!protocols.includes(target.protocol)) fail('主聊模型协议不受支持，已保留原主聊模型', 409)
      if (target.keyEnv && !process.env[target.keyEnv]?.trim()) {
        fail(`主聊模型缺少配置的密钥环境变量 ${target.keyEnv}，已保留原主聊模型`, 409)
      }
      const missingHeaderEnv = Object.entries(target.secretHeaderEnvs ?? {}).find(([, envName]) => !process.env[envName]?.trim())
      if (missingHeaderEnv) {
        fail(`主聊模型缺少受保护请求头环境变量 ${missingHeaderEnv[1]}，已保留原主聊模型`, 409)
      }
      data.activeId = target.id
    }
  } else if (b.action === 'toggle') {
    const model = data.models.find(m => m.id === b.id)
    if (!model) fail('主聊模型配置不存在', 404)
    if (typeof b.disabled !== 'boolean') fail('请指定是否停用主聊模型')
    if (b.disabled && data.activeId === b.id) fail('请先选择其他主聊模型', 409)
    model.disabled = b.disabled
  } else if (b.action === 'delete') {
    if (!data.models.some(m => m.id === b.id)) fail('主聊模型配置不存在', 404)
    data.models = data.models.filter(m => m.id !== b.id)
    delete privateKeys[b.id]
    if (data.activeId === b.id) data.activeId = 'codex'
  } else if (b.action === 'save') {
    const previous = b.id && data.models.find(m => m.id === b.id)
    if (b.id && !previous) fail('主聊模型配置不存在', 404)
    if (!previous && data.models.length >= 25) fail('主聊最多保存 25 组模型配置')
    const m = normalized(b, previous?.id ?? id())
    if (previous?.disabled) m.disabled = true
    if (b.apiKey !== undefined && (typeof b.apiKey !== 'string' || b.apiKey.length > 4096 || /[^\x21-\x7e]/.test(b.apiKey)))
      fail('密钥格式无效')
    const incomingSecretHeaders = validateSecretHeadersInput(b.secretHeaders)
    const destinationChanged =
      Boolean(previous) &&
      (previous.baseUrl !== m.baseUrl ||
        previous.protocol !== m.protocol ||
        JSON.stringify(previous.auth ?? null) !== JSON.stringify(m.auth ?? null))
    if (destinationChanged && previous!.keyEnv === m.keyEnv) delete m.keyEnv
    if (destinationChanged && JSON.stringify(previous!.secretHeaderEnvs ?? null) === JSON.stringify(m.secretHeaderEnvs ?? null)) {
      delete m.secretHeaderEnvs
    }
    const existingSaved = privateKeys[m.id]
    const existingStored =
      !destinationChanged && existingSaved && typeof existingSaved !== 'string' && matchesKeyTarget(existingSaved, m)
        ? existingSaved
        : undefined
    const existingApiKey = !destinationChanged && previous ? credential(dir, existingSaved, previous) : undefined
    const nextSecretHeaderMap: Record<string, StoredSecret> =
      b.clearSecretHeaders === true ? {} : { ...(existingStored?.secretHeaders ?? {}) }
    if (Array.isArray(b.clearSecretHeaders)) {
      for (const h of b.clearSecretHeaders) {
        if (typeof h === 'string') delete nextSecretHeaderMap[h.trim().toLowerCase()]
      }
    }
    for (const [hName, hVal] of Object.entries(incomingSecretHeaders)) {
      nextSecretHeaderMap[hName] = protectLocalSecret(dir, hVal)
    }
    for (const envHeader of Object.keys(m.secretHeaderEnvs ?? {})) {
      delete nextSecretHeaderMap[envHeader]
    }
    const hasNextSecretHeaders = Object.keys(nextSecretHeaderMap).length > 0
    let nextApiKeyEntry: Partial<StoredSecret> | undefined
    if (b.clearKey === true || m.keyEnv) {
      nextApiKeyEntry = undefined
    } else if (b.apiKey) {
      nextApiKeyEntry = protectLocalSecret(dir, b.apiKey)
    } else if (!destinationChanged && existingStored && (existingStored.ciphertext || existingStored.value)) {
      nextApiKeyEntry = existingStored.ciphertext
        ? { protected: existingStored.protected, ciphertext: existingStored.ciphertext }
        : { protected: existingStored.protected, value: existingStored.value }
    } else if (!destinationChanged && existingApiKey) {
      nextApiKeyEntry = protectLocalSecret(dir, existingApiKey)
    }
    if (nextApiKeyEntry || hasNextSecretHeaders) {
      privateKeys[m.id] = {
        ...(nextApiKeyEntry ?? {}),
        baseUrl: m.baseUrl,
        protocol: m.protocol,
        authTarget: authTargetKey(m),
        ...(hasNextSecretHeaders ? { secretHeaders: nextSecretHeaderMap } : {}),
        updatedAt: now()
      }
    } else {
      delete privateKeys[m.id]
    }
    const storedNames = Object.keys(nextSecretHeaderMap).sort()
    if (storedNames.length) m.secretHeaderNames = storedNames
    const nextFingerprint = modelConfigFingerprint({
      ...m,
      secretHeaderNames: [...new Set([...storedNames, ...Object.keys(m.secretHeaderEnvs ?? {})])].sort()
    })
    if (previous?.probeResults) {
      const keptProbes: Record<string, ModelProbeEvidence> = {}
      for (const [cap, rawEv] of Object.entries(previous.probeResults)) {
        const ev = rawEv as ModelProbeEvidence | undefined
        if (ev && ev.configFingerprint === nextFingerprint && ev.model === m.model) {
          keptProbes[cap] = ev
        }
      }
      if (Object.keys(keptProbes).length) m.probeResults = keptProbes
    }
    data.models = [...data.models.filter(p => p.id !== m.id), m]
  } else fail('未知模型设置操作')
  for (const model of data.models) {
    const previous = privateKeys[model.id]
    if (typeof previous === 'string') {
      try {
        const entry = saveKeyEntry(dir, previous, model)
        if (entry) privateKeys[model.id] = entry
      } catch {}
    }
  }
  writeLocal(dir, keyFile, privateKeys)
  writeLocal(dir, configFile, data)
  return modelSettings(dir, plugins)
}
export function selectedModel(dir: string, providerId?: string) {
  const cfg = settings(dir),
    key = providerId ?? cfg.activeId
  if (key === 'codex') return null
  const model = cfg.models.find(m => m.id === key)
  if (!model || model.disabled) fail('主聊模型配置不存在或已停用', 404)
  const saved = keys(dir)[key]
  const apiKey = model.keyEnv ? process.env[model.keyEnv]?.trim() : credential(dir, saved, model)
  if (model.keyEnv && !apiKey) fail(`主聊模型缺少配置的密钥环境变量 ${model.keyEnv}`, 409)
  if (!model.keyEnv && !apiKey && typeof saved === 'object' && matchesKeyTarget(saved, model) && saved.ciphertext)
    fail('无法读取已保存的主聊模型密钥，请在原桌面环境打开或重新保存密钥', 409)
  const { headers: storedSecrets, unreadable } = savedSecretHeaders(dir, saved, model)
  if (unreadable) fail('无法读取已保存的受保护认证请求头，请在原桌面环境打开或重新保存', 409)
  const secretHeaders: Record<string, string> = { ...storedSecrets }
  for (const [headerName, envName] of Object.entries(model.secretHeaderEnvs ?? {})) {
    const envValue = process.env[envName]?.trim()
    if (!envValue) fail(`主聊模型缺少受保护请求头环境变量 ${envName}`, 409)
    secretHeaders[headerName] = envValue
  }
  return {
    model,
    apiKey,
    ...(Object.keys(secretHeaders).length ? { secretHeaders } : {})
  }
}
