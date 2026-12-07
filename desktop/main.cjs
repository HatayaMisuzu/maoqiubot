const { app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, globalShortcut, ipcMain, nativeImage, safeStorage, screen, session, shell, utilityProcess } = require('electron')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } = require('node:fs')
const { delimiter, dirname, join, resolve } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { pathToFileURL } = require('node:url')
const { createAgentManager } = require('./agent-manager.cjs')
const { recoverCodexSwitch } = require('./codex-switch-recovery.cjs')
const { maintainConnector } = require('./connector-maintenance.cjs')
const { createConnectorLog } = require('./connector-log.cjs')
const { discoverHermes, probeHermes } = require('./hermes-discovery.cjs')
const { validateIpcPayload } = require('./ipc-schemas.cjs')
const { agentHome } = require('../contracts/agent-runtime.ts')
const {
  connectorSettings, settingsView, saveInstance, createWorktree, validateWorktreeRequest, worktreeSource, normalizeStablePath,
  previewCodexProviderSwitch, switchCodexProviderMode, probeCodexScope, localConnectorStatePath
} = require('./connector-settings.cjs')

app.setName('小毛球 Bot 工作台')
app.setAppUserModelId('local.xiaomaoqiu.workbench')
if (process.env.MAOQIU_DESKTOP_PROFILE) {
  const profile = resolve(process.env.MAOQIU_DESKTOP_PROFILE)
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
}

const TOGGLE_SHORTCUT = 'Alt+Shift+M'
let workbench, connector, window, tray, agentManager
let closing = false
let allowExit = false
let origin, connectorExit, connectorGeneration, restarting, saveStateTimer

function windowStatePath() {
  return join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState() {
  const fallback = { width: 1200, height: 840, maximized: false }
  try {
    const raw = JSON.parse(readFileSync(windowStatePath(), 'utf8'))
    const width = Number.isSafeInteger(raw?.width) && raw.width >= 390 && raw.width <= 7680 ? raw.width : fallback.width
    const height = Number.isSafeInteger(raw?.height) && raw.height >= 530 && raw.height <= 4320 ? raw.height : fallback.height
    const maximized = raw?.maximized === true
    if (Number.isSafeInteger(raw?.x) && Number.isSafeInteger(raw?.y)) {
      const visible = screen.getAllDisplays().some(display => {
        const b = display.workArea
        return raw.x + width > b.x + 80 && raw.x < b.x + b.width - 80 && raw.y + height > b.y + 80 && raw.y < b.y + b.height - 80
      })
      if (visible) return { x: raw.x, y: raw.y, width, height, maximized }
    }
    return { width, height, maximized }
  } catch {
    return fallback
  }
}

function saveWindowState() {
  if (!window || window.isDestroyed()) return
  try {
    const maximized = window.isMaximized()
    const bounds = maximized ? window.getNormalBounds() : window.getBounds()
    const file = windowStatePath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(390, Math.round(bounds.width)),
      height: Math.max(530, Math.round(bounds.height)),
      maximized
    }, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, file)
  } catch {}
}

function scheduleSaveWindowState() {
  clearTimeout(saveStateTimer)
  saveStateTimer = setTimeout(saveWindowState, 300)
}

function toggleWindow() {
  if (!window || window.isDestroyed()) return
  if (window.isVisible() && window.isFocused()) {
    if (tray) window.hide()
    else window.minimize()
  } else {
    show()
  }
}

function updateTrayTooltip() {
  if (!tray || tray.isDestroyed()) return
  tray.setToolTip(connectorExit ? '小毛球 Bot 工作台（连接器异常，右键可重启）' : '小毛球 Bot 工作台')
}

function registerToggleShortcut() {
  if (process.env.MAOQIU_DISABLE_GLOBAL_SHORTCUT === '1') return
  try {
    globalShortcut.register(TOGGLE_SHORTCUT, toggleWindow)
  } catch {}
}

function isProjectDirectory(path) {
  try {
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    return manifest.name === 'xiaomaoqiu-workbench' &&
      existsSync(join(path, 'server', 'index.ts')) &&
      existsSync(join(path, 'connector', 'config.example.json'))
  } catch {
    return false
  }
}

