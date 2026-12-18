import * as React from 'react'
import { useCallback, useRef, useState } from 'react'
import { Pane } from '../../components/design-system/Pane.js'
import { ProgressBar } from '../../components/design-system/ProgressBar.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import { Box, Text, useInput } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { getOpenHopStats, type OpenHopEvent, type OpenHopStats } from '../../services/openhop/egress.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  formatDuration,
  formatFileSize,
  formatRelativeTimeAgo,
} from '../../utils/format.js'
import type { Theme } from '../../utils/theme.js'

const REFRESH_MS = 1000

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function formatAge(at: number | undefined, now: number): string {
  if (!at) return 'never'
  if (now - at < 1000) return 'just now'
  return formatRelativeTimeAgo(new Date(at), { now: new Date(now) })
}

function modeLabel(mode: OpenHopStats['rotationMode']): string {
  if (mode === 'warp') return 'WARP'
  if (mode === 'tor') return 'Tor'
  return 'Off'
}

function Stat({
  label,
  value,
  color,
  hint,
}: {
  label: string
  value: string
  color?: keyof Theme
  hint?: string
}) {
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text dimColor>{label}</Text>
      <Text color={color} bold>
        {value}
        {hint ? <Text dimColor> {hint}</Text> : null}
      </Text>
    </Box>
  )
}

function KindDot({ kind }: { kind: OpenHopEvent['kind'] }) {
  if (kind === 'limit') return <Text color="warning">●</Text>
  if (kind === 'rotation') return <Text color="success">●</Text>
  if (kind === 'error') return <Text color="error">●</Text>
  if (kind === 'gateway') return <Text color="suggestion">●</Text>
  return <Text dimColor>●</Text>
}

