// Handler for `vapecode install [target]` and `vapecode update`.
import { installVapecode } from '../../services/release/install.js';
import { createProgressReporter } from '../../services/release/progress.js';
import { writeToStdout } from '../../utils/shell/process.js';

function printRunFooter(launcher: string): void {
  writeToStdout(`Launcher:  ${launcher}\n`);
  writeToStdout('Run: vapecode\n');
  if (process.platform === 'win32') {
    writeToStdout(
      'Notice: close and reopen your terminal so the new "vapecode" command is available.\n',
    );
  }
}

export async function vapecodeInstallHandler(
  target: string | undefined,
  options: { force?: boolean } = {},
): Promise<void> {
  if (target && target !== 'latest') {
    process.stderr.write(
      `error: only the latest Vapecode release is supported (got "${target}").\n`,
    );
    process.exit(1);
  }

  const reporter = createProgressReporter(text => writeToStdout(text));
  const result = await installVapecode({
    force: options.force,
    currentVersion: MACRO.VERSION,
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
    process.stderr.write('error: Vapecode installation failed.\n');
    process.exit(1);
  }

  writeToStdout(`Installed: ${result.version} (${result.method})\n`);
  writeToStdout(`Location:  ${result.installDir}\n`);
  printRunFooter(result.launcher);
  process.exit(0);
}
