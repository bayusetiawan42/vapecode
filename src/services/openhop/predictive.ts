import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isBurnedBlock,
  nextDailyResetAt,
  normalizeEgressBlock,
  openHopStateDir,
  type EgressIdentity,
} from './identity.js'
import { recordFreeLimitHit, recordSuccess } from './telemetry.js'

/**
 * Predictive pre-rotation for the OpenHop egress gateway.
 *
 * Upstream truth: an egress /64 is "used up" only once it has actually
 * answered with the free-limit error (`FreeUsageLimitError`). A block that
 * has served hundreds of successful requests but never hit that error still
 * has allowance left — the daily limit is unpublished and must not be
 * guessed locally. So this module never treats request volume as
 * exhaustion: `shouldPreRotate` is true only for blocks already in the
 * burned ledger. The per-block counters below are retained purely as
 * telemetry/diagnostics (they reset at the daily boundary) and no longer
 * drive rotation decisions. Standby preparation still happens, but only in
 * reaction to a real burn, so the next 429 can switch instantly.
 *
 * All exports fail open and never throw to callers. The module is decoupled
 * from egress via small injectable hooks so it can be wired later.
 */

const DEFAULT_BLOCK_LIMIT_ESTIMATE = 50
const DEFAULT_PREROTATE_THRESHOLD = 0.8
const DEFAULT_STANDBY_TTL_MS = 10 * 60_000
const DEFAULT_PREDICTIVE_INTERVAL_MS = 30_000
const MAX_TRACKED_BLOCKS = 100
const PREDICTIVE_FILE = 'openhop-predictive.json'

export interface BlockUsage {
  ok: number
  limit: number
  lastSeenAt: number
}

export interface StandbyIdentity {
  block: string
  address: string
  warp?: string
  colo?: string
  preparedAt: number
  expiresAt: number
}

export type BlockOutcome = 'ok' | 'limit'

export type RotationHook = () => Promise<boolean>
export type IdentityProbe = () => Promise<EgressIdentity | undefined>
export type CurrentBlockProvider = () => string | undefined

interface PredictiveFile {
  blocks: Record<string, BlockUsage>
  standby?: StandbyIdentity
}

function envNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

function blockLimitEstimate(): number {
  return Math.max(1, Math.floor(envNumber('VAPECODE_OPENHOP_BLOCK_LIMIT_ESTIMATE', DEFAULT_BLOCK_LIMIT_ESTIMATE)))
}

function preRotateThreshold(): number {
  const raw = envNumber('VAPECODE_OPENHOP_PREROTATE_THRESHOLD', DEFAULT_PREROTATE_THRESHOLD)
  return Math.min(1, Math.max(0, raw))
}

function standbyTtlMs(): number {
  return Math.floor(envNumber('VAPECODE_OPENHOP_STANDBY_TTL_MS', DEFAULT_STANDBY_TTL_MS))
}

function predictiveIntervalMs(): number {
  return Math.floor(envNumber('VAPECODE_OPENHOP_PREDICTIVE_INTERVAL_MS', DEFAULT_PREDICTIVE_INTERVAL_MS))
}

function predictiveFile(): string {
  return join(openHopStateDir(), PREDICTIVE_FILE)
}

let state: PredictiveFile | undefined
let loadedDir: string | undefined

function sanitizeUsage(value: unknown): BlockUsage | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const ok = typeof raw.ok === 'number' && Number.isFinite(raw.ok) && raw.ok >= 0 ? Math.floor(raw.ok) : 0
  const limit = typeof raw.limit === 'number' && Number.isFinite(raw.limit) && raw.limit >= 0 ? Math.floor(raw.limit) : 0
  const lastSeenAt =
    typeof raw.lastSeenAt === 'number' && Number.isFinite(raw.lastSeenAt) ? raw.lastSeenAt : 0
  return { ok, limit, lastSeenAt }
}

