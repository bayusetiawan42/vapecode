import { isEnvTruthy } from '../settings/envUtils.js'

/**
 * Screen-reader (accessibility) rendering mode.
 *
 * When enabled, transcript content renders as plain text: no ANSI styling,
 * no decorative glyphs (pointer `❯`, assistant dot `●`, box-drawing table
 * borders), and tables read as `Header: value.` lines per row so a screen
 * reader can announce cell contents linearly.
 *
 * Activation (any of):
 * - `--ax-screen-reader` CLI flag (sniffed from argv at call time, so no
 *   CLI plumbing is needed)
 * - `CLAUDE_AX_SCREEN_READER=1` environment variable
 * - `axScreenReader: true` in settings
 */
export function isScreenReaderEnabled(settings?: {
  axScreenReader?: boolean
}): boolean {
  if (settings?.axScreenReader) {
    return true
  }
  if (isEnvTruthy(process.env.CLAUDE_AX_SCREEN_READER)) {
    return true
  }
  return process.argv.includes('--ax-screen-reader')
}
