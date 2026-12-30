import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeEgressBlock, openHopStateDir } from './identity.js'
import { getGlobalConfig } from '../../utils/settings/config.js'

/**
 * Cross-session telemetry and quota-aware pacing for the OpenHop gateway.
 *
 * The free tier counts messages per egress /64. identity.ts tracks which
 * blocks have burnt today; this module remembers how each block has behaved
 * over the last week (hits, successes, rotations, cooldowns) so callers can
 * prefer healthy blocks and stop hammering a fresh one. It also carries an
 * in-memory token bucket per block so bursts are paced instead of spending a
 * fresh /64 in one go.
 */

const TELEMETRY_FILE = 'openhop-telemetry.json'
const TELEMETRY_KEEP_MS = 7 * 86400 * 1000
const TELEMETRY_MAX_BLOCKS = 500

const PACE_MAX_WAIT_MS = 30_000
const PACE_DEFAULT_CAPACITY = 20
const PACE_DEFAULT_RPM = 10
const PACE_IDLE_PRUNE_MS = 30 * 60 * 1000
const PACE_BUCKET_SOFT_CAP = 128

export interface BlockTelemetry {
  block: string
  /** Free-limit hits observed on this block. */
  hits: number
  /** Successful requests observed on this block. */
  successes: number
  /** How many times we hopped off this block. */
  rotations: number
  firstSeenAt: number
  lastHitAt?: number
  lastSuccessAt?: number
  /** Epoch ms; do not reuse before this. */
  cooldownUntil?: number
  failureScore?: number
}

type TelemetryStore = Record<string, BlockTelemetry>

let store: TelemetryStore | undefined

function telemetryFile(): string {
  return join(openHopStateDir(), TELEMETRY_FILE)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function lastActivity(entry: BlockTelemetry): number {
  return Math.max(
    entry.firstSeenAt ?? 0,
    entry.lastHitAt ?? 0,
    entry.lastSuccessAt ?? 0,
    entry.cooldownUntil ?? 0,
  )
}

function sanitizeTelemetry(block: string, raw: any, now: number): BlockTelemetry | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const firstSeenAt = isFiniteNumber(raw.firstSeenAt) ? raw.firstSeenAt : now
  const entry: BlockTelemetry = {
    block,
    hits: isFiniteNumber(raw.hits) ? Math.max(0, raw.hits) : 0,
    successes: isFiniteNumber(raw.successes) ? Math.max(0, raw.successes) : 0,
    rotations: isFiniteNumber(raw.rotations) ? Math.max(0, raw.rotations) : 0,
    firstSeenAt,
  }
  if (isFiniteNumber(raw.lastHitAt)) entry.lastHitAt = raw.lastHitAt
  if (isFiniteNumber(raw.lastSuccessAt)) entry.lastSuccessAt = raw.lastSuccessAt
  if (isFiniteNumber(raw.cooldownUntil)) entry.cooldownUntil = raw.cooldownUntil
  if (isFiniteNumber(raw.failureScore)) entry.failureScore = raw.failureScore
  return entry
}

function capStore(entries: TelemetryStore, now: number): TelemetryStore {
  const kept = Object.entries(entries)
    .filter(([, entry]) => now - lastActivity(entry) < TELEMETRY_KEEP_MS)
    .sort((a, b) => lastActivity(b[1]) - lastActivity(a[1]))
    .slice(0, TELEMETRY_MAX_BLOCKS)
  return Object.fromEntries(kept)
}

function loadStore(): TelemetryStore {
  if (store) return store
  store = {}
  try {
    const path = telemetryFile()
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const now = Date.now()
        const loaded: TelemetryStore = {}
        for (const [rawBlock, rawEntry] of Object.entries(parsed)) {
          const block = normalizeEgressBlock(rawBlock)
          if (!block) continue
          const entry = sanitizeTelemetry(block, rawEntry, now)
          if (entry) loaded[block] = entry
        }
        store = capStore(loaded, now)
      }
    }
  } catch {
    // A corrupt telemetry file only costs us the history, never a crash.
    store = {}
  }
  return store
}

function saveStore(): void {
  try {
    const now = Date.now()
    store = capStore(loadStore(), now)
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(telemetryFile(), JSON.stringify(store))
  } catch {
    // Best effort: in-memory state still works for this process.
  }
}

