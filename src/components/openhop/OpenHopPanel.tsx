import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { DOWN_ARROW, UP_ARROW } from '../../constants/figures.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { Byline } from '../../components/design-system/Byline.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { Pane } from '../../components/design-system/Pane.js'
import { Tab, Tabs } from '../../components/design-system/Tabs.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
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
import { isSharedBurnEnabled } from '../../services/openhop/sharedBurn.js'
import { pacingEnabled } from '../../services/openhop/telemetry.js'
import { isWarpKeeperEnabled } from '../../services/openhop/warpKeeper.js'
import { isCleanEndpointEnabled } from '../../services/openhop/cleanEndpoint.js'
import {
  getWireguardSnapshot,
  listWireguardProfiles,
  selectedWireguardProfile,
} from '../../services/openhop/wireguard.js'
import { getEdgePinSnapshot, isEdgePinEnabled } from '../../services/openhop/edgePin.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/settings/config.js'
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
// Rows the Pane/Tabs/footer/transcript chrome occupy above and below the
// tab body; the window height is what remains for the scrollable content.
// The panel overlays the REPL (not fullscreen), so ScrollBox — which needs
// a constrained-height root — never gets a real viewport here; windowing
// with React state (like Settings/Config) is the reliable pattern.
const CHROME_ROWS = 10

function clampScrollOffset(offset: number, total: number, visible: number): number {
  return Math.min(Math.max(0, offset), Math.max(0, total - visible))
}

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
  if (mode === 'vpn') return 'VPN'
  if (mode === 'custom') return 'Custom proxy'
  if (mode === 'wireguard') return 'WireGuard'
  return 'Off'
}

/**
 * One-line human status answering "am I connected, and is it healthy?" —
 * the first thing a regular user reads. Technical detail lives below.
 */
