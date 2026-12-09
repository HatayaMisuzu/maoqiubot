const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { existsSync, mkdirSync, rmSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')

function notificationApp(root) {
  const suffix = createHash('sha256').update(resolve(root).toLowerCase()).digest('hex').slice(0, 12)
  return {
    id: 'local.xiaomaoqiu.workbench.' + suffix,
    shortcut: process.env.APPDATA && join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `小毛球 Bot 工作台 (${suffix}).lnk`)
  }
}

const command = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$manager = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$notifier = $manager::CreateToastNotifier($env:MAOQIU_TOAST_ID)
$text = [Console]::In.ReadToEnd()
if ($text.Length -gt 0) {
  $xml = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]::new()
  $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual></toast>')
  $texts = $xml.GetElementsByTagName('text')
  [void]$texts.Item(0).AppendChild($xml.CreateTextNode('小毛球提醒'))
  [void]$texts.Item(1).AppendChild($xml.CreateTextNode($text))
  $toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($xml)
  $notifier.Show($toast)
}
if ($null -ne $notifier.Setting) {
  $notifier.Setting.ToString()
} elseif (0 -eq (Get-ItemPropertyValue -Path 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\PushNotifications' -Name ToastEnabled -ErrorAction SilentlyContinue)) {
  'DisabledForUser'
} else {
  'ShortcutRegistered'
}
`, 'utf16le').toString('base64')

function windowsNotification(root, body = '') {
  const { id, shortcut } = notificationApp(root)
  if (process.platform !== 'win32' || !shortcut || !existsSync(shortcut))
    return Promise.resolve('ShortcutMissing')
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // The task result is data for the XML text node. The PowerShell source is fixed.
  const text = Array.from(body, char => {
    const code = char.codePointAt(0)
    return code >= 32 && !(code >= 0xd800 && code <= 0xdfff) && code !== 0xfffe && code !== 0xffff ? char : ' '
  }).slice(0, 300).join('').trim()
  return new Promise((resolve, reject) => {
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
      windowsHide: true, timeout: 8000, maxBuffer: 32768, env: { ...process.env, MAOQIU_TOAST_ID: id }
    }, (error, stdout) => {
      if (error) reject(Error('无法调用 Windows 通知接口'))
      else resolve(stdout.trim())
    })
    child.stdin.on('error', () => {})
    child.stdin.end(text, 'utf8')
  })
}

function installedNotifier(root) {
  let pending = Promise.resolve()
  let queued = 0
  let reported = false
  return body => {
    if (typeof body !== 'string' || !body.trim() || queued >= 8) return
    queued++
    pending = pending.then(async () => {
      try {
        await windowsNotification(root, body)
        reported = false
      } catch {
        if (!reported) console.warn('Windows 通知发送失败')
        reported = true
      } finally {
        queued--
      }
    })
  }
}

function updateNotificationShortcut(root, profile, enable) {
  const { app, shell } = require('electron')
  const { id, shortcut } = notificationApp(root)
  if (!shortcut) throw Error('找不到当前 Windows 用户的开始菜单')
  app.setPath('userData', profile)
  return app.whenReady().then(() => {
    const target = join(root, 'MaoQiu.exe')
    if (existsSync(shortcut)) {
      const existing = shell.readShortcutLink(shortcut)
      if (existing.target.toLowerCase() !== target.toLowerCase() || existing.appUserModelId !== id)
        throw Error('开始菜单中的同名快捷方式不属于当前毛球')
      if (!enable) rmSync(shortcut)
    } else if (enable) {
      mkdirSync(dirname(shortcut), { recursive: true })
      if (!shell.writeShortcutLink(shortcut, { target, cwd: root, appUserModelId: id, description: '打开小毛球 Bot 工作台' }))
        throw Error('无法创建毛球的开始菜单快捷方式')
    }
  })
}

if (process.versions.electron && process.env.MAOQIU_NOTIFICATION_SHORTCUT && process.env.MAOQIU_NOTIFICATION_PROFILE &&
    (process.argv.includes('--enable') || process.argv.includes('--disable'))) {
  const { app } = require('electron')
  void Promise.resolve().then(() =>
    updateNotificationShortcut(process.env.MAOQIU_NOTIFICATION_SHORTCUT, process.env.MAOQIU_NOTIFICATION_PROFILE, process.argv.includes('--enable'))
  ).then(() => app.exit(0), error => {
    console.error(error.message)
    app.exit(1)
  })
}

module.exports = { installedNotifier, notificationApp, windowsNotification }
