const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { basename, dirname, isAbsolute, join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { fileDigest, runtimeStatus, verifyCandidate, installedReleases, releasePath, verifyDependencies, validRelease } = require('./release-layout.cjs')
const { disableSupervisor, isPaused, setPaused, supervise, supervisorStatus } = require('./supervisor.cjs')

async function startDetached(file, args, env, cwd, logFile, windowsHide = true) {
  const log = logFile ? openSync(logFile, 'w') : undefined
  try {
    const child = spawn(file, args, { cwd, env, detached: true, windowsHide,
      stdio: ['ignore', log ?? 'ignore', log ?? 'ignore'] })
    await once(child, 'spawn')
    child.unref()
    return child
  } finally {
    if (log !== undefined) closeSync(log)
  }
}

async function main() {
  const [root, action = 'open', ...rest] = process.argv.slice(2)
  if (action === 'migrate-credentials' ? rest.length !== 1 || !isAbsolute(rest[0]) :
      action === 'update' ? rest.length !== 1 || !validRelease(rest[0]) :
      action === 'notifications' ? rest.length !== 1 || !['enable', 'disable', 'status', 'test'].includes(rest[0]) :
      rest.length || !['open', 'background', 'supervise', 'disable-supervision', 'recover', 'repair-update', 'status', 'diagnostics', 'candidates', 'stop', 'close-ui', 'backup', 'backup-daily'].includes(action)) {
    throw Error('用法：MaoQiu.exe [open|background|supervise|status|diagnostics|candidates|stop|close-ui|backup|backup-daily|repair-update|update <候选版本>|migrate-credentials <旧 Electron 配置绝对路径>|notifications <enable|disable|status|test>]')
  }
  if (existsSync(join(root, 'runtime-maintenance.json')) && !['status', 'disable-supervision', 'stop'].includes(action))
    throw Error('运行时正在维护或需要恢复，请先用独立维护脚本执行 repair')
  const selection = join(root, 'current')
  const updatingFile = join(root, 'updating.json')
  const dataDir = join(root, 'data')
  const electron = join(root, 'runtime', 'electron', 'electron.exe')

  function readSelectedRelease() {
    const selected = readFileSync(selection, 'utf8').trim()
    if (!validRelease(selected)) throw Error('安装目录中的业务版本无效')
    return selected
  }

  function readUpdatingState() {
    if (!existsSync(updatingFile)) return null
    try {
      const parsed = JSON.parse(readFileSync(updatingFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : { corrupt: true }
    } catch {
      return { corrupt: true }
    }
  }

  function writeUpdatingState(state) {
    const tmp = join(root, `updating-${randomUUID()}.tmp`)
    writeFileSync(tmp, JSON.stringify(state) + '\n', { flag: 'wx', flush: true })
    try {
      renameSync(tmp, updatingFile)
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  function isRollbackDirectory(dir) {
    return typeof dir === 'string' && /^update-rollback-[a-zA-Z0-9]+$/.test(basename(dir)) &&
      dirname(dir) === root && existsSync(dir) && realpathSync(dir) === join(realpathSync(root), basename(dir))
  }

  function cleanupDirInsideRoot(dirPath) {
    if (!dirPath || !existsSync(dirPath)) return
    try {
      if (dirname(realpathSync(dirPath)) === realpathSync(root)) {
        rmSync(dirPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
      }
    } catch {}
  }

  function select(nextRelease) {
    const next = join(root, `current-${randomUUID()}.tmp`)
    writeFileSync(next, nextRelease + '\n', { flag: 'wx' })
    try {
      renameSync(next, selection)
    } finally {
      rmSync(next, { force: true })
    }
  }

  let release = readSelectedRelease()
  let appRoot = releasePath(root, release)
  if (!appRoot) {
    const staleUpdate = readUpdatingState()
    const fallback = staleUpdate && !staleUpdate.corrupt
      ? (validRelease(staleUpdate.previousRelease) ? staleUpdate.previousRelease : (validRelease(staleUpdate.release) ? staleUpdate.release : null))
      : null
    if (fallback && releasePath(root, fallback)) {
      release = fallback
      appRoot = releasePath(root, fallback)
    }
  }
  if (!appRoot) throw Error('找不到当前业务版本')
  let { installedHostLock, installedHostRequest, sourceRevision } = require(join(appRoot, 'desktop', 'installed-client.cjs'))
  const baseEnv = { ...process.env, MAOQIU_INSTALL_ROOT: root, MAOQIU_DATA: dataDir,
    MAOQIU_WORKSPACE: join(root, 'workspace'), MAOQIU_DESKTOP_PROFILE: join(root, 'desktop-profile') }
  for (const key of ['OWNER_TOKEN', 'NODE_TOKEN', 'MAOQIU_ATTACH_URL', 'MAOQIU_MANAGED_ATTACH',
    'MAOQIU_CONNECTOR_CONFIG', 'MAOQIU_NODE_URL', 'MAOQIU_START_PAUSED', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete baseEnv[key]
  const currentEnv = () => ({ ...baseEnv, MAOQIU_RELEASE: release })

  if (readUpdatingState() && ['backup', 'backup-daily', 'notifications'].includes(action)) throw Error('须先完成更新恢复')
  if (action === 'backup' || action === 'backup-daily') {
    const script = join(appRoot, 'scripts', 'installed-backup.ts')
    if (!existsSync(script)) throw Error('当前业务版本未包含独立安装的备份入口')
    const child = spawnSync(process.execPath, [script, action], { cwd: appRoot, env: currentEnv(), stdio: 'inherit', windowsHide: true })
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
    return
  }
  if (action === 'supervise') return supervise(root, () => installedHostLock(dataDir), safeProcessAlive)
  if (action === 'disable-supervision') {
    disableSupervisor(root)
    return
  }
  if (action === 'recover' && (isPaused(root) || readUpdatingState())) {
    console.log(JSON.stringify({ started: false }))
    return
  }

  async function launchUI(close = false) {
    if (close && !existsSync(electron)) return null
    const args = close ? [appRoot, '--maoqiu-close-ui'] : [appRoot]
    return startDetached(electron, args,
      { ...currentEnv(), MAOQIU_MANAGED_ATTACH: '1' }, appRoot, undefined, close)
  }

  async function runtime(dir, lock) {
    const status = await installedHostRequest(dir, lock)
    if (status.pid !== lock.pid || !validRelease(status.release)) {
      throw Error('数据目录中的宿主身份不匹配')
    }
    return status
  }

  async function readyLock(dir, host) {
    const deadline = Date.now() + 15000
    for (;;) {
      const lock = installedHostLock(dir)
      if (lock?.port) return lock
      if (Date.now() >= deadline || (host && host.exitCode !== null)) throw Error('独立宿主未能启动，请检查日志')
      await delay(100)
    }
  }

  async function waitForExit(pid) {
    const deadline = Date.now() + 10000
    while (safeProcessAlive(pid)) {
      if (Date.now() >= deadline) return false
      await delay(100)
    }
    return true
  }

  async function stopHost(dir, lock, stopAction = 'stop') {
    await runtime(dir, lock)
    await installedHostRequest(dir, lock, stopAction)
    if (!await waitForExit(lock.pid)) throw Error('独立宿主仍在关闭，请稍后查看状态')
  }

  function checkDatabase(file, expected) {
    const actual = databaseVersion(file, true)
    if (expected != null && actual !== expected) throw Error('数据库版本与更新记录不一致')
    return actual
  }

  function rollbackDatabase(state) {
    const target = join(dataDir, 'workbench.sqlite')
    if (installedHostLock(dataDir)) throw Error('恢复前须停止所有写入宿主')
    if (state.hadExistingDb === false && state.dbBackupPath == null && state.dbBackupDir == null &&
        state.fromDbVersion == null && state.dbBackupHash == null) {
      for (const suffix of ['-wal', '-shm', '-journal', '']) rmSync(target + suffix, { force: true })
      return
    }
    const { dbBackupDir, dbBackupPath, fromDbVersion, dbBackupHash } = state
    if (state.hadExistingDb !== true || !isRollbackDirectory(dbBackupDir) ||
        dbBackupPath !== join(dbBackupDir, 'workbench.sqlite') || !existsSync(dbBackupPath) ||
        realpathSync(dbBackupPath) !== join(realpathSync(dbBackupDir), 'workbench.sqlite')) {
      throw Error('缺少或无法确认原库备份，请保留更新目录并检查 updating.json')
    }
    let version
    try {
      if (dbBackupHash && fileDigest(dbBackupPath) !== dbBackupHash) throw Error()
      version = checkDatabase(dbBackupPath, fromDbVersion)
    } catch {
      throw Error('备份校验失败，请检查原库备份、版本与完整性')
    }
    return restoreSqlite(dbBackupPath, target, version, dbBackupHash)
  }

  function refreshSelectedRelease() {
    release = readSelectedRelease()
    appRoot = releasePath(root, release)
    if (!appRoot) throw Error('找不到当前业务版本')
    ;({ installedHostLock, installedHostRequest, sourceRevision } = require(join(appRoot, 'desktop', 'installed-client.cjs')))
  }

  function finishUpdate(state) {
    rmSync(updatingFile, { force: true })
    if (isRollbackDirectory(state.dbBackupDir)) cleanupDirInsideRoot(state.dbBackupDir)
  }

  async function recoverInterruptedUpdate(ownState = null, child = null) {
    const state = ownState ?? readUpdatingState()
    if (!state) return
    if (!ownState && safeProcessAlive(state.pid)) throw Error('另一个更新操作正在进行中，请稍后重试')
    const previous = state.previousRelease ?? state.release
    const { candidate, wasRunning } = state
    if (!validRelease(previous) || !validRelease(candidate) || candidate === previous ||
        typeof wasRunning !== 'boolean' || ![previous, candidate].includes(readSelectedRelease()) ||
        !['preparing', 'stopping', 'validating', 'committing', 'activating', 'committed', 'restoring', 'restored'].includes(state.phase)) {
      throw Error('更新记录无法核对，请保留 updating.json、现有库与备份，停止更新并检查')
    }
    function record(phase) {
      Object.assign(state, { phase, pid: process.pid, error: null })
      writeUpdatingState(state)
    }
    const db = join(dataDir, 'workbench.sqlite')
    try {
      record(state.phase)
      if (state.phase === 'preparing') {
        finishUpdate(state)
        return previous
      }
      // Never terminate an unrelated process based on a stale PID. Give a newly
      // spawned candidate time to publish its authenticated lock.
      let active = installedHostLock(dataDir)
      const candidatePid = child?.pid ?? state.candidatePid
      if (!active?.port && safeProcessAlive(candidatePid)) {
        if (child && child.exitCode === null && state.phase === 'validating' && !active?.port) {
          child.kill()
          if (!await waitForExit(child.pid)) throw Error('候选宿主仍在退出')
        } else {
          active = await readyLock(dataDir, null)
        }
      }
      const live = active ? await runtime(dataDir, active) : null
      if (live && live.release !== candidate && live.release !== previous) throw Error('数据目录由其他版本占用')
      const activated = live?.release === candidate && live.awaitingActivation === false
      // After the activation request, a missing reply and dead process do not
      // prove that the candidate never accepted new writes. Keep the verified
      // candidate and its database together even after a process crash.
      const committed = state.phase === 'committed' || (state.phase === 'activating' && !live) || activated
      const selected = committed ? candidate : previous
      if (!releasePath(root, selected)) throw Error('缺少恢复所需业务版本')
      if (committed) {
        if (live && (!activated || !wasRunning)) throw Error('激活状态与更新记录不一致')
        checkDatabase(db, state.toDbVersion)
        if (readSelectedRelease() !== candidate) select(candidate)
        record('committed')
      } else if (!['stopping', 'restored'].includes(state.phase)) {
        if (live) {
          if (live.release !== candidate || live.awaitingActivation !== true ||
              (candidatePid && candidatePid !== active.pid)) throw Error('有未核对的宿主，请检查运行状态')
          await stopHost(dataDir, active)
          active = null
        }
        if (safeProcessAlive(candidatePid) || installedHostLock(dataDir)) throw Error('候选宿主仍在退出')
        record('restoring')
        await rollbackDatabase(state)
        if (readSelectedRelease() !== previous) select(previous)
        // Persist before restarting. Once an old host can accept new writes,
        // retrying must not replay the restore over them.
        record('restored')
      }
      if (readSelectedRelease() !== selected) throw Error('版本指针核对失败')
      refreshSelectedRelease()
      if (state.hadExistingDb || committed) checkDatabase(db, committed ? state.toDbVersion : state.fromDbVersion)
      if (wasRunning) {
        const restarted = !active && await startHost(selected)
        const ready = await checkHost(dataDir, selected, restarted)
        if ((await runtime(dataDir, ready)).awaitingActivation !== false) throw Error('恢复后的宿主尚未激活')
      } else if (installedHostLock(dataDir)) {
        throw Error('原安装已停机，仍有宿主占用数据目录')
      }
      finishUpdate(state)
      return selected
    } catch (error) {
      state.error = /^[A-Z0-9_]{2,40}$/.test(error.code) ? error.code : 'RECOVERY_FAILED'
      try { writeUpdatingState(state) } catch {}
      throw Error(`更新恢复未完成（${state.error}）：${error.message}。请保留 updating.json 和备份，排除故障后运行 MaoQiu.exe repair-update`)
    }
  }

  async function checkHost(dir, expectedRelease, child) {
    const lock = await readyLock(dir, child)
    const deadline = Date.now() + 12000
    const expectedSource = sourceRevision(releasePath(root, expectedRelease))
    for (;;) {
      const status = await runtime(dir, lock)
      if ((child && lock.pid !== child.pid) || status.release !== expectedRelease ||
          expectedSource?.commit !== status.source?.commit || expectedSource?.dirty !== status.source?.dirty) {
        throw Error('候选版本身份不匹配')
      }
      if (status.connector) break
      if (Date.now() >= deadline) throw Error('候选版本的本机连接器未就绪')
      await delay(100)
    }
    const page = await fetch(`http://127.0.0.1:${lock.port}/`, { signal: AbortSignal.timeout(4000) })
    if (!page.ok || !(await page.text()).includes('id="shell"')) throw Error('候选版本无法提供前端')
    databaseVersion(join(dir, 'workbench.sqlite'), true)
    return lock
  }

  function startHost(version, paused = false) {
    const cwd = releasePath(root, version)
    if (!cwd) throw Error('找不到要启动的业务版本')
    verifyDependencies(dirname(cwd))
    return startDetached(process.execPath, [join(cwd, 'scripts', 'installed-host.ts')], {
      ...baseEnv, MAOQIU_RELEASE: version, ...(paused ? { MAOQIU_START_PAUSED: '1' } : {})
    }, cwd, join(root, 'host-startup.log'))
  }

  async function activate(dir, lock) {
    const deadline = Date.now() + 3000
    let lastError
    for (;;) {
      try {
        await installedHostRequest(dir, lock, 'activate')
        return
      } catch (error) {
        lastError = error
        const status = await runtime(dir, lock).catch(() => null)
        if (status?.handingOff === false) return
        if (!status?.awaitingActivation || Date.now() >= deadline) throw lastError
        await delay(200)
      }
    }
  }

  if (action === 'notifications') {
    const notifications = join(appRoot, 'desktop', 'windows-notifications.cjs')
    const mode = rest[0]
    if (mode === 'enable' || mode === 'disable') {
      const profile = mkdtempSync(join(root, 'notification-profile-'))
      try {
        execFileSync(electron, [notifications, mode === 'enable' ? '--enable' : '--disable'], {
          env: { ...currentEnv(), MAOQIU_NOTIFICATION_SHORTCUT: root, MAOQIU_NOTIFICATION_PROFILE: profile },
          timeout: 12000, windowsHide: true, stdio: 'ignore'
        })
      } catch {
        throw Error('无法更改毛球的开始菜单通知快捷方式')
      } finally {
        if (existsSync(profile) && dirname(realpathSync(profile)) === realpathSync(root)) rmSync(profile, { recursive: true })
      }
    }
    const { windowsNotification } = require(notifications)
    const setting = await windowsNotification(root, mode === 'test' ? '毛球后台通知测试' : '')
    console.log(JSON.stringify({ setting, ...(mode === 'test' ? { submitted: setting === 'Enabled' } : {}) }))
    return
  }
  function componentStatus() {
    let required = null
    try { required = JSON.parse(readFileSync(join(appRoot, 'source-revision.json'), 'utf8')).required ?? null } catch {}
    const components = runtimeStatus(root, required)
    const file = join(dataDir, 'workbench.sqlite')
    let database = null
    try { if (existsSync(file)) database = databaseVersion(file) }
    catch { components.mismatches.push('database') }
    if (database !== null && required?.database != null && required.database !== database) components.mismatches.push('database')
    return { ...components, database, compatible: !components.mismatches.length }
  }
  if (action === 'status' || (action === 'diagnostics' && (readUpdatingState() || !installedHostLock(dataDir)?.port))) {
    const lock = installedHostLock(dataDir)
    const upd = readUpdatingState()
    const updating = upd
      ? {
          active: !upd.corrupt && safeProcessAlive(upd.pid),
          interrupted: upd.corrupt || !safeProcessAlive(upd.pid),
          ...(upd.corrupt ? {} : { candidate: upd.candidate, previousRelease: upd.previousRelease ?? upd.release, phase: upd.phase, error: upd.error, wasRunning: upd.wasRunning,
            fromDbVersion: upd.fromDbVersion, toDbVersion: upd.toDbVersion, dbBackupPath: upd.dbBackupPath,
            backupExists: typeof upd.dbBackupPath === 'string' && existsSync(upd.dbBackupPath), preMigrationBackup: upd.preMigrationBackup })
        }
      : null
    console.log(JSON.stringify({
      selectedRelease: release, selectedSource: sourceRevision(appRoot), components: componentStatus(), running: Boolean(lock?.port),
      ...(lock?.port ? { startedAt: lock.startedAt, ...await runtime(dataDir, lock) } : {}),
      ...(updating ? { updating } : {}),
      supervision: supervisorStatus(root, safeProcessAlive)
    }))
    return
  }
  if (action === 'candidates') {
    const candidates = installedReleases(root).filter(entry => entry.release !== release)
      .map(entry => ({ release: entry.release, source: sourceRevision(entry.path) }))
    console.log(JSON.stringify({ selectedRelease: release, candidates }))
    return
  }
  if (action === 'close-ui') {
    await launchUI(true)
    return
  }

  // Recover any previously crashed/interrupted update before running mutating commands
  await recoverInterruptedUpdate()
  if (action === 'repair-update') {
    console.log(JSON.stringify({ selectedRelease: readSelectedRelease(), running: Boolean(installedHostLock(dataDir)?.port) }))
    return
  }

  let lock = installedHostLock(dataDir)
  if (action === 'diagnostics') {
    if (!lock?.port) throw Error('独立宿主尚未就绪，请先查看状态')
    const active = await runtime(dataDir, lock)
    const diagnostics = await installedHostRequest(dataDir, lock, 'diagnostics')
    console.log(JSON.stringify({ ...active, components: componentStatus(), supervision: supervisorStatus(root, safeProcessAlive), ...diagnostics }))
    return
  }
  if (action === 'stop') {
    if (lock && !lock.port) throw Error('独立宿主尚未就绪，请稍后重试')
    const wasPaused = isPaused(root)
    setPaused(root, true)
    try {
      if (lock) await stopHost(dataDir, lock)
    } catch (error) {
      if (!wasPaused && error.status === 409) setPaused(root, false)
      throw error
    }
    return
  }
  if (action === 'migrate-credentials') {
    if (lock) throw Error('迁移凭据前须停止独立宿主')
    const sourceFile = join(rest[0], 'Local State')
    if (!existsSync(sourceFile)) throw Error('旧 Electron 配置目录缺少 Local State')
    const profile = mkdtempSync(join(root, 'credential-profile-'))
    try {
      copyFileSync(sourceFile, join(profile, 'Local State'))
      execFileSync(electron, [join(appRoot, 'desktop', 'launcher', 'migrate-credentials.cjs')], {
        env: { ...currentEnv(), MAOQIU_MIGRATE_PROFILE: profile }, timeout: 25000, windowsHide: true, stdio: 'ignore'
      })
      console.log(JSON.stringify(JSON.parse(readFileSync(join(profile, 'result.json'), 'utf8'))))
    } catch {
      throw Error('无法迁移预览凭据，请确认旧 Electron 配置对应当前 Windows 账户及数据副本')
    } finally {
      if (existsSync(profile) && dirname(realpathSync(profile)) === realpathSync(root)) rmSync(profile, { recursive: true })
    }
    return
  }
  if (action === 'update') {
    if (lock && !lock.port) throw Error('候选更新前须等待当前独立宿主就绪')
    const candidate = rest[0]
    if (candidate === release) throw Error('候选版本已是当前版本')
    const candidateRoot = releasePath(root, candidate)
    if (!candidateRoot) throw Error('候选版本尚未准备')
    verifyDependencies(dirname(candidateRoot))
    const requirements = verifyCandidate(root, candidateRoot)

    // Acquire exclusive update lock (prevents concurrent updates even without native mutex)
    const startedAt = new Date().toISOString()
    let updateState = {
      pid: process.pid,
      release,
      previousRelease: release,
      candidate,
      wasRunning: Boolean(lock),
      phase: 'preparing',
      hadExistingDb: null,
      dbBackupDir: null,
      dbBackupPath: null,
      startedAt
    }
    try {
      writeFileSync(updatingFile, JSON.stringify(updateState) + '\n', { flag: 'wx' })
    } catch (error) {
      if (error.code === 'EEXIST') throw Error('另一个更新操作正在进行中，请稍后重试')
      throw error
    }

    let dbBackupDir = null
    let dbBackupPath = null
    let hadExistingDb = false
    let newHost
    let existingDbVersion = null
    let candidateDbVersion = null
    let preMigrationBackup = null
    const candidateSource = sourceRevision(candidateRoot)
    try {
      // Phase 1: Empty-DB preflight probe + isolated cross-version migration dry-run (never touches real dataDir)
      const script = join(candidateRoot, 'scripts', 'installed-host.ts')
      const probe = mkdtempSync(join(root, 'update-probe-'))
      const probeData = join(probe, 'data')
      mkdirSync(probeData)
      writeFileSync(join(probeData, 'desktop-connector.json'), JSON.stringify({ instances: [], nodeId: 'local', stateDir: join(probeData, 'node-local') }))
      let trial
      let activeProbeData = probeData
      try {
        trial = await startDetached(process.execPath, [script], {
          ...baseEnv, MAOQIU_DATA: probeData, MAOQIU_WORKSPACE: join(probe, 'workspace'),
          MAOQIU_RELEASE: candidate, MAOQIU_START_PAUSED: '1'
        }, candidateRoot, join(probe, 'host-startup.log'))
        const probeLock = await checkHost(probeData, candidate, trial)
        if (!(await runtime(probeData, probeLock)).awaitingActivation) throw Error('候选宿主未进入待激活状态')
        await stopHost(probeData, probeLock)
        trial = null
        candidateDbVersion = databaseVersion(join(probeData, 'workbench.sqlite'), true)
        if (requirements?.database != null && requirements.database !== candidateDbVersion) throw Error('候选数据库版本与兼容清单不一致')
        const existingDB = join(dataDir, 'workbench.sqlite')
        if (existsSync(existingDB)) {
          existingDbVersion = databaseVersion(existingDB, true)
          if (candidateDbVersion < existingDbVersion) {
            throw Error(`候选版本数据库结构（v${candidateDbVersion}）低于当前数据（v${existingDbVersion}），不支持直接降级，请先恢复旧版备份`)
          }
          if (candidateDbVersion > existingDbVersion) {
            // Isolated forward-migration dry-run on a snapshot of the target DB before stopping live host
            const dryRunData = join(probe, 'migration-data')
            activeProbeData = dryRunData
            mkdirSync(dryRunData)
            writeFileSync(join(dryRunData, 'desktop-connector.json'), JSON.stringify({ instances: [], nodeId: 'local', stateDir: join(dryRunData, 'node-local') }))
            snapshotSqlite(existingDB, join(dryRunData, 'workbench.sqlite'))
            trial = await startDetached(process.execPath, [script], {
              ...baseEnv, MAOQIU_DATA: dryRunData, MAOQIU_WORKSPACE: join(probe, 'migration-workspace'),
              MAOQIU_RELEASE: candidate, MAOQIU_START_PAUSED: '1'
            }, candidateRoot, join(probe, 'migration-startup.log'))
            const dryLock = await checkHost(dryRunData, candidate, trial)
            if (!(await runtime(dryRunData, dryLock)).awaitingActivation) throw Error('候选宿主在试迁移阶段未进入待激活状态')
            await stopHost(dryRunData, dryLock)
            trial = null
            const migratedDryVersion = databaseVersion(join(dryRunData, 'workbench.sqlite'), true)
            if (migratedDryVersion !== candidateDbVersion) {
              throw Error(`跨版本试迁移结果不一致（预期 v${candidateDbVersion}，实际 v${migratedDryVersion}）`)
            }
          }
        }
      } catch (error) {
        if (trial && safeProcessAlive(trial.pid)) {
          const probeLock = installedHostLock(activeProbeData)
          if (probeLock?.port && probeLock.pid === trial.pid) await stopHost(activeProbeData, probeLock).catch(() => {})
          if (safeProcessAlive(trial.pid)) trial.kill()
          if (!await waitForExit(trial.pid)) throw Error(`${error.message}。候选进程仍在退出，检查目录：${probe}`)
        }
        const log = join(probe, 'host.log')
        if (existsSync(log)) copyFileSync(log, join(root, 'update-check.log'))
        throw error
      } finally {
        if ((!trial || !safeProcessAlive(trial.pid)) && dirname(realpathSync(probe)) === realpathSync(root)) {
          try {
            rmSync(probe, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
          } catch {
            console.error('候选检查目录暂未清理：' + probe)
          }
        }
      }

      verifyCandidate(root, candidateRoot)
      // Phase 2: Stop active host (if running) and snapshot target DB before touching real dataDir
      const wasRunning = Boolean(lock)
      updateState = { ...updateState, phase: 'stopping' }
      writeUpdatingState(updateState)
      if (wasRunning) {
        if ((await runtime(dataDir, lock)).release !== release) throw Error('已运行独立宿主与当前安装版本不一致')
        await stopHost(dataDir, lock, 'update')
        await launchUI(true)
      }
      if (installedHostLock(dataDir)) throw Error('更新期间数据目录被其他宿主占用')

      const existingDB = join(dataDir, 'workbench.sqlite')
      hadExistingDb = existsSync(existingDB)
      if (hadExistingDb) {
        existingDbVersion = databaseVersion(existingDB, true)
        if (candidateDbVersion !== null && candidateDbVersion < existingDbVersion) {
          throw Error(`候选版本数据库结构（v${candidateDbVersion}）低于当前数据（v${existingDbVersion}），不支持直接降级，请先恢复旧版备份`)
        }
        dbBackupDir = mkdtempSync(join(root, 'update-rollback-'))
        dbBackupPath = join(dbBackupDir, 'workbench.sqlite')
        snapshotSqlite(existingDB, dbBackupPath)
        databaseVersion(dbBackupPath, true)
        if (candidateDbVersion !== null && candidateDbVersion > existingDbVersion) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
          const archiveDir = join(root, 'backups', 'pre-migration', `v${existingDbVersion}-to-v${candidateDbVersion}-${stamp}`)
          mkdirSync(archiveDir, { recursive: true })
          const archiveDb = join(archiveDir, 'workbench.sqlite')
          copyFileSync(dbBackupPath, archiveDb)
          writeFileSync(join(archiveDir, 'migration.json'), JSON.stringify({
            fromRelease: release, toRelease: candidate, fromDbVersion: existingDbVersion, toDbVersion: candidateDbVersion, createdAt: new Date().toISOString()
          }, null, 2) + '\n')
          preMigrationBackup = archiveDir
        }
      }
      updateState = {
        ...updateState,
        wasRunning,
        phase: 'validating',
        hadExistingDb,
        fromDbVersion: existingDbVersion,
        toDbVersion: candidateDbVersion,
        dbBackupDir,
        preMigrationBackup,
        dbBackupHash: hadExistingDb ? fileDigest(dbBackupPath) : null,
        dbBackupPath
      }
      writeUpdatingState(updateState)

      // Phase 3: Real target-data-dir health validation with tasks paused (unified for online AND offline updates)
      newHost = await startHost(candidate, true)
      updateState = { ...updateState, candidatePid: newHost.pid ?? null }
      writeUpdatingState(updateState)
      const candidateLock = await checkHost(dataDir, candidate, newHost)
      if (!(await runtime(dataDir, candidateLock)).awaitingActivation) throw Error('候选宿主未进入待激活状态')
      if (existsSync(existingDB) && candidateDbVersion !== null) {
        const liveVersion = databaseVersion(existingDB, true)
        if (liveVersion !== candidateDbVersion) {
          throw Error(`候选版本迁移后的数据库版本不符（预期 v${candidateDbVersion}，实际 v${liveVersion}）`)
        }
      }

      if (wasRunning) {
        updateState = { ...updateState, phase: 'committing' }
        writeUpdatingState(updateState)
        select(candidate)
        updateState = { ...updateState, phase: 'activating' }
        writeUpdatingState(updateState)
        await activate(dataDir, candidateLock)
        if ((await runtime(dataDir, candidateLock)).awaitingActivation !== false) throw Error('候选激活未确认')
      } else {
        // Offline update: candidate passed real dataDir health check while paused; shut it down cleanly before committing selection
        await stopHost(dataDir, candidateLock)
        if (existsSync(existingDB)) {
          const finalVersion = databaseVersion(existingDB, true)
          if (candidateDbVersion !== null && finalVersion !== candidateDbVersion) {
            throw Error(`候选版本关闭后数据库版本不符（预期 v${candidateDbVersion}，实际 v${finalVersion}）`)
          }
        }
        updateState = { ...updateState, phase: 'committing' }
        writeUpdatingState(updateState)
        select(candidate)
      }
      if (readSelectedRelease() !== candidate) throw Error('版本指针核对失败')
      checkDatabase(existingDB, candidateDbVersion)
      updateState = { ...updateState, phase: 'committed' }
      writeUpdatingState(updateState)
      finishUpdate(updateState)
    } catch (error) {
      const untouched = ['preparing', 'stopping'].includes(updateState.phase)
      const recovered = await recoverInterruptedUpdate(updateState, newHost)
      if (untouched) {
        if (isRollbackDirectory(dbBackupDir)) cleanupDirInsideRoot(dbBackupDir)
        throw error
      }
      if (recovered !== candidate) throw Error(`${error.message}。已恢复版本 ${release}`)
    }
    console.log(JSON.stringify({
      selectedRelease: candidate, previousRelease: release, source: candidateSource,
      ...(existingDbVersion !== null && candidateDbVersion !== null && candidateDbVersion > existingDbVersion
        ? { migratedDatabase: { from: existingDbVersion, to: candidateDbVersion, preMigrationBackup } }
        : {}),
      ...(candidateSource?.dirty ? { warning: '候选版本包含未提交的工作区改动，请注意核对来源提交' } : {})
    }))
    return
  }

  if (lock?.port) {
    const status = await runtime(dataDir, lock)
    // The launcher may have exited before it recorded a validated update.
    if (status.awaitingActivation && status.release !== release) {
      await stopHost(dataDir, lock)
      lock = null
    }
  }
  const host = !lock && await startHost(release)
  lock = await readyLock(dataDir, host).catch(() => { throw Error('独立宿主启动失败。请检查安装目录中的 host.log 和 host-startup.log。') })
  const status = await runtime(dataDir, lock)
  if (status.release !== release) throw Error('已运行独立宿主的版本与安装选择不一致，请先停止宿主')
  if (status.awaitingActivation) {
    await checkHost(dataDir, release, host)
    await activate(dataDir, lock)
  }
  if (action === 'recover') {
    console.log(JSON.stringify({ started: Boolean(host) }))
    return
  }
  setPaused(root, false)
  if (action === 'open') await launchUI()
}

function safeProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'EPERM') return false
    throw error
  }
}

function databaseVersion(file, check = false) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (check) {
      if (db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw Error('SQLite 快速检查失败')
      if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('SQLite 外键一致性检查失败')
    }
    return db.prepare('PRAGMA user_version').get().user_version
  } finally {
    db.close()
  }
}

function snapshotSqlite(sourceFile, destFile) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(sourceFile, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    db.prepare('VACUUM INTO ?').run(destFile)
  } finally {
    db.close()
  }
}

async function restoreSqlite(backupFile, targetFile, version, digest) {
  const tmp = `${targetFile}.restore-${randomUUID()}.tmp`
  try {
    copyFileSync(backupFile, tmp)
    if ((digest && fileDigest(tmp) !== digest) || databaseVersion(tmp, true) !== version) throw Error('备份复制校验失败')
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(`${targetFile}-wal`, { force: true })
        rmSync(`${targetFile}-shm`, { force: true })
        rmSync(`${targetFile}-journal`, { force: true })
        renameSync(tmp, targetFile)
        return
      } catch (error) {
        if ((error.code === 'EPERM' || error.code === 'EBUSY') && attempt < 20) {
          await delay(50)
          continue
        }
        throw error
      }
    }
  } finally {
    rmSync(tmp, { force: true })
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
