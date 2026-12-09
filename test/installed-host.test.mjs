import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openDatabase } from '../server/db/index.ts'
import {
  migrateElectronCredentialsForIndependentHost,
  requireIndependentWindowsSecrets,
  secretProtectionMode,
  unprotectLocalSecret
} from '../server/db/secret-protection.ts'
import { startServer } from '../server/index.ts'
import { buildWindowsIconSyso, buildWindowsIconSysoFromFile } from '../scripts/win-icon-syso.mjs'

const require = createRequire(import.meta.url)
const { installedReleases, productionPackages, releasePath, validRelease, verifyDependencies } =
  require('../desktop/launcher/release-layout.cjs')
const { disableSupervisor, isPaused, isUpdating, setPaused, supervisorStatus } =
  require('../desktop/launcher/supervisor.cjs')
const { installedHostLock, sourceRevision } = require('../desktop/installed-client.cjs')
const { notificationApp } = require('../desktop/windows-notifications.cjs')

test('release-layout validates tags, discovers releases across dependency roots, and verifies lockfile', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  assert.equal(validRelease('6a02775c1c2f-preview'), true)
  assert.equal(validRelease('v1'), true)
  assert.equal(validRelease('../escape'), false)
  assert.equal(validRelease('UpperCase'), false)
  assert.equal(validRelease('-leading'), false)
  assert.equal(validRelease('a'.repeat(65)), false)

  const appRel = join(root, 'app', 'rel-1')
  const depRel = join(root, 'dependencies', 'bucket-a', 'rel-2')
  const ignoredRel = join(root, 'app', 'incomplete')
  for (const dir of [join(appRel, 'scripts'), join(depRel, 'scripts'), ignoredRel]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(appRel, 'scripts', 'installed-host.ts'), '')
  writeFileSync(join(depRel, 'scripts', 'installed-host.ts'), '')

  const found = installedReleases(root).map(entry => entry.release).sort()
  assert.deepEqual(found, ['rel-1', 'rel-2'])
  assert.equal(releasePath(root, 'rel-1'), appRel)
  assert.equal(releasePath(root, 'rel-2'), depRel)
  assert.equal(releasePath(root, 'missing'), undefined)

  // Duplicate release across roots must be rejected
  const dupRel = join(root, 'dependencies', 'bucket-a', 'rel-1')
  mkdirSync(join(dupRel, 'scripts'), { recursive: true })
  writeFileSync(join(dupRel, 'scripts', 'installed-host.ts'), '')
  assert.throws(() => releasePath(root, 'rel-1'), /重复的业务版本/)

  // Lockfile verification
  const depRoot = join(root, 'app')
  const lock = {
    packages: {
      '': {},
      'node_modules/prod-pkg': { version: '1.2.3' },
      'node_modules/dev-pkg': { version: '9.9.9', dev: true },
      'node_modules/opt-pkg': { version: '0.1.0', optional: true }
    }
  }
  assert.deepEqual(productionPackages(lock).map(([name]) => name), ['node_modules/prod-pkg', 'node_modules/opt-pkg'])
  mkdirSync(join(depRoot, 'node_modules', 'prod-pkg'), { recursive: true })
  writeFileSync(join(depRoot, 'node_modules', 'prod-pkg', 'package.json'), JSON.stringify({ version: '1.2.3' }))
  assert.doesNotThrow(() => verifyDependencies(depRoot, lock))

  // Version mismatch rejected
  writeFileSync(join(depRoot, 'node_modules', 'prod-pkg', 'package.json'), JSON.stringify({ version: '1.2.4' }))
  assert.throws(() => verifyDependencies(depRoot, lock), /依赖版本与锁文件不一致/)

  // Path traversal rejected
  assert.throws(
    () => verifyDependencies(depRoot, { packages: { 'node_modules/../evil': { version: '1.0.0' } } }),
    /安装路径无效/
  )
})

