// Vapecode standalone installer: downloads the latest GitHub release asset for
// this OS/arch into ~/.vapecode and creates a `vapecode` launcher on PATH.
// Mirrors install.sh / install.ps1 in TypeScript so `vapecode install` and
// `vapecode update` work identically without shell scripts.
import { execFile } from 'node:child_process';
import { appendFile, chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_RELEASE_URL =
  'https://github.com/bayusetiawan42/vapecode/releases/latest/download';

export type VapecodeInstallMethod = 'native' | 'bundle';

export interface VapecodeInstallResult {
  ok: boolean;
  version?: string;
  method?: VapecodeInstallMethod;
  installDir: string;
  launcher: string;
  messages: string[];
}

export interface VapecodeInstallOptions {
  force?: boolean;
  log?: (message: string) => void;
}

export function getInstallRoot(): string {
  return process.env.VAPECODE_INSTALL_DIR || join(homedir(), '.vapecode');
}

export function getBinDir(): string {
  return process.env.VAPECODE_BIN_DIR || join(homedir(), '.local', 'bin');
}

function getReleaseUrl(): string {
  const base = process.env.VAPECODE_RELEASE_URL || DEFAULT_RELEASE_URL;
  return base.replace(/\/+$/, '');
}

function getPlatformTarget(): { os: string; arch: string } | undefined {
  const os =
    process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
        ? 'darwin'
        : process.platform === 'linux'
          ? 'linux'
          : '';
  const arch =
    process.arch === 'x64'
      ? 'x64'
      : process.arch === 'arm64'
        ? 'arm64'
        : '';
  if (!os || !arch) return undefined;
  return { os, arch };
}

function isNodeVersionSupported(): boolean {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 5);
}

async function downloadFile(url: string, dest: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (!response.ok || !response.body) {
      return false;
    }
    await pipeline(
      Readable.fromWeb(response.body as any),
      (await import('node:fs')).createWriteStream(dest),
    );
    return true;
  } catch {
    await rm(dest, { force: true }).catch(() => {});
    return false;
  }
}

async function runVersion(command: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: 15_000,
      windowsHide: true,
    });
    const version = stdout.trim().split(/\r?\n/)[0]?.trim();
    return version || 'unknown';
  } catch {
    return undefined;
  }
}

async function writeLaunchers(
  binDir: string,
  targetPath: string,
  useNode: boolean,
  isWindows: boolean,
): Promise<string> {
  const launcher = join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode');
  if (useNode) {
    const sh = `#!/bin/sh\nexec node "${targetPath}" "$@"\n`;
    const cmd = `@echo off\r\nnode "${targetPath}" %*\r\n`;
    if (isWindows) {
      await writeFile(launcher, cmd, 'ascii');
      await writeFile(join(binDir, 'vapecode'), sh, 'utf8');
      await chmod(join(binDir, 'vapecode'), 0o755).catch(() => {});
    } else {
      await writeFile(launcher, sh, 'utf8');
      await chmod(launcher, 0o755).catch(() => {});
    }
  } else {
    const sh = `#!/bin/sh\nexec "${targetPath}" "$@"\n`;
    const cmd = `@echo off\r\n"${targetPath}" %*\r\n`;
    if (isWindows) {
      await writeFile(launcher, cmd, 'ascii');
      await writeFile(join(binDir, 'vapecode'), sh, 'utf8');
      await chmod(join(binDir, 'vapecode'), 0o755).catch(() => {});
    } else {
      await writeFile(launcher, sh, 'utf8');
      await chmod(launcher, 0o755).catch(() => {});
    }
  }
  return launcher;
}

function isDirOnPath(binDir: string): boolean {
  const pathEnv = process.env.PATH || '';
  const delimiter = process.platform === 'win32' ? ';' : ':';
  const normalize = (p: string) =>
    process.platform === 'win32' ? p.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '') : p.replace(/\/+$/, '');
  const wanted = normalize(binDir);
  return pathEnv.split(delimiter).some(entry => entry && normalize(entry) === wanted);
}

