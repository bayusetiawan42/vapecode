// `vapecode update` prefers the update script published with the latest
// release so updater fixes can ship without building a new binary. Falls back
// to the built-in installer when the script is unavailable.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installVapecode } from '../services/release/install.js';
import { createProgressReporter } from '../services/release/progress.js';
import { writeToStdout } from '../utils/shell/process.js';

const DEFAULT_RELEASE_URL =
  'https://github.com/bayusetiawan42/vapecode/releases/latest/download';

function getReleaseUrl(): string {
  const base = process.env.VAPECODE_RELEASE_URL || DEFAULT_RELEASE_URL;
  return base.replace(/\/+$/, '');
}

async function fetchUpdateScript(): Promise<string | undefined> {
  const scriptName = process.platform === 'win32' ? 'update.ps1' : 'update.sh';
  try {
    const response = await fetch(`${getReleaseUrl()}/${scriptName}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    return text.trim().length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

async function runUpdateScript(script: string): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), 'vapecode-update-'));
  const fileName = process.platform === 'win32' ? 'update.ps1' : 'update.sh';
  const scriptPath = join(dir, fileName);
  try {
    await writeFile(scriptPath, script, 'utf8');
    const [command, args] =
      process.platform === 'win32'
        ? [
            process.env.SystemRoot
              ? join(
                  process.env.SystemRoot,
                  'System32',
                  'WindowsPowerShell',
                  'v1.0',
                  'powershell.exe',
                )
              : 'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          ]
        : ['sh', [scriptPath]];
    return await new Promise<number>(resolve => {
      const child = spawn(command, args, { stdio: 'inherit' });
      child.on('error', () => resolve(-1));
      child.on('exit', code => resolve(code ?? -1));
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function updateWithBuiltin(current: string): Promise<never> {
  const reporter = createProgressReporter(text => writeToStdout(text));
  const result = await installVapecode({
    force: true,
    currentVersion: current,
    log: message => {
      reporter.finish();
      writeToStdout(`${message}\n`);
    },
    onProgress: reporter,
  });
  reporter.finish();

  for (const message of result.messages) {
    writeToStdout(`${message}\n`);
  }

  if (!result.ok) {
    process.stderr.write('Error: Failed to update Vapecode\n');
    process.exit(1);
  }

  const normalize = (v: string) => v.replace(/\s*\(Vapecode\)\s*$/, '').trim();
  if (result.version && normalize(result.version) !== normalize(current)) {
    writeToStdout(
      `Successfully updated from ${current} to ${result.version} (${result.method})\n`,
    );
  } else {
    writeToStdout(`Vapecode is up to date (${result.version ?? current})\n`);
  }
  writeToStdout(`Launcher: ${result.launcher}\n`);
  if (process.platform === 'win32') {
    writeToStdout(
      'Notice: close and reopen your terminal so the updated "vapecode" command works.\n',
    );
  }
  process.exit(0);
}

export async function update() {
  const current = MACRO.VERSION;
  writeToStdout(`Current version: ${current}\n`);
  writeToStdout('Checking for the latest Vapecode release...\n');

  const script = await fetchUpdateScript();
  if (script) {
    const code = await runUpdateScript(script);
    if (code === 0) {
      process.exit(0);
    }
    if (code !== -1) {
      process.stderr.write('Error: Failed to update Vapecode\n');
      process.exit(1);
    }
    writeToStdout('Update script could not be executed; using the built-in updater.\n');
  } else {
    writeToStdout('No update script in the release; using the built-in updater.\n');
  }

  await updateWithBuiltin(current);
}
