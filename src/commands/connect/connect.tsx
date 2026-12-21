import * as React from 'react'
import { useEffect, useRef } from 'react'
import { Box, Text } from '../../ink.js'
import type { LocalJSXCommandContext } from '../../commands.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { useOpenCodeDeviceAuth } from '../../components/OpenCodeSignIn.js'
import type { OpenCodeConnectTarget } from '../../services/provider/connect.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  target: OpenCodeConnectTarget
  skipBrowser: boolean
}

function ConnectFlow({ onDone, target, skipBrowser }: Props): React.ReactNode {
  const { state } = useOpenCodeDeviceAuth({ skipBrowser, target })
  const finished = useRef(false)

  useEffect(() => {
    if (finished.current) return
    const finish = (message: string) => {
      if (finished.current) return
      finished.current = true
      onDone(message, { display: 'system' })
    }

    if (state.status === 'success') {
      finish(
        `Connected to OpenCode as ${state.identity}. Free models already work without signing in via the OpenHop gateway; paid and $0 models unlock when your OpenCode account has a paid plan.`,
      )
    } else if (state.status === 'error') {
      finish(`OpenCode connect failed: ${state.error}`)
    }
  }, [onDone, state])

  if (state.status === 'error') {
    return (
      <Box flexDirection="column">
        <Text color="error">OpenCode connect failed: {state.error}</Text>
      </Box>
    )
  }

  if (state.status === 'starting') {
    return (
      <Box flexDirection="column">
        <Text>Starting OpenCode sign-in…</Text>
      </Box>
    )
  }

  if (state.status === 'success') {
    return (
      <Box flexDirection="column">
        <Text color="success">Connected to OpenCode as {state.identity}.</Text>
      </Box>
    )
  }

  const { session } = state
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
