# Vapecode standalone installer for Windows.
# Usage: irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
$ErrorActionPreference = "Stop"

$Repo = "bayusetiawan42/vapecode"
$ReleaseUrl = if ($env:VAPECODE_RELEASE_URL) { $env:VAPECODE_RELEASE_URL.TrimEnd('/') } else { "https://github.com/$Repo/releases/latest/download" }
$InstallDir = if ($env:VAPECODE_INSTALL_DIR) { $env:VAPECODE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "vapecode" }
$BinDir = if ($env:VAPECODE_BIN_DIR) { $env:VAPECODE_BIN_DIR } else { Join-Path $InstallDir "bin" }

function Fail($msg) {
  Write-Host "error: $msg"
  exit 1
}

# Compare the first x.y.z in each version string; $true when $Candidate >= $Baseline.
function Get-VersionNumber($value) {
  if (-not $value) { return $null }
  $m = [regex]::Match($value, '(\d+)\.(\d+)\.(\d+)')
  if (-not $m.Success) { return $null }
  return @([int]$m.Groups[1].Value, [int]$m.Groups[2].Value, [int]$m.Groups[3].Value)
}
function Test-VersionAtLeast($Candidate, $Baseline) {
  $a = Get-VersionNumber $Candidate
  $b = Get-VersionNumber $Baseline
  if (-not $a -or -not $b) { return $false }
  for ($i = 0; $i -lt 3; $i++) {
    if ($a[$i] -ne $b[$i]) { return ($a[$i] -gt $b[$i]) }
  }
  return $true
}

# Resolve the release tag via GitHub's redirect; only when using the default URL.
function Get-LatestReleaseVersion {
  if ($env:VAPECODE_RELEASE_URL) { return $null }
  try {
    $req = [System.Net.HttpWebRequest]::Create("https://github.com/$Repo/releases/latest")
    $req.AllowAutoRedirect = $false
    $req.Timeout = 15000
    try {
      $resp = $req.GetResponse()
      $loc = $resp.Headers["Location"]
      $resp.Close()
    } catch [System.Net.WebException] {
      $r = $_.Exception.Response
      if (-not $r) { return $null }
      $loc = $r.Headers["Location"]
      $r.Close()
    }
    if (-not $loc) { return $null }
    $tag = ($loc.TrimEnd('/') -split '/')[-1]
    if (-not (Get-VersionNumber $tag)) { return $null }
    return $tag
  } catch {
    return $null
  }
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
    if ($pct -ge 100) { $script:PbNext = 1000 } else { $script:PbNext = ([int]($pct / 25) + 1) * 25 }
  }
}

