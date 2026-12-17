import { installVapecode } from '../services/release/install.js';
import { createProgressReporter } from '../services/release/progress.js';
import { writeToStdout } from '../utils/process.js';

export async function update() {
  const current = MACRO.VERSION;
  writeToStdout(`Current version: ${current}\n`);
  writeToStdout('Checking for the latest Vapecode release...\n');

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
