import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { formatOpenHopDoctorReport, runOpenHopDoctor, type DoctorReport } from './doctor.js'
import { getOpenHopStats } from './egress.js'
import { openHopRootDir, openHopStateDir } from './identity.js'
import { sharedBurnStatus, type SharedBurnStatus } from './sharedBurn.js'
import { getWireguardSnapshot, type WireguardSnapshot } from './wireguard.js'
import { getEdgePinSnapshot, type EdgePinSnapshot } from './edgePin.js'
import { detectVpnAdapters, type VpnAdapter } from './vpn.js'

/**
 * Diagnostic report bundle (`vapecode openhop report`), a port of the
 * reference report_bundle idea. Everything goes through redactText before it
 * leaves the machine: home path and user name, tokens/passwords, IPv4 last
 * octet, and IPv6 reduced to /64. Chat content is never collected.
 */

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const IPV6_CANDIDATE = /(?<![0-9a-fA-F:])((?:[0-9a-fA-F]{0,4}:){3,7}[0-9a-fA-F]{0,4})(?![0-9a-fA-F:])/g

export function redactText(
  input: string,
  options: { home?: string; username?: string } = {},
): string {
  let out = String(input ?? '')
  const home = options.home ?? homedir()
  const username = options.username ?? (() => {
    try {
      return userInfo().username
    } catch {
      return ''
    }
  })()
  if (home) {
    out = out.split(home).join('~')
    const forwardHome = home.replace(/\\/g, '/')
    if (forwardHome !== home) out = out.split(forwardHome).join('~')
  }
  if (username && username.length >= 2) {
    out = out.replace(new RegExp(escapeRegExp(username), 'gi'), '<user>')
  }
  // Bearer / Authorization / key=value secrets and common token shapes.
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[redacted]')
  out = out.replace(
    /((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\s*[:=]\s*)(["']?)[^\s"',;]+/gi,
    '$1$2[redacted]',
  )
  // IPv4: keep first three octets.
  out = out.replace(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g, '$1.x')
  // IPv6: keep first four groups + "::/64".
  out = out.replace(IPV6_CANDIDATE, match => {
    const parts = match.replace(/^:+|:+$/g, '').split(':')
    if (parts.length < 4) return match
    const firstFour = parts.slice(0, 4).map(group => group.replace(/^0+/, '') || '0')
    return `${firstFour.join(':')}::/64`
  })
  return out
}

export interface OpenHopReportBundle {
  generatedAt: string
  version: string
  runtime: string
  platform: { os: string; arch: string }
  doctor: DoctorReport
  stats: Record<string, unknown>
  sharedBurn: SharedBurnStatus
  vpnAdapters: VpnAdapter[]
  wireguard: WireguardSnapshot
  edgePin: EdgePinSnapshot
  stateFiles: Array<{ name: string; bytes: number }>
  logTail: string[]
}

function readLogTail(limit = 40): string[] {
  try {
    const path = join(openHopRootDir(), 'openhop.log')
    if (!existsSync(path)) return []
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean)
    return lines.slice(-limit)
  } catch {
    return []
  }
}

function listStateFiles(): Array<{ name: string; bytes: number }> {
  try {
    const dir = openHopStateDir()
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter(name => name.startsWith('openhop'))
      .map(name => {
        try {
          return { name, bytes: statSync(join(dir, name)).size }
        } catch {
          return { name, bytes: 0 }
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

export async function collectOpenHopReport(): Promise<OpenHopReportBundle> {
  const doctor = await runOpenHopDoctor({ live: false })
  const stats = getOpenHopStats()
  const report: OpenHopReportBundle = {
    generatedAt: new Date().toISOString(),
    version: String((globalThis as any).MACRO?.VERSION ?? 'unknown'),
    runtime: typeof (globalThis as any).Bun !== 'undefined'
      ? `bun ${(globalThis as any).Bun.version}`
      : `node ${process.version}`,
    platform: { os: process.platform, arch: process.arch },
    doctor,
    stats: {
      enabled: stats.enabled,
      rotationMode: stats.rotationMode,
      activeTransport: stats.activeTransport,
      fetchRequests: stats.fetchRequests,
      retries: stats.retries,
      freeLimitHits: stats.freeLimitHits,
      rotationsSucceeded: stats.rotationsSucceeded,
      rotationsFailed: stats.rotationsFailed,
      burnedBlocks: stats.burnedBlocks,
      pacing: stats.pacing,
      turbo: stats.turbo,
      sharedBurnEnabled: stats.sharedBurnEnabled,
      sharedListedBlocks: stats.sharedListedBlocks,
      warpKeeperEnabled: stats.warpKeeperEnabled,
      warpKeeperConnected: stats.warpKeeperConnected,
      warpKeeperRepairs: stats.warpKeeperRepairs,
      cleanEndpointEnabled: stats.cleanEndpointEnabled,
      cleanEndpoint: stats.cleanEndpoint,
      cleanEndpointHeals: stats.cleanEndpointHeals,
      torRelaysChecked: stats.torRelaysChecked,
      torSharedExcluded: stats.torSharedExcluded,
      edgePin: stats.edgePin,
      edgePinnedConnections: stats.edgePinnedConnections,
      lastRotationError: stats.lastRotationError,
      recent: stats.recent.slice(-20).map(event => ({
        at: event.at,
        kind: event.kind,
        message: redactText(event.message),
      })),
    },
    sharedBurn: sharedBurnStatus(),
    vpnAdapters: await detectVpnAdapters().catch(() => []),
    wireguard: getWireguardSnapshot(),
    edgePin: getEdgePinSnapshot(),
    stateFiles: listStateFiles(),
    logTail: readLogTail().map(line => redactText(line)),
  }
  return report
}

export function formatOpenHopReport(report: OpenHopReportBundle): string {
  const lines: string[] = []
  lines.push('Vapecode OpenHop diagnostic report')
  lines.push(`Generated: ${report.generatedAt}`)
  lines.push(`Version: ${report.version} · ${report.runtime} · ${report.platform.os}/${report.platform.arch}`)
  lines.push('')
  lines.push(formatOpenHopDoctorReport(report.doctor).trimEnd())
  lines.push('')
  lines.push('Shared burn list:')
  lines.push(
    `  enabled=${report.sharedBurn.enabled} state=${report.sharedBurn.state} listed=${report.sharedBurn.listed} reportedToday=${report.sharedBurn.reportedToday}`,
  )
  lines.push(
    `  VPN adapters: ${report.vpnAdapters.length > 0 ? report.vpnAdapters.map(adapter => `${redactText(adapter.name)} (${redactText(adapter.address)})`).join(', ') : 'none detected'}`,
  )
  lines.push(
    `  WireGuard: profiles=${report.wireguard.profiles} profile=${report.wireguard.profile ?? 'none'} running=${report.wireguard.available}`,
  )
  lines.push(
    `  Edge pin: enabled=${report.edgePin.enabled} edge=${report.edgePin.pinnedEdge ?? 'n/a'} local=${report.edgePin.localAddress ?? 'none'}`,
  )
  lines.push('')
  lines.push('State files:')
  for (const file of report.stateFiles) {
    lines.push(`  ${file.name} (${file.bytes} bytes)`)
  }
  if (report.stateFiles.length === 0) lines.push('  (none)')
  lines.push('')
  lines.push('Recent log (redacted):')
  if (report.logTail.length === 0) lines.push('  (empty)')
  else for (const line of report.logTail) lines.push(`  ${line}`)
  return `${lines.join('\n')}\n`
}