# Download with progress. When the server omits Content-Length, show an
# indeterminate spinner with bytes downloaded instead of a frozen 0% bar.
function Download-WithProgress($Url, $Dest, $Label = "vapecode") {
  $script:PbNext = 0
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.UserAgent = "vapecode-installer"
    $req.AllowAutoRedirect = $true
    $req.Timeout = 60000
    $resp = $req.GetResponse()
    $total = $resp.ContentLength
    $in = $resp.GetResponseStream()
    $out = [IO.File]::Create($Dest)
    try {
      $buffer = New-Object byte[] 131072
      $read = 0
      $tick = 0
      $unknownNext = 0
      Show-Progress 0 $Label
      while (($n = $in.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $out.Write($buffer, 0, $n)
        $read += $n
        if ($total -gt 0) {
          $pct = [int][Math]::Min(99, ($read * 100) / $total)
          Show-Progress $pct $Label
        } elseif ($read -ge 1048576) {
          $txt = "{0:N1} MB" -f ($read / 1048576)
        } elseif ($read -ge 1024) {
          $txt = "{0:N0} KB" -f ($read / 1024)
        } else {
          $txt = "$read B"
        }
        if ($total -le 0) {
          if ($Host.Name -eq "ConsoleHost" -and -not [Console]::IsOutputRedirected) {
            $frames = '|', '/', '-', '\'
            [Console]::Write("`r[$($frames[$tick % 4])] downloading $txt  $Label")
          } elseif ($read -ge $unknownNext) {
            Write-Host "downloading $txt  $Label"
            if ($read -lt 1048576) { $unknownNext = $read + 262144 } else { $unknownNext = $read * 4 }
          }
        }
        $tick++
      }
      if ($total -le 0 -and $Host.Name -eq "ConsoleHost" -and -not [Console]::IsOutputRedirected) {
        [Console]::Write("`r$([char]27)[K")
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
    Remove-Item $Dest -Force -ErrorAction SilentlyContinue
    try {
      Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
    } catch {
      Remove-Item $Dest -Force -ErrorAction SilentlyContinue
      throw
    }
  }
}

# Fetch and parse the release SHA256SUMS file once (cached in script scope).
$script:SumsLoaded = $false
$script:ReleaseSums = $null
function Get-ReleaseSums {
  if ($script:SumsLoaded) { return $script:ReleaseSums }
  $script:SumsLoaded = $true
  try {
    $content = (Invoke-WebRequest -Uri "$ReleaseUrl/SHA256SUMS" -UseBasicParsing -TimeoutSec 30).Content
    if (-not $content) { return $null }
    $map = @{}
    foreach ($line in ($content -split "`r?`n")) {
      $line = $line.Trim()
      if (-not $line) { continue }
      $parts = $line -split '\s+'
      if ($parts.Count -lt 2) { continue }
      $hash = $parts[0].ToLowerInvariant()
      if ($hash -notmatch '^[0-9a-f]{64}$') { continue }
      $name = $parts[1]
      if ($name.StartsWith('*')) { $name = $name.Substring(1) }
      if ($name.StartsWith('./')) { $name = $name.Substring(2) }
      $map[$name] = $hash
    }
    $script:ReleaseSums = $map
  } catch {
    $script:ReleaseSums = $null
  }
  return $script:ReleaseSums
}

function Get-Sha256Hex($Path) {
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Expand-GzipFile($SrcGz, $Dest) {
  try { Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue } catch { }
  $in = $null
  $out = $null
  try {
    $in = [System.IO.File]::OpenRead($SrcGz)
    $gz = New-Object System.IO.Compression.GZipStream($in, [System.IO.Compression.CompressionMode]::Decompress)
    $out = [System.IO.File]::Create($Dest)
    $gz.CopyTo($out)
    $gz.Dispose()
  } finally {
    if ($out) { $out.Close() }
    if ($in) { $in.Close() }
  }
}

# Verify $Path against SHA256SUMS for $Name when an entry exists; returns $true if ok/absent,
# $false on checksum mismatch (with an error line written).
function Test-ReleaseChecksum($Path, $Name) {
  $sums = Get-ReleaseSums
  if (-not $sums) { return $true }
  if (-not $sums.ContainsKey($Name)) { return $true }
  $expected = $sums[$Name]
  $actual = Get-Sha256Hex $Path
  if ($actual -eq $expected) { return $true }
  Write-Host "error: Checksum verification failed for $Name (expected $expected, got $actual)."
  return $false
}

# Download a release asset (always gzip-compressed) with progress, verify it
# against SHA256SUMS, and decompress it to $Dest.
function Fetch-ReleaseAsset($AssetName, $Dest, $Label = "vapecode") {
  $gzName = "$AssetName.gz"
  $gzPath = "$Dest.gz"
  Remove-Item $gzPath -Force -ErrorAction SilentlyContinue
  $gzOk = $false
  try {
    Download-WithProgress "$ReleaseUrl/$gzName" $gzPath $Label
    $gzOk = $true
  } catch {
    Remove-Item $gzPath -Force -ErrorAction SilentlyContinue
  }
  if ($gzOk) {
    if (-not (Test-ReleaseChecksum $gzPath $gzName)) {
      Remove-Item $gzPath -Force -ErrorAction SilentlyContinue
      Remove-Item $Dest -Force -ErrorAction SilentlyContinue
      return $false
    }
    try {
      Expand-GzipFile $gzPath $Dest
    } catch {
      Write-Host "error: Failed to decompress $gzName."
      Remove-Item $gzPath -Force -ErrorAction SilentlyContinue
      Remove-Item $Dest -Force -ErrorAction SilentlyContinue
      return $false
    }
    Remove-Item $gzPath -Force -ErrorAction SilentlyContinue
    return $true
  }
  Remove-Item $Dest -Force -ErrorAction SilentlyContinue
  return $false
}

function Find-WarpCli {
  $candidates = @()
  if ($env:VAPECODE_WARP_CLI) { $candidates += $env:VAPECODE_WARP_CLI }
  if ($env:WARP_CLI) { $candidates += $env:WARP_CLI }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "Cloudflare\Cloudflare WARP\warp-cli.exe") }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} "Cloudflare\Cloudflare WARP\warp-cli.exe") }
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA "Cloudflare\Cloudflare WARP\warp-cli.exe") }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  $cmd = Get-Command warp-cli.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Invoke-WarpCli($Cli, $Arguments) {
  try {
    & $Cli --accept-tos @Arguments *> $null
    if ($LASTEXITCODE -eq 0) { return $true }
  } catch { }
  try {
    & $Cli @Arguments *> $null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}

# Run a long-running command (winget install) while showing a spinner.
function Invoke-WithSpinner($Label, $FilePath, $Arguments) {
  $outFile = [IO.Path]::GetTempFileName()
  $errFile = [IO.Path]::GetTempFileName()
  try {
    $quoted = $Arguments | ForEach-Object {
      if ($_ -match '\s' -or $_ -match '"') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }
    $p = Start-Process -FilePath $FilePath -ArgumentList $quoted -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    # Accessing Handle keeps Start-Process from dropping the exit code handle.
    $null = $p.Handle
    $frames = '|', '/', '-', '\'
    $i = 0
    while (-not $p.HasExited) {
      if ($Host.Name -eq 'ConsoleHost' -and -not [Console]::IsOutputRedirected) {
        [Console]::Write("`r[$($frames[$i % 4])] $Label ...")
      } elseif ($i % 25 -eq 0) {
        Write-Host "... $Label ..."
      }
      Start-Sleep -Milliseconds 200
      $i++
      $p.Refresh()
    }
    if ($Host.Name -eq 'ConsoleHost' -and -not [Console]::IsOutputRedirected) { [Console]::Write("`r$([char]27)[K") }
    if ($p.ExitCode -eq 0) {
      Write-Host "done: $Label"
      return $true
    }
    Write-Host "warning: $Label failed"
    return $false
  } catch {
    return $false
  } finally {
    Remove-Item $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
}

function Test-WarpConnected($Cli) {
  $status = ""
  try { $status = (& $Cli --accept-tos status 2>$null | Out-String) } catch { }
  if (-not $status) {
    try { $status = (& $Cli status 2>$null | Out-String) } catch { }
  }
  if (-not $status) { return $false }
  return ($status -match '(?i)\bconnected\b' -and $status -notmatch '(?i)\bdisconnected\b')
}

function Setup-Warp {
  if ($env:VAPECODE_SKIP_WARP -match '^(?i)(1|true|yes)$') { return }
  Write-Host "Checking Cloudflare WARP ..."
  $cli = Find-WarpCli
  if (-not $cli) {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
      Write-Host "Installing Cloudflare WARP with winget ..."
      try {
        Invoke-WithSpinner "Installing Cloudflare WARP with winget" $winget.Source @(
          "install", "--id", "Cloudflare.Warp", "-e", "--silent",
          "--accept-package-agreements", "--accept-source-agreements"
        ) | Out-Null
      } catch { }
    }
    $cli = Find-WarpCli
    if ($cli) { Write-Host "Cloudflare WARP installed." }
  }
  if (-not $cli) {
    Fail "Cloudflare WARP is required but could not be installed automatically. Install it from https://1.1.1.1/ and rerun (or set VAPECODE_SKIP_WARP=1 to skip)."
  }
  $registered = Invoke-WarpCli $cli @("registration", "show")
  if (-not $registered) {
    if (-not (Invoke-WarpCli $cli @("registration", "new"))) {
      if (-not (Invoke-WarpCli $cli @("register"))) {
        Fail "Failed to register Cloudflare WARP."
      }
    }
  }
  if (-not (Invoke-WarpCli $cli @("mode", "proxy"))) {
    Write-Host "warning: could not confirm Cloudflare WARP proxy mode."
  }
  if (-not (Invoke-WarpCli $cli @("proxy", "port", "40000"))) {
    Write-Host "warning: could not confirm Cloudflare WARP proxy port 40000."
  }
  if (-not (Test-WarpConnected $cli)) {
    Invoke-WarpCli $cli @("connect") | Out-Null
    for ($i = 0; $i -lt 20; $i++) {
      if (Test-WarpConnected $cli) { break }
      Start-Sleep -Seconds 1
    }
  }
  if (-not (Test-WarpConnected $cli)) {
    Fail "Cloudflare WARP is installed but not connected. Check `"warp-cli status`" and rerun (or set VAPECODE_SKIP_WARP=1 to skip)."
  }
  Write-Host "Cloudflare WARP connected (proxy port 40000)."
}

# .cmd files must not carry a UTF-8 BOM or cmd.exe chokes on the first line.
function Write-NoBom($Path, $Content) {
  [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding $false))
}

# Locate Bun: VAPECODE_BUN_BIN when set, else `bun` on PATH.
function Find-Bun {
  if ($env:VAPECODE_BUN_BIN -and (Test-Path -LiteralPath $env:VAPECODE_BUN_BIN)) {
    return $env:VAPECODE_BUN_BIN
  }
  $cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Get-BunVersion($BunPath) {
  try {
    $out = (& $BunPath --version 2>$null | Select-Object -First 1)
    if ($out) { return "$out".Trim() }
  } catch { }
  return $null
}

function Test-BunVersionAtLeast($BunPath, $Min = "1.5.0") {
  $found = Get-BunVersion $BunPath
  if (-not $found) { return $false }
  return (Test-VersionAtLeast $found $Min)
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
Get-ChildItem -LiteralPath $InstallDir -Filter "vapecode.exe.old-*" -Force -ErrorAction SilentlyContinue |
  Remove-Item -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $InstallDir "vapecode-new.exe") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $InstallDir "vapecode-new.mjs") -Force -ErrorAction SilentlyContinue

$NativeDest = Join-Path $InstallDir "vapecode.exe"
$Bundle = Join-Path $InstallDir "vapecode.mjs"
$ExistingTarget = $null
$ExistingUseBun = $false
if (Test-Path $NativeDest) {
  $ExistingTarget = $NativeDest
  $ExistingUseBun = $false
} elseif (Test-Path $Bundle) {
  $ExistingTarget = $Bundle
  $ExistingUseBun = $true
}

function Get-ExistingVersion {
  if (-not $ExistingTarget) { return $null }
  try {
    if ($ExistingUseBun) {
      $existingBun = Find-Bun
      if (-not $existingBun) { return $null }
      $lines = @(& $existingBun $ExistingTarget --version 2>$null)
    } else {
      $lines = @(& $ExistingTarget --version 2>$null)
    }
    $out = if ($lines.Count -gt 0) { $lines[0] } else { $null }
    if ($out) { return "$out".Trim() }
  } catch { }
  return $null
}

$CurVersion = Get-ExistingVersion
$LatestVersion = Get-LatestReleaseVersion
$IsCurrent = $false
if ($CurVersion -and $ExistingTarget -and $LatestVersion -and (Test-VersionAtLeast $CurVersion $LatestVersion)) {
  $IsCurrent = $true
  Write-Host "Vapecode $CurVersion is already up to date."
}

$NativeInstalled = $false
$TargetPath = $null
$UseBun = $false
$BunPath = $null
$Version = $null

if (-not $IsCurrent -and $Arch) {
  $NativeStage = Join-Path $InstallDir "vapecode-new.exe"
  try {
    if ($env:VAPECODE_NATIVE_BIN -and (Test-Path $env:VAPECODE_NATIVE_BIN)) {
      Copy-Item $env:VAPECODE_NATIVE_BIN $NativeStage -Force
    } else {
      if (-not (Fetch-ReleaseAsset "vapecode-windows-$Arch.exe" $NativeStage "vapecode")) {
        throw "native binary download failed"
      }
    }
    $NativeLines = @(& $NativeStage --version 2>$null)
    $NativeExit = $LASTEXITCODE
    $NewVersion = if ($NativeLines.Count -gt 0) { $NativeLines[0] } else { $null }
    if ($NativeExit -ne 0 -or -not $NewVersion) { throw "native binary failed to run" }
    $NewVersion = "$NewVersion".Trim()

    if ($CurVersion -and $ExistingTarget -and (Test-VersionAtLeast $CurVersion $NewVersion)) {
      Remove-Item $NativeStage -Force -ErrorAction SilentlyContinue
      Write-Host "Vapecode $CurVersion is already up to date."
      $TargetPath = $ExistingTarget
      $UseBun = $ExistingUseBun
      $Version = $CurVersion
    } else {
      try {
        Move-Item -Force $NativeStage $NativeDest
      } catch {
        $Old = "$NativeDest.old"
        if (Test-Path $Old) {
          Remove-Item $Old -Force -ErrorAction SilentlyContinue
          if (Test-Path $Old) {
            # Leftover .old may be held open by an older still-running
            # instance; leave it alone and use a unique name instead.
            $Old = "$NativeDest.old-" + [Guid]::NewGuid().ToString('N').Substring(0, 8)
          }
        }
        $moved = $false
        try {
          if (Test-Path $NativeDest) {
            $aside = $false
            for ($attempt = 0; $attempt -lt 3 -and -not $aside; $attempt++) {
              try {
                Move-Item $NativeDest $Old
                $aside = $true
              } catch {
                if ($attempt -lt 2) { Start-Sleep -Milliseconds 300 }
              }
            }
            if (-not $aside) {
              $Old = "$NativeDest.old-" + [Guid]::NewGuid().ToString('N').Substring(0, 8)
              Move-Item $NativeDest $Old
            }
          }
          Move-Item $NativeStage $NativeDest
          $moved = $true
        } catch {
          if ((Test-Path $Old) -and -not (Test-Path $NativeDest)) {
            try { Move-Item $Old $NativeDest } catch { }
          }
          throw "Failed to install $NativeDest"
        } finally {
          if ($moved) { Remove-Item $Old -Force -ErrorAction SilentlyContinue }
        }
      }
      $TargetPath = $NativeDest
      $UseBun = $false
      $Version = $NewVersion
      $NativeInstalled = $true
    }
  } catch {
    Remove-Item $NativeStage -Force -ErrorAction SilentlyContinue
    Write-Host "Native binary unavailable or failed to run; falling back to Bun 1.5+ bundle."
  }
}

if (-not $IsCurrent -and -not $TargetPath) {
  $BunPath = Find-Bun
  if (-not $BunPath) {
    Fail "No native build available for this architecture, and Bun 1.5+ is not installed. Install Bun from https://bun.sh and rerun."
  }
  if (-not (Test-BunVersionAtLeast $BunPath "1.5.0")) {
    $BunFound = Get-BunVersion $BunPath
    Fail "Bun 1.5+ is required (found $(if ($BunFound) { $BunFound } else { 'unknown' })). Upgrade from https://bun.sh and rerun."
  }

  $BundleStage = Join-Path $InstallDir "vapecode-new.mjs"
  try {
    if ($env:VAPECODE_BUNDLE -and (Test-Path $env:VAPECODE_BUNDLE)) {
      Copy-Item $env:VAPECODE_BUNDLE $BundleStage -Force
    } else {
      if (-not (Fetch-ReleaseAsset "vapecode.mjs" $BundleStage "vapecode")) {
        throw "bundle download failed"
      }
    }
  } catch {
    Remove-Item $BundleStage -Force -ErrorAction SilentlyContinue
    Fail "Failed to download vapecode.mjs. Check your network and try again."
  }

  $BundleLines = @(& $BunPath $BundleStage --version 2>$null)
  $BundleExit = $LASTEXITCODE
  $NewVersion = if ($BundleLines.Count -gt 0) { $BundleLines[0] } else { $null }
  if ($BundleExit -ne 0 -or -not $NewVersion) {
    Remove-Item $BundleStage -Force -ErrorAction SilentlyContinue
    Fail "Downloaded bundle failed to run. Check your network and try again."
  }
  $NewVersion = "$NewVersion".Trim()

  if ($CurVersion -and (Test-Path $Bundle) -and (Test-VersionAtLeast $CurVersion $NewVersion)) {
    Remove-Item $BundleStage -Force -ErrorAction SilentlyContinue
    Write-Host "Vapecode $CurVersion is already up to date."
    $TargetPath = $Bundle
    $UseBun = $true
    $Version = $CurVersion
  } else {
    Move-Item -Force $BundleStage $Bundle
    $TargetPath = $Bundle
    $UseBun = $true
    $Version = $NewVersion
  }
}

if (-not $TargetPath) { Fail "Failed to install Vapecode." }

# .cmd launcher (cmd.exe) and POSIX launcher (Git Bash/MSYS need forward slashes).
$CmdTarget = if ($UseBun) { "bun `"$TargetPath`"" } else { "`"$TargetPath`"" }
$Launcher = Join-Path $BinDir "vapecode.cmd"
Write-NoBom $Launcher "@echo off`r`n$CmdTarget %*`r`n"
$ShTarget = if ($UseBun) { 'bun "' + ($TargetPath -replace '\\', '/') + '"' } else { '"' + ($TargetPath -replace '\\', '/') + '"' }
$ShLauncher = Join-Path $BinDir "vapecode"
Write-NoBom $ShLauncher "#!/bin/sh`nexec $ShTarget `"`$@`"`n"

# Repoint stale launchers left in legacy Windows bin dirs so PATH order can't
# resolve to an old install (~/.local/bin used by older TS updater builds).
# Old node-based launchers are rewritten to the current bun/native launcher;
# already-migrated bun launchers are refreshed idempotently.
if (-not $env:VAPECODE_BIN_DIR -and -not $env:VAPECODE_INSTALL_DIR) {
  $LegacyDir = Join-Path $env:USERPROFILE ".local\bin"
  if ($LegacyDir -and (Test-Path $LegacyDir) -and ($LegacyDir.TrimEnd('\') -ne $BinDir.TrimEnd('\'))) {
    $CmdPath = Join-Path $LegacyDir "vapecode.cmd"
    if (Test-Path $CmdPath) { Write-NoBom $CmdPath "@echo off`r`n$CmdTarget %*`r`n" }
    $ShPath = Join-Path $LegacyDir "vapecode"
    if (Test-Path $ShPath) { Write-NoBom $ShPath "#!/bin/sh`nexec $ShTarget `"`$@`"`n" }
  }
}

# Verify the installed launcher runs.
try {
  $VersionLines = @(& $Launcher --version 2>$null)
  $VersionExit = $LASTEXITCODE
  $VersionOut = if ($VersionLines.Count -gt 0) { $VersionLines[0] } else { $null }
  if ($VersionExit -ne 0 -or -not $VersionOut) { throw "launcher exited with error" }
  $Version = "$VersionOut".Trim()
} catch {
  Fail "Installed launcher failed to run: $_"
}

# Only touch the user PATH when the caller didn't pin a bin dir.
if (-not $env:VAPECODE_BIN_DIR) {
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  $normalized = ($UserPath -split ";") | ForEach-Object { $_.Trim().TrimEnd('\').ToLower() }
  if ($normalized -notcontains $BinDir.TrimEnd('\').ToLower()) {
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