test('supervisor handles pause/disable states, EPERM PID reuse, and updating marker coordination', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-sup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  assert.equal(isPaused(root), false)
  setPaused(root, true)
  assert.equal(isPaused(root), true)
  disableSupervisor(root)
  assert.equal(isPaused(root), true)
  assert.equal(readFileSync(join(root, 'supervision-paused'), 'utf8'), 'disabled')
  setPaused(root, false)
  assert.equal(isPaused(root), false)

  // EPERM on PID reuse after reboot must report inactive instead of throwing
  writeFileSync(join(root, 'supervisor.json'), JSON.stringify({ pid: 4, state: 'watching' }))
  const epermAlive = () => {
    throw Object.assign(Error('EPERM'), { code: 'EPERM' })
  }
  assert.deepEqual(supervisorStatus(root, epermAlive), { state: 'inactive', paused: false })

  // Live supervisor status reflects pause override
  writeFileSync(join(root, 'supervisor.json'), JSON.stringify({ pid: process.pid, state: 'watching', retryAt: '2026-01-01T00:00:00Z' }))
  assert.equal(supervisorStatus(root, () => true).state, 'watching')
  setPaused(root, true)
  const pausedView = supervisorStatus(root, () => true)
  assert.equal(pausedView.state, 'paused')
  assert.equal(pausedView.paused, true)
  assert.equal(pausedView.retryAt, null)

  // Updating marker coordination
  assert.equal(isUpdating(root, () => true), false)
  writeFileSync(join(root, 'updating.json'), JSON.stringify({ pid: process.pid }))
  assert.equal(isUpdating(root, () => true), true)
  assert.equal(isUpdating(root, () => false), false)
  assert.equal(isUpdating(root, epermAlive), false)
})

test('installed-client validates sourceRevision, host lock, and per-install notification AUMID', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-client-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  assert.equal(sourceRevision(root), null)
  const commit = '6a02775c1c2fd67b56b93ce98062ad12424ce8d1'
  writeFileSync(join(root, 'source-revision.json'), JSON.stringify({ commit, dirty: false }))
  assert.deepEqual(sourceRevision(root), { commit, dirty: false })
  writeFileSync(join(root, 'source-revision.json'), JSON.stringify({ commit: 'short', dirty: false }))
  assert.equal(sourceRevision(root), null)

  assert.equal(installedHostLock(root), null)
  writeFileSync(join(root, 'host.lock'), JSON.stringify({ host: '127.0.0.1', pid: process.pid, port: 4317, startedAt: new Date().toISOString() }))
  assert.equal(installedHostLock(root)?.pid, process.pid)
  writeFileSync(join(root, 'host.lock'), JSON.stringify({ host: '0.0.0.0', pid: process.pid, port: 4317 }))
  assert.equal(installedHostLock(root), null)

  const appA = notificationApp(join(root, 'a'))
  const appB = notificationApp(join(root, 'b'))
  assert.match(appA.id, /^local\.xiaomaoqiu\.workbench\.[0-9a-f]{12}$/)
  assert.notEqual(appA.id, appB.id)
})

