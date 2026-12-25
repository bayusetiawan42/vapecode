import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Egress identity helpers for the OpenHop gateway.
 *
 * The free tier counts messages per egress address, and an address that has
 * spent its daily quota stays spent until OpenCode's daily reset (~00:00 UTC).
 * Rotating WARP can hand back the very same /64 — the reference
 * implementation (references/openhop-e796fe9/src/zen_guard.py) proves the block
 * actually changed and blacklists burnt ones for the day before retrying. This
 * module holds the pure parts of that: block normalisation, trace parsing and
 * the burnt-address ledger.
 */

const STATE_DIR_ENV = 'VAPECODE_OPENHOP_STATE_DIR'
// Upstream evidence points to a 00:00 UTC daily boundary; keep a small
// safety margin past midnight so a block is not retried a few seconds early
// while the server-side window rolls over.
const RESET_OFFSET_SECONDS = 300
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

function burnedLockFile(): string {
  return join(openHopStateDir(), 'openhop-burned.lock')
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
  if (!groups) {
    // Last-resort canonicalisation for forms expandIpv6 rejects: pad every
    // group so the same address written differently still lands on one
    // ledger key instead of leaking as a raw string.
    const parts = clean.split(':').filter(Boolean)
    if (parts.length > 0 && parts.every(part => /^[0-9a-f]{1,4}$/.test(part))) {
      return parts.map(part => part.padStart(4, '0')).join(':')
    }
    return clean
  }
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
let ledgerMtimeMs = 0

function readLedgerFromDisk(target: BurnedLedger): void {
  try {
    const path = burnedFile()
    if (!existsSync(path)) return
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      for (const [rawBlock, at] of Object.entries(parsed)) {
        if (typeof at !== 'number' || !Number.isFinite(at)) continue
        const block = normalizeEgressBlock(rawBlock)
        if (!block) continue
        if (target[block] === undefined || at > target[block]) target[block] = at
      }
    }
  } catch {
    // A corrupt ledger only costs one extra rotation, never a crash.
  }
}

function ledgerFileMtimeMs(): number {
  try {
    return statSync(burnedFile()).mtimeMs
  } catch {
    return 0
  }
}

function loadLedger(): BurnedLedger {
  if (ledger) {
    // Reads must observe burns another process (or the broker) persisted
    // after this process loaded its snapshot. Without an mtime refresh,
    // isBurnedBlock() can keep treating a block burned by a peer as fresh
    // and rotate right back onto it.
    const currentMtimeMs = ledgerFileMtimeMs()
    if (currentMtimeMs !== ledgerMtimeMs) {
      readLedgerFromDisk(ledger)
      ledgerMtimeMs = currentMtimeMs
    }
    return ledger
  }
  ledger = {}
  readLedgerFromDisk(ledger)
  ledgerMtimeMs = ledgerFileMtimeMs()
  return ledger
}

function acquireLedgerLock(): string | undefined {
  try {
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const path = burnedLockFile()
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx')
        try {
          writeFileSync(fd, String(process.pid))
        } finally {
          closeSync(fd)
        }
        return path
      } catch (error: any) {
        if (error?.code !== 'EEXIST') return undefined
        // A stale lock from a dead writer must not wedge every later save.
        try {
          const pid = Number(readFileSync(path, 'utf8').trim())
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0)
              return undefined
            } catch (killError: any) {
              if (killError?.code !== 'EPERM') unlinkSync(path)
            }
          } else if (Date.now() - statSync(path).mtimeMs > 30_000) {
            unlinkSync(path)
          }
        } catch {
          // Lost the cleanup race; the retry below decides.
        }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function releaseLedgerLock(path: string | undefined): void {
  if (!path) return
  try {
    // Only remove the lock this process created.
    const owner = Number(readFileSync(path, 'utf8').trim())
    if (owner === process.pid) unlinkSync(path)
  } catch {
    // Already removed.
  }
}

/**
 * Merge entries another process (or the broker) wrote since our last read,
 * before we overwrite the file. Without this, concurrent sessions silently
 * drop each other's burns (whole-file last-writer-wins).
 */
function refreshLedgerFromDisk(): BurnedLedger {
  const current = loadLedger()
  if (ledgerFileMtimeMs() !== ledgerMtimeMs) {
    readLedgerFromDisk(current)
    ledgerMtimeMs = ledgerFileMtimeMs()
  }
  return current
}

function saveLedger(refreshFromDisk = true): void {
  // Serialize the read-merge-write across processes. Two sessions saving at
  // the same time otherwise race: both merge the same old file, then the
  // second overwrite silently drops the first session's fresh burn.
  const lockPath = acquireLedgerLock()
  try {
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    // Merge first so a concurrent writer's burns survive our overwrite.
    // clearBurnedBlocks passes false: an explicit clear must stay cleared
    // instead of resurrecting whatever the file held a moment ago. The
    // no-refresh branch must read the in-memory snapshot directly —
    // loadLedger() now refreshes from disk on mtime change, which would
    // resurrect exactly the entries the clear is removing.
    const merged = refreshFromDisk
      ? refreshLedgerFromDisk()
      : (ledger ?? (ledger = {}))
    const now = Date.now()
    const entries = Object.entries(merged).filter(
      ([, at]) => now - at < BURN_KEEP_SECONDS * 1000,
    )
    writeFileSync(burnedFile(), JSON.stringify(Object.fromEntries(entries)))
    ledgerMtimeMs = ledgerFileMtimeMs()
  } catch {
    // Best effort: the in-memory ledger still guards this process.
  } finally {
    releaseLedgerLock(lockPath)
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
  // Force the next read to re-sync from the file we are about to write, but
  // do NOT let saveLedger's loadLedger() refresh resurrect the old entries:
  // saveLedger(false) reads the empty in-memory ledger directly. After the
  // write, ledgerMtimeMs tracks the new file so later reads stay empty.
  ledgerMtimeMs = -1
  saveLedger(false)
  ledgerMtimeMs = ledgerFileMtimeMs()
}

/**
 * Merge entries (e.g. from the broker) into the in-memory ledger. Each entry
 * still goes through normalisation and keeps the freshest timestamp, and the
 * merged result is persisted through saveLedger's merge-on-write path.
 */
export function mergeBurnedBlocks(entries: Record<string, unknown>): void {
  if (!entries || typeof entries !== 'object') return
  const current = loadLedger()
  let changed = false
  for (const [rawBlock, at] of Object.entries(entries)) {
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue
    const block = normalizeEgressBlock(rawBlock)
    if (!block) continue
    if (current[block] === undefined || at > current[block]) {
      current[block] = at
      changed = true
    }
  }
  if (changed) saveLedger()
}
