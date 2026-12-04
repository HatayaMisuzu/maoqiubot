import { spawn } from 'node:child_process'

/** Runs only a caller-selected reviewed executable with an argv vector, never a shell. */
export function run(executable, args, { cwd, signal, env = {}, timeoutMs = 60_000, maxBytes = 2_000_000, binary = false } = {}) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const safeEnv = {}
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'LANG']) {
      if (process.env[key]) safeEnv[key] = process.env[key]
    }
    const child = spawn(executable, args, {
      cwd, env: { ...safeEnv, ...env }, shell: false, windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const chunks = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let ownershipDenied = false
    let failure
    let terminating = Promise.resolve()
    const stop = error => {
      if (failure) return
      failure = error
      if (!child.pid) { child.kill(); return }
      if (process.platform === 'win32') {
        terminating = new Promise(resolve => {
          const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          killer.once('error', () => { child.kill(); resolve() })
          killer.once('close', () => resolve())
        })
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }
    const abort = () => stop(signal.reason ?? new Error('operation cancelled'))
    const timer = setTimeout(() => stop(new Error('CLI operation timed out')), timeoutMs)
    timer.unref()
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', data => {
      stdoutBytes += data.length
      if (stdoutBytes + stderrBytes > maxBytes) stop(new Error('CLI output exceeded the limit'))
      else chunks.push(data)
    })
    child.stderr.on('data', data => {
      // Do not retain CLI diagnostics: they may contain paths or provider material.
      stderrBytes += data.length
      if (data.toString('utf8').includes('lchown') && data.toString('utf8').includes('operation not permitted')) ownershipDenied = true
      if (stdoutBytes + stderrBytes > maxBytes) stop(new Error('CLI output exceeded the limit'))
    })
    child.once('error', error => { failure = error })
    child.once('close', async code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      await terminating
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`CLI operation failed with exit code ${code}${ownershipDenied ? '; OS denied ownership metadata restoration (lchown)' : ''}`))
      else resolve({ exitCode: code, stdout: binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8') })
    })
  })
}
