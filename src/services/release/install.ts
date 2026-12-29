// Vapecode standalone installer: downloads the latest GitHub release asset for
// this OS/arch into ~/.vapecode and creates a `vapecode` launcher on PATH.
// Mirrors install.sh / install.ps1 in TypeScript so `vapecode install` and
// `vapecode update` work identically without shell scripts.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { whichSync } from '../../utils/shell/which.js';
import type { VapecodeProgress } from './progress.js';
import { configuredReleasePublicKeys, verifyReleaseManifestSignature } from './signing.js';
import { ensureWarp, isWarpSetupSkipped } from './warpSetup.js';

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
  // Version of the currently running build. When provided and the installed
  // copy is already at least this version, `install` short-circuits.
  currentVersion?: string;
  log?: (message: string) => void;
  onProgress?: (progress: VapecodeProgress) => void;
}

// Windows installs must agree with install.ps1 (%LOCALAPPDATA%\vapecode) so
// `where vapecode` never resolves to a stale copy from another location.
export function getInstallRoot(): string {
  if (process.env.VAPECODE_INSTALL_DIR) return process.env.VAPECODE_INSTALL_DIR;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, 'vapecode');
  }
  return join(homedir(), '.vapecode');
}

export function getBinDir(): string {
  if (process.env.VAPECODE_BIN_DIR) return process.env.VAPECODE_BIN_DIR;
  if (process.platform === 'win32') return join(getInstallRoot(), 'bin');
  return join(homedir(), '.local', 'bin');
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

function parseVersion(value: string | undefined): number[] | undefined {
  const match = value?.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

// True when `candidate` is strictly newer than `baseline`; undefined when
// either version can't be parsed (caller then treats it as "update needed").
function isNewerVersion(candidate: string | undefined, baseline: string | undefined): boolean | undefined {
  const a = parseVersion(candidate);
  const b = parseVersion(baseline);
  if (!a || !b) return undefined;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

// Locate a Bun executable: VAPECODE_BUN_BIN when set, else `bun` on PATH.
function resolveBunPath(): string | undefined {
  const override = process.env.VAPECODE_BUN_BIN;
  if (override && existsSync(override)) return override;
  return whichSync('bun') ?? undefined;
}

function isBunVersionSupported(version: string | undefined): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > 1 || (major === 1 && minor >= 5);
}

async function pathExists(p: string): Promise<boolean> {
  return !!(await stat(p).catch(() => undefined));
}

async function downloadFile(
  url: string,
  dest: string,
  onProgress?: (ratio: number) => void,
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (!response.ok || !response.body) {
      await rm(dest, { force: true }).catch(() => {});
      return false;
    }
    const total = Number(response.headers.get('content-length') ?? 0);
    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (total > 0) onProgress?.(Math.min(1, received / total));
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(dest));
    // A dropped connection can end the stream early; refuse truncated files.
    if (total > 0 && received !== total) {
      throw new Error(`incomplete download (${received}/${total} bytes)`);
    }
    onProgress?.(1);
    return true;
  } catch {
    await rm(dest, { force: true }).catch(() => {});
    return false;
  }
}

type ChecksumMap = Map<string, string>;

// Set when SHA256SUMS.sig exists but fails verification against the configured
// release public keys: every checksum verification then fails closed.
let checksumSignatureError: string | undefined;

