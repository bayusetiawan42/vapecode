# Vapecode standalone installer for Windows.
# Usage: irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
$ErrorActionPreference = "Stop"

$Repo = "bayusetiawan42/vapecode"
$ReleaseUrl = "https://github.com/$Repo/releases/latest/download"
$InstallDir = if ($env:VAPECODE_INSTALL_DIR) { $env:VAPECODE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "vapecode" }
$BinDir = if ($env:VAPECODE_BIN_DIR) { $env:VAPECODE_BIN_DIR } else { Join-Path $InstallDir "bin" }

function Fail($msg) {
  Write-Error "error: $msg" -ErrorAction Stop
}

$Arch = switch ($env:PROCESSOR_ARCHITECTURE) {
  "AMD64" { "x64" }
  "ARM64" { "arm64" }
  default { "" }
}

Write-Host "Installing Vapecode into $InstallDir ..."
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$NativeInstalled = $false
if ($Arch) {
  $NativeDest = Join-Path $InstallDir "vapecode.exe"
  try {
    if ($env:VAPECODE_NATIVE_BIN -and (Test-Path $env:VAPECODE_NATIVE_BIN)) {
      Copy-Item $env:VAPECODE_NATIVE_BIN $NativeDest -Force
    } else {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -Uri "$ReleaseUrl/vapecode-windows-$Arch.exe" -OutFile $NativeDest -UseBasicParsing
    }
    & $NativeDest --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "native binary failed to run" }
    $NativeInstalled = $true
  } catch {
    if (Test-Path $NativeDest) { Remove-Item $NativeDest -Force -ErrorAction SilentlyContinue }
    Write-Host "Native binary unavailable or failed to run; falling back to Node.js bundle."
  }
}

if ($NativeInstalled) {
  $Launcher = Join-Path $BinDir "vapecode.cmd"
  @"
@echo off
"$NativeDest" %*
"@ | Set-Content -Encoding Ascii $Launcher
  $Version = (& $NativeDest --version)
} else {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail "No native build available for this architecture, and Node.js 22.5+ is not installed. Install Node from https://nodejs.org and rerun."
  }
  $NodeVersion = (& node -e 'const [a,b]=process.versions.node.split(".").map(Number); console.log(a>22||(a===22&&b>=5)?"yes":"no")').Trim()
  if ($NodeVersion -ne "yes") {
    Fail "Node.js 22.5+ is required (found $(& node -v)). Upgrade and rerun."
  }

  $Bundle = Join-Path $InstallDir "vapecode.mjs"
  if ($env:VAPECODE_BUNDLE -and (Test-Path $env:VAPECODE_BUNDLE)) {
    Copy-Item $env:VAPECODE_BUNDLE $Bundle -Force
  } else {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri "$ReleaseUrl/vapecode.mjs" -OutFile $Bundle -UseBasicParsing
  }

  & node $Bundle --version | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Fail "Downloaded bundle failed to run. Check your network and try again."
  }
  $Version = (& node $Bundle --version)

  $Launcher = Join-Path $BinDir "vapecode.cmd"
  @"
@echo off
node "$Bundle" %*
"@ | Set-Content -Encoding Ascii $Launcher
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath) { $UserPath = "" }
if (($UserPath -split ";") -notcontains $BinDir) {
  $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  Write-Host "Added $BinDir to your user PATH (restart your terminal to pick it up)."
}

Write-Host "Installed: $Version"
Write-Host "Launcher:  $Launcher"
Write-Host "Run: vapecode"
