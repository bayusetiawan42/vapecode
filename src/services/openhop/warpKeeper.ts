import net from 'node:net'
import { getGlobalConfig } from '../../utils/settings/config.js'
import { parseHostPort } from './tor.js'
import { findWarpCli, getWarpConnectionStatus, repairWarpConnection } from './warp.js'
import { healWarpEndpoint, isCleanEndpointEnabled } from './cleanEndpoint.js'

/**
 * WARP keeper: keep the WARP tunnel alive while OpenHop traffic is flowing.
 *
 * Port of the reference OpenHop warp_keeper's auto-repair duty. Vapecode keeps
 * WARP in isolated proxy mode (the host's normal connection stays untouched),
 * so the keeper does NOT force TUN mode; it checks that WARP reports connected
 * and that the local proxy port answers, and runs the existing repair chain
 * (reconnect, then endpoint reset + key rotation) when either is down.
 *
 * Runs detached from a live fetch, throttled, and never blocks a request.
 */

export interface WarpKeeperSnapshot {
  enabled: boolean
  checkedAt: number
  connected?: boolean
  proxyReachable?: boolean
  action?: 'none' | 'repaired' | 'failed'
  ok?: boolean
  message?: string
  endpoint?: string
}

export interface WarpKeeperResult {
  enabled: boolean
  checked: boolean
  action: 'none' | 'repaired' | 'failed'
  ok: boolean
  message?: string
  connected?: boolean
  proxyReachable?: boolean
  endpoint?: string
}

const DEFAULT_INTERVAL_MS = 60_000
const PROBE_TIMEOUT_MS = 1_500

function keeperEnv(): string | undefined {
  const raw = process.env.VAPECODE_OPENHOP_WARP_KEEPER?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return 'on'
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return 'off'
  return undefined
}

export function isWarpKeeperEnabled(): boolean {
  const env = keeperEnv()
  if (env) return env === 'on'
  if (process.env.NODE_ENV === 'test') return false
  try {
    return getGlobalConfig().openhopWarpKeeper !== false
  } catch {
    return false
  }
}

function keeperIntervalMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_WARP_KEEPER_INTERVAL_MS)
  return Number.isFinite(raw) && raw >= 1000 ? raw : DEFAULT_INTERVAL_MS
}

function tcpReachable(proxyAddress: string): Promise<boolean> {
  const { host, port } = parseHostPort(proxyAddress, 40000)
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS)
    socket.on('connect', () => finish(true))
    socket.on('error', () => finish(false))
  })
}

let lastCheckAt = 0
let inFlight: Promise<WarpKeeperResult> | undefined
let snapshot: WarpKeeperSnapshot = {
  enabled: false,
  checkedAt: 0,
  action: undefined,
}

export function getWarpKeeperSnapshot(): WarpKeeperSnapshot {
  return {
    ...snapshot,
    enabled: isWarpKeeperEnabled(),
  }
}

export async function runWarpKeeperCheck(
  proxyAddress: string,
  options: { force?: boolean } = {},
): Promise<WarpKeeperResult> {
  if (!isWarpKeeperEnabled()) {
    snapshot = { ...snapshot, enabled: false }
    return { enabled: false, checked: false, action: 'none', ok: true }
  }
  if (inFlight) return await inFlight
  const now = Date.now()
  if (!options.force && lastCheckAt > 0 && now - lastCheckAt < keeperIntervalMs()) {
    return { enabled: true, checked: false, action: 'none', ok: true }
  }
  lastCheckAt = now
  inFlight = (async (): Promise<WarpKeeperResult> => {
    try {
      const warpBin = findWarpCli()
      if (!warpBin) {
        const result: WarpKeeperResult = {
          enabled: true,
          checked: true,
          action: 'failed',
          ok: false,
          message: 'warp-cli not found',
        }
        snapshot = {
          enabled: true,
          checkedAt: now,
          action: 'failed',
          ok: false,
          message: result.message,
        }
        return result
      }
      const proxyReachable = await tcpReachable(proxyAddress)
      const status = await getWarpConnectionStatus()
      const connected = status?.connected ?? false
      if (proxyReachable && (connected || !status)) {
        snapshot = {
          enabled: true,
          checkedAt: now,
          connected: status?.connected,
          proxyReachable,
          action: 'none',
          ok: true,
        }
        return {
          enabled: true,
          checked: true,
          action: 'none',
          ok: true,
          connected: status?.connected,
          proxyReachable,
        }
      }
      const { port } = parseHostPort(proxyAddress, 40000)
      const repaired = await repairWarpConnection({
        proxyPort: port,
        forceReconnect: !connected,
      })
      // A repair that reports ok must also leave the proxy answering; probe
      // once more when WARP says connected to catch the settle race.
      let reachableAfter = repaired.ok ? await tcpReachable(proxyAddress) : false
      let ok = repaired.ok && (reachableAfter || proxyReachable)
      let endpoint: string | undefined
      let message = ok
        ? repaired.output
          ? repaired.output.slice(0, 200)
          : 'WARP reconnected'
        : repaired.output
          ? repaired.output.slice(0, 200)
          : 'WARP did not reconnect'
      // Normal repair failed: try the clean endpoint switcher (restricted
      // countries where the default WARP entry point is blocked).
      if (!ok && isCleanEndpointEnabled()) {
        const healed = await healWarpEndpoint()
        if (healed.ok) {
          ok = true
          endpoint = healed.endpoint
          reachableAfter = await tcpReachable(proxyAddress)
          message = healed.message
        } else if (healed.message) {
          message = `${message}; ${healed.message}`
        }
      }
      const action: WarpKeeperResult['action'] = ok ? 'repaired' : 'failed'
      snapshot = {
        enabled: true,
        checkedAt: now,
        connected: ok,
        proxyReachable: reachableAfter,
        action,
        ok,
        message,
        endpoint,
      }
      return {
        enabled: true,
        checked: true,
        action,
        ok,
        message,
        connected: ok,
        proxyReachable: reachableAfter,
        endpoint,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      snapshot = {
        enabled: true,
        checkedAt: now,
        action: 'failed',
        ok: false,
        message: message.slice(0, 200),
      }
      return {
        enabled: true,
        checked: true,
        action: 'failed',
        ok: false,
        message: message.slice(0, 200),
      }
    } finally {
      inFlight = undefined
    }
  })()
  return await inFlight
}

/** Test helper: forget the throttle and last snapshot. */
export function resetWarpKeeperState(): void {
  lastCheckAt = 0
  snapshot = { enabled: false, checkedAt: 0 }
  inFlight = undefined
}