function sanitizeStandby(value: unknown): StandbyIdentity | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.block !== 'string' || typeof raw.address !== 'string') return undefined
  const block = normalizeEgressBlock(raw.block)
  if (!block || !raw.address) return undefined
  const preparedAt = typeof raw.preparedAt === 'number' && Number.isFinite(raw.preparedAt) ? raw.preparedAt : Date.now()
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : preparedAt
  const standby: StandbyIdentity = { block, address: raw.address, preparedAt, expiresAt }
  if (typeof raw.warp === 'string' && raw.warp) standby.warp = raw.warp
  if (typeof raw.colo === 'string' && raw.colo) standby.colo = raw.colo
  return standby
}

function pruneBlocks(blocks: Record<string, BlockUsage>): Record<string, BlockUsage> {
  const entries = Object.entries(blocks)
  if (entries.length <= MAX_TRACKED_BLOCKS) return blocks
  entries.sort((a, b) => (b[1].lastSeenAt || 0) - (a[1].lastSeenAt || 0))
  return Object.fromEntries(entries.slice(0, MAX_TRACKED_BLOCKS))
}

/**
 * Counters describe *today's* upstream window only. Anything last seen
 * before the start of the current daily window is stale: drop it so
 * yesterday's limits/successes never make a block look exhausted today.
 * The current window started at the most recent daily reset <= now.
 */
function currentWindowStart(now: number = Date.now()): number {
  const next = nextDailyResetAt(now)
  return next > now ? next - 86400_000 : next
}

function dropStaleDayBlocks(blocks: Record<string, BlockUsage>): Record<string, BlockUsage> {
  const windowStart = currentWindowStart()
  for (const [key, usage] of Object.entries(blocks)) {
    if (usage.lastSeenAt > 0 && usage.lastSeenAt < windowStart) {
      delete blocks[key]
    }
  }
  return blocks
}

function emptyState(): PredictiveFile {
  return { blocks: {} }
}

function loadState(): PredictiveFile {
  const dir = openHopStateDir()
  if (state && loadedDir === dir) return state
  state = emptyState()
  loadedDir = dir
  try {
    const path = predictiveFile()
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        const raw = parsed as Record<string, unknown>
        const blocks: Record<string, BlockUsage> = {}
        if (raw.blocks && typeof raw.blocks === 'object') {
          for (const [rawBlock, usage] of Object.entries(raw.blocks as Record<string, unknown>)) {
            const key = normalizeEgressBlock(rawBlock)
            const clean = sanitizeUsage(usage)
            if (!key || !clean) continue
            const existing = blocks[key]
            if (!existing) {
              blocks[key] = clean
            } else {
              blocks[key] = {
                ok: existing.ok + clean.ok,
                limit: existing.limit + clean.limit,
                lastSeenAt: Math.max(existing.lastSeenAt, clean.lastSeenAt),
              }
            }
          }
        }
        state.blocks = pruneBlocks(dropStaleDayBlocks(blocks))
        const standby = sanitizeStandby(raw.standby)
        if (standby && standby.expiresAt > Date.now()) state.standby = standby
      }
    }
  } catch {
    // A corrupt file only costs a fresh estimate, never a crash.
    state = emptyState()
  }
  return state
}

function saveState(): void {
  try {
    const current = loadState()
    const now = Date.now()
    const payload: PredictiveFile = { blocks: pruneBlocks(dropStaleDayBlocks(current.blocks)) }
    if (current.standby && current.standby.expiresAt > now) payload.standby = current.standby
    current.blocks = payload.blocks
    if (!payload.standby) delete current.standby
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(predictiveFile(), JSON.stringify(payload))
  } catch {
    // Best effort: the in-memory state still guards this process.
  }
}

/**
 * Estimate how much of the current block's free budget has been spent.
 * `used` counts successful requests, or the full estimated limit once the
 * block has ever answered with a free-limit error. `fraction` is capped at 1.
 */
