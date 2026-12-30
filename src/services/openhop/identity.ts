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
// OpenCode's daily free-quota reset lands ~01:05 UTC (reference
// `next_free_reset`: midnight + 3900s), matching the shared burn list's
// expiry. The local ledger must expire at the same instant — expiring at
// 00:05 would re-use blocks that are still spent for another hour.
const RESET_OFFSET_SECONDS = 3900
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

/**
 * Fallback daily boundary used only when a burn carries no provider reset.
 * Provider responses are the source of truth: OpenCode's free-limit path
 * surfaces `Retry-After` (see `packages/core/src/session/to-session-error.ts`
 * and its tests), while budget-limit errors carry `metadata.resetsAt`.
 * Vapecode stores that provider timestamp per block; this helper remains
 * for legacy numeric ledger entries and responses with neither signal.
 */
export function nextDailyResetAt(now: number = Date.now()): number {
  const seconds = Math.floor(now / 1000)
  const reset = Math.floor(seconds / 86400) * 86400 + RESET_OFFSET_SECONDS
  return (seconds >= reset ? reset + 86400 : reset) * 1000
}

/**
 * Upstream fabricates a 60–75 minute `Retry-After` on free-limit responses
 * (reference `MADE_UP_WAIT_MS = (3_600_000, 4_500_000)`, discarded there too):
 * it is neither the daily reset nor a real throttle window, so treating it
 * as the burn expiry would un-burn a spent block after ~an hour, long before
 * the 01:05 UTC reset. Detect a wait inside that fabricated band — delta
 * seconds, or an HTTP-date landing there — and ignore it; callers fall back
 * to the body reset fields or the daily boundary.
 */
export function isFabricatedRetryAfter(retryAfter: string, burnedAt: number = Date.now()): boolean {
  const trimmed = retryAfter.trim()
  if (!trimmed) return false
  let waitMs: number | undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    waitMs = Number(trimmed) * 1000
  } else {
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) waitMs = parsed - burnedAt
  }
  return waitMs !== undefined && waitMs >= 3_600_000 && waitMs <= 4_500_000
}

/** Extract an absolute provider reset instant from headers/body on a burn. */
export function providerResetAtFromResponse(input: {
  headers?: Headers | Record<string, string | null | undefined>
  body?: unknown
  burnedAt?: number
}): number | undefined {
  const burnedAt = input.burnedAt ?? Date.now()
  const header = (name: string): string | undefined => {
    const headers: any = input.headers
    if (!headers) return undefined
    if (typeof headers.get === 'function') return headers.get(name) ?? undefined
    return headers[name] ?? headers[name.toLowerCase()] ?? undefined
  }
  const retryAfter = header('retry-after')?.trim()
  if (retryAfter && !isFabricatedRetryAfter(retryAfter, burnedAt)) {
    if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
      const seconds = Number(retryAfter)
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.floor(burnedAt + seconds * 1000)
      }
    } else {
      const parsed = Date.parse(retryAfter)
      if (Number.isFinite(parsed)) return parsed
    }
  }

  const candidates: unknown[] = []
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || value === null || value === undefined) return
    if (typeof value === 'string') {
      try {
        visit(JSON.parse(value), depth + 1)
      } catch {
        // Plain text carries no structured reset field.
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== 'object') return
    const record = value as Record<string, unknown>
    for (const key of ['resetsAt', 'resetAt', 'reset_at', 'resetTime', 'reset']) {
      if (record[key] !== undefined) candidates.push(record[key])
    }
    for (const nested of [record.error, record.metadata, record.details, record.response]) {
      visit(nested, depth + 1)
    }
  }
  visit(input.body, 0)
  for (const candidate of candidates) {
    const parsed = parseProviderTimestamp(candidate)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function parseProviderTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Provider APIs use either epoch seconds (unknown here) or ISO strings.
    // A value already plausibly in milliseconds is used as-is; smaller
    // values are treated as seconds only when they look like a modern
    // epoch (2001..2286), which avoids accepting counts/durations.
    if (value >= 1_000_000_000_000) return Math.floor(value)
    if (value >= 1_000_000_000 && value < 10_000_000_000) return Math.floor(value * 1000)
    return undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return parseProviderTimestamp(Number(trimmed))
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export interface BurnedBlockRecord {
  at: number
  resetAt?: number
}

export type BurnedLedgerEntry = number | BurnedBlockRecord

interface BurnedLedger {
  [block: string]: BurnedBlockRecord
}

function normalizeBurnedEntry(value: unknown): BurnedBlockRecord | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { at: Math.floor(value) }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const atRaw = record.at ?? record.burnedAt ?? record.timestamp
  const resetRaw = record.resetAt ?? record.resetsAt ?? record.reset_at
  const at = typeof atRaw === 'number' && Number.isFinite(atRaw) && atRaw > 0
    ? Math.floor(atRaw)
    : typeof atRaw === 'string'
      ? parseProviderTimestamp(atRaw)
      : undefined
  if (at === undefined) return undefined
  const resetAt = typeof resetRaw === 'number' || typeof resetRaw === 'string'
    ? parseProviderTimestamp(resetRaw)
    : undefined
  return resetAt === undefined ? { at } : { at, resetAt }
}

