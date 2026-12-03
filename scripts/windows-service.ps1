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
#>
param(
  [ValidateSet('install', 'uninstall', 'status', 'start', 'stop')]
  [string]$Action = 'status',
  [string]$TaskName = 'XiaomaoqiuWorkbenchHost',
  [string]$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$DataDir = (Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')).Path 'data'),
  [int]$Port = 4317,
  [switch]$WithConnector
)

$ErrorActionPreference = 'Stop'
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
