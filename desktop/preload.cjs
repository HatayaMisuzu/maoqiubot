const { contextBridge, ipcRenderer } = require('electron')

const SAFE_ID = /^[\w-]{1,64}$/
const SAFE_PROFILE = /^[\w.-]{1,64}$/
const CONTROL_CHARS = /[\r\n\0]/

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assertString(value, name, min, max, pattern) {
  if (typeof value !== 'string' || value.length < min || value.length > max || CONTROL_CHARS.test(value)) {
    throw new TypeError(`参数 ${name} 无效`)
  }
  if (pattern && !pattern.test(value)) throw new TypeError(`参数 ${name} 格式无效`)
  return value
}

function assertEnum(value, name, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new TypeError(`参数 ${name} 不在允许范围`)
  return value
}

function pickObject(value, name, allowedKeys) {
  if (!isPlainObject(value)) throw new TypeError(`参数 ${name} 必须是对象`)
  const out = {}
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) throw new TypeError(`参数 ${name} 包含未授权字段：${key}`)
    if (value[key] !== undefined) out[key] = value[key]
  }
  return out
}

function validateSaveInstance(value) {
  const clean = pickObject(value, 'saveInstance', [
    'adapterKey',
    'id',
    'name',
    'command',
    'workspaceRef',
    'profileId',
    'configurationHome',
    'codexProviderMode',
    'sourceId'
  ])
  clean.adapterKey = assertEnum(clean.adapterKey, 'adapterKey', ['codex', 'dsh', 'hermes'])
  clean.id = assertString(clean.id, 'id', 1, 64, SAFE_ID)
  clean.name = assertString(clean.name, 'name', 1, 200)
  clean.command = assertString(clean.command, 'command', 1, 1000)
  clean.workspaceRef = assertString(clean.workspaceRef, 'workspaceRef', 1, 1000)
  clean.profileId = assertString(clean.profileId, 'profileId', 1, 64, SAFE_PROFILE)
  if (clean.configurationHome !== undefined) {
    clean.configurationHome = assertString(clean.configurationHome, 'configurationHome', 0, 1000)
  }
  if (clean.codexProviderMode !== undefined) {
    clean.codexProviderMode = assertEnum(clean.codexProviderMode, 'codexProviderMode', ['official', 'native'])
  }
  if (clean.sourceId !== undefined) {
    clean.sourceId = assertString(clean.sourceId, 'sourceId', 1, 64, SAFE_ID)
  }
  return clean
}

function validateCodexProvider(value) {
  const clean = pickObject(value, 'setCodexProvider', ['instanceId', 'codexProviderMode', 'confirmationToken'])
  clean.instanceId = assertString(clean.instanceId, 'instanceId', 1, 64, SAFE_ID)
  clean.codexProviderMode = assertEnum(clean.codexProviderMode, 'codexProviderMode', ['official', 'native'])
  if (clean.confirmationToken !== undefined) {
    clean.confirmationToken = assertString(clean.confirmationToken, 'confirmationToken', 1, 128)
  }
  return clean
}

function validateProbeHermes(value) {
  const clean = pickObject(value, 'probeHermes', ['instanceId', 'name', 'command', 'configurationHome', 'profileId', 'found'])
  if (clean.instanceId !== undefined) clean.instanceId = assertString(clean.instanceId, 'instanceId', 1, 64, SAFE_ID)
  if (clean.name !== undefined) clean.name = assertString(clean.name, 'name', 0, 200)
  clean.command = assertString(clean.command, 'command', 1, 1000)
  clean.configurationHome = assertString(clean.configurationHome, 'configurationHome', 1, 1000)
  clean.profileId = assertString(clean.profileId, 'profileId', 1, 64, SAFE_PROFILE)
  if (clean.found !== undefined && typeof clean.found !== 'boolean') throw new TypeError('参数 found 必须是布尔值')
  return clean
}

function validateCreateWorktree(value) {
  const clean = pickObject(value, 'createWorktree', ['sourceId', 'instanceId'])
  clean.sourceId = assertString(clean.sourceId, 'sourceId', 1, 64, SAFE_ID)
  clean.instanceId = assertString(clean.instanceId, 'instanceId', 1, 64, SAFE_ID)
  return clean
}

function validateMonitorOptions(options) {
  if (options === undefined) return undefined
  const clean = pickObject(options, 'agentMonitor', ['days'])
  if (clean.days !== undefined && (!Number.isSafeInteger(clean.days) || clean.days < 1 || clean.days > 365)) {
    throw new TypeError('参数 days 须为 1 到 365 的整数')
  }
  return clean
}

function validateOptionalInstanceId(instanceId) {
  if (instanceId === undefined || instanceId === null) return undefined
  return assertString(instanceId, 'instanceId', 1, 64, SAFE_ID)
}

const desktopApi = Object.freeze({
  settings: () => ipcRenderer.invoke('connector:settings'),
  saveInstance: value => ipcRenderer.invoke('connector:save', validateSaveInstance(value)),
  setCodexProvider: value => ipcRenderer.invoke('connector:codex-provider', validateCodexProvider(value)),
  discoverHermes: () => ipcRenderer.invoke('connector:hermes-discover'),
  probeHermes: value => ipcRenderer.invoke('connector:hermes-probe', validateProbeHermes(value)),
  createWorktree: value => ipcRenderer.invoke('connector:worktree', validateCreateWorktree(value)),
  restartConnector: () => ipcRenderer.invoke('connector:restart'),
  agentManagerStatus: () => ipcRenderer.invoke('agent-manager:status'),
  openAgentManager: instanceId => ipcRenderer.invoke('agent-manager:open', validateOptionalInstanceId(instanceId)),
  agentMonitor: options => ipcRenderer.invoke('agent-manager:monitor', validateMonitorOptions(options)),
  agentQuota: instanceId => ipcRenderer.invoke('agent-manager:quota', assertString(instanceId, 'instanceId', 1, 64, SAFE_ID)),
  setTheme: theme => ipcRenderer.invoke('workbench:theme', assertEnum(theme, 'theme', ['light', 'dark']))
})

contextBridge.exposeInMainWorld('maoqiuDesktop', desktopApi)
