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

/**
 * One-line human status answering "am I connected, and is it healthy?" —
 * the first thing a regular user reads. Technical detail lives below.
 */
function humanStatus(stats: OpenHopStats): { text: string; color: keyof Theme } {
  if (!stats.enabled) {
    return { text: 'OpenHop off — requests go direct (free-limit rotation disabled)', color: 'warning' }
  }
  if (!stats.gatewayUrl) {
    return { text: 'Starting the local gateway…', color: 'subtle' }
  }
  if (stats.proxyAvailable === false) {
    return { text: 'Proxy unreachable — falling back to direct connection', color: 'warning' }
  }
  if (stats.activeTransport === 'tor') {
    return { text: 'Connected via Tor — WARP quota used up, still working in the background', color: 'warning' }
  }
  if (stats.rotationMode === 'tor') {
    return { text: 'Connected via Tor', color: 'success' }
  }
  if (stats.lastGiveupReason) {
    return { text: 'All routes hit the free limit — try again shortly', color: 'error' }
  }
  return { text: 'Connected via WARP — healthy', color: 'success' }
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
  const status = humanStatus(stats)

  const proxyLine = !stats.enabled
    ? 'Direct connection (OpenHop off)'
    : stats.proxyAddress
      ? `${stats.proxyAddress} (${modeLabel(stats.rotationMode)})`
      : 'Direct connection (no proxy configured)'

  return (
    <Box flexDirection="column" width={contentWidth} maxHeight={maxContentHeight} flexShrink={0}>
      <Text color={status.color} bold>
        {status.text}
      </Text>

      <Spacer />

      <Box flexDirection="row">
        <ClawdPressure successRate={pressure.total === 0 ? 0 : pressure.successRate} />
        <Box flexDirection="column" marginLeft={2} justifyContent="center">
          <Text>
            <Text color="claude" bold>
              {pressure.total === 0
                ? 'No requests yet'
                : `${pressure.successes}/${pressure.total} · ${Math.round(pressure.successRate * 100)}%`}
            </Text>
            <Text dimColor> completed</Text>
          </Text>
          <Text dimColor italic>
            {pressureQuote(pressure.successRate, pressure.total)}
          </Text>
          <Text dimColor>
            {pressure.total === 0
              ? 'Sends one request to see how it goes.'
              : `${pressure.failures} failed for you (retries included in completed)`}
          </Text>
        </Box>
      </Box>

      <Spacer />

      <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
        <Stat label="Connection" value={proxyLine} />
        <Stat
          label="Proxy"
          value={
            stats.proxyAvailable === undefined
              ? 'not checked yet'
              : stats.proxyAvailable
                ? 'reachable'
                : 'unreachable — direct fallback'
          }
          color={stats.proxyAvailable ? 'success' : stats.proxyAvailable === false ? 'warning' : undefined}
        />
        <Stat label="WARP" value={stats.warpCliFound ? 'installed' : 'not found'} color={stats.warpCliFound ? undefined : 'warning'} />
        <Stat label="Tor control" value={stats.torControlAddress} />
        <Stat
          label="Turbo mode"
          value={stats.turbo ? 'on (auto-retry past limits)' : 'off (bounded retries)'}
          color={stats.turbo ? 'success' : undefined}
        />

        <Spacer />

        <Stat label="Requests" value={String(stats.fetchRequests)} />
        <Stat
          label="Recovered by retry"
          value={String(stats.retries)}
          hint={stats.freeLimitHits > 0 ? `(${stats.freeLimitHits} hit the free limit first)` : undefined}
        />
        <Stat
          label="Route changes"
          value={`${stats.rotationsSucceeded} ok · ${stats.rotationsFailed} failed`}
          color={stats.rotationsFailed > 0 ? 'warning' : undefined}
        />
        <Stat label="Last route change" value={formatAge(stats.lastRotationAt, now)} />
        <Stat label="Last request" value={formatAge(stats.lastRequestAt, now)} />
        {stats.lastRotationError ? (
          <Stat label="Last problem" value={stats.lastRotationError} color="error" />
        ) : null}

        <Spacer />

        <Text dimColor>
          Details: {stats.gatewayRequests} gateway hits · {formatFileSize(stats.bytesUp)} up ·{' '}
          {formatFileSize(stats.bytesDown)} down · gateway up {formatDuration(Math.max(0, now - stats.startedAt), { hideTrailingZeros: true })}
        </Text>
        <Text dimColor>Recent activity moved to the Logs tab.</Text>
      </ScrollBox>
    </Box>
  )
}

