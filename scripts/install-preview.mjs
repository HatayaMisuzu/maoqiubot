import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildWindowsIconSysoFromFile } from './win-icon-syso.mjs'

const root = resolve(import.meta.dirname, '..')
const { dependencyRoots, releasePath, productionPackages, verifyDependencies, validRelease } =
  createRequire(import.meta.url)('../desktop/launcher/release-layout.cjs')
const rawArgs = process.argv.slice(2)
const allowExternal = rawArgs.includes('--allow-external')
const args = rawArgs.filter(arg => arg !== '--allow-external')
const staging = args[0] === '--stage'
const [requested, buildArg = 'go'] = args.slice(staging ? 1 : 0)
if (process.platform !== 'win32' || process.arch !== 'x64' || !requested || !isAbsolute(requested)) {
  throw Error('用法（Windows x64）：node scripts/install-preview.mjs [--allow-external] <新的隔离安装绝对路径> [go.exe] 或 --stage <已有隔离安装绝对路径> <版本标签>')
}
const lockBytes = readFileSync(join(root, 'package-lock.json'))
const lock = JSON.parse(lockBytes.toString('utf8'))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const incoming = lock.packages['']
if (['dependencies', 'optionalDependencies', 'peerDependencies', 'engines']
  .some(field => !isDeepStrictEqual(manifest[field] ?? {}, incoming[field] ?? {})) ||
    manifest.devDependencies.electron !== incoming.devDependencies.electron) {
  throw Error('package.json 的运行依赖或运行时要求与锁文件不一致')
}
verifyDependencies(root, lock)
const { checkedDirectory, createExclude, trimDesktopLocales, verifyBundledPluginPacks } = await import('./package-desktop.mjs')

const installation = checkedDirectory(requested)
const build = join(root, 'build')
const buildPath = relative(build, installation)
const insideBuild = Boolean(buildPath && !isAbsolute(buildPath) && buildPath !== '..' && !buildPath.startsWith('..' + sep))
const privateLocations = ['MAOQIU_DATA', 'MAOQIU_DESKTOP_PROFILE', 'MAOQIU_CONNECTOR_CONFIG']
  .map(name => process.env[name]).filter(Boolean).map(path => resolve(path))