export function estimateBlockBudget(block: string): {
  used: number
  limitEstimate: number
  fraction: number
} {
  const limitEstimate = blockLimitEstimate()
  try {
    const key = normalizeEgressBlock(block)
    if (!key) return { used: 0, limitEstimate, fraction: 0 }
    const entry = loadState().blocks[key]
    const ok = entry?.ok ?? 0
    const limitHits = entry?.limit ?? 0
    const used = limitHits > 0 ? Math.max(ok, limitEstimate) : ok
    const fraction = limitEstimate > 0 ? Math.min(1, used / limitEstimate) : 0
    return { used, limitEstimate, fraction }
  } catch {
    return { used: 0, limitEstimate, fraction: 0 }
  }
}

/** Count one request outcome against a block (normalized to its /64 key). */
export function recordBlockRequest(block: string, outcome: BlockOutcome): void {
  try {
    const key = normalizeEgressBlock(block)
    if (!key) return
    const current = loadState()
    const entry = current.blocks[key] ?? { ok: 0, limit: 0, lastSeenAt: 0 }
    if (outcome === 'limit') {
      entry.limit += 1
    } else {
      entry.ok += 1
    }
    entry.lastSeenAt = Date.now()
    current.blocks[key] = entry
    current.blocks = pruneBlocks(current.blocks)
    saveState()
    // Mirror into the cross-session telemetry ledger when available. Best
    // effort: never let a telemetry failure break a request.
    try {
      if (outcome === 'limit') recordFreeLimitHit(key)
      else recordSuccess(key)
    } catch {
      // Fail open.
    }
  } catch {
    // Fail open: telemetry loss never breaks a request.
  }
}

/**
 * True only when the block is already known burned for today (it actually
 * answered with the free-limit error). Request volume alone never qualifies:
 * a block with hundreds of successful requests still has allowance until
 * upstream says otherwise, and rotating away from it would waste a healthy
 * address. Used by the standby prep and the background loop.
 */
export function shouldPreRotate(block: string): boolean {
  try {
    const key = normalizeEgressBlock(block)
    if (!key) return false
    return isBurnedBlock(key)
  } catch {
    return false
  }
}

let rotationHook: RotationHook | undefined
let identityProbe: IdentityProbe | undefined
let currentBlockProvider: CurrentBlockProvider | undefined

export function setRotationHook(fn: RotationHook | undefined): void {
  rotationHook = fn
}

export function setIdentityProbe(fn: IdentityProbe | undefined): void {
  identityProbe = fn
}

export function setCurrentBlockProvider(fn: CurrentBlockProvider | undefined): void {
  currentBlockProvider = fn
}

/** On-demand activity predicate: when it returns false the loop must not hop. */
export type ActivityProvider = () => boolean
let activityProvider: ActivityProvider | undefined

export function setActivityProvider(fn: ActivityProvider | undefined): void {
  activityProvider = fn
}

function hasActivity(): boolean {
  try {
    // No provider wired (tests/tools importing this module directly):
    // fail open to the legacy always-on behavior.
    if (!activityProvider) return true
    return activityProvider()
  } catch {
    return true
  }
}

/**
 * Probe the current identity; if its block is near the estimated limit (or
 * `force` is set), rotate via the injected hook and probe again, storing the
 * fresh identity as a standby for the next 429. Returns undefined when no
 * hooks are installed, when rotation is not needed/failed, or on any error.
 */
