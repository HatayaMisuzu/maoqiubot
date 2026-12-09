import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron } from 'playwright'
import { checkedDirectory } from './package-desktop.mjs'

const preview = checkedDirectory(process.argv[2] ?? '.')
const build = resolve(import.meta.dirname, '..', 'build')
const relativePath = relative(build, preview)
assert.ok(relativePath && !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith('..' + sep),
  '只允许测试 build 下的隔离安装')
const entry = join(preview, 'MaoQiu.exe')
const electron = join(preview, 'runtime', 'electron', 'electron.exe')
const dataDir = join(preview, 'data')
const release = readFileSync(join(preview, 'current'), 'utf8').trim()
const { releasePath } = createRequire(import.meta.url)('../desktop/launcher/release-layout.cjs')
const appRoot = releasePath(preview, release)
assert.ok(appRoot)
const run = (...args) => execFileSync(entry, args, { encoding: 'utf8', timeout: 60000, windowsHide: true }).trim()
const status = () => JSON.parse(run('status'))
const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const connectorFile = join(dataDir, 'desktop-connector.json')
const originalConnector = readFileSync(connectorFile, 'utf8')
assert.deepEqual(JSON.parse(originalConnector).instances, [], '测试需要空白的独立连接器配置')

function desktopProcesses() {
  const source = "$p = @(Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:MAOQIU_PROBE_ELECTRON }); " +
    "[pscustomobject]@{ count=$p.Count; window=@($p | Where-Object { $_.MainWindowHandle -ne 0 }).Count } | ConvertTo-Json -Compress"
  return JSON.parse(execFileSync(powerShell, ['-NoProfile', '-Command', source], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, MAOQIU_PROBE_ELECTRON: electron }
  }))
}
async function waitUntil(predicate, problem) {
  const deadline = Date.now() + 12000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, problem)
    await delay(200)
  }
}