test('startServer installedHost supports paused startup, diagnostics, desktop bridge parity, and handoff communication', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-host-api-'))
  const desktopStatus = { connectorRunning: true, instances: [] }
  const app = startServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    chat: false,
    desktop: {
      status: () => desktopStatus,
      save: () => ({ ok: true }),
      restart: async () => ({ connectorRunning: true }),
      openPath: async () => ''
    },
    installedHost: {
      release: 'test-release-1',
      source: { commit: '6a02775c1c2fd67b56b93ce98062ad12424ce8d1', dirty: false },
      startPaused: true,
      prepareStop: async () => () => {}
    }
  })
  try {
    await once(app.server, 'listening')
    const { port } = app.server.address()
    const base = `http://127.0.0.1:${port}/api/v1`
    const token = app.auth.cfg.ownerToken
    const req = async (path, body, authToken = token) => {
      const res = await fetch(base + path, {
        headers: {
          ...(authToken ? { authorization: 'Bearer ' + authToken } : {}),
          'content-type': 'application/json'
        },
        ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {})
      })
      return { status: res.status, data: await res.json().catch(() => null) }
    }

    // Installed host endpoint requires owner Bearer token
    assert.equal((await req('/runtime/installed', undefined, '')).status, 401)
    const status = await req('/runtime/installed')
    assert.equal(status.status, 200)
    assert.equal(status.data.release, 'test-release-1')
    assert.equal(status.data.awaitingActivation, true)
    assert.equal(status.data.handingOff, true)

    // Paused host rejects normal business requests and login until activated
    assert.equal((await req('/projects')).status, 503)
    assert.equal((await req('/runtime/installed', { action: 'login' })).status, 503)
    // Activate requires connected local connector
    assert.equal((await req('/runtime/installed', { action: 'activate' })).status, 409)

    // Diagnostics endpoint returns structured summary while paused
    const diag = await req('/runtime/installed', { action: 'diagnostics' })
    assert.equal(diag.status, 200)
    assert.ok(Array.isArray(diag.data.workers))
    assert.ok(Array.isArray(diag.data.runs))
    assert.ok(Array.isArray(diag.data.automations))
    assert.ok(Array.isArray(diag.data.goals))
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }

  const activeDir = mkdtempSync(join(tmpdir(), 'maoqiu-host-active-'))
  const active = startServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: activeDir,
    chat: false,
    desktop: {
      status: () => desktopStatus,
      save: () => ({ ok: true }),
      restart: async () => ({ connectorRunning: true }),
      openPath: async () => ''
    },
    installedHost: {
      release: 'test-release-2',
      source: { commit: '6a02775c1c2fd67b56b93ce98062ad12424ce8d1', dirty: false },
      startPaused: false,
      prepareStop: async () => () => {}
    }
  })
  try {
    await once(active.server, 'listening')
    const activeBase = `http://127.0.0.1:${active.server.address().port}/api/v1`
    const activeToken = active.auth.cfg.ownerToken

    // Desktop bridge is not registered as an Electron secret protector
    if (process.platform === 'win32' && process.env.MAOQIU_DISABLE_DPAPI !== '1') {
      assert.equal(secretProtectionMode(activeDir), 'win_dpapi')
    }

    // /workbench/config includes desktop connector status from bridge
    const cfgRes = await fetch(activeBase + '/workbench/config', {
      headers: { authorization: 'Bearer ' + activeToken }
    })
    assert.equal(cfgRes.status, 200)
    const cfg = await cfgRes.json()
    assert.deepEqual(cfg.desktop, desktopStatus)

    // During handoff, owner requests return 503 while an active run's communication grant is allowed through
    assert.equal(active.canHandoff(), true)
    const nowIso = new Date().toISOString()
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    active.db.prepare("INSERT INTO instances(id,nodeId,adapterKey,name,workspaceRef) VALUES('inst-1','local','codex','Codex','/tmp')").run()
    active.db.prepare("INSERT INTO threads(id,instanceId,title,createdAt) VALUES('th-1','inst-1','T',?)").run(nowIso)
    active.db.prepare("INSERT INTO tasks(id,originThreadId,workThreadId,instanceId,goal,brief,status,createdAt) VALUES('task-1','th-1','th-1','inst-1','G','{}','running',?)").run(nowIso)
    active.db.prepare("INSERT INTO runs(id,threadId,taskId,instanceId,status,createdAt) VALUES('run-1','th-1','task-1','inst-1','running',?)").run(nowIso)
    const commToken = 'comm-handoff-token-1234567890'
    const tokenHash = createHash('sha256').update(commToken).digest('hex')
    active.db.prepare("INSERT INTO communication_grants(runId,token,tokenHash,expiresAt) VALUES('run-1',?,?,?)").run(commToken, tokenHash, expiresAt)
    assert.equal(active.canHandoff(), false, 'active running run must block handoff')

    active.setHandoff(true)
    const blockedOwner = await fetch(activeBase + '/projects', {
      headers: { authorization: 'Bearer ' + activeToken }
    })
    assert.equal(blockedOwner.status, 503)

    const commRes = await fetch(activeBase + '/runs/run-1/communication', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + commToken, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'delivery', text: 'final report during handoff', requestId: 'req-handoff-1' })
    })
    assert.equal(commRes.status, 200, 'in-flight run communication must succeed during handoff')

    active.db.prepare("UPDATE runs SET status='completed' WHERE id='run-1'").run()
    assert.equal(active.canHandoff(), true, 'completed run unblocks handoff')
    active.setHandoff(false)
  } finally {
    await active.close()
    rmSync(activeDir, { recursive: true, force: true })
  }
})

