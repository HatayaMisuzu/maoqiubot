import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { checkedDirectory } from './package-desktop.mjs'

const require = createRequire(import.meta.url)
const { assertRuntime, fileDigest, inspectRuntime, managers, releaseFiles, releasePath, runtimeRequirements, runtimeStatus } =
  require('../desktop/launcher/release-layout.cjs')
const { installedHostLock, sourceRevision } = require('../desktop/installed-client.cjs')
const { supervisorStatus } = require('../desktop/launcher/supervisor.cjs')
const required = runtimeRequirements(require('../package.json'))
const [action, requested, packageDir, from] = process.argv.slice(2)
if (!['inspect', 'prepare', 'apply', 'repair', 'rollback'].includes(action) || !isAbsolute(requested ?? '') ||
    (['prepare', 'apply'].includes(action) && !isAbsolute(packageDir ?? '')) ||
    (from && (action !== 'prepare' || !isAbsolute(from)))) {
  throw Error('用法：node scripts/maintain-runtime.mjs inspect|prepare|apply|repair|rollback <安装绝对路径> [维护包绝对路径] [可信来源 runtime 绝对路径]')
}

const root = checkedDirectory(requested)
const runtime = checkedDirectory(join(root, 'runtime'))
const marker = join(root, 'runtime-maintenance.json')
const previous = join(root, 'previous-runtime.json')
const selected = readFileSync(join(root, 'current'), 'utf8').trim()
const app = releasePath(root, selected)
if (!app || !existsSync(join(root, 'MaoQiu.exe'))) throw Error('不是独立安装')
const revision = JSON.parse(readFileSync(join(app, 'source-revision.json'), 'utf8'))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const save = (path, data) => writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx', flush: true })
const size = inventory => Object.values(inventory).reduce((n, file) => n + file.size, 0)
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { if (error.code === 'ESRCH') return false; throw error }
}
const pending = existsSync(marker) ? read(marker) : null
const stateDirectory = name => {
  if (typeof name !== 'string' || !/^\.runtime-[a-zA-Z0-9]{6}$/.test(name)) throw Error('维护记录不完整')
  return checkedDirectory(join(root, name))
}

function offline() {
  if (existsSync(join(root, 'updating.json'))) throw Error('请先完成业务更新恢复')
  if (installedHostLock(join(root, 'data')) || supervisorStatus(root, alive).state !== 'inactive') {
    throw Error('须先安全停止宿主并退出监督进程，保留现有安装')
  }
}

function report() {
  const file = join(root, 'data', 'workbench.sqlite')
  let database = null
  if (existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true })
    try { database = db.prepare('PRAGMA user_version').get().user_version }
    finally { db.close() }
  }
  const components = runtimeStatus(root, required)
  return { selected, source: sourceRevision(app), database, components, entry: fileDigest(join(root, 'MaoQiu.exe')),
    pending: pending?.directory ?? null, previous: existsSync(previous) ? read(previous).directory : null,
    next: pending ? 'repair' : components.compatible ? 'stage' : 'prepare' }
}

function prepare() {
  if (existsSync(packageDir)) throw Error('请指定新的维护包路径')
  const out = checkedDirectory(packageDir)
  const target = join(out, 'files')
  const base = releaseFiles(runtime)
  const sources = new Map(managers.map(file => [file, join(import.meta.dirname, '../desktop/launcher', file)]))
  if (from) {
    const source = checkedDirectory(from)
    for (const file of Object.keys(releaseFiles(source))) {
      if (file === 'node.exe' || file.startsWith('electron/')) sources.set(file, join(source, file))
    }
    if (!sources.has('node.exe') || !sources.has('electron/electron.exe')) throw Error('缺少可信来源运行时')
  }
  mkdirSync(target, { recursive: true })
  for (const [name, path] of sources) {
    if (base[name]?.sha256 !== fileDigest(path)) cpSync(path, join(target, name))
  }
  const remove = from ? Object.keys(base).filter(name => name.startsWith('electron/') && !sources.has(name)) : []
  const files = releaseFiles(target)
  save(join(out, 'maintenance.json'), { base, files, remove, required })
  return { files: Object.keys(files), changedBytes: size(files), retainedBytes: size(base), remove }
}

