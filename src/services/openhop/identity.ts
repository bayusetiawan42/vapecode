import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { tryAcquirePidFileLock } from './fileLock.js'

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

/** ~/.vapecode root (parent of the cache dir); the persistent log lives here. */
export function openHopRootDir(): string {
  const override = process.env[STATE_DIR_ENV]?.trim()
  if (override) return dirname(override)
  return join(homedir(), '.vapecode')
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
let ledgerLastCheckedAt = 0
/** Mtime rechecks are throttled: at most one stat per interval, so per-request
 * isBurnedBlock checks stay O(1) instead of stat-per-call. */
const LEDGER_RECHECK_MS = 250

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
    // after this process loaded its snapshot — otherwise isBurnedBlock()
    // treats a peer-burned block as fresh. The recheck is throttled so
    // per-request checks do not stat on every call.
    const now = Date.now()
    if (now - ledgerLastCheckedAt >= LEDGER_RECHECK_MS) {
      ledgerLastCheckedAt = now
      const currentMtimeMs = ledgerFileMtimeMs()
      if (currentMtimeMs !== ledgerMtimeMs) {
        readLedgerFromDisk(ledger)
        ledgerMtimeMs = currentMtimeMs
      }
    }
    return ledger
  }
  ledger = {}
  readLedgerFromDisk(ledger)
  ledgerMtimeMs = ledgerFileMtimeMs()
  ledgerLastCheckedAt = Date.now()
  return ledger
}

function saveLedger(refreshFromDisk = true): void {
  // Serialize the read-merge-write across processes: without the lock, two
  // sessions merge the same old file and the second overwrite drops the
  // first session's fresh burn. If a live peer holds the lock, skip the
  // write entirely — the in-memory ledger still guards this process, and
  // the peer's merged write covers the shared file.
  const release = tryAcquirePidFileLock(burnedLockFile())
  if (!release) return
  try {
    mkdirSync(openHopStateDir(), { recursive: true })
    // Merge first so a peer's burns survive our overwrite. The
    // clearBurnedBlocks no-refresh branch must bypass loadLedger():
    // its mtime refresh would resurrect exactly what the clear removes.
    const merged = refreshFromDisk ? loadLedger() : (ledger ?? (ledger = {}))
    const now = Date.now()
    const entries = Object.entries(merged).filter(
      ([, at]) => now - at < BURN_KEEP_SECONDS * 1000,
    )
    writeFileSync(burnedFile(), JSON.stringify(Object.fromEntries(entries)))
    ledgerMtimeMs = ledgerFileMtimeMs()
    ledgerLastCheckedAt = Date.now()
  } catch {
    // Best effort: the in-memory ledger still guards this process.
  } finally {
    release()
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
  const current = loadLedger()
  const at = current[key]
  if (at !== undefined && now < nextDailyResetAt(at)) return
  current[key] = now
  saveLedger()
}

export function burnedBlockCount(now: number = Date.now()): number {
  // Single pass over the in-memory ledger (keys are already normalized at
  // write time): no per-key isBurnedBlock re-entry or re-normalization.
  let count = 0
  for (const at of Object.values(loadLedger())) {
    if (now < nextDailyResetAt(at)) count += 1
  }
  return count
}

/**
 * Remove ledger entries whose daily window has closed and persist the
 * cleaned ledger. This is the write-side half of unburning: time-based
 * checks already stop treating those blocks as burned, but without this
 * sweep the shared file keeps their old timestamps forever (its only other
 * cleanup is the three-day retention filter inside saveLedger, which runs
 * only when a new burn is written).
 *
 * Returns the blocks that were removed. The caller can use them to
 * reconsider pool entries, because the block is only known to have a fresh
 * daily quota, not that its stored endpoint still leaves with it.
 */
export function sweepExpiredBurnedBlocks(now: number = Date.now()): string[] {
  const current = loadLedger()
  const expired = Object.entries(current)
    .filter(([, at]) => now >= nextDailyResetAt(at))
    .map(([block]) => block)
  if (expired.length === 0) return []

  // Delete locally first: these blocks are already time-expired for every
  // reader. The locked rewrite below then prevents a peer holding the same
  // stale snapshot from resurrecting them through merge-on-write.
  for (const block of expired) delete current[block]
  const release = tryAcquirePidFileLock(burnedLockFile())
  if (!release) return expired
  try {
    const disk: BurnedLedger = {}
    readLedgerFromDisk(disk)
    let removedFromDisk = false
    for (const block of expired) {
      if (disk[block] !== undefined && now >= nextDailyResetAt(disk[block])) {
        delete disk[block]
        removedFromDisk = true
      }
    }
    // Include active in-memory burns not yet on disk, but never expired
    // snapshots: the lock excludes concurrent writers, and the disk read
    // above is the freshest shared state.
    for (const [block, at] of Object.entries(current)) {
      if (now < nextDailyResetAt(at) && (disk[block] === undefined || at > disk[block])) {
        disk[block] = at
      }
    }
    if (removedFromDisk) {
      mkdirSync(openHopStateDir(), { recursive: true })
      writeFileSync(burnedFile(), JSON.stringify(disk))
      ledger = disk
      ledgerMtimeMs = ledgerFileMtimeMs()
      ledgerLastCheckedAt = Date.now()
    }
  } catch {
    // In-memory expiry still governs this process; the file is retried on
    // the next sweep.
  } finally {
    release()
  }
  return expired
}

export function clearBurnedBlocks(): void {
  const saved = ledger
  ledger = {}
  saveLedger(false)
  // A contended save skips the write; keep the cleared in-memory state
  // local rather than resurrecting the old snapshot.
  if (ledger === undefined) ledger = saved
  ledgerMtimeMs = ledgerFileMtimeMs()
  ledgerLastCheckedAt = Date.now()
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