test('independent host DPAPI secret protection rejects legacy Electron secrets and migrates top-level + header secrets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-dpapi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  if (process.platform !== 'win32' || process.env.MAOQIU_DISABLE_DPAPI === '1') {
    assert.throws(() => requireIndependentWindowsSecrets(dir), /Windows DPAPI/)
    return
  }

  writeFileSync(
    join(dir, 'chat-model-keys.json'),
    JSON.stringify({
      primary: {
        protected: 'electron_safe_storage',
        ciphertext: Buffer.from('enc:api-key-123').toString('base64'),
        secretHeaders: {
          'x-custom': {
            protected: 'electron_safe_storage',
            ciphertext: Buffer.from('enc:header-456').toString('base64')
          }
        }
      }
    })
  )

  assert.throws(() => requireIndependentWindowsSecrets(dir), /迁移已保存的凭据/)
  const converted = migrateElectronCredentialsForIndependentHost(dir, b64 => {
    const raw = Buffer.from(b64, 'base64').toString('utf8')
    assert.ok(raw.startsWith('enc:'))
    return raw.slice(4)
  })
  assert.equal(converted, 2)
  // Idempotent on second run
  assert.equal(migrateElectronCredentialsForIndependentHost(dir, () => { throw Error('should not decrypt again') }), 0)
  assert.doesNotThrow(() => requireIndependentWindowsSecrets(dir))

  const saved = JSON.parse(readFileSync(join(dir, 'chat-model-keys.json'), 'utf8'))
  assert.equal(saved.primary.protected, 'win_dpapi')
  assert.equal(unprotectLocalSecret(dir, saved.primary), 'api-key-123')
  assert.equal(saved.primary.secretHeaders['x-custom'].protected, 'win_dpapi')
  assert.equal(unprotectLocalSecret(dir, saved.primary.secretHeaders['x-custom']), 'header-456')
})

test('installed-backup creates manual and daily snapshots, reuses same-day copy, and prunes beyond 14 daily copies', t => {
  const install = mkdtempSync(join(tmpdir(), 'maoqiu-inst-backup-'))
  t.after(() => rmSync(install, { recursive: true, force: true }))

  const dataDir = join(install, 'data')
  const workspace = join(install, 'workspace')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const db = openDatabase(dataDir)
  db.close()
  writeFileSync(join(dataDir, 'access.local.json'), JSON.stringify({ ownerToken: 'secret-token-value-123456' }))

  const env = { ...process.env, MAOQIU_INSTALL_ROOT: install, MAOQIU_DATA: dataDir, MAOQIU_WORKSPACE: workspace }
  const runBackup = kind =>
    JSON.parse(execFileSync(process.execPath, ['scripts/installed-backup.ts', kind], { encoding: 'utf8', env, windowsHide: true }))

  const manual = runBackup('backup')
  assert.equal(manual.operation, 'backup')
  assert.equal(readdirSync(join(install, 'backups', 'manual')).length, 1)
  assert.equal(readdirSync(manual.directory).includes('access.local.json'), false)

  // Seed 16 valid older daily snapshots to test 14-copy retention
  const dailyRoot = join(install, 'backups', 'daily')
  mkdirSync(dailyRoot, { recursive: true })
  const validManifest = JSON.stringify({ version: 1, includedAccess: false, dbSha256: 'a'.repeat(64) })
  for (let day = 1; day <= 16; day++) {
    const dir = join(dailyRoot, `2025-01-${String(day).padStart(2, '0')}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'backup.json'), validManifest)
    writeFileSync(join(dir, 'workbench.sqlite'), '')
  }

  const daily1 = runBackup('backup-daily')
  assert.equal(daily1.operation, 'backup')
  assert.equal(daily1.alreadySaved, undefined)
  const remaining = readdirSync(dailyRoot).sort()
  assert.equal(remaining.length, 14)
  assert.equal(remaining.includes('2025-01-01'), false)
  assert.equal(remaining.includes('2025-01-02'), false)
  assert.equal(remaining.includes('2025-01-03'), false)
  assert.equal(remaining.includes('2025-01-04'), true)

  // Re-running on same day reuses existing snapshot without overwriting
  const daily2 = runBackup('backup-daily')
  assert.equal(daily2.alreadySaved, true)
  // Manual backup untouched
  assert.equal(readdirSync(join(install, 'backups', 'manual')).length, 1)
})

test('win-icon-syso generates valid x86_64 COFF .rsrc object from desktop/icon.ico', () => {
  const syso = buildWindowsIconSysoFromFile('desktop/icon.ico')
  assert.equal(syso.readUInt16LE(0), 0x8664, 'COFF machine must be AMD64')
  assert.equal(syso.readUInt16LE(2), 1, 'COFF must have 1 section (.rsrc)')
  assert.equal(syso.subarray(20, 25).toString('ascii'), '.rsrc')
  const relocCount = syso.readUInt16LE(20 + 32)
  assert.equal(relocCount, 10, '9 icon images + 1 RT_GROUP_ICON = 10 relocations')
  assert.throws(() => buildWindowsIconSyso(Buffer.alloc(10)), /无效的 ICO 文件/)
})
