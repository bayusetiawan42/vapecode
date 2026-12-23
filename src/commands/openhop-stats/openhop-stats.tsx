import * as React from 'react'
import { useCallback, useRef, useState } from 'react'
import { DOWN_ARROW, UP_ARROW } from '../../constants/figures.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { Pane } from '../../components/design-system/Pane.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import ScrollBox, { type ScrollBoxHandle } from '../../ink/components/ScrollBox.js'
import { Box, Text, useInput } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { getOpenHopStats, type OpenHopEvent, type OpenHopStats } from '../../services/openhop/egress.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  formatDuration,
  formatFileSize,
  formatRelativeTimeAgo,
} from '../../utils/ui/format.js'
import type { Theme } from '../../utils/ui/theme.js'

const REFRESH_MS = 1000
const SCROLL_LINES = 3
const LABEL_WIDTH = 22
const CHROME_ROWS = 8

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
    <Text wrap="truncate-end">
      <Text dimColor>{(label + ':').padEnd(LABEL_WIDTH)}</Text>
      <Text color={color} dimColor={!color}>
        {value}
      </Text>
      {hint ? <Text dimColor> {hint}</Text> : null}
    </Text>
  )
}

function Spacer() {
  return <Text> </Text>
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
  const scrollRef = useRef<ScrollBoxHandle>(null)
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())

  const refresh = useCallback(() => {
    setStats(getOpenHopStats())
    setNow(Date.now())
  }, [])

  useInput((input, key, event) => {
    if (key.upArrow) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollBy(-SCROLL_LINES)
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollBy(SCROLL_LINES)
      return
    }
    if (key.pageUp) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollBy(-(scrollRef.current?.getViewportHeight() ?? 10))
      return
    }
    if (key.pageDown) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollBy(scrollRef.current?.getViewportHeight() ?? 10)
      return
    }
    if (key.home) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollTo(0)
      return
    }
    if (key.end) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollToBottom()
      return
    }
    if (input === 'r' && !key.ctrl && !key.meta) refresh()
  })

  React.useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const contentWidth = Math.max(30, Math.min(columns - 6, 84))
  const maxContentHeight = Math.max(5, rows - CHROME_ROWS)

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

  const events = stats.recent.slice(-20).reverse()
  const successRate =
    stats.rotationsSucceeded + stats.rotationsFailed > 0
      ? stats.rotationsSucceeded / (stats.rotationsSucceeded + stats.rotationsFailed)
      : 0
  const limitPressure = stats.fetchRequests > 0 ? stats.freeLimitHits / stats.fetchRequests : 0

  return (
    <Box flexDirection="column" width={contentWidth} maxHeight={maxContentHeight} flexShrink={0}>
      <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
        <Stat label="Gateway" value={stats.gatewayUrl ?? 'not running'} />
        <Stat label="Egress route" value={proxyLine} />
        <Stat label="Proxy health" value={proxyHealth.text} color={proxyHealth.color} />
        <Stat
          label="Upstream"
          value={stats.enabled ? 'Free models via OpenHop gateway' : 'OpenHop disabled'}
          color={stats.enabled ? undefined : 'error'}
        />
        <Stat
          label="Tools"
          value={`WARP CLI: ${stats.warpCliFound ? 'found' : 'missing'} · Tor control: ${stats.torControlAddress}`}
        />
        <Stat
          label="Uptime"
          value={formatDuration(Math.max(0, now - stats.startedAt), { hideTrailingZeros: true })}
        />

        <Spacer />

        <Stat label="Requests through OpenHop" value={String(stats.fetchRequests)} />
        <Stat
          label="Gateway hits"
          value={String(stats.gatewayRequests)}
          hint={stats.tunnelConnections > 0 ? `(${stats.tunnelConnections} tunnels)` : undefined}
        />
        <Stat
          label="Egress connections"
          value={`${stats.proxyConnections} proxied · ${stats.directConnections} direct`}
        />
        <Stat
          label="Errors"
          value={String(stats.gatewayErrors)}
          color={stats.gatewayErrors > 0 ? 'error' : undefined}
        />
        <Stat
          label="Data transfer"
          value={`${formatFileSize(stats.bytesUp)} up · ${formatFileSize(stats.bytesDown)} down`}
        />
        <Stat label="Last request" value={formatAge(stats.lastRequestAt, now)} />

        <Spacer />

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
          <Stat
            label="Rotation success"
            value={`${Math.round(successRate * 100)}%`}
            color={successRate >= 1 ? 'success' : 'warning'}
          />
        ) : null}
        {stats.freeLimitHits > 0 ? (
          <Stat
            label="Limit pressure"
            value={`${Math.round(limitPressure * 100)}%`}
            color="warning"
          />
        ) : null}
        <Stat label="Last rotation" value={formatAge(stats.lastRotationAt, now)} />
        {stats.lastRotationError ? (
          <Stat label="Last error" value={stats.lastRotationError} color="error" />
        ) : null}
        {stats.lastGiveupReason ? (
          <Stat label="Last give-up" value={stats.lastGiveupReason} color="warning" />
        ) : null}

        <Spacer />

        {events.length === 0 ? (
          <Stat label="Recent activity" value="no events yet" />
        ) : (
          events.map((event, index) => (
            <Box key={`${event.at}-${index}`} flexDirection="row">
              <Text dimColor>
                {(index === 0 ? 'Recent activity:' : '').padEnd(LABEL_WIDTH)}
              </Text>
              <Text dimColor>{formatTime(event.at)}</Text>
              <KindDot kind={event.kind} />
              <Text wrap="truncate-end"> {event.message}</Text>
            </Box>
          ))
        )}
      </ScrollBox>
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
          <Text dimColor>
            {UP_ARROW}/{DOWN_ARROW} to scroll · r to refresh · Esc to cancel
          </Text>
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
