import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { DOWN_ARROW, UP_ARROW } from '../../constants/figures.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { Pane } from '../../components/design-system/Pane.js'
import { Tab, Tabs } from '../../components/design-system/Tabs.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import ScrollBox, { type ScrollBoxHandle } from '../../ink/components/ScrollBox.js'
import { Box, Text, useInput } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import {
  getOpenHopPressure,
  getOpenHopStats,
  isOpenHopTorFallbackEnabled,
  readOpenHopLogTail,
  resetOpenHopCache,
  type OpenHopEvent,
  type OpenHopStats,
} from '../../services/openhop/egress.js'
import { saveGlobalConfig } from '../../utils/settings/config.js'
import { useAppState, useSetAppState } from '../../state/AppState.js'
import type { LocalJSXCommandContext, LocalJSXCommandOnDone } from '../../types/command.js'
import {
  formatDuration,
  formatFileSize,
  formatRelativeTimeAgo,
} from '../../utils/ui/format.js'
import type { Theme } from '../../utils/ui/theme.js'
import { ClawdPressure, pressureQuote } from './ClawdPressure.js'

const REFRESH_MS = 1000
const SCROLL_LINES = 3
const LABEL_WIDTH = 24
const CHROME_ROWS = 10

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

type ToggleTarget = 'turbo' | 'torFallback' | 'resetCache'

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

function ToggleRow({
  label,
  value,
  selected,
  hint,
}: {
  label: string
  value: boolean
  selected: boolean
  hint?: string
}) {
  return (
    <Text wrap="truncate-end">
      <Text color={selected ? 'claude' : undefined} dimColor={!selected}>
        {selected ? '▸ ' : '  '}
      </Text>
      <Text dimColor>{(label + ':').padEnd(LABEL_WIDTH - 2)}</Text>
      <Text color={value ? 'success' : undefined} dimColor={!value}>
        {value ? 'on' : 'off'}
      </Text>
      {hint ? <Text dimColor> {hint}</Text> : null}
    </Text>
  )
}

