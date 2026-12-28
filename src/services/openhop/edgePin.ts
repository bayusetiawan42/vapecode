import { promises as dns } from 'node:dns'
import net from 'node:net'
import os from 'node:os'
import { getGlobalConfig } from '../../utils/settings/config.js'

/**
 * IPv6 edge pinning (port of the reference Zen Lane / zen_proxy idea):
 * resolve the Cloudflare edge IPv6 pool of an OpenCode host and connect
 * directly to one pinned edge address from a chosen local IPv6 source address
 * (for example the WARP adapter's IPv6 address). Opt-in: off by default,
 * because it bypasses the configured proxy chain for those hosts.
 */

export interface EdgePinTarget {
  address: string
  localAddress?: string
}

export interface EdgePinSnapshot {
  enabled: boolean
  pinnedEdge?: string
  localAddress?: string
  hosts: string[]
}

const EDGE_CACHE_MS = 300_000
const EDGE_HOSTS = ['opencode.ai', 'opencode.com']

function envFlag(): boolean | undefined {
  const raw = process.env.VAPECODE_OPENHOP_EDGE_PIN?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return undefined
}

export function isEdgePinEnabled(): boolean {
  const env = envFlag()
  if (env !== undefined) return env
  if (process.env.NODE_ENV === 'test') return false
  try {
    return getGlobalConfig().openhopEdgePin === true
  } catch {
    return false
  }
}

export function edgePinHosts(): string[] {
  const override = process.env.VAPECODE_OPENHOP_EDGE_HOSTS?.trim()
  if (override) {
    return override
      .split(',')
      .map(host => host.trim().toLowerCase())
      .filter(Boolean)
  }
  return [...EDGE_HOSTS]
}

function isPinnedHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/, '')
  return edgePinHosts().some(pinned => normalized === pinned || normalized.endsWith(`.${pinned}`))
}

let edgeCache: { at: number; byHost: Record<string, string[]> } = { at: 0, byHost: {} }

export function resetEdgePinCache(): void {
  edgeCache = { at: 0, byHost: {} }
}

/** Edge IPv6 addresses for a host: env override list, else AAAA lookup (cached 5 min). */
export async function resolveEdgeAddresses(host: string): Promise<string[]> {
  const override = process.env.VAPECODE_OPENHOP_EDGE_IPS?.trim()
  if (override) {
    return override
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => net.isIP(entry) === 6)
  }
  const key = host.toLowerCase()
  if (edgeCache.byHost[key] && Date.now() - edgeCache.at < EDGE_CACHE_MS) {
    return [...edgeCache.byHost[key]]
  }
  try {
    const addrs = (await dns.resolve6(key)).filter(entry => net.isIP(entry) === 6)
    if (addrs.length > 0) {
      edgeCache = { at: Date.now(), byHost: { ...edgeCache.byHost, [key]: addrs } }
    }
    return addrs
  } catch {
    return []
  }
}

export function pickEdgeAddress(addresses: string[], rand: number = Math.random()): string | undefined {
  if (addresses.length === 0) return undefined
  const index = Math.min(addresses.length - 1, Math.max(0, Math.floor(rand * addresses.length)))
  return addresses[index]
}

/** Local IPv6 source address: env override, else the first global IPv6 (WARP range first). */
export function resolvePinLocalAddress(): string | undefined {
  const override = process.env.VAPECODE_OPENHOP_PIN_LOCAL?.trim()
  if (override) return net.isIP(override) === 6 ? override : undefined
  const interfaces = os.networkInterfaces()
  const candidates: string[] = []
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv6' || entry.internal) continue
      const address = entry.address.split('%')[0]
      if (net.isIP(address) !== 6) continue
      if (address.startsWith('fe80:') || address === '::1') continue
      candidates.push(address)
    }
  }
  if (candidates.length === 0) return undefined
  const warpRange = candidates.find(address => /^(2a09:|2606:)/i.test(address))
  return warpRange ?? candidates[0]
}

let lastPinned: string | undefined

export function getEdgePinSnapshot(): EdgePinSnapshot {
  return {
    enabled: isEdgePinEnabled(),
    pinnedEdge: lastPinned,
    localAddress: resolvePinLocalAddress(),
    hosts: edgePinHosts(),
  }
}

/**
 * Resolve the pinned connection target for a host. Returns undefined when
 * pinning is off, the host is not pinned, or no edge/AAAA address is known.
 */
export async function resolveEdgePinTarget(host: string): Promise<EdgePinTarget | undefined> {
  if (!isEdgePinEnabled()) return undefined
  if (!isPinnedHost(host)) return undefined
  const addresses = await resolveEdgeAddresses(host)
  const address = pickEdgeAddress(addresses)
  if (!address) return undefined
  lastPinned = address
  return { address, localAddress: resolvePinLocalAddress() }
}
