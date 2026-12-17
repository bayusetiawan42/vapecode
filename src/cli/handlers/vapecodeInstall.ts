// Handler for `vapecode install [target]` and `vapecode update`.
import { installVapecode } from '../../services/release/install.js';
import { writeToStdout } from '../../utils/process.js';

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

  const result = await installVapecode({
    force: options.force,
    currentVersion: MACRO.VERSION,
    log: message => writeToStdout(`${message}\n`),
  });

  for (const message of result.messages) {
    writeToStdout(`${message}\n`);
  }

  if (!result.ok) {
    process.stderr.write('error: Vapecode installation failed.\n');
    process.exit(1);
  }

  writeToStdout(`Installed: ${result.version} (${result.method})\n`);
  writeToStdout(`Location:  ${result.installDir}\n`);
  writeToStdout(`Launcher:  ${result.launcher}\n`);
  writeToStdout('Run: vapecode\n');
  process.exit(0);
}