function burnedExpiry(record: BurnedBlockRecord): number {
  return record.resetAt ?? nextDailyResetAt(record.at)
}

function serializeBurnedEntry(record: BurnedBlockRecord): BurnedLedgerEntry {
  return record.resetAt === undefined ? record.at : { at: record.at, resetAt: record.resetAt }
}

function mergeBurnedRecord(
  target: BurnedLedger,
  block: string,
  record: BurnedBlockRecord,
): boolean {
  const current = target[block]
  if (!current) {
    target[block] = record
    return true
  }
  let changed = false
  if (record.at > current.at) {
    current.at = record.at
    changed = true
  }
  if (record.resetAt !== undefined && (current.resetAt === undefined || record.resetAt > current.resetAt)) {
    current.resetAt = record.resetAt
    changed = true
  }
  return changed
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
      for (const [rawBlock, value] of Object.entries(parsed)) {
        const record = normalizeBurnedEntry(value)
        if (!record) continue
        const block = normalizeEgressBlock(rawBlock)
        if (!block) continue
        mergeBurnedRecord(target, block, record)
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
    const entries = Object.entries(merged)
      .filter(([, record]) => now - record.at < BURN_KEEP_SECONDS * 1000)
      .map(([block, record]) => [block, serializeBurnedEntry(record)] as const)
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
  const record = loadLedger()[key]
  if (!record) return false
  return now < burnedExpiry(record)
}

export function markBurnedBlock(
  block: string,
  now: number = Date.now(),
  resetAt?: number,
): void {
  const key = normalizeEgressBlock(block)
  if (!key) return
  const current = loadLedger()
  const existing = current[key]
  if (existing && now < burnedExpiry(existing)) return
  const providerReset = resetAt !== undefined && Number.isFinite(resetAt) && resetAt > 0
    ? Math.floor(resetAt)
    : undefined
  const next: BurnedBlockRecord = providerReset === undefined
    ? { at: now }
    : { at: now, resetAt: providerReset }
  if (!existing) {
    current[key] = next
  } else {
    existing.at = now
    if (providerReset !== undefined) existing.resetAt = providerReset
  }
  saveLedger()
}

export function burnedBlockCount(now: number = Date.now()): number {
  // Single pass over the in-memory ledger (keys are already normalized at
  // write time): no per-key isBurnedBlock re-entry or re-normalization.
  let count = 0
  for (const record of Object.values(loadLedger())) {
    if (now < burnedExpiry(record)) count += 1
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
    .filter(([, record]) => now >= burnedExpiry(record))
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
      const record = disk[block]
      if (record && now >= burnedExpiry(record)) {
        delete disk[block]
        removedFromDisk = true
      }
    }
    // Include active in-memory burns not yet on disk, but never expired
    // snapshots: the lock excludes concurrent writers, and the disk read
    // above is the freshest shared state.
    for (const [block, record] of Object.entries(current)) {
      if (now < burnedExpiry(record)) mergeBurnedRecord(disk, block, { ...record })
    }
    if (removedFromDisk) {
      mkdirSync(openHopStateDir(), { recursive: true })
      writeFileSync(
        burnedFile(),
        JSON.stringify(
          Object.fromEntries(
            Object.entries(disk).map(([block, record]) => [block, serializeBurnedEntry(record)]),
          ),
        ),
      )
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
  for (const [rawBlock, value] of Object.entries(entries)) {
    const record = normalizeBurnedEntry(value)
    if (!record) continue
    const block = normalizeEgressBlock(rawBlock)
    if (!block) continue
    if (mergeBurnedRecord(current, block, record)) changed = true
  }
  if (changed) saveLedger()
}
