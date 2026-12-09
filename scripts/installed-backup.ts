import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { transfer } from './backup.ts'

const { connectorSettings, localConnectorStatePath } = createRequire(import.meta.url)('../desktop/connector-settings.cjs')
const appRoot = resolve(import.meta.dirname, '..')
const dailyName = /^\d{4}-\d{2}-\d{2}$/
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })

function localDate(now: Date) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function completedDaily(directory: string) {
  const manifest = join(directory, 'backup.json')
  if (!stat(directory)?.isDirectory() || relative(directory, realpathSync(directory)) ||
      !stat(manifest)?.isFile() || !stat(join(directory, 'workbench.sqlite'))?.isFile()) return false
  try {
    const backup = JSON.parse(readFileSync(manifest, 'utf8'))
    return backup.version === 1 && backup.includedAccess === false && /^[0-9a-f]{64}$/.test(backup.dbSha256)
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

function save(kind: string | undefined) {
  const { MAOQIU_DATA: dataDir, MAOQIU_WORKSPACE: workspace } = process.env
  if (!dataDir || !workspace || (kind !== 'backup' && kind !== 'backup-daily')) throw Error('缺少独立安装的备份配置')
  if (!stat(join(dataDir, 'workbench.sqlite'))?.isFile()) throw Error('请先启动一次独立宿主以初始化数据库')
  const daily = kind === 'backup-daily'
  const install = realpathSync(process.env.MAOQIU_INSTALL_ROOT ? resolve(process.env.MAOQIU_INSTALL_ROOT) : dirname(dataDir))
  const backupRoot = join(install, 'backups', daily ? 'daily' : 'manual')
  for (const directory of [dirname(backupRoot), backupRoot]) {
    if (!stat(directory)) mkdirSync(directory)
    if (!stat(directory)?.isDirectory() || relative(directory, realpathSync(directory))) throw Error('备份目录已重定向')
  }
  const now = new Date()
  const name = daily ? localDate(now) : now.toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
  const directory = join(backupRoot, name)
  if (daily && stat(directory) && !completedDaily(directory)) throw Error('当天备份位置已有其他内容，请先检查该目录')
  let result
  if (!daily || !stat(directory)) {
    let connector: { connectorDir?: string; connectorConfig?: string } = {}
    if (stat(join(dataDir, 'desktop-connector.json')) || stat(join(workspace, 'connector', 'config.local.json'))) {
      const settings = connectorSettings({ root: appRoot, workspace, dataDir })
      const state = localConnectorStatePath(settings)
      if (stat(state)?.isFile()) connector = { connectorDir: dirname(state), connectorConfig: settings.file }
    }
    result = transfer(dataDir, directory, false, { ...connector, includeAccess: false })
  }
  if (daily) {
    // Only prune complete snapshots made in the daily directory. Always keep
    // today's copy, including when the Windows clock has moved backwards.
    const olderCopies = readdirSync(backupRoot).filter(entry => entry !== name && dailyName.test(entry))
      .sort().reverse().map(entry => join(backupRoot, entry)).filter(completedDaily)
    for (const old of olderCopies.slice(13)) {
      if (completedDaily(old) && dirname(realpathSync(old)) === backupRoot) rmSync(old, { recursive: true })
    }
  }
  return result ?? { operation: 'backup', directory, alreadySaved: true }
}

try {
  console.log(JSON.stringify(save(process.argv[2])))
} catch (error) {
  console.error(error instanceof SyntaxError ? '备份源包含无效的 JSON 配置，请检查后重试' : (error as Error).message)
  process.exitCode = 1
}