function appPaths() {
  const root = app.getAppPath()
  const packagedSource = resolve(dirname(process.execPath), '..', '..')
  const repo = !app.isPackaged ? root : isProjectDirectory(packagedSource) ? packagedSource : null
  const workspace = repo ?? join(app.getPath('userData'), 'workspace')
  const dataDir = process.env.MAOQIU_DATA ? resolve(process.env.MAOQIU_DATA) :
    repo ? join(repo, 'data') : join(app.getPath('userData'), 'workbench')
  return { root, workspace, dataDir }
}

function addInstalledCodexToPath() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return
  const bin = join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
  if (!existsSync(bin)) return
  const installed = readdirSync(bin, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory()) return []
    const path = join(bin, entry.name, 'codex.exe')
    const metadata = statSync(path, { throwIfNoEntry: false })
    return metadata?.isFile() ? [{ path, updated: metadata.mtimeMs }] : []
  }).sort((a, b) => b.updated - a.updated)[0]
  if (installed) process.env.Path = [dirname(installed.path), process.env.Path].filter(Boolean).join(delimiter)
}

function show() {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

/**
 * @param {string} root
 * @param {string} login
 * @param {() => Promise<{ lastError?: string }>} restartConnector
 */
function createWindow(root, login, restartConnector) {
  const iconFile = join(root, 'desktop', 'icon.png')
  const icon = nativeImage.createFromPath(iconFile)
  const privateSession = session.fromPartition('xiaomaoqiu-workbench')
  privateSession.setPermissionCheckHandler(() => false)
  privateSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

  const savedBounds = loadWindowState()
  window = new BrowserWindow({
    title: '小毛球 Bot 工作台',
    width: savedBounds.width, height: savedBounds.height,
    ...(typeof savedBounds.x === 'number' && typeof savedBounds.y === 'number' ? { x: savedBounds.x, y: savedBounds.y } : {}),
    minWidth: 390, minHeight: 530,
    show: false, autoHideMenuBar: true,
    ...(icon.isEmpty() ? {} : { icon }),
    backgroundColor: '#fafafa',
    webPreferences: {
      session: privateSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: join(root, 'desktop', 'preload.cjs'),
      devTools: process.env.MAOQIU_DEVTOOLS === '1'
    }
  })
  window.webContents.on('context-menu', (_event, params) => {
    /** @type {import('electron').MenuItemConstructorOptions[]} */
    const items = []
    if (params.isEditable) {
      items.push(
        { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
        { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll }
      )
    } else if (params.selectionText?.trim()) {
      items.push(
        { label: '复制', role: 'copy' },
        { label: '全选', role: 'selectAll' }
      )
    }
    if (params.linkURL && /^https?:\/\//i.test(params.linkURL)) {
      if (items.length) items.push({ type: 'separator' })
      items.push({ label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) })
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window })
  })
  window.on('resize', scheduleSaveWindowState)
  window.on('move', scheduleSaveWindowState)
  window.on('maximize', scheduleSaveWindowState)
  window.on('unmaximize', scheduleSaveWindowState)
  window.webContents.setWindowOpenHandler(({ url }) => {
    const destination = URL.parse(url)
    if (destination && ['https:', 'http:'].includes(destination.protocol) && destination.origin !== origin) {
      void shell.openExternal(destination.href).catch(() => {})
    }
    return { action: 'deny' }
  })
  const preventExternalNavigation = event => {
    if (URL.parse(event.url)?.origin !== origin) event.preventDefault()
  }
  window.webContents.on('will-navigate', preventExternalNavigation)
  window.webContents.on('will-redirect', preventExternalNavigation)
  window.webContents.on('will-attach-webview', event => event.preventDefault())

  if (!icon.isEmpty()) {
    tray = new Tray(icon)
    updateTrayTooltip()
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `打开 / 隐藏小毛球 (${TOGGLE_SHORTCUT})`, click: toggleWindow },
      { type: 'separator' },
      { label: '重启 Agent 连接器', click: () => {
        void Promise.resolve().then(restartConnector).then(result => {
          updateTrayTooltip()
          if (result.lastError) dialog.showErrorBox('无法重启连接器', result.lastError)
        }).catch(error => dialog.showErrorBox('无法重启连接器', error.message))
      } },
      { label: '退出工作台', click: () => app.quit() }
    ]))
    tray.on('double-click', show)
  }
  window.on('close', event => {
    saveWindowState()
    if (tray && !closing) {
      event.preventDefault()
      window.hide()
    }
  })
  window.once('ready-to-show', () => {
    if (savedBounds.maximized) window.maximize()
    show()
  })
  registerToggleShortcut()
  return window.loadURL(login)
}

