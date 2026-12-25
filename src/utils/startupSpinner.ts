/**
 * Pre-Ink startup spinner.
 *
 * Ink is only mounted deep inside main.tsx (after init(), setup(),
 * command/agent loading, and — on first run — the onboarding/trust
 * dialogs). Until then the terminal shows nothing at all, which reads
 * as a freeze. This module paints the same glyph animation the REPL
 * uses (Spinner.tsx: getDefaultCharacters() frames at 120ms, themed
 * with the 'claude' color) directly to stdout with raw ANSI, so it can
 * start from cli.tsx before main.js is even imported.
 *
 * Zero imports on purpose: the whole point is to run before the heavy
 * module graph evaluates. Keep it that way.
 *
 * Lifecycle: startStartupSpinner() is idempotent, stopStartupSpinner()
 * clears the line and stops the timer. Callers must stop it before Ink
 * renders (Ink patches console and owns stdout from createRoot on).
 * Guards: only runs on a TTY stdout, never in print/JSON modes, and is
 * disabled by VAPECODE_NO_STARTUP_SPINNER=1 or NO_COLOR. reduced motion
 * (settings.prefersReducedMotion) can't be consulted pre-config, so we
 * honor the CLAUDE_CODE_PREFER_REDUCED_MOTION env var instead and fall
 * back to a static dot.
 */

const FRAME_MS = 120
const LABEL = 'Starting Vapecode…'

// Same frames + ping-pong order as Spinner.tsx / SpinnerGlyph.tsx.
const CHARS: readonly string[] =
  process.env.TERM === 'xterm-ghostty'
    ? ['·', '✢', '✳', '✶', '✻', '*']
    : process.platform === 'darwin'
      ? ['·', '✢', '✳', '✶', '✻', '✽']
      : ['·', '✢', '*', '✶', '✻', '✽']
const FRAMES: readonly string[] = [...CHARS, ...[...CHARS].reverse()]

// 'claude' theme color (light theme is the readable default pre-config;
// dark themes use ansi:redBright, which is close enough pre-theme).
const GLYPH_COLOR = '\x1b[38;2;215;119;87m'
const RESET = '\x1b[0m'
const DIM = '\x1b[2m'
const CLEAR_LINE = '\r\x1b[2K'

let timer: ReturnType<typeof setInterval> | null = null
let frame = 0
let wroteLine = false
let exitHooked = false

function truthy(v: string | undefined): boolean {
  return v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false'
}

function enabled(): boolean {
  if (!process.stdout.isTTY) return false
  if (truthy(process.env.VAPECODE_NO_STARTUP_SPINNER)) return false
  if (process.env.NO_COLOR !== undefined) return false
  const args = process.argv
  if (args.includes('-p') || args.includes('--print')) return false
  if (args.includes('--output-format')) return false
  if (args.includes('--input-format')) return false
  if (truthy(process.env.CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER)) return false
  return true
}

function draw(): void {
  frame++
  const reduced = truthy(process.env.CLAUDE_CODE_PREFER_REDUCED_MOTION)
  const glyph = reduced ? '●' : FRAMES[frame % FRAMES.length]
  try {
    process.stdout.write(
      `${CLEAR_LINE}${GLYPH_COLOR}${glyph}${RESET} ${DIM}${LABEL}${RESET}`,
    )
    wroteLine = true
  } catch {
    stopStartupSpinner()
  }
}

export function startStartupSpinner(): void {
  if (timer !== null) return
  if (!enabled()) return
  if (!exitHooked) {
    exitHooked = true
    process.on('exit', stopStartupSpinner)
  }
  draw()
  const reduced = truthy(process.env.CLAUDE_CODE_PREFER_REDUCED_MOTION)
  // Reduced motion: draw once, no animation loop.
  if (!reduced) timer = setInterval(draw, FRAME_MS)
  // Never keep the process alive just for the spinner.
  timer?.unref?.()
}

export function stopStartupSpinner(): void {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  if (wroteLine) {
    wroteLine = false
    try {
      process.stdout.write(CLEAR_LINE)
    } catch {
      // stdout already gone — nothing to clean up.
    }
  }
}

export function isStartupSpinnerRunning(): boolean {
  return timer !== null || wroteLine
}
