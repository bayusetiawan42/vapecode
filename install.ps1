# Vapecode standalone installer for Windows.
# Usage: irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
$ErrorActionPreference = "Stop"

$Repo = "bayusetiawan42/vapecode"
$ReleaseUrl = if ($env:VAPECODE_RELEASE_URL) { $env:VAPECODE_RELEASE_URL.TrimEnd('/') } else { "https://github.com/$Repo/releases/latest/download" }
$InstallDir = if ($env:VAPECODE_INSTALL_DIR) { $env:VAPECODE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "vapecode" }
$BinDir = if ($env:VAPECODE_BIN_DIR) { $env:VAPECODE_BIN_DIR } else { Join-Path $InstallDir "bin" }

function Fail($msg) {
  Write-Error "error: $msg" -ErrorAction Stop
}

# .cmd files must not carry a UTF-8 BOM or cmd.exe chokes on the first line.
function Write-NoBom($Path, $Content) {
  [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding $false))
}

# 32-bit PowerShell on 64-bit Windows reports x86 in PROCESSOR_ARCHITECTURE;
# PROCESSOR_ARCHITEW6432 carries the real architecture.
$RawArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$Arch = switch ($RawArch) {
  "AMD64" { "x64" }
  "ARM64" { "arm64" }
  default { "" }
}

Write-Host "Installing Vapecode into $InstallDir ..."
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

# Clear leftovers from an interrupted self-update swap.
Remove-Item (Join-Path $InstallDir "vapecode.exe.old") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $InstallDir "vapecode-new.exe") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $InstallDir "vapecode-new.mjs") -Force -ErrorAction SilentlyContinue

$NativeInstalled = $false
if ($Arch) {
  $NativeDest = Join-Path $InstallDir "vapecode.exe"
  $NativeStage = Join-Path $InstallDir "vapecode-new.exe"
  try {
    if ($env:VAPECODE_NATIVE_BIN -and (Test-Path $env:VAPECODE_NATIVE_BIN)) {
      Copy-Item $env:VAPECODE_NATIVE_BIN $NativeStage -Force
    } else {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -Uri "$ReleaseUrl/vapecode-windows-$Arch.exe" -OutFile $NativeStage -UseBasicParsing
    }
    & $NativeStage --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "native binary failed to run" }

    # A running exe is locked, but it may be renamed.
    try {
      Move-Item -Force $NativeStage $NativeDest
    } catch {
      $Old = "$NativeDest.old"
      Remove-Item $Old -Force -ErrorAction SilentlyContinue
      Move-Item $NativeDest $Old
      Move-Item $NativeStage $NativeDest
      Remove-Item $Old -Force -ErrorAction SilentlyContinue
    }
    $NativeInstalled = $true
  } catch {
    Remove-Item $NativeStage -Force -ErrorAction SilentlyContinue
    Write-Host "Native binary unavailable or failed to run; falling back to Node.js bundle."
  }
}

if ($NativeInstalled) {
  $Launcher = Join-Path $BinDir "vapecode.cmd"
  Write-NoBom $Launcher "@echo off`r`n`"$NativeDest`" %*`r`n"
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
  $BundleStage = Join-Path $InstallDir "vapecode-new.mjs"
  if ($env:VAPECODE_BUNDLE -and (Test-Path $env:VAPECODE_BUNDLE)) {
    Copy-Item $env:VAPECODE_BUNDLE $BundleStage -Force
  } else {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    try {
      Invoke-WebRequest -Uri "$ReleaseUrl/vapecode.mjs" -OutFile $BundleStage -UseBasicParsing
    } catch {
      Remove-Item $BundleStage -Force -ErrorAction SilentlyContinue
      Fail "Failed to download vapecode.mjs. Check your network and try again."
    }
  }

  & node $BundleStage --version | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Remove-Item $BundleStage -Force -ErrorAction SilentlyContinue
    Fail "Downloaded bundle failed to run. Check your network and try again."
  }
  $Version = (& node $BundleStage --version)
  Move-Item -Force $BundleStage $Bundle

  $Launcher = Join-Path $BinDir "vapecode.cmd"
  Write-NoBom $Launcher "@echo off`r`nnode `"$Bundle`" %*`r`n"
}

# Also drop a POSIX launcher so Git Bash/MSYS can find it. Shells need
# forward-slash paths, unlike cmd.exe.
$ShLauncher = Join-Path $BinDir "vapecode"
if ($NativeInstalled) {
  $ShTarget = '"' + ($NativeDest -replace '\\', '/') + '"'
} else {
  $ShTarget = 'node "' + ($Bundle -replace '\\', '/') + '"'
}
Write-NoBom $ShLauncher "#!/bin/sh`nexec $ShTarget `"`$@`"`n"

# Only touch the user PATH when the caller didn't pin a bin dir.
if (-not $env:VAPECODE_BIN_DIR) {
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  if (($UserPath -split ";") -notcontains $BinDir) {
    $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    Write-Host "Added $BinDir to your user PATH (restart your terminal to pick it up)."
  }
}

Write-Host "Installed: $Version"
Write-Host "Launcher:  $Launcher"
Write-Host "Run: vapecode"
