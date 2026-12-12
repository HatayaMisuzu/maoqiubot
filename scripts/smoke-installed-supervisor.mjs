import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { checkedDirectory } from './package-desktop.mjs'

const preview = checkedDirectory(process.argv[2] ?? '.')
const build = resolve(import.meta.dirname, '..', 'build')
const relativePath = relative(build, preview)
assert.ok(relativePath && !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith('..' + sep),
  '只允许在 build 下的隔离安装中测试后台监督')

const entry = join(preview, 'MaoQiu.exe')
const dataDir = join(preview, 'data')
const service = join(import.meta.dirname, 'windows-service.ps1')
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const task = 'Xiaomaoqiu-Test-' + randomUUID().slice(0, 8)
const exec = promisify(execFile)
const call = async (file, args, { timeout = 35000, env } = {}) =>
  (await exec(file, args, { timeout, env, encoding: 'utf8', windowsHide: true })).stdout.replace(/^\uFEFF/, '').trim()
const run = (...args) => call(entry, args)
const status = async () => JSON.parse(await run('status'))
const scheduled = async action => JSON.parse(await call(powershell, ['-NoProfile', '-NonInteractive', '-File', service,
  '-Action', action, '-TaskName', task, '-InstallationDir', preview]))
const ps = source => call(powershell, ['-NoProfile', '-NonInteractive', '-Command', source], {
  env: { ...process.env, MAOQIU_TEST_TASK: task }
})

async function waitFor(label, predicate, duration = 20000) {
  const expire = performance.now() + duration
  while (performance.now() < expire) {
    const result = await predicate()
    if (result) return result
    await delay(250)
  }
  assert.fail('等待超时：' + label)
}

async function api(path, body) {
  const { port } = JSON.parse(readFileSync(join(dataDir, 'host.lock'), 'utf8'))
  const { ownerToken } = JSON.parse(readFileSync(join(dataDir, 'access.local.json'), 'utf8'))
  const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(4500)
  })
  assert.ok(response.ok, `预览接口 ${path} 返回 ${response.status}`)
  return response.json()
}

async function killTestHost(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  const source = `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}'; $p.ExecutablePath`
  assert.equal((await ps(source)).toLowerCase(), join(preview, 'runtime', 'node.exe').toLowerCase())
  process.kill(pid, 'SIGKILL')
}

