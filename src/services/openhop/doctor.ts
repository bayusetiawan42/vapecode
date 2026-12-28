import { existsSync } from 'node:fs'
import net from 'node:net'
import { getOpenHopStats, probeEgressIdentity } from './egress.js'
import { burnedBlockCount, openHopStateDir } from './identity.js'
import { sharedBurnStatus } from './sharedBurn.js'
import { pacingEnabled } from './telemetry.js'
import { parseHostPort, probeTorControl, torControlAddress } from './tor.js'
import { isPidAlive } from './fileLock.js'
import { readManagedTorPid } from './torManager.js'
import { isWarpKeeperEnabled } from './warpKeeper.js'
import { isCleanEndpointEnabled, getCleanEndpointSnapshot } from './cleanEndpoint.js'
import { resolveVpnBindAddress } from './vpn.js'
import { getEdgePinSnapshot } from './edgePin.js'

/**
 * `vapecode openhop doctor`: health check for the OpenHop egress stack —
 * proxy reachability, WARP/Tor state, shared burn list, pacing/keeper switches,
 * local state files, and (with --live) an IP leak check through the proxy.
 */

export interface DoctorCheck {
  name: string
  status: 'ok' | 'warn' | 'fail' | 'info'
  detail: string
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

function probeTcp(host: string, port: number, timeoutMs: number): Promise<boolean> {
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
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.on('connect', () => finish(true))
    socket.on('error', () => finish(false))
  })
}