async function start() {
  const paths = appPaths()
  const attachUrl = process.env.MAOQIU_ATTACH_URL?.trim()
  if (attachUrl) {
    const target = URL.parse(attachUrl)
    if (!target || !['http:', 'https:'].includes(target.protocol)) {
      throw Error('MAOQIU_ATTACH_URL 须为合法的本机或受信任 HTTP(S) 地址')
    }
    origin = target.origin
    Menu.setApplicationMenu(null)
    await createWindow(paths.root, target.href, async () => ({ lastError: '附着外部独立宿主模式下，请在宿主进程管理连接器' }))
    return
  }
  const managedFile = join(paths.dataDir, 'desktop-connector.json')
  const codexIdentityChanges = new Set()
  let recoveryError
  const settings = () => connectorSettings(paths)
  mkdirSync(paths.workspace, { recursive: true })
  addInstalledCodexToPath()
  Menu.setApplicationMenu(null)
  const { startServer } = await import(pathToFileURL(join(paths.root, 'server', 'index.ts')).href)
  const { loadLegacyDesktopSecrets } = await import(pathToFileURL(join(paths.root, 'server', 'db', 'secret-protection.ts')).href)
  const unprotectLegacySecret = await loadLegacyDesktopSecrets(paths.dataDir)
  const canEncrypt = process.env.MAOQIU_DISABLE_DPAPI !== '1' && safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  workbench = startServer({ host: '127.0.0.1', port: 0, dataDir: paths.dataDir, desktop: {
    ...(canEncrypt ? {
      protectSecret: value => safeStorage.encryptString(value).toString('base64'),
      unprotectSecret: value => safeStorage.decryptString(Buffer.from(value, 'base64'))
    } : {}),
    unprotectLegacySecret,
    status: () => {
      const result = view()
      return { connectorRunning:result.connectorRunning, lastError:result.lastError,
        instances:result.instances.map(({id,name,adapterKey,workspaceRef,profileId,detectedCommand})=>({id,name,adapterKey,workspaceRef,profileId,detectedCommand})) }
    },
    save: saveConnectorInstance,
    legacyAgentManagerRoots: () => agentManager?.legacyRoots?.() ?? [],
    syncInstanceMode: async ({ instanceId, adapterKey, codexProviderMode }) => {
      if (adapterKey !== 'codex' || !['official', 'native'].includes(codexProviderMode)) return { ok: true }
      const current = settings()
      if (!current.editable) return { ok: false, error: '当前使用只读独立连接器 JSON，无法自动修改 codexProviderMode' }
      const raw = JSON.parse(readFileSync(current.file, 'utf8'))
      if (!Array.isArray(raw.instances)) return { ok: false, error: '连接器配置无效' }
      let found = false
      let previousMode = 'official'
      raw.instances = raw.instances.map(item => {
        if (item.id !== instanceId) return item
        found = true
        previousMode = item.codexProviderMode === 'native' ? 'native' : 'official'
        const next = { ...item }
        if (codexProviderMode === 'native') next.codexProviderMode = 'native'
        else delete next.codexProviderMode
        return next
      })
      if (!found) return { ok: false, error: '找不到目标本机 Codex 实例' }
      const tmp = current.file + '.tmp'
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, current.file)
      return { ok: true, previousMode }
    },
    worktreeSource: instance => worktreeSource(settings(), instance),
    restart: async () => { await restartConnector(); return {connectorRunning:!!connector} },
    openPath: path => shell.openPath(path),
    notify: body => {
      if (!Notification.isSupported()) return
      const item = new Notification({ title: '小毛球提醒', body })
      item.on('click', () => show())
      item.show()
    }
  } })
  workbench.pauseLocalDispatch(true)
  workbench.expectLocalGeneration(null)
  await once(workbench.server, 'listening')
  const { port } = workbench.server.address()
  origin = 'http://127.0.0.1:' + port
  function resolveInstanceHomes(instanceId, instanceList = view().instances) {
    const variables = { codex: 'CODEX_HOME', dsh: 'DSH_HOME', hermes: 'HERMES_HOME' }
    const instances = instanceList.filter(instance => instance.configurationHome)
    const selected = instances.find(instance => instance.id === instanceId)
    if (instanceId != null && !selected) throw Error('找不到指定的本机 Agent 实例')
    const env = {}
    for (const [adapter, key] of Object.entries(variables)) {
      const homes = new Set(instances.filter(instance => instance.adapterKey === adapter)
        .map(instance => instance.configurationHome))
      const home = homes.size === 1 ? [...homes][0] :
        selected?.adapterKey === adapter ? selected.configurationHome : agentHome(adapter, undefined, paths.workspace)
      env[key] = normalizeStablePath(home)
    }
    return env
  }
  function view() {
    let s
    const connectorRegistration = workbench.localConnectorStatus(connectorGeneration)
    try {
      if (recoveryError) throw Error(recoveryError)
      s = settings()
      const base = settingsView(s)
      const instances = base.instances.map(instance => {
        if (instance.adapterKey !== 'codex' || !agentManager) return instance
        let codexManagerProviders = []
        try {
          codexManagerProviders = agentManager.codexProviders(resolveInstanceHomes(instance.id, base.instances))
        } catch {}
        const registration = connectorRegistration.instances.find(item => item.id === instance.id)
        const codexIdentityChanged = codexIdentityChanges.has(instance.id) || registration?.error?.startsWith('原生账号、供应商或 profile 已变化')
        return { ...instance, codexManagerProviders, codexIdentityChanged: Boolean(codexIdentityChanged) }
      })
      return { ...base, instances, connectorGeneration, connectorRegistration, connectorRunning: !!connector, lastError: connectorExit }
    } catch {
      return { ...s, instances: [], connectorGeneration, connectorRegistration, connectorRunning: false,
        lastError: recoveryError ?? '无法读取连接器配置，请核对路径和 JSON 内容。' }
    }
  }
  function localReceiptsPending() {
    const filename = localConnectorStatePath(settings())
    if (!existsSync(filename)) return false
    const nodeDb = new DatabaseSync(filename, { readOnly: true })
    try {
      const table = nodeDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='commands'").get()
      return !!table && !!nodeDb.prepare("SELECT 1 FROM commands WHERE status IN ('received','uncertain') LIMIT 1").get()
    } finally { nodeDb.close() }
  }
  function assertConnectorIdle(restart) {
    if (closing) throw Error('工作台正在退出')
    if (restart && !connector) return
    const busy = workbench.localQueriesPending() || workbench.db.prepare(`SELECT 1 FROM runs r JOIN instances i ON r.instanceId=i.id
      WHERE i.nodeId='local' AND (
        r.status IN ('running','waiting_input','cancelling')
        OR (?=0 AND r.status IN ('queued','uncertain'))
        OR (r.status='queued' AND EXISTS(SELECT 1 FROM commands c WHERE c.runId=r.id AND c.status IN ('sent','received')))
        OR (?=0 AND EXISTS(SELECT 1 FROM commands c WHERE c.runId=r.id AND c.status IN ('sent','received','uncertain')))
      ) LIMIT 1`).get(Number(restart), Number(restart)) || (!restart && localReceiptsPending())
    if (busy) throw Error('本机 Agent 仍有运行或待核对操作。请等待结束、在工作话题停止，或先完成待核对运行核对')
  }
  function resumeConnector() {
    if (closing || connector) return
    try {
      recoverCodexSwitch(managedFile, workbench.db)
      recoveryError = undefined
    } catch (error) {
      recoveryError = '连接器已暂停。' + error.message
      throw Error(recoveryError)
    }
    const config = settings()
    settingsView(config)
    launchConnector(paths, config.file, port)
    workbench.pauseLocalDispatch(false)
  }
  function registeredScope(instanceId) {
    return workbench.db.prepare("SELECT runtimeScopeId FROM instances WHERE id=? AND nodeId='local' AND adapterKey='codex'").get(instanceId)?.runtimeScopeId
  }
  const lifecycle = {
    pause: workbench.pauseLocalDispatch,
    assertIdle: assertConnectorIdle,
    stop: stopConnector,
    running: () => !!connector,
    resume: resumeConnector,
    resumeAfterExit: () => {
      connectorExit = '旧连接器未确认退出，已暂停本机派发。'
      const old = connector
      old?.once('exit', () => setImmediate(() => {
        if (closing || connector || restarting) return
        try { resumeConnector() }
        catch (error) { connectorExit = error.message }
      }))
    }
  }
  agentManager = createAgentManager({
    userData: app.getPath('userData')
  })
  function assertSettingsAvailable({ recovery = false } = {}) {
    if (closing) throw Error('工作台正在退出')
    if (restarting) throw Error('连接器操作正在进行，请稍后再试')
    if (!recovery && recoveryError) throw Error(recoveryError)
  }
  /**
   * @template T
   * @param {() => T | Promise<T>} operation
   * @param {{ recovery?: boolean }} [options]
   * @returns {Promise<T>}
   */
  function exclusively(operation, options) {
    assertSettingsAvailable(options)
    const run = Promise.resolve().then(operation).finally(() => { restarting = undefined })
    restarting = run
    return run
  }
  function saveConnectorInstance(value) {
    assertSettingsAvailable()
    return saveInstance(settings(), workbench.db, value)
  }
  function restartConnector() {
    return exclusively(async () => {
      const { startError } = await maintainConnector(lifecycle, { restart: true })
      if (startError) connectorExit = startError.message
      return view()
    }, { recovery: true })
  }
  function setCodexProvider(value) {
    return exclusively(async () => {
      const config = settings()
      let preview = previewCodexProviderSwitch(config, workbench.db, value)
      const identityChanged = view().instances.find(instance => instance.id === preview.instanceId)?.codexIdentityChanged
      const verifyIdentity = preview.noChange && (preview.previousMode === 'native' || identityChanged) && registeredScope(preview.instanceId)
      const verifyTarget = !preview.noChange && preview.boundThreads > 0
      function probeTarget() {
        const identity = probeCodexScope(config, preview.instanceId, preview.codexProviderMode)
        return verifyIdentity ? identity : identity.catch(() => undefined)
      }
      const scope = verifyIdentity || verifyTarget ? await probeTarget() : undefined
      if (verifyIdentity || verifyTarget) preview = previewCodexProviderSwitch(config, workbench.db, value, scope)
      if (preview.noChange) {
        codexIdentityChanges.delete(preview.instanceId)
        return { ...preview, applied: false, requiresConfirmation: false, view: view() }
      }
      if (verifyIdentity) codexIdentityChanges.add(preview.instanceId)
      if ((preview.boundThreads || value.confirmationToken) && value.confirmationToken !== preview.confirmationToken) {
        return { ...preview, applied: false, requiresConfirmation: true, view: view() }
      }
      const { result, startError } = await maintainConnector(lifecycle, {}, async () => {
        const confirmedScope = verifyIdentity || verifyTarget ? await probeTarget() : undefined
        assertConnectorIdle(false)
        return switchCodexProviderMode(settings(), workbench.db, {
          ...value, confirmationToken: preview.confirmationToken
        }, confirmedScope)
      })
      if (result.applied) codexIdentityChanges.delete(preview.instanceId)
      if (startError) connectorExit = startError.message
      return { ...result, view: view() }
    })
  }
  function handle(channel, callback) {
    ipcMain.handle(channel, (event, value) => {
      if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame ||
        URL.parse(event.senderFrame.url)?.origin !== origin) throw Error('连接器设置限工作台主窗口')
      return callback(validateIpcPayload(channel, value))
    })
  }
  handle('connector:settings', view)
  handle('connector:save', saveConnectorInstance)
  handle('connector:codex-provider', setCodexProvider)
  handle('connector:restart', restartConnector)
  handle('connector:hermes-discover', () => discoverHermes(settings()))
  handle('connector:hermes-probe', value => exclusively(() => probeHermes(settings(), value)))
  handle('workbench:theme', theme => {
    if (theme !== 'light' && theme !== 'dark') return
    if (window && !window.isDestroyed()) {
      window.setBackgroundColor(theme === 'dark' ? '#111111' : '#ffffff')
    }
  })
  handle('agent-manager:monitor', value => {
    const groups = Map.groupBy(view().instances.filter(instance => instance.adapterKey === 'dsh' &&
      instance.configurationHome && instance.dshRuntimeScopeId), instance => instance.configurationHome)
    const databases = [...groups].flatMap(([home, items]) => agentManager.dshDatabases(home).map(databasePath => ({
      databasePath,
      instances: items.map(({id, dshRuntimeScopeId}) => ({id, runtimeScopeId: dshRuntimeScopeId}))
    })))
    return workbench.agentMonitor(value, databases)
  })
  handle('agent-manager:quota', instanceId => workbench.agentQuota(instanceId))
  handle('connector:worktree', value => exclusively(async () => {
    const current = settings()
    validateWorktreeRequest(current, workbench.db, value?.sourceId, value?.instanceId)
    const choice = await dialog.showOpenDialog(window, { title: '选择新 Git 工作树的父目录', properties: ['openDirectory'] })
    if (choice.canceled || closing) return null
    return createWorktree(current, workbench.db, value?.sourceId, value?.instanceId, choice.filePaths[0])
  }))
  try {
    resumeConnector()
  } catch (error) { connectorExit = error.message }
  await createWindow(paths.root, origin + '/login?ticket=' + workbench.ticket, restartConnector)
}