function humanStatus(stats: OpenHopStats): { text: string; color: keyof Theme } {
  if (!stats.enabled) {
    return { text: 'OpenHop off: requests go direct (free-limit rotation disabled)', color: 'warning' }
  }
  if (!stats.gatewayUrl) {
    return { text: 'Starting the local gateway…', color: 'suggestion' }
  }
  if (stats.proxyAvailable === false) {
    return { text: 'Proxy unreachable, falling back to direct connection', color: 'warning' }
  }
  if (stats.activeTransport === 'tor') {
    return { text: 'Connected via Tor. WARP quota used up, still working in the background', color: 'warning' }
  }
  if (stats.rotationMode === 'tor') {
    return { text: 'Connected via Tor', color: 'success' }
  }
  if (stats.rotationMode === 'vpn') {
    return { text: `Connected via VPN (${stats.proxyAddress ?? 'adapter'})`, color: 'success' }
  }
  if (stats.rotationMode === 'custom') {
    return { text: `Connected via custom proxy (${stats.proxyAddress ?? 'proxy'})`, color: 'success' }
  }
  if (stats.rotationMode === 'wireguard') {
    const wireguard = getWireguardSnapshot()
    return {
      text: wireguard.profile
        ? `Connected via WireGuard (${wireguard.profile})`
        : 'WireGuard mode: no profile selected',
      color: wireguard.profile ? 'success' : 'warning',
    }
  }
  if (stats.lastGiveupReason) {
    return { text: 'All routes hit the free limit. Try again shortly', color: 'error' }
  }
  return { text: 'Connected via WARP (healthy)', color: 'success' }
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
  const [scrollOffset, setScrollOffset] = useState(0)
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())

  const refresh = useCallback(() => {
    const next = getOpenHopStats()
    setStats(prev =>
      JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
    )
    setNow(Date.now())
  }, [])

  // Header (status + pressure) is 6 rows; reserve 2 more for the scroll
  // hints when the list overflows. Recomputed on render so the ↑/↓
  // handlers close over the latest values via functional setState.
  const maxContentHeight = Math.max(5, rows - CHROME_ROWS)
  const statsRowCount = stats.lastRotationError ? 21 : 20
  const statsVisibleRows = Math.max(
    3,
    Math.min(statsRowCount, maxContentHeight - 6 - (statsRowCount > maxContentHeight - 6 ? 2 : 0)),
  )

  useInput((input, key, event) => {
    if (key.upArrow) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o - SCROLL_LINES, statsRowCount, statsVisibleRows))
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o + SCROLL_LINES, statsRowCount, statsVisibleRows))
      return
    }
    if (key.pageUp) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o - statsVisibleRows, statsRowCount, statsVisibleRows))
      return
    }
    if (key.pageDown) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o + statsVisibleRows, statsRowCount, statsVisibleRows))
      return
    }
    if (key.home) {
      event.stopImmediatePropagation()
      setScrollOffset(0)
      return
    }
    if (key.end) {
      event.stopImmediatePropagation()
      setScrollOffset(clampScrollOffset(statsRowCount, statsRowCount, statsVisibleRows))
      return
    }
    if (input === 'r' && !key.ctrl && !key.meta) refresh()
  })

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const contentWidth = Math.max(10, Math.min(columns - 6, 84))
  const pressure = getOpenHopPressure()
  const status = humanStatus(stats)

  const proxyLine = !stats.enabled
    ? 'Direct connection (OpenHop off)'
    : stats.proxyAddress
      ? `${stats.proxyAddress} (${modeLabel(stats.rotationMode)})`
      : 'Direct connection (no proxy configured)'

  const statsRows: React.ReactNode[] = [
    <Stat key="connection" label="Connection" value={proxyLine} />,
    <Stat
      key="proxy"
      label="Proxy"
      value={
        stats.proxyAvailable === undefined
          ? 'not checked yet'
          : stats.proxyAvailable
            ? 'reachable'
            : 'unreachable (direct fallback)'
      }
      color={stats.proxyAvailable ? 'success' : stats.proxyAvailable === false ? 'warning' : undefined}
    />,
    <Stat key="warp" label="WARP" value={stats.warpCliFound ? 'installed' : 'not found'} color={stats.warpCliFound ? undefined : 'warning'} />,
    <Stat
      key="warpKeeper"
      label="WARP keeper"
      value={
        !stats.warpKeeperEnabled
          ? 'off'
          : [
              stats.warpKeeperConnected === undefined
                ? 'idle'
                : stats.warpKeeperConnected
                  ? 'connected'
                  : 'not connected',
              stats.warpKeeperLastCheckAt
                ? `checked ${formatAge(stats.warpKeeperLastCheckAt, now)}`
                : '',
              stats.warpKeeperRepairs > 0 ? `${stats.warpKeeperRepairs} repair${stats.warpKeeperRepairs === 1 ? '' : 's'}` : '',
            ]
              .filter(Boolean)
              .join(' · ')
      }
      color={stats.warpKeeperConnected === false ? 'warning' : undefined}
    />,
    <Stat
      key="edgePin"
      label="IPv6 edge pin"
      value={
        stats.edgePin
          ? [
              stats.edgePinnedEdge ? `edge ${stats.edgePinnedEdge}` : 'edge auto',
              stats.edgePinLocalAddress ? `local ${stats.edgePinLocalAddress}` : 'no local IPv6',
              stats.edgePinnedConnections > 0 ? `${stats.edgePinnedConnections} pinned connection${stats.edgePinnedConnections === 1 ? '' : 's'}` : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : 'off'
      }
      color={stats.edgePin && !stats.edgePinLocalAddress ? 'warning' : undefined}
    />,
    <Stat
      key="wireguard"
      label="WireGuard"
      value={(() => {
        const wg = getWireguardSnapshot()
        if (wg.profiles === 0) return 'no profiles (put .conf files in ~/.vapecode/wireguard/profiles)'
        return `\${wg.profile ?? 'none selected'} · ${wg.profiles} profile${wg.profiles === 1 ? '' : 's'}${wg.available ? ' · running' : ''}`
      })()}
    />,
    <Stat
      key="cleanEndpoint"
      label="Clean endpoint"
      value={
        !stats.cleanEndpointEnabled
          ? 'off'
          : stats.cleanEndpoint
            ? `${stats.cleanEndpoint}${stats.cleanEndpointLatencyMs ? ` (${stats.cleanEndpointLatencyMs} ms)` : ''}${stats.cleanEndpointHeals > 0 ? ` · ${stats.cleanEndpointHeals} switch${stats.cleanEndpointHeals === 1 ? '' : 'es'}` : ''}`
            : 'auto when WARP repair fails'
      }
    />,
    <Stat
      key="torControl"
      label="Tor control"
      value={stats.torControlAddress || 'not configured'}
    />,
    <Stat
      key="turbo"
      label="Turbo mode"
      value={stats.turbo ? 'on (auto-retry past limits)' : 'off (bounded retries)'}
      color={stats.turbo ? 'success' : undefined}
    />,
    <Stat
      key="pacing"
      label="Pacing"
      value={
        stats.pacing
          ? `on (${stats.pacingWaits} wait${stats.pacingWaits === 1 ? '' : 's'}, ${Math.round(stats.pacingWaitedMs / 1000)}s total)`
          : 'off'
      }
    />,
    <Stat
      key="sharedBurn"
      label="Shared burn list"
      value={
        stats.sharedBurnEnabled
          ? `${stats.sharedListedBlocks} used up by other users today`
          : 'off'
      }
      color={stats.sharedBurnEnabled ? undefined : 'warning'}
    />,
    <Stat
      key="torFilter"
      label="Tor exit filter"
      value={
        stats.torRelaysChecked > 0
          ? `${stats.torSharedExcluded} excluded of ${stats.torRelaysChecked} relays`
          : stats.sharedBurnEnabled
            ? 'no managed Tor relay list yet'
            : 'off'
      }
    />,
    <Spacer key="spacer1" />,
    <Stat key="requests" label="Requests" value={String(stats.fetchRequests)} />,
    <Stat
      key="recovered"
      label="Recovered by retry"
      value={String(stats.retries)}
      hint={stats.freeLimitHits > 0 ? `(${stats.freeLimitHits} hit the free limit first)` : undefined}
    />,
    <Stat
      key="routeChanges"
      label="Route changes"
      value={`${stats.rotationsSucceeded} ok · ${stats.rotationsFailed} failed`}
      color={stats.rotationsFailed > 0 ? 'warning' : undefined}
    />,
    <Stat key="lastRoute" label="Last route change" value={formatAge(stats.lastRotationAt, now)} />,
    <Stat key="lastRequest" label="Last request" value={formatAge(stats.lastRequestAt, now)} />,
    ...(stats.lastRotationError
      ? [<Stat key="lastProblem" label="Last problem" value={stats.lastRotationError} color="error" />]
      : []),
    <Spacer key="spacer2" />,
    <Text key="details" dimColor>
      Details: {stats.gatewayRequests} gateway hits · {formatFileSize(stats.bytesUp)} up ·{' '}
      {formatFileSize(stats.bytesDown)} down · gateway up {formatDuration(Math.max(0, now - stats.startedAt), { hideTrailingZeros: true })}
    </Text>,
  ]
  const clampedOffset = clampScrollOffset(scrollOffset, statsRows.length, statsVisibleRows)
  const visibleStats = statsRows.slice(clampedOffset, clampedOffset + statsVisibleRows)
  const statsAbove = clampedOffset
  const statsBelow = statsRows.length - clampedOffset - visibleStats.length

  return (
    <Box flexDirection="column" width={contentWidth}>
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

      <Box flexDirection="column">
        {statsAbove > 0 ? (
          <Text dimColor>
            {UP_ARROW} {statsAbove} more above
          </Text>
        ) : null}
        {visibleStats}
        {statsBelow > 0 ? (
          <Text dimColor>
            {DOWN_ARROW} {statsBelow} more below
          </Text>
        ) : null}
      </Box>
    </Box>
  )
}