function OpenHopStatsTab(): React.ReactNode {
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

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const contentWidth = Math.max(30, Math.min(columns - 6, 84))
  const maxContentHeight = Math.max(5, rows - CHROME_ROWS)
  const pressure = getOpenHopPressure()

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

  return (
    <Box flexDirection="column" width={contentWidth} maxHeight={maxContentHeight} flexShrink={0}>
      <Box flexDirection="row">
        <ClawdPressure successRate={pressure.successRate} />
        <Box flexDirection="column" marginLeft={2} justifyContent="center">
          <Text>
            <Text color="claude" bold>
              {`${pressure.successes}/${pressure.total} · ${Math.round(pressure.successRate * 100)}%`}
            </Text>
            <Text dimColor> success</Text>
          </Text>
          <Text dimColor italic>
            {pressureQuote(pressure.successRate, pressure.total)}
          </Text>
          <Text dimColor>
            {pressure.failures} hit{pressure.failures === 1 ? '' : 's'} the free limit
          </Text>
        </Box>
      </Box>

      <Spacer />

      <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
        <Stat label="Gateway" value={stats.gatewayUrl ?? 'not running'} />
        <Stat label="Connection" value={proxyLine} />
        <Stat label="Proxy health" value={proxyHealth.text} color={proxyHealth.color} />
        <Stat
          label="Active transport"
          value={stats.activeTransport ? modeLabel(stats.activeTransport) : '—'}
          color={stats.activeTransport === 'tor' ? 'warning' : undefined}
          hint={stats.activeTransport === 'tor' ? '(safety net — WARP mining in background)' : undefined}
        />
        <Stat
          label="Tools"
          value={`WARP CLI: ${stats.warpCliFound ? 'found' : 'missing'} · Tor control: ${stats.torControlAddress}`}
        />
        <Stat
          label="Uptime"
          value={formatDuration(Math.max(0, now - stats.startedAt), { hideTrailingZeros: true })}
        />
        <Stat label="Turbo mode" value={stats.turbo ? 'on' : 'off'} color={stats.turbo ? 'success' : undefined} />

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

function OpenHopConfigTab({ onClose }: { onClose: (message: string) => void }): React.ReactNode {
  const turboOn = useAppState(s => s.openhopTurboMode)
  const setAppState = useSetAppState()
  const [selected, setSelected] = useState<ToggleTarget>('turbo')
  const [resetArmed, setResetArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | undefined>(undefined)

  const torFallbackOn = isOpenHopTorFallbackEnabled()

  const order: ToggleTarget[] = ['turbo', 'torFallback', 'resetCache']

  const applyToggle = useCallback(
    (target: ToggleTarget) => {
      if (target === 'turbo') {
        const want = !turboOn
        setAppState(prev => ({ ...prev, openhopTurboMode: want }))
        saveGlobalConfig(current => ({ ...current, openhopTurboMode: want }))
        setMessage(`OpenHop Turbo Mode ${want ? 'on' : 'off'}.`)
      } else if (target === 'torFallback') {
        const want = !torFallbackOn
        saveGlobalConfig(current => ({ ...current, openhopTorFallback: want }))
        setMessage(
          want
            ? 'Tor fallback on — when WARP rotation gives up, traffic rides Tor while WARP keeps mining.'
            : 'Tor fallback off.',
        )
      }
    },
    [setAppState, torFallbackOn, turboOn],
  )

  useInput((input, key, event) => {
    if (key.downArrow || input === 'j') {
      event.stopImmediatePropagation()
      const index = order.indexOf(selected)
      setSelected(order[(index + 1) % order.length] as ToggleTarget)
      setResetArmed(false)
      return
    }
    if (key.upArrow || input === 'k') {
      event.stopImmediatePropagation()
      const index = order.indexOf(selected)
      setSelected(order[(index - 1 + order.length) % order.length] as ToggleTarget)
      setResetArmed(false)
      return
    }
    if (input === ' ' || key.return) {
      event.stopImmediatePropagation()
      if (selected === 'resetCache') {
        if (!resetArmed) {
          setResetArmed(true)
          setMessage('Press Enter again to reset the OpenHop cache (burned ledger, pool, stats).')
          return
        }
        if (busy) return
        setBusy(true)
        setMessage('Resetting OpenHop cache…')
        void resetOpenHopCache()
          .then(removed => {
            setMessage(
              removed.length > 0
                ? `Cache reset. Removed: ${removed.join(', ')}.`
                : 'Cache reset. Broker state cleared.',
            )
          })
          .catch(() => setMessage('Cache reset failed (see Logs tab).'))
          .finally(() => {
            setBusy(false)
            setResetArmed(false)
          })
        return
      }
      applyToggle(selected)
    }
  })

  return (
    <Box flexDirection="column">
      <ToggleRow
        label="OpenHop Turbo Mode"
        value={turboOn}
        selected={selected === 'turbo'}
        hint="unlimited rotation on free-limit"
      />
      <ToggleRow
        label="Tor Fallback"
        value={torFallbackOn}
        selected={selected === 'torFallback'}
        hint="Tor safety net while WARP mines"
      />
      <Text wrap="truncate-end">
        <Text color={selected === 'resetCache' ? 'claude' : undefined} dimColor={selected !== 'resetCache'}>
          {selected === 'resetCache' ? '▸ ' : '  '}
        </Text>
        <Text dimColor>{'Reset Cache:'.padEnd(LABEL_WIDTH - 2)}</Text>
        <Text color={resetArmed ? 'warning' : undefined} dimColor={!resetArmed}>
          {busy ? 'resetting…' : resetArmed ? 'press Enter to confirm' : 'clear ledger/pool/stats'}
        </Text>
      </Text>
      <Spacer />
      <Text dimColor>Tor fallback requires a Tor control port (VAPECODE_OPENHOP_TOR_CONTROL).</Text>
      <Text dimColor>Reset clears the shared broker ledger and local openhop_*.json files (broker registry kept).</Text>
      {message ? (
        <Box marginTop={1}>
          <Text color="claude">{message}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text dimColor>↑/↓ select · Space/Enter toggle · Esc close</Text>
      </Box>
      <span hidden>{onClose ? '' : ''}</span>
    </Box>
  )
}

function OpenHopLogsTab(): React.ReactNode {
  const [logText, setLogText] = useState<string>(() => readOpenHopLogTail())
  const scrollRef = useRef<ScrollBoxHandle>(null)
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())

  const refresh = useCallback(() => setLogText(readOpenHopLogTail()), [])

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

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const contentWidth = Math.max(30, Math.min(columns - 6, 84))
  const maxContentHeight = Math.max(5, rows - CHROME_ROWS)
  const lines = logText.length > 0 ? logText.split('\n').filter(Boolean) : []

  return (
    <Box flexDirection="column" width={contentWidth} maxHeight={maxContentHeight} flexShrink={0}>
      <Text dimColor>
        ~/.vapecode/openhop.log (newest last) · {lines.length} lines · {UP_ARROW}/{DOWN_ARROW} to scroll · r to refresh
      </Text>
      <Spacer />
      <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
        {lines.length === 0 ? (
          <Text dimColor>No log entries yet.</Text>
        ) : (
          lines.map((line, index) => (
            <Text key={`${index}-${line.slice(0, 24)}`} wrap="truncate-end" dimColor>
              {line}
            </Text>
          ))
        )}
      </ScrollBox>
    </Box>
  )
}

type Props = {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
}

function OpenHopPanel({ onDone, context }: Props): React.ReactNode {
  void context
  const doneRef = useRef(false)
  const close = useCallback(
    (message: string) => {
      if (doneRef.current) return
      doneRef.current = true
      onDone(message, { display: 'system' })
    },
    [onDone],
  )

  const exitState = useExitOnCtrlCDWithKeybindings(() => close('OpenHop panel closed'))
  useKeybinding('confirm:no', () => close('OpenHop panel closed'), { context: 'Confirmation' })
  useInput((input, key) => {
    if (input === 'q' && !key.ctrl && !key.meta) {
      close('OpenHop panel closed')
    }
  })

  return (
    <Pane color="claude">
      <Tabs color="claude" defaultTab="Stats">
        <Tab title="Stats">
          <OpenHopStatsTab />
        </Tab>
        <Tab title="Config">
          <OpenHopConfigTab onClose={close} />
        </Tab>
        <Tab title="Logs">
          <OpenHopLogsTab />
        </Tab>
      </Tabs>
      {exitState.pending ? (
        <Box marginTop={1}>
          <Text>Press {exitState.keyName ?? 'Ctrl-C'} again to exit</Text>
        </Box>
      ) : (
        <Box paddingLeft={2} marginTop={1}>
          <Text dimColor>←/→ tabs · {UP_ARROW}/{DOWN_ARROW} to scroll · r to refresh · Esc to cancel</Text>
        </Box>
      )}
    </Pane>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args?: string,
): Promise<React.ReactNode> {
  const tokens = (args ?? '').trim().split(/\s+/).filter(Boolean)
  if (tokens.includes('--json')) {
    onDone(JSON.stringify(getOpenHopStats(), null, 2))
    return null
  }
  return <OpenHopPanel onDone={onDone} context={context} />
}
