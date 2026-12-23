/**
 * Centralized utilities for parsing slash commands
 */

export type ParsedSlashCommand = {
  commandName: string
  args: string
  isMcp: boolean
}

/**
 * Parses a slash command input string into its component parts
 *
 * @param input - The raw input string (should start with '/')
 * @returns Parsed command name, args, and MCP flag, or null if invalid
 *
 * @example
 * parseSlashCommand('/search foo bar')
 * // => { commandName: 'search', args: 'foo bar', isMcp: false }
 *
 * @example
 * parseSlashCommand('/mcp:tool (MCP) arg1 arg2')
 * // => { commandName: 'mcp:tool (MCP)', args: 'arg1 arg2', isMcp: true }
 */
export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmedInput = input.trim()

  // Check if input starts with '/'
  if (!trimmedInput.startsWith('/')) {
    return null
  }

  // Command name runs to the first whitespace: space, tab, and newline all
  // terminate it (2.1.147 tab/newline-terminated commands; 2.1.319 leading
  // whitespace handled by trim() above). Everything after the separating
  // whitespace run is args, preserved verbatim.
  const match = trimmedInput.slice(1).match(/^(\S+)(?:\s+([\s\S]*))?$/)
  if (!match?.[1]) {
    return null
  }

  let commandName = match[1]
  let args = match[2] ?? ''
  let isMcp = false

  // Check for MCP commands (first args token is '(MCP)')
  if (/^\(MCP\)(?=\s|$)/.test(args)) {
    commandName = commandName + ' (MCP)'
    isMcp = true
    args = args.slice(5).replace(/^\s+/, '')
  }

  return {
    commandName,
    args,
    isMcp,
  }
}
