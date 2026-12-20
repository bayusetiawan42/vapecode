import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Egress identity helpers for the OpenHop gateway.
 *
 * The free tier counts messages per egress address, and an address that has
 * spent its daily quota stays spent until OpenCode's daily reset (a bit after
 * 01:00 UTC). Rotating WARP can hand back the very same /64 — the reference
 * implementation (references/openhop-e796fe9/src/zen_guard.py) proves the block
 * actually changed and blacklists burnt ones for the day before retrying. This
 * module holds the pure parts of that: block normalisation, trace parsing and
 * the burnt-address ledger.
 */

const STATE_DIR_ENV = 'VAPECODE_OPENHOP_STATE_DIR'
const RESET_OFFSET_SECONDS = 3900 // OpenCode's daily reset: a bit after 01:00 UTC
const BURN_KEEP_SECONDS = 3 * 86400

export interface EgressIdentity {
  /** Egress address as Cloudflare sees it (IPv6 preferred). */
  address: string
  /** `on`/`plus` when the trace really went through WARP, `off` when it leaked. */
  warp?: string
  colo?: string
}

export function openHopStateDir(): string {
  const override = process.env[STATE_DIR_ENV]?.trim()
  if (override) return override
  return join(homedir(), '.vapecode', 'cache')
}

function burnedFile(): string {
  return join(openHopStateDir(), 'openhop-burned.json')
}

function ipv4Groups(address: string): string[] | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map(part => Number(part))
  if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined
  return [
    ((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0'),
    ((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0'),
  ]
}

function groupsToIpv4(high: string, low: string): string | undefined {
  const hi = Number.parseInt(high, 16)
  const lo = Number.parseInt(low, 16)
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return undefined
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
}

function expandIpv6(address: string): string[] | undefined {
  const halves = address.split('::')
  if (halves.length > 2) return undefined
  const parseSide = (side: string): string[] | undefined => {
    if (!side) return []
    const groups = side.split(':')
    const last = groups[groups.length - 1]
    if (last?.includes('.')) {
      const mapped = ipv4Groups(last)
      if (!mapped) return undefined
      groups.splice(groups.length - 1, 1, ...mapped)
    }
    if (groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return undefined
    return groups
  }
  const left = parseSide(halves[0])
  if (!left) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const right = parseSide(halves[1])
  if (!right) return undefined
  const missing = 8 - left.length - right.length
  if (missing < 1) return undefined
  return [...left, ...Array(missing).fill('0'), ...right]
}

/**
 * The unit the free limit is tracked by: an IPv6 /64 prefix, or the IPv4
 * address itself. Two addresses inside one /64 share the quota. Both
 * compressed (`2a09:bac5:d565:37f5::593:34`) and expanded forms from the
 * trace land on the same padded first-four-groups key.
 */
export function normalizeEgressBlock(address: string | undefined): string {
  const clean = (address ?? '').trim().split('%')[0].toLowerCase()
  if (!clean) return ''
  if (!clean.includes(':')) return clean
  const groups = expandIpv6(clean)
  if (!groups) return clean
  if (groups.slice(0, 5).every(group => group === '0') && groups[5] === 'ffff') {
    const mapped = groupsToIpv4(groups[6], groups[7])
    if (mapped) return mapped
  }
  const [a, b, c, d] = groups.map(group => group.padStart(4, '0'))
  return `${a}:${b}:${c}:${d}::`
}

export function parseCloudflareTrace(text: string): EgressIdentity | undefined {
  const fields: Record<string, string> = {}
  for (const line of (text ?? '').split('\n')) {
    const index = line.indexOf('=')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    if (key === 'ip' || key === 'warp' || key === 'colo') fields[key] = line.slice(index + 1).trim()
  }
  if (!fields.ip) return undefined
  return { address: fields.ip, warp: fields.warp, colo: fields.colo }
}

/** Cloudflare hands back the same block for a while; 2606:/2a09: are the WARP ranges. */
export function isCloudflareAddress(address: string): boolean {
  const lower = (address ?? '').trim().toLowerCase()
  if (!lower) return false
  if (lower.includes(':')) return lower.startsWith('2606:') || lower.startsWith('2a09:')
  return /^(104\.28\.|172\.64\.|162\.159\.)/.test(lower)
}

/** When a burnt block is worth trying again: just after OpenCode's daily reset. */
export function nextDailyResetAt(now: number = Date.now()): number {
  const seconds = Math.floor(now / 1000)
  const reset = Math.floor(seconds / 86400) * 86400 + RESET_OFFSET_SECONDS
  return (seconds >= reset ? reset + 86400 : reset) * 1000
}

interface BurnedLedger {
  [block: string]: number
}

let ledger: BurnedLedger | undefined

function loadLedger(): BurnedLedger {
  if (ledger) return ledger
  ledger = {}
  try {
    const path = burnedFile()
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        for (const [rawBlock, at] of Object.entries(parsed)) {
          if (typeof at !== 'number' || !Number.isFinite(at)) continue
          const block = normalizeEgressBlock(rawBlock)
          if (!block) continue
          if (ledger[block] === undefined || at > ledger[block]) ledger[block] = at
        }
      }
    }
  } catch {
    // A corrupt ledger only costs one extra rotation, never a crash.
  }
  return ledger
}

function saveLedger(): void {
  try {
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const now = Date.now()
    const entries = Object.entries(loadLedger()).filter(
      ([, at]) => now - at < BURN_KEEP_SECONDS * 1000,
    )
    writeFileSync(burnedFile(), JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // Best effort: the in-memory ledger still guards this process.
  }
}

/** A block that answered with the free limit today is not worth a retry before the reset. */
export function isBurnedBlock(block: string, now: number = Date.now()): boolean {
  const key = normalizeEgressBlock(block)
  if (!key) return false
  const at = loadLedger()[key]
  if (at === undefined) return false
  return now < nextDailyResetAt(at)
}

export function markBurnedBlock(block: string, now: number = Date.now()): void {
  const key = normalizeEgressBlock(block)
  if (!key) return
  const current = loadLedger()[key]
  if (current !== undefined && isBurnedBlock(key, now)) return
  loadLedger()[key] = now
  saveLedger()
}

export function burnedBlockCount(now: number = Date.now()): number {
  return Object.keys(loadLedger()).filter(block => isBurnedBlock(block, now)).length
}

export function clearBurnedBlocks(): void {
  ledger = {}
  saveLedger()
}
