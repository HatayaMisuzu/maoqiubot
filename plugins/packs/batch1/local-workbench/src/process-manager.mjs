// Release-reviewed backend: fixed command grants come from the current authorized host bridge.
// The SDK index.mjs does not import this module. This is not an OS sandbox.
import { spawn, execFile } from 'node:child_process';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

function denied(message) { throw Error('AUTHORIZATION_DENIED: ' + message); }
function inRoot(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}
const inherited = /^(PATH|SystemRoot|SystemDrive|WINDIR|COMSPEC|TEMP|TMP|LANG|LC_ALL)$/i;
export class ProcessManager {
  #roots; #recipes; #jobs = new Map(); #closed = false; #maxBytes; #maxJobs; #starting = 0;
  constructor({ roots, recipes = {}, maxOutputBytes = 65536, maxJobs = 16 }) {
    if (!Array.isArray(roots) || !roots.length || roots.some(p => !isAbsolute(p))) denied('显式绝对授权目录必填');
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 64 || maxOutputBytes > 1048576) throw Error('INVALID_OUTPUT_LIMIT');
    if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 64) throw Error('INVALID_JOB_LIMIT');
    this.#roots = [...roots]; this.#maxBytes = maxOutputBytes; this.#maxJobs = maxJobs;
    this.#recipes = structuredClone(recipes);
    for (const recipe of Object.values(this.#recipes)) {
      if (!isAbsolute(recipe.executable) || !isAbsolute(recipe.cwd) || !Array.isArray(recipe.args) || recipe.args.some(x => typeof x !== 'string' || x.includes('\0'))) denied('只接受所有者预先批准的完整可执行文件、工作目录和固定参数');
    }
  }
  async #path(path) {
    const actual = await realpath(path);
    for (const root of this.#roots) if (inRoot(await realpath(root), actual)) return actual;
    denied('目录超出授权范围');
  }
  async disk(path, signal) {
    signal?.throwIfAborted();
    const location = await this.#path(path);
    const value = await statfs(location);
    signal?.throwIfAborted();
    return { blockSize: value.bsize, totalBytes: value.blocks * value.bsize, availableBytes: value.bavail * value.bsize };
  }
  async start(recipeId, { signal, timeoutMs = 30000 } = {}) {
    if (this.#closed) throw Error('MANAGER_CLOSED');
    signal?.throwIfAborted();
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) throw Error('INVALID_TIMEOUT');
    const recipe = Object.hasOwn(this.#recipes, recipeId) && this.#recipes[recipeId];
    if (!recipe) denied('命令未被批准');
    if (this.#jobs.size + this.#starting >= this.#maxJobs) throw Error('JOB_LIMIT: 请先释放已完成任务');
    this.#starting++;
    try {
    const cwd = await this.#path(recipe.cwd);
    let executable;
    try { executable = await realpath(recipe.executable); }
    catch (error) { if (error.code === 'ENOENT') throw Error('DEPENDENCY_MISSING: 可执行文件不存在'); throw error; }
    if (!(await lstat(executable)).isFile()) throw Error('DEPENDENCY_MISSING: 需要普通可执行文件');
    signal?.throwIfAborted();
    if (this.#closed) throw Error('MANAGER_CLOSED');
    const id = randomUUID();
    const job = { id, recipeId, state: 'running', pid: null, exitCode: null, signal: null, chunks: [], bytes: 0, truncated: false, reason: null, startedAt: new Date().toISOString(), endedAt: null };
    let resolveDone;
    job.done = new Promise(resolve => { resolveDone = resolve; });
    const resetStopFailure = () => {
      job.stopFailure = new Promise((_resolve, reject) => { job.rejectStop = reject; });
      // Event-driven cancellation can fail before anyone calls wait(). Preserve the
      // failure for wait/close without creating an unhandled event-listener promise.
      job.stopFailure.catch(() => {});
    };
    job.resetStopFailure = resetStopFailure;
    resetStopFailure();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.test(key)));
    // The packaged executable is Electron, not node.exe. Only our own canonical
    // runtime may receive this bootstrap flag; unrelated executables never inherit it.
    if (process.versions.electron && executable === await realpath(process.execPath)) env.ELECTRON_RUN_AS_NODE = '1';
    const child = spawn(executable, recipe.args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    job.child = child; job.pid = child.pid ?? null; this.#jobs.set(id, job);
    const append = (stream, bytes) => {
      const left = this.#maxBytes - job.bytes;
      if (bytes.length > left) job.truncated = true;
      if (left > 0) { const data = bytes.subarray(0, left); job.chunks.push({ stream, data }); job.bytes += data.length; }
    };
    child.stdout.on('data', bytes => append('stdout', bytes));
    child.stderr.on('data', bytes => append('stderr', bytes));
    const abort = () => { void this.cancel(id, 'cancelled').catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { void this.cancel(id, 'timeout').catch(() => {}); }, timeoutMs);
    const finish = (code, exitSignal, error) => {
      if (job.state !== 'running') return;
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      job.state = error ? 'failed' : job.reason ?? 'exited';
      job.exitCode = code; job.signal = exitSignal; job.endedAt = new Date().toISOString();
      if (error) job.error = error.code === 'ENOENT' ? 'DEPENDENCY_MISSING: 找不到可执行文件' : 'PROCESS_START_FAILED';
      resolveDone(this.status(id));
    };
    child.once('error', error => finish(null, null, error));
    child.once('close', (code, exitSignal) => finish(code, exitSignal));
    if (signal?.aborted) abort();
    return { id, pid: job.pid, state: job.state };
    } finally { this.#starting--; }
  }
  #job(id) { const job = this.#jobs.get(id); if (!job) denied('未知或已经释放的任务句柄'); return job; }
  status(id) {
    const j = this.#job(id);
    return { id: j.id, recipeId: j.recipeId, state: j.state, pid: j.pid, exitCode: j.exitCode, signal: j.signal, bytes: j.bytes, truncated: j.truncated, startedAt: j.startedAt, endedAt: j.endedAt, ...(j.error ? { error: j.error } : {}) };
  }
  tail(id, maxBytes = Math.min(4096, this.#maxBytes)) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > this.#maxBytes) throw Error('INVALID_TAIL_LIMIT');
    const job = this.#job(id), data = Buffer.concat(job.chunks.map(x => x.data));
    return { ...this.status(id), output: data.subarray(Math.max(0, data.length - maxBytes)).toString('utf8') };
  }
  wait(id) {
    const job = this.#job(id);
    return Promise.race([job.done, job.stopFailure]).then(async receipt => {
      // Parent close may arrive before taskkill finishes checking its descendants.
      if (job.stopping) await job.stopping;
      if (job.stopError) throw job.stopError;
      return receipt;
    });
  }
  async cancel(id, reason = 'cancelled') {
    if (!['cancelled', 'timeout', 'disposed'].includes(reason)) throw Error('INVALID_CANCEL_REASON');
    const job = this.#job(id);
    if (job.stopping) return job.stopping;
    // A process may close just before taskkill reports failure. Its exit does not
    // prove descendants are gone, so retain the handle and permit another attempt.
    if (job.state !== 'running' && !job.stopError) return this.status(id);
    if (job.stopError) job.resetStopFailure();
    job.reason ??= reason;
    const stopping = (async () => {
      if (job.pid) {
        if (process.platform === 'win32') {
          await new Promise((resolve, reject) => execFile('taskkill.exe', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, (error) => {
            // A missing parent PID alone cannot prove its descendants exited.
            if (error) { reject(Error('PROCESS_TREE_TERMINATION_FAILED')); return; }
            resolve();
          }));
        } else {
          try { process.kill(-job.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
      await job.done;
      job.stopError = null;
      if (job.error === 'PROCESS_TREE_TERMINATION_FAILED') delete job.error;
      return this.status(id);
    })();
    job.stopping = stopping;
    stopping.then(() => { job.stopping = null; }, error => {
      job.error = 'PROCESS_TREE_TERMINATION_FAILED';
      job.stopError = error;
      job.rejectStop(error);
      job.stopping = null; // Retain the running handle and permit an explicit cleanup retry.
    });
    return stopping;
  }
  release(id) {
    const job = this.#job(id);
    if (job.state === 'running' || job.stopping) throw Error('PROCESS_STILL_RUNNING');
    if (job.stopError) throw job.stopError;
    this.#jobs.delete(id);
  }
  snapshot() { return { version: 1, jobs: [...this.#jobs.keys()].map(id => this.status(id)) }; }
  static recovery(snapshot) {
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.jobs)) throw Error('INVALID_SESSION_SNAPSHOT');
    return snapshot.jobs.map(j => ({ ...j, state: j.state === 'running' ? 'unavailable-after-restart' : j.state, resumable: false }));
  }
  async close() {
    this.#closed = true;
    await Promise.all([...this.#jobs.values()]
      .filter(job => job.state === 'running' || job.stopping || job.stopError)
      .map(job => this.cancel(job.id, 'disposed')));
    this.#jobs.clear();
  }
}