export async function prepareStandby(options: { force?: boolean } = {}): Promise<StandbyIdentity | undefined> {
  try {
    if (!rotationHook || !identityProbe) return undefined
    // On-demand gate FIRST: identity probes open SOCKS connects, so even a
    // probe-only idle pass would churn the egress. A forced prep during a
    // live fetch still passes via the activity provider.
    if (!hasActivity()) return undefined
    let before: EgressIdentity | undefined
    try {
      before = await identityProbe()
    } catch {
      before = undefined
    }
    const beforeBlock = normalizeEgressBlock(before?.address)
    if (!options.force) {
      if (!beforeBlock || !shouldPreRotate(beforeBlock)) return undefined
    }
    let rotated = false
    try {
      rotated = await rotationHook()
    } catch {
      rotated = false
    }
    if (!rotated) return undefined
    let after: EgressIdentity | undefined
    try {
      after = await identityProbe()
    } catch {
      after = undefined
    }
    if (!after?.address) return undefined
    const block = normalizeEgressBlock(after.address)
    if (!block) return undefined
    // Never cache the block we just tried to leave behind.
    if (beforeBlock && block === beforeBlock) return undefined
    const now = Date.now()
    const standby: StandbyIdentity = {
      block,
      address: after.address,
      preparedAt: now,
      expiresAt: now + standbyTtlMs(),
    }
    if (after.warp) standby.warp = after.warp
    if (after.colo) standby.colo = after.colo
    const current = loadState()
    current.standby = standby
    saveState()
    return standby
  } catch {
    return undefined
  }
}

/** Return the current standby if it has not expired. */
export function getStandby(now: number = Date.now()): StandbyIdentity | undefined {
  try {
    const standby = loadState().standby
    if (!standby) return undefined
    if (standby.expiresAt <= now) return undefined
    return standby
  } catch {
    return undefined
  }
}

/** Return the current standby and clear it (call this when the 429 lands). */
export function consumeStandby(now: number = Date.now()): StandbyIdentity | undefined {
  try {
    const standby = getStandby(now)
    if (!standby) return undefined
    const current = loadState()
    delete current.standby
    saveState()
    return standby
  } catch {
    return undefined
  }
}

export function clearStandby(): void {
  try {
    const current = loadState()
    if (current.standby === undefined) return
    delete current.standby
    saveState()
  } catch {
    // Fail open.
  }
}

export function predictiveSummary(): {
  trackedBlocks: number
  standby?: StandbyIdentity
  threshold: number
} {
  const threshold = preRotateThreshold()
  try {
    const current = loadState()
    const trackedBlocks = Object.keys(current.blocks).length
    const standby = getStandby()
    return standby ? { trackedBlocks, standby, threshold } : { trackedBlocks, threshold }
  } catch {
    return { trackedBlocks: 0, threshold }
  }
}

let loopTimer: ReturnType<typeof setInterval> | undefined
let loopBusy = false

function predictiveTick(): void {
  if (loopBusy) return
  loopBusy = true
  void (async () => {
    try {
      // On-demand gate: standby prep hops WARP, so it must never run while
      // no fetch is recent. The interval itself is a cheap timestamp check.
      if (!hasActivity()) return
      if (getStandby()) return
      let raw: string | undefined
      try {
        raw = currentBlockProvider?.()
      } catch {
        raw = undefined
      }
      const block = normalizeEgressBlock(raw)
      if (!block) return
      if (!shouldPreRotate(block)) return
      await prepareStandby()
    } catch {
      // Fail open: the loop must never surface errors.
    } finally {
      loopBusy = false
    }
  })()
}

/**
 * Start a low-frequency background check that pre-warms a standby identity
 * when the current block nears its estimated limit. The timer is unref'd so
 * it never keeps the process alive.
 */
export function startPredictiveLoop(intervalMs?: number): void {
  try {
    if (loopTimer) return
    const requested = intervalMs !== undefined ? intervalMs : predictiveIntervalMs()
    const wait =
      Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_PREDICTIVE_INTERVAL_MS
    loopTimer = setInterval(predictiveTick, wait)
    const timer = loopTimer as unknown as { unref?: () => void }
    timer?.unref?.()
  } catch {
    loopTimer = undefined
  }
}

export async function stopPredictiveLoop(): Promise<void> {
  try {
    if (loopTimer) {
      clearInterval(loopTimer)
      loopTimer = undefined
    }
  } catch {
    // Fail open.
  }
}
