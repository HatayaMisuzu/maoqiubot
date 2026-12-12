const { execFile } = require('node:child_process')
const { readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')

const runEntry = promisify(execFile)
const retryDelays = [1000, 3000, 10000, 30000]
const stableFor = 60_000

function pauseMode(root) {
  try { return readFileSync(join(root, 'supervision-paused'), 'utf8') === 'disabled' ? 'disabled' : 'paused' }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

function isPaused(root) {
  return pauseMode(root) !== null
}

function setPaused(root, paused) {
  const file = join(root, 'supervision-paused')
  if (paused) {
    try { writeFileSync(file, '', { flag: 'wx' }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  } else {
    rmSync(file, { force: true })
  }
}

function disableSupervisor(root) {
  writeFileSync(join(root, 'supervision-paused'), 'disabled')
}

function safeAlive(pid, processAlive) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    return processAlive(pid)
  } catch (error) {
    if (error?.code === 'EPERM') return false
    throw error
  }
}

function isUpdating(root, processAlive) {
  let info
  try { info = JSON.parse(readFileSync(join(root, 'updating.json'), 'utf8')) }
  catch (error) { return error.code !== 'ENOENT' }
  return Boolean(info?.phase) || safeAlive(info?.pid, processAlive)
}

function supervisorStatus(root, processAlive) {
  const paused = isPaused(root)
  let last
  try { last = JSON.parse(readFileSync(join(root, 'supervisor.json'), 'utf8')) }
  catch {}
  if (!safeAlive(last?.pid, processAlive))
    return { state: 'inactive', paused }
  return { ...last, paused, ...(paused ? { state: 'paused', retryAt: null } : {}) }
}

async function supervise(root, readHostLock, processAlive) {
  const stateFile = join(root, 'supervisor.json')
  const startedAt = new Date().toISOString()
  let previousState
  let attempts = 0
  let retryAt = 0
  let runningPid
  let seenRunningAt
  let lastFailure = null
  function publish(state) {
    const snapshot = JSON.stringify({
      pid: process.pid, startedAt, state, attempts, lastFailure,
      retryAt: retryAt ? new Date(retryAt).toISOString() : null
    }) + '\n'
    if (snapshot === previousState) return
    const pending = join(root, `supervisor-${process.pid}.tmp`)
    try {
      writeFileSync(pending, snapshot)
      renameSync(pending, stateFile)
      previousState = snapshot
    } finally {
      rmSync(pending, { force: true })
    }
  }
  function retry(reason) {
    lastFailure = { reason, at: new Date().toISOString() }
    if (attempts >= retryDelays.length) retryAt = 0
    else retryAt = Date.now() + retryDelays[attempts]
  }

  while (processAlive(process.ppid)) {
    const requested = pauseMode(root)
    if (requested === 'disabled') return
    if (requested === 'paused') {
      retryAt = 0
      attempts = 0
      runningPid = undefined
      publish('paused')
      await delay(1000)
      continue
    }
    if (isUpdating(root, processAlive)) {
      retryAt = 0
      runningPid = undefined
      publish('updating')
      await delay(500)
      continue
    }
    const lock = readHostLock()
    if (lock?.port) {
      if (lock.pid !== runningPid) seenRunningAt = Date.now()
      runningPid = lock.pid
      retryAt = 0
      if (Date.now() - seenRunningAt > stableFor) attempts = 0
      publish('watching')
      await delay(1000)
      continue
    }
    if (runningPid) {
      runningPid = undefined
      retry('宿主进程已退出')
    }
    if (attempts >= retryDelays.length) {
      publish('needsAttention')
      await delay(1000)
      continue
    }
    if (Date.now() < retryAt) {
      publish('backoff')
      await delay(1000)
      continue
    }
    retryAt = 0
    publish('starting')
    try {
      const { stdout } = await runEntry(join(root, 'MaoQiu.exe'), ['recover'], { windowsHide: true, timeout: 90_000 })
      if (JSON.parse(stdout).started) attempts++
      // The host can exit between the recovery command and the next observation.
      if (!isPaused(root) && !readHostLock()?.port) retry('宿主启动后未保持运行')
    } catch {
      if (!isPaused(root)) {
        attempts++
        retry('宿主启动失败，请查看 host.log')
      }
    }
    await delay(1000)
  }
}

module.exports = { disableSupervisor, isPaused, isUpdating, setPaused, supervise, supervisorStatus }