// Fetch and parse the release's GNU-format SHA256SUMS file. Returns undefined
// when the release predates checksums or the network is unavailable, making
// verification best-effort for old releases. When public keys are configured
// and SHA256SUMS.sig is present, the signature is verified first.
async function fetchChecksums(releaseUrl: string): Promise<ChecksumMap | undefined> {
  checksumSignatureError = undefined;
  try {
    const response = await fetch(`${releaseUrl}/SHA256SUMS`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    const keys = configuredReleasePublicKeys();
    if (keys.length > 0) {
      try {
        const sigResponse = await fetch(`${releaseUrl}/SHA256SUMS.sig`, {
          redirect: 'follow',
          signal: AbortSignal.timeout(15_000),
        });
        if (sigResponse.ok) {
          const signature = (await sigResponse.text()).trim();
          if (!verifyReleaseManifestSignature(text, signature, keys)) {
            checksumSignatureError =
              'Release manifest signature verification failed (SHA256SUMS.sig)';
            return undefined;
          }
        }
      } catch {
        // A missing or unreachable signature file keeps the old best-effort
        // behavior for releases that do not publish one.
      }
    }
    const sums: ChecksumMap = new Map();
    for (const rawLine of text.split(/\r?\n/)) {
      const match = rawLine.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/);
      if (match) sums.set(match[2].toLowerCase(), match[1].toLowerCase());
    }
    return sums;
  } catch {
    return undefined;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function gunzipFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createGunzip(), createWriteStream(dest));
}

async function verifyChecksum(
  filePath: string,
  fileName: string,
  sums: ChecksumMap | undefined,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (checksumSignatureError) {
    await rm(filePath, { force: true }).catch(() => {});
    return { ok: false, error: checksumSignatureError };
  }
  const expected = sums?.get(fileName.toLowerCase());
  if (!expected) return { ok: true };
  const actual = await sha256File(filePath).catch(() => undefined);
  if (!actual || actual.toLowerCase() !== expected) {
    await rm(filePath, { force: true }).catch(() => {});
    return { ok: false, error: `Checksum verification failed for ${fileName}` };
  }
  return { ok: true };
}

interface ReleaseAssetDownload {
  ok: boolean;
  error?: string;
}

// Downloads a gzip-compressed release asset and verifies it against
// SHA256SUMS when present.
async function downloadReleaseAsset(
  releaseUrl: string,
  assetName: string,
  destPath: string,
  sums: ChecksumMap | undefined,
  onProgress?: (ratio: number) => void,
): Promise<ReleaseAssetDownload> {
  const gzName = `${assetName}.gz`;
  const gzPath = `${destPath}.gz`;
  const gzOk = await downloadFile(`${releaseUrl}/${gzName}`, gzPath, onProgress);
  if (gzOk) {
    const verified = await verifyChecksum(gzPath, gzName, sums);
    if (!verified.ok) return { ok: false, error: verified.error };
    try {
      await gunzipFile(gzPath, destPath);
    } catch {
      await rm(gzPath, { force: true }).catch(() => {});
      await rm(destPath, { force: true }).catch(() => {});
      return { ok: false, error: `Failed to decompress ${gzName}` };
    }
    await rm(gzPath, { force: true }).catch(() => {});
    return { ok: true };
  }
  await rm(gzPath, { force: true }).catch(() => {});
  await rm(destPath, { force: true }).catch(() => {});
  return { ok: false, error: `Failed to download ${gzName}` };
}

// Replace `dest` with `src`, working around the Windows lock on a running
// executable: a live process holds the file, but it may be renamed. Try a
// direct overwrite first, then swap via a `.old` name we delete on next run.
async function replaceFile(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest);
    return;
  } catch {
    // EEXIST/EPERM/EBUSY on Windows; fall through to the swap dance.
  }
  const old = `${dest}.old`;
  await rm(old, { force: true }).catch(() => {});
  try {
    await rename(dest, old);
    await rename(src, dest);
  } catch (error) {
    await rm(src, { force: true }).catch(() => {});
    throw error;
  }
  await rm(old, { force: true }).catch(() => {});
}

