import * as React from 'react'
import type { LocalJSXCommandContext } from '../../commands.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { ConnectPanel } from '../../components/connect/ConnectPanel.js'
import type { OpenCodeConnectTarget } from '../../services/provider/connect.js'

/**
 * /connect opens the provider panel. CLI arguments act as prefill, like
 * /model: `/connect [console|zen|go] [--no-browser]` preselects the
 * OpenCode target and browser behavior, then the panel takes over.
 * Unknown targets keep the usage message and never mount the panel.
 */
export async function call(
  onDone: LocalJSXCommandOnDone,
  _context: LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> {
  const tokens = args.trim().split(/\s+/).filter(Boolean)
  const skipBrowser = tokens.includes('--no-browser')
  const targetToken = tokens.find(token => !token.startsWith('--'))?.toLowerCase()
  const target: OpenCodeConnectTarget =
    targetToken === 'zen' || targetToken === 'go' ? targetToken : 'console'
  if (targetToken && targetToken !== 'console' && targetToken !== 'zen' && targetToken !== 'go') {
    onDone('Usage: /connect [console|zen|go] [--no-browser]', { display: 'system' })
    return null
  }
  return <ConnectPanel onDone={onDone} target={target} skipBrowser={skipBrowser} />
}