async function ensurePath(binDir: string, messages: string[]): Promise<void> {
  if (isDirOnPath(binDir)) return;
  if (process.env.VAPECODE_BIN_DIR) {
    messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
    return;
  }

  if (process.platform === 'win32') {
    const escaped = binDir.replace(/'/g, "''");
    const script = `$d='${escaped}'; $p=[Environment]::GetEnvironmentVariable('Path','User'); if (-not $p) { $p='' }; if (($p -split ';') -notcontains $d) { $n = if ($p) { "$p;$d" } else { $d }; [Environment]::SetEnvironmentVariable('Path', $n, 'User'); Write-Output 'added' }`;
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 20_000, windowsHide: true },
      );
      if (stdout.includes('added')) {
        messages.push(`Added ${binDir} to your user PATH (restart your terminal to pick it up).`);
      }
    } catch {
      messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
    }
    return;
  }

  const home = homedir();
  const shell = basename(process.env.SHELL || '');
  let configFile: string;
  let line: string;
  if (shell === 'fish') {
    configFile = join(home, '.config', 'fish', 'config.fish');
    line = `fish_add_path "${binDir}"`;
  } else if (shell === 'zsh') {
    configFile = join(process.env.ZDOTDIR || home, '.zshrc');
    line = `export PATH="${binDir}:$PATH"`;
  } else {
    const bashrc = join(home, '.bashrc');
    let hasBashrc = false;
    try {
      await readFile(bashrc, 'utf8');
      hasBashrc = true;
    } catch {
      hasBashrc = false;
    }
    configFile = hasBashrc ? bashrc : join(home, '.profile');
    line = `export PATH="${binDir}:$PATH"`;
  }

  try {
    let existing = '';
    try {
      existing = await readFile(configFile, 'utf8');
    } catch {
      existing = '';
    }
    if (!existing.includes(binDir)) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      await appendFile(configFile, `${prefix}${line}\n`, 'utf8');
      messages.push(`Added ${binDir} to PATH in ${configFile} (restart your shell to pick it up).`);
    } else {
      messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
    }
  } catch {
    messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
  }
}

export async function installVapecode(
  options: VapecodeInstallOptions = {},
): Promise<VapecodeInstallResult> {
  const log = options.log ?? (() => {});
  const installDir = getInstallRoot();
  const binDir = getBinDir();
  const isWindows = process.platform === 'win32';
  const messages: string[] = [];
  const releaseUrl = getReleaseUrl();

  log(`Installing Vapecode into ${installDir} ...`);
  await mkdir(installDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  // 1) Native binary for this OS/arch
  const target = getPlatformTarget();
  if (target) {
    const ext = target.os === 'windows' ? '.exe' : '';
    const assetName = `vapecode-${target.os}-${target.arch}${ext}`;
    const nativeDest = join(installDir, `vapecode${ext}`);
    let nativeOk = false;

    const localNative = process.env.VAPECODE_NATIVE_BIN;
    if (localNative && (await stat(localNative).catch(() => undefined))) {
      await copyFile(localNative, nativeDest);
      nativeOk = true;
    } else {
      log(`Downloading ${assetName} ...`);
      nativeOk = await downloadFile(`${releaseUrl}/${assetName}`, nativeDest);
    }

    if (nativeOk) {
      if (!isWindows) {
        await chmod(nativeDest, 0o755).catch(() => {});
      }
      const version = await runVersion(nativeDest, ['--version']);
      if (version) {
        const launcher = await writeLaunchers(binDir, nativeDest, false, isWindows);
        await ensurePath(binDir, messages);
        return {
          ok: true,
          version,
          method: 'native',
          installDir,
          launcher,
          messages,
        };
      }
      await rm(nativeDest, { force: true }).catch(() => {});
      log('Native binary unavailable or failed to run; falling back to Node.js bundle.');
    }
  }

  // 2) Portable Node bundle fallback
  if (!isNodeVersionSupported()) {
    const message = `No native build available for ${target ? `${target.os}-${target.arch}` : `${process.platform}-${process.arch}`}, and Node.js 22.5+ is required (found ${process.version}).`;
    log(message);
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: [message],
    };
  }

  const bundleDest = join(installDir, 'vapecode.mjs');
  let bundleOk = false;
  const localBundle = process.env.VAPECODE_BUNDLE;
  if (localBundle && (await stat(localBundle).catch(() => undefined))) {
    await copyFile(localBundle, bundleDest);
    bundleOk = true;
  } else {
    log('Downloading vapecode.mjs ...');
    bundleOk = await downloadFile(`${releaseUrl}/vapecode.mjs`, bundleDest);
  }

  if (!bundleOk) {
    const message = 'Failed to download Vapecode release assets. Check your network and try again.';
    log(message);
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: [message],
    };
  }

  const version = await runVersion(process.execPath, [bundleDest, '--version']);
  if (!version) {
    const message = 'Downloaded bundle failed to run. Check your network and try again.';
    log(message);
    await rm(bundleDest, { force: true }).catch(() => {});
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: [message],
    };
  }

  const launcher = await writeLaunchers(binDir, bundleDest, true, isWindows);
  await ensurePath(binDir, messages);
  return {
    ok: true,
    version,
    method: 'bundle',
    installDir,
    launcher,
    messages,
  };
}
