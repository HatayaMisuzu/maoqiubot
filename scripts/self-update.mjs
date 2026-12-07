import { spawn } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { transfer } from './backup.ts'

function formatStamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function moveDir(src, dst) {
  mkdirSync(dirname(dst), { recursive: true })
  try {
    renameSync(src, dst)
  } catch (err) {
    if (err?.code !== 'EXDEV' && err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err
    cpSync(src, dst, { recursive: true, force: false, errorOnExist: true })
    rmSync(src, { recursive: true, force: true })
  }
}

function copyDir(src, dst) {
  mkdirSync(dirname(dst), { recursive: true })
  cpSync(src, dst, { recursive: true, force: false, errorOnExist: true })
}

async function waitForHealth(healthUrl, timeoutMs, childRef) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'timeout'
  while (Date.now() < deadline) {
    if (childRef && childRef.exitCode !== null) {
      return { ok: false, error: `candidate exited early with code ${childRef.exitCode}` }
    }
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) })
      if (res.ok || res.status === 401) {
        // 200 or 401 (auth-gated endpoint) proves HTTP host booted and is responding.
        return { ok: true, status: res.status }
      }
      lastError = `HTTP ${res.status}`
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
    }
    await new Promise(r => setTimeout(r, 200))
  }
  return { ok: false, error: lastError }
}

function stopChild(child) {
  return new Promise(resolveStop => {
    if (!child || child.exitCode !== null) return resolveStop()
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      resolveStop()
    }, 3000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveStop()
    })
    try { child.kill('SIGTERM') } catch {
      clearTimeout(timer)
      resolveStop()
    }
  })
}

/**
 * Safe out-of-process self-update switch & automatic rollback mechanism:
 * 1. Backs up current dataDir (using `scripts/backup.ts` `transfer()` if `workbench.sqlite` exists, otherwise snapshot copy).
 * 2. Moves current `stableDir` to `backupRoot/stable-prev-<stamp>` and switches `candidateDir` into `stableDir`.
 * 3. Runs a real startup + HTTP health check against the switched bundle.
 * 4. If the candidate fails to boot or fails health check:
 *    - Stops the failed candidate;
 *    - Moves the broken bundle to `backupRoot/failed-candidate-<stamp>`;
 *    - Restores `stable-prev-<stamp>` back to `stableDir`;
 *    - Preserves any post-update `dataDir` changes into `backupRoot/post-update-data-<stamp>` (never discarding newer user data)
 *      and restores the matched pre-update data backup;
 *    - Verifies the restored stable bundle passes health check.
 */