function updateEntry(
  rawBlock: string,
  now: number,
  mutate: (entry: BlockTelemetry) => void,
): void {
  const block = normalizeEgressBlock(rawBlock)
  if (!block) return
  const data = loadStore()
  let entry = data[block]
  if (!entry) {
    entry = { block, hits: 0, successes: 0, rotations: 0, firstSeenAt: now }
    data[block] = entry
  }
  mutate(entry)
  const total = entry.hits + entry.successes
  if (total > 0) entry.failureScore = entry.hits / total
  saveStore()
}

export function recordFreeLimitHit(block: string, now: number = Date.now()): void {
  updateEntry(block, now, entry => {
    entry.hits += 1
    entry.lastHitAt = now
  })
}

export function recordSuccess(block: string, now: number = Date.now()): void {
  updateEntry(block, now, entry => {
    entry.successes += 1
    entry.lastSuccessAt = now
  })
}

export function recordRotation(block: string, now: number = Date.now()): void {
  updateEntry(block, now, entry => {
    entry.rotations += 1
  })
}

/**
 * When this block last answered a request successfully (epoch ms), or
 * undefined when never observed. The refused-chat guard in egress uses it:
 * a block that succeeded moments ago is not burnt on wording alone.
 */
export function lastSuccessAtFor(block: string): number | undefined {
  const key = normalizeEgressBlock(block)
  if (!key) return undefined
  return loadStore()[key]?.lastSuccessAt
}

export function getBlockTelemetry(block: string): BlockTelemetry | undefined {
  const key = normalizeEgressBlock(block)
  if (!key) return undefined
  const entry = loadStore()[key]
  return entry ? { ...entry } : undefined
}

function entryCoolingDown(entry: BlockTelemetry | undefined, now: number): boolean {
  return entry?.cooldownUntil !== undefined && now < entry.cooldownUntil
}

/**
 * Pick the healthiest candidate block: never one that is cooling down, then
 * the lowest Laplace-smoothed hits/successes ratio, then the oldest last hit.
 * Retained for diagnostics; egress selection itself is ledger-driven (an
 * address is only ever excluded because it actually hit the free limit).
 */
export function bestNextBlock(
  candidates: string[],
  now: number = Date.now(),
): string | undefined {
  const data = loadStore()
  const seen = new Set<string>()
  let best: { block: string; ratio: number; lastHitAt: number; index: number } | undefined
  let index = 0
  for (const candidate of candidates) {
    const key = normalizeEgressBlock(candidate)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const entry = data[key]
    if (entryCoolingDown(entry, now)) continue
    const hits = entry?.hits ?? 0
    const successes = entry?.successes ?? 0
    // Laplace smoothing keeps an untouched block on par with a proven one.
    const ratio = (hits + 1) / (successes + 1)
    const lastHitAt = entry?.lastHitAt ?? 0
    const current = { block: key, ratio, lastHitAt, index }
    index += 1
    if (
      !best ||
      current.ratio < best.ratio ||
      (current.ratio === best.ratio && current.lastHitAt < best.lastHitAt)
    ) {
      best = current
    }
  }
  return best?.block
}

export function telemetrySummary(now: number = Date.now()): {
  blocks: number
  coolingDown: number
  totalHits: number
  totalSuccesses: number
} {
  const data = loadStore()
  let blocks = 0
  let coolingDown = 0
  let totalHits = 0
  let totalSuccesses = 0
  for (const entry of Object.values(data)) {
    blocks += 1
    if (entryCoolingDown(entry, now)) coolingDown += 1
    totalHits += entry.hits
    totalSuccesses += entry.successes
  }
  return { blocks, coolingDown, totalHits, totalSuccesses }
}

export async function clearTelemetry(): Promise<void> {
  store = {}
  try {
    rmSync(telemetryFile(), { force: true })
  } catch {
    // ignore: absent or already gone
  }
}

// ---------------------------------------------------------------------------
// Quota-aware pacing (token bucket per block, in memory)
// ---------------------------------------------------------------------------

export interface PacingConfig {
  capacity: number
  refillPerMinute: number
}

interface PacingBucket {
  tokens: number
  lastRefillAt: number
}

const buckets = new Map<string, PacingBucket>()

function parsePositiveEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return value
}

export function pacingConfig(): PacingConfig {
  const capacity = Math.max(1, Math.floor(parsePositiveEnv('VAPECODE_OPENHOP_PACE_CAPACITY', PACE_DEFAULT_CAPACITY)))
  const refillPerMinute = parsePositiveEnv('VAPECODE_OPENHOP_PACE_RPM', PACE_DEFAULT_RPM)
  return { capacity, refillPerMinute }
}

export function pacingEnabled(): boolean {
  // On by default (config `openhopPacing`, like the reference OpenHop pacing)
  // so a fresh shared address is not spent in one burst. Env overrides win;
  // unreadable config or tests default off so unit tests never sleep.
  const raw = process.env.VAPECODE_OPENHOP_PACING?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  if (process.env.NODE_ENV === 'test') return false
  try {
    return getGlobalConfig().openhopPacing !== false
  } catch {
    return false
  }
}

function pruneBuckets(now: number): void {
  if (buckets.size <= PACE_BUCKET_SOFT_CAP) return
  for (const [key, bucket] of buckets) {
    if (now - bucket.lastRefillAt > PACE_IDLE_PRUNE_MS) buckets.delete(key)
  }
}

function refillBucket(bucket: PacingBucket, now: number, config: PacingConfig): void {
  const elapsed = Math.max(0, now - bucket.lastRefillAt)
  if (elapsed > 0) {
    bucket.tokens = Math.min(
      config.capacity,
      bucket.tokens + (elapsed / 60_000) * config.refillPerMinute,
    )
  }
  bucket.lastRefillAt = now
}

function setBucket(key: string, config: PacingConfig, now: number): PacingBucket {
  let bucket = buckets.get(key)
  if (!bucket) {
    pruneBuckets(now)
    bucket = { tokens: config.capacity, lastRefillAt: now }
    buckets.set(key, bucket)
    return bucket
  }
  refillBucket(bucket, now, config)
  return bucket
}

function abortError(signal: AbortSignal): Error {
  const reason = (signal as any).reason
  if (reason instanceof Error) return reason
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ---------------------------------------------------------------------------
// Address pacing (port of the reference `pacing.py`)
// ---------------------------------------------------------------------------
//
// WARP/Tor/VPN exits are SHARED pools: one spent address is spent for every
// OpenHop user until the daily reset. The reference therefore paces how
// fast this machine *takes new working addresses*, counted since the last
// 01:05 UTC reset: ≥20 working → 300s gap after the last one, ≥30 → 900s,
// ≥50 → 2400s. 9 in 10 PCs never reach 20/day and never wait; the heaviest
// users spread their consumption over the day so addresses stay free for
// everyone. Custom proxies (own connections) are never paced.
//
// This complements — does not replace — the per-block token bucket above:
// the bucket limits request *rate* on one address; address pacing limits
// *pool consumption* across addresses.

const ADDRESS_PACE_FILE = 'openhop-pacing.json'
const ADDRESS_PACE_KEEP_MS = 3 * 86400 * 1000
const ADDRESS_PACE_RESET_OFFSET_SECONDS = 3900 // 01:05 UTC
// (working addresses today, seconds to leave after the last one)
const ADDRESS_PACE_STEPS: ReadonlyArray<readonly [number, number]> = [
  [20, 300],
  [30, 900],
  [50, 2400],
]
// Shared-pool modes only (reference SHARED_MODES).
const ADDRESS_PACE_SHARED_MODES = new Set(['warp', 'clean', 'tor'])

let workingAddresses: number[] | undefined

function addressPaceFile(): string {
  return join(openHopStateDir(), ADDRESS_PACE_FILE)
}

function lastDailyResetAt(now: number): number {
  const seconds = Math.floor(now / 1000)
  const reset = Math.floor(seconds / 86400) * 86400 + ADDRESS_PACE_RESET_OFFSET_SECONDS
  return (seconds >= reset ? reset : reset - 86400) * 1000
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function loadWorkingAddresses(now: number): number[] {
  if (workingAddresses) return workingAddresses
  workingAddresses = []
  try {
    const path = addressPaceFile()
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (Array.isArray(parsed)) {
        workingAddresses = parsed.filter(isFiniteTimestamp).map(v => Math.floor(v))
      }
    }
  } catch {
    workingAddresses = []
  }
  const reset = lastDailyResetAt(now)
  workingAddresses = workingAddresses.filter(at => at >= reset && now - at < ADDRESS_PACE_KEEP_MS)
  return workingAddresses
}

function saveWorkingAddresses(now: number): void {
  try {
    const list = loadWorkingAddresses(now)
    pruneWorkingAddresses(list, now)
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(addressPaceFile(), JSON.stringify(list))
  } catch {
    // Best effort: in-memory state still paces this process.
  }
}

function pruneWorkingAddresses(list: number[], now: number): void {
  const reset = lastDailyResetAt(now)
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] < reset || now - list[i] >= ADDRESS_PACE_KEEP_MS) list.splice(i, 1)
  }
}

