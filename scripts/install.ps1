<#
.SYNOPSIS
    Installs the AirBridge standalone host binary on Windows without administrator privileges.
.DESCRIPTION
    Detects CPU architecture, downloads the matching release archive from GitHub Releases,
    verifies its SHA-256 checksum against SHA256SUMS.txt, extracts the binary into
    %LOCALAPPDATA%\AirBridge\airbridge.exe, and adds the install directory to the user PATH.
.PARAMETER Version
    Release version to install (for example '1.1.0' or 'v1.1.0'). Defaults to 'latest'.
.PARAMETER InstallDir
    User-writable installation directory. Defaults to "$env:LOCALAPPDATA\AirBridge".
.PARAMETER ReleaseBaseUrl
    Optional override for the release download base URL.
#>
[CmdletBinding()]
param(
    [string]$Version = $env:AIRBRIDGE_VERSION,
    [string]$InstallDir = $env:AIRBRIDGE_INSTALL_DIR,
    [string]$ReleaseBaseUrl = $env:AIRBRIDGE_RELEASE_BASE_URL
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # PowerShell 7+ manages TLS automatically
}

$Repo = if ($env:AIRBRIDGE_REPO) { $env:AIRBRIDGE_REPO } else { 'ursishant/airbridge' }
if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = 'latest'
}
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        throw 'LOCALAPPDATA is not set. Specify -InstallDir explicitly.'
    }
    $InstallDir = Join-Path $env:LOCALAPPDATA 'AirBridge'
}

# Detect Windows CPU architecture
$Arch = $null
try {
    $Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
} catch {
    $Arch = $env:PROCESSOR_ARCHITEW6432
    if ([string]::IsNullOrWhiteSpace($Arch)) {
        $Arch = $env:PROCESSOR_ARCHITECTURE
    }
}

$Target = $null
switch -Regex ($Arch) {
    '^(X64|AMD64)$' { $Target = 'windows-x64' }
    default {
        throw "Unsupported Windows architecture '$Arch'. Supported standalone target: windows-x64. If you have Node.js 20+, install via: npm install -g airbridge-mac-android"
    }
}

$BinName = "AirBridge-$Target.exe"
$CleanVersion = $null
if ($Version -ne 'latest') {
    $CleanVersion = $Version.TrimStart('v')
    if ($CleanVersion -notmatch '^[0-9A-Za-z._-]+$') {
        throw "Invalid version format: '$Version'."
    }
}

if (-not [string]::IsNullOrWhiteSpace($ReleaseBaseUrl)) {
    $BaseUrl = $ReleaseBaseUrl.TrimEnd('/')
} elseif ($Version -eq 'latest') {
    $BaseUrl = "https://github.com/$Repo/releases/latest/download"
} else {
    $BaseUrl = "https://github.com/$Repo/releases/download/v$CleanVersion"
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("airbridge-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $SumsPath = Join-Path $TempDir 'SHA256SUMS.txt'
    $SumsUrl = "$BaseUrl/SHA256SUMS.txt"
    Write-Host "[*] Fetching checksums from $SumsUrl..."
    Invoke-WebRequest -Uri $SumsUrl -OutFile $SumsPath -UseBasicParsing

    $ExpectedSha = $null
    $ArchiveName = $null
    $ExpectedExactName = if ($CleanVersion) { "AirBridge-v$CleanVersion-$Target.zip" } else { $null }
    $ArchivePattern = "^AirBridge-v[0-9A-Za-z._-]+-$([regex]::Escape($Target))\.zip$"

    foreach ($RawLine in (Get-Content -LiteralPath $SumsPath)) {
        $Line = $RawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($Line)) {
            continue
        }
        $Parts = $Line -split '\s+', 2
        if ($Parts.Count -lt 2) {
            continue
        }
        $ShaCandidate = $Parts[0].ToLowerInvariant()
        $FileCandidate = $Parts[1].Trim().TrimStart('*')

        $IsMatch = if ($ExpectedExactName) {
            $FileCandidate -eq $ExpectedExactName
        } else {
            $FileCandidate -match $ArchivePattern
        }

        if ($IsMatch) {
            $ExpectedSha = $ShaCandidate
            $ArchiveName = $FileCandidate
            break
        }
    }

    if ([string]::IsNullOrWhiteSpace($ArchiveName) -or [string]::IsNullOrWhiteSpace($ExpectedSha)) {
        throw "Could not find a matching $Target archive entry in SHA256SUMS.txt."
    }
    if ($ExpectedSha -notmatch '^[0-9a-f]{64}$') {
        throw "Invalid SHA-256 digest in SHA256SUMS.txt for $ArchiveName."
    }

    $ArchivePath = Join-Path $TempDir $ArchiveName
    $ArchiveUrl = "$BaseUrl/$ArchiveName"
    Write-Host "[*] Downloading $ArchiveName..."
    Invoke-WebRequest -Uri $ArchiveUrl -OutFile $ArchivePath -UseBasicParsing

    Write-Host '[*] Verifying SHA-256 checksum...'
    $ActualSha = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualSha -ne $ExpectedSha) {
        throw "SHA-256 checksum mismatch for $ArchiveName! Expected: $ExpectedSha, Actual: $ActualSha. Aborting installation without placing any binary on disk."
    }
    Write-Host "[*] Checksum verified ($ActualSha)."

    $ExtractDir = Join-Path $TempDir 'extract'
    New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
    Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force

    $ExtractedBin = Join-Path $ExtractDir $BinName
    if (-not (Test-Path -LiteralPath $ExtractedBin -PathType Leaf)) {
        throw "Expected binary $BinName was not found in $ArchiveName."
    }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    $DestBin = Join-Path $InstallDir 'airbridge.exe'
    Copy-Item -LiteralPath $ExtractedBin -Destination $DestBin -Force

    # Add install directory to user PATH (no administrator privileges required)
    $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $NormalizedInstallDir = $InstallDir.TrimEnd('\')
    $PathEntries = @()
    if (-not [string]::IsNullOrWhiteSpace($UserPath)) {
        $PathEntries = $UserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }

    $AlreadyInPath = $false
    foreach ($Entry in $PathEntries) {
        if ($Entry.TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            $AlreadyInPath = $true
            break
        }
    }

    if (-not $AlreadyInPath) {
        $NewUserPath = if ($PathEntries.Count -gt 0) {
            ($PathEntries + $InstallDir) -join ';'
        } else {
            $InstallDir
        }
        [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
        if (-not ($env:Path -split ';' | Where-Object { $_.TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase) })) {
            $env:Path = if ([string]::IsNullOrWhiteSpace($env:Path)) { $InstallDir } else { "$InstallDir;$env:Path" }
        }
        Write-Host "[*] Added $InstallDir to your user PATH."
    }

    Write-Host ''
    Write-Host "AirBridge installed to: $DestBin"
    Write-Host "Run 'airbridge' in a new terminal (or this session) to start the AirBridge host server."
} finally {
    if (Test-Path -LiteralPath $TempDir) {
        Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