// .cmd/.bat files can't be spawned directly on Windows (EINVAL without a
// shell), so run them through cmd.exe with correctly quoted arguments.
function cmdLineArg(arg: string): string {
  const trimmed = arg.trim();
  if (trimmed.length > 0 && !/[\s"&|<>^()%!]/.test(trimmed)) return trimmed;
  return `"${arg.replace(/"/g, '""')}"`;
}

async function runVersion(command: string, args: string[]): Promise<string | undefined> {
  try {
    const isBatch =
      process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
    const stdout = await new Promise<string>((resolve, reject) => {
      const done = (error: Error | null, out: string) => {
        if (error) reject(error);
        else resolve(out);
      };
      // Probe from the home dir, never the user's cwd: Bun auto-loads
      // $cwd/bunfig.toml, whose preload can override the staged artifact's
      // MACRO (see src/macro.ts) and make the version probe lie.
      const probeCwd = homedir();
      if (isBatch) {
        const comspec = process.env.ComSpec || 'cmd.exe';
        const line = `${cmdLineArg(command)} ${args.map(cmdLineArg).join(' ')}`.trim();
        execFile(
          comspec,
          ['/d', '/s', '/c', line],
          { timeout: 15_000, windowsHide: true, windowsVerbatimArguments: true, cwd: probeCwd },
          (error, out) => done(error as Error | null, String(out ?? '')),
        );
      } else {
        execFile(
          command,
          args,
          { timeout: 15_000, windowsHide: true, cwd: probeCwd },
          (error, out) => done(error as Error | null, String(out ?? '')),
        );
      }
    });
    const version = stdout.trim().split(/\r?\n/)[0]?.trim();
    return version || 'unknown';
  } catch {
    return undefined;
  }
}

function launcherTargets(
  targetPath: string,
  useBun: boolean,
  isWindows: boolean,
): { cmdTarget: string; shTarget: string } {
  const target = useBun ? `bun "${targetPath}"` : `"${targetPath}"`;
  // POSIX shell launchers can't use Windows backslash paths; use C:/... form.
  const shTarget = isWindows ? target.replace(/\\/g, '/') : target;
  return { cmdTarget: target, shTarget };
}

async function writeLaunchers(
  binDir: string,
  targetPath: string,
  useBun: boolean,
  isWindows: boolean,
): Promise<string> {
  const { cmdTarget, shTarget } = launcherTargets(targetPath, useBun, isWindows);
  const shLine = `#!/bin/sh\nexec ${shTarget} "$@"\n`;
  if (!isWindows) {
    const launcher = join(binDir, 'vapecode');
    await writeFile(launcher, shLine, 'utf8');
    await chmod(launcher, 0o755).catch(() => {});
    return launcher;
  }
  const launcher = join(binDir, 'vapecode.cmd');
  const cmd = `@echo off\r\n${cmdTarget} %*\r\n`;
  await writeFile(launcher, cmd, 'utf8');
  const shLauncher = join(binDir, 'vapecode');
  await writeFile(shLauncher, shLine, 'utf8');
  await chmod(shLauncher, 0o755).catch(() => {});
  return launcher;
}

// Older builds installed to ~/.local/bin on Windows while install.ps1 used
// %LOCALAPPDATA%\vapecode\bin. A stale launcher in either directory shadows
// the fresh install, so repoint any existing legacy launchers at the new
// binary. Only known default locations are touched.
async function refreshLegacyLaunchers(
  binDir: string,
  targetPath: string,
  useBun: boolean,
  isWindows: boolean,
): Promise<void> {
  if (!isWindows) return;
  // Never touch default locations when a test/caller pinned custom dirs.
  if (process.env.VAPECODE_BIN_DIR || process.env.VAPECODE_INSTALL_DIR) return;
  const legacyDirs = [join(homedir(), '.local', 'bin')];
  if (process.env.LOCALAPPDATA) {
    legacyDirs.push(join(process.env.LOCALAPPDATA, 'vapecode', 'bin'));
  }
  const normalize = (p: string) => p.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  const { cmdTarget, shTarget } = launcherTargets(targetPath, useBun, isWindows);
  for (const dir of legacyDirs) {
    if (normalize(dir) === normalize(binDir)) continue;
    const cmdLauncher = join(dir, 'vapecode.cmd');
    if (await pathExists(cmdLauncher)) {
      await writeFile(cmdLauncher, `@echo off\r\n${cmdTarget} %*\r\n`, 'utf8').catch(() => {});
    }
    const shLauncher = join(dir, 'vapecode');
    if (await pathExists(shLauncher)) {
      await writeFile(shLauncher, `#!/bin/sh\nexec ${shTarget} "$@"\n`, 'utf8').catch(() => {});
    }
  }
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
    if (!existing.split(/\r?\n/).some(line => line.includes(binDir))) {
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

// Best-effort WARP setup after the binary is installed; failures never fail
// the install because direct egress still works.
async function setupWarp(
  log: (message: string) => void,
  messages: string[],
): Promise<void> {
  if (isWarpSetupSkipped()) return;
  try {
    const result = await ensureWarp(log);
    if (!result.ok && result.message) messages.push(result.message);
  } catch {
    // WARP is optional; ignore unexpected failures.
  }
}

export async function installVapecode(
  options: VapecodeInstallOptions = {},
): Promise<VapecodeInstallResult> {
  const log = options.log ?? (() => {});
  const reportProgress = options.onProgress;
  const progress = (percent: number, label = 'vapecode') =>
    reportProgress?.({ label, percent });
  const installDir = getInstallRoot();
  const binDir = getBinDir();
  const isWindows = process.platform === 'win32';
  const messages: string[] = [];
  const releaseUrl = getReleaseUrl();
  const force = options.force ?? false;
  let nativeError: string | undefined;
  let checksumError: string | undefined;
  let checksumsPromise: Promise<ChecksumMap | undefined> | undefined;
  const getChecksums = () => {
    checksumsPromise ??= fetchChecksums(releaseUrl);
    return checksumsPromise;
  };

  log(`Installing Vapecode into ${installDir} ...`);
  await mkdir(installDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  // Clean up leftovers from an interrupted Windows self-update swap.
  await rm(join(installDir, 'vapecode.exe.old'), { force: true }).catch(() => {});
  await rm(join(installDir, 'vapecode.old'), { force: true }).catch(() => {});
  await rm(join(installDir, 'vapecode-new.exe'), { force: true }).catch(() => {});
  await rm(join(installDir, 'vapecode-new.mjs'), { force: true }).catch(() => {});

  // 1) Native binary for this OS/arch
  const target = getPlatformTarget();
  if (target) {
    const ext = target.os === 'windows' ? '.exe' : '';
    const assetName = `vapecode-${target.os}-${target.arch}${ext}`;
    const nativeDest = join(installDir, `vapecode${ext}`);
    // Stage next to the destination so the final move stays on one volume,
    // then swap in so a running binary (Windows) can be replaced. Keep the
    // real extension so the staged file can still be executed for the probe.
    const staged = join(installDir, `vapecode-new${ext}`);
    let nativeOk = false;

    const localNative = process.env.VAPECODE_NATIVE_BIN;
    if (localNative && (await stat(localNative).catch(() => undefined))) {
      await copyFile(localNative, staged);
      nativeOk = true;
    } else {
      log(`Downloading ${assetName} ...`);
      progress(0);
      const download = await downloadReleaseAsset(
        releaseUrl,
        assetName,
        staged,
        await getChecksums(),
        ratio => progress(Math.round(ratio * 85)),
      );
      nativeOk = download.ok;
      if (nativeOk) {
        progress(85);
      } else if (download.error) {
        nativeError = download.error;
        log(download.error);
      }
    }

    if (nativeOk) {
      if (!isWindows) {
        await chmod(staged, 0o755).catch(() => {});
      }
      const version = await runVersion(staged, ['--version']);
      if (version) {
        if (
          !force &&
          options.currentVersion &&
          isNewerVersion(version, options.currentVersion) === false &&
          (await pathExists(nativeDest)) &&
          (await pathExists(join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode')))
        ) {
          await rm(staged, { force: true }).catch(() => {});
          progress(100);
          const launcher = await writeLaunchers(binDir, nativeDest, false, isWindows);
          await refreshLegacyLaunchers(binDir, nativeDest, false, isWindows);
          await ensurePath(binDir, messages);
          await setupWarp(log, messages);
          return {
            ok: true,
            version: options.currentVersion,
            method: 'native',
            installDir,
            launcher,
            messages,
          };
        }
        progress(90);
        await replaceFile(staged, nativeDest);
        progress(95);
        const launcher = await writeLaunchers(binDir, nativeDest, false, isWindows);
        await refreshLegacyLaunchers(binDir, nativeDest, false, isWindows);
        await ensurePath(binDir, messages);
        progress(100);
        await setupWarp(log, messages);
        return {
          ok: true,
          version,
          method: 'native',
          installDir,
          launcher,
          messages,
        };
      }
      await rm(staged, { force: true }).catch(() => {});
      log('Native binary unavailable or failed to run; falling back to Bun 1.5+ bundle.');
    }
  }

  // 2) Portable Bun 1.5+ bundle fallback
  const bunPath = resolveBunPath();
  if (!bunPath) {
    const message = `No native build available for ${target ? `${target.os}-${target.arch}` : `${process.platform}-${process.arch}`}, and Bun 1.5+ is not installed. Install Bun from https://bun.sh and rerun.`;
    log(message);
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: [message],
    };
  }
  const bunVersion = await runVersion(bunPath, ['--version']);
  if (!isBunVersionSupported(bunVersion)) {
    const message = `Bun 1.5+ is required (found ${bunVersion || 'unknown'}). Upgrade from https://bun.sh and rerun.`;
    log(message);
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: [message],
    };
  }

  const bundleDest = join(installDir, 'vapecode.mjs');
  const stagedBundle = join(installDir, 'vapecode-new.mjs');
  let bundleOk = false;
  const localBundle = process.env.VAPECODE_BUNDLE;
  if (localBundle && (await stat(localBundle).catch(() => undefined))) {
    await copyFile(localBundle, stagedBundle);
    bundleOk = true;
  } else {
    log('Downloading vapecode.mjs ...');
    progress(0);
    const download = await downloadReleaseAsset(
      releaseUrl,
      'vapecode.mjs',
      stagedBundle,
      await getChecksums(),
      ratio => progress(Math.round(ratio * 85)),
    );
    bundleOk = download.ok;
    if (bundleOk) {
      progress(85);
    } else if (download.error) {
      checksumError = download.error;
      log(download.error);
    }
  }

  if (!bundleOk) {
    const message = 'Failed to download Vapecode release assets. Check your network and try again.';
    log(message);
    const detail = checksumError ?? nativeError;
    const failureMessages = detail ? [detail, message] : [message];
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: failureMessages,
    };
  }

  const version = await runVersion(bunPath, [stagedBundle, '--version']);
  if (!version) {
    const message = 'Downloaded bundle failed to run. Check your network and try again.';
    log(message);
    await rm(stagedBundle, { force: true }).catch(() => {});
    return {
      ok: false,
      installDir,
      launcher: join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode'),
      messages: [message],
    };
  }

  if (
    !force &&
    options.currentVersion &&
    isNewerVersion(version, options.currentVersion) === false &&
    (await pathExists(bundleDest)) &&
    (await pathExists(join(binDir, isWindows ? 'vapecode.cmd' : 'vapecode')))
  ) {
    await rm(stagedBundle, { force: true }).catch(() => {});
    progress(100);
    const launcher = await writeLaunchers(binDir, bundleDest, true, isWindows);
    await refreshLegacyLaunchers(binDir, bundleDest, true, isWindows);
    await ensurePath(binDir, messages);
    await setupWarp(log, messages);
    return {
      ok: true,
      version: options.currentVersion,
      method: 'bundle',
      installDir,
      launcher,
      messages,
    };
  }

  progress(90);
  await replaceFile(stagedBundle, bundleDest);
  progress(95);
  const launcher = await writeLaunchers(binDir, bundleDest, true, isWindows);
  await refreshLegacyLaunchers(binDir, bundleDest, true, isWindows);
  await ensurePath(binDir, messages);
  progress(100);
  await setupWarp(log, messages);
  return {
    ok: true,
    version,
    method: 'bundle',
    installDir,
    launcher,
    messages,
  };
}
