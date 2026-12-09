const { readFileSync } = require('node:fs')
const { join } = require('node:path')

function sourceRevision(appRoot) {
  try {
    const { commit, dirty } = JSON.parse(readFileSync(join(appRoot, 'source-revision.json'), 'utf8'))
    if (typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) && typeof dirty === 'boolean') return { commit, dirty }
  } catch {}
  return null
}

function installedHostLock(dataDir) {
  try {
    const lock = JSON.parse(readFileSync(join(dataDir, 'host.lock'), 'utf8'))
    if (lock.host !== '127.0.0.1' || !Number.isSafeInteger(lock.pid) || lock.pid <= 0 ||
        !Number.isSafeInteger(lock.port) || lock.port < 0 || lock.port > 65535) return null
    process.kill(lock.pid, 0)
    return lock
  } catch (error) {
    if (error.code === 'EPERM') throw Error('无法验证数据目录的宿主进程')
    return null
  }
}

async function installedHostRequest(dataDir, lock, action, parameters) {
  const { ownerToken } = JSON.parse(readFileSync(join(dataDir, 'access.local.json'), 'utf8'))
  if (typeof ownerToken !== 'string' || ownerToken.length < 16) throw Error('本机访问令牌配置无效')
  const origin = `http://127.0.0.1:${lock.port}`
  const stopping = action === 'stop' || action === 'update'
  const changesConnector = action === 'connector-settings'
  const createsWorktree = changesConnector && parameters?.channel === 'connector:worktree' && parameters.directory !== undefined
  const response = await fetch(origin + '/api/v1/runtime/installed', {
    ...(action ? { method: 'POST', body: JSON.stringify({ ...parameters, action }) } : {}),
    headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(createsWorktree ? 180000 : stopping || changesConnector ? 20000 : 3000)
  })
  if (!response.ok) {
    if ((stopping && response.status === 409) || (changesConnector && [400, 404, 409, 503].includes(response.status))) {
      const { error } = await response.json()
      throw Object.assign(Error(error || (changesConnector ? '连接器设置操作失败' : '独立宿主交接已延后')),
        { status: response.status })
    }
    throw Error(`无法连接独立宿主（HTTP ${response.status}）`)
  }
  return response.json()
}

module.exports = { installedHostLock, installedHostRequest, sourceRevision }
