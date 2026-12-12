const { execFileSync } = require('node:child_process')
const { isDeepStrictEqual } = require('node:util')
const { createHash } = require('node:crypto')
const { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } = require('node:fs')
const { join } = require('node:path')

const validRelease = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)

function directories(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function dependencyRoots(root) {
  const dependencies = join(root, 'dependencies')
  return [join(root, 'app'), ...directories(dependencies).filter(validRelease).map(name => join(dependencies, name))]
}

function installedReleases(root) {
  return dependencyRoots(root).flatMap(directory => directories(directory)
    .filter(validRelease)
    .map(release => ({ release, path: join(directory, release) }))
    .filter(entry => existsSync(join(entry.path, 'scripts', 'installed-host.ts'))))
}

function releasePath(root, release) {
  if (!validRelease(release)) throw Error('业务版本标签无效')
  const matches = installedReleases(root).filter(entry => entry.release === release)
  if (matches.length > 1) throw Error(`安装目录中有重复的业务版本 ${release}`)
  return matches[0]?.path
}

function productionPackages(lock) {
  return Object.entries(lock.packages).filter(([path, info]) => path.startsWith('node_modules/') && !info.dev)
}

function verifyDependencies(directory, lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'))) {
  for (const [path, info] of productionPackages(lock)) {
    if (path.split('/').some(part => !part || part === '.' || part === '..' || /[:\\]/.test(part))) {
      throw Error('依赖锁中的安装路径无效')
    }
    const file = join(directory, path, 'package.json')
    if (info.optional && !existsSync(file)) continue
    let version
    try {
      version = JSON.parse(readFileSync(file, 'utf8')).version
    } catch {
      throw Error(`缺少可读的锁定依赖 ${path}`)
    }
    if (typeof info.version !== 'string' || version !== info.version) throw Error(`依赖版本与锁文件不一致 ${path}`)
  }
}

function fileDigest(file) {
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024)
    let n
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}

const managers = ['launcher.cjs', 'release-layout.cjs', 'supervisor.cjs']

function runtimeRequirements(pkg) {
  return { api: 2, node: pkg.engines.node.replace(/^>=/, ''), electron: pkg.devDependencies.electron }
}

function inspectRuntime(runtime) {
  const files = {}
  for (const file of [...managers, 'node.exe', 'electron/electron.exe']) {
    const path = join(runtime, file)
    files[file] = existsSync(path) ? fileDigest(path) : null
  }
  let node = null
  let electron = null
  try {
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    delete env.NODE_PATH
    const binary = join(runtime, 'node.exe')
    node = binary === process.execPath ? process.versions.node :
      execFileSync(binary, ['--version'], { windowsHide: true, encoding: 'utf8', env, timeout: 5000 }).trim().replace(/^v/, '')
  } catch {}
  try { electron = readFileSync(join(runtime, 'electron', 'version'), 'utf8').trim() } catch {}
  const api = managers.every(file => files[file] === fileDigest(join(__dirname, file))) ? 2 : null
  return { api, files, node, electron }
}

function meets(actual, minimum, sameMajor = false) {
  if (![actual, minimum].every(v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))) return false
  const a = actual.split('.').map(Number)
  const b = minimum.split('.').map(Number)
  if (sameMajor && a[0] !== b[0]) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

function runtimeStatus(root, required) {
  const runtime = join(root, 'runtime')
  let installed
  try { installed = JSON.parse(readFileSync(join(runtime, 'components.json'), 'utf8')) } catch {}
  const actual = inspectRuntime(runtime)
  const mismatches = Object.keys(actual.files).filter(file => !actual.files[file] || installed?.files?.[file] !== actual.files[file])
  if (required) {
    if (!Number.isInteger(required.api) || !(installed?.api >= required.api)) mismatches.push('api')
    if (!meets(actual.node, required.node)) mismatches.push('node.exe')
    if (!meets(actual.electron, required.electron, true) || installed?.electron !== actual.electron) mismatches.push('electron/electron.exe')
  }
  return { required, actual: { ...actual, api: installed?.api ?? null }, compatible: mismatches.length === 0, mismatches: [...new Set(mismatches)] }
}

function assertRuntime(root, required) {
  const status = runtimeStatus(root, required)
  if (!status.compatible) throw Error(`启动组件不兼容（${status.mismatches.join(', ')}），请先用 node scripts/maintain-runtime.mjs inspect <安装目录> 离线检查并维护`)
}

function releaseFiles(directory, prefix = '') {
  const files = {}
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const name = prefix + entry.name
    if (name === 'source-revision.json') continue
    const path = join(directory, name)
    if (entry.isDirectory()) Object.assign(files, releaseFiles(directory, name + '/'))
    else if (entry.isFile()) files[name] = { size: statSync(path).size, sha256: fileDigest(path) }
    else throw Error('候选文件不能包含链接或特殊文件')
  }
  return files
}

function verifyCandidate(root, directory) {
  const metadata = JSON.parse(readFileSync(join(directory, 'source-revision.json'), 'utf8'))
  if (!/^[0-9a-f]{40}$/.test(metadata.commit) || typeof metadata.dirty !== 'boolean') throw Error('候选来源信息损坏')
  // Legacy releases have neither field. Never accept a partial new manifest.
  if (!('required' in metadata) && !('files' in metadata) && !existsSync(join(directory, 'runtime-api.json'))) return
  if (!metadata.required || !metadata.files) throw Error('候选文件清单不完整')
  assertRuntime(root, metadata.required)
  if (!isDeepStrictEqual(releaseFiles(directory), metadata.files)) throw Error('候选文件完整性校验失败，请重新制备')
  return metadata.required
}

module.exports = { managers, runtimeRequirements, runtimeStatus, inspectRuntime, assertRuntime, releaseFiles, verifyCandidate,
  fileDigest, dependencyRoots, installedReleases, releasePath, productionPackages, verifyDependencies, validRelease }
