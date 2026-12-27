param(
  [string]$From = "",
  [string]$Tag = "",
  [int]$Port = 5050,
  [int]$HttpsPort = 5443,
  [switch]$NoAutoStart,
  [switch]$NoOpen,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Repo = if ($env:AIRBRIDGE_REPO) { $env:AIRBRIDGE_REPO } else { "ursishant/airbridge" }
$InstallDir = Join-Path $env:LOCALAPPDATA "AirBridge"
$BinPath = Join-Path $InstallDir "AirBridge.exe"
$LauncherPath = Join-Path $InstallDir "launch-airbridge.ps1"
$DataDir = Join-Path $env:LOCALAPPDATA "AirBridge\data"
$UploadsDir = Join-Path $HOME "Downloads\AirBridge"
$StartMenuShortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\AirBridge.lnk"
$DesktopShortcut = Join-Path $HOME "Desktop\AirBridge.lnk"
$StartupShortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup\AirBridge.lnk"

function Stop-AirBridgeProcess {
  $procs = @(Get-Process -Name "AirBridge" -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) {
    return
  }
  $procs | Stop-Process -Force -ErrorAction SilentlyContinue
  foreach ($proc in $procs) {
    try {
      if (-not $proc.HasExited) {
        $null = $proc.WaitForExit(10000)
      }
    } catch {
      # Process already exited or handle unavailable
    }
  }
  for ($i = 0; $i -lt 20; $i++) {
    $remaining = @(Get-Process -Name "AirBridge" -ErrorAction SilentlyContinue)
    if ($remaining.Count -eq 0) {
      break
    }
    Start-Sleep -Milliseconds 250
  }
}

function Copy-AirBridgeBinary {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath
  )
  Stop-AirBridgeProcess
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    try {
      Copy-Item -Force -LiteralPath $SourcePath -Destination $DestinationPath
      return
    } catch {
      if ($attempt -eq 5) {
        throw
      }
      Start-Sleep -Milliseconds 300
    }
  }
}

function ConvertTo-PsSingleQuotedString {
  param([string]$Value)
  return "'" + ($Value -replace "'", "''") + "'"
}

if ($Uninstall) {
  Stop-AirBridgeProcess
  foreach ($p in @($StartMenuShortcut, $DesktopShortcut, $StartupShortcut, $LauncherPath, $BinPath)) {
    if (Test-Path -LiteralPath $p) { Remove-Item -Force -LiteralPath $p }
  }
  Write-Host "Removed AirBridge executable, launcher, and shortcuts. Saved files in $UploadsDir were kept."
  exit 0
}

New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir, $UploadsDir | Out-Null