function stageBundle(target) {
  const bundle = checkedDirectory(packageDir)
  const metadata = read(join(bundle, 'maintenance.json'))
  const source = checkedDirectory(join(bundle, 'files'))
  const files = releaseFiles(source)
  const base = releaseFiles(runtime)
  if (!isDeepStrictEqual(base, metadata.base) || !isDeepStrictEqual(files, metadata.files) ||
      !isDeepStrictEqual(required, metadata.required)) throw Error('维护包校验失败或安装已变化')
  if (Object.keys(files).some(name => !managers.includes(name) && name !== 'node.exe' && !name.startsWith('electron/'))) {
    throw Error('维护包包含非运行时文件')
  }
  const removed = new Set(metadata.remove)
  for (const name of removed) if (!Object.hasOwn(base, name) || !name.startsWith('electron/')) throw Error('无效的移除项')
  for (const name of Object.keys(base)) {
    if (name !== 'components.json' && !removed.has(name) && !Object.hasOwn(files, name)) cpSync(join(runtime, name), join(target, name))
  }
  for (const name of Object.keys(files)) cpSync(join(source, name), join(target, name))
  const expected = { ...base, ...files }
  for (const name of removed) delete expected[name]
  delete expected['components.json']
  if (!isDeepStrictEqual(expected, releaseFiles(target))) throw Error('运行时复制校验失败')
  const components = inspectRuntime(target)
  if (components.api !== required.api) throw Error('维护包启动组件不匹配')
  save(join(target, 'components.json'), components)
  assertRuntime(dirname(target), required)
}

function restore(directory) {
  const saved = checkedDirectory(join(directory, 'saved'))
  if (existsSync(saved)) {
    if (existsSync(runtime)) renameSync(runtime, join(directory, 'failed'))
    renameSync(saved, runtime)
  }
  if (!existsSync(join(runtime, 'launcher.cjs')) || !existsSync(join(runtime, 'node.exe'))) throw Error('旧运行时不完整，请保留维护记录')
  rmSync(marker)
}

function maintain() {
  offline()
  if (pending) {
    if (alive(pending.pid)) throw Error('运行时维护正在执行')
    if (action !== 'repair') throw Error('运行时维护中断，请先执行 repair')
    const directory = stateDirectory(pending.directory)
    // The previous pointer is published only after a successful status check.
    if (existsSync(previous) && read(previous).directory === pending.directory) rmSync(marker)
    else restore(directory)
    return { repaired: true }
  }
  if (action === 'repair') return { repaired: false }
  const directory = mkdtempSync(join(root, '.runtime-'))
  const target = join(directory, 'runtime')
  const saved = join(directory, 'saved')
  const record = { pid: process.pid, directory: basename(directory) }
  save(marker, record)
  try {
    if (action === 'rollback') {
      const backup = read(previous)
      const old = checkedDirectory(join(stateDirectory(backup.directory), 'saved'))
      if (!isDeepStrictEqual(releaseFiles(old), backup.files)) throw Error('上一运行时校验失败')
      cpSync(old, target, { recursive: true })
    } else stageBundle(target)
    if (revision.required) assertRuntime(directory, revision.required)
    offline()
    const oldFiles = releaseFiles(runtime)
    renameSync(runtime, saved)
    renameSync(target, runtime)
    const status = JSON.parse(execFileSync(join(root, 'MaoQiu.exe'), ['status'], {
      cwd: root, windowsHide: true, encoding: 'utf8', timeout: 15000
    }))
    if (status.running || status.selectedRelease !== selected || status.selectedSource?.commit !== revision.commit) {
      throw Error('新运行时未能核对当前业务版本')
    }
    const temp = join(directory, randomUUID() + '.json')
    save(temp, { directory: record.directory, files: oldFiles })
    renameSync(temp, previous)
  } catch (error) {
    try { restore(directory) }
    catch { throw Error('运行时恢复未完成，请保留 runtime-maintenance.json 和 .runtime-*，排除占用后执行 repair') }
    throw error
  }
  rmSync(marker)
  return { selected, previous: record.directory, entry: fileDigest(join(root, 'MaoQiu.exe')), retainedBytes: size(releaseFiles(saved)) }
}

console.log(JSON.stringify(action === 'inspect' ? report() : action === 'prepare' ? prepare() : maintain()))