assert.equal(status().running, false, '测试前须停止该隔离宿主')
assert.equal(desktopProcesses().count, 0, '测试前须退出该隔离界面')
let launched
try {
  const start = performance.now()
  run()
  await waitUntil(() => desktopProcesses().window === 1, '原生入口未打开窗口')
  console.log(`原生窗口已显示 (${Math.round(performance.now() - start)} ms)，EXE 为 ${statSync(entry).size} B`)

  const first = status()
  assert.equal(first.release, release)
  assert.equal(first.running, true)
  run('close-ui')
  await waitUntil(() => desktopProcesses().count === 0, '退出界面后仍有 Electron 进程')
  run('background')
  assert.equal(status().pid, first.pid, '界面退出不应重启宿主')

  const { port } = JSON.parse(readFileSync(join(dataDir, 'host.lock'), 'utf8'))
  const apiRoot = `http://127.0.0.1:${port}/api/v1`
  const authEndpoint = await fetch(apiRoot + '/runtime/installed')
  assert.equal(authEndpoint.status, 401)
  const { ownerToken } = JSON.parse(readFileSync(join(dataDir, 'access.local.json'), 'utf8'))
  const api = async (route, body) => {
    const response = await fetch(apiRoot + route, {
      headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {})
    })
    assert.ok(response.ok, `预览接口 ${route} 返回 ${response.status}`)
    return response.json()
  }
  const source = await api('/threads', { instanceId: 'main', title: '后台提醒隔离验收' })
  const reminder = await api('/automations/schedules', {
    originThreadId: source.id,
    name: '隔离宿主后台提醒验收', instruction: '记录一次已到期的测试提醒', actionKind: 'reminder',
    triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 3000).toISOString() }, timezone: 'Asia/Shanghai'
  })
  assert.ok(reminder.id)
  const occurrences = `/automations/schedules/${reminder.id}/occurrences`
  const deadline = Date.now() + 15000
  let completed = []
  while (Date.now() < deadline) {
    completed = (await api(occurrences)).items.filter(item => item.status === 'completed')
    if (completed.length) break
    await delay(300)
  }
  assert.equal(completed.length, 1, '后台提醒应在 Electron 全部退出时自行执行一次')
  assert.equal(desktopProcesses().count, 0)
  console.log('后台一次性提醒按时执行，已读取持久化回执。')
  launched = await _electron.launch({ executablePath: electron, args: [appRoot], timeout: 25000, env: {
    MAOQIU_DATA: dataDir, MAOQIU_RELEASE: release, MAOQIU_MANAGED_ATTACH: '1',
    MAOQIU_DESKTOP_PROFILE: join(preview, 'desktop-profile'), MAOQIU_DISABLE_GLOBAL_SHORTCUT: '1'
  } })
  const page = await launched.firstWindow()
  await page.locator('#tools').getByRole('button', { name: '设置' }).click()
  await page.getByRole('button', { name: '插件与 Skill' }).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#session').getByRole('button', { name: 'Agent 设置', exact: true }).click()
  await page.getByRole('button', { name: '执行实例与工作区', exact: true }).click()
  const initialSettings = await page.evaluate(() => window.maoqiuDesktop.settings())
  assert.equal(initialSettings.connectorRunning, true)
  assert.ok(initialSettings.connectorGeneration)
  const fixture = join(preview, 'settings-fixture')
  mkdirSync(fixture, { recursive: true })
  const agentPath = join(fixture, 'agent.cjs')
  const launcherPath = join(fixture, 'dsh.cmd')
  writeFileSync(agentPath, String.raw`
const { createInterface } = require('node:readline')
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} }
  }) + '\n')
})
`)
  writeFileSync(launcherPath, `@"${join(preview, 'runtime', 'node.exe')}" "${agentPath}"\r\n`)
  await page.getByRole('button', { name: '新增实例', exact: true }).click()
  await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption('dsh')
  await page.getByLabel('实例 ID', { exact: true }).fill('fixture-settings')
  await page.getByLabel('显示名称', { exact: true }).fill('隔离连接器设置验收')
  await page.getByLabel('官方可执行程序名或完整路径', { exact: true }).fill(launcherPath)
  await page.getByLabel('工作区目录', { exact: true }).fill(fixture)
  await page.locator('#dialog .form-advanced > summary').click()
  await page.getByLabel('Agent 配置目录').fill(join(fixture, 'dsh-home'))
  await page.getByRole('button', { name: '保存实例', exact: true }).click()
  await page.getByText('隔离连接器设置验收', { exact: true }).waitFor()
  await page.getByRole('button', { name: '测试连接', exact: true }).click()
  await page.getByText('本次实例登记已确认。模型调用仍取决于模型配置和额度。', { exact: true }).waitFor({ timeout: 30000 })
  const restarted = await page.evaluate(() => window.maoqiuDesktop.settings())
  assert.notEqual(restarted.connectorGeneration, initialSettings.connectorGeneration)
  assert.ok(restarted.connectorRegistration.instances.some(item => item.id === 'fixture-settings' && item.online))
  console.log('在桌面设置保存隔离实例，通过测试连接完成新一代连接器 ACP 握手，宿主 PID 保持。')
  const projectName = `独立宿主 Windows 验收 ${Date.now()}`
  const result = await page.evaluate(async name => {
    const { api } = await import('/lib.js')
    const project = await api('/projects', { name })
    const projects = await api('/projects')
    return projects.items?.find(item => item.id === project.id)?.name
  }, projectName)
  assert.equal(result, projectName)
  assert.equal(status().pid, first.pid)
  console.log('退出界面后 Electron 已释放。重新打开、附着原宿主、打开设置和项目落盘通过。')
} finally {
  try {
    if (launched) {
      const exited = once(launched.process(), 'exit')
      await launched.close()
      assert.equal((await exited)[0], 0)
    }
  } finally {
    run('close-ui')
    if (status().running) run('stop')
    writeFileSync(connectorFile, originalConnector)
  }
}
await waitUntil(() => desktopProcesses().count === 0, '测试结束后仍有 Electron 进程')
assert.equal(status().running, false)
console.log('独立宿主已正常停止。')
