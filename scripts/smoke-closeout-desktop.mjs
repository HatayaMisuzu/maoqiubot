import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { _electron } from 'playwright'

const root = resolve(import.meta.dirname, '..')
const build = join(root, 'build')
const executablePath = resolve(process.argv[2] ?? join(root, 'dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe'))
const product = dirname(executablePath)
for (const file of [
  'resources/agent-manager/agent-manager.exe', 'resources/agent-manager/LICENSE-CC-Switch.txt',
  'resources/agent-manager/THIRD_PARTY_NOTICES-agent-manager.txt',
  'resources/app/node_modules/@modelcontextprotocol/client/package.json',
  'resources/app/node_modules/@playwright/mcp/package.json',
  'resources/app/plugins/document-tools/install.ps1',
  'resources/app/plugins/document-tools/requirements-windows.txt',
  'resources/app/server/deliverables/markitdown-reader.py'
]) assert.ok(existsSync(join(product, file)), file)

mkdirSync(build, { recursive: true })
const isolated = mkdtempSync(join(build, '成品 中文空间-'))
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/token|api.?key|password|secret|connector_config|^MAOQIU_|^PLAYWRIGHT_|^path$/i.test(name)))
const windows = process.env.SystemRoot ?? 'C:\\Windows'
env.Path = [join(windows, 'System32'), windows, join(windows, 'System32/WindowsPowerShell/v1.0')].join(';')
for (const key of ['CODEX_HOME', 'DSH_HOME', 'HERMES_HOME', 'MAOQIU_DESKTOP_PROFILE', 'MAOQIU_DATA', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']) {
  env[key] = join(isolated, key.toLowerCase())
  mkdirSync(env[key], { recursive: true })
}
const connector = join(env.MAOQIU_DATA, 'desktop-connector.json')
writeFileSync(connector, JSON.stringify({ nodeId: 'local', stateDir: join(env.MAOQIU_DATA, 'node-local'), instances: [] }))
env.MAOQIU_CONNECTOR_CONFIG = connector

const launched = await _electron.launch({ executablePath, env, timeout: 35000 })
const exited = once(launched.process(), 'exit')
try {
  assert.equal(await launched.evaluate(({ app }) => app.isPackaged), true)
  const page = await launched.firstWindow({ timeout: 25000 })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.locator('#tools').getByRole('button', { name: '设置' }).waitFor()
  assert.match(await page.title(), /小毛球/)
  const api = (path, body, method) => page.evaluate(async ({ path, body, method }) => {
    const { api } = await import('/lib.js')
    return api(path, body, method)
  }, { path, body, method })
  const project = await api('/projects', { name: '成品验收项目' })
  const added = await api('/subbots', { projectIds: [project.id], displayName: '成品小毛球', lifecyclePolicy: 'ephemeral' })
  const bot = added.subbot ?? added
  assert.deepEqual((await api('/subbots')).items.find(item => item.id === bot.id)?.projectIds, [project.id])
  assert.equal((await api(`/subbots/${bot.id}/lifecycle`, { action: 'archive' })).subbot.lifecycleState, 'archived')
  assert.equal((await api(`/subbots/${bot.id}/lifecycle`, { action: 'restore' })).subbot.lifecycleState, 'active')
  console.log('PASS packaged desktop, isolated Chinese path, create/archive/restore subbot')

  const dependencies = await api('/chat/plugins/dependencies')
  for (const id of ['markitdown', 'ripgrep', 'pandoc', 'libreoffice']) assert.ok(dependencies.tools.some(tool => tool.id === id), id)
  const markitdown = dependencies.tools.find(tool => tool.id === 'markitdown')
  assert.equal(markitdown.canInstall, true)
  assert.equal(markitdown.available, false)
  assert.equal(dependencies.tools.find(tool => tool.id === 'libreoffice').available, false)
  const draft = await api('/deliverables', { projectId: project.id, title: '成品交付物', format: 'md', content: '# 便携验证\n中文交付物' })
  const draftId = (draft.deliverable ?? draft).id
  assert.ok(draftId)
  const preview = await api('/deliverables/' + draftId + '?content=1')
  assert.match(JSON.stringify(preview), /中文交付物/)
  console.log('PASS optional dependencies shown and Markdown preview works without Python and LibreOffice')

  const origin = 'https://1.1.1.1'
  const mcp = (action, extra = {}) => api('/chat/plugins', { id: 'mcp-browser', action, ...extra })
  await mcp('mcp_configure', { origins: [origin], authorize: true })
  const listing = await mcp('mcp_test')
  assert.ok(listing.tools.some(tool => tool.name === 'browser_navigate'))
  await mcp('mcp_configure', { origins: [origin], authorize: true, tools: ['browser_navigate'] })
  await mcp('mcp_enable')
  const visit = await mcp('mcp_test', { tool: 'browser_navigate', arguments: { url: `${origin}/cdn-cgi/trace` } })
  assert.match(JSON.stringify(visit), /https:\/\/1\.1\.1\.1\/cdn-cgi\/trace/)
  assert.equal(visit.error ?? visit.result?.error, undefined)
  assert.doesNotMatch(JSON.stringify(visit), /net::ERR|"isError":true/)
  await page.locator('#tools').getByRole('button', { name: '设置' }).click()
  const dialog = page.locator('#dialog')
  await dialog.getByRole('button', { name: '插件与 Skill' }).click()
  await dialog.getByText('Playwright MCP', { exact: false }).first().waitFor({ state: 'visible' })
  await page.screenshot({ path: join(build, 'v15-closeout-desktop.png'), animations: 'disabled' })
  await mcp('mcp_disable')
  assert.deepEqual(errors, [])
  console.log('PASS packaged upstream Playwright MCP discovery and public HTTPS navigation')
} finally {
  await launched.close()
  const [code] = await exited
  assert.equal(code, 0)
  console.log(`PASS packaged exe exit (${code}); isolated state ${isolated}`)
}
