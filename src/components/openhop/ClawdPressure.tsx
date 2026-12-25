import * as React from 'react'
import { Box, Text } from '../../ink.js'

/**
 * Pressure metric for the /openhop panel: the Claude mascot (same glyphs as
 * the welcome logo's Clawd) starts dim/uncolored and fills with the real
 * `claude` color from the bottom up as the completion rate grows. The input
 * is the share of finished requests that ultimately completed for the user
 * (retries included), so the fill reflects what the user experienced.
 * At 0% the whole mascot is dim, at 100% it is fully colored.
 *
 * Rendering model: the mascot is 3 rows. We render each row twice — once
 * dim (base) and once in `claude` color clipped to the filled rows — by
 * splitting rows into filled/unfilled character counts. Fill progresses
 * row by row from the bottom (row 3 first): fraction f fills the bottom
 * f*3 rows worth of characters, left-to-right within a row.
 */

const ROWS: string[] = [
  ' ▐▛███▛█',
  '▝▜██████▀',
  ' ▝▝   ▝▝ ',
]

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** How many leading characters of row `rowIndex` (0-based from top) are filled. */
function filledChars(rowIndex: number, fraction: number): number {
  const totalRows = ROWS.length
  const filledRows = fraction * totalRows
  const fromBottom = totalRows - 1 - rowIndex
  const local = filledRows - fromBottom
  if (local <= 0) return 0
  const width = ROWS[rowIndex]?.length ?? 0
  if (local >= 1) return width
  return Math.floor(local * width)
}

export function ClawdPressure({ successRate }: { successRate: number }) {
  const fraction = clamp01(successRate)
  return (
    <Box flexDirection="column">
      {ROWS.map((row, rowIndex) => {
        const filled = filledChars(rowIndex, fraction)
        const colored = row.slice(0, filled)
        const dim = row.slice(filled)
        return (
          <Text key={rowIndex}>
            {colored ? <Text color="claude">{colored}</Text> : null}
            {dim ? <Text dimColor>{dim}</Text> : null}
          </Text>
        )
      })}
    </Box>
  )
}

/** User-friendly quote for a completion band (retries already counted in). */
export function pressureQuote(successRate: number, total: number): string {
  if (total === 0) return 'No requests yet — send one to see how it goes.'
  const rate = clamp01(successRate)
  if (rate >= 0.95) return 'Smooth sailing — everything is getting through.'
  if (rate >= 0.8) return 'Mostly smooth, with an occasional retry.'
  if (rate >= 0.6) return 'The traffic seems to be busy right now…'
  if (rate >= 0.4) return 'Routes are struggling — many requests need retries.'
  if (rate >= 0.2) return 'Heavy limits — most requests need a new route first.'
  return 'Rough weather — most requests are not getting through yet.'
}