if ($From -ne "") {
  if (-not (Test-Path -LiteralPath $From)) {
    throw "Binary not found: $From"
  }
  Copy-AirBridgeBinary -SourcePath $From -DestinationPath $BinPath
} else {
  $ApiUrl = if ($Tag -ne "") {
    "https://api.github.com/repos/$Repo/releases/tags/$Tag"
  } else {
    "https://api.github.com/repos/$Repo/releases"
  }
  $Releases = Invoke-RestMethod -Uri $ApiUrl -Headers @{ "User-Agent" = "AirBridge-Installer" }
  if ($Releases -isnot [System.Array]) { $Releases = @($Releases) }

  $Asset = $null
  $Sums = $null
  foreach ($Rel in $Releases) {
    if ($Rel.draft) { continue }
    $Found = $Rel.assets | Where-Object { $_.name -like "*windows-x64.zip" } | Select-Object -First 1
    if ($Found) {
      $Asset = $Found
      $Sums = $Rel.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1
      break
    }
  }
  if (-not $Asset) {
    throw "Could not find a windows-x64.zip asset in GitHub Releases."
  }

  $TmpDir = Join-Path $env:TEMP ("airbridge-install-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
  try {
    $ZipPath = Join-Path $TmpDir $Asset.name
    Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $ZipPath

    if ($Sums) {
      $SumsPath = Join-Path $TmpDir "SHA256SUMS.txt"
      Invoke-WebRequest -Uri $Sums.browser_download_url -OutFile $SumsPath
      $Line = Get-Content $SumsPath | Where-Object { $_ -match [regex]::Escape($Asset.name) } | Select-Object -First 1
      if ($Line) {
        $Expected = ($Line -split "\s+")[0].ToLower()
        $Actual = (Get-FileHash -Algorithm SHA256 $ZipPath).Hash.ToLower()
        if ($Expected -ne $Actual) {
          throw "SHA-256 verification failed for $($Asset.name)"
        }
      }
    }

    Expand-Archive -Path $ZipPath -DestinationPath $TmpDir -Force
    $Exe = Get-ChildItem -Path $TmpDir -Recurse -Filter "AirBridge-*.exe" | Select-Object -First 1
    if (-not $Exe) {
      throw "Archive did not contain an AirBridge executable."
    }
    Copy-AirBridgeBinary -SourcePath $Exe.FullName -DestinationPath $BinPath
  } finally {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
  }
}

$QuotedBinPath = ConvertTo-PsSingleQuotedString $BinPath
$QuotedInstallDir = ConvertTo-PsSingleQuotedString $InstallDir
$QuotedDataDir = ConvertTo-PsSingleQuotedString $DataDir
$QuotedUploadsDir = ConvertTo-PsSingleQuotedString $UploadsDir

$LauncherContent = @"
param(
  [switch]`$Background
)

`$ErrorActionPreference = "Stop"

`$BinPath = $QuotedBinPath
`$InstallDir = $QuotedInstallDir
`$DataDir = $QuotedDataDir
`$UploadsDir = $QuotedUploadsDir
`$Port = $Port
`$HttpsPort = $HttpsPort

`$env:AIRBRIDGE_DATA_DIR = `$DataDir
`$env:AIRBRIDGE_UPLOADS_DIR = `$UploadsDir
`$env:PORT = "`$Port"
`$env:HTTPS_PORT = "`$HttpsPort"

function Test-AirBridgeHealth {
  param([int]`$CheckPort)
  try {
    `$resp = Invoke-WebRequest -Uri "http://127.0.0.1:`$CheckPort/api/health" -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
    return (`$resp.StatusCode -ge 200 -and `$resp.StatusCode -lt 300)
  } catch {
    return `$false
  }
}

New-Item -ItemType Directory -Force -Path `$DataDir, `$UploadsDir | Out-Null

`$isHealthy = Test-AirBridgeHealth -CheckPort `$Port
if (-not `$isHealthy) {
  Start-Process -FilePath `$BinPath -WorkingDirectory `$InstallDir -WindowStyle Hidden
  for (`$i = 0; `$i -lt 40; `$i++) {
    if (Test-AirBridgeHealth -CheckPort `$Port) {
      `$isHealthy = `$true
      break
    }
    Start-Sleep -Milliseconds 250
  }
}

if (-not `$Background -and `$isHealthy) {
  Start-Process "http://localhost:`$Port"
}
"@
Set-Content -LiteralPath $LauncherPath -Value $LauncherContent -Encoding UTF8

$PowerShellExe = if ($env:SystemRoot) { Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe" } else { "" }
if (-not $PowerShellExe -or -not (Test-Path -LiteralPath $PowerShellExe)) {
  $PowerShellExe = "powershell.exe"
}
$ShortcutLauncherArg = '"' + $LauncherPath + '"'

$Shell = New-Object -ComObject WScript.Shell
foreach ($ShortcutPath in @($StartMenuShortcut, $DesktopShortcut)) {
  $Shortcut = $Shell.CreateShortcut($ShortcutPath)
  $Shortcut.TargetPath = $PowerShellExe
  $Shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $ShortcutLauncherArg"
  $Shortcut.WorkingDirectory = $InstallDir
  $Shortcut.IconLocation = "$BinPath,0"
  $Shortcut.WindowStyle = 7
  $Shortcut.Description = "AirBridge Local File Transfer"
  $Shortcut.Save()
}

if (-not $NoAutoStart) {
  $AutoShortcut = $Shell.CreateShortcut($StartupShortcut)
  $AutoShortcut.TargetPath = $PowerShellExe
  $AutoShortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $ShortcutLauncherArg -Background"
  $AutoShortcut.WorkingDirectory = $InstallDir
  $AutoShortcut.IconLocation = "$BinPath,0"
  $AutoShortcut.WindowStyle = 7
  $AutoShortcut.Description = "AirBridge Local File Transfer (Background)"
  $AutoShortcut.Save()
}

Write-Host ""
Write-Host "AirBridge installed to $BinPath"
Write-Host "Launcher:  $LauncherPath"
Write-Host "Host URL:  http://localhost:$Port"
Write-Host "Save Dir:  $UploadsDir"
Write-Host "Uninstall: .\install.ps1 -Uninstall"

if (-not $NoOpen) {
  & $LauncherPath
}
