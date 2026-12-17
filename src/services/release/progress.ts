export interface VapecodeProgress {
  label: string;
  percent: number;
}

export type VapecodeProgressReporter = ((progress: VapecodeProgress) => void) & {
  finish: () => void;
};

const BAR_WIDTH = 40;

export function formatProgressBar(label: string, percent: number, width = BAR_WIDTH): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((clamped * width) / 100);
  return `[${'#'.repeat(filled)}${' '.repeat(width - filled)}] ${String(clamped).padStart(4)}%  ${label}`;
}

export function createProgressReporter(
  write: (text: string) => void,
): VapecodeProgressReporter {
  const live = Boolean(process.stdout.isTTY);
  let lastPercent = -1;
  let nextMilestone = 0;
  let openLine = false;

  const report = (({ label, percent }: VapecodeProgress) => {
    const pct = Math.max(0, Math.min(100, Math.round(percent)));
    if (pct < lastPercent) nextMilestone = 0;
    const line = formatProgressBar(label, pct);
    if (live) {
      write(`\r${line}\x1b[K`);
      openLine = pct < 100;
      if (pct >= 100) write('\n');
    } else if (pct >= nextMilestone || pct >= 100) {
      write(`${line}\n`);
      nextMilestone = (Math.floor(pct / 25) + 1) * 25;
    }
    lastPercent = pct;
  }) as VapecodeProgressReporter;

  report.finish = () => {
    if (live && openLine) write('\n');
    openLine = false;
  };
  return report;
}