function launchConnector(paths, config, port) {
  const env = { ...process.env }
  delete env.OWNER_TOKEN
  connectorExit = undefined
  updateTrayTooltip()
  connectorGeneration = randomUUID()
  workbench.expectLocalGeneration(connectorGeneration)
  const nodeToken = workbench.auth.cfg.nodes.local
  const scopes = workbench.db.prepare("SELECT id,runtimeScopeId FROM instances WHERE nodeId='local' AND runtimeScopeId IS NOT NULL").all()
  const child = utilityProcess.fork(join(paths.root, 'desktop', 'connector.mjs'), [config], {
    cwd: paths.workspace,
    serviceName: '小毛球 Agent 连接器',
    stdio: 'pipe',
    env: {
      ...env,
      NODE_TOKEN: nodeToken,
      MAOQIU_NODE_URL: 'ws://127.0.0.1:' + port + '/api/v1/node',
      MAOQIU_CONNECTOR_GENERATION: connectorGeneration,
      MAOQIU_EXPECTED_AGENT_SCOPES: JSON.stringify(Object.fromEntries(scopes.map(({id,runtimeScopeId}) => [id,runtimeScopeId])))
    }
  })
  connector = child
  const stderr = createConnectorLog(paths.dataDir, { nodeToken })
  child.stdout?.on('error', () => {}).resume()
  child.stderr?.setEncoding('utf8').on('data', chunk => stderr.write(chunk))
    .once('end', () => stderr.end()).on('error', () => stderr.end())
  let fatal = false
  child.on('error', () => {
    fatal = true
    const diagnostic = createConnectorLog(paths.dataDir)
    diagnostic.write('Connector utility process failed.\n')
  })
  child.once('exit', code => {
    if (connector !== child) return
    connector = undefined
    if (!closing) connectorExit = (fatal ? '连接器异常退出' : '连接器已退出') + '（代码 ' + code + '）。可在 Agent 设置或托盘中重启。'
    updateTrayTooltip()
  })
}

