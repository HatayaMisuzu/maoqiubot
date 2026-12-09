const { existsSync, readFileSync, readdirSync } = require('node:fs')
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

module.exports = { dependencyRoots, installedReleases, releasePath, productionPackages, verifyDependencies, validRelease }
