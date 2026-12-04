import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { run } from './process.mjs'

const forbiddenNames = new Set(['.git', '.codex', 'node_modules', '.ssh', '.gnupg', '.aws', '.azure', '.config', '.mozilla', 'google chrome', 'chromium', 'firefox', 'browser', 'profiles'])
// Apply the host's protected-material policy before opening or hashing any file.
// Keep this self-contained so separately installed plugin packages have the same boundary.
const forbiddenFile = /(?:^\.env(?:\.|$)|^\.dsh|(?:secret|credential|token|auth|api[-_]?key|password|私钥|密钥)|^project\.json$|\.(?:pem|key|p12|pfx)$|^(?:id_rsa|id_ed25519)(?:\.|$)|\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$)/i

function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function canonical(path, mayNotExist = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('absolute local path required')
  const target = resolve(path)
  const root = parse(target).root
  const parts = target.slice(root.length).split(sep).filter(Boolean)
  let cursor = root
  for (const part of parts) {
    cursor = join(cursor, part)
    let stat
    try { stat = await lstat(cursor) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (mayNotExist) return target
      throw new Error('requested path does not exist')
    }
    if (stat.isSymbolicLink()) throw new Error('symbolic links are outside this backend scope')
  }
  return realpath(target)
}

async function hashFile(path) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length
    hash.update(chunk)
  }
  return { bytes, sha256: hash.digest('hex') }
}

export async function inventory(root) {
  const result = []
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (forbiddenNames.has(entry.name.toLowerCase()) || forbiddenFile.test(entry.name)) {
        throw new Error('AUTHORIZATION_DENIED: source contains excluded credentials, browser data, or database material')
      }
      const child = join(path, entry.name)
      if (entry.isSymbolicLink()) throw new Error('symbolic links are outside this backend scope')
      if (entry.isDirectory()) await visit(child)
      else if (entry.isFile()) {
        if (result.length >= 1000) throw new Error('RESULT_LIMIT: inventory exceeds 1000 files; select a smaller directory')
        const stat = await lstat(child)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('AUTHORIZATION_DENIED: source must be a regular file without hard links')
        if (stat.size > 16 * 1024 * 1024) throw new Error('RESULT_LIMIT: one file exceeds the 16 MiB bounded adapter scope')
        result.push({ path: relative(root, child).split(sep).join('/'), ...await hashFile(child) })
      } else throw new Error('source contains a nonregular file')
    }
  }
  await visit(root)
  return result.sort((a, b) => a.path.localeCompare(b.path))
}

/** C backend only: caller must provide reviewed executables, file scope and revocable authorization. */
export class LocalStorageBackend {
  constructor({ rclone, restic, workDir, sourceRoots, destinationRoots, repositoryRoots, authorize, passwordProvider }) {
    if (typeof authorize !== 'function') throw new Error('an explicit authorization bridge is required')
    this.rclone = rclone
    this.restic = restic
    this.workDir = workDir
    this.roots = { source: sourceRoots, destination: destinationRoots, repository: repositoryRoots }
    this.authorize = authorize
    this.passwordProvider = passwordProvider
  }

  async scope(kind, path, mayNotExist = false) {
    const target = await canonical(path, mayNotExist)
    const roots = await Promise.all((this.roots[kind] ?? []).map(root => canonical(root)))
    if (!roots.some(root => inside(root, target))) throw new Error('path outside the explicitly supplied scope')
    return target
  }

  async permitted(operation, paths, signal) {
    signal?.throwIfAborted()
    if (await this.authorize({ operation, paths: [...paths], signal }) !== true) throw new Error('operation authorization denied or revoked')
    signal?.throwIfAborted()
  }

  async cli(which, args, signal, env, options = {}) {
    const executable = this[which]
    if (!executable || !isAbsolute(executable) || !existsSync(executable)) throw new Error(`${which} executable is missing; install the separately reviewed pinned CLI`)
    return run(executable, args, { cwd: this.workDir, signal, env, ...options })
  }

  async rcloneArgs() {
    const config = join(this.workDir, 'rclone-empty.conf')
    if (!existsSync(config)) await writeFile(config, '', { flag: 'wx', mode: 0o600 })
    return ['--config', config, '--retries', '1', '--low-level-retries', '1', '--stats', '0', '--log-level', 'ERROR']
  }

