import chalk from 'chalk'
import stripAnsi from 'strip-ansi'
import { color } from '../../components/design-system/color.js'
import { supportsHyperlinks } from '../../ink/supports-hyperlinks.js'
import { getTheme, type ThemeName } from './theme.js'

// OSC 8 hyperlink escape sequences
// Format: \e]8;;URL\e\\TEXT\e]8;;\e\\
// Using \x07 (BEL) as terminator which is more widely supported
export const OSC8_START = '\x1b]8;;'
export const OSC8_END = '\x07'

type HyperlinkOptions = {
  supportsHyperlinks?: boolean
  /** Theme to resolve the link color from (`link` key); defaults to basic blue. */
  theme?: ThemeName
}

/**
 * Targets that must never become clickable OSC 8 links: control characters
 * (can break out of the escape sequence), leading invisible/bidi characters
 * (can disguise the real destination), and network/automounter paths
 * (`//host/path`, `\host\path`). Anything suspicious renders as plain text.
 */
const UNSAFE_TARGET_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f]|^[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]|^(\/\/|\\\\)/

export function isSafeHyperlinkTarget(url: string): boolean {
  return !UNSAFE_TARGET_RE.test(url)
}

/**
 * Create a clickable hyperlink using OSC 8 escape sequences.
 * Falls back to `label (url)` plain text if the terminal doesn't support
 * hyperlinks, so the destination is never lost. Unsafe targets render as
 * plain text (content if provided, else the URL) with no hidden link.
 *
 * @param url - The URL to link to
 * @param content - Optional content to display as the link text. When
 *                  hyperlinks are supported this text is shown as a
 *                  clickable link; otherwise it is shown as `label (url)`.
 * @param options - Optional overrides for testing (supportsHyperlinks)
 */
export function createHyperlink(
  url: string,
  content?: string,
  options?: HyperlinkOptions,
): string {
  const plainContent = content ? stripAnsi(content) : undefined
  // Unsafe target: never emit an OSC 8 sequence, show the visible text.
  if (!isSafeHyperlinkTarget(url)) {
    return plainContent ?? url
  }
  const hasSupport = options?.supportsHyperlinks ?? supportsHyperlinks()
  if (!hasSupport) {
    // No OSC 8: keep the destination visible as `label (url)` rather than
    // silently discarding the label (or the URL).
    if (plainContent && plainContent !== url) {
      return `${plainContent} (${url})`
    }
    return url
  }

  // Color: theme-adapted when the theme's `link` color is a basic ANSI
  // color (wrap-ansi preserves basic SGR across line breaks; RGB/hex is
  // NOT preserved with OSC 8, so anything else falls back to basic blue).
  // This keeps links readable on both light and dark themes instead of a
  // fixed navy.
  const displayText = content ?? url
  const themeLinkColor = options?.theme ? getTheme(options.theme).link : undefined
  const coloredText =
    options?.theme && themeLinkColor?.startsWith('ansi:')
      ? color('link', options.theme)(displayText)
      : chalk.blue(displayText)
  return `${OSC8_START}${url}${OSC8_END}${coloredText}${OSC8_START}${OSC8_END}`
}
