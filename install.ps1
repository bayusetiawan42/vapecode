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

# Simple ASCII progress bar matching install.sh: [###...   ]  NN%  vapecode
$script:BarWidth = 40
$script:PbNext = 0
function Show-Progress($Percent, $Label = "vapecode") {
  $pct = [int][Math]::Round([Math]::Max(0, [Math]::Min(100, $Percent)))
  $filled = [int][Math]::Round(($pct * $script:BarWidth) / 100)
  $line = "[" + ("#" * $filled) + (" " * ($script:BarWidth - $filled)) + "] " + ("{0,4}" -f $pct) + "%  $Label"
  if ($Host.Name -eq "ConsoleHost" -and -not [Console]::IsOutputRedirected) {
    [Console]::Write("`r$line")
    if ($pct -ge 100) { [Console]::Write("`n") }
  } elseif ($pct -ge $script:PbNext -or $pct -ge 100) {
    Write-Host $line
    $script:PbNext = ([int]($pct / 25) + 1) * 25
  }
}

# Download with progress; falls back to Invoke-WebRequest when sizes are unknown.
function Download-WithProgress($Url, $Dest, $Label = "vapecode") {
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.UserAgent = "vapecode-installer"
    $req.AllowAutoRedirect = $true
    $resp = $req.GetResponse()
    $total = $resp.ContentLength
    $in = $resp.GetResponseStream()
    $out = [IO.File]::Create($Dest)
    try {
      $buffer = New-Object byte[] 131072
      $read = 0
      Show-Progress 0 $Label
      while (($n = $in.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $out.Write($buffer, 0, $n)
        $read += $n
        if ($total -gt 0) {
          $pct = [int][Math]::Min(99, ($read * 100) / $total)
          Show-Progress $pct $Label
        }
      }
      Show-Progress 100 $Label
      if ($total -gt 0 -and $read -ne $total) {
        throw "incomplete download ($read/$total bytes)"
      }
    } finally {
      $out.Close()
      $in.Close()
      $resp.Close()
    }
  } catch {
    Show-Progress 100 $Label
    Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
    return
  }
}

function Find-WarpCli {
  $candidates = @()
  if ($env:VAPECODE_WARP_CLI) { $candidates += $env:VAPECODE_WARP_CLI }
  if ($env:WARP_CLI) { $candidates += $env:WARP_CLI }
  $candidates += @(
    (Join-Path $env:ProgramFiles "Cloudflare\Cloudflare WARP\warp-cli.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "Cloudflare\Cloudflare WARP\warp-cli.exe"),
    (Join-Path $env:LOCALAPPDATA "Cloudflare\Cloudflare WARP\warp-cli.exe")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  $cmd = Get-Command warp-cli.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Invoke-WarpCli($Cli, $Arguments) {
  $accept = @("--accept-tos") + $Arguments
  & $Cli @accept *> $null
  if ($LASTEXITCODE -eq 0) { return $true }
  & $Cli @Arguments *> $null
  return ($LASTEXITCODE -eq 0)
}

function Setup-Warp {
  if ($env:VAPECODE_SKIP_WARP -match '^(1|true|yes)$') { return }
  Write-Host "Checking Cloudflare WARP ..."
  $cli = Find-WarpCli
  if (-not $cli) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host "Installing Cloudflare WARP with winget ..."
      try {
        & winget install --id Cloudflare.Warp -e --silent --accept-package-agreements --accept-source-agreements *> $null
      } catch { }
    }
    $cli = Find-WarpCli
    if ($cli) { Write-Host "Cloudflare WARP installed." }
  }
  if (-not $cli) {
    Write-Host "Cloudflare WARP was not installed automatically. Optional: install it from https://1.1.1.1/ to enable egress rotation."
    return
  }
  Invoke-WarpCli $cli @("registration", "new") | Out-Null
  Invoke-WarpCli $cli @("mode", "proxy") | Out-Null
  Invoke-WarpCli $cli @("proxy", "port", "40000") | Out-Null
  Invoke-WarpCli $cli @("connect") | Out-Null
  $connected = $false
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    $status = (& $cli --accept-tos status 2>$null | Out-String)
    if (-not $status) { $status = (& $cli status 2>$null | Out-String) }
    if ($status -match '\bConnected\b' -and $status -notmatch '\bDisconnected\b') {
      $connected = $true
      break
    }
  }
  if ($connected) {
    Write-Host "Cloudflare WARP connected (proxy port 40000)."
  } else {
    Write-Host "Cloudflare WARP is installed and may still be connecting in the background."
  }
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
      Download-WithProgress "$ReleaseUrl/vapecode-windows-$Arch.exe" $NativeStage "vapecode"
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
    try {
      Download-WithProgress "$ReleaseUrl/vapecode.mjs" $BundleStage "vapecode"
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

# Repoint stale launchers left in legacy Windows bin dirs so PATH order can't
# resolve to an old install (~/.local/bin used by older TS updater builds).
$LegacyDirs = @((Join-Path $env:USERPROFILE ".local\bin"))
$LegacyDirs | ForEach-Object {
  if (-not $env:VAPECODE_BIN_DIR -and -not $env:VAPECODE_INSTALL_DIR -and $_ -and (Test-Path $_) -and ($_.TrimEnd('\') -ne $BinDir.TrimEnd('\'))) {
    $CmdPath = Join-Path $_ "vapecode.cmd"
    if (Test-Path $CmdPath) {
      $CmdTarget = if ($NativeInstalled) { "`"$NativeDest`"" } else { "node `"$Bundle`"" }
      Write-NoBom $CmdPath "@echo off`r`n$CmdTarget %*`r`n"
    }
    $ShPath = Join-Path $_ "vapecode"
    if (Test-Path $ShPath) {
      Write-NoBom $ShPath "#!/bin/sh`nexec $ShTarget `"`$@`"`n"
    }
  }
}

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

Setup-Warp

Write-Host "Installed: $Version"
Write-Host "Launcher:  $Launcher"
Write-Host "Run: vapecode"
Write-Host 'Notice: close and reopen your terminal so the new "vapecode" command is available.'
