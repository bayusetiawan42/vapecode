import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { Box, Text } from '../../ink.js'
import type { LocalJSXCommandContext } from '../../commands.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  openBrowser,
  pollOpenCodeDeviceAuth,
  startOpenCodeDeviceAuth,
  type OpenCodeConnectTarget,
  type OpenCodeDeviceSession,
} from '../../services/provider/connect.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  target: OpenCodeConnectTarget
  skipBrowser: boolean
}

function ConnectFlow({ onDone, target, skipBrowser }: Props): React.ReactNode {
  const [session, setSession] = useState<OpenCodeDeviceSession | null>(null)
  const [status, setStatus] = useState<'starting' | 'waiting'>('starting')
  const [error, setError] = useState<string | null>(null)
  const finished = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const finish = (message: string) => {
      if (finished.current) return
      finished.current = true
      onDone(message, { display: 'system' })
    }

    void (async () => {
      try {
        const next = await startOpenCodeDeviceAuth(target, {
          signal: controller.signal,
        })
        if (!active) return
        setSession(next)
        setStatus('waiting')
        if (!skipBrowser && next.canOpenBrowser !== false) openBrowser(next.verificationUrl)
        const credential = await pollOpenCodeDeviceAuth(next, {
          signal: controller.signal,
        })
        if (!active) return
        const identity = credential.email
          ? `${credential.email}${credential.orgName ? ` (${credential.orgName})` : ''}`
          : credential.orgName || 'OpenCode account'
        finish(
          `Connected to OpenCode as ${identity}. Free models stay unlimited through the OpenHop gateway; paid models now use your OpenCode account.`,
        )
      } catch (caught: any) {
        if (!active) return
        if (caught?.name === 'AbortError') return
        const message = caught?.message ?? String(caught)
        setError(message)
        finish(`OpenCode connect failed: ${message}`)
      }
    })()

    return () => {
      active = false
      controller.abort()
    }
  }, [onDone, skipBrowser, target])

  if (error) {
    return (
      <Box flexDirection="column">
        <Text color="error">OpenCode connect failed: {error}</Text>
      </Box>
    )
  }

  if (status === 'starting' || !session) {
    return (
      <Box flexDirection="column">
        <Text>Starting OpenCode sign-in…</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Text bold>Connect OpenCode ({target})</Text>
      <Text> </Text>
      <Text>Open this URL in your browser:</Text>
      <Text color="suggestion">{session.verificationUrl}</Text>
      <Text> </Text>
      <Text>
        Enter code: <Text bold>{session.userCode}</Text>
      </Text>
      <Text dimColor>Waiting for authorization…</Text>
    </Box>
  )
}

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
  return <ConnectFlow onDone={onDone} target={target} skipBrowser={skipBrowser} />
}