type ToggleTarget = 'turbo' | 'torFallback' | 'resetCache'
const TOGGLE_ORDER: ToggleTarget[] = ['turbo', 'torFallback', 'resetCache']

function ToggleRow({
  label,
  value,
  selected,
  disabled,
  hint,
}: {
  label: string
  value: boolean
  selected: boolean
  disabled?: boolean
  hint?: string
}) {
  return (
    <Text wrap="truncate-end">
      <Text color={selected ? 'claude' : undefined} dimColor={!selected}>
        {selected ? '▸ ' : '  '}
      </Text>
      <Text dimColor>{(label + ':').padEnd(LABEL_WIDTH - 2)}</Text>
      <Text color={disabled ? undefined : value ? 'success' : undefined} dimColor={!value || disabled}>
        {disabled ? 'unavailable' : value ? 'on' : 'off'}
      </Text>
      {hint ? <Text dimColor> {hint}</Text> : null}
    </Text>
  )
}

function OpenHopConfigTab(): React.ReactNode {
  const turboOn = useAppState(s => s.openhopTurboMode)
  const setAppState = useSetAppState()
  const [selected, setSelected] = useState<ToggleTarget>('turbo')
  const [resetArmed, setResetArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | undefined>(undefined)

  const torFallbackOn = isOpenHopTorFallbackEnabled()
  const stats = getOpenHopStats()
  const torAvailable = Boolean(stats.torControlAddress) && stats.torControlAddress !== ''

  const applyToggle = useCallback(
    (target: ToggleTarget) => {
      if (target === 'turbo') {
        const want = !turboOn
        setAppState(prev => ({ ...prev, openhopTurboMode: want }))
        saveGlobalConfig(current => ({ ...current, openhopTurboMode: want }))
        setMessage(
          want
            ? 'Turbo on — when a free limit hits, OpenHop keeps trying new routes until it works.'
            : 'Turbo off — OpenHop gives up after a few tries and shows the limit error.',
        )
      } else if (target === 'torFallback') {
        if (!torAvailable) {
          setMessage('Tor is not configured on this machine, so this cannot be turned on yet.')
          return
        }
        const want = !torFallbackOn
        saveGlobalConfig(current => ({ ...current, openhopTorFallback: want }))
        setMessage(
          want
            ? 'Tor fallback on — if WARP runs out, requests continue over Tor while WARP recovers.'
            : 'Tor fallback off.',
        )
      }
    },
    [setAppState, torAvailable, torFallbackOn, turboOn],
  )

  useInput((input, key, event) => {
    if (key.downArrow || input === 'j') {
      event.stopImmediatePropagation()
      const index = TOGGLE_ORDER.indexOf(selected)
      setSelected(TOGGLE_ORDER[(index + 1) % TOGGLE_ORDER.length] as ToggleTarget)
      setResetArmed(false)
      return
    }
    if (key.upArrow || input === 'k') {
      event.stopImmediatePropagation()
      const index = TOGGLE_ORDER.indexOf(selected)
      setSelected(TOGGLE_ORDER[(index - 1 + TOGGLE_ORDER.length) % TOGGLE_ORDER.length] as ToggleTarget)
      setResetArmed(false)
      return
    }
    if (input === ' ' || key.return) {
      event.stopImmediatePropagation()
      if (selected === 'resetCache') {
        if (!resetArmed) {
          setResetArmed(true)
          setMessage('This forgets every route that already hit the free limit — they will be tried again and may fail again. Press Enter to confirm.')
          return
        }
        if (busy) return
        setBusy(true)
        setMessage('Resetting…')
        void resetOpenHopCache()
          .then(() => {
            setMessage('Done — OpenHop will treat every route as fresh again.')
          })
          .catch(() => setMessage('Reset failed — details are in the Logs tab.'))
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
        label="Turbo Mode"
        value={turboOn}
        selected={selected === 'turbo'}
        hint="keep retrying past free limits"
      />
      <ToggleRow
        label="Tor Fallback"
        value={torFallbackOn}
        selected={selected === 'torFallback'}
        disabled={!torAvailable}
        hint={
          torAvailable
            ? 'backup route while WARP recovers'
            : `Tor control not found (${stats.torControlAddress})`
        }
      />
      <Text wrap="truncate-end">
        <Text color={selected === 'resetCache' ? 'claude' : undefined} dimColor={selected !== 'resetCache'}>
          {selected === 'resetCache' ? '▸ ' : '  '}
        </Text>
        <Text dimColor>{'Reset Cache:'.padEnd(LABEL_WIDTH - 2)}</Text>
        <Text color={resetArmed ? 'warning' : undefined} dimColor={!resetArmed}>
          {busy ? 'resetting…' : resetArmed ? 'press Enter to confirm' : 'forget exhausted routes'}
        </Text>
      </Text>
      <Spacer />
      <Text dimColor>Tor fallback needs a running Tor client with its control port configured.</Text>
      <Text dimColor>Reset affects all running Vapecode sessions, not just this one.</Text>
      {message ? (
        <Box marginTop={1}>
          <Text color="claude">{message}</Text>
        </Box>
      ) : null}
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
  const rawLines = logText.length > 0 ? logText.split('\n').filter(Boolean) : []
  // Newest first, like Recent Activity used to render in Stats.
  const lines = [...rawLines].reverse()

  return (
    <Box flexDirection="column" width={contentWidth} maxHeight={maxContentHeight} flexShrink={0}>
      <Text dimColor>
        openhop.log (newest first) · {lines.length} lines · {UP_ARROW}/{DOWN_ARROW} to scroll · r to refresh
      </Text>
      <Spacer />
      <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
        {lines.length === 0 ? (
          <Text dimColor>No log entries yet.</Text>
        ) : (
          lines.map((line, index) => {
            // File format: [<ISO timestamp>] <kind padded> <message>
            const match = /^\[([^\]]+)\]\s+(\S+)\s+(.*)$/.exec(line)
            const at = match ? Date.parse(match[1] as string) : NaN
            const kind = match ? (match[2] as OpenHopEvent['kind']) : 'gateway'
            const message = match ? (match[3] as string) : line
            return (
              <Box key={`${index}-${line.slice(0, 24)}`} flexDirection="row">
                <Text dimColor>{Number.isFinite(at) ? formatTime(at) : ' '.repeat(8)}</Text>
                <KindDot kind={kind} />
                <Text wrap="truncate-end"> {message}</Text>
              </Box>
            )
          })
        )}
      </ScrollBox>
    </Box>
  )
}

type Props = {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
}

export function OpenHopPanel({ onDone, context }: Props): React.ReactNode {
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

  const [selectedTab, setSelectedTab] = useState<string>('Stats')

  const exitState = useExitOnCtrlCDWithKeybindings(() => close('OpenHop panel closed'))
  useKeybinding('confirm:no', () => close('OpenHop panel closed'), { context: 'Confirmation' })
  useInput((input, key, event) => {
    if (input === 'q' && !key.ctrl && !key.meta) {
      close('OpenHop panel closed')
      return
    }
    // Enter also closes outside Config (where Enter toggles/confirms).
    // Esc feels risky to some users; give them an obvious alternative.
    if (key.return && selectedTab !== 'Config') {
      event.stopImmediatePropagation()
      close('OpenHop panel closed')
    }
  })

  return (
    <Pane color="claude">
      <Tabs color="claude" selectedTab={selectedTab} onTabChange={setSelectedTab} defaultTab="Stats">
        <Tab title="Stats">
          <OpenHopStatsTab />
        </Tab>
        <Tab title="Config">
          <OpenHopConfigTab />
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
          <Text dimColor>
            {selectedTab === 'Config'
              ? '←/→ tabs · ↑/↓ choose · Space/Enter toggle · Enter/Esc to close'
              : '←/→ tabs · ↑/↓ scroll · r refresh · Enter/Esc to close'}
          </Text>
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