function OpenHopStatsView(): React.ReactNode {
  const [stats, setStats] = useState<OpenHopStats>(() => getOpenHopStats())
  const [now, setNow] = useState(() => Date.now())
  const { columns } = useTerminalSize()

  const refresh = useCallback(() => {
    setStats(getOpenHopStats())
    setNow(Date.now())
  }, [])

  useInput((input, key) => {
    if (input === 'r' && !key.ctrl && !key.meta) refresh()
  })

  React.useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const contentWidth = Math.max(30, Math.min(columns - 6, 84))
  const narrow = contentWidth < 62

  const statusColor: keyof Theme = !stats.enabled
    ? 'error'
    : stats.gatewayUrl
      ? 'success'
      : 'warning'
  const statusText = !stats.enabled
    ? 'Disabled'
    : stats.gatewayUrl
      ? 'Online'
      : 'Standby'

  const proxyLine = !stats.enabled
    ? 'Direct egress only (gateway disabled)'
    : stats.proxyAddress
      ? `${stats.proxyAddress} (${modeLabel(stats.rotationMode)})`
      : 'Direct egress (no proxy configured)'

  const proxyHealth: { color: keyof Theme; text: string } =
    stats.proxyAvailable === undefined
      ? { color: 'subtle', text: 'not checked' }
      : stats.proxyAvailable
        ? { color: 'success', text: 'active' }
        : { color: 'warning', text: 'unavailable — direct fallback' }

  const events = stats.recent.slice(-6).reverse()
  const successRate =
    stats.rotationsSucceeded + stats.rotationsFailed > 0
      ? stats.rotationsSucceeded / (stats.rotationsSucceeded + stats.rotationsFailed)
      : 0
  const limitPressure = stats.fetchRequests > 0 ? stats.freeLimitHits / stats.fetchRequests : 0

  return (
    <Box flexDirection="column" width={contentWidth}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text bold color="claude">
          OpenHop Router
        </Text>
        <Text color={statusColor} bold>
          ● {statusText}
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor>Gateway</Text>
          <Text>{stats.gatewayUrl ?? 'not running'}</Text>
        </Box>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor>Egress route</Text>
          <Text>{proxyLine}</Text>
        </Box>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor>Proxy health</Text>
          <Text color={proxyHealth.color}>{proxyHealth.text}</Text>
        </Box>
        {!narrow ? (
          <>
            <Box flexDirection="row" justifyContent="space-between">
              <Text dimColor>Upstream</Text>
              <Text color={stats.enabled ? 'success' : 'error'}>
                {stats.enabled ? 'Free models via OpenHop gateway' : 'OpenHop disabled'}
              </Text>
            </Box>
            <Box flexDirection="row" justifyContent="space-between">
              <Text dimColor>Tools</Text>
              <Text>
                WARP CLI: {stats.warpCliFound ? 'found' : 'missing'} · Tor control: {stats.torControlAddress}
              </Text>
            </Box>
          </>
        ) : null}
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor>Uptime</Text>
          <Text>{formatDuration(Math.max(0, now - stats.startedAt), { hideTrailingZeros: true })}</Text>
        </Box>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Traffic</Text>
        <Stat label="Requests through OpenHop" value={String(stats.fetchRequests)} />
        <Stat label="Gateway hits" value={String(stats.gatewayRequests)} hint={stats.tunnelConnections > 0 ? `(${stats.tunnelConnections} tunnels)` : undefined} />
        <Stat
          label="Egress connections"
          value={`${stats.proxyConnections} proxied · ${stats.directConnections} direct`}
        />
        <Stat label="Errors" value={String(stats.gatewayErrors)} color={stats.gatewayErrors > 0 ? 'error' : undefined} />
        <Stat label="Data transfer" value={`${formatFileSize(stats.bytesUp)} up · ${formatFileSize(stats.bytesDown)} down`} />
        <Stat label="Last request" value={formatAge(stats.lastRequestAt, now)} />
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Rate limits & rotation</Text>
        <Stat
          label="Free limit hits"
          value={String(stats.freeLimitHits)}
          color={stats.freeLimitHits > 0 ? 'warning' : undefined}
        />
        <Stat
          label="Automatic retries"
          value={String(stats.retries)}
          hint={stats.freeLimitHits > 0 ? `(${stats.retries} recovered)` : undefined}
        />
        <Stat
          label="Rotations"
          value={`${stats.rotationsSucceeded} ok · ${stats.rotationsFailed} failed`}
          color={stats.rotationsFailed > 0 ? 'warning' : undefined}
        />
        {stats.rotationsSucceeded + stats.rotationsFailed > 0 ? (
          <Box flexDirection="row" gap={1}>
            <Text dimColor>Rotation success</Text>
            <ProgressBar ratio={successRate} width={Math.max(10, contentWidth - 34)} fillColor="success" emptyColor="rate_limit_empty" />
            <Text>{Math.round(successRate * 100)}%</Text>
          </Box>
        ) : null}
        {stats.freeLimitHits > 0 ? (
          <Box flexDirection="row" gap={1}>
            <Text dimColor>Limit pressure</Text>
            <ProgressBar ratio={Math.min(1, limitPressure)} width={Math.max(10, contentWidth - 36)} fillColor="warning" emptyColor="rate_limit_empty" />
            <Text>{Math.round(limitPressure * 100)}%</Text>
          </Box>
        ) : null}
        <Stat label="Last rotation" value={formatAge(stats.lastRotationAt, now)} />
        {stats.lastRotationError ? (
          <Box flexDirection="column">
            <Text color="error" wrap="truncate-end">
              Last error: {stats.lastRotationError}
            </Text>
          </Box>
        ) : null}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Recent activity</Text>
        {events.length === 0 ? (
          <Text dimColor>No events yet. Signed-in requests will appear here.</Text>
        ) : (
          events.map((event, index) => (
            <Box key={`${event.at}-${index}`} flexDirection="row" gap={1}>
              <Text dimColor>{formatTime(event.at)}</Text>
              <KindDot kind={event.kind} />
              <Text wrap="truncate-end">{event.message}</Text>
            </Box>
          ))
        )}
      </Box>
    </Box>
  )
}

type Props = {
  onDone: LocalJSXCommandOnDone
}

function OpenHopStatsCommand({ onDone }: Props): React.ReactNode {
  const doneRef = useRef(false)
  const close = useCallback(() => {
    if (doneRef.current) return
    doneRef.current = true
    onDone('OpenHop stats closed', { display: 'system' })
  }, [onDone])

  const exitState = useExitOnCtrlCDWithKeybindings(close)
  useKeybinding('confirm:no', close, { context: 'Confirmation' })
  useInput((input, key) => {
    if (input === 'q' && !key.ctrl && !key.meta) {
      close()
    }
  })

  return (
    <Pane color="claude">
      <OpenHopStatsView />
      {exitState.pending ? (
        <Box marginTop={1}>
          <Text>Press {exitState.keyName ?? 'Ctrl-C'} again to exit</Text>
        </Box>
      ) : (
        <Box paddingLeft={2} marginTop={1}>
          <Text dimColor>Esc to cancel · r to refresh</Text>
        </Box>
      )}
    </Pane>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  _context: unknown,
  args?: string,
): Promise<React.ReactNode> {
  const tokens = (args ?? '').trim().split(/\s+/).filter(Boolean)
  if (tokens.includes('--json')) {
    onDone(JSON.stringify(getOpenHopStats(), null, 2))
    return null
  }
  return <OpenHopStatsCommand onDone={onDone} />
}