const pathContains = (parent, child) => {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
const pathOverlaps = (a, b) => pathContains(a, b) || pathContains(b, a)
if (!staging && !insideBuild) {
  if (!allowExternal) throw Error('试用安装须放在 build 下的子目录；正式安装到外部目录请显式传入 --allow-external')
  if (installation === parse(installation).root) throw Error('拒绝将安装目录直接设为磁盘根目录')
  if (pathOverlaps(installation, root) || privateLocations.some(loc => pathOverlaps(installation, loc))) {
    throw Error('外部安装目录不能与源码仓库或现用数据目录重叠')
  }
}
if (existsSync(installation) !== staging) throw Error(staging ? '未找到预览安装' : '试用安装目标已存在')
const runtime = join(installation, 'runtime')
if (staging && !['MaoQiu.exe', 'current', 'runtime/launcher.cjs', 'runtime/node.exe']
  .every(file => existsSync(join(installation, file)))) throw Error('目标目录缺少完整的独立预览安装')
const exclude = createExclude(productionPackages(lock).map(([name]) => name), privateLocations)
const appContainer = checkedDirectory(join(installation, 'app'))
const releaseFiles = ['desktop', 'server', 'connector', 'contracts', 'web-demo', 'plugins', 'scripts', 'package.json', 'THIRD_PARTY_NOTICES.md']
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
const commit = git(['rev-parse', 'HEAD'])
const hasWorkingChanges = () => Boolean(git(['status', '--porcelain', '--untracked-files=normal', '--', ...releaseFiles, 'package-lock.json']))
function copyRuntimeFolder(name, into) {
  cpSync(join(root, name), join(into, name), { recursive: true,
    filter: file => !exclude(relative(root, file).split(sep).join('/')) })
}

function stageRelease(directory, release) {
  const app = join(directory, release)
  if (existsSync(app)) throw Error('候选版本已存在，请指定新标签')
  const stage = mkdtempSync(join(directory, '.prepare-'))
  try {
    const dirty = hasWorkingChanges()
    for (const name of releaseFiles) {
      copyRuntimeFolder(name, stage)
    }
    for (const name of ['installed-host.ts', 'installed-backup.ts']) {
      cpSync(join(root, 'scripts', name), join(stage, 'scripts', name))
    }
    verifyBundledPluginPacks(stage)
    if (git(['rev-parse', 'HEAD']) !== commit) throw Error('准备候选期间仓库提交发生变化，请重试')
    const isDirty = dirty || hasWorkingChanges()
    writeFileSync(join(stage, 'source-revision.json'), JSON.stringify({ commit, dirty: isDirty }) + '\n', { flag: 'wx' })
    if (isDirty) console.error('提示：当前暂存的候选版本包含未提交的工作区改动（dirty: true）。')
    renameSync(stage, app)
  } finally {
    if (existsSync(stage) && relative(directory, checkedDirectory(stage)) === relative(directory, stage)) {
      rmSync(stage, { recursive: true })
    }
  }
  return app
}

function prepareDependencies(directory) {
  copyRuntimeFolder('node_modules', directory)
  verifyDependencies(directory, lock)
  writeFileSync(join(directory, 'package-lock.json'), lockBytes, { flag: 'wx' })
}

function matchesDependencies(directory, compareProduction) {
  const file = join(directory, 'package-lock.json')
  if (!existsSync(file)) return false
  const current = readFileSync(file)
  return current.equals(lockBytes) || compareProduction &&
    isDeepStrictEqual(Object.fromEntries(productionPackages(JSON.parse(current.toString('utf8')))), Object.fromEntries(productionPackages(lock)))
}

if (staging) {
  if (!validRelease(buildArg)) throw Error('候选标签无效')
  if (releasePath(installation, buildArg)) throw Error('候选版本已存在，请指定新标签')
  const originalLock = JSON.parse(readFileSync(join(appContainer, 'package-lock.json'), 'utf8'))
  const installed = originalLock.packages['']
  if (installed.devDependencies.electron !== incoming.devDependencies.electron || installed.engines?.node !== incoming.engines?.node) {
    throw Error('候选更改了 Electron 版本或 Node 版本要求，请单独制备运行时更新')
  }
  const supportsDependencyRoots = existsSync(join(runtime, 'release-layout.cjs'))
  const roots = supportsDependencyRoots ? dependencyRoots(installation) : [appContainer]
  const existing = roots.map(checkedDirectory).find(directory => matchesDependencies(directory, supportsDependencyRoots))
  if (existing) {
    verifyDependencies(existing, lock)
    console.log(stageRelease(existing, buildArg))
  } else {
    if (!supportsDependencyRoots) throw Error('此预览入口只支持原锁文件，请先制备支持独立依赖目录的新预览')
    const dependencies = checkedDirectory(join(installation, 'dependencies'))
    const target = checkedDirectory(join(dependencies, buildArg))
    mkdirSync(dependencies, { recursive: true })
    const stage = mkdtempSync(join(dependencies, '.prepare-'))
    try {
      prepareDependencies(stage)
      stageRelease(stage, buildArg)
      if (releasePath(installation, buildArg)) throw Error('候选版本已存在，请指定新标签')
      renameSync(stage, target)
      console.log(join(target, buildArg))
    } finally {
      if (existsSync(stage) && relative(dependencies, checkedDirectory(stage)) === relative(dependencies, stage)) {
        rmSync(stage, { recursive: true })
      }
    }
  }
} else {
  const release = `${commit.slice(0, 12)}-preview`
  const electronRequire = createRequire(join(root, 'node_modules', 'electron', 'package.json'))
  const { downloadArtifact } = electronRequire('@electron/get')
  const { extract } = electronRequire('@electron-internal/extract-zip')
  const electron = join(runtime, 'electron')
  const electronArchive = await downloadArtifact({ version: manifest.devDependencies.electron,
    artifactName: 'electron', platform: 'win32', arch: 'x64', checksums: electronRequire('./checksums.json') })
  mkdirSync(electron, { recursive: true })
  await extract(electronArchive, { dir: electron })
  trimDesktopLocales(electron)
  rmSync(join(electron, 'electron.d.ts'), { force: true })
  cpSync(process.execPath, join(runtime, 'node.exe'))
  for (const file of ['launcher.cjs', 'release-layout.cjs', 'supervisor.cjs']) {
    cpSync(join(root, 'desktop', 'launcher', file), join(runtime, file))
  }
  mkdirSync(appContainer)
  prepareDependencies(appContainer)
  stageRelease(appContainer, release)
  const data = join(installation, 'data')
  mkdirSync(data)
  writeFileSync(join(data, 'desktop-connector.json'), JSON.stringify({ instances: [], nodeId: 'local', stateDir: join(data, 'node-local') }))
  const launcherBuild = mkdtempSync(join(installation, '.launcher-build-'))
  try {
    writeFileSync(join(launcherBuild, 'go.mod'), 'module maoqiu-launcher\n\ngo 1.22\n', { flag: 'wx' })
    cpSync(join(root, 'desktop', 'launcher', 'main_windows.go'), join(launcherBuild, 'main_windows.go'))
    writeFileSync(join(launcherBuild, 'icon_windows_amd64.syso'), buildWindowsIconSysoFromFile(join(root, 'desktop', 'icon.ico')), { flag: 'wx' })
    execFileSync(buildArg, ['build', '-trimpath', '-ldflags=-s -w -H=windowsgui', '-o', join(installation, 'MaoQiu.exe'), '.'], {
      cwd: launcherBuild, env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' }, stdio: 'inherit'
    })
  } finally {
    rmSync(launcherBuild, { recursive: true, force: true })
  }
  writeFileSync(join(installation, 'current'), release + '\n', { flag: 'wx' })
  console.log(join(installation, 'MaoQiu.exe'))
}
