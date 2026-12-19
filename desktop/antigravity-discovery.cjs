const { realpathSync } = require('node:fs')
const { resolve } = require('node:path')
const { agentHome } = require('../contracts/agent-runtime.ts')
const { configFrom, detectedCommands } = require('./connector-settings.cjs')

function antigravityCandidates(settings) {
  let configured
  try { configured = configFrom(settings.file).instances.filter(instance => instance.adapterKey === 'antigravity') }
  catch { throw Error('无法读取连接器配置，请核对路径和 JSON 内容。') }
  const defaultHome = agentHome('antigravity', undefined, settings.workspace)
  const known = new Set()
  const candidates = configured.map(instance => {
    const configurationHome = agentHome('antigravity', instance.env, settings.workspace)
    const command = detectedCommands('antigravity', instance.command, configurationHome, { ...process.env, ...instance.env })[0]
    if (command) known.add(command)
    return {
      entry: { ...instance, command },
      view: {
        instanceId: instance.id, name: instance.name, command: command ?? instance.command,
        configurationHome, profileId: instance.profileId ?? 'default', found: Boolean(command)
      }
    }
  })
  for (const command of detectedCommands('antigravity', 'agy', defaultHome)) {
    if (known.has(command)) continue
    candidates.push({
      entry: { id: 'antigravity-probe', name: 'Antigravity', adapterKey: 'antigravity', command, args: ['acp'], workspaceRef: settings.workspace },
      view: { command, configurationHome: defaultHome, profileId: 'default', found: true }
    })
  }
  return candidates
}

function discoverAntigravity(settings) {
  return { editable: settings.editable, candidates: antigravityCandidates(settings).map(candidate => candidate.view) }
}

async function probeAntigravity(settings, selection) {
  const candidate = antigravityCandidates(settings).find(({ view }) =>
    view.instanceId === selection?.instanceId && view.command === selection?.command &&
    view.profileId === selection?.profileId && view.configurationHome === selection?.configurationHome)
  if (!candidate?.view.found) return { status: 'missing', detail: '启动器未找到，请先安装 Antigravity CLI（agy）后重新扫描。' }
  const { entry, view } = candidate
  const { Antigravity } = await import('../connector/adapters/antigravity.ts')
  let adapter
  try {
    adapter = new Antigravity({
      ...entry,
      workspaceRef: realpathSync(resolve(settings.workspace, entry.workspaceRef)),
      env: { ...entry.env, ANTIGRAVITY_HOME: view.configurationHome }
    })
    await adapter.probe()
    return { status: 'ready', detail: 'ACP 握手成功。模型调用还需要账号登录及可用额度。' }
  } catch (error) {
    const message = typeof error?.message === 'string' ? error.message : ''
    const detail = message === 'initialize 等待原生响应超时' ? 'ACP 握手超时，请核对 Antigravity CLI（agy）安装与登录状态。' :
      message === '不支持此 ACP 协议版本' ? 'Antigravity CLI 返回了不受支持的 ACP 协议版本。' :
      'ACP 握手失败，请运行 agy --help 检查 Antigravity CLI 安装与登录。'
    return { status: 'failed', detail }
  } finally {
    adapter?.close()
  }
}

module.exports = { discoverAntigravity, probeAntigravity }