/**
 * When the next shared address may be taken (epoch ms), or 0 when it may be
 * taken now. Mirrors `pacing.next_address_at`: steps are maxima over the
 * thresholds the today's count has crossed; counted from the LAST working
 * address taken.
 */
export function nextSharedAddressAt(mode: string, now: number = Date.now()): number {
  if (!ADDRESS_PACE_SHARED_MODES.has(mode)) return 0
  const list = loadWorkingAddresses(now)
  pruneWorkingAddresses(list, now)
  const reset = lastDailyResetAt(now)
  let count = 0
  let last = 0
  for (const at of list) {
    if (at >= reset) {
      count += 1
      if (at > last) last = at
    }
  }
  let gapSeconds = 0
  for (const [after, seconds] of ADDRESS_PACE_STEPS) {
    if (count >= after) gapSeconds = Math.max(gapSeconds, seconds)
  }
  if (!gapSeconds || !last) return 0
  const waitUntil = last + gapSeconds * 1000
  return now < waitUntil ? waitUntil : 0
}

/** Record that a new shared address really worked (the probe checked it). */
export function noteWorkingAddress(at: number = Date.now()): void {
  const list = loadWorkingAddresses(at)
  const stamp = Math.floor(at)
  if (!list.includes(stamp)) list.push(stamp)
  list.sort((a, b) => a - b)
  saveWorkingAddresses(at)
}

/** Undo a `noteWorkingAddress` whose address hit the limit right away. */
export function forgetWorkingAddress(at: number): void {
  const list = loadWorkingAddresses(at)
  const stamp = Math.floor(at)
  const index = list.indexOf(stamp)
  if (index >= 0) list.splice(index, 1)
  saveWorkingAddresses(at)
}

/** Forget every working-address stamp (cache reset). */
export function clearAddressPacing(): void {
  workingAddresses = []
  try {
    rmSync(addressPaceFile(), { force: true })
  } catch {
    // ignore: absent or already gone
  }
}

/**
 * Consume one token for `block`, waiting (bounded to 30s) when the bucket is
 * empty. Disabled pacing and unknown blocks resolve immediately.
 */
export async function paceForBlock(
  block: string,
  signal?: AbortSignal,
): Promise<{ waitedMs: number }> {
  if (!pacingEnabled()) return { waitedMs: 0 }
  if (signal?.aborted) throw abortError(signal)
  const key = normalizeEgressBlock(block)
  if (!key) return { waitedMs: 0 }
  const config = pacingConfig()
  let waitedMs = 0
  for (;;) {
    if (signal?.aborted) throw abortError(signal)
    const now = Date.now()
    const bucket = setBucket(key, config, now)
    if (bucket.tokens >= 1) {
      bucket.tokens = Math.max(0, bucket.tokens - 1)
      return { waitedMs }
    }
    const remainingBudget = PACE_MAX_WAIT_MS - waitedMs
    if (remainingBudget <= 0) {
      // Bounded wait exceeded: proceed without a token rather than stall.
      bucket.tokens = 0
      return { waitedMs }
    }
    const deficit = 1 - bucket.tokens
    const msPerToken = 60_000 / config.refillPerMinute
    const waitMs = Math.min(Math.ceil(deficit * msPerToken), remainingBudget)
    if (waitMs <= 0) {
      bucket.tokens = 0
      return { waitedMs }
    }
    await sleepAbortable(waitMs, signal)
    waitedMs += waitMs
  }
}
