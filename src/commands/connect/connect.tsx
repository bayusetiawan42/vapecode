import * as React from 'react'
import type { LocalJSXCommandContext } from '../../commands.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { ConnectPanel } from '../../components/connect/ConnectPanel.js'
import type { OpenCodeConnectTarget } from '../../services/provider/connect.js'
import { loadOpenCodeConfig } from '../../services/provider/config.js'
import {
  NINEROUTER_DEFAULT_BASE_URL,
  NINEROUTER_PROVIDER_ID,
} from '../../services/provider/ninerouter.js'
import { PREFERRED_PROVIDER_ORDER } from '../../services/provider/registry.js'

/**
 * /connect opens the provider panel. CLI arguments act as prefill, like
 * /model: `/connect [console|zen|go] [--no-browser]` preselects the
 * OpenCode target and browser behavior, then the panel takes over.
 * `/connect <providerID>` deep-links to that provider instead. The OAuth
 * target words keep priority, so `go` stays the OpenCode Go target.
 * Unknown arguments keep the usage message and never mount the panel.
 */
export async function call(
  onDone: LocalJSXCommandOnDone,
  _context: LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> {
  const tokens = args.trim().split(/\s+/).filter(Boolean)
  const skipBrowser = tokens.includes('--no-browser')
  const token = tokens.find(t => !t.startsWith('--'))
  const target: OpenCodeConnectTarget =
    token === 'zen' || token === 'go' ? token : 'console'
  if (token && token !== 'console' && token !== 'zen' && token !== 'go') {
    const providerID = token.toLowerCase()
    if (providerID === 'openhop') {
      onDone(
        'OpenHop does not require /connect. It serves free OpenCode models anonymously via egress rotation — pick it from /model.',
        { display: 'system' },
      )
      return null
    }
    if (providerID === NINEROUTER_PROVIDER_ID) {
      onDone(
        `9Router does not require /connect. Start 9router on ${NINEROUTER_DEFAULT_BASE_URL} (or set NINEROUTER_BASE_URL) and pick it from /model.`,
        { display: 'system' },
      )
      return null
    }
    const isKnownProvider =
      PREFERRED_PROVIDER_ORDER.includes(providerID) ||
      providerID in loadOpenCodeConfig().providers
    if (!isKnownProvider) {
      onDone('Usage: /connect [console|zen|go|<provider>] [--no-browser]', {
        display: 'system',
      })
      return null
    }
    return (
      <ConnectPanel
        onDone={onDone}
        target={target}
        skipBrowser={skipBrowser}
        providerID={providerID}
      />
    )
  }
  return <ConnectPanel onDone={onDone} target={target} skipBrowser={skipBrowser} />
}