type ToggleTarget =
  | 'turbo'
  | 'torFallback'
  | 'sharedBurn'
  | 'pacing'
  | 'warpKeeper'
  | 'cleanEndpoint'
  | 'egressMode'
  | 'wgProfile'
  | 'edgePin'
  | 'resetCache'
const TOGGLE_ORDER: ToggleTarget[] = [
  'turbo',
  'torFallback',
  'sharedBurn',
  'pacing',
  'warpKeeper',
  'cleanEndpoint',
  'egressMode',
  'wgProfile',
  'edgePin',
  'resetCache',
]
const EGRESS_MODE_CYCLE = ['auto', 'warp', 'tor', 'vpn', 'custom', 'wireguard'] as const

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
      <Text
        bold={selected}
        color={selected ? 'claude' : undefined}
        dimColor={!selected}
      >
        {(label + ':').padEnd(LABEL_WIDTH - 2)}
      </Text>
      <Text
        color={disabled ? undefined : value ? 'success' : undefined}
        dimColor={disabled || (!value && !selected)}
      >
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
  const [scrollOffset, setScrollOffset] = useState(0)
  const [resetArmed, setResetArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<
    { text: string; color: keyof Theme } | undefined
  >(undefined)
  const { rows } = useModalOrTerminalSize(useTerminalSize())
  // Same chrome reservation as Stats/Logs; footer notes + message sit
  // below the window so selection stays visible on short terminals.
  const configVisibleRows = Math.max(3, Math.min(TOGGLE_ORDER.length, rows - CHROME_ROWS - 5))

  const torFallbackOn = isOpenHopTorFallbackEnabled()
  const sharedBurnOn = isSharedBurnEnabled()
  const pacingOn = pacingEnabled()
  const warpKeeperOn = isWarpKeeperEnabled()
  const cleanEndpointOn = isCleanEndpointEnabled()
  const edgePinOn = isEdgePinEnabled()
  const stats = getOpenHopStats()
  const edgePin = getEdgePinSnapshot()
  const torAvailable = Boolean(stats.torControlAddress)
  let egressModeSetting = 'auto'
  try {
    egressModeSetting = getGlobalConfig().openhopEgressMode ?? 'auto'
  } catch {
    egressModeSetting = 'auto'
  }

  const applyToggle = useCallback(
    (target: ToggleTarget) => {
      if (target === 'turbo') {
        const want = !turboOn
        setAppState(prev => ({ ...prev, openhopTurboMode: want }))
        saveGlobalConfig(current => ({ ...current, openhopTurboMode: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'Turbo on: when a free limit hits, OpenHop keeps trying new routes until it works.'
            : 'Turbo off: OpenHop gives up after a few tries and shows the limit error.',
        })
      } else if (target === 'torFallback') {
        if (!torAvailable) {
          setMessage({
            color: 'warning',
            text: 'Tor is not configured on this machine, so this cannot be turned on yet.',
          })
          return
        }
        const want = !torFallbackOn
        saveGlobalConfig(current => ({ ...current, openhopTorFallback: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'Tor fallback on: if WARP runs out, requests continue over Tor while WARP recovers.'
            : 'Tor fallback off.',
        })
      } else if (target === 'sharedBurn') {
        const want = !sharedBurnOn
        saveGlobalConfig(current => ({ ...current, openhopSharedBurn: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'Shared burn list on: used-up addresses are shared with other users and theirs are skipped.'
            : 'Shared burn list off: used-up addresses stay on this machine only.',
        })
      } else if (target === 'pacing') {
        const want = !pacingOn
        saveGlobalConfig(current => ({ ...current, openhopPacing: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'Pacing on: a fresh address waits a little between requests so it lasts longer.'
            : 'Pacing off: requests are sent without waiting.',
        })
      } else if (target === 'warpKeeper') {
        const want = !warpKeeperOn
        saveGlobalConfig(current => ({ ...current, openhopWarpKeeper: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'WARP keeper on: WARP is checked while requests run and reconnected if it drops.'
            : 'WARP keeper off: WARP is only touched when a rotation needs it.',
        })
      } else if (target === 'cleanEndpoint') {
        const want = !cleanEndpointOn
        saveGlobalConfig(current => ({ ...current, openhopCleanEndpoint: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'Clean endpoint on: if WARP repair fails, the fastest reachable Cloudflare entry point is used.'
            : 'Clean endpoint off: WARP keeps its normal entry point.',
        })
      } else if (target === 'egressMode') {
        const index = EGRESS_MODE_CYCLE.indexOf(
          egressModeSetting as (typeof EGRESS_MODE_CYCLE)[number],
        )
        const next = EGRESS_MODE_CYCLE[(index + 1) % EGRESS_MODE_CYCLE.length]
        saveGlobalConfig(current => ({ ...current, openhopEgressMode: next }))
        setMessage({
          color: 'suggestion',
          text:
            next === 'vpn'
              ? 'Egress mode vpn: traffic binds to your VPN adapter; connect the VPN (or set openhopVpnAddress).'
              : next === 'custom'
                ? 'Egress mode custom: set openhopCustomProxy or VAPECODE_OPENHOP_CUSTOM_PROXY to your SOCKS proxy list.'
                : next === 'wireguard'
                  ? 'Egress mode wireguard: put .conf files in ~/.vapecode/wireguard/profiles and install wireproxy.'
                  : `Egress mode: ${next}.`,
        })
      } else if (target === 'edgePin') {
        const want = !edgePinOn
        saveGlobalConfig(current => ({ ...current, openhopEdgePin: want }))
        setMessage({
          color: 'suggestion',
          text: want
            ? 'IPv6 edge pin on: OpenCode hosts connect to a pinned Cloudflare edge IPv6 from your local IPv6 address.'
            : 'IPv6 edge pin off: OpenCode hosts use the normal egress route.',
        })
      } else if (target === 'wgProfile') {
        const profiles = listWireguardProfiles()
        if (profiles.length === 0) {
          setMessage({
            color: 'warning',
            text: 'No WireGuard profiles found. Put .conf files in ~/.vapecode/wireguard/profiles.',
          })
          return
        }
        const currentName = selectedWireguardProfile()?.name
        const index = profiles.findIndex(profile => profile.name === currentName)
        const next = profiles[(index + 1) % profiles.length]
        saveGlobalConfig(current => ({ ...current, openhopWireguardProfile: next.name }))
        setMessage({
          color: 'suggestion',
          text: `WireGuard profile: ${next.name}.`,
        })
      }
    },
    [
      cleanEndpointOn,
      edgePinOn,
      egressModeSetting,
      pacingOn,
      setAppState,
      sharedBurnOn,
      torAvailable,
      torFallbackOn,
      turboOn,
      warpKeeperOn,
    ],
  )

  useInput((input, key, event) => {
    if (key.downArrow || input === 'j') {
      event.stopImmediatePropagation()
      const index = TOGGLE_ORDER.indexOf(selected)
      setSelected(TOGGLE_ORDER[(index + 1) % TOGGLE_ORDER.length] as ToggleTarget)
      setScrollOffset(o => {
        const nextIndex = (index + 1) % TOGGLE_ORDER.length
        if (nextIndex === 0) return 0
        const next = clampScrollOffset(nextIndex - configVisibleRows + 1, TOGGLE_ORDER.length, configVisibleRows)
        return Math.max(o, next)
      })
      setResetArmed(false)
      return
    }
    if (key.upArrow || input === 'k') {
      event.stopImmediatePropagation()
      const index = TOGGLE_ORDER.indexOf(selected)
      setSelected(TOGGLE_ORDER[(index - 1 + TOGGLE_ORDER.length) % TOGGLE_ORDER.length] as ToggleTarget)
      setScrollOffset(o => {
        const nextIndex = (index - 1 + TOGGLE_ORDER.length) % TOGGLE_ORDER.length
        if (nextIndex === TOGGLE_ORDER.length - 1) return clampScrollOffset(TOGGLE_ORDER.length, TOGGLE_ORDER.length, configVisibleRows)
        return Math.min(o, nextIndex)
      })
      setResetArmed(false)
      return
    }
    if (input === ' ' || key.return) {
      event.stopImmediatePropagation()
      if (selected === 'resetCache') {
        if (!resetArmed) {
          setResetArmed(true)
          setMessage({
            color: 'warning',
            text: 'This forgets every route that already hit the free limit. They will be tried again and may fail again. Press Enter to confirm.',
          })
          return
        }
        if (busy) return
        setBusy(true)
        setMessage({ color: 'suggestion', text: 'Resetting…' })
        void resetOpenHopCache()
          .then(() => {
            setMessage({
              color: 'success',
              text: 'Done. OpenHop will treat every route as fresh again.',
            })
          })
          .catch(() =>
            setMessage({
              color: 'error',
              text: 'Reset failed. Details are in the Logs tab.',
            }),
          )
          .finally(() => {
            setBusy(false)
            setResetArmed(false)
          })
        return
      }
      applyToggle(selected)
    }
  })

  // Toggles are 1 row each; notes + message render below the window so
  // the selected row stays on screen on short terminals.
  const toggleRows: React.ReactNode[] = [
    <ToggleRow
      key="turbo"
      label="Turbo Mode"
      value={turboOn}
      selected={selected === 'turbo'}
      hint="keep retrying past free limits"
    />,
    <ToggleRow
      key="torFallback"
      label="Tor Fallback"
      value={torFallbackOn}
      selected={selected === 'torFallback'}
      disabled={!torAvailable}
      hint={
        torAvailable
          ? 'backup route while WARP recovers'
          : 'Tor control not found'
      }
    />,
    <ToggleRow
      key="sharedBurn"
      label="Shared Burn List"
      value={sharedBurnOn}
      selected={selected === 'sharedBurn'}
      hint="share/skip used-up exits across users"
    />,
    <ToggleRow
      key="pacing"
      label="Pacing"
      value={pacingOn}
      selected={selected === 'pacing'}
      hint="space requests on a fresh address"
    />,
    <ToggleRow
      key="warpKeeper"
      label="WARP Keeper"
      value={warpKeeperOn}
      selected={selected === 'warpKeeper'}
      hint="check and reconnect WARP while traffic runs"
    />,
    <ToggleRow
      key="cleanEndpoint"
      label="Clean WARP Endpoint"
      value={cleanEndpointOn}
      selected={selected === 'cleanEndpoint'}
      hint="alternate entry point when WARP is blocked"
    />,
    <ToggleRow
      key="edgePin"
      label="IPv6 Edge Pin"
      value={edgePinOn}
      selected={selected === 'edgePin'}
      disabled={!edgePin.localAddress && !edgePin.enabled}
      hint={
        edgePin.localAddress
          ? `pin OpenCode hosts to ${edgePin.localAddress}`
          : 'no local IPv6 address found (set VAPECODE_OPENHOP_PIN_LOCAL)'
      }
    />,
    <Text key="egressMode" wrap="truncate-end">
      <Text color={selected === 'egressMode' ? 'claude' : undefined} dimColor={selected !== 'egressMode'}>
        {selected === 'egressMode' ? '▸ ' : '  '}
      </Text>
      <Text
        bold={selected === 'egressMode'}
        color={selected === 'egressMode' ? 'claude' : undefined}
        dimColor={selected !== 'egressMode'}
      >
        {'Egress mode:'.padEnd(LABEL_WIDTH - 2)}
      </Text>
      <Text dimColor={selected !== 'egressMode'}>
        {`${egressModeSetting} (now ${modeLabel(stats.rotationMode)}) · space to cycle`}
      </Text>
    </Text>,
    <Text key="wgProfile" wrap="truncate-end">
      <Text color={selected === 'wgProfile' ? 'claude' : undefined} dimColor={selected !== 'wgProfile'}>
        {selected === 'wgProfile' ? '▸ ' : '  '}
      </Text>
      <Text
        bold={selected === 'wgProfile'}
        color={selected === 'wgProfile' ? 'claude' : undefined}
        dimColor={selected !== 'wgProfile'}
      >
        {'WireGuard profile:'.padEnd(LABEL_WIDTH - 2)}
      </Text>
      <Text dimColor={selected !== 'wgProfile'}>
        {(() => {
          const profiles = listWireguardProfiles()
          if (profiles.length === 0) return 'no profiles · space to check'
          return `\${selectedWireguardProfile()?.name ?? 'auto'} (${profiles.length}) · space to cycle`
        })()}
      </Text>
    </Text>,
    <Text key="resetCache" wrap="truncate-end">
      <Text color={selected === 'resetCache' ? 'claude' : undefined} dimColor={selected !== 'resetCache'}>
        {selected === 'resetCache' ? '▸ ' : '  '}
      </Text>
      <Text
        bold={selected === 'resetCache'}
        color={selected === 'resetCache' ? 'claude' : undefined}
        dimColor={selected !== 'resetCache'}
      >
        {'Reset Cache:'.padEnd(LABEL_WIDTH - 2)}
      </Text>
      <Text
        color={resetArmed ? 'warning' : undefined}
        dimColor={!resetArmed && selected !== 'resetCache'}
      >
        {busy ? 'resetting…' : resetArmed ? 'press Enter to confirm' : 'forget exhausted routes'}
      </Text>
    </Text>,
  ]
  const clampedOffset = clampScrollOffset(scrollOffset, toggleRows.length, configVisibleRows)
  const visibleToggles = toggleRows.slice(clampedOffset, clampedOffset + configVisibleRows)
  const configAbove = clampedOffset
  const configBelow = toggleRows.length - clampedOffset - visibleToggles.length

  return (
    <Box flexDirection="column">
      {configAbove > 0 ? (
        <Text dimColor>
          {UP_ARROW} {configAbove} more above
        </Text>
      ) : null}
      {visibleToggles}
      {configBelow > 0 ? (
        <Text dimColor>
          {DOWN_ARROW} {configBelow} more below
        </Text>
      ) : null}
      <Spacer />
      <Text dimColor>Tor fallback needs a running Tor client with its control port configured.</Text>
      <Text dimColor>VPN mode binds to the VPN adapter; custom mode uses openhopCustomProxy/VAPECODE_OPENHOP_CUSTOM_PROXY.</Text>
      <Text dimColor>Reset affects all running Vapecode sessions, not just this one.</Text>
      {message ? (
        <Box marginTop={1}>
          <Text color={message.color}>{message.text}</Text>
        </Box>
      ) : null}
    </Box>
  )
}


function OpenHopLogsTab(): React.ReactNode {
  const [logText, setLogText] = useState<string>(() => readOpenHopLogTail())
  const [scrollOffset, setScrollOffset] = useState(0)
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())

  const refresh = useCallback(() => {
    const next = readOpenHopLogTail()
    setLogText(prev => (prev === next ? prev : next))
  }, [])

  // 2 header rows + spacer; reserve 2 more for scroll hints when overflowing.
  const maxContentHeight = Math.max(5, rows - CHROME_ROWS)
  const logLineCount = logText.length > 0 ? logText.split('\n').filter(Boolean).length : 0
  const logsVisibleRows = Math.max(
    3,
    Math.min(logLineCount, maxContentHeight - 3 - (logLineCount > maxContentHeight - 3 ? 2 : 0)),
  )

  useInput((input, key, event) => {
    if (key.upArrow) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o - SCROLL_LINES, logLineCount, logsVisibleRows))
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o + SCROLL_LINES, logLineCount, logsVisibleRows))
      return
    }
    if (key.pageUp) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o - logsVisibleRows, logLineCount, logsVisibleRows))
      return
    }
    if (key.pageDown) {
      event.stopImmediatePropagation()
      setScrollOffset(o => clampScrollOffset(o + logsVisibleRows, logLineCount, logsVisibleRows))
      return
    }
    if (key.home) {
      event.stopImmediatePropagation()
      setScrollOffset(0)
      return
    }
    if (key.end) {
      event.stopImmediatePropagation()
      setScrollOffset(clampScrollOffset(logLineCount, logLineCount, logsVisibleRows))
      return
    }
    if (input === 'r' && !key.ctrl && !key.meta) refresh()
  })

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const contentWidth = Math.max(10, Math.min(columns - 6, 84))
  const rawLines = logText.length > 0 ? logText.split('\n').filter(Boolean) : []
  // Newest first, like Recent Activity used to render in Stats.
  const lines = [...rawLines].reverse()

  const clampedOffset = clampScrollOffset(scrollOffset, lines.length, logsVisibleRows)
  const visibleLines = lines.slice(clampedOffset, clampedOffset + logsVisibleRows)
  const logsAbove = clampedOffset
  const logsBelow = lines.length - clampedOffset - visibleLines.length

  return (
    <Box flexDirection="column" width={contentWidth}>
      <Text dimColor>
        openhop.log (newest first) · {lines.length} lines · {UP_ARROW}/{DOWN_ARROW} to scroll · r to refresh
      </Text>
      <Text dimColor>
        <KindDot kind="limit" /> limit · <KindDot kind="rotation" /> rotation ·{' '}
        <KindDot kind="error" /> error · <KindDot kind="gateway" /> gateway
      </Text>
      <Spacer />
      <Box flexDirection="column">
        {logsAbove > 0 ? (
          <Text dimColor>
            {UP_ARROW} {logsAbove} more above
          </Text>
        ) : null}
        {lines.length === 0 ? (
          <Text dimColor>No log entries yet.</Text>
        ) : (
          visibleLines.map((line, visibleIndex) => {
            const index = clampedOffset + visibleIndex
            // File format: [<ISO timestamp>] <kind padded> <message>
            const match = /^\[([^\]]+)\]\s+(\S+)\s+(.*)$/.exec(line)
            const at = match ? Date.parse(match[1] as string) : NaN
            const kind = match ? (match[2] as OpenHopEvent['kind']) : 'gateway'
            const message = match ? (match[3] as string) : line
            const timeText = Number.isFinite(at) ? formatTime(at) : '--:--:--'
            return (
              <Box key={`${index}-${line.slice(0, 24)}`} flexDirection="row">
                <Text dimColor>{timeText.padEnd(9)}</Text>
                <KindDot kind={kind} />
                <Text wrap="truncate-end">{` ${message}`}</Text>
              </Box>
            )
          })
        )}
        {logsBelow > 0 ? (
          <Text dimColor>
            {DOWN_ARROW} {logsBelow} more below
          </Text>
        ) : null}
      </Box>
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
  useInput((input, key) => {
    if (input === 'q' && !key.ctrl && !key.meta) {
      close('OpenHop panel closed')
    }
  })

  return (
    <Pane color="claude">
      <Tabs
        title="OpenHop"
        color="claude"
        selectedTab={selectedTab}
        onTabChange={setSelectedTab}
        defaultTab="Stats"
      >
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
            <Byline>
              <KeyboardShortcutHint shortcut="←/→" action="tabs" />
              {selectedTab === 'Config' ? (
                <>
                  <KeyboardShortcutHint shortcut="↑/↓" action="choose" />
                  <KeyboardShortcutHint shortcut="Space/Enter" action="toggle" />
                </>
              ) : (
                <>
                  <KeyboardShortcutHint shortcut="↑/↓" action="scroll" />
                  <KeyboardShortcutHint shortcut="r" action="refresh" />
                </>
              )}
              <KeyboardShortcutHint shortcut="q" action="close" />
              <KeyboardShortcutHint shortcut="Esc" action="close" />
            </Byline>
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
