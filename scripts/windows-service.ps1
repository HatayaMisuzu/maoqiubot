<#
.SYNOPSIS
  可选的 Windows 常驻后台宿主管理脚本（基于原生任务计划程序 Task Scheduler）。
  默认绝不自动安装或启用开机启动项；支持安装、查看状态、启动、停止和彻底卸载。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action status
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action install -DataDir "E:\xiaomaoqiu\data" -Port 4317
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action start
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action stop
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action uninstall
  powershell -File scripts\windows-service.ps1 -Action install -InstallationDir "E:\MaoQiu"
#>
param(
  [ValidateSet('install', 'uninstall', 'status', 'start', 'stop', 'backup-install', 'backup-status', 'backup-uninstall')]
  [string]$Action = 'status',
  [string]$TaskName = 'XiaomaoqiuWorkbenchHost',
  [string]$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$DataDir = (Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')).Path 'data'),
  [int]$Port = 4317,
  [switch]$WithConnector,
  [string]$InstallationDir,
  [ValidatePattern('^(?:[01][0-9]|2[0-3]):[0-5][0-9]$')]
  [string]$BackupAt = '12:00'
)

$ErrorActionPreference = 'Stop'
if ($Action.StartsWith('backup-') -and -not $InstallationDir) { throw '定期备份需要指定独立安装目录。' }
if ($InstallationDir) {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $installed = (Resolve-Path -LiteralPath $InstallationDir).ProviderPath
  $entry = Join-Path $installed 'MaoQiu.exe'
  if (-not (Test-Path -LiteralPath $entry -PathType Leaf) -or
      -not (Test-Path -LiteralPath (Join-Path $installed 'runtime\supervisor.cjs') -PathType Leaf)) {
    throw '请选择支持后台监督的毛球安装目录。'
  }
  if (-not $PSBoundParameters.ContainsKey('TaskName')) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
      $suffix = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($installed.ToLowerInvariant())))
      $TaskName = 'Xiaomaoqiu-' + $suffix.Replace('-', '').Substring(0, 12)
    } finally {
      $hash.Dispose()
    }
  }
  if ($TaskName -notmatch '^[a-zA-Z0-9_-]{1,80}$') { throw '计划任务名称只接受字母、数字、下划线或连字符。' }
  if ($Action.StartsWith('backup-')) {
    $backupTask = $TaskName + '-backup'
    $task = Get-ScheduledTask -TaskName $backupTask -TaskPath '\' -ErrorAction SilentlyContinue
    if ($task) {
      $actions = @($task.Actions)
      if ($actions.Count -ne 1 -or $actions[0].Execute -ne $entry -or $actions[0].Arguments -ne 'backup-daily') {
        throw '同名备份任务指向其他程序，请使用不同名称。'
      }
    }
    if ($Action -eq 'backup-install' -and (-not $task -or $PSBoundParameters.ContainsKey('BackupAt'))) {
      $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
      $backupTime = [DateTime]::ParseExact($BackupAt, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
      $taskOptions = @{
        TaskName = $backupTask; TaskPath = '\'
        Principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
        Trigger = New-ScheduledTaskTrigger -Daily -At $backupTime
        Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
        Action = New-ScheduledTaskAction -Execute $entry -Argument 'backup-daily' -WorkingDirectory $installed
        Description = '毛球独立安装的每日数据备份'
      }
      Register-ScheduledTask @taskOptions -Force:([bool]$task) | Out-Null
    }
    if ($Action -eq 'backup-uninstall' -and $task) {
      if ($task.State -eq 'Running') { throw '备份仍在运行，请在完成后卸载计划任务。' }
      Unregister-ScheduledTask -InputObject $task -Confirm:$false
    }
    $currentTask = Get-ScheduledTask -TaskName $backupTask -TaskPath '\' -ErrorAction SilentlyContinue
    $info = if ($currentTask) { Get-ScheduledTaskInfo -InputObject $currentTask }
    [pscustomobject]@{
      task = $backupTask; scheduled = [bool]$currentTask; taskState = "$($currentTask.State)"
      lastRunTime = $info.LastRunTime; lastTaskResult = $info.LastTaskResult; nextRunTime = $info.NextRunTime
    } | ConvertTo-Json
    return
  }
  $task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
  if ($task) {
    $actions = @($task.Actions)
    if ($actions.Count -ne 1 -or $actions[0].Execute -ne $entry -or $actions[0].Arguments -ne 'supervise') {
      throw '同名计划任务指向其他程序，请使用不同名称。'
    }
  }

  function Invoke-InstalledMaoQiu([string]$Command) {
    $info = [Diagnostics.ProcessStartInfo]::new($entry, $Command)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($info)
    try {
      $output = $process.StandardOutput.ReadToEndAsync()
      $details = $process.StandardError.ReadToEndAsync()
      if (-not $process.WaitForExit(95000)) { throw "毛球操作超时 ($Command)，请查询服务状态。" }
      if ($process.ExitCode -ne 0) {
        $reason = $details.Result.Trim()
        if ($reason) { throw $reason }
        throw "毛球操作失败 ($Command)，请查看安装目录中的 host.log。"
      }
      $output.Result.Trim()
    } finally {
      $process.Dispose()
    }
  }

  switch ($Action) {
    'install' {
      if (-not $task) {
        $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
        $settingsOptions = @{
          AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; ExecutionTimeLimit = [TimeSpan]::Zero
          MultipleInstances = 'IgnoreNew'; RestartCount = 3; RestartInterval = New-TimeSpan -Minutes 1
        }
        $taskOptions = @{
          TaskName = $TaskName; TaskPath = '\'; Principal = $principal; Trigger = $trigger
          Settings = New-ScheduledTaskSettingsSet @settingsOptions
          Action = New-ScheduledTaskAction -Execute $entry -Argument 'supervise' -WorkingDirectory $installed
          Description = '毛球独立宿主的登录自启与崩溃恢复'
        }
        Register-ScheduledTask @taskOptions | Out-Null
      }
    }
    'start' {
      if (-not $task) { throw "计划任务 [$TaskName] 尚未安装。" }
      Invoke-InstalledMaoQiu 'background' | Out-Null
      Start-ScheduledTask -InputObject $task
    }
    'stop' {
      Invoke-InstalledMaoQiu 'stop' | Out-Null
    }
    'uninstall' {
      if ($task) {
        Invoke-InstalledMaoQiu 'stop' | Out-Null
        Invoke-InstalledMaoQiu 'disable-supervision' | Out-Null
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        do {
          $watcher = (Invoke-InstalledMaoQiu 'status' | ConvertFrom-Json).supervision
          if ($watcher.state -eq 'inactive') { break }
          if ([DateTime]::UtcNow -ge $deadline) { throw '监督进程仍在退出，请稍后重试卸载。' }
          Start-Sleep -Milliseconds 250
        } while ($true)
        Unregister-ScheduledTask -InputObject $task -Confirm:$false
        $pauseFile = Join-Path $installed 'supervision-paused'
        if (Test-Path -LiteralPath $pauseFile -PathType Leaf) {
          Remove-Item -LiteralPath $pauseFile -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
  $currentTask = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
  $status = Invoke-InstalledMaoQiu 'status' | ConvertFrom-Json
  [pscustomobject]@{ task = $TaskName; scheduled = [bool]$currentTask; taskState = "$($currentTask.State)"; host = $status } |
    ConvertTo-Json -Depth 8
  return
}

$nodeExe = (Get-Command node -ErrorAction Stop).Source
$entryScript = if ($WithConnector) { Join-Path $RepoDir 'scripts\local.ts' } else { Join-Path $RepoDir 'server\index.ts' }

function Show-Status {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $lockFile = Join-Path $DataDir 'host.lock'
  $lockInfo = if (Test-Path $lockFile) { Get-Content $lockFile -Raw } else { '无活跃 host.lock' }
  if (-not $task) {
    Write-Output "计划任务 [$TaskName] 未安装。宿主锁状态: $lockInfo"
    return
  }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Output "计划任务 [$TaskName] 状态: $($task.State), 上次运行: $($info.LastRunTime), 结果码: $($info.LastTaskResult)"
  Write-Output "宿主锁状态: $lockInfo"
}

switch ($Action) {
  'status' {
    Show-Status
  }
  'install' {
    $cmd = "set MAOQIU_DATA=$DataDir&& set PORT=$Port&& `"$nodeExe`" `"$entryScript`""
    $actionObj = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c $cmd" -WorkingDirectory $RepoDir
    $triggerObj = New-ScheduledTaskTrigger -AtLogOn
    $settingsObj = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $TaskName -Action $actionObj -Trigger $triggerObj -Settings $settingsObj -Description '小毛球工作台常驻独立宿主（单实例锁保护，可用本脚本随时启停与卸载）' -Force | Out-Null
    Write-Output "已注册登录自启任务 [$TaskName]（入口：$entryScript，数据目录：$DataDir，端口：$Port）。"
    Write-Output "如需桌面窗口连接此独立宿主而不启动第二个调度器，请设置环境变量 MAOQIU_ATTACH_URL=http://127.0.0.1:$Port 后启动桌面端。"
  }
  'start' {
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 1
    Show-Status
  }
  'stop' {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $lockFile = Join-Path $DataDir 'host.lock'
    if (Test-Path $lockFile) {
      try {
        $lock = Get-Content $lockFile -Raw | ConvertFrom-Json
        if ($lock.pid) { Stop-Process -Id ([int]$lock.pid) -ErrorAction SilentlyContinue }
      } catch {}
    }
    Show-Status
  }
  'uninstall' {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "已卸载常驻任务 [$TaskName]。"
  }
}
