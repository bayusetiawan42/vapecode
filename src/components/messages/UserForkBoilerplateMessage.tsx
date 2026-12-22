import * as React from 'react'
import { FORK_DIRECTIVE_PREFIX } from '../../constants/xml.js'
import { Box, Text } from '../../ink.js'

type Props = {
  addMargin: boolean
  param: { text: string }
}

/**
 * Fork-child user message rendering: the fork boilerplate + directive is
 * worker instructions, not a user turn — render it dimmed/collapsed so
 * the parent transcript stays readable. The directive line (after the
 * FORK_DIRECTIVE_PREFIX marker) is shown; the boilerplate body is hidden
 * unless verbose transcripts expand it (kept simple: always show the
 * directive, hide the rules block).
 */
export function UserForkBoilerplateMessage({ addMargin, param }: Props) {
  const directive = extractDirective(param.text)
  return (
    <Box flexDirection="column" marginBottom={addMargin ? 1 : 0}>
      <Text dimColor>{directive ? `fork: ${directive}` : 'fork worker'}</Text>
    </Box>
  )
}

function extractDirective(text: string): string | undefined {
  const idx = text.indexOf(FORK_DIRECTIVE_PREFIX)
  if (idx === -1) return undefined
  const rest = text.slice(idx + FORK_DIRECTIVE_PREFIX.length).trim()
  return rest.length > 0 ? rest : undefined
}