  async list(source, { signal } = {}) {
    const src = await this.scope('source', source)
    await this.permitted('list', [src], signal)
    await inventory(src)
    const result = await this.cli('rclone', ['lsjson', src, '--recursive', '--files-only', ...await this.rcloneArgs()], signal)
    return JSON.parse(result.stdout).map(item => ({ path: item.Path, bytes: item.Size }))
  }

  async copy(source, destination, { dryRun = true, signal } = {}) {
    const src = await this.scope('source', source)
    const dest = await this.scope('destination', destination, true)
    if (inside(src, dest) || inside(dest, src)) throw new Error('copy source and destination must not overlap')
    await this.permitted(dryRun ? 'copy-preview' : 'copy', [src, dest], signal)
    const manifest = await inventory(src)
    if (existsSync(dest)) await inventory(dest)
    await this.cli('rclone', ['copy', src, dest, ...(dryRun ? ['--dry-run'] : []), ...await this.rcloneArgs()], signal)
    if (!dryRun) {
      for (const item of manifest) {
        const path = await canonical(join(dest, item.path))
        if (!(await lstat(path)).isFile()) throw new Error('copied target is not a regular file')
        const copied = await hashFile(path)
        if (copied.bytes !== item.bytes || copied.sha256 !== item.sha256) throw new Error('copied target does not match the source manifest')
      }
    }
    return { operation: dryRun ? 'copy-preview' : 'copy', files: manifest.length, manifest, verifiedFiles: dryRun ? 0 : manifest.length, deletesDestinationFiles: false }
  }

  async resticEnv() {
    if (typeof this.passwordProvider !== 'function') throw new Error('an external credential bridge is required')
    const password = await this.passwordProvider()
    if (typeof password !== 'string' || !password.length) throw new Error('credential bridge did not supply a repository secret')
    return { RESTIC_PASSWORD: password }
  }

  async initRepository(repository, { signal } = {}) {
    const repo = await this.scope('repository', repository, true)
    if (existsSync(repo)) throw new Error('repository initialization requires a new directory')
    await this.permitted('repository-init', [repo], signal)
    await this.cli('restic', ['--repo', repo, '--no-cache', 'init'], signal, await this.resticEnv())
    return { initialized: true }
  }

  async backup(source, repository, { signal } = {}) {
    const src = await this.scope('source', source)
    const repo = await this.scope('repository', repository)
    if (inside(src, repo) || inside(repo, src)) throw new Error('source and backup repository must not overlap')
    await this.permitted('backup', [src, repo], signal)
    const manifest = await inventory(src)
    const result = await this.cli('restic', ['--repo', repo, '--no-cache', 'backup', '--json', '--host', 'maoqiu-isolated-test', src], signal, await this.resticEnv())
    const summary = result.stdout.trim().split('\n').map(line => JSON.parse(line)).find(row => row.message_type === 'summary')
    if (!/^[a-f0-9]{8,64}$/.test(summary?.snapshot_id ?? '')) throw new Error('restic did not return a snapshot receipt')
    return { snapshotId: summary.snapshot_id, sourceRoot: src, manifest, dataAdded: summary.data_added ?? null, filesNew: summary.files_new ?? null, filesChanged: summary.files_changed ?? null }
  }

  async snapshots(repository, { signal } = {}) {
    const repo = await this.scope('repository', repository)
    await this.permitted('snapshots', [repo], signal)
    const result = await this.cli('restic', ['--repo', repo, '--no-cache', 'snapshots', '--json'], signal, await this.resticEnv())
    return JSON.parse(result.stdout).map(item => ({ id: item.id, time: item.time, paths: item.paths }))
  }

  async check(repository, { signal } = {}) {
    const repo = await this.scope('repository', repository)
    await this.permitted('integrity-check', [repo], signal)
    await this.cli('restic', ['--repo', repo, '--no-cache', 'check', '--read-data'], signal, await this.resticEnv())
    return { repositoryIntegrity: 'verified-by-restic-read-data' }
  }