async function directTraceAddress(timeoutMs: number): Promise<string | undefined> {
  try {
    const response = await fetch('https://opencode.ai/cdn-cgi/trace', {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return undefined
    const text = await response.text()
    const match = /^ip=(.+)$/m.exec(text)
    return match?.[1]?.trim()
  } catch {
    return undefined
  }
}

export async function runOpenHopDoctor(
  options: { live?: boolean } = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  const stats = getOpenHopStats()
  const probeMs = (() => {
    const raw = Number(process.env.VAPECODE_OPENHOP_DOCTOR_PROBE_MS)
    return Number.isFinite(raw) && raw > 0 ? raw : 1200
  })()

  // 1. OpenHop state
  if (!stats.enabled) {
    checks.push({ name: 'OpenHop', status: 'fail', detail: 'disabled (VAPECODE_OPENHOP_DISABLE is set)' })
  } else {
    checks.push({
      name: 'OpenHop',
      status: 'ok',
      detail: `enabled · model rotation ${stats.turbo ? 'turbo (unbounded)' : 'bounded'}`,
    })
  }

  // 2. Rotation mode
  if (stats.rotationMode === 'none') {
    checks.push({
      name: 'Rotation mode',
      status: 'warn',
      detail: 'none (egress is not rotated; free limits will surface)',
    })
  } else {
    checks.push({
      name: 'Rotation mode',
      status: 'ok',
      detail: `${stats.rotationMode} (${stats.activeTransport ?? stats.rotationMode})`,
    })
  }

  // 3. Egress proxy reachability
  if (stats.enabled && stats.proxyAddress && stats.proxyAddress.startsWith('vpn://')) {
    const bind = await resolveVpnBindAddress()
    checks.push({
      name: 'Egress proxy',
      status: bind ? 'ok' : 'fail',
      detail: bind
        ? `VPN mode bound to ${bind} (adapter address)`
        : 'VPN mode: no VPN adapter address found (connect the VPN or set VAPECODE_OPENHOP_VPN_ADDRESS)',
    })
  } else if (stats.enabled && stats.proxyAddress && stats.rotationMode !== 'none') {
    const { host, port } = parseHostPort(stats.proxyAddress, 40000)
    const reachable = await probeTcp(host, port, probeMs)
    checks.push({
      name: 'Egress proxy',
      status: reachable ? 'ok' : 'fail',
      detail: reachable
        ? `${stats.proxyAddress} is accepting connections`
        : `${stats.proxyAddress} is not reachable`,
    })
  } else {
    checks.push({
      name: 'Egress proxy',
      status: 'info',
      detail: stats.proxyAddress ? `${stats.proxyAddress} (not probed: rotation off)` : 'direct connection',
    })
  }

  // 4. WARP
  if (!stats.warpCliFound) {
    checks.push({ name: 'WARP', status: 'info', detail: 'warp-cli not found on this machine' })
  } else {
    const snapshot = stats.warpKeeperConnected
    checks.push({
      name: 'WARP',
      status: snapshot === false ? 'warn' : 'ok',
      detail:
        snapshot === undefined
          ? `installed · keeper ${stats.warpKeeperEnabled ? 'on' : 'off'}`
          : `installed · ${snapshot ? 'connected' : 'not connected'} · keeper ${stats.warpKeeperEnabled ? 'on' : 'off'}`,
    })
  }

  // 5. Tor
  const torInfo = await probeTorControl(torControlAddress(), Math.min(probeMs * 2, 3000))
  const torPid = readManagedTorPid()
  const torPidAlive = torPid !== undefined && isPidAlive(torPid)
  if (torInfo) {
    checks.push({
      name: 'Tor',
      status: 'ok',
      detail: `control port ${torControlAddress()} answers${torInfo.bootstrapProgress !== undefined ? ` · bootstrap ${torInfo.bootstrapProgress}%` : ''}${torPidAlive ? ` · managed Tor pid ${torPid}` : ' · foreign Tor (not reconfigured)'}`,
    })
  } else {
    checks.push({
      name: 'Tor',
      status: 'info',
      detail: `control port ${torControlAddress()} not answering${torPidAlive ? ` · managed pid ${torPid} alive` : ''}`,
    })
  }

  // 6. Shared burn list
  const shared = sharedBurnStatus()
  checks.push({
    name: 'Shared burn list',
    status: shared.state === 'paused' ? 'warn' : shared.enabled ? 'ok' : 'info',
    detail: shared.enabled
      ? `${shared.state} · ${shared.listed} listed today · reported ${shared.reportedToday} · sync ${shared.synced ? new Date(shared.synced).toISOString() : 'never'}`
      : 'off (local ledger only)',
  })

  // 7. Switches
  const clean = getCleanEndpointSnapshot()
  checks.push({
    name: 'Pacing',
    status: 'info',
    detail: pacingEnabled() ? `on (${stats.pacingWaits} waits so far)` : 'off',
  })
  const edgePin = getEdgePinSnapshot()
  checks.push({
    name: 'Keeper',
    status: 'info',
    detail: `WARP keeper ${isWarpKeeperEnabled() ? 'on' : 'off'} · clean endpoint ${isCleanEndpointEnabled() ? (clean.endpoint ? `using ${clean.endpoint}` : 'auto on WARP failure') : 'off'} · edge pin ${edgePin.enabled ? (edgePin.localAddress ? `on (${edgePin.localAddress})` : 'on (no local IPv6 found)') : 'off'}`,
  })

  // 8. State directory
  const dir = openHopStateDir()
  try {
    const dirExists = existsSync(dir)
    checks.push({
      name: 'State directory',
      status: dirExists ? 'ok' : 'warn',
      detail: dirExists ? `${dir} · ${burnedBlockCount()} burned block(s) cached` : `${dir} does not exist yet (no burns recorded)`,
    })
  } catch (error) {
    checks.push({
      name: 'State directory',
      status: 'warn',
      detail: `${dir} unreadable: ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  // 9. Optional live leak check
  if (options.live) {
    const proxied = await probeEgressIdentity().catch(() => undefined)
    const direct = await directTraceAddress(8000)
    if (!proxied?.address || !direct) {
      checks.push({
        name: 'IP leak check',
        status: 'warn',
        detail: `could not compare addresses (proxy ${proxied?.address ?? 'unknown'}, direct ${direct ?? 'unknown'})`,
      })
    } else if (proxied.address === direct) {
      checks.push({
        name: 'IP leak check',
        status: 'fail',
        detail: `proxy traffic leaves on the direct address ${direct} (leak)`,
      })
    } else {
      checks.push({
        name: 'IP leak check',
        status: 'ok',
        detail: `proxy egress ${proxied.address} differs from direct address`,
      })
    }
  } else {
    checks.push({ name: 'IP leak check', status: 'info', detail: 'skipped (run with --live to compare direct vs proxy address)' })
  }

  return { ok: !checks.some(check => check.status === 'fail'), checks }
}

export function formatOpenHopDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map(check => {
    const tag =
      check.status === 'ok'
        ? '[ok]  '
        : check.status === 'warn'
          ? '[warn]'
          : check.status === 'fail'
            ? '[fail]'
            : '[info]'
    return `${tag} ${check.name}: ${check.detail}`
  })
  lines.push(report.ok ? 'Result: OpenHop looks healthy.' : 'Result: at least one check failed.')
  return `${lines.join('\n')}\n`
}