async function stopConnector(force = false) {
  if (connector) {
    const child = connector
    let onExit
    const exited = new Promise(resolve => { onExit = resolve; child.once('exit', onExit) })
    let onMessage
    const denied = new Promise((_, reject) => {
      onMessage = data => {
        if (!force && data === 'stop-blocked') reject(Object.assign(
          Error('连接器仍在处理原生操作，请等待结束或停止原运行后再试'), { connectorStillServing: true }))
      }
      child.on('message', onMessage)
    })
    let timer
    try {
      child.postMessage(force ? 'quit' : 'stop')
      await Promise.race([exited, denied, new Promise(resolve => { timer = setTimeout(resolve, 2000) })])
      if (force && connector === child) {
        child.kill()
        await Promise.race([exited, new Promise(resolve => { setTimeout(resolve, 2000).unref() })])
      }
      if (connector === child) throw Error('旧连接器没有确认退出，已暂停派发。可在 Agent 设置中重试')
    } finally {
      clearTimeout(timer)
      child.off('exit', onExit)
      child.off('message', onMessage)
    }
  }
}
async function stop() {
  clearTimeout(saveStateTimer)
  saveWindowState()
  try { globalShortcut.unregisterAll() } catch {}
  await restarting?.catch(() => {})
  await stopConnector(true)
  if (workbench) await workbench.close()
  tray?.destroy()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', show)
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    if (allowExit) return
    event.preventDefault()
    if (closing) return
    closing = true
    void stop().catch(error => console.error('关闭工作台失败', error)).finally(() => {
      allowExit = true
      app.quit()
    })
  })
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('无法打开小毛球', error.message)
    app.quit()
  })
}