export async function runSelfUpdate(opts) {
  const stableDir = resolve(opts.stableDir)
  const candidateDir = resolve(opts.candidateDir)
  const dataDir = resolve(opts.dataDir)
  const backupRoot = resolve(opts.backupRoot)
  const stamp = opts.stamp || formatStamp()
  const healthTimeoutMs = Math.max(1500, Number(opts.healthTimeoutMs) || 12000)

  if (!existsSync(stableDir) || !lstatSync(stableDir).isDirectory()) {
    throw Error(`稳定版目录不存在：${stableDir}`)
  }
  if (!existsSync(candidateDir) || !lstatSync(candidateDir).isDirectory() || readdirSync(candidateDir).length === 0) {
    throw Error(`候选包目录不存在或为空：${candidateDir}`)
  }
  if (stableDir === candidateDir) {
    throw Error('稳定版目录与候选包目录不能相同')
  }

  mkdirSync(backupRoot, { recursive: true })
  const dataBackupDir = join(backupRoot, `data-before-${stamp}`)
  const prevStableDir = join(backupRoot, `stable-prev-${stamp}`)
  const failedCandidateDir = join(backupRoot, `failed-candidate-${stamp}`)
  const postUpdateDataDir = join(backupRoot, `post-update-data-${stamp}`)

  // 1. Back up current data directory before touching anything
  if (existsSync(join(dataDir, 'workbench.sqlite'))) {
    transfer(dataDir, dataBackupDir, false, { includeAccess: true })
  } else if (existsSync(dataDir)) {
    copyDir(dataDir, dataBackupDir)
  } else {
    mkdirSync(dataDir, { recursive: true })
    copyDir(dataDir, dataBackupDir)
  }

  const probeBundle = async (bundleDir, checkDataDir) => {
    if (typeof opts.customHealthCheck === 'function') {
      return await opts.customHealthCheck(bundleDir, checkDataDir)
    }
    const command = opts.command || process.execPath
    const args = typeof opts.buildArgs === 'function'
      ? opts.buildArgs(bundleDir, checkDataDir)
      : (opts.args || [join(bundleDir, 'entry.mjs')])
    const env = {
      ...process.env,
      ...(opts.env || {}),
      MAOQIU_DATA: checkDataDir
    }
    const child = spawn(command, args, { cwd: bundleDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-2000) })
    try {
      const health = await waitForHealth(opts.healthUrl, healthTimeoutMs, child)
      return { ...health, stderr: stderr.trim() || undefined }
    } finally {
      await stopChild(child)
    }
  }

  // 2. Switch stable -> prevStable, candidate -> stable
  moveDir(stableDir, prevStableDir)
  try {
    if (opts.copyCandidate === true) {
      copyDir(candidateDir, stableDir)
    } else {
      moveDir(candidateDir, stableDir)
    }
  } catch (err) {
    // Immediate recovery if switch itself failed
    if (!existsSync(stableDir) && existsSync(prevStableDir)) {
      moveDir(prevStableDir, stableDir)
    }
    throw err
  }

  // 3. Health-check the newly switched candidate
  const candidateHealth = await probeBundle(stableDir, dataDir)
  if (candidateHealth.ok) {
    const receipt = {
      status: 'updated',
      stamp,
      stableDir,
      previousStableBackup: prevStableDir,
      dataBackupDir,
      candidateHealth
    }
    writeFileSync(join(backupRoot, `update-receipt-${stamp}.json`), JSON.stringify(receipt, null, 2))
    return receipt
  }

  // 4. Candidate failed -> rollback package & preserve any post-update data before restoring matched data backup
  moveDir(stableDir, failedCandidateDir)
  moveDir(prevStableDir, stableDir)

  let dataRolledBack = false
  if (existsSync(dataDir)) {
    moveDir(dataDir, postUpdateDataDir)
  }
  if (existsSync(join(dataBackupDir, 'workbench.sqlite'))) {
    transfer(dataBackupDir, dataDir, true)
    dataRolledBack = true
  } else if (existsSync(dataBackupDir)) {
    copyDir(dataBackupDir, dataDir)
    dataRolledBack = true
  }

  // 5. Verify restored stable bundle starts cleanly
  const rollbackHealth = await probeBundle(stableDir, dataDir)
  const receipt = {
    status: rollbackHealth.ok ? 'rolled_back' : 'rollback_failed',
    stamp,
    stableDir,
    failedCandidateDir,
    dataBackupDir,
    preservedPostUpdateDataDir: postUpdateDataDir,
    dataRolledBack,
    candidateHealth,
    rollbackHealth
  }
  writeFileSync(join(backupRoot, `update-receipt-${stamp}.json`), JSON.stringify(receipt, null, 2))
  return receipt
}

// CLI entrypoint
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = new Map()
  for (let i = 2; i < process.argv.length; i++) {
    const key = process.argv[i]
    if (key.startsWith('--') && i + 1 < process.argv.length) {
      args.set(key.slice(2), process.argv[++i])
    }
  }
  const stableDir = args.get('stable')
  const candidateDir = args.get('candidate')
  const dataDir = args.get('data')
  const backupRoot = args.get('backup-root')
  const healthUrl = args.get('health-url') || 'http://127.0.0.1:4317/api/v1/events/latest'
  const entry = args.get('entry')
  if (!stableDir || !candidateDir || !dataDir || !backupRoot) {
    console.error('用法: node scripts/self-update.mjs --stable <dir> --candidate <dir> --data <dir> --backup-root <dir> [--health-url <url>] [--entry <rel-entry>]')
    process.exit(1)
  }
  const receipt = await runSelfUpdate({
    stableDir,
    candidateDir,
    dataDir,
    backupRoot,
    healthUrl,
    copyCandidate: args.get('copy-candidate') === '1',
    buildArgs: entry ? (bundleDir => [join(bundleDir, entry)]) : undefined
  })
  console.log(JSON.stringify(receipt, null, 2))
  if (receipt.status === 'rollback_failed') process.exit(2)
}