const mode = process.argv[3] ?? '--direct'
if (process.argv.length > 4 || !['--direct', '--scheduled'].includes(mode)) throw Error('请使用 --direct 或 --scheduled')
const direct = mode === '--direct'
const initial = await status()
assert.equal(initial.running, false)
assert.deepEqual(initial.supervision, { state: 'inactive', paused: false }, '测试须使用未启动的全新隔离安装')
try {
  if (direct) {
    const supervisor = spawn(entry, ['supervise'], { windowsHide: true, stdio: 'ignore' })
    supervisor.on('error', error => { throw error })
  } else {
    const installed = await scheduled('install')
    assert.equal(installed.scheduled, true)
    const config = JSON.parse(await ps(String.raw`
      $task = Get-ScheduledTask -TaskName $env:MAOQIU_TEST_TASK -TaskPath '\'
      [pscustomobject]@{
        trigger = $task.Triggers[0].CimClass.CimClassName
        account = $task.Triggers[0].UserId
        interactive = $task.Principal.LogonType.ToString()
        runLevel = $task.Principal.RunLevel.ToString()
      } | ConvertTo-Json -Compress
    `))
    assert.equal(config.trigger, 'MSFT_TaskLogonTrigger')
    assert.ok(config.account, '登录触发器须限定当前用户')
    assert.equal(config.interactive, 'Interactive')
    assert.equal(config.runLevel, 'Limited')
    await ps('Start-ScheduledTask -TaskName $env:MAOQIU_TEST_TASK -TaskPath "\\" -ErrorAction Stop')
  }
  const before = await waitFor('监督进程从冷态启动宿主', async () => {
    const now = await status()
    if (now.connector && now.supervision.state === 'watching') return now
  })
  assert.ok(before.startedAt)
  await call(entry, ['supervise'], { timeout: 3500 })
  assert.equal((await status()).supervision.pid, before.supervision.pid)

  const thread = await api('/threads', { instanceId: 'main', title: '后台监督隔离验收' })
  const cancelledDue = new Date(Date.now() + 6500).toISOString()
  const cancelledReminder = await api('/automations/schedules', {
    originThreadId: thread.id, name: '已取消的隔离提醒', instruction: '这条提醒已被取消',
    actionKind: 'reminder', triggerKind: 'once', triggerConfig: { runAt: cancelledDue },
    timezone: 'Asia/Shanghai', misfirePolicy: 'coalesce'
  })
  await api(`/automations/schedules/${cancelledReminder.id}/cancel`, { expectedRevision: cancelledReminder.revision })
  const cancelledGoal = await api('/goals', {
    originThreadId: thread.id, title: '已取消的隔离目标', goalText: '在指定时间检查隔离环境',
    mode: 'watch', watchTrigger: { triggerKind: 'once', triggerConfig: { runAt: cancelledDue } }
  })
  await api(`/goals/${cancelledGoal.id}/stop`, { expectedRevision: cancelledGoal.revision })
  const reminder = await api('/automations/schedules', {
    originThreadId: thread.id, name: '监督进程崩溃恢复提醒', instruction: '记录一次隔离验收回执',
    actionKind: 'reminder', triggerKind: 'once', triggerConfig: { runAt: new Date(Date.now() + 2600).toISOString() },
    timezone: 'Asia/Shanghai', misfirePolicy: 'coalesce'
  })
  await killTestHost(before.pid)
  const restarted = await waitFor('监督进程重启宿主并连接 Agent', async () => {
    const now = await status()
    if (now.connector && now.pid !== before.pid && now.supervision.state === 'watching') return now
  })
  assert.equal(restarted.supervision.pid, before.supervision.pid)
  assert.equal(restarted.supervision.lastFailure.reason, '宿主进程已退出')
  const occurrence = `/automations/schedules/${reminder.id}/occurrences`
  const completed = async () => (await api(occurrence)).items.filter(item => item.status === 'completed')
  await waitFor('提醒补跑', async () => (await completed()).length === 1)
  const diagnostics = JSON.parse(await run('diagnostics'))
  assert.equal(diagnostics.pid, restarted.pid)
  assert.match(diagnostics.nodeVersion, /^v\d+\./)
  assert.ok(diagnostics.workers.length > 0)
  assert.ok(Array.isArray(diagnostics.runs) && Array.isArray(diagnostics.automations) && Array.isArray(diagnostics.goals))
  assert.ok(!JSON.stringify(diagnostics).includes('记录一次隔离验收回执'))
  console.log((direct ? '直接监督进程' : '计划任务') + '从冷态启动，结束隔离宿主后自动获得新 PID，待执行提醒最终只完成一次。')

  const label = 'supervised-' + randomUUID().slice(0, 8)
  await call(process.execPath, [join(import.meta.dirname, 'install-preview.mjs'), '--stage', preview, label])
  await run('update', label)
  const updated = await status()
  assert.equal(updated.release, label)
  assert.notEqual(updated.pid, restarted.pid)
  assert.equal(updated.supervision.pid, before.supervision.pid)
  await delay(3500)
  assert.equal((await status()).pid, updated.pid)
  assert.equal((await completed()).length, 1)

  const stopped = direct ? (await run('stop'), {host: await status()}) : await scheduled('stop')
  if (!direct) assert.equal(stopped.scheduled, true)
  assert.equal(stopped.host.running, false)
  assert.equal(stopped.host.supervision.state, 'paused')
  await delay(3500)
  assert.equal((await status()).running, false)
  if (direct) await run('background')
  else await scheduled('start')
  await waitFor('明确启动解除暂停', async () => {
    const now = await status()
    return now.connector && now.supervision.state === 'watching'
  })
  assert.equal((await completed()).length, 1)
  await delay(Math.max(0, Date.parse(cancelledDue) + 1500 - Date.now()))
  assert.equal((await api(`/automations/schedules/${cancelledReminder.id}`)).state, 'cancelled')
  assert.deepEqual((await api(`/automations/schedules/${cancelledReminder.id}/occurrences`)).items, [])
  const goal = await api(`/goals/${cancelledGoal.id}`)
  assert.equal(goal.status, 'cancelled')
  assert.equal(goal.iterationCount, 0)
  assert.equal((await api(`/automations/schedules/${cancelledGoal.scheduleId}`)).state, 'cancelled')
  console.log('已取消的提醒和监控目标经过宿主崩溃、更新与重新启动，仍保持取消且未执行。')
  console.log('在线更新交接、用户主动停止保持暂停、显式启动以及回执去重通过。')
} finally {
  if (direct) {
    try { await run('stop') } finally { await run('disable-supervision') }
  } else await scheduled('uninstall')
}
const removed = direct ? { host: await status() } : await scheduled('status')
assert.equal(removed.host.running, false)
if (!direct) assert.equal(removed.scheduled, false)
await waitFor('卸载计划任务后监督进程退出', async () => (await status()).supervision.state === 'inactive')
console.log(direct ? '监督进程已退出，未注册系统任务。' : '计划任务与监督进程均已退出，隔离宿主已停止。')