  async restore(repository, snapshotId, destination, { signal } = {}) {
    if (!/^[a-f0-9]{8,64}$/.test(snapshotId)) throw new Error('an explicit hexadecimal snapshot ID is required')
    const repo = await this.scope('repository', repository)
    const dest = await this.scope('destination', destination, true)
    if (existsSync(dest)) throw new Error('restore target must be a new directory')
    if (inside(repo, dest) || inside(dest, repo)) throw new Error('restore target and repository must not overlap')
    for (const root of this.roots.source ?? []) {
      const source = await canonical(root)
      if (inside(source, dest) || inside(dest, source)) throw new Error('restore target and authorized source roots must not overlap')
    }
    await this.permitted('restore', [repo, dest], signal)
    try {
      await this.cli('restic', ['--repo', repo, '--no-cache', 'restore', snapshotId, '--target', dest, '--verify'], signal, await this.resticEnv())
    } catch (error) {
      // A failed or cancelled restore may have created a partial tree.  It is
      // unusable and would otherwise block a retry because restore targets are
      // required to be new.  The caller owns this newly selected destination;
      // remove only that tree before propagating the real failure.
      try {
        await rm(dest, { recursive: true, force: true })
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Full restore failed and its partial destination could not be removed.')
      }
      throw error
    }
    return { snapshotId, restoredTo: dest, verifiedByRestic: true }
  }

  /** Content-only recovery intentionally does not restore ownership, ACLs or timestamps. */
  async restoreContents(repository, receipt, destination, { signal } = {}) {
    if (!/^[a-f0-9]{8,64}$/.test(receipt?.snapshotId ?? '')) throw new Error('an explicit hexadecimal snapshot ID is required')
    if (!Array.isArray(receipt.manifest) || receipt.manifest.length > 1000) throw new Error('a bounded original backup manifest is required')
    let totalBytes = 0
    for (const item of receipt.manifest) {
      if (typeof item.path !== 'string' || item.path.length > 1000 || item.path.includes('\\') || item.path.includes('\0') || item.path.startsWith('/') || item.path.split('/').some(part => !part || part === '.' || part === '..' || part.includes(':')) || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > 16 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(item.sha256)) {
        throw new Error('backup manifest contains an invalid path, size, or digest')
      }
      if (item.path.split('/').some(part => forbiddenNames.has(part.toLowerCase()) || forbiddenFile.test(part))) throw new Error('backup manifest contains excluded material')
      totalBytes += item.bytes
    }
    if (totalBytes > 64 * 1024 * 1024) throw new Error('content recovery exceeds the 64 MiB adapter budget')
    if (new Set(receipt.manifest.map(item => item.path)).size !== receipt.manifest.length) throw new Error('backup manifest contains duplicate paths')
    const repo = await this.scope('repository', repository)
    const src = await this.scope('source', receipt.sourceRoot, true)
    const dest = await this.scope('destination', destination, true)
    if (existsSync(dest)) throw new Error('restore target must be a new directory')
    if (inside(repo, dest) || inside(dest, repo) || inside(src, dest) || inside(dest, src)) throw new Error('restore target must not overlap source or repository')
    await this.permitted('restore-contents', [repo, dest], signal)
    const snapshots = await this.snapshots(repo, { signal })
    const snapshot = snapshots.find(item => item.id.startsWith(receipt.snapshotId))
    if (!snapshot?.paths.includes(src)) throw new Error('snapshot and source scope do not match the backup receipt')
    // restic stores a Windows drive as a top-level directory (e.g. /C), as reported by `restic ls`.
    const sourcePath = src.split(sep).join('/')
    if (process.platform === 'win32' && !/^[A-Za-z]:\//.test(sourcePath)) {
      throw new Error('content recovery on Windows requires a local drive path')
    }
    const treePath = process.platform === 'win32' ? `/${sourcePath[0]}${sourcePath.slice(2)}` : sourcePath
    const env = await this.resticEnv()
    await mkdir(dest, { recursive: false, mode: 0o700 })
    try {
      for (const item of receipt.manifest) {
        await this.permitted('restore-contents', [repo, dest], signal)
        const snapshotPath = `${treePath.replace(/\/$/, '')}/${item.path}`
        const result = await this.cli('restic', ['--repo', repo, '--no-cache', 'dump', snapshot.id, snapshotPath], signal, env, { binary: true, maxBytes: 16 * 1024 * 1024 + 1024 })
        const data = result.stdout
        if (data.length !== item.bytes || createHash('sha256').update(data).digest('hex') !== item.sha256) throw new Error('restored file does not match the original backup receipt')
        const target = join(dest, item.path)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, data, { flag: 'wx', mode: 0o600 })
      }
      return { snapshotId: snapshot.id, restoredTo: dest, verifiedFiles: receipt.manifest.length, metadataRestored: false }
    } catch (error) {
      try {
        await rm(dest, { recursive: true, force: true })
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Content restore failed and its partial destination could not be removed.')
      }
      throw error
    }
  }
}
