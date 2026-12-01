[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$InstallRoot,
  [ValidateSet('all','markitdown','pandoc','ripgrep')][string]$Tool = 'all',
  [ValidateSet('Install','Check','Uninstall')][string]$Action = 'Install',
  [string]$PythonPath
)

$ErrorActionPreference = 'Stop'
if ([System.Environment]::OSVersion.Platform -ne 'Win32NT' -or
  [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
  throw 'This installer supports Windows x64. Other platforms can use the official releases.'
}
if (-not [System.IO.Path]::IsPathRooted($InstallRoot)) {
  throw 'Supply the absolute document-tools directory for the workbench.'
}
if (-not (Test-Path -LiteralPath $InstallRoot -PathType Container)) {
  if ($Action -ne 'Install') {
    Write-Output 'No local document tools are installed at this path.'
    return
  }
  New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
}
$root = (Get-Item -LiteralPath $InstallRoot).FullName
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) {
  throw 'Installation directory must be a regular local directory.'
}

$packages = @{
  markitdown = @{
    folder='markitdown'; program='Scripts/python.exe'
    probe=@('-I','-c','import markitdown; from importlib.metadata import version; print(version(markitdown.__name__))')
  }
  pandoc = @{
    folder='pandoc-3.14'; program='pandoc.exe'; probe=@('--version')
    url='https://github.com/jgm/pandoc/releases/download/3.14/pandoc-3.14-windows-x86_64.zip'
    digest='0144b96e8c7b023fd382ec5ef5bdc475e873f1019d6fa72502492df2c9a94a3b'
  }
  ripgrep = @{
    folder='ripgrep-16.0.0-x86_64-pc-windows-msvc'; program='rg.exe'; probe=@('--version')
    url='https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip'
    digest='f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931'
  }
}
$selection = if ($Tool -eq 'all') { 'markitdown','pandoc','ripgrep' } else { $Tool }
foreach ($item in $selection) {
  $package = $packages[$item]
  $folder = Join-Path $root $package.folder
  $exe = Join-Path $folder $package.program
  $existing = Get-Item -LiteralPath $folder -ErrorAction SilentlyContinue
  if ($existing -and (-not $existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
    throw ('Invalid installation path for ' + $item)
  }
  if ($Action -eq 'Uninstall') {
    if ($existing) {
      $archiveName = '.disabled-' + $package.folder + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
      Rename-Item -LiteralPath $folder -NewName $archiveName
      Write-Output ($item + ' archived in ' + (Join-Path $root $archiveName))
    }
    continue
  }
  if (-not $existing -and $Action -eq 'Install') {
    if ($item -eq 'markitdown') {
      if (-not $PythonPath) { $PythonPath = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source }
      if (-not [System.IO.Path]::IsPathRooted($PythonPath)) { throw 'PythonPath must be absolute.' }
      & $PythonPath -I -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 13) and sys.maxsize > 2**32 else 1)'
      if ($LASTEXITCODE -ne 0) { throw 'MarkItDown requires Python 3.13 x64 for the pinned Windows environment.' }
      & $PythonPath -I -m venv $folder
      if ($LASTEXITCODE -ne 0) { throw 'Could not create the MarkItDown environment.' }
      & $exe -I -m pip --isolated --disable-pip-version-check install --only-binary=:all: --index-url https://pypi.org/simple --requirement (Join-Path $PSScriptRoot 'requirements-windows.txt')
      if ($LASTEXITCODE -ne 0) { throw 'MarkItDown installation failed. Check the error, uninstall the partial environment and retry.' }
    } else {
      $archive = Join-Path $root ('.' + $item + '-' + [Guid]::NewGuid().ToString('N') + '.zip')
      try {
        Invoke-WebRequest -UseBasicParsing -Uri $package.url -OutFile $archive
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $package.digest) {
          throw ('Release checksum mismatch for ' + $item)
        }
        Expand-Archive -LiteralPath $archive -DestinationPath $root
      } finally {
        if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
      }
    }
  }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    if ($Action -eq 'Check') { Write-Output ($item + ' missing'); continue }
    throw ('Missing executable for ' + $item)
  }
  $toolArguments = $package.probe
  $versionOutput = & $exe @toolArguments
  if ($LASTEXITCODE -ne 0) { throw ('Version check failed for ' + $item) }
  Write-Output ($versionOutput | Select-Object -First 1)
}
