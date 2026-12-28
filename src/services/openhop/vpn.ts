import { execFile } from 'node:child_process'
import net from 'node:net'
import { getGlobalConfig } from '../../utils/settings/config.js'

/**
 * VPN adapter detection for the `vpn` egress mode (port of the reference
 * vpn_detect idea): find the user's VPN network adapter and bind OpenHop
 * connections to its local address so traffic leaves through the VPN without
 * changing any system route. The user changes server inside the VPN app; the
 * guard then picks up the new exit address and rotates.
 */

export interface VpnAdapter {
  name: string
  address: string
}

const ADAPTER_CACHE_MS = 30_000
const DETECT_TIMEOUT_MS = 3_000
// Adapter names that usually belong to a VPN client/tunnel interface.
const VPN_NAME_PATTERN =
  /(vpn|wireguard|\bwg\d*\b|wintun|tun\d*|tap\d*|ppp\d*|proton|nord|norton|mullvad|surfshark|express|anyconnect|openvpn|tailscale|zerotier)/i

function isUsableAddress(address: string): boolean {
  const family = net.isIP(address)
  if (family === 0) return false
  const lower = address.toLowerCase()
  if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('127.')) return false
  if (lower.startsWith('169.254.')) return false
  return true
}

/** Parse Windows PowerShell `Get-NetIPAddress ... | ConvertTo-Json` output. */
export function parseVpnAdaptersWindows(output: string, nameFilter?: RegExp): VpnAdapter[] {
  const adapters: VpnAdapter[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return adapters
  }
  const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
  for (const row of rows as Array<Record<string, unknown>>) {
    const name = String(row.InterfaceAlias ?? row.Name ?? row.InterfaceDescription ?? '').trim()
    const address = String(row.IPAddress ?? row.Address ?? '').trim()
    if (!name || !isUsableAddress(address)) continue
    const matches = nameFilter ? nameFilter.test(name) : VPN_NAME_PATTERN.test(name)
    if (!matches) continue
    adapters.push({ name, address })
  }
  return adapters
}

/** Parse Linux `ip -o addr show up` output. */
export function parseVpnAdaptersLinux(output: string, nameFilter?: RegExp): VpnAdapter[] {
  const adapters: VpnAdapter[] = []
  for (const line of output.split(/\r?\n/)) {
    // 2: wg0    inet 10.2.0.2/32 scope global wg0
    const match = /^\d+:\s+(\S+)\s+inet6?\s+([0-9a-fA-F:.]+)\//.exec(line.trim())
    if (!match) continue
    const name = match[1]
    const address = match[2]
    if (!isUsableAddress(address)) continue
    const matches = nameFilter ? nameFilter.test(name) : VPN_NAME_PATTERN.test(name)
    if (!matches) continue
    adapters.push({ name, address })
  }
  return adapters
}

/** Parse macOS `ifconfig` output (utun/ppp/tun/tap + VPN-named interfaces). */
export function parseVpnAdaptersMac(output: string, nameFilter?: RegExp): VpnAdapter[] {
  const adapters: VpnAdapter[] = []
  let currentName = ''
  for (const line of output.split(/\r?\n/)) {
    const header = /^([A-Za-z0-9_.-]+):\s+flags=/.exec(line)
    if (header) {
      currentName = header[1]
      continue
    }
    const inet = /^\s+inet6?\s+([0-9a-fA-F:.]+)\s/.exec(line)
    if (!inet || !currentName) continue
    const address = inet[1]
    if (!isUsableAddress(address)) continue
    const matches = nameFilter ? nameFilter.test(currentName) : VPN_NAME_PATTERN.test(currentName)
    if (!matches) continue
    adapters.push({ name: currentName, address })
  }
  return adapters
}

function runDetectCommand(timeoutMs: number): Promise<string> {
  let file: string
  let args: string[]
  if (process.platform === 'win32') {
    file = 'powershell.exe'
    args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      "Get-NetIPAddress | Where-Object { $_.InterfaceAlias -notmatch 'Loopback' } | Select-Object InterfaceAlias,IPAddress | ConvertTo-Json -Compress",
    ]
  } else if (process.platform === 'darwin') {
    file = 'ifconfig'
    args = []
  } else {
    file = 'ip'
    args = ['-o', 'addr', 'show', 'up']
  }
  return new Promise(resolve => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? '' : String(stdout ?? ''))
    })
  })
}

let adapterCache: { at: number; adapters: VpnAdapter[] } = { at: 0, adapters: [] }

export function resetVpnCache(): void {
  adapterCache = { at: 0, adapters: [] }
}

/** Detect VPN network adapters of the current platform (cached 30s). */
export async function detectVpnAdapters(): Promise<VpnAdapter[]> {
  if (adapterCache.adapters.length > 0 && Date.now() - adapterCache.at < ADAPTER_CACHE_MS) {
    return [...adapterCache.adapters]
  }
  if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
    const output = await runDetectCommand(DETECT_TIMEOUT_MS)
    if (output) {
      const adapters =
        process.platform === 'win32'
          ? parseVpnAdaptersWindows(output)
          : process.platform === 'darwin'
            ? parseVpnAdaptersMac(output)
            : parseVpnAdaptersLinux(output)
      if (adapters.length > 0) adapterCache = { at: Date.now(), adapters }
      return adapters
    }
  }
  return adapterCache.adapters.length > 0 && Date.now() - adapterCache.at < ADAPTER_CACHE_MS
    ? [...adapterCache.adapters]
    : []
}

/** Explicit bind address override: env `VAPECODE_OPENHOP_VPN_ADDRESS` or config `openhopVpnAddress`. */
export function vpnAddressOverride(): string | undefined {
  const env = process.env.VAPECODE_OPENHOP_VPN_ADDRESS?.trim()
  if (env) return env
  try {
    return getGlobalConfig().openhopVpnAddress?.trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * Local address OpenHop sockets should bind to for `vpn` mode. An explicit
 * address wins; otherwise the first detected VPN adapter address (optionally
 * narrowed by `VAPECODE_OPENHOP_VPN_ADAPTER` name substring).
 */
export async function resolveVpnBindAddress(): Promise<string | undefined> {
  const override = vpnAddressOverride()
  if (override) {
    return net.isIP(override) ? override : undefined
  }
  const filterRaw = process.env.VAPECODE_OPENHOP_VPN_ADAPTER?.trim().toLowerCase()
  const adapters = await detectVpnAdapters()
  const filtered = filterRaw
    ? adapters.filter(adapter => adapter.name.toLowerCase().includes(filterRaw))
    : adapters
  const ipv4 = filtered.find(adapter => net.isIP(adapter.address) === 4)
  return ipv4?.address ?? filtered[0]?.address
}
