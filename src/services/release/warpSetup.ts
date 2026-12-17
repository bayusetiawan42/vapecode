// Best-effort Cloudflare WARP installation and local-proxy configuration so
// Vapecode's egress rotation works out of the box. Never fails the install:
// without WARP the agent still runs using direct egress.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WarpSetupResult {
  ok: boolean;
  installed: boolean;
  message?: string;
}

type CommandResult = { ok: boolean; output: string };

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function isWarpSetupSkipped(): boolean {
  return isTruthyEnv(process.env.VAPECODE_SKIP_WARP);
}

async function run(
  file: string,
  args: string[],
  timeout = 300_000,
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, output: `${stdout}${stderr}` };
  } catch (error: any) {
    return {
      ok: false,
      output: `${error?.stdout ?? ''}${error?.stderr ?? ''}${error?.message ?? String(error)}`,
    };
  }
}

function hasCommand(name: string): boolean {
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const names =
    process.platform === 'win32'
      ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name];
  return dirs.some(dir => names.some(n => existsSync(join(dir, n))));
}

function warpCliCandidates(): string[] {
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 =
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA;
    return [
      join(programFiles, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
      join(programFilesX86, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
      ...(localAppData
        ? [join(localAppData, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe')]
        : []),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli',
      '/usr/local/bin/warp-cli',
      '/opt/homebrew/bin/warp-cli',
      join(homedir(), '.local', 'bin', 'warp-cli'),
    ];
  }
  return [
    '/usr/bin/warp-cli',
    '/bin/warp-cli',
    '/usr/local/bin/warp-cli',
    '/opt/cloudflare-warp/bin/warp-cli',
    join(homedir(), '.local', 'bin', 'warp-cli'),
  ];
}

function findWarpCli(): string | undefined {
  const override = process.env.VAPECODE_WARP_CLI?.trim() || process.env.WARP_CLI?.trim();
  if (override && existsSync(override)) return override;
  for (const candidate of warpCliCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const names =
    process.platform === 'win32'
      ? ['warp-cli.exe', 'warp-cli.cmd']
      : ['warp-cli'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

async function runPrivileged(args: string[], timeout = 600_000): Promise<CommandResult> {
  if (process.platform === 'win32') {
    return await run(args[0], args.slice(1), timeout);
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return await run(args[0], args.slice(1), timeout);
  }
  return await run('sudo', ['-n', ...args], timeout);
}

async function installWarpApt(log: (message: string) => void): Promise<boolean> {
  const update = await runPrivileged(['apt-get', 'update', '-qq']);
  if (!update.ok) return false;
  const deps = await runPrivileged([
    'apt-get',
    'install',
    '-y',
    '-qq',
    'curl',
    'gpg',
    'lsb-release',
    'ca-certificates',
  ]);
  if (!deps.ok) return false;

  const keyResponse = await fetch('https://pkg.cloudflareclient.com/pubkey.gpg').catch(
    () => undefined,
  );
  if (!keyResponse?.ok) return false;

  let tempDir: string | undefined;
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'vapecode-warp-'));
    const keyPath = join(tempDir, 'warp-pubkey.gpg');
    await writeFile(keyPath, Buffer.from(await keyResponse.arrayBuffer()));
    const keyring = await runPrivileged([
      'gpg',
      '--yes',
      '--dearmor',
      '-o',
      '/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg',
      keyPath,
    ]);
    if (!keyring.ok) return false;

    let codename = '';
    try {
      const osRelease = await readFile('/etc/os-release', 'utf8');
      codename =
        osRelease.match(/^VERSION_CODENAME=(?:"?)([^"\n]+)/m)?.[1] ?? '';
    } catch {
      codename = '';
    }
    if (!codename) {
      const lsb = await run('lsb_release', ['-cs'], 15_000);
      if (lsb.ok) codename = lsb.output.trim();
    }
    if (!codename) return false;

    const sourcesPath = join(tempDir, 'cloudflare-client.list');
    await writeFile(
      sourcesPath,
      `deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ ${codename} main\n`,
      'utf8',
    );
    const copySources = await runPrivileged([
      'cp',
      sourcesPath,
      '/etc/apt/sources.list.d/cloudflare-client.list',
    ]);
    if (!copySources.ok) return false;

    const refresh = await runPrivileged(['apt-get', 'update', '-qq']);
    if (!refresh.ok) return false;
    log('Installing Cloudflare WARP package ...');
    const install = await runPrivileged(['apt-get', 'install', '-y', '-qq', 'cloudflare-warp']);
    return install.ok;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function installWarpDnf(log: (message: string) => void): Promise<boolean> {
  const direct = await runPrivileged(['dnf', '-y', 'install', 'cloudflare-warp']);
  if (direct.ok) return true;
  try {
    const response = await fetch(
      'https://api.github.com/repos/cloudflare-warp/cloudflare-warp-rpm/releases/latest',
      { headers: { accept: 'application/vnd.github+json' } },
    );
    if (!response.ok) return false;
    const release = (await response.json()) as any;
    const asset = (release?.assets ?? []).find(
      (entry: any) =>
        typeof entry?.browser_download_url === 'string' &&
        /x86_64\.rpm$/.test(entry.browser_download_url),
    );
    if (!asset) return false;
    const rpmResponse = await fetch(asset.browser_download_url);
    if (!rpmResponse.ok) return false;
    let tempDir: string | undefined;
    try {
      tempDir = await mkdtemp(join(tmpdir(), 'vapecode-warp-'));
      const rpmPath = join(tempDir, 'cloudflare-warp.rpm');
      await writeFile(rpmPath, Buffer.from(await rpmResponse.arrayBuffer()));
      log('Installing Cloudflare WARP package ...');
      const install = await runPrivileged(['dnf', '-y', 'install', rpmPath]);
      return install.ok;
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    return false;
  }
}

async function installWarpPackage(log: (message: string) => void): Promise<boolean> {
  if (process.platform === 'win32') {
    if (!hasCommand('winget')) return false;
    log('Installing Cloudflare WARP with winget ...');
    const result = await run(
      'winget',
      [
        'install',
        '--id',
        'Cloudflare.Warp',
        '-e',
        '--silent',
        '--accept-package-agreements',
        '--accept-source-agreements',
      ],
      600_000,
    );
    return result.ok;
  }
  if (process.platform === 'darwin') {
    if (!hasCommand('brew')) return false;
    log('Installing Cloudflare WARP with Homebrew ...');
    const result = await run('brew', ['install', '--cask', 'cloudflare-warp'], 600_000);
    return result.ok;
  }
  if (hasCommand('apt-get')) return await installWarpApt(log);
  if (hasCommand('dnf')) return await installWarpDnf(log);
  if (hasCommand('pacman')) {
    const helper = hasCommand('yay') ? 'yay' : hasCommand('paru') ? 'paru' : undefined;
    if (!helper) return false;
    log('Installing Cloudflare WARP package ...');
    const result = await run(helper, ['-S', '--noconfirm', 'cloudflare-warp-bin'], 600_000);
    return result.ok;
  }
  if (hasCommand('zypper')) {
    log('Installing Cloudflare WARP package ...');
    const result = await runPrivileged([
      'zypper',
      '--non-interactive',
      'install',
      'cloudflare-warp',
    ]);
    return result.ok;
  }
  return false;
}

async function warpCommand(warpCli: string, args: string[]): Promise<boolean> {
  if ((await run(warpCli, ['--accept-tos', ...args], 60_000)).ok) return true;
  if ((await run(warpCli, args, 60_000)).ok) return true;
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    if ((await run('sudo', ['-n', warpCli, '--accept-tos', ...args], 60_000)).ok) {
      return true;
    }
    if ((await run('sudo', ['-n', warpCli, ...args], 60_000)).ok) return true;
  }
  return false;
}

async function readWarpStatus(warpCli: string): Promise<string> {
  const first = await run(warpCli, ['--accept-tos', 'status'], 15_000);
  if (first.ok) return first.output;
  const second = await run(warpCli, ['status'], 15_000);
  return second.ok ? second.output : '';
}

export async function ensureWarp(log: (message: string) => void): Promise<WarpSetupResult> {
  if (isWarpSetupSkipped()) {
    return { ok: false, installed: false, message: 'Cloudflare WARP setup skipped.' };
  }

  log('Checking Cloudflare WARP ...');
  let warpCli = findWarpCli();
  if (!warpCli) {
    const installed = await installWarpPackage(log).catch(() => false);
    warpCli = findWarpCli();
    if (installed && warpCli) {
      log('Cloudflare WARP installed.');
    }
  }
  if (!warpCli) {
    const message =
      'Cloudflare WARP was not installed automatically. Optional: install it from https://1.1.1.1/ to enable egress rotation.';
    log(message);
    return { ok: false, installed: false, message };
  }

  await warpCommand(warpCli, ['registration', 'new']);
  await warpCommand(warpCli, ['mode', 'proxy']);
  await warpCommand(warpCli, ['proxy', 'port', '40000']);
  await warpCommand(warpCli, ['connect']);

  let connected = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const status = await readWarpStatus(warpCli);
    if (/\bConnected\b/i.test(status) && !/\bDisconnected\b/i.test(status)) {
      connected = true;
      break;
    }
  }

  const message = connected
    ? 'Cloudflare WARP connected (proxy port 40000).'
    : 'Cloudflare WARP is installed and may still be connecting in the background.';
  log(message);
  return { ok: true, installed: true, message };
}
