import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import net from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { join } from 'node:path'
import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from 'undici'
import { fastHopEnabled, findWarpCli, hopWarpFast, hopWarpOnce, repairWarpConnection } from './warp.js'
import { hopTorOnce, parseHostPort, torControlAddress } from './tor.js'
import { burnedBlockCount, clearBurnedBlocks, isBurnedBlock, isFabricatedRetryAfter, markBurnedBlock, mergeBurnedBlocks, normalizeEgressBlock, openHopRootDir, openHopStateDir, parseCloudflareTrace, providerResetAtFromResponse, sweepExpiredBurnedBlocks, type EgressIdentity } from './identity.js'
import { markPoolEntryBurned, mineEgress, pickFreshEgress, refillPool, reviveExpiredPoolBurns, verifyPoolEndpointBlock } from './pool.js'
import { isSharedBurnEnabled, noteSharedBurnSkip, reportSharedBurnHit, resetSharedBurnState, sharedBurnCanon, sharedBurnListed, sharedBurnLiveCount, sharedBurnSync } from './sharedBurn.js'
import { getWarpKeeperSnapshot, isWarpKeeperEnabled, runWarpKeeperCheck } from './warpKeeper.js'
import { getCleanEndpointSnapshot } from './cleanEndpoint.js'
import { applySharedBurnTorExclusions, getTorExcludeLastResult } from './torManager.js'
import { resolveVpnBindAddress, vpnAddressOverride } from './vpn.js'
import { ensureWireguardProxy, rotateWireguardProfile, wireguardProxyAddress } from './wireguard.js'
import { getEdgePinSnapshot, resolveEdgePinTarget } from './edgePin.js'
import {
  forgetWorkingAddress,
  lastSuccessAtFor,
  nextSharedAddressAt,
  noteWorkingAddress,
  paceForBlock,
  pacingEnabled,
  recordFreeLimitHit,
  recordRotation,
  recordSuccess,
} from './telemetry.js'
import {
  consumeStandby,
  recordBlockRequest,
  setActivityProvider,
  setCurrentBlockProvider,
  setIdentityProbe,
  setRotationHook,
  startPredictiveLoop,
  stopPredictiveLoop,
} from './predictive.js'
import {
  acquireBrokerLease,
  brokerEnabled,
  getBrokerClient,
  releaseBrokerLease,
  type BrokerLeaseHandle,
} from './broker.js'
import { getGlobalConfig } from '../../utils/settings/config.js'

const DEFAULT_WARP_SOCKS = '127.0.0.1:40000'
const DEFAULT_TOR_SOCKS = '127.0.0.1:9050'
const WARP_RECHECK_MS = 30_000
const WARP_RECOVERY_COOLDOWN_MS = 10_000
/**
 * Consecutive WARP repair/restore failures before activating the Tor safety
 * net mid-fetch (see recoverWarpProxy). Two rapid failures prove the tunnel
 * keeps flapping; traffic stops paying for repeated restore cycles.
 */
const WARP_REPAIR_FAIL_STREAK_FOR_TOR = 2
/**
 * Plain retries (no hop) a transient-network failure may spend against the
 * SAME egress before it earns a rotation. A reset socket does not prove the
 * block is exhausted — most resets are relay hiccups that a same-egress
 * retry clears, and rotating on the first one wastes a fresh address.
 */
const TRANSIENT_SAME_EGRESS_RETRIES = 2
const DEFAULT_MAX_FREE_LIMIT_ROTATIONS = 3
const DEFAULT_HOP_TRIES = 8
const TURBO_HOP_TRIES = 50
const TURBO_BASE_BUDGET_MS = 10 * 60_000
// Turbo milestone only: every this many consecutive failed rotations gets
// logged. It is NOT a terminal budget — in turbo mode nothing surfaces an
// error to the caller except the caller's own abort (Esc).
const TURBO_FAILED_ROTATION_MILESTONE = 60
// Circuit breaker for the "rotation no longer works" world: count free-limit
// hits that survive a *verified* block change (a hop that actually moved the
// egress /64). After K consecutive such survivals the upstream quota is no
// longer per-egress (per-account/device, or the public lane is gone), so
// further rotation only hammers upstream and hangs the caller. Trip once:
// return the 429 non-retryable, exactly like the FreeLimitGoActiveError
// refusal. Env VAPECODE_OPENHOP_CIRCUIT_BREAKER overrides (0 disables).
// Default 15 mirrors the reference guard: it gives up hopping only after 15
// failed WARP hops (then pauses 180s / falls back to Tor), so a few unlucky
// landings on spent-but-unreported addresses must not surface the limit.
const DEFAULT_CIRCUIT_BREAKER_LIMIT = 15
// Turbo checkpoint interval: every elapsed multiple of this gets logged
// ("still rotating, continuing"). Never a terminal budget anymore.
const DEFAULT_TURBO_MAX_ELAPSED_MS = 600_000
const DEFAULT_ROTATION_FAILURE_COOLDOWN_MS = 1500
// Failed-rotation cooldown escalation (default path only): consecutive
// failed rotations double the stampede-guard window up to this cap; any
// successful rotation resets the streak. An explicit env cooldown still
// wins verbatim (tests pin it to 0).
const ROTATION_FAILURE_COOLDOWN_MAX_MS = 30_000
/**
 * Minimum gap between two live hops (default path only; env
 * `VAPECODE_OPENHOP_MIN_HOP_GAP_MS`, 0 disables). The reference guard
 * waits 75s between hops (12s when hunting); a gateway inside a coding
 * agent cannot wait that long on the user's critical path, so the
 * default here is a gentle 1s anti-churn floor — enough to stop
 * back-to-back key rotations landing on the same draining tunnel, far
 * under the reference's values. The wait is bounded by the rotation
 * deadline and aborted with the fetch.
 */
const DEFAULT_MIN_HOP_GAP_MS = 1000
let turboFallbackLogged = false
let rotationWarpOff = false
/**
 * How a rotation attempt ended, for callers that care (predictive hook,
 * stats). Boolean return is preserved for existing callers: cooldown and
 * broker-lease contention resolve `false` with outcome `'deferred'` instead
 * of being counted as failed rotations by tight loops.
 */
export type RotationOutcome = 'rotated' | 'failed' | 'deferred' | 'warp-off'
let lastRotationOutcome: RotationOutcome | undefined

export function getLastRotationOutcome(): RotationOutcome | undefined {
  return lastRotationOutcome
}

/** State for the single in-flight shared rotation (if any). */
interface SharedRotation {
  promise: Promise<boolean>
  controller: AbortController
  waiters: number
  /** Merged deadline: a joiner may extend it, never shrink it. */
  deadlineAt: number
}
interface TraceEndpoint {
  host: string
  port: number
  path: string
  secure: boolean
}
const TRACE_ENDPOINTS: TraceEndpoint[] = [
  { host: 'opencode.ai', port: 443, path: '/cdn-cgi/trace', secure: true },
  { host: 'cloudflare.com', port: 443, path: '/cdn-cgi/trace', secure: true },
  { host: 'one.one.one.one', port: 443, path: '/cdn-cgi/trace', secure: true },
]
const DEFAULT_TRACE_TIMEOUT_MS = 4_000
const DEFAULT_PROBE_BUDGET_MS = 8_000
const DEFAULT_ROTATION_BUDGET_MS = 90_000
const DEFAULT_PROXY_WAIT_MS = 6_000
const SAME_BLOCK_RECHECK_DELAY_MS = 300
const RECENT_EVENT_LIMIT = 12
const GATEWAY_TOKEN_HEADER = 'x-openhop-token'
const GATEWAY_TOKEN = randomBytes(32).toString('base64url')
const MAX_CONNECT_EARLY_DATA_BYTES = 64 * 1024
const GATEWAY_IDLE_TIMEOUT_MS = 120_000
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  GATEWAY_TOKEN_HEADER,
])

/** Per-process token required on every gateway request/CONNECT. */
export function getOpenHopGatewayToken(): string {
  return GATEWAY_TOKEN
}

export type OpenHopEventKind = 'gateway' | 'proxy' | 'limit' | 'rotation' | 'error'

export interface OpenHopEvent {
  at: number
  kind: OpenHopEventKind
  message: string
}

export interface OpenHopStats {
  enabled: boolean
  gatewayUrl?: string
  gatewayPort?: number
  startedAt: number
  rotationMode: 'warp' | 'tor' | 'vpn' | 'custom' | 'wireguard' | 'none'
  /** Transport traffic currently rides (Tor safety net state). */
  activeTransport?: 'warp' | 'tor'
  proxyAddress?: string
  proxyAvailable: boolean | undefined
  warpCliFound: boolean
  torControlAddress: string
  fetchRequests: number
  gatewayRequests: number
  tunnelConnections: number
  gatewayErrors: number
  proxyConnections: number
  directConnections: number
  proxyFailures: number
  freeLimitHits: number
  transientErrors: number
  pendingFetches: number
  retries: number
  coalescedWaits: number
  rotationsSucceeded: number
  rotationsFailed: number
  lastRequestAt?: number
  lastLimitAt?: number
  lastRotationAt?: number
  lastRotationError?: string
  lastGiveupReason?: string
  lastEgressBlock?: string
  burnedBlocks: number
  pacing: boolean
  pacingWaits: number
  pacingWaitedMs: number
  warpKeeperEnabled: boolean
  warpKeeperConnected?: boolean
  warpKeeperLastCheckAt?: number
  warpKeeperRepairs: number
  torRelaysChecked: number
  torSharedExcluded: number
  cleanEndpointEnabled: boolean
  cleanEndpoint?: string
  cleanEndpointLatencyMs?: number
  cleanEndpointHeals: number
  edgePin: boolean
  edgePinnedEdge?: string
  edgePinLocalAddress?: string
  edgePinnedConnections: number
  sharedBurnEnabled: boolean
  sharedListedBlocks: number
  /** Fetches that waited for a per-block concurrency slot (this process). */
  concurrencyWaits?: number
  concurrencyWaitedMs?: number
  bytesUp: number
  bytesDown: number
  turbo: boolean
  maxRotations: 'infinity' | number
  hopTries: number
  rotationBudgetMs: number
  maxElapsedMs: number | null
  recent: OpenHopEvent[]
}

const moduleStartedAt = Date.now()
let gatewayStartedAt: number | undefined

const hopStats = {
  fetchRequests: 0,
  gatewayRequests: 0,
  tunnelConnections: 0,
  gatewayErrors: 0,
  proxyConnections: 0,
  directConnections: 0,
  proxyFailures: 0,
  freeLimitHits: 0,
  transientErrors: 0,
  retries: 0,
  coalescedWaits: 0,
  rotationsSucceeded: 0,
  rotationsFailed: 0,
  pacingWaits: 0,
  pacingWaitedMs: 0,
  /** Fetches that waited for a per-block concurrency slot. */
  concurrencyWaits: 0,
  concurrencyWaitedMs: 0,
  warpKeeperRepairs: 0,
  cleanEndpointHeals: 0,
  edgePinnedConnections: 0,
  /** Terminal user-visible outcomes: fetches that ultimately succeeded
   * (including after retries) vs fetches that surfaced an error. */
  userSuccesses: 0,
  userFailures: 0,
  lastRequestAt: undefined as number | undefined,
  lastLimitAt: undefined as number | undefined,
  lastRotationAt: undefined as number | undefined,
  bytesUp: 0,
  bytesDown: 0,
  recent: [] as OpenHopEvent[],
}

/** Persistent OpenHop log: ~/.vapecode/openhop.log, capped at 1 MB. */
export const OPENHOP_LOG_MAX_BYTES = 1024 * 1024
const OPENHOP_LOG_KEEP_BYTES = 512 * 1024

function openHopLogPath(): string {
  return join(openHopRootDir(), 'openhop.log')
}

let logSizeCheckedAt = 0
let logDirReady = false

function appendOpenHopLog(line: string): void {
  try {
    if (!logDirReady) {
      mkdirSync(openHopRootDir(), { recursive: true })
      logDirReady = true
    }
    const path = openHopLogPath()
    const now = Date.now()
    // Size check is throttled: at most one stat per second on this hot path.
    if (now - logSizeCheckedAt >= 1000) {
      logSizeCheckedAt = now
      try {
        if (statSync(path).size >= OPENHOP_LOG_MAX_BYTES) {
          // Keep the newest tail so the file self-heals under the cap.
          const tail = readFileSync(path, 'utf8').slice(-OPENHOP_LOG_KEEP_BYTES)
          truncateSync(path, 0)
          appendFileSync(path, tail.endsWith('\n') ? tail : `${tail}\n`)
        }
      } catch {
        // Missing file: append creates it below.
      }
    }
    appendFileSync(path, `${line}\n`)
  } catch {
    // Logging must never break a request.
  }
}

/** Read the tail of the persistent OpenHop log for the /openhop Logs tab. */
export function readOpenHopLogTail(maxBytes = OPENHOP_LOG_KEEP_BYTES): string {
  try {
    const path = openHopLogPath()
    if (!existsSync(path)) return ''
    const text = readFileSync(path, 'utf8')
    return text.length > maxBytes ? text.slice(-maxBytes) : text
  } catch {
    return ''
  }
}

function recordEvent(kind: OpenHopEventKind, message: string): void {
  const at = Date.now()
  hopStats.recent.push({ at, kind, message })
  if (hopStats.recent.length > RECENT_EVENT_LIMIT) {
    hopStats.recent.splice(0, hopStats.recent.length - RECENT_EVENT_LIMIT)
  }
  appendOpenHopLog(`[${new Date(at).toISOString()}] ${kind.padEnd(8)} ${message}`)
  if (kind === 'rotation' || kind === 'limit' || kind === 'error') {
    reportBrokerEvent(kind, message, lastEgressBlock)
  }
}

let gatewayServer: Server | undefined
let gatewayPort = 0
let gatewayStartPromise: Promise<number> | undefined
let gatewayDispatcher: Dispatcher | undefined
let dispatcherPromise: Promise<Dispatcher> | undefined
const proxyAvailability = new Map<string, { available: boolean; checkedAt: number }>()
const gatewaySockets = new Set<net.Socket>()
const upstreamSockets = new Set<net.Socket>()
/** Upstream sockets currently carrying a real client request/tunnel. A
 * rotation must never destroy these mid-request: that is what turned a
 * bystander fetch's socket into the user's `ECONNRESET ... 502`. Probes and
 * idle pooled sockets stay unclaimed and are dropped on rotation as before. */
const claimedUpstreamSockets = new Set<net.Socket>()
let proxyRoundRobin = 0
let rotationEpoch = 0
let poolEndpointOverride: string | undefined
let poolRefillTimer: ReturnType<typeof setTimeout> | undefined
let poolRefillInFlight = false
let predictiveWired = false
let brokerLedgerMergedAt = 0
let activeFetches = 0
/** Every openHopFetch call with no terminal outcome yet (awaiting headers or
 * streaming). Background rotations (predictive, pool refill) must not hop
 * WARP while this is non-zero or they sever bystander tunnels. */
let pendingFetches = 0

function hasInFlightFetches(): boolean {
  return pendingFetches > 0 || activeFetches > 0
}

/**
 * On-demand activity gate: background OpenHop work (pool refill, predictive
 * standby prep, Tor safety miner) may only run while a real fetch is in
 * flight (plus a short grace window). Without this, an idle-but-alive
 * process keeps hopping the host-global WARP tunnel forever — observed as
 * connect/disconnect churn breaking unrelated browsing. The foreground
 * fetch path is never gated: a live request may always rotate on a real
 * free-limit hit. `VAPECODE_OPENHOP_BACKGROUND=1` restores the old
 * always-on background behavior; `VAPECODE_OPENHOP_IDLE_GRACE_MS` tunes
 * the grace (0 = strict in-flight only).
 */
let lastFetchActivityAt = 0

function markFetchActivity(): void {
  lastFetchActivityAt = Date.now()
}

function backgroundEnabled(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_BACKGROUND?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

function idleGraceMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_IDLE_GRACE_MS)
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw)
  return 2_000
}

function hasRecentFetchActivity(): boolean {
  if (backgroundEnabled()) return true
  if (hasInFlightFetches()) return true
  if (lastFetchActivityAt === 0) return false
  return Date.now() - lastFetchActivityAt < idleGraceMs()
}
let rotationPromise: Promise<boolean> | undefined
/** Refcounted shared-rotation state: the underlying hop work is cancelled
 * only when every waiter has aborted (a lone fetch timing out no longer
 * leaves a zombie rotation that later applies fresh egress under strangers). */
let sharedRotation: SharedRotation | undefined
let warpRecoveryPromise: Promise<boolean> | undefined
let warpRecoveryCooldownUntil = 0
/** Consecutive failed WARP repairs since the last restore (flap detection). */
let warpRepairFailStreak = 0
let lastRotationError: string | undefined
let lastFailedRotationAt = 0
/** Consecutive failed rotations (escalates the failure cooldown; reset on success). */
let consecutiveFailedRotations = 0
/** Moment the last live hop was spent (min-hop-gap gate). */
let lastEgressHopAt = 0

// ---------------------------------------------------------------------------
// Per-block concurrency cap
// ---------------------------------------------------------------------------
//
// The reference guard is single-threaded and its chats are sequential, so
// one egress /64 never takes parallel fire. Vapecode is a coding harness:
// the main loop, parallel subagents and the background classifier all
// enter the gateway concurrently on the same /64, and the free quota —
// sized for sequential chat traffic — burns in a fraction of the time
// (all in-flight requests then 429 together). Cap in-flight attempts per
// block with a FIFO queue: excess fetches wait (abortably) instead of
// hammering the address. A slot is held for the whole attempt, including
// an SSE stream's lifetime (trackActiveResponse releases via callback).

const DEFAULT_MAX_INFLIGHT_PER_BLOCK = 3

interface BlockSemaphore {
  active: number
  waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }>
}

const blockSemaphores = new Map<string, BlockSemaphore>()

function maxInflightPerBlock(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_MAX_INFLIGHT_PER_BLOCK)
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw)
  return DEFAULT_MAX_INFLIGHT_PER_BLOCK
}

function blockSemaphore(block: string): BlockSemaphore {
  let sem = blockSemaphores.get(block)
  if (!sem) {
    sem = { active: 0, waiters: [] }
    blockSemaphores.set(block, sem)
  }
  return sem
}

/**
 * Acquire one in-flight slot for `block`, waiting FIFO when the cap is
 * reached. Resolves with the release function. The caller abort rejects
 * the wait (and dequeues) — an aborted waiter never consumes a slot.
 */
async function acquireBlockSlot(
  block: string,
  signal?: AbortSignal,
): Promise<() => void> {
  const cap = maxInflightPerBlock()
  if (cap <= 0 || !block) return () => undefined
  if (signal?.aborted) throw abortReason(signal)
  const sem = blockSemaphore(block)
  if (sem.active < cap && sem.waiters.length === 0) {
    sem.active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      sem.active -= 1
      while (sem.waiters.length > 0 && sem.active < cap) {
        const waiter = sem.waiters.shift()!
        sem.active += 1
        waiter.resolve()
      }
      if (sem.active === 0 && sem.waiters.length === 0) blockSemaphores.delete(block)
    }
  }
  const waitStartedAt = Date.now()
  await new Promise<void>((resolve, reject) => {
    const waiter = {
      resolve: () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      },
      reject: (e: unknown) => {
        signal?.removeEventListener('abort', onAbort)
        reject(e)
      },
    }
    const onAbort = () => {
      const index = sem.waiters.indexOf(waiter)
      if (index >= 0) sem.waiters.splice(index, 1)
      waiter.reject(abortReason(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    sem.waiters.push(waiter)
  })
  hopStats.concurrencyWaits += 1
  hopStats.concurrencyWaitedMs += Date.now() - waitStartedAt
  let released = false
  return () => {
    if (released) return
    released = true
    sem.active -= 1
    while (sem.waiters.length > 0 && sem.active < cap) {
      const waiter = sem.waiters.shift()!
      sem.active += 1
      waiter.resolve()
    }
    if (sem.active === 0 && sem.waiters.length === 0) blockSemaphores.delete(block)
  }
}
/**
 * Test-IP-first verdict cache, keyed by rotation epoch: like the reference
 * guard, a fresh block is probed once per hop — concurrent fetches on the
 * same epoch join the one in-flight probe (or read the cached verdict)
 * instead of each spending their own. `works` marks the epoch verified so
 * later fetches in the same epoch skip the probe entirely; a new epoch
 * (any rotation/switch) re-arms it. Epochs only ever increase, so stale
 * entries are pruned opportunistically.
 */
let probeVerdictEpoch = -1
let probeVerdict: TestIpVerdict = 'unknown'
let inflightTestProbe: { epoch: number; promise: Promise<TestIpVerdict> } | undefined

function cachedTestIpVerdict(epoch: number): TestIpVerdict | undefined {
  return probeVerdictEpoch === epoch ? probeVerdict : undefined
}

function rememberTestIpVerdict(epoch: number, verdict: TestIpVerdict): void {
  if (epoch < probeVerdictEpoch) return
  probeVerdictEpoch = epoch
  probeVerdict = verdict
}
let lastGiveupReason: string | undefined
let lastEgressBlock: string | undefined
let cachedIdentity: EgressIdentity | undefined
let cachedIdentityAt = 0
/**
 * Active transport for the safety-net state machine. `warp` is the normal
 * path; `tor` means WARP egress is exhausted and traffic rides Tor while a
 * background miner keeps hunting for a usable WARP block.
 */
let activeTransport: 'warp' | 'tor' = 'warp'
let torSafetyTimer: ReturnType<typeof setTimeout> | undefined
let torSafetyMinerInFlight = false
let torSafetyActivatedAt = 0
const IDENTITY_TTL_MS = 60_000

function trackUpstream(socket: net.Socket): net.Socket {
  upstreamSockets.add(socket)
  socket.once('close', () => {
    upstreamSockets.delete(socket)
    claimedUpstreamSockets.delete(socket)
  })
  return socket
}

/** Mark a socket as carrying a real request until it closes (or `release` runs). */
function claimUpstream(socket: net.Socket): void {
  claimedUpstreamSockets.add(socket)
}

function releaseUpstream(socket: net.Socket): void {
  claimedUpstreamSockets.delete(socket)
}

/**
 * Drop idle/probe upstream connections so the next request dials on the new
 * egress. Sockets claimed by in-flight requests are left alone to drain:
 * destroying them mid-request RSTs an unrelated fetch, which then surfaces
 * as a raw `ECONNRESET` 502 (rotation used to kill every tracked socket).
 */
function closeUpstreamSockets(): void {
  for (const socket of upstreamSockets) {
    if (claimedUpstreamSockets.has(socket)) continue
    try {
      socket.destroy()
    } catch {
      // already closed
    }
    upstreamSockets.delete(socket)
  }
}

function explicitProxyAddress(): string | undefined {
  const value =
    process.env.VAPECODE_OPENHOP_SOCKS?.trim() ||
    process.env.OPENHOP_SOCKS_PROXY?.trim()
  return value || undefined
}

function defaultWarpSocks(): string {
  return process.env.VAPECODE_OPENHOP_WARP_SOCKS?.trim() || DEFAULT_WARP_SOCKS
}

type RotationMode = 'warp' | 'tor' | 'vpn' | 'custom' | 'wireguard' | 'none'

function explicitRotationMode(): RotationMode | undefined {
  const explicit = process.env.VAPECODE_OPENHOP_ROTATION?.trim().toLowerCase()
  if (
    explicit === 'tor' ||
    explicit === 'warp' ||
    explicit === 'vpn' ||
    explicit === 'custom' ||
    explicit === 'wireguard' ||
    explicit === 'none'
  ) {
    return explicit
  }
  if (explicit === 'off' || explicit === 'disabled' || explicit === 'false') return 'none'
  if (process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim()) return 'tor'
  const configured = configuredEgressMode()
  if (configured) return configured
  if (customProxyAddresses().length > 0) return 'custom'
  return undefined
}

export function isOpenHopTorFallbackEnabled(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_TOR_FALLBACK?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  try {
    // Default on (like the reference guard's WARP→Tor chain): when the
    // shared WARP pool is exhausted today, Tor exits are the second pool
    // instead of surfacing the limit. Explicit config false still wins.
    return getGlobalConfig().openhopTorFallback !== false
  } catch {
    return true
  }
}

/**
 * Transport traffic currently rides. The safety-net state machine owns this
 * once Tor fallback is enabled and activated; an explicit rotation mode
 * (env/config tor) always wins over the state machine. The
 * TOR_CONTROL-implies-tor rule is deliberately NOT an explicit user choice
 * when WARP is installed and fallback is on — that combination means
 * "WARP primary, Tor available", which is exactly the safety-net setup.
 */
function safetyNetEligible(): boolean {
  if (!isOpenHopTorFallbackEnabled()) return false
  const raw = process.env.VAPECODE_OPENHOP_ROTATION?.trim().toLowerCase()
  if (raw) return false
  return activeTransport === 'tor' || Boolean(findWarpCli())
}

function effectiveTransport(): 'warp' | 'tor' {
  const explicit = explicitRotationMode()
  if (explicit === 'tor' && !safetyNetEligible()) return 'tor'
  if (explicit === 'warp') return 'warp'
  return activeTransport
}

function customProxyAddresses(): string[] {
  let raw = process.env.VAPECODE_OPENHOP_CUSTOM_PROXY?.trim()
  if (!raw) {
    try {
      raw = getGlobalConfig().openhopCustomProxy?.trim()
    } catch {
      raw = undefined
    }
  }
  return (raw ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
}

function configuredEgressMode():
  | 'warp'
  | 'tor'
  | 'vpn'
  | 'custom'
  | 'wireguard'
  | 'none'
  | undefined {
  let raw = process.env.VAPECODE_OPENHOP_EGRESS_MODE?.trim().toLowerCase()
  if (!raw) {
    try {
      raw = getGlobalConfig().openhopEgressMode?.trim().toLowerCase()
    } catch {
      raw = undefined
    }
  }
  if (
    raw === 'warp' ||
    raw === 'tor' ||
    raw === 'vpn' ||
    raw === 'custom' ||
    raw === 'wireguard' ||
    raw === 'none'
  ) {
    return raw
  }
  return undefined
}

function vpnProxyAddress(): string {
  const hint = vpnAddressOverride() || 'auto'
  return `vpn://${hint}`
}

export function resolveEgressProxyAddresses(): string[] {
  if (!isOpenHopDisabled()) {
    const mode = rotationMode()
    if (mode === 'custom') {
      const custom = customProxyAddresses()
      if (custom.length > 0) return custom
    }
    if (mode === 'vpn') return [vpnProxyAddress()]
    if (mode === 'wireguard') return [wireguardProxyAddress()]
  }
  const explicit = explicitProxyAddress()
  if (explicit) {
    const list = explicit
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean)
    if (list.length > 0) return list
  }
  // No explicit proxy: the active transport decides. This is what makes the
  // Tor safety net carry real traffic instead of only hopping Tor circuits
  // while requests still leave via WARP.
  return [effectiveTransport() === 'tor' ? DEFAULT_TOR_SOCKS : defaultWarpSocks()]
}

export function resolveEgressProxyAddress(): string {
  return resolveEgressProxyAddresses()[0]
}

function selectedProxyAddress(): string {
  if (poolEndpointOverride) return poolEndpointOverride
  const list = resolveEgressProxyAddresses()
  return list[proxyRoundRobin % list.length]
}

function getProxyAvailable(): boolean | undefined {
  return proxyAvailability.get(selectedProxyAddress())?.available
}

export function getEgressRotationEpoch(): number {
  return rotationEpoch
}

// ---------------------------------------------------------- shared burn list

/**
 * True when the shared burn list (other OpenHop users today) already used this
 * block. Skipped addresses are logged and counted at most once per hour, like
 * the reference client. Never counts list hits that are disabled.
 */
const sharedSkipNoted = new Map<string, number>()
function isSharedBurned(block: string, now: number = Date.now()): boolean {
  if (!sharedBurnListed(block, now)) return false
  const key = sharedBurnCanon(block)
  if (key && now - (sharedSkipNoted.get(key) ?? 0) > 3_600_000) {
    sharedSkipNoted.set(key, now)
    noteSharedBurnSkip(1, now)
    recordEvent('limit', `Shared burn list: ${block} was already used up today by another OpenHop user — skipping it`)
  }
  return true
}

function isBurnedOrShared(block: string, now: number = Date.now()): boolean {
  return isBurnedBlock(block, now) || isSharedBurned(block, now)
}

export function isOpenHopDisabled(): boolean {
  return (
    process.env.VAPECODE_OPENHOP_DISABLE === '1' ||
    process.env.VAPECODE_OPENHOP_DISABLE === 'true'
  )
}

export function isOpenHopTurboModeEnabled(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_TURBO?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  try {
    return getGlobalConfig().openhopTurboMode !== false
  } catch {
    // getGlobalConfig() throws before enableConfigs() runs in standalone
    // scripts/tests. The config default is turbo ON, so a config-read failure
    // must not silently downgrade to the bounded legacy mode; scripts/tests
    // that need the old behavior opt out via VAPECODE_OPENHOP_TURBO=0.
    if (!turboFallbackLogged) {
      turboFallbackLogged = true
      recordEvent(
        'error',
        'OpenHop turbo mode: global config unreadable — defaulting to ON (set VAPECODE_OPENHOP_TURBO=0 to opt out)',
      )
    }
    return true
  }
}

function isBunRuntime(): boolean {
  return process.versions.bun !== undefined
}

function stripIpv6Brackets(host: string): string {
  return host.length >= 2 && host.startsWith('[') && host.endsWith(']')
    ? host.slice(1, -1)
    : host
}

function ipv6ToBuffer(host: string): Buffer {
  let working = host.split('%')[0]
  const lastColon = working.lastIndexOf(':')
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const octets = working.slice(lastColon + 1).split('.').map(Number)
    if (
      octets.length === 4 &&
      octets.every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ) {
      const high = ((octets[0] << 8) | octets[1]).toString(16)
      const low = ((octets[2] << 8) | octets[3]).toString(16)
      working = `${working.slice(0, lastColon + 1)}${high}:${low}`
    }
  }
  const doubleColon = working.indexOf('::')
  let groups: string[]
  if (doubleColon !== -1) {
    if (working.indexOf('::', doubleColon + 2) !== -1) {
      throw new Error(`Invalid IPv6 address: ${host}`)
    }
    const left = working.slice(0, doubleColon)
    const right = working.slice(doubleColon + 2)
    const leftGroups = left ? left.split(':') : []
    const rightGroups = right ? right.split(':') : []
    const missing = 8 - leftGroups.length - rightGroups.length
    if (missing < 1) throw new Error(`Invalid IPv6 address: ${host}`)
    groups = [...leftGroups, ...Array<string>(missing).fill('0'), ...rightGroups]
  } else {
    groups = working.split(':')
  }
  if (groups.length !== 8) throw new Error(`Invalid IPv6 address: ${host}`)
  const buffer = Buffer.alloc(16)
  for (let index = 0; index < 8; index++) {
    const group = groups[index]
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      throw new Error(`Invalid IPv6 address: ${host}`)
    }
    buffer.writeUInt16BE(Number.parseInt(group, 16), index * 2)
  }
  return buffer
}

class SocketReader {
  private buffer = Buffer.alloc(0)
  private waiters: Array<{
    length: number
    resolve: (value: Buffer) => void
    reject: (error: Error) => void
  }> = []
  private error: Error | undefined
  private ended = false
  private readonly onData = (chunk: Buffer) => {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.flush()
  }
  private readonly onError = (error: Error) => {
    this.error = error
    this.rejectAll(error)
  }
  private readonly onClose = () => {
    this.ended = true
    this.rejectAll(new Error('SOCKS connection closed'))
  }

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0]
      if (this.buffer.length < waiter.length) return
      this.waiters.shift()
      const value = this.buffer.subarray(0, waiter.length)
      this.buffer = this.buffer.subarray(waiter.length)
      waiter.resolve(value)
    }
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  read(length: number): Promise<Buffer> {
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.reject(new Error('SOCKS connection closed'))
    if (this.buffer.length >= length) {
      const value = this.buffer.subarray(0, length)
      this.buffer = this.buffer.subarray(length)
      return Promise.resolve(value)
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ length, resolve, reject })
    })
  }

  detach(): void {
    this.socket.off('data', this.onData)
    this.socket.off('error', this.onError)
    this.socket.off('close', this.onClose)
    this.socket.pause()
    if (this.buffer.length > 0) {
      this.socket.unshift(this.buffer)
      this.buffer = Buffer.alloc(0)
    }
  }
}

async function connectDirect(
  host: string,
  port: number,
  signal?: AbortSignal,
  options?: { localAddress?: string },
): Promise<net.Socket> {
  if (signal?.aborted) throw abortReason(signal)
  return await new Promise((resolve, reject) => {
    const socket = net.connect({
      host,
      port,
      ...(options?.localAddress ? { localAddress: options.localAddress } : {}),
    })
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = () => {
      socket.destroy()
      fail(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      socket.destroy()
      fail(new Error(`Timed out connecting to ${host}:${port}`))
    }, 15_000)
    socket.once('connect', () => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      cleanup()
      resolve(socket)
    })
    socket.once('error', error => {
      fail(error)
    })
  })
}

async function connectViaSocks5(
  proxy: string,
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  throwIfAborted(signal)
  const address = parseHostPort(proxy, 1080)
  const socket = await connectDirect(address.host, address.port, signal)
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    const reason = signal ? abortReason(signal) : new DOMException('Aborted', 'AbortError')
    socket.destroy(reason instanceof Error ? reason : new Error(String(reason)))
  }
  try {
    throwIfAborted(signal)
    signal?.addEventListener('abort', onAbort, { once: true })
    const reader = new SocketReader(socket)
    handshakeTimer = setTimeout(() => {
      socket.destroy(new Error(`SOCKS5 handshake with ${proxy} timed out`))
    }, 10_000)
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    const method = await reader.read(2)
    if (method[0] !== 0x05 || method[1] !== 0x00) {
      throw new Error('SOCKS5 proxy rejected the no-auth method')
    }

    const normalizedHost = stripIpv6Brackets(host)
    const hostBuffer = Buffer.from(normalizedHost, 'utf8')
    const ipVersion = net.isIP(normalizedHost)
    const atyp = ipVersion === 4 ? 0x01 : ipVersion === 6 ? 0x04 : 0x03
    let addressPart: Buffer
    if (ipVersion === 4) {
      addressPart = Buffer.from(normalizedHost.split('.').map(part => Number(part)))
    } else if (ipVersion === 6) {
      addressPart = ipv6ToBuffer(normalizedHost)
    } else {
      if (hostBuffer.length > 255) throw new Error('SOCKS5 target hostname is too long')
      addressPart = Buffer.concat([Buffer.from([hostBuffer.length]), hostBuffer])
    }
    const request = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, atyp]),
      addressPart,
      Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    ])
    socket.write(request)
    const reply = await reader.read(4)
    if (reply[0] !== 0x05 || reply[1] !== 0x00) {
      throw new Error(`SOCKS5 connect failed with code ${reply[1]}`)
    }
    const replyAtyp = reply[3]
    if (replyAtyp === 0x01) await reader.read(4 + 2)
    else if (replyAtyp === 0x04) await reader.read(16 + 2)
    else if (replyAtyp === 0x03) {
      const length = (await reader.read(1))[0]
      await reader.read(length + 2)
    } else {
      throw new Error(`SOCKS5 proxy returned unsupported address type ${replyAtyp}`)
    }
    reader.detach()
    return socket
  } catch (error) {
    socket.destroy()
    if (signal?.aborted) throw abortReason(signal)
    throw error
  } finally {
    if (handshakeTimer) clearTimeout(handshakeTimer)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function probeSocks5Proxy(
  proxyAddress: string,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal)
  const address = parseHostPort(proxyAddress, 40000)
  let socket: net.Socket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    const reason = signal ? abortReason(signal) : new DOMException('Aborted', 'AbortError')
    socket?.destroy(reason instanceof Error ? reason : new Error(String(reason)))
  }
  try {
    socket = await connectDirect(address.host, address.port, signal)
    signal?.addEventListener('abort', onAbort, { once: true })
    const reader = new SocketReader(socket)
    timer = setTimeout(() => {
      socket?.destroy(new Error(`SOCKS5 handshake with ${proxyAddress} timed out`))
    }, 2_000)
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    const method = await reader.read(2)
    reader.detach()
    return method[0] === 0x05 && method[1] === 0x00
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal)
    return false
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    socket?.destroy()
  }
}

async function warpIsAvailable(
  proxyAddress: string = selectedProxyAddress(),
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal)
  const now = Date.now()
  const cached = proxyAvailability.get(proxyAddress)
  if (cached && now - cached.checkedAt < WARP_RECHECK_MS) {
    return cached.available
  }
  const address = parseHostPort(proxyAddress, 40000)
  let available: boolean
  try {
    const socket = await connectDirect(address.host, address.port, signal)
    socket.destroy()
    available = true
  } catch (error) {
    if (signal?.aborted) throw error
    available = false
  }
  proxyAvailability.set(proxyAddress, { available, checkedAt: now })
  return available
}

function hasExplicitEgressProxy(): boolean {
  if (explicitProxyAddress()) return true
  const mode = explicitRotationMode()
  return (
    mode === 'warp' ||
    mode === 'tor' ||
    mode === 'vpn' ||
    mode === 'custom' ||
    mode === 'wireguard'
  )
}

function canRepairWarpProxy(proxyAddress: string): boolean {
  if (isOpenHopDisabled()) return false
  if (rotationMode() !== 'warp') return false
  if (explicitProxyAddress()) return false
  if (proxyAddress !== defaultWarpSocks()) return false
  return Boolean(findWarpCli())
}

/**
 * Bring the default WARP tunnel back when the local proxy port stops answering.
 * Single-flight and cooled down after a failed attempt so a failed daemon
 * cannot spawn a storm of reconnects; the underlying install is never reset.
 */
async function recoverWarpProxy(
  forceReconnect: boolean,
  signal?: AbortSignal,
  opts?: { fromRotation?: boolean },
): Promise<boolean> {
  // A rotation already in flight must not suppress the one repair that can
  // unblock it when the proxy itself is down; {fromRotation} skips only the
  // rotationPromise check. Single-flight (warpRecoveryPromise) and the
  // cooldown after a failed attempt still apply, and repair never starts a
  // rotation of its own.
  if (isOpenHopDisabled() || (rotationPromise && !opts?.fromRotation)) return false
  if (warpRecoveryPromise) {
    try {
      return await raceWithAbort(warpRecoveryPromise, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      return false
    }
  }
  if (Date.now() < warpRecoveryCooldownUntil) return false

  const proxyAddress = defaultWarpSocks()
  const attempt = (async () => {
    recordEvent(
      'proxy',
      `WARP proxy ${proxyAddress} unavailable — restoring WARP connection`,
    )
    // Repair disconnects/reconnects the host-global tunnel, so outside an
    // ongoing rotation it must hold the same broker lease as rotation and
    // pool refill. During a rotation the rotator already holds that lease
    // in this process ({fromRotation}), so no second acquisition happens.
    // Contention is a deferral, not a failure: it must not arm the repair
    // cooldown below.
    let lease: BrokerLeaseHandle | undefined
    let contended = false
    try {
      if (!opts?.fromRotation) {
        const leaseResult = await acquireBrokerLease('warp-repair', 120_000)
        if (leaseResult.status === 'acquired') {
          lease = leaseResult.handle
        } else if (leaseResult.status === 'contended') {
          contended = true
          throw new Error('another session is rotating/repairing the egress right now')
        }
        // disabled/unavailable: proceed unleased (fail-open).
      }
      const result = await repairWarpConnection({
        forceReconnect,
        proxyPort: 40000,
      })
      if (!result.ok) {
        throw new Error(result.output || 'WARP did not reconnect')
      }
      const ready = await waitForEgressProxy(proxyAddress)
      if (!ready) {
        throw new Error(`WARP proxy ${proxyAddress} still unreachable after reconnect`)
      }
      proxyAvailability.set(proxyAddress, { available: true, checkedAt: Date.now() })
      warpRecoveryCooldownUntil = 0
      warpRepairFailStreak = 0
      recordEvent('proxy', `WARP proxy ${proxyAddress} restored`)
      return true
    } catch (error: any) {
      if (!contended) {
        warpRecoveryCooldownUntil = Date.now() + WARP_RECOVERY_COOLDOWN_MS
        warpRepairFailStreak += 1
      }
      recordEvent(
        'proxy',
        `WARP proxy ${proxyAddress} repair failed: ${error?.message ?? String(error)}`,
      )
      return false
    } finally {
      await releaseBrokerLease(lease)
    }
  })()
  warpRecoveryPromise = attempt
  void attempt.finally(() => {
    if (warpRecoveryPromise === attempt) warpRecoveryPromise = undefined
  })
  try {
    return await raceWithAbort(attempt, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    return false
  }
}

function isOpenCodeHost(host: string): boolean {
  const normalized = stripIpv6Brackets(host.trim().toLowerCase()).replace(/\.$/, '')
  return (
    normalized === 'opencode.ai' ||
    normalized.endsWith('.opencode.ai') ||
    normalized === 'opencode.com' ||
    normalized.endsWith('.opencode.com')
  )
}

interface EgressCandidate {
  address: string
  mode: 'warp' | 'tor'
}

/**
 * Ordered egress candidates for failover. Explicit SOCKS entries win; otherwise
 * the active transport is primary and the other one joins as fallback. Tor is
 * always a candidate now because the App provides it itself (managed Tor,
 * torManager) — a WARP outage must fail over to Tor instead of falling back to
 * a direct connection. The skip-Tor opt-out still removes it entirely.
 */
function egressPoolCandidates(): EgressCandidate[] {
  const explicit = explicitProxyAddress()
  if (explicit) {
    return explicit
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean)
      .map(address => {
        const { port } = parseHostPort(address, 40000)
        const mode: 'warp' | 'tor' = port === 9050 || port === 9150 ? 'tor' : 'warp'
        return { address, mode }
      })
  }
  const skipTor =
    (process.env.VAPECODE_SKIP_TOR ?? process.env.VAPECODE_TOR_SKIP)?.trim().toLowerCase()
  const torSkipped = skipTor === '1' || skipTor === 'true' || skipTor === 'yes' || skipTor === 'on'
  if (effectiveTransport() === 'tor' && !torSkipped) {
    return [{ address: DEFAULT_TOR_SOCKS, mode: 'tor' }]
  }
  const candidates: EgressCandidate[] = [{ address: defaultWarpSocks(), mode: 'warp' }]
  if (!torSkipped) {
    candidates.push({ address: DEFAULT_TOR_SOCKS, mode: 'tor' })
  }
  return candidates
}

function probeEgressAddress(address: string, timeoutMs: number): Promise<boolean> {
  const { host, port } = parseHostPort(address, 40000)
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
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Probe every candidate in parallel and return the index of the first live one
 * in preference order. Returns -1 when none answer.
 */
async function selectHealthyEgress(): Promise<number> {
  const candidates = egressPoolCandidates()
  if (candidates.length === 0) return -1
  const probes = await Promise.all(
    candidates.map(candidate => probeEgressAddress(candidate.address, 1500)),
  )
  return probes.findIndex(ok => ok)
}

async function connectEgress(
  host: string,
  port: number,
  signal?: AbortSignal,
  forceProxy = false,
): Promise<net.Socket> {
  throwIfAborted(signal)
  // VPN mode binds the outbound socket to the VPN adapter address: traffic
  // leaves through the VPN without changing any system route. No proxy hop.
  if (!isOpenHopDisabled() && rotationMode() === 'vpn') {
    const bindAddress = await resolveVpnBindAddress()
    if (!bindAddress) {
      hopStats.proxyFailures += 1
      recordEvent('proxy', 'VPN mode: no VPN adapter address found — refusing direct egress')
      throw new Error(
        `Egress proxy ${vpnProxyAddress()} is unavailable: no VPN adapter address found (connect the VPN or set VAPECODE_OPENHOP_VPN_ADDRESS)`,
      )
    }
    const socket = await connectDirect(host, port, signal, { localAddress: bindAddress })
    hopStats.proxyConnections += 1
    return trackUpstream(socket)
  }
  // IPv6 edge pinning (opt-in): OpenCode hosts connect straight to a pinned
  // Cloudflare edge IPv6 from the chosen local IPv6 address, bypassing the
  // proxy chain for those hosts.
  if (!isOpenHopDisabled() && rotationMode() !== 'vpn') {
    const pinned = await resolveEdgePinTarget(host).catch(() => undefined)
    if (pinned) {
      const socket = await connectDirect(
        pinned.address,
        port,
        signal,
        pinned.localAddress ? { localAddress: pinned.localAddress } : undefined,
      )
      hopStats.edgePinnedConnections += 1
      return trackUpstream(socket)
    }
  }
  // WireGuard mode rides wireproxy's local SOCKS5 listener: make sure the
  // selected profile's wireproxy is running before probing the proxy port.
  if (!isOpenHopDisabled() && rotationMode() === 'wireguard') {
    await ensureWireguardProxy().catch(() => undefined)
  }
  let proxyAddress = selectedProxyAddress()
  const failClosed = forceProxy || hasExplicitEgressProxy() || isOpenCodeHost(host)
  let proxyAvailable = false

  if (!isOpenHopDisabled()) {
    proxyAvailable = await warpIsAvailable(proxyAddress, signal)
    if (!proxyAvailable) {
      // Tor is in the candidate chain ahead of any direct fallback below:
      // a dead WARP proxy must never be answered with a direct connection
      // while Tor is available (the App provides Tor itself).
      const healthy = await selectHealthyEgress()
      const candidate = healthy >= 0 ? egressPoolCandidates()[healthy] : undefined
      if (candidate) {
        proxyAddress = candidate.address
        proxyRoundRobin = healthy
        proxyAvailability.set(proxyAddress, { available: true, checkedAt: Date.now() })
        recordEvent('proxy', `Failed over to ${proxyAddress} (${candidate.mode})`)
        proxyAvailable = true
      }
    }
    // A freshly booted or briefly stalled WARP daemon can refuse the proxy
    // port before any request can rotate; restore the tunnel before failing closed.
    if (!proxyAvailable && canRepairWarpProxy(proxyAddress)) {
      proxyAvailable = await recoverWarpProxy(true, signal)
    }
    // Flapping WARP (rapid repair failures) or a still-dead primary with Tor
    // standing by: activate the Tor safety net mid-connect so this request
    // rides Tor instead of paying for more restore cycles — and never direct.
    if (
      !proxyAvailable &&
      effectiveTransport() === 'warp' &&
      !explicitProxyAddress() &&
      (warpRepairFailStreak >= WARP_REPAIR_FAIL_STREAK_FOR_TOR || torSafetyCanActivate())
    ) {
      if (await activateTorSafetyNet()) {
        proxyAddress = selectedProxyAddress()
        proxyAvailable = await probeSocks5Proxy(proxyAddress, signal).catch(() => false)
      }
    }
  }

  if (proxyAvailable) {
    let lastError: unknown
    let hopeless = false
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const socket = await connectViaSocks5(proxyAddress, host, port, signal)
        hopStats.proxyConnections += 1
        return trackUpstream(socket)
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
        const outrightDead =
          error instanceof Error &&
          /unavailable|refusing direct egress|not accepting connections/.test(error.message)
        if (attempt === 0 && canRepairWarpProxy(proxyAddress) && !outrightDead) {
          if (await recoverWarpProxy(true, signal)) continue
        }
        hopeless = true
        break
      }
    }
    if (hopeless) {
      // Primary proxy is dead end-to-end: activate the Tor safety net and
      // ride Tor for this request. Direct egress is the LAST resort — only
      // when Tor cannot activate either (or the user opted out with
      // VAPECODE_SKIP_TOR / a fail-closed explicit proxy).
      proxyAvailability.set(proxyAddress, { available: false, checkedAt: Date.now() })
      hopStats.proxyFailures += 1
      if (
        !explicitProxyAddress() &&
        effectiveTransport() === 'warp' &&
        (await activateTorSafetyNet())
      ) {
        proxyAddress = selectedProxyAddress()
        try {
          const socket = await connectViaSocks5(proxyAddress, host, port, signal)
          hopStats.proxyConnections += 1
          return trackUpstream(socket)
        } catch (torError) {
          if (signal?.aborted) throw torError
          lastError = torError
        }
      }
      if (failClosed) {
        recordEvent('proxy', `Proxy ${proxyAddress} unreachable — refusing direct egress`)
        throw new Error(
          `Egress proxy ${proxyAddress} is unreachable: ${(lastError as any)?.message ?? String(lastError)}`,
        )
      }
      recordEvent('proxy', `Proxy ${proxyAddress} unreachable — using direct egress`)
    }
  } else if (failClosed) {
    hopStats.proxyFailures += 1
    recordEvent('proxy', `Proxy ${proxyAddress} unavailable — refusing direct egress`)
    throw new Error(`Egress proxy ${proxyAddress} is unavailable`)
  }
  throwIfAborted(signal)
  const socket = await connectDirect(host, port, signal)
  hopStats.directConnections += 1
  return trackUpstream(socket)
}

function traceTimeoutMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_TRACE_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TRACE_TIMEOUT_MS
}

function probeBudgetMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_PROBE_BUDGET_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PROBE_BUDGET_MS
}

function traceEndpoints(): TraceEndpoint[] {
  const override = process.env.VAPECODE_OPENHOP_TRACE_URL?.trim()
  if (override) {
    try {
      const url = new URL(override)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        const secure = url.protocol === 'https:'
        const port = url.port ? Number(url.port) : secure ? 443 : 80
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          return [{
            host: url.hostname,
            port,
            path: `${url.pathname}${url.search}` || '/cdn-cgi/trace',
            secure,
          }]
        }
      }
    } catch {
      // Malformed override: keep the default trace endpoints.
    }
  }
  return TRACE_ENDPOINTS
}

function traceOnce(
  endpoint: TraceEndpoint,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  return new Promise(resolve => {
    let settled = false
    let socket: net.Socket | undefined
    let tlsSocket: ReturnType<typeof tlsConnect> | undefined
    const finish = (text?: string) => {
      if (settled) return
      settled = true
      try {
        tlsSocket?.destroy()
      } catch {
        // already closed
      }
      try {
        socket?.destroy()
      } catch {
        // already closed
      }
      resolve(text)
    }
    const timer = setTimeout(() => finish(undefined), traceTimeoutMs())
    const done = (text?: string) => {
      clearTimeout(timer)
      finish(text)
    }
    const issueRequest = (connection: net.Socket) => {
      const hostHeader =
        endpoint.port === 443 || endpoint.port === 80
          ? endpoint.host
          : `${endpoint.host}:${endpoint.port}`
      // connectViaSocks5 detaches its reader with socket.pause(); resume so
      // response bytes flow once httpRequest attaches its data listeners.
      connection.resume()
      // The connection already carries the right transport (plain socket for
      // http:, TLS socket for https:), so issue plain HTTP/1.1 framing over it.
      // httpsRequest would try to wrap the already-TLS socket a second time.
      const req = httpRequest(
        {
          host: endpoint.host,
          port: endpoint.port,
          path: endpoint.path,
          method: 'GET',
          headers: { host: hostHeader, 'user-agent': 'vapecode-openhop-probe' },
          createConnection: () => connection as any,
        },
        response => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', chunk => {
            body += chunk
            if (body.length > 4096) response.destroy()
          })
          response.on('end', () => done(body))
          response.on('error', () => done(undefined))
        },
      )
      req.on('error', () => done(undefined))
      req.end()
    }
    void (async () => {
      try {
        socket = await connectEgress(endpoint.host, endpoint.port, signal, true)
        if (settled) {
          socket.destroy()
          return
        }
        if (!endpoint.secure) {
          issueRequest(socket)
          return
        }
        tlsSocket = tlsConnect({
          socket,
          servername: net.isIP(endpoint.host) ? undefined : endpoint.host,
        })
        tlsSocket.once('error', () => done(undefined))
        tlsSocket.once('secureConnect', () => issueRequest(tlsSocket as any))
      } catch {
        done(undefined)
      }
    })()
  })
}

/**
 * The address OpenCode's traffic actually leaves with, measured through the same
 * egress path as the request. `warp: 'off'` means WARP is "connected" but the
 * traffic still leaves on the real address — rotating then changes nothing.
 */
export async function probeEgressIdentity(
  signal?: AbortSignal,
): Promise<EgressIdentity | undefined> {
  const deadline = Date.now() + probeBudgetMs()
  for (const endpoint of traceEndpoints()) {
    throwIfAborted(signal)
    if (Date.now() >= deadline) break
    const body = await traceOnce(endpoint, signal)
    if (!body) continue
    const identity = parseCloudflareTrace(body)
    if (identity) return identity
  }
  return undefined
}

function parsePortNumber(raw: string): number {
  if (!/^\d{1,5}$/.test(raw)) throw new Error(`Invalid port: ${raw}`)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${raw}`)
  }
  return port
}

function validateHostname(host: string): string {
  const value = stripIpv6Brackets(host.trim())
  if (!value || /[\s\0\r\n/\\@?#]/.test(value) || value.length > 253) {
    throw new Error(`Invalid host: ${host}`)
  }
  return value
}

function parseConnectTarget(url: string): { host: string; port: number } {
  const raw = url.trim()
  const ipv6 = raw.match(/^\[([^\]]+)\]:(\d+)$/)
  if (ipv6) {
    return { host: validateHostname(ipv6[1]), port: parsePortNumber(ipv6[2]) }
  }
  if (raw.includes('[') || raw.includes(']')) {
    throw new Error(`Invalid CONNECT target: ${url}`)
  }
  const index = raw.lastIndexOf(':')
  if (index <= 0) throw new Error(`Invalid CONNECT target: ${url}`)
  const host = validateHostname(raw.slice(0, index))
  if (host.includes(':')) throw new Error(`Invalid CONNECT target: ${url}`)
  return { host, port: parsePortNumber(raw.slice(index + 1)) }
}

function parseGatewayTarget(rawUrl: string): URL {
  let target: URL
  try {
    target = new URL(rawUrl)
  } catch {
    throw new Error('Invalid gateway target URL')
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`Unsupported gateway target protocol: ${target.protocol}`)
  }
  if (target.username || target.password) {
    throw new Error('Gateway targets must not embed credentials')
  }
  const host = validateHostname(target.hostname)
  if (!host) throw new Error('Gateway target host is empty')
  return target
}

function allowedPrivateTargets(): boolean {
  const value = process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

function allowlistedTargets(): string[] {
  return (process.env.VAPECODE_OPENHOP_ALLOW_TARGETS ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean)
}

function isAllowlistedTarget(host: string, port: number): boolean {
  if (allowedPrivateTargets()) return true
  const normalized = stripIpv6Brackets(host).toLowerCase()
  for (const entry of allowlistedTargets()) {
    if (entry === normalized || entry === `${normalized}:${port}`) return true
    if (entry === `[${normalized}]:${port}`) return true
  }
  return false
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true
  }
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase().split('%')[0]
  if (lower === '::' || lower === '::1') return true
  // IPv4-mapped/embedded forms such as ::ffff:127.0.0.1.
  const mapped = lower.match(/^::ffff:(.+)$/)
  if (mapped) {
    const tail = mapped[1]
    if (net.isIP(tail) === 4) return isPrivateIPv4(tail)
    const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hex) {
      const high = Number.parseInt(hex[1], 16)
      const low = Number.parseInt(hex[2], 16)
      const octets = [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
      return isPrivateIPv4(octets)
    }
  }
  const first = lower.split(':')[0]
  const firstHextet = Number.parseInt(first || '0', 16)
  if (!Number.isFinite(firstHextet)) return true
  // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast.
  if ((firstHextet & 0xfe00) === 0xfc00) return true
  if ((firstHextet & 0xffc0) === 0xfe80) return true
  if ((firstHextet & 0xff00) === 0xff00) return true
  return false
}

function isPrivateAddress(address: string): boolean {
  const normalized = stripIpv6Brackets(address.split('%')[0])
  const version = net.isIP(normalized)
  if (version === 4) return isPrivateIPv4(normalized)
  if (version === 6) return isPrivateIPv6(normalized)
  return false
}

function isBlockedHostname(host: string): boolean {
  const lower = stripIpv6Brackets(host).toLowerCase().replace(/\.$/, '')
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata'
  )
}

async function assertTargetAllowed(
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<void> {
  const normalized = stripIpv6Brackets(host)
  if (isAllowlistedTarget(normalized, port)) return
  if (isBlockedHostname(normalized)) {
    throw new Error(`Gateway blocked private target host: ${normalized}`)
  }
  const version = net.isIP(normalized)
  if (version === 4 || version === 6) {
    if (isPrivateAddress(normalized)) {
      throw new Error(`Gateway blocked private target address: ${normalized}`)
    }
    return
  }
  throwIfAborted(signal)
  let addresses: Array<{ address: string }>
  try {
    addresses = await dnsLookup(normalized, { all: true, verbatim: true })
  } catch {
    // Let the dialer surface the DNS failure with its usual error.
    return
  }
  throwIfAborted(signal)
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new Error(`Gateway blocked target ${normalized}: resolves to private address`)
    }
  }
}

function tokenMatches(candidate: string | undefined): boolean {
  if (!candidate) return false
  const expected = Buffer.from(GATEWAY_TOKEN, 'utf8')
  const provided = Buffer.from(candidate, 'utf8')
  if (expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

function isGatewayAuthorized(headers: Record<string, unknown>): boolean {
  const direct = headers[GATEWAY_TOKEN_HEADER]
  if (typeof direct === 'string' && tokenMatches(direct.trim())) return true
  const proxyAuth = headers['proxy-authorization']
  if (typeof proxyAuth !== 'string') return false
  const trimmed = proxyAuth.trim()
  if (tokenMatches(trimmed)) return true
  const bearer = trimmed.match(/^bearer\s+(.+)$/i)
  return Boolean(bearer && tokenMatches(bearer[1].trim()))
}

function authorityFor(host: string, port: number, defaultPort: number): string {
  const bracketed = host.includes(':') ? `[${host}]` : host
  return port === defaultPort ? bracketed : `${bracketed}:${port}`
}

function hostHeaderMatches(value: string | undefined, host: string, port: number, defaultPort: number): boolean {
  if (typeof value !== 'string' || !value.trim()) return false
  const trimmed = value.trim().toLowerCase()
  const expected = authorityFor(host, port, defaultPort).toLowerCase()
  if (trimmed === expected) return true
  try {
    const parsed = new URL(`http://${trimmed}`)
    const parsedHost = stripIpv6Brackets(parsed.hostname).toLowerCase()
    const parsedPort = Number(parsed.port || defaultPort)
    return parsedHost === host.toLowerCase() && parsedPort === port
  } catch {
    return false
  }
}

function sanitizeForwardHeaders(
  raw: Record<string, unknown>,
  host: string,
  port: number,
  defaultPort: number,
): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = {}
  const connectionTokens = new Set<string>()
  const connectionValue = raw.connection
  if (typeof connectionValue === 'string') {
    for (const token of connectionValue.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) connectionTokens.add(name)
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    const name = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(name) || connectionTokens.has(name)) continue
    if (name === 'host') continue
    headers[name] = value as string | string[] | undefined
  }
  headers.host = authorityFor(host, port, defaultPort)
  return headers
}

/**
 * Sync exit cleanup for background timers. `process.on('exit')` handlers run
 * synchronously at exit, so this only clears timers — it cannot (and must
 * not) await gateway/broker teardown. Registered once when the gateway
 * first starts. This is what stops an exiting process from leaving armed
 * refill/miner/predictive timers behind a still-living event loop.
 */
let exitCleanupRegistered = false
function registerExitCleanup(): void {
  if (exitCleanupRegistered) return
  exitCleanupRegistered = true
  try {
    process.on('exit', () => {
      try {
        if (poolRefillTimer) clearTimeout(poolRefillTimer)
      } catch {
        // ignore
      }
      try {
        if (torSafetyTimer) clearTimeout(torSafetyTimer)
      } catch {
        // ignore
      }
    })
  } catch {
    // ignore: cleanup is best effort
  }
}

async function startGateway(): Promise<number> {
  registerExitCleanup()
  if (gatewayServer && gatewayPort) return gatewayPort
  if (!gatewayStartPromise) {
    gatewayStartPromise = startGatewayServer().finally(() => {
      gatewayStartPromise = undefined
    })
  }
  return await gatewayStartPromise
}

async function startGatewayServer(): Promise<number> {
  const requestedPort = Number(process.env.VAPECODE_OPENHOP_PORT)
  const port = Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : 0
  const server = createServer((request, response) => {
    hopStats.gatewayRequests += 1
    if (!isGatewayAuthorized(request.headers)) {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('OpenHop gateway requires a valid token.')
      return
    }
    let target: URL
    try {
      target = parseGatewayTarget(request.url ?? '')
    } catch (error: any) {
      response.writeHead(400, { 'content-type': 'text/plain' })
      response.end(`OpenHop gateway error: ${error?.message ?? 'invalid target'}`)
      return
    }
    const host = stripIpv6Brackets(target.hostname)
    const defaultPort = target.protocol === 'https:' ? 443 : 80
    const port = target.port ? parsePortNumber(target.port) : defaultPort
    const rawHostHeader = request.headers.host
    if (rawHostHeader !== undefined && !hostHeaderMatches(rawHostHeader, host, port, defaultPort)) {
      response.writeHead(400, { 'content-type': 'text/plain' })
      response.end('OpenHop gateway received a mismatched Host header.')
      return
    }
    const controller = new AbortController()
    let upstream: ReturnType<typeof httpRequest> | undefined
    let finished = false
    let upstreamSocketRef: net.Socket | undefined
    const abortDownstream = () => {
      if (!controller.signal.aborted) controller.abort()
      upstream?.destroy()
      upstreamSocketRef?.destroy()
    }
    const onRequestAborted = () => abortDownstream()
    const onRequestError = () => abortDownstream()
    const onResponseClose = () => {
      if (!finished) abortDownstream()
    }
    const onResponseFinish = () => {
      finished = true
    }
    const onResponseError = () => abortDownstream()
    request.on('aborted', onRequestAborted)
    request.on('error', onRequestError)
    response.on('close', onResponseClose)
    response.on('finish', onResponseFinish)
    response.on('error', onResponseError)
    const failResponse = (status: number, message: string) => {
      hopStats.gatewayErrors += 1
      if (!response.destroyed && !response.writableEnded) {
        if (!response.headersSent) {
          response.writeHead(status, { 'content-type': 'text/plain' })
        }
        response.end(`OpenHop gateway error: ${message}`)
      }
    }
    void (async () => {
      await assertTargetAllowed(host, port, controller.signal)
      throwIfAborted(controller.signal)
      const socket = await connectEgress(host, port, controller.signal)
      upstreamSocketRef = socket
      claimUpstream(socket)
      const releaseClaim = () => releaseUpstream(socket)
      response.once('finish', releaseClaim)
      response.once('close', releaseClaim)
      socket.once('close', releaseClaim)
      if (controller.signal.aborted || response.destroyed) {
        socket.destroy()
        return
      }
      throwIfAborted(controller.signal)
      const headers = sanitizeForwardHeaders(request.headers, host, port, defaultPort)
      const req = httpRequest(
        {
          host,
          port,
          method: request.method,
          path: `${target.pathname}${target.search}`,
          headers,
          createConnection: () => {
            socket.resume()
            return socket
          },
        },
        upstreamResponse => {
          if (response.destroyed || response.writableEnded) {
            upstreamResponse.destroy()
            return
          }
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
          upstreamResponse.on('data', chunk => {
            hopStats.bytesDown += chunk.length
          })
          upstreamResponse.on('error', () => abortDownstream())
          upstreamResponse.on('aborted', () => abortDownstream())
          upstreamResponse.on('end', releaseClaim)
          upstreamResponse.pipe(response)
        },
      )
      upstream = req
      // Activity-aware idle timeout: only a request that has moved no bytes
      // for a full window is dead. A slowly streaming SSE response keeps
      // flowing and must not be cut just because it is long-lived.
      let lastActivityAt = Date.now()
      const markActivity = () => {
        lastActivityAt = Date.now()
      }
      request.on('data', markActivity)
      req.on('socket', socket => {
        socket.on('data', markActivity)
      })
      req.setTimeout(GATEWAY_IDLE_TIMEOUT_MS, () => {
        if (Date.now() - lastActivityAt < GATEWAY_IDLE_TIMEOUT_MS) {
          req.setTimeout(0)
          req.setTimeout(GATEWAY_IDLE_TIMEOUT_MS)
          return
        }
        abortDownstream()
        failResponse(504, 'upstream request timed out')
      })
      req.on('error', error => {
        abortDownstream()
        failResponse(502, error.message)
      })
      req.on('response', upstreamResponseEarly => {
        upstreamResponseEarly.on('end', releaseClaim)
      })
      request.on('data', chunk => {
        hopStats.bytesUp += chunk.length
      })
      request.pipe(req)
    })().catch(error => {
      if (controller.signal.aborted) return
      failResponse(502, error?.message ?? String(error))
    })
  })
  server.on('connect', (request, clientSocket, head) => {
    hopStats.gatewayRequests += 1
    hopStats.tunnelConnections += 1
    const controller = new AbortController()
    let upstreamSocket: net.Socket | undefined
    let tunnelEstablished = false
    let clientClosed = false
    let earlyDataBytes = 0
    const earlyData: Buffer[] = []
    const abortPending = () => {
      if (!tunnelEstablished && !controller.signal.aborted) controller.abort()
    }
    const onClientError = () => {
      clientClosed = true
      abortPending()
      upstreamSocket?.destroy()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }
    const onClientClose = () => {
      clientClosed = true
      abortPending()
      upstreamSocket?.destroy()
    }
    const onClientEnd = () => {
      if (tunnelEstablished) return
      clientClosed = true
      abortPending()
      upstreamSocket?.destroy()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }
    // Always keep an error handler on the accepted socket, including the
    // invalid-target/auth branches, so a peer reset can never crash the process.
    clientSocket.on('error', onClientError)
    const rejectConnect = (statusLine: string) => {
      if (!clientSocket.destroyed) clientSocket.end(`${statusLine}\r\n\r\n`)
    }
    if (!isGatewayAuthorized(request.headers)) {
      rejectConnect('HTTP/1.1 407 Proxy Authentication Required')
      return
    }
    let target: { host: string; port: number }
    try {
      target = parseConnectTarget(request.url ?? '')
    } catch {
      rejectConnect('HTTP/1.1 400 Bad Request')
      return
    }
    if (request.headers.host !== undefined) {
      const defaultPort = target.port === 443 ? 443 : 80
      const hostHeader = request.headers.host
      const matchesTarget = hostHeaderMatches(hostHeader, target.host, target.port, defaultPort)
      // Bun's node:http CONNECT client sends the gateway's own Host header
      // rather than the tunnel authority; accept that as well.
      const matchesGateway =
        gatewayPort > 0 && hostHeaderMatches(hostHeader, '127.0.0.1', gatewayPort, 80)
      if (!matchesTarget && !matchesGateway) {
        rejectConnect('HTTP/1.1 400 Bad Request')
        return
      }
    }
    const onEarlyData = (chunk: Buffer) => {
      if (tunnelEstablished) return
      earlyDataBytes += chunk.length
      if (earlyDataBytes > MAX_CONNECT_EARLY_DATA_BYTES) {
        clientClosed = true
        abortPending()
        upstreamSocket?.destroy()
        if (!clientSocket.destroyed) clientSocket.destroy()
        return
      }
      earlyData.push(chunk)
    }
    const cleanupPreTunnelListeners = () => {
      clientSocket.off('data', onEarlyData)
      clientSocket.off('close', onClientClose)
      clientSocket.off('end', onClientEnd)
    }
    clientSocket.on('data', onEarlyData)
    clientSocket.on('close', onClientClose)
    clientSocket.on('end', onClientEnd)
    clientSocket.resume()
    void (async () => {
      await assertTargetAllowed(target.host, target.port, controller.signal)
      throwIfAborted(controller.signal)
      return await connectEgress(target.host, target.port, controller.signal)
    })()
      .then(upstream => {
        upstreamSocket = upstream
        if (clientClosed || clientSocket.destroyed || controller.signal.aborted) {
          upstream.destroy()
          return
        }
        cleanupPreTunnelListeners()
        tunnelEstablished = true
        claimUpstream(upstream)
        const destroyBoth = () => {
          upstream.destroy()
          if (!clientSocket.destroyed) clientSocket.destroy()
        }
        upstream.on('data', chunk => {
          hopStats.bytesDown += chunk.length
        })
        clientSocket.on('data', chunk => {
          hopStats.bytesUp += chunk.length
        })
        upstream.on('error', destroyBoth)
        clientSocket.on('error', destroyBoth)
        // No idle destroy on an established tunnel: an SSE stream whose model
        // thinks silently for >120s must not be RST. Peer liveness comes from
        // TCP keepalive probes instead; a truly dead peer still surfaces as
        // an upstream error/close.
        upstream.setKeepAlive(true, 30_000)
        clientSocket.setKeepAlive(true, 30_000)
        upstream.on('close', () => {
          releaseUpstream(upstream)
          // A clean upstream FIN must flush buffered bytes to the client;
          // destroy() would RST the socket and discard them mid-stream.
          if (!clientSocket.destroyed && !clientSocket.writableEnded) {
            clientSocket.end()
          }
        })
        clientSocket.on('close', () => {
          releaseUpstream(upstream)
          if (!upstream.destroyed) upstream.destroy()
        })
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) upstream.write(head)
        for (const chunk of earlyData.splice(0)) upstream.write(chunk)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
        upstream.resume()
      })
      .catch(() => {
        hopStats.gatewayErrors += 1
        if (!clientClosed && !clientSocket.destroyed) {
          cleanupPreTunnelListeners()
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        }
      })
  })
  server.on('connection', socket => {
    gatewaySockets.add(socket)
    socket.on('close', () => gatewaySockets.delete(socket))
  })
  server.on('error', error => {
    hopStats.gatewayErrors += 1
    recordEvent('error', `Gateway error: ${error.message}`)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('OpenHop gateway failed to bind a loopback port')
  }
  server.unref()
  gatewayServer = server
  gatewayPort = address.port
  gatewayStartedAt = Date.now()
  recordEvent('gateway', `Gateway listening on 127.0.0.1:${gatewayPort}`)
  return gatewayPort
}

export async function getOpenHopGatewayUrl(): Promise<string> {
  const port = await startGateway()
  return `http://127.0.0.1:${port}`
}

/** Tear down the local gateway listener, tracked sockets and dispatcher pool. */
export async function closeOpenHopGateway(): Promise<void> {
  // Background timers must not outlive the gateway: a pool refill left armed
  // would hop WARP under a restarted gateway, and the predictive loop would
  // keep ticking against dead hooks. Re-wiring happens on the next fetch.
  if (poolRefillTimer) {
    clearTimeout(poolRefillTimer)
    poolRefillTimer = undefined
  }
  if (torSafetyTimer) {
    clearTimeout(torSafetyTimer)
    torSafetyTimer = undefined
  }
  await stopPredictiveLoop().catch(() => undefined)
  predictiveWired = false
  for (const socket of gatewaySockets) {
    try {
      socket.destroy()
    } catch {
      // already closed
    }
  }
  gatewaySockets.clear()
  const dispatcher = gatewayDispatcher
  gatewayDispatcher = undefined
  if (dispatcher) {
    await dispatcher.destroy().catch(() => undefined)
  }
  const server = gatewayServer
  gatewayServer = undefined
  gatewayPort = 0
  if (server) {
    await new Promise<void>(resolve => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }
}

async function getOpenHopDispatcher(): Promise<Dispatcher> {
  if (gatewayDispatcher) return gatewayDispatcher
  if (!dispatcherPromise) {
    dispatcherPromise = (async () => {
      const url = await getOpenHopGatewayUrl()
      const dispatcher = new ProxyAgent({
        uri: url,
        headers: { [GATEWAY_TOKEN_HEADER]: GATEWAY_TOKEN },
      })
      gatewayDispatcher = dispatcher
      return dispatcher
    })().finally(() => {
      dispatcherPromise = undefined
    })
  }
  return await dispatcherPromise
}

function proxyWaitMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_PROXY_WAIT_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_PROXY_WAIT_MS
}

async function waitForEgressProxy(
  proxyAddress: string = selectedProxyAddress(),
): Promise<boolean> {
  const deadline = Date.now() + proxyWaitMs()
  do {
    try {
      if (await probeSocks5Proxy(proxyAddress)) return true
    } catch {
      // Retry until the proxy answers the SOCKS5 greeting or the wait expires.
    }
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, 250))
  } while (Date.now() < deadline)
  return false
}

function rotationMode(): RotationMode {
  const explicit = explicitRotationMode()
  if (explicit === 'vpn' || explicit === 'custom' || explicit === 'wireguard') return explicit
  // A ROTATION env choice always wins. The TOR_CONTROL-implied 'tor' only
  // counts as a choice when the safety net is not eligible (no fallback,
  // or WARP not installed) — otherwise TOR_CONTROL merely means "Tor is
  // available as the safety net".
  const rotationEnvChosen = Boolean(process.env.VAPECODE_OPENHOP_ROTATION?.trim())
  const configuredChosen = configuredEgressMode() !== undefined
  if (explicit && (rotationEnvChosen || configuredChosen || !safetyNetEligible())) return explicit
  if (explicit === 'none') return 'none'
  const explicitAddress = explicitProxyAddress()
  if (explicitAddress) {
    const { port } = parseHostPort(explicitAddress, 40000)
    if (port === 9050 || port === 9150) return 'tor'
  }
  // The safety-net state machine: once Tor is activated, rotations hop Tor
  // circuits (the miner hops WARP separately, under its own lease).
  if (safetyNetEligible()) return activeTransport
  return effectiveTransport()
}

function torControlConfigured(): boolean {
  return Boolean(process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim())
}

/**
 * Hop the configured egress, falling back to the other transport when the
 * primary one is installed but failing. WARP and Tor cover different failure
 * modes, so one dead transport should not strand the request.
 */
async function hopWarp(): Promise<{ ok: boolean; output: string }> {
  if (!fastHopEnabled()) return await hopWarpOnce()
  const fast = await hopWarpFast()
  if (fast.ok) return fast
  const full = await hopWarpOnce()
  return full.ok ? full : { ok: false, output: full.output || fast.output }
}

async function performEgressHop(mode: RotationMode): Promise<{ ok: boolean; output: string }> {
  if (mode === 'none') return { ok: false, output: 'rotation is disabled' }
  if (mode === 'vpn') {
    const bindAddress = await resolveVpnBindAddress()
    if (!bindAddress) {
      return { ok: false, output: 'VPN mode: no VPN adapter address found' }
    }
    // The VPN app has no changing API for every client: wait for the user to
    // switch server; the caller probes the new IP and retries within budget.
    return {
      ok: true,
      output: `VPN: waiting for the exit address to change (switch server in the VPN app; bound to ${bindAddress})`,
    }
  }
  if (mode === 'custom') {
    const list = customProxyAddresses()
    if (list.length === 0) return { ok: false, output: 'custom proxy mode: no proxy configured' }
    if (list.length > 1) proxyRoundRobin = (proxyRoundRobin + 1) % list.length
    return { ok: true, output: `custom proxy: switched to ${list[proxyRoundRobin % list.length]}` }
  }
  if (mode === 'wireguard') {
    const result = await rotateWireguardProfile()
    return {
      ok: result.ok,
      output: result.ok
        ? `WireGuard: switched to profile ${result.profile} (${result.output})`
        : result.output,
    }
  }
  const primary = mode === 'tor' ? await hopTorOnce() : await hopWarp()
  if (primary.ok) return primary
  const fallbackMode: 'warp' | 'tor' = mode === 'tor' ? 'warp' : 'tor'
  const fallbackAvailable =
    fallbackMode === 'warp' ? Boolean(findWarpCli()) : torControlConfigured()
  if (!fallbackAvailable) return primary
  const fallback = fallbackMode === 'tor' ? await hopTorOnce() : await hopWarp()
  if (fallback.ok) {
    recordEvent('rotation', `Primary ${mode} hop failed; ${fallbackMode} hop succeeded`)
    return fallback
  }
  return primary
}

/** Bounded exponential backoff with jitter between rotation attempts. */
function rotationBackoffMs(attempt: number): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS)
  const base = Number.isFinite(raw) && raw >= 0 ? raw : 250
  if (base === 0) return 0
  const backoff = Math.min(base * 2 ** attempt, 5_000)
  return backoff + Math.floor(Math.random() * 150)
}

/**
 * Address pacing (reference `pacing.py`): wait until the next shared-pool
 * address may be taken before spending a hop. Only the heavy tail of a
 * day ever waits (≥20 working addresses); below that this is a no-op.
 * The wait itself is bounded by the caller's rotation deadline — pacing
 * spreads consumption, it must never hang a fetch past its budget.
 * Env `VAPECODE_OPENHOP_ADDR_PACE_MAX_WAIT_MS` overrides the cap
 * (default 30s, matching the per-block bucket).
 */
async function waitForAddressPace(
  mode: string,
  deadlineAt: number,
  controllerSignal?: AbortSignal,
): Promise<void> {
  if (!pacingEnabled()) return
  const rawCap = Number(process.env.VAPECODE_OPENHOP_ADDR_PACE_MAX_WAIT_MS)
  const capMs = Number.isFinite(rawCap) && rawCap >= 0 ? Math.floor(rawCap) : 30_000
  if (capMs <= 0) return
  let waited = 0
  for (;;) {
    if (controllerSignal?.aborted) return
    const now = Date.now()
    const waitUntil = nextSharedAddressAt(mode, now)
    if (!waitUntil || waitUntil <= now) return
    const remaining = Math.min(capMs - waited, deadlineAt - now)
    if (remaining <= 0) return
    const slice = Math.min(waitUntil - now, remaining, 1_000)
    await sleepMs(slice)
    waited += slice
    if (waited >= capMs) return
  }
}

/** Shared cooldown after a failed rotation so waiters cannot stampede new hops. */
function rotationFailureCooldownMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS)
  if (Number.isFinite(raw) && raw >= 0) return raw
  // Default path escalates with the consecutive-failure streak (capped);
  // the streak resets on any successful rotation (noteRotationSucceeded).
  const exponent = Math.min(consecutiveFailedRotations, 5)
  return Math.min(DEFAULT_ROTATION_FAILURE_COOLDOWN_MS * 2 ** exponent, ROTATION_FAILURE_COOLDOWN_MAX_MS)
}

function minHopGapMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_MIN_HOP_GAP_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_MIN_HOP_GAP_MS
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Anti-churn floor between live hops (see DEFAULT_MIN_HOP_GAP_MS). Bounded
 * by the rotation deadline and the shared controller signal; a caller
 * abort surfaces as the usual deferred outcome at the next check.
 */
async function waitForHopGap(
  deadlineAt: number,
  controllerSignal?: AbortSignal,
): Promise<void> {
  const gapMs = minHopGapMs()
  if (gapMs <= 0) return
  let waited = 0
  for (;;) {
    if (controllerSignal?.aborted) return
    const now = Date.now()
    const waitUntil = lastEgressHopAt + gapMs
    if (lastEgressHopAt === 0 || waitUntil <= now) return
    const remaining = Math.min(gapMs - waited, deadlineAt - now)
    if (remaining <= 0) return
    const slice = Math.min(waitUntil - now, remaining, 250)
    await sleepMs(slice)
    waited += slice
    if (waited >= gapMs) return
  }
}

async function pauseBeforeNextHop(
  attempt: number,
  tries: number,
  deadline: number,
): Promise<void> {
  if (attempt >= tries) return
  const delay = rotationBackoffMs(attempt - 1)
  if (delay <= 0) return
  const remaining = deadline - Date.now()
  if (remaining <= 0) return
  await sleepMs(Math.min(delay, remaining))
}

function hopTries(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_HOP_TRIES)
  if (Number.isFinite(raw) && raw > 0) return Math.min(Math.floor(raw), 10)
  return isOpenHopTurboModeEnabled() ? TURBO_HOP_TRIES : DEFAULT_HOP_TRIES
}

function turboCanRotate(): boolean {
  if (rotationMode() === 'none') return false
  return Boolean(findWarpCli()) || Boolean(process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim())
}

function applyFreshEgress(): void {
  const previous = gatewayDispatcher
  gatewayDispatcher = undefined
  if (previous) {
    // Close without awaiting so in-flight streams on the old dispatcher can
    // finish draining instead of being torn down mid-response.
    void previous.close().catch(() => {
      // Already closed.
    })
  }
  // Tunnels opened before the hop keep the old address; a retry over them would
  // hit the same limit again. Drop them so the next request dials fresh.
  closeUpstreamSockets()
  proxyAvailability.clear()
  cachedIdentity = undefined
  // The previous egress block is gone with the hop; leaving it in
  // lastEgressBlock would attribute the next snapshot to a stale address.
  lastEgressBlock = undefined
  rotationEpoch += 1
}

/**
 * Adopt `identity` as the known current egress: cache + block together, so
 * the three globals never drift apart. Every rotation/switch/probe site
 * goes through here (lastEgressBlock is derived state, never set ad hoc).
 */
function setCurrentEgressIdentity(identity: EgressIdentity | undefined): string {
  if (!identity) {
    cachedIdentity = undefined
    cachedIdentityAt = 0
    lastEgressBlock = undefined
    return ''
  }
  const block = normalizeEgressBlock(identity.address)
  cachedIdentity = identity
  cachedIdentityAt = Date.now()
  lastEgressBlock = block || undefined
  return block
}

/** Shared epilogue for every successful rotation/switch path. */
function noteRotationSucceeded(previousBlock: string | undefined): void {
  lastRotationOutcome = 'rotated'
  lastRotationError = undefined
  lastFailedRotationAt = 0
  consecutiveFailedRotations = 0
  hopStats.rotationsSucceeded += 1
  hopStats.lastRotationAt = Date.now()
  recordRotation(previousBlock ?? lastEgressBlock ?? '')
}

function probeDisabled(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_PROBE?.trim().toLowerCase()
  return raw === '0' || raw === 'false' || raw === 'off'
}

function envDisabled(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase()
  return (
    raw === '0' ||
    raw === 'false' ||
    raw === 'off' ||
    raw === 'disabled' ||
    raw === 'no'
  )
}

function poolEnabled(): boolean {
  return !envDisabled('VAPECODE_OPENHOP_POOL')
}

function predictiveEnabled(): boolean {
  return !envDisabled('VAPECODE_OPENHOP_PREDICTIVE')
}

type BrokerClient = Awaited<ReturnType<typeof getBrokerClient>>

/** Forward the meaningful events into the shared broker ring (best effort). */
function reportBrokerEvent(kind: string, message: string, block?: string): void {
  if (!brokerEnabled()) return
  void getBrokerClient()
    .then(client => client.reportEvent({ kind, message, block }))
    .catch(() => undefined)
}

let unburnSweepInFlight: Promise<void> | undefined
let unburnSweepLastCheckedAt = 0
const UNBURN_SWEEP_INTERVAL_MS = 60_000

/**
 * Remove blocks whose daily quota window has rolled over, then reconsider
 * any pool entries burned in that earlier window. Deliberately detached:
 * callers invoke this at request entry without awaiting it, so ledger IO
 * and any pool probes run in single-flight background work and cannot
 * freeze the UI or delay the fetch that triggered the check.
 */
export function scheduleExpiredBurnSweep(): Promise<void> | undefined {
  const now = Date.now()
  if (unburnSweepInFlight) return unburnSweepInFlight
  if (unburnSweepLastCheckedAt && now - unburnSweepLastCheckedAt < UNBURN_SWEEP_INTERVAL_MS) {
    return undefined
  }
  unburnSweepLastCheckedAt = now
  unburnSweepInFlight = (async () => {
    try {
      const expired = sweepExpiredBurnedBlocks(now)
      if (expired.length > 0) {
        recordEvent(
          'rotation',
          `Unburned ${expired.length} egress block${expired.length === 1 ? '' : 's'} after the daily reset`,
        )
        if (brokerEnabled()) {
          await mergeBrokerLedger().catch(() => undefined)
        }
      }
      if (poolEnabled()) {
        const revived = await reviveExpiredPoolBurns().catch(() => undefined)
        if (revived && revived.revived.length > 0) {
          recordEvent(
            'rotation',
            `Revived ${revived.revived.length} pooled egress entr${revived.revived.length === 1 ? 'y' : 'ies'} after the daily reset`,
          )
        }
      }
    } catch {
      // Maintenance is always best effort and must never affect a request.
    } finally {
      unburnSweepInFlight = undefined
    }
  })()
  return unburnSweepInFlight
}

let sharedBurnSyncInFlight = false
let sharedBurnScheduledAt = 0
const SHARED_BURN_SCHEDULE_INTERVAL_MS = 60_000
let torExclusionInFlight = false
let torExclusionLastLogSignature = ''

/**
 * Turn the shared burn list into Tor ExcludeExitNodes for the managed Tor.
 * Detached and best effort: foreign Tor is never touched (torManager owns
 * the PID/control-port gate). Logs only when the excluded set changes.
 */
function scheduleTorSharedExclusions(): void {
  if (!isSharedBurnEnabled() || torExclusionInFlight) return
  if (rotationMode() !== 'tor') return
  torExclusionInFlight = true
  void applySharedBurnTorExclusions()
    .then(result => {
      if (!result.ok) return
      const signature = result.excluded.join(',')
      if (signature === torExclusionLastLogSignature) return
      torExclusionLastLogSignature = signature
      recordEvent(
        'rotation',
        result.excluded.length > 0
          ? `Shared burn list: excluded ${result.excluded.length} used-up Tor exit relay${result.excluded.length === 1 ? '' : 's'} (${result.relays} relays checked)`
          : `Shared burn list: no Tor exit relay is listed today (${result.relays} relays checked)`,
      )
    })
    .catch(() => undefined)
    .finally(() => {
      torExclusionInFlight = false
    })
}

/**
 * Detached refresh of the shared burn list through the current exit. Never
 * awaited: the request path must not wait for the list service, and the
 * shared-burn module enforces its own 90-minute cadence, 15-minute ask gap
 * and failure backoff. Mirrors the reference guard's Turbo sync.
 */
function scheduleSharedBurnSync(): void {
  if (!isSharedBurnEnabled() || sharedBurnSyncInFlight) return
  const mode = rotationMode()
  if (mode !== 'warp' && mode !== 'tor' && mode !== 'vpn' && mode !== 'wireguard') return
  const now = Date.now()
  if (now - sharedBurnScheduledAt < SHARED_BURN_SCHEDULE_INTERVAL_MS) return
  sharedBurnScheduledAt = now
  sharedBurnSyncInFlight = true
  // WireGuard is a VPN exit for the service; the shared protocol uses 'vpn'.
  const syncMode = mode === 'wireguard' ? 'vpn' : mode
  void sharedBurnSync(syncMode, selectedProxyAddress())
    .then(synced => {
      if (synced) scheduleTorSharedExclusions()
      return synced
    })
    .catch(() => false)
    .finally(() => {
      sharedBurnSyncInFlight = false
    })
}

/**
 * Detached WARP keeper tick: while traffic is flowing, verify WARP is still
 * connected and its proxy port answers, and repair it when it is not.
 * The module enforces its own throttle (60s default) and single-flight.
 */
function scheduleWarpKeeperCheck(): void {
  if (!isWarpKeeperEnabled()) return
  if (rotationMode() !== 'warp' || !findWarpCli()) return
  void runWarpKeeperCheck(selectedProxyAddress())
    .then(result => {
      if (!result.checked || result.action === 'none') return
      if (result.ok) {
        hopStats.warpKeeperRepairs += 1
        if (result.endpoint) {
          hopStats.cleanEndpointHeals += 1
          recordEvent(
            'rotation',
            `Clean WARP endpoint: ${result.message ?? `WARP now uses ${result.endpoint}`}`,
          )
        } else {
          recordEvent(
            'rotation',
            `WARP keeper: reconnected WARP${result.message ? ` (${result.message})` : ''}`,
          )
        }
      } else {
        recordEvent(
          'error',
          `WARP keeper: couldn't restore WARP (${result.message ?? 'unknown'})`,
        )
      }
    })
    .catch(() => undefined)
}

/** Merge the shared burned ledger, throttled so it costs at most one loopback
 * call per few seconds even on hot request paths. */
async function mergeBrokerLedger(): Promise<void> {
  if (!brokerEnabled()) return
  const now = Date.now()
  if (now - brokerLedgerMergedAt < 5_000 && brokerLedgerMergedAt > 0) return
  brokerLedgerMergedAt = now
  const client = await getBrokerClient().catch(() => undefined)
  if (!client) return
  const ledger = await client.getLedger().catch(() => undefined)
  if (!ledger) return
  mergeBurnedBlocks(ledger)
}

/** How long the pool refill waits for an idle window before giving up. */
const POOL_REFILL_IDLE_WAIT_MS = 30_000

/**
 * Background refill of the mined-egress pool; bounded, single-flight, unref'd.
 * Refill hops WARP directly (bypassing the single-flight rotation), so it must
 * only run when no fetch is in flight — a hop under a live request severs its
 * tunnel. The broker lease itself is acquired inside refillPool (the only
 * lease owner for this path; acquiring here too would self-contend). The
 * timer re-checks until an idle window appears (the fetch that just rotated
 * retries immediately after a successful rotation), then gives up; the next
 * rotation re-arms it.
 */
function schedulePoolRefill(delayMs = 250): void {
  if (!poolEnabled()) return
  if (poolRefillTimer || poolRefillInFlight) return
  const deadline = Date.now() + Math.max(0, delayMs) + POOL_REFILL_IDLE_WAIT_MS
  const arm = (waitMs: number) => {
    poolRefillTimer = setTimeout(() => {
      poolRefillTimer = undefined
      if (poolRefillInFlight) return
      // On-demand gate: refill hops WARP up to MAX_REFILL_HOPS times, so it
      // must never outlive the fetch that armed it. When idle, drop the
      // refill entirely — the next rotation during a live fetch re-arms it.
      if (!hasRecentFetchActivity()) return
      if (hasInFlightFetches()) {
        if (Date.now() < deadline) arm(500)
        return
      }
      poolRefillInFlight = true
      void refillPool()
        .catch(() => undefined)
        .finally(() => {
          poolRefillInFlight = false
        })
    }, Math.max(0, waitMs))
    const timer = poolRefillTimer as unknown as { unref?: () => void }
    timer?.unref?.()
  }
  arm(Math.max(0, delayMs))
}

/**
 * Instant egress switch from a buffered source: a pre-warmed standby identity
 * from predictive pre-rotation, else a mined pool entry. No WARP hop is paid
 * here; the live rotation path is the fallback when both are empty.
 */
async function tryBufferedEgressSwitch(
  currentBlock: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!poolEnabled()) return false
  const standby = consumeStandby()
  if (
    standby &&
    standby.block &&
    standby.block !== currentBlock &&
    !isBurnedOrShared(standby.block)
  ) {
    // Re-probe before adopting: the standby was prepared earlier (possibly
    // by another process/process lifetime) and the shared tunnel may have
    // moved since. Only adopt when the live egress really is the standby
    // block; anything else means the standby is stale and the live rotation
    // path must handle this attempt. A fresh cached identity answers this
    // without spending a probe.
    if (!probeDisabled()) {
      const cachedBlock =
        cachedIdentity && Date.now() - cachedIdentityAt < IDENTITY_TTL_MS
          ? normalizeEgressBlock(cachedIdentity.address)
          : ''
      const probedBlock =
        cachedBlock ||
        (await probeEgressIdentity(signal)
          .then(identity => normalizeEgressBlock(identity?.address))
          .catch(() => ''))
      if (probedBlock !== standby.block) {
        recordEvent(
          'rotation',
          `Pre-warmed standby ${standby.block} is stale (live egress ${probedBlock || 'unknown'}) — skipping switch`,
        )
        return false
      }
    }
    // Adopt the standby identity as the known current block. The actual
    // egress may still lag behind (WARP switch cadence), so the retry that
    // follows may briefly leave on the old address — upstream will answer
    // with FreeUsageLimitError again and the outer loop rotates for real.
    // Attributing that address now also means the next snapshot is correct.
    applyFreshEgress()
    setCurrentEgressIdentity({ address: standby.address, warp: standby.warp, colo: standby.colo })
    noteRotationSucceeded(currentBlock ?? standby.block)
    recordBlockRequest(standby.block, 'ok')
    recordEvent('rotation', `Switched to pre-warmed standby egress ${standby.block}`)
    return true
  }
  const entry = await pickFreshEgress(currentBlock)
  if (!entry || entry.block === currentBlock || isBurnedOrShared(entry.block)) {
    return false
  }
  // Re-probe the pooled endpoint: its stored block is from mining time and
  // may be stale. Adopt the probed block, and refuse if it is burned or the
  // very block being escaped.
  if (!probeDisabled()) {
    const probedBlock = await verifyPoolEndpointBlock(entry.endpoint).catch(
      () => undefined,
    )
    if (!probedBlock || probedBlock === currentBlock || isBurnedOrShared(probedBlock)) {
      recordEvent(
        'rotation',
        `Pooled egress ${entry.endpoint} no longer on ${entry.block} (probed ${probedBlock ?? 'unknown'}) — skipping switch`,
      )
      return false
    }
    entry.block = probedBlock
  }
  poolEndpointOverride = entry.endpoint
  applyFreshEgress()
  setCurrentEgressIdentity(entry)
  noteRotationSucceeded(currentBlock ?? entry.block)
  recordBlockRequest(entry.block, 'ok')
  recordEvent(
    'rotation',
    `Switched to pooled egress ${entry.block} (${entry.endpoint})`,
  )
  return true
}

function ensurePredictiveWired(): void {
  if (predictiveWired || !predictiveEnabled()) return
  predictiveWired = true
  try {
    setRotationHook(() => {
      // A background standby prep must never hop WARP under an in-flight
      // request: the hop disconnects the tunnel at OS level and resets the
      // bystander fetch. The 429 path rotates on demand without this gate.
      // On-demand gate: also never hop when idle — standby prep is only
      // allowed while a fetch is recent (the predictive tick gates the
      // same way; this is belt-and-braces for direct callers).
      if (hasInFlightFetches()) return Promise.resolve(false)
      if (!hasRecentFetchActivity()) return Promise.resolve(false)
      // Standby prep is only justified by a REAL burn of the current block;
      // rotating speculatively on a healthy egress wastes a fresh address
      // and is exactly the self-inflicted churn the relay 502s come from.
      const block = lastEgressBlock ? normalizeEgressBlock(lastEgressBlock) : ''
      if (!block || !isBurnedBlock(block)) return Promise.resolve(false)
      return rotateForFreeLimit(false, 1)
    })
    setIdentityProbe(() => probeEgressIdentity().catch(() => undefined))
    setCurrentBlockProvider(() => lastEgressBlock)
    setActivityProvider(() => hasRecentFetchActivity())
    startPredictiveLoop()
  } catch {
    predictiveWired = false
  }
}

function rotationBudgetMs(scale = 1): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS)
  if (Number.isFinite(raw) && raw > 0) return raw
  // Turbo rotates indefinitely: grow the per-attempt budget with each rotation
  // instead of ending rotation on a fixed deadline. The scale is per-fetch
  // (passed in by the caller), never module-global: concurrent main-loop,
  // subagent, and classifier fetches must not shrink each other's budget.
  const bounded = Math.max(1, Math.min(Math.floor(scale) || 1, 144))
  return isOpenHopTurboModeEnabled()
    ? TURBO_BASE_BUDGET_MS * bounded
    : DEFAULT_ROTATION_BUDGET_MS
}

/**
 * Take a new egress address and prove it is new before the caller retries.
 *
 * WARP happily hands back the same /64 (and the shared pool arrives mostly used
 * up), so a blind retry burns the rotation budget and re-hits the limit on the
 * same address. This mirrors zen_guard's loop: read the address before, hop,
 * read it again, skip anything unchanged or already burnt today, and give up
 * with a clear reason instead of looping.
 *
 * `confirmedBurn` is true only when the upstream actually reported free-limit
 * exhaustion; transient and proactive rotations must not blacklist the current
 * block for the rest of the day.
 */
/**
 * Await the shared rotation as one waiter. The waiter's own abort rejects
 * its wait immediately (prompt caller cancellation), while only dropping its
 * refcount bookkeeping — the shared work itself is cancelled only when the
 * LAST waiter leaves, so one fetch timing out cannot strand the others.
 */
function joinSharedRotation(
  confirmedBurn: boolean,
  budgetScale: number,
  signal?: AbortSignal,
  burnBlock?: string,
  burnResetAt?: number,
): Promise<boolean> {
  const shared = sharedRotation
  if (!shared) return Promise.resolve(false)
  shared.waiters += 1
  // Merge requirements: never shrink another waiter's deadline, and a
  // confirmed burn from ANY waiter blacklists the block *that waiter's
  // attempt actually used* — never the current global, which the shared
  // rotation may already have moved past. (The waiter's epoch is not
  // needed here: adopt-before-hop only ever applies to the originator,
  // which is the path that did not coalesce.)
  shared.deadlineAt = Math.max(shared.deadlineAt, Date.now() + rotationBudgetMs(budgetScale))
  if (confirmedBurn && burnBlock) {
    markBurnedBlock(burnBlock, Date.now(), burnResetAt)
  }
  hopStats.coalescedWaits += 1
  return awaitSharedRotation(shared, signal)
}

/** Await the shared rotation promise as one waiter (see exported wrapper). */
function awaitSharedRotation(
  shared: SharedRotation,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!signal) {
    return shared.promise.finally(() => {
      shared.waiters = Math.max(0, shared.waiters - 1)
    })
  }
  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      shared.waiters = Math.max(0, shared.waiters - 1)
      fn()
    }
    const onAbort = () => {
      // Prompt local rejection; cancel shared work only if nobody waits.
      finish(() => {
        if (shared.waiters === 0) shared.controller.abort()
        reject(abortReason(signal))
      })
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    shared.promise.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    )
  })
}

function torSafetyCanActivate(): boolean {
  if (!safetyNetEligible()) return false
  // Automatic managed Tor (torManager) provides the control channel
  // itself when none is configured, so an explicit control env is no
  // longer required; only an explicit opt-out (VAPECODE_SKIP_TOR)
  // disables the safety net. Checked inline to avoid an egress→manager
  // import cycle at module init (pool.ts has the same constraint).
  const skipTor =
    (process.env.VAPECODE_SKIP_TOR ?? process.env.VAPECODE_TOR_SKIP)?.trim().toLowerCase()
  const torSkipped = skipTor === '1' || skipTor === 'true' || skipTor === 'yes' || skipTor === 'on'
  if (torSkipped && !torControlConfigured()) return false
  if (isOpenHopDisabled()) return false
  return true
}

function torSafetyProxyAddress(): string {
  return explicitProxyAddress() ?? DEFAULT_TOR_SOCKS
}

function warpSafetyProxyAddress(): string {
  return defaultWarpSocks()
}

/**
 * Probe one proxy endpoint's egress identity through that endpoint (never
 * the ambient default): block, warp status. Used by the safety-net miner
 * to judge WARP candidates while traffic rides Tor.
 */
async function probeIdentityThroughProxy(proxyAddress: string): Promise<EgressIdentity | undefined> {
  const deadline = Date.now() + probeBudgetMs()
  for (const endpoint of traceEndpoints()) {
    if (Date.now() >= deadline) break
    // traceOnce resolves its socket via connectEgress(selectedProxyAddress);
    // temporarily pin the override so the probe really goes through the
    // candidate endpoint.
    const saved = poolEndpointOverride
    poolEndpointOverride = proxyAddress
    try {
      const body = await traceOnce(endpoint, undefined)
      const identity = body ? parseCloudflareTrace(body) : undefined
      if (identity) return identity
    } catch {
      // try next endpoint
    } finally {
      poolEndpointOverride = saved
    }
  }
  return undefined
}

function scheduleTorSafetyMiner(delayMs = 2_000): void {
  if (torSafetyTimer) return
  torSafetyTimer = setTimeout(() => {
    torSafetyTimer = undefined
    void runTorSafetyMiner()
  }, delayMs)
  const timer = torSafetyTimer as unknown as { unref?: () => void }
  timer?.unref?.()
}

/**
 * While Tor carries traffic, keep hunting for a usable WARP block. Runs
 * under the broker rotation lease (one hop at a time host-wide), only in
 * the post-fetch grace window (recent activity, nothing in flight) — the
 * on-demand gate in `hasRecentFetchActivity` — and never while fetches are
 * in flight. A candidate is
 * usable when its trace block differs from the Tor/current block, is not
 * burned today, and WARP reports on — the same evidence the live rotation
 * loop accepts. (GET /models proves nothing here: upstream serves the
 * public catalog to burnt IPs too and never touches the per-IP limiter;
 * only the next real inference proves remaining quota.)
 */
async function runTorSafetyMiner(): Promise<void> {
  if (torSafetyMinerInFlight) return
  if (activeTransport !== 'tor') return
  // On-demand gate: the miner hops WARP every round. Its window is the
  // post-fetch grace (recent activity, nothing in flight): a fetch must be
  // the cause. When nothing is recent, stop entirely instead of
  // rescheduling — the next live fetch (openHopFetchInner entry) or a
  // fresh safety-net activation re-arms it.
  if (!hasRecentFetchActivity()) return
  if (hasInFlightFetches()) {
    scheduleTorSafetyMiner(1_000)
    return
  }
  torSafetyMinerInFlight = true
  let flipped = false
  try {
    const leaseResult = await acquireBrokerLease('pool-refill', 120_000)
    if (leaseResult.status === 'contended') {
      scheduleTorSafetyMiner(2_000)
      return
    }
    const lease = leaseResult.status === 'acquired' ? leaseResult.handle : undefined
    try {
      if (probeDisabled()) return
      if (!findWarpCli()) return
      const hop = await hopWarp()
      if (!hop.ok) return
      const warpProxy = warpSafetyProxyAddress()
      const ready = await waitForEgressProxy(warpProxy)
      if (!ready) return
      const identity = await probeIdentityThroughProxy(warpProxy)
      const block = normalizeEgressBlock(identity?.address)
      if (!identity || !block) return
      // Must genuinely be WARP egress: the probe path can fail over to Tor,
      // whose fresh exit would otherwise masquerade as a usable WARP block.
      if (identity.warp !== 'on' && identity.warp !== 'plus') return
      if (block === lastEgressBlock) return
      if (isBurnedBlock(block)) return
      // Hysteresis: re-probe once after a short settle; only a stable,
      // still-usable block flips traffic back to WARP.
      await sleepMs(1_500)
      if (activeTransport !== 'tor') return
      const recheck = await probeIdentityThroughProxy(warpProxy)
      const recheckBlock = normalizeEgressBlock(recheck?.address)
      if (!recheck || (recheck.warp !== 'on' && recheck.warp !== 'plus')) return
      if (!recheckBlock || recheckBlock !== block) return
      if (isBurnedBlock(recheckBlock)) return
      flipTransportToWarp(recheck)
      flipped = true
    } finally {
      await releaseBrokerLease(lease)
    }
  } finally {
    torSafetyMinerInFlight = false
    // Keep hunting until WARP is usable again (or Tor stops being active)
    // — but only while fetches are recent; an idle miner must not hop WARP
    // forever. The next live fetch re-arms via openHopFetchInner.
    if (!flipped && activeTransport === 'tor' && hasRecentFetchActivity()) {
      scheduleTorSafetyMiner(3_000)
    }
  }
}

function flipTransportToWarp(identity: EgressIdentity): void {
  paceClearanceForWarp()
  activeTransport = 'warp'
  applyFreshEgress()
  setCurrentEgressIdentity(identity)
  recordEvent(
    'rotation',
    `WARP egress usable again (${lastEgressBlock}) — flipped back from Tor safety net`,
  )
}

function paceClearanceForWarp(): void {
  // Switching transports drops pooled tunneled sockets via applyFreshEgress;
  // nothing extra needed here beyond the epoch bump it already performs.
}

/**
 * Activate the Tor safety net after WARP rotation gave up completely.
 * Hops Tor once (fresh circuit) and probes through the Tor proxy; on
 * success traffic switches to Tor and the WARP miner starts. Returns true
 * when Tor is now carrying traffic.
 */
async function activateTorSafetyNet(): Promise<boolean> {
  if (!torSafetyCanActivate()) return false
  if (activeTransport === 'tor') return true
  const hop = await hopTorOnce()
  if (!hop.ok) {
    recordEvent('error', `Tor safety hop failed: ${hop.output.slice(0, 120)}`)
    return false
  }
  const torProxy = torSafetyProxyAddress()
  const ready = await waitForEgressProxy(torProxy)
  if (!ready) {
    recordEvent('error', `Tor proxy (${torProxy}) not accepting connections after safety hop`)
    return false
  }
  const identity = await probeIdentityThroughProxy(torProxy)
  const block = normalizeEgressBlock(identity?.address)
  activeTransport = 'tor'
  torSafetyActivatedAt = Date.now()
  applyFreshEgress()
  if (identity && block) {
    setCurrentEgressIdentity(identity)
  }
  noteRotationSucceeded(block)
  recordEvent(
    'rotation',
    `Tor safety net active (${block || 'address unverified'}) — WARP miner keeping watch`,
  )
  scheduleTorSafetyMiner()
  return true
}

async function rotateForFreeLimit(
  confirmedBurn = false,
  budgetScale = 1,
  signal?: AbortSignal,
  burnBlock?: string,
  burnEpoch?: number,
  burnResetAt?: number,
): Promise<boolean> {
  if (isOpenHopDisabled()) {
    lastRotationOutcome = 'failed'
    return false
  }
  if (rotationPromise) {
    return joinSharedRotation(confirmedBurn, budgetScale, signal, burnBlock, burnResetAt)
  }
  if (signal?.aborted) {
    lastRotationOutcome = 'deferred'
    return false
  }
  const cooldown = rotationFailureCooldownMs()
  if (
    cooldown > 0 &&
    lastFailedRotationAt > 0 &&
    Date.now() - lastFailedRotationAt < cooldown
  ) {
    // Deferred, not failed: no hop happened, so tight retry loops must not
    // count this against their failed-rotation budget.
    lastRotationOutcome = 'deferred'
    return false
  }
  if (!rotationPromise) {
    lastRotationOutcome = undefined
    const controller = new AbortController()
    const shared: SharedRotation = {
      promise: Promise.resolve(false),
      controller,
      waiters: 1,
      deadlineAt: Date.now() + rotationBudgetMs(budgetScale),
    }
    sharedRotation = shared
    rotationPromise = (async () => {
      // Cross-process rotation lease: the broker lets only one vapecode session
      // hop WARP at a time. If another session holds it, this caller reports no
      // rotation (its own loop retries/backs off) instead of stampeding the
      // same WARP connection with parallel hops. Disabled/unavailable
      // proceed unleased (fail-open).
      let leaseHandle: BrokerLeaseHandle | undefined
      let broker: BrokerClient | undefined
      {
        const leaseResult = await acquireBrokerLease(
          'rotate',
          rotationBudgetMs(budgetScale) + 5_000,
        )
        if (leaseResult.status === 'acquired') {
          leaseHandle = leaseResult.handle
          broker = leaseHandle.broker
        } else if (leaseResult.status === 'contended') {
          lastRotationError = 'another session is rotating the egress right now'
          lastRotationOutcome = 'deferred'
          return false
        }
      }
      try {
        await mergeBrokerLedger().catch(() => undefined)
        const mode = rotationMode()
        if (mode === 'none') {
          lastRotationError = 'egress rotation is disabled'
          lastRotationOutcome = 'failed'
          return false
        }
        if (controller.signal.aborted) {
          lastRotationOutcome = 'deferred'
          return false
        }
        // A live hop always goes through the default proxy chain; a stale pool
        // override must not shadow the WARP/Tor endpoint this rotation targets.
        poolEndpointOverride = undefined
        const canProbe = !probeDisabled()
        const before = canProbe
          ? await probeEgressIdentity().catch(() => undefined)
          : undefined
        const beforeBlock = normalizeEgressBlock(before?.address)
        // Burn the block the caller's attempt actually used. Resolution:
        // (a) no snapshot + confirmed burn → the pre-hop probe (nothing else
        //     exists yet); (b) snapshot with the epoch unchanged since the
        //     attempt → the pre-hop probe still measures the address that
        //     attempt used (the snapshot global can be stale when WARP moved
        //     externally without an epoch bump), so prefer it when present;
        // (c) snapshot with a moved epoch (a concurrent rotation already
        //     left that block behind) → burn the snapshot, never the probe,
        //     which would burn the fresh block we just rotated into.
        const snapshotBlock = normalizeEgressBlock(burnBlock)
        const epochUnchanged = burnEpoch !== undefined && burnEpoch === rotationEpoch
        const probeBlock = confirmedBurn ? beforeBlock : undefined
        const burnTarget =
          (!snapshotBlock ? probeBlock : undefined) ??
          (epochUnchanged && probeBlock ? probeBlock : snapshotBlock)
        if (confirmedBurn && burnTarget) {
          markBurnedBlock(burnTarget, Date.now(), burnResetAt)
          if (broker) void broker.markBurned(burnTarget, Date.now(), burnResetAt).catch(() => undefined)
          recordBlockRequest(burnTarget, 'limit')
          if (poolEnabled()) {
            void markPoolEntryBurned(burnTarget, burnResetAt).catch(() => undefined)
          }
        }
        // Adopt-before-hop: while this session waited for the lease (or was
        // deferred by an earlier attempt), a peer may already have rotated
        // the shared egress onto a fresh, usable block. The pre-hop probe
        // above measured that peer's result. Adopting is only evidence-based
        // when the caller's snapshot is provably stale — its epoch has
        // moved (a local rotation already left that block behind) or the
        // snapshot block is now burned by a peer. A merely differing probe
        // with an unchanged epoch just means the global snapshot was stale
        // (e.g. the tunnel moved externally); this rotation was still asked
        // to hop and must not silently skip it.
        const attemptBlock = normalizeEgressBlock(burnBlock)
        const snapshotStale =
          (attemptBlock !== '' && burnEpoch !== undefined && burnEpoch !== rotationEpoch) ||
          (attemptBlock !== '' && isBurnedOrShared(attemptBlock))
        if (
          canProbe &&
          beforeBlock &&
          attemptBlock &&
          snapshotStale &&
          before?.warp !== 'off' &&
          beforeBlock !== attemptBlock &&
          beforeBlock !== burnTarget &&
          !isBurnedOrShared(beforeBlock)
        ) {
          applyFreshEgress()
          setCurrentEgressIdentity(before)
          noteRotationSucceeded(attemptBlock || beforeBlock)
          recordBlockRequest(beforeBlock, 'ok')
          if (broker) {
            void broker
              .reportIdentity({
                address: before.address,
                block: beforeBlock,
                warp: before.warp,
                colo: before.colo,
              })
              .catch(() => undefined)
          }
          recordEvent(
            'rotation',
            `Adopted egress ${beforeBlock} rotated by another session — skipping hop`,
          )
          if (poolEnabled()) schedulePoolRefill()
          return true
        }
        const tries = hopTries()
        // At most one WARP-proxy repair per rotation invocation (defect B):
        // when the proxy port itself is down every hop fails for that reason
        // alone, and the repair suppressed during rotation is exactly what
        // would unblock it. Repair never triggers another rotation.
        let warpRepairAttempted = false
        rotationWarpOff = false
        for (let attempt = 1; attempt <= tries; attempt++) {
          if (controller.signal.aborted) {
            lastRotationOutcome = 'deferred'
            return false
          }
          if (Date.now() >= shared.deadlineAt) {
            lastRotationError = `rotation budget (${rotationBudgetMs(budgetScale)}ms) exhausted`
            break
          }
          await waitForAddressPace(mode, shared.deadlineAt, controller.signal)
          await waitForHopGap(shared.deadlineAt, controller.signal)
          if (controller.signal.aborted) {
            lastRotationOutcome = 'deferred'
            return false
          }
          lastEgressHopAt = Date.now()
          const hop = await performEgressHop(mode)
          if (controller.signal.aborted) {
            lastRotationOutcome = 'deferred'
            return false
          }
          if (!hop.ok) {
            lastRotationError = hop.output
            recordEvent('error', `Rotation failed (${mode}): ${hop.output.slice(0, 120)}`)
            // A missing CLI never fixes itself inside this loop.
            if (/not found|no such file/i.test(hop.output)) break
            await pauseBeforeNextHop(attempt, tries, deadline)
            continue
          }
          if (Date.now() >= shared.deadlineAt) {
            lastRotationError = `rotation budget (${rotationBudgetMs(budgetScale)}ms) exhausted`
            break
          }
          const proxyAddress = selectedProxyAddress()
          let ready =
            mode === 'vpn'
              ? (await resolveVpnBindAddress()) !== undefined
              : await waitForEgressProxy(proxyAddress)
          if (!ready) {
            // warp-cli reporting Connected (hop.ok) does not mean the local
            // SOCKS proxy accepts connections again; say exactly that instead
            // of claiming the hop failed or succeeded. One repair attempt per
            // rotation invocation, then give the proxy a fresh wait.
            lastRotationError = `egress proxy (${proxyAddress}) is not accepting connections after hop`
            recordEvent('error', `Rotation try ${attempt}: ${lastRotationError}`)
            if (!warpRepairAttempted && canRepairWarpProxy(proxyAddress)) {
              warpRepairAttempted = true
              await recoverWarpProxy(true, undefined, { fromRotation: true })
              ready = await waitForEgressProxy(proxyAddress)
            }
            if (!ready) {
              await pauseBeforeNextHop(attempt, tries, shared.deadlineAt)
              continue
            }
          }
          proxyAvailability.set(proxyAddress, { available: true, checkedAt: Date.now() })
          let after = canProbe
            ? await probeEgressIdentity().catch(() => undefined)
            : undefined
          let afterBlock = normalizeEgressBlock(after?.address)
          if (canProbe && beforeBlock && afterBlock === beforeBlock) {
            // A probe taken while the old tunnel is still draining can report
            // the previous block. Recheck once after a short settle before
            // spending another key rotation on the same answer.
            await sleepMs(SAME_BLOCK_RECHECK_DELAY_MS)
            const recheck = await probeEgressIdentity().catch(() => undefined)
            if (recheck) {
              after = recheck
              afterBlock = normalizeEgressBlock(recheck.address) ?? afterBlock
            }
          }
          if (controller.signal.aborted) {
            lastRotationOutcome = 'deferred'
            return false
          }
          if (!afterBlock) {
            if (!canProbe || !beforeBlock) {
              // No trace reachable: nothing to measure against, so trust the
              // hop the way the old path did instead of refusing to rotate.
              applyFreshEgress()
              setCurrentEgressIdentity(undefined)
              noteRotationSucceeded(beforeBlock)
              recordEvent('rotation', `Rotated egress via ${mode} (address unverified)`)
              if (poolEnabled()) schedulePoolRefill()
              return true
            }
            lastRotationError = 'could not read the egress address after rotating'
            recordEvent('error', `Rotation try ${attempt}: ${lastRotationError}`)
            await pauseBeforeNextHop(attempt, tries, shared.deadlineAt)
            continue
          }
          if (mode === 'warp' && after?.warp === 'off') {
            // warp-cli says "Connected" while traffic may still leave on the
            // real address. In non-turbo mode another hop will not change a
            // genuinely disconnected tunnel, so stop cycling. In turbo mode
            // this is frequently a stale read taken while the tunnel drains,
            // so keep trying: the outer loop re-enters rotation and
            // re-probes until warp reports on (or the caller aborts).
            if (isOpenHopTurboModeEnabled()) {
              lastRotationError =
                'WARP probe still warming up after hop (warp:off) — retrying in turbo'
              recordEvent('error', `Rotation try ${attempt}: ${lastRotationError}`)
              await pauseBeforeNextHop(attempt, tries, shared.deadlineAt)
              continue
            }
            rotationWarpOff = true
            lastRotationOutcome = 'warp-off'
            lastRotationError =
              'WARP reports connected but traffic still leaves on your own address'
            recordEvent('error', `Rotation stopped: ${lastRotationError}`)
            break
          }
          if (beforeBlock && afterBlock === beforeBlock) {
            lastRotationError = `Cloudflare handed back the same block (${afterBlock})`
            recordEvent('rotation', `Rotation try ${attempt}: ${lastRotationError}`)
            await pauseBeforeNextHop(attempt, tries, shared.deadlineAt)
            continue
          }
          if (isBurnedOrShared(afterBlock)) {
            lastRotationError = `rotated into a block already used up today (${afterBlock})`
            recordEvent('rotation', `Rotation try ${attempt}: ${lastRotationError}`)
            await pauseBeforeNextHop(attempt, tries, shared.deadlineAt)
            continue
          }
          applyFreshEgress()
          setCurrentEgressIdentity(after ?? { address: afterBlock })
          noteRotationSucceeded(beforeBlock || afterBlock)
          recordBlockRequest(afterBlock, 'ok')
          if (broker) {
            void broker
              .reportIdentity({
                address: after?.address ?? afterBlock,
                block: afterBlock,
                warp: after?.warp,
                colo: after?.colo,
              })
              .catch(() => undefined)
          }
          recordEvent(
            'rotation',
            `Rotated egress ${beforeBlock || '?'} -> ${afterBlock} via ${mode}`,
          )
          if (poolEnabled()) {
            if (after?.address) {
              void mineEgress(selectedProxyAddress()).catch(() => undefined)
            }
            schedulePoolRefill()
          }
          return true
        }
        hopStats.rotationsFailed += 1
        lastFailedRotationAt = Date.now()
        consecutiveFailedRotations += 1
        if (lastRotationOutcome !== 'warp-off') lastRotationOutcome = 'failed'
        recordEvent('error', `Rotation gave up: ${lastRotationError ?? 'no fresh address'}`)
        // WARP (or the active transport) is exhausted: hand traffic to the
        // Tor safety net if configured, instead of surfacing the limit.
        // The broker lease is still held here, so the miner's later hops
        // stay serialized behind this rotation.
        if (mode === 'warp' && activeTransport === 'warp' && !controller.signal.aborted) {
          if (await activateTorSafetyNet()) return true
        }
        return false
      } catch (error: any) {
        lastRotationError = error?.message ?? String(error)
        hopStats.rotationsFailed += 1
        lastFailedRotationAt = Date.now()
        consecutiveFailedRotations += 1
        lastRotationOutcome = 'failed'
        recordEvent('error', `Rotation failed: ${lastRotationError.slice(0, 120)}`)
        return false
      } finally {
        await releaseBrokerLease(leaseHandle)
      }
    })().finally(() => {
      rotationPromise = undefined
      if (sharedRotation === shared) sharedRotation = undefined
    })
    shared.promise = rotationPromise
    return awaitSharedRotation(shared, signal)
  }
  return await rotationPromise!
}

function isGoActiveRefusal(text: string): boolean {
  // Upstream's FreeLimitGoActiveError means the workspace has OpenCode Go and
  // the free model is not eligible there; hopping egress cannot fix it and it
  // is non-retryable (switch to an OpenCode Go model instead).
  return /freelimitgoactiveerror|go_active/i.test(text)
}

/** Structured error codes reported by OpenCode Zen in `error.type`/`error.code`. */
function structuredErrorCodes(text: string): string[] {
  const codes: string[] = []
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const collect = (value: unknown): void => {
      if (typeof value === 'string' && value) codes.push(value.toLowerCase())
    }
    const error = parsed?.error as Record<string, unknown> | undefined
    collect(parsed?.code)
    collect(parsed?.type)
    collect(error?.code)
    collect(error?.type)
    collect(error?.error_type)
    const details = Array.isArray(error?.details) ? error.details : []
    for (const detail of details) {
      if (detail && typeof detail === 'object') {
        collect((detail as Record<string, unknown>).reason)
      }
    }
    const metadata = parsed?.metadata as Record<string, unknown> | undefined
    collect(metadata?.reason)
  } catch {
    // Non-JSON bodies carry no structured code; callers fall back to wording.
  }
  return codes
}

/**
 * True only when the upstream actually reported the per-egress free-tier
 * quota as exhausted — the one signal that makes an address "used up" for
 * the day. Mirrors upstream's own classification: `FreeUsageLimitError` in a
 * structured error code. A generic 429 throttle (`rate_limit_error`,
 * `too_many_requests`), a 402 billing refusal, or stray words like “usage”
 * anywhere in the body never burn an address: it may have served hundreds of
 * requests and still be far from its (unpublished) daily limit.
 */
/** Extract `error.message` / `message` text for wording fallback checks. */
function errorMessageText(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const error = parsed?.error as Record<string, unknown> | string | undefined
    if (typeof error === 'string') return error
    if (typeof error?.message === 'string') return error.message
    if (typeof parsed?.message === 'string') return parsed.message
    return ''
  } catch {
    return text
  }
}

/**
 * Message-wording fallback for free-limit bodies that carry no structured
 * `FreeUsageLimitError` code (some gateways rewrite the body to a generic
 * "Rate limit exceeded. Please try again later." while upstream still
 * counts the hit against the egress). Narrow on purpose: the whole
 * message must be the generic rate-limit sentence (or name the free limit
 * explicitly) — stray "usage/limit" words elsewhere in a body must not burn
 * an address. Structured throttle codes always win over wording.
 */
function isFreeLimitWording(text: string): boolean {
  const message = errorMessageText(text).trim().toLowerCase()
  if (!message) return false
  if (/free[\s_-]*(usage[\s_-]*)?limit|free-usage|free usage limit|freeusagelimiterror/.test(message)) {
    return true
  }
  // The exact generic sentence Zen returns for the per-egress free cap.
  if (/^rate limit exceeded\.?\s*please try again later\.?$/.test(message)) {
    return true
  }
  if (/^rate limit exceeded\.?$/.test(message)) return true
  return false
}

/**
 * True only when the body carries upstream's structured
 * `FreeUsageLimitError` signal (code field or `[label]` prefix) — as
 * opposed to message wording that merely sounds like the free limit.
 */
function hasStructuredFreeLimitSignal(text: string): boolean {
  if (isGoActiveRefusal(text)) return false
  const codes = structuredErrorCodes(text)
  if (codes.includes('freeusagelimiterror') || codes.includes('free-usage-limit') || codes.includes('free_usage_limit')) {
    return true
  }
  // Some gateways rewrite the body and keep the original code as a
  // `[code]` label at the start of the message (upstream provider-error.ts).
  const label = /^\W{0,3}\[([A-Za-z0-9_.-]+)\]/.exec(text.trim())?.[1]?.toLowerCase()
  return label === 'freeusagelimiterror'
}

function isQuotaExhaustionResponse(status: number, text: string): boolean {
  if (status !== 429 && status !== 402 && status !== 403) return false
  if (isGoActiveRefusal(text)) return false
  if (hasStructuredFreeLimitSignal(text)) return true
  // A structured throttle code (rate_limit_error / too_many_requests /
  // throttling) is upstream's retryable class: wording never upgrades it
  // to a burn.
  const codes = structuredErrorCodes(text)
  const isThrottleCode = codes.some(
    code =>
      code.includes('ratelimit') ||
      code.includes('rate_limit') ||
      code.includes('rate-limit') ||
      code === 'too_many_requests' ||
      code.includes('throttling'),
  )
  if (isThrottleCode) return false
  return isFreeLimitWording(text)
}

function isFreeLimitResponse(
  status: number,
  text: string,
  headers?: Headers,
): boolean {
  if (isGoActiveRefusal(text)) return false
  if (isQuotaExhaustionResponse(status, text)) return true
  // A plain 429 with no Retry-After and no structured rate-limit code is
  // treated as the free-tier limit rather than a transient per-minute
  // throttle (which carries Retry-After), but it does not permanently burn
  // the current block because it lacks an explicit exhaustion signal. A
  // confirmed free-limit body (checked above) still counts even when
  // Retry-After is present. A structured throttle code (rate_limit_error,
  // too_many_requests, throttling) is upstream's retryable class and is
  // passed through untouched on the same address.
  if (status === 429) {
    const codes = structuredErrorCodes(text)
    const isThrottleCode = codes.some(
      code =>
        code.includes('ratelimit') ||
        code.includes('rate_limit') ||
        code.includes('rate-limit') ||
        code === 'too_many_requests' ||
        code.includes('throttling'),
    )
    if (isThrottleCode) return false
    // A fabricated 60–75 min Retry-After is not a real throttle signal
    // either: treat the bare 429 as the free-limit hit it is.
    const retryAfter = headers?.get('retry-after')
    if (!retryAfter || isFabricatedRetryAfter(retryAfter, Date.now())) return true
  }
  return false
}

/**
 * Circuit-breaker threshold: consecutive verified-block-change survivals of
 * the free limit after which turbo gives up and surfaces the 429. 0 disables
 * (pure turbo). Read per call so tests can flip it via env.
 */
export function circuitBreakerLimit(): number {
  const text = process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER?.trim()
  if (text === undefined || text === '') return DEFAULT_CIRCUIT_BREAKER_LIMIT
  const raw = Number(text)
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw)
  return DEFAULT_CIRCUIT_BREAKER_LIMIT
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined
  // Upstream fabricates a 60–75 min wait on free-limit responses; it is not
  // a real throttle window (reference discards it too). Ignoring it here
  // keeps such hits in the breaker/routing math as quota hits instead of
  // "deferred to the outer retry layer on the same spent address".
  if (isFabricatedRetryAfter(value, Date.now())) return undefined
  const seconds = Number(value.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.floor(seconds * 1000)
  const when = Date.parse(value)
  if (Number.isFinite(when)) return Math.max(0, when - Date.now())
  return undefined
}

function maxFreeLimitRotations(): number {
  // Turbo contract (hard): explicit MAX_ROTATIONS never caps a turbo fetch.
  // An env override that silently re-imposed a finite cap while turbo is ON
  // is exactly how free-limit 429s leaked back to callers. The override
  // still applies in bounded (non-turbo) mode.
  if (isOpenHopTurboModeEnabled()) return Number.POSITIVE_INFINITY
  const raw = Number(process.env.VAPECODE_OPENHOP_MAX_ROTATIONS)
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw)
  return DEFAULT_MAX_FREE_LIMIT_ROTATIONS
}

/**
 * Turbo checkpoint interval (env VAPECODE_OPENHOP_MAX_ELAPSED_MS overrides;
 * 0 disables checkpoints). Turbo contract: a free-limit (or transient)
 * error is NEVER returned to the caller while turbo is on — the only exit is
 * the caller's own abort (Esc / Ctrl-C). Each elapsed multiple of this
 * interval is logged so long rotations stay observable in /openhop,
 * and the backoff between attempts grows with each checkpoint. The old
 * behavior of returning the last 429 at a wall-clock cap is gone: that cap
 * is exactly what surfaced "Free usage limit reached" to users with turbo
 * ON after 10 minutes of unlucky hops.
 */
function turboMaxElapsedMs(): number | null {
  if (!isOpenHopTurboModeEnabled()) return null
  const raw = Number(process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS)
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw) || null
  return DEFAULT_TURBO_MAX_ELAPSED_MS
}

/** Log (once per interval multiple) that a turbo fetch is still rotating. */
function noteTurboCheckpoint(
  fetchStartedAt: number,
  intervalMs: number | null,
  seen: { n: number },
  context: string,
): void {
  if (intervalMs === null || intervalMs <= 0) return
  const elapsed = Date.now() - fetchStartedAt
  const due = Math.floor(elapsed / intervalMs)
  if (due > seen.n) {
    seen.n = due
    recordEvent(
      'error',
      `OpenHop turbo: ${context} still rotating after ${Math.round(elapsed / 1000)}s — continuing (Esc to stop)`,
    )
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

/** Network error codes that mean "this egress path hiccuped" — retrying on a
 * fresh egress is safe and usually succeeds. */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_DESTROYED',
  // Synthetic marker set on errors rebuilt from our own gateway's 502 body
  // (see the gateway-error branch in openHopFetchInner).
  'OPENHOP_GATEWAY_ERROR',
])

/** Walk an error's `cause` chain (≤5 deep) collecting string codes + messages. */
function unwrapErrorDetails(error: unknown): { codes: string[]; messages: string[] } {
  const codes: string[] = []
  const messages: string[] = []
  let current: unknown = error
  let depth = 0
  while (current && depth < 5) {
    if (typeof current === 'object') {
      const record = current as { code?: unknown; message?: unknown; cause?: unknown }
      if (typeof record.code === 'string') codes.push(record.code)
      if (typeof record.message === 'string') messages.push(record.message)
      if (record.cause !== undefined && record.cause !== current) {
        current = record.cause
        depth++
        continue
      }
    }
    break
  }
  return { codes, messages }
}

/**
 * True for thrown fetch/socket failures caused by a dead or resetting egress
 * path (ECONNRESET etc. anywhere in the cause chain). These used to escape
 * openHopFetch uncaught — the retry/rotate loop only handled HTTP 429s — and
 * surface to the caller as a raw `502 OpenCode request failed: ECONNRESET`.
 */
function isTransientNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { codes, messages } = unwrapErrorDetails(error)
  if (codes.some(code => TRANSIENT_NETWORK_CODES.has(code))) return true
  const text = messages.join(' ').toLowerCase()
  return (
    text.includes('socket hang up') ||
    text.includes('connection reset') ||
    text.includes('fetch failed') ||
    text.includes('other side closed') ||
    text.includes('client network socket disconnected') ||
    text.includes('terminated') ||
    // Bun's native fetch proxy turns a non-200 CONNECT reply from the local
    // gateway into "Proxy refused to open a tunnel: <status>". During a hop
    // the SOCKS relay may refuse the tunnel for a moment; that is a dead
    // egress path, not a terminal failure.
    text.includes('refused to open a tunnel') ||
    text.includes('proxy refused') ||
    text.includes('tunnel refused') ||
    text.includes('failed to open a tunnel')
  )
}

function transientErrorLabel(error: unknown): string {
  const { codes, messages } = unwrapErrorDetails(error)
  const code = codes.find(c => TRANSIENT_NETWORK_CODES.has(c)) ?? codes[0]
  return code ?? messages[0]?.slice(0, 120) ?? String(error).slice(0, 120)
}

/** Terminal response when transient retries are exhausted: a real Response
 * carrying `x-should-retry: false` instead of a thrown socket error, so the
 * provider layer stops here instead of surfacing a raw 502. */
function exhaustedTransientResponse(error: unknown): Response {
  const headers = new Headers({
    'content-type': 'text/plain',
    'x-should-retry': 'false',
    'x-openhop-giveup': 'transient-exhausted',
  })
  return trackActiveResponse(
    new Response(
      `OpenHop: transient network error exhausted retries (${transientErrorLabel(error)})`,
      { status: 502, headers },
    ),
  )
}

function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function isReplayableBody(body: unknown): boolean {
  if (body == null || typeof body === 'string') return true
  if (body instanceof URLSearchParams) return true
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true
  return false
}

function isReplayableInput(input: string | URL | Request, init?: RequestInit): boolean {
  if (typeof Request !== 'undefined' && input instanceof Request) {
    if (init?.body !== undefined) return isReplayableBody(init.body)
    return input.body === null
  }
  return isReplayableBody(init?.body)
}

function normalizeFetchInput(
  input: string | URL | Request,
  init?: RequestInit,
): { input: string | URL; init?: RequestInit } {
  if (!(typeof Request !== 'undefined' && input instanceof Request)) {
    return { input: input as string | URL, init }
  }
  const base = {
    method: input.method,
    headers: input.headers,
    body: input.body ?? undefined,
    signal: input.signal,
    redirect: input.redirect,
    integrity: input.integrity,
    keepalive: input.keepalive,
    referrer: input.referrer,
    referrerPolicy: input.referrerPolicy,
    ...(input.body ? { duplex: 'half' } : {}),
  } as RequestInit
  if (!init) return { input: input.url, init: base }
  const merged = { ...base, ...init } as any
  if (init.body !== undefined && isReplayableBody(init.body)) {
    delete merged.duplex
  }
  return { input: input.url, init: merged }
}

export interface OpenHopFetchInit extends RequestInit {
  /** Invoked after a successful egress rotation so callers can refresh
   * identity headers (e.g. OpenCode session IDs) on the retried request. */
  refreshHeaders?: (headers: Headers) => void
}

type TestIpVerdict = 'works' | 'spent' | 'unknown'

/**
 * Test-IP-first opt-outs: `VAPECODE_OPENHOP_TEST_IP=0` (or config
 * `openhopTestIpFirst: false`) disables the probe entirely; unreadable
 * config defaults ON like turbo. Non-free traffic never enters the
 * gateway, so this only ever gates free-model probes.
 */
function testIpFirstEnabled(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_TEST_IP?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  try {
    return getGlobalConfig().openhopTestIpFirst !== false
  } catch {
    return true
  }
}

/**
 * Test-IP-first (reference `zen_guard._test_ip_first` + `ip_probe.py`):
 * verify a freshly taken egress with one tiny request through the gateway
 * — same URL and headers as the caller's request (auth/identity included),
 * body shrunk to a one-token completion — BEFORE the real payload is
 * spent on it. A spent verdict means the address answered the free limit
 * to the probe; the caller burns it and rotates without the user ever
 * seeing a 429 on their request. Anything inconclusive (transient error,
 * timeout, non-quota refusal) is 'unknown' and the real request proceeds
 * exactly as it would have without the probe.
 *
 * Cost control: the probe body keeps `stream: true` (real calls stream)
 * but asks for `max_tokens: 1` and drops tools/history, so it costs one
 * tiny completion instead of a full-context replay. The response stream
 * is drained/aborted immediately — the verdict only needs the status and,
 * for a 429, the error body.
 *
 * Only JSON chat-completions-shaped bodies are probed; anything else
 * (non-JSON, counts/embeddings endpoints, missing URL) returns 'unknown'
 * without a network round trip.
 */
async function probeFreshBlockWithTestRequest(
  input: string | URL | Request,
  init: OpenHopFetchInit | undefined,
  signal: AbortSignal | undefined,
): Promise<TestIpVerdict> {
  // Coalesce per epoch: concurrent fetches on the same fresh block share
  // one probe. The originator's request shape (URL/auth/model) is used;
  // joiners keep their own signal via raceWithAbort at the call site,
  // and this probe runs on its own timeout controller.
  const epoch = rotationEpoch
  const cached = cachedTestIpVerdict(epoch)
  if (cached === 'works' || cached === 'spent') return cached
  if (inflightTestProbe && inflightTestProbe.epoch === epoch) {
    return inflightTestProbe.promise
  }
  const promise = probeFreshBlockWithTestRequestInner(input, init, signal).then(verdict => {
    rememberTestIpVerdict(epoch, verdict)
    return verdict
  })
  inflightTestProbe = { epoch, promise }
  void promise.finally(() => {
    if (inflightTestProbe?.epoch === epoch && inflightTestProbe.promise === promise) {
      inflightTestProbe = undefined
    }
  })
  return promise
}

async function probeFreshBlockWithTestRequestInner(
  input: string | URL | Request,
  init: OpenHopFetchInit | undefined,
  signal: AbortSignal | undefined,
): Promise<TestIpVerdict> {
  const timeoutMs = Number(process.env.VAPECODE_OPENHOP_TEST_IP_TIMEOUT_MS)
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45_000
  try {
    const url = normalizeFetchInput(input, init).input
    const urlText = typeof url === 'string' ? url : url.toString()
    if (!/chat\/completions|messages|responses/.test(urlText)) return 'unknown'
    const rawBody = typeof init?.body === 'string' ? init.body : undefined
    if (!rawBody) return 'unknown'
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>
    } catch {
      return 'unknown'
    }
    // Keep model/stream shape; one-token output, no tools, one user turn.
    const probeBody: Record<string, unknown> = {
      ...parsed,
      messages: [{ role: 'user', content: 'ok' }],
      max_tokens: 1,
      max_completion_tokens: 1,
      tools: undefined,
      tool_choice: undefined,
    }
    delete probeBody.tools
    delete probeBody.tool_choice
    delete probeBody.functions
    delete probeBody.function_call
    const body = JSON.stringify(probeBody)
    const { refreshHeaders: _ignored, signal: _callerSignal, ...rest } = init ?? {}
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), budgetMs)
    const onCallerAbort = () => controller.abort()
    try {
      signal?.addEventListener('abort', onCallerAbort, { once: true })
      let response: Response
      if (isBunRuntime()) {
        const gatewayUrl = await raceWithAbort(getOpenHopGatewayUrl(), controller.signal)
        throwIfAborted(controller.signal)
        response = await fetch(urlText, {
          ...(rest as any),
          body,
          signal: controller.signal,
          proxy: {
            url: gatewayUrl,
            headers: { [GATEWAY_TOKEN_HEADER]: GATEWAY_TOKEN },
          },
        } as any)
      } else {
        const dispatcher = await raceWithAbort(getOpenHopDispatcher(), controller.signal)
        throwIfAborted(controller.signal)
        response = (await undiciFetch(urlText, {
          ...(rest as any),
          body,
          signal: controller.signal,
          dispatcher,
        } as any)) as unknown as Response
      }
      if (response.ok) {
        controller.abort()
        return 'works'
      }
      if (response.status === 429 || response.status === 402 || response.status === 403) {
        const text = await response.text().catch(() => '')
        const headers = new Headers(response.headers)
        if (isGoActiveRefusal(text)) return 'unknown'
        if (isFreeLimitResponse(response.status, text, headers)) return 'spent'
        return 'unknown'
      }
      return 'unknown'
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onCallerAbort)
    }
  } catch {
    return 'unknown'
  }
}

function proactiveRotationMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_PROACTIVE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

/** Current egress /64 from the globals (rotation/probe maintained). */
function getCurrentEgressBlock(): string | undefined {
  return lastEgressBlock
}

/** Cached egress identity — one trace probe per minute, not per request. */
async function currentEgressIdentity(): Promise<EgressIdentity | undefined> {
  if (cachedIdentity && Date.now() - cachedIdentityAt < IDENTITY_TTL_MS) return cachedIdentity
  const epochAtProbe = rotationEpoch
  const identity = await probeEgressIdentity().catch(() => undefined)
  if (identity) {
    // A rotation landing mid-probe invalidates the answer: caching it would
    // resurrect the previous egress as "current" after applyFreshEgress
    // cleared the cache. Drop stale writes; the caller still gets a value,
    // just not a cached one.
    if (rotationEpoch === epochAtProbe) {
      setCurrentEgressIdentity(identity)
    }
  }
  return identity
}

/**
 * Skip the wasted round trip when this address already answered with the free
 * limit today: take a fresh one before sending, not after being rejected.
 */
async function rotateIfCurrentBlockBurned(signal?: AbortSignal): Promise<void> {
  await mergeBrokerLedger().catch(() => undefined)
  if (probeDisabled()) return
  if (rotationMode() === 'none') return
  // Cold-start hole (fixed): with both ledgers empty the check used to
  // return without ever probing — a first fetch after restart could spend
  // its request (and surface a 429) discovering that the block was burned
  // before the detached shared sync landed. Probe identity once (the
  // 60s identity cache makes this a no-op for the rest of the minute);
  // the burned check below then decides with knowledge of the ledger.
  if (burnedBlockCount() === 0 && sharedBurnLiveCount() === 0 && cachedIdentity) return
  const epochAtProbe = rotationEpoch
  const identity = await raceWithAbort(currentEgressIdentity(), signal).catch(() => undefined)
  // A concurrent rotation already left the probed block behind; acting on it
  // (switch/burn) would target an egress nobody is on anymore.
  if (rotationEpoch !== epochAtProbe) return
  const block = normalizeEgressBlock(identity?.address)
  if (!block || (!isBurnedBlock(block) && !isSharedBurned(block))) return
  if (await raceWithAbort(tryBufferedEgressSwitch(block, signal), signal).catch(() => false)) {
    recordEvent('rotation', `Current egress ${block} is used up today — switched to buffered egress`)
    return
  }
  recordEvent('rotation', `Current egress ${block} is used up today — rotating before the request`)
  await raceWithAbort(rotateForFreeLimit(), signal).catch(() => false)
}

function maybeProactiveRotate(): Promise<boolean> | undefined {
  const interval = proactiveRotationMs()
  if (interval <= 0 || activeFetches > 0) return undefined
  if (rotationMode() === 'none') return undefined
  if (rotationMode() === 'warp' && !findWarpCli()) return undefined
  const last = hopStats.lastRotationAt
  if (last !== undefined && Date.now() - last < interval) return undefined
  return rotateForFreeLimit()
}

function trackActiveResponse(response: Response, onDone?: () => void): Response {
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    onDone?.()
    return response
  }
  activeFetches += 1
  markFetchActivity()
  let released = false
  const release = () => {
    if (released) return
    released = true
    activeFetches = Math.max(0, activeFetches - 1)
    markFetchActivity()
    onDone?.()
  }
  if (!response.body) {
    release()
    return response
  }
  const reader = response.body.getReader()
  const tracked = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          release()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    async cancel(reason) {
      release()
      await reader.cancel(reason).catch(() => undefined)
    },
  })
  return new Response(tracked, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

function applyRefreshedHeaders(
  init: RequestInit | undefined,
  refresh: ((headers: Headers) => void) | undefined,
): RequestInit | undefined {
  if (!refresh || !init) return init
  const headers = new Headers(init.headers)
  refresh(headers)
  return { ...init, headers }
}

export async function openHopFetch(
  input: string | URL | Request,
  init?: OpenHopFetchInit,
): Promise<Response> {
  if (isOpenHopDisabled()) {
    const { refreshHeaders: _ignored, ...rest } = init ?? {}
    return fetch(input, rest)
  }
  pendingFetches += 1
  markFetchActivity()
  try {
    return await openHopFetchInner(input, init)
  } finally {
    pendingFetches = Math.max(0, pendingFetches - 1)
    markFetchActivity()
  }
}

async function openHopFetchInner(
  input: string | URL | Request,
  init?: OpenHopFetchInit,
): Promise<Response> {
  ensurePredictiveWired()
  // A live fetch is the only thing allowed to (re)arm background work:
  // resume the Tor safety miner hunt while this request is in flight.
  if (activeTransport === 'tor') scheduleTorSafetyMiner()
  // Check the daily unburn boundary on every request, but never await the
  // maintenance work: expired ledger entries are already treated as fresh
  // by the time-based predicates, and the sweep only makes that durable
  // and reconsider pooled endpoints.
  scheduleExpiredBurnSweep()
  scheduleSharedBurnSync()
  scheduleTorSharedExclusions()
  scheduleWarpKeeperCheck()
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const refreshHeaders = init?.refreshHeaders
  throwIfAborted(signal)
  const prepared = normalizeFetchInput(input, init)
  const maxRotations = maxFreeLimitRotations()
  const turbo = isOpenHopTurboModeEnabled()
  // Turbo never terminates on a budget: failedRotations resets on every
  // successful hop (including hops into already-burnt blocks), and elapsed
  // checkpoints only log + grow backoff. The loop exits only when a request
  // finally succeeds, when the caller aborts (Esc), or — in non-turbo mode —
  // when the bounded rotation budget is exhausted.
  const fetchStartedAt = Date.now()
  const maxElapsedMs = turboMaxElapsedMs()
  const turboCheckpoint = { n: 0 }
  const epochBeforeProactive = getEgressRotationEpoch()
  const proactive = maybeProactiveRotate()
  if (proactive) {
    await raceWithAbort(proactive, signal).catch(() => false)
  }
  await rotateIfCurrentBlockBurned(signal).catch(() => undefined)
  // A proactive/pre-request rotation happens after headers were prepared but
  // before the first attempt; refresh identity headers now (defect E) so the
  // first attempt does not carry the stale session of the old egress.
  if (getEgressRotationEpoch() !== epochBeforeProactive) {
    prepared.init = applyRefreshedHeaders(prepared.init, refreshHeaders)
  }
  let failedRotations = 0
  /**
   * Self-inflicted transient retries: a plain same-egress retry (or a short
   * wait for the relay to settle after a hop) that must NOT consume the
   * caller's rotation budget. A gateway 502 / socket reset during a hop is
   * caused by our own rotation machinery — it is retried here, invisibly,
   * instead of surfacing to the caller where the outer retry loop
   * (10 attempts) would burn its whole budget on our own hiccup.
   */
  let selfInflictedRetries = 0
  let transientSameEgressStreak = 0
  /** Wait-for-back waits spent by this fetch (capped at 2). */
  let waitBacksUsed = 0
  // Test-IP-first state (see probeFreshBlockWithTestRequest): the epoch of
  // the last block this fetch's probe proved spent, so the pre-attempt
  // gate below does not re-enter the spent path for the same epoch while
  // this fetch's own rotation is still settling.
  let probeSpentEpoch: number | undefined
  // Circuit breaker state (per fetch): free-limit hits that survived an
  // egress rotation. The first hit of a fetch is not evidence (the block
  // may simply be genuinely exhausted); only a hit on an attempt running
  // at a newer rotation epoch than the previous attempt proves rotation
  // useless. Epoch-based counting works even when probe-derived block
  // identity is unavailable (probe disabled, trace endpoints down), which
  // is exactly the configuration where the hang this guard prevents used
  // to spin forever.
  const breakerLimit = circuitBreakerLimit()
  let verifiedChangeSurvivals = 0
  let previousAttemptEpoch: number | undefined
  let breakerTripped = false
  for (let rotations = 0; ; rotations++) {
    // A plain retry after a self-inflicted hiccup must not consume the
    // caller's rotation budget: the for-loop counter only advances on real
    // rotations/limits. Compensate here so `rotations` counts budget spent,
    // not loop iterations.
    if (selfInflictedRetries > 0) {
      rotations -= selfInflictedRetries
      selfInflictedRetries = 0
    }
    throwIfAborted(signal)
    if (pacingEnabled()) {
      const paceBlock = getCurrentEgressBlock()
      if (paceBlock) {
        const paced = await raceWithAbort(paceForBlock(paceBlock, signal), signal).catch(
          () => undefined,
        )
        if (paced && paced.waitedMs > 0) {
          hopStats.pacingWaits += 1
          hopStats.pacingWaitedMs += paced.waitedMs
          recordEvent(
            'rotation',
            `Pacing: waited ${Math.round(paced.waitedMs / 100) / 10}s before spending this address again`,
          )
        }
      }
    }
    // Test-IP-first gate: the first attempt on a freshly rotated-to block
    // (and the first attempt of the fetch when the current block has never
    // been verified) goes out as a tiny probe built from this request —
    // same URL, auth and model, one-token body — before the real payload
    // is spent on it. A spent verdict burns the block and routes through
    // the normal free-limit path below without the user ever seeing a 429.
    if (
      probeSpentEpoch !== rotationEpoch &&
      cachedTestIpVerdict(rotationEpoch) !== 'works' &&
      testIpFirstEnabled() &&
      isReplayableInput(input, init) &&
      !probeDisabled()
    ) {
      const verdict = await raceWithAbort(
        probeFreshBlockWithTestRequest(input, init, signal),
        signal,
      ).catch(() => 'unknown' as TestIpVerdict)
      if (verdict === 'spent') {
        probeSpentEpoch = rotationEpoch
        hopStats.freeLimitHits += 1
        hopStats.lastLimitAt = Date.now()
        const spentBlock = getCurrentEgressBlock()
          if (spentBlock) {
            recordFreeLimitHit(spentBlock)
            recordBlockRequest(spentBlock, 'limit')
            // The probe verdict just proved this address was taken spent:
            // roll back its working-address stamp if one was recorded.
            forgetWorkingAddress(Date.now())
            markBurnedBlock(spentBlock, Date.now())
            if (poolEnabled()) {
              void markPoolEntryBurned(spentBlock).catch(() => undefined)
            }
            recordEvent(
              'limit',
              `Test-IP-first: fresh block ${spentBlock} answered the free limit to the probe — burning it and rotating (user request untouched)`,
            )
          }
          // Same path as a real free-limit hit on this egress: buffered
          // switch first, then a live rotation. No shared report — the probe
          // only proves this address is spent, and the reference reports
          // only user-chat hits (a fresh-switch probe is never reported).
          let rotatedNow = await raceWithAbort(
            tryBufferedEgressSwitch(spentBlock, signal),
            signal,
          ).catch(() => false)
          if (!rotatedNow) {
            throwIfAborted(signal)
            rotatedNow = await rotateForFreeLimit(
              true,
              rotations + 1,
              signal,
              spentBlock,
              rotationEpoch,
              undefined,
            )
          }
          const nowOutcome = rotatedNow ? 'rotated' : getLastRotationOutcome() ?? 'failed'
          if (nowOutcome === 'rotated') {
            hopStats.retries += 1
            failedRotations = 0
          } else if (nowOutcome === 'failed' || nowOutcome === 'warp-off') {
            failedRotations += 1
          }
          if (!turbo && !rotatedNow && nowOutcome !== 'deferred') {
            hopStats.userFailures += 1
            lastGiveupReason = 'turbo-off'
            recordEvent('limit', 'OpenHop gave up: test-IP-first probe spent and rotation failed')
            return trackActiveResponse(
              new Response(
                JSON.stringify({
                  error: {
                    type: 'provider.quota',
                    message:
                      'Free usage limit reached on this address (openhop) — every fresh address answered the limit to the probe',
                  },
                }),
                {
                  status: 429,
                  statusText: 'Too Many Requests',
                  headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
                },
              ),
            )
          }
          if (selfInflictedRetries > 0) {
            rotations -= selfInflictedRetries
            selfInflictedRetries = 0
          }
          continue
        }
      if (verdict === 'works') noteWorkingAddress()
      // 'unknown' (probe inconclusive) proceeds exactly as before.
    }
    // Per-block concurrency cap: hold one slot for this whole attempt.
    // The block snapshot is taken AFTER acquiring (a slot wait may span a
    // rotation), and the slot is released on every exit path below —
    // success hands it to trackActiveResponse's stream lifetime (for SSE)
    // or releases immediately (non-streaming); failures release here.
    let releaseSlot: (() => void) | undefined
    {
      const paceBlockForSlot = getCurrentEgressBlock()
      if (paceBlockForSlot) {
        // Abort during the slot wait rejects here (never consumes a slot).
        releaseSlot = await acquireBlockSlot(paceBlockForSlot, signal)
      }
    }
    hopStats.fetchRequests += 1
    hopStats.lastRequestAt = Date.now()
    // Capture the egress this attempt actually leaves on. A concurrent fetch
    // may rotate (and reassign the global lastEgressBlock) while this request
    // is in flight; attributing its 429/success to the *new* block would burn
    // a fresh block and spare the exhausted one. All outcome bookkeeping for
    // this attempt uses this snapshot.
    const attemptBlock = getCurrentEgressBlock()
    const attemptEpoch = rotationEpoch
    let response: Response
    try {
      if (isBunRuntime()) {
        // Under Bun, undici's ProxyAgent dispatcher is ignored and requests
        // bypass the gateway. Use Bun's native fetch proxy support instead,
        // passing the per-process gateway token as proxy headers.
        const gatewayUrl = await raceWithAbort(getOpenHopGatewayUrl(), signal)
        throwIfAborted(signal)
        response = await fetch(prepared.input as any, {
          ...(prepared.init as any),
          proxy: {
            url: gatewayUrl,
            headers: { [GATEWAY_TOKEN_HEADER]: GATEWAY_TOKEN },
          },
        } as any)
      } else {
        const dispatcher = await raceWithAbort(getOpenHopDispatcher(), signal)
        throwIfAborted(signal)
        response = (await undiciFetch(prepared.input as any, {
          ...(prepared.init as any),
          dispatcher,
        })) as unknown as Response
      }
      // Reading a 429/402/403 body can itself die on a reset socket; fold it
      // into the same transient catch below instead of escaping the loop.
      if (response.status === 429 || response.status === 402 || response.status === 403) {
        response = new Response(await raceWithAbort(response.text(), signal), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }
      // A 502 whose body carries our own gateway prefix comes from the local
      // gateway, not the upstream: connectEgress failed (the SOCKS relay was
      // mid-hop, or the proxy port refused the tunnel). That is a transient
      // egress-path failure, handled like a reset socket below instead of
      // being returned to the caller as a terminal 502. A genuine upstream
      // 502 has a different body and passes through untouched.
      if (response.status === 502) {
        const gatewayBody = await raceWithAbort(response.text(), signal).catch(() => '')
        if (gatewayBody.startsWith('OpenHop gateway error:')) {
          const gatewayError = new Error(
            gatewayBody.slice('OpenHop gateway error:'.length).trim(),
          ) as Error & { code?: string }
          gatewayError.code = 'OPENHOP_GATEWAY_ERROR'
          throw gatewayError
        }
        response = new Response(gatewayBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }
    } catch (error) {
      // The attempt failed before any response: the slot is returned here
      // (the `continue` retries re-acquire) — release before every throw
      // and before the retry branches below.
      releaseSlot?.()
      releaseSlot = undefined
      throwIfAborted(signal)
      if (!isTransientNetworkError(error)) throw error
      hopStats.transientErrors += 1
      hopStats.lastLimitAt = hopStats.lastLimitAt ?? Date.now()
      const label = transientErrorLabel(error)
      // A thrown fetch has produced no response yet, so retrying here is
      // stream-safe (unlike a mid-SSE reset, which must never be replayed).
      // Non-replayable bodies also cannot be resent: surface the raw error.
      if (!isReplayableInput(input, init)) throw error
      const isGatewayError =
        error instanceof Error &&
        (error as Error & { code?: string }).code === 'OPENHOP_GATEWAY_ERROR'
      // Self-inflicted hiccup (gateway 502 while the relay hops, or a reset
      // socket on an egress a hop just moved): retry the SAME egress once
      // the relay settles instead of spending a rotation. This never
      // reaches the caller and never consumes the rotation budget — the
      // outer retry loop must not burn its attempts on our own rotation.
      if (isGatewayError || !isReplayableInput(input, init)) {
        selfInflictedRetries += 1
        const settleMs = Math.min(250 * selfInflictedRetries, 2_000)
        recordEvent(
          'error',
          `Self-inflicted egress hiccup (${label}) — retrying same egress after ${settleMs}ms (no rotation spent)`,
        )
        await raceWithAbort(sleepMs(settleMs), signal).catch(() => undefined)
        throwIfAborted(signal)
        continue
      }
      // Same-egress plain retries first: a reset socket does not prove the
      // block is exhausted, and rotating on the first one wastes a fresh
      // address. Only repeated failures on this egress earn a rotation.
      transientSameEgressStreak += 1
      if (transientSameEgressStreak <= TRANSIENT_SAME_EGRESS_RETRIES) {
        const briefBackoff = rotationBackoffMs(transientSameEgressStreak - 1)
        recordEvent(
          'error',
          `Transient network error (${label}) — same-egress retry ${transientSameEgressStreak}/${TRANSIENT_SAME_EGRESS_RETRIES} (no rotation spent)`,
        )
        if (briefBackoff > 0) {
          await raceWithAbort(sleepMs(briefBackoff), signal).catch(() => undefined)
        }
        throwIfAborted(signal)
        continue
      }
      recordEvent(
        'error',
        `Transient network error during fetch (${label}) — rotating egress and retrying`,
      )
      // Turbo contract: never surface a transient failure either. Elapsed
      // checkpoints only log; the loop continues until success or abort.
      if (turbo) {
        noteTurboCheckpoint(fetchStartedAt, maxElapsedMs, turboCheckpoint, `transient error (${label})`)
      } else if (rotations >= maxRotations) {
        lastGiveupReason = 'transient-exhausted'
        hopStats.userFailures += 1
        recordEvent('error', `OpenHop gave up after transient error (${label}): max-rotations`)
        return trackActiveResponse(exhaustedTransientResponse(error), releaseSlot)
      }
      // No burn: a reset socket does not prove this block is used up. The
      // buffered switch is still tried first (it costs no hop), then a live
      // rotation shared with any concurrent limited fetches.
      let rotated = await raceWithAbort(
        tryBufferedEgressSwitch(attemptBlock, signal),
        signal,
      ).catch(() => false)
      if (!rotated) {
        throwIfAborted(signal)
        rotated = await rotateForFreeLimit(false, rotations + 1, signal)
      }
      transientSameEgressStreak = 0
      const outcome = rotated ? 'rotated' : getLastRotationOutcome() ?? 'failed'
      if (outcome === 'rotated') {
        hopStats.retries += 1
        failedRotations = 0
      } else if (outcome === 'failed' || outcome === 'warp-off') {
        // Deferred rotations (cooldown/lease contention) did not hop and must
        // not burn the failed-rotation budget; the max-rotations bound still
        // terminates the loop in non-turbo mode.
        failedRotations += 1
        if (turbo && failedRotations % TURBO_FAILED_ROTATION_MILESTONE === 0) {
          recordEvent(
            'error',
            `OpenHop turbo: ${failedRotations} consecutive failed rotations after transient error (${label}) — continuing (Esc to stop)`,
          )
        }
        if (turbo && outcome === 'warp-off') {
          // A warp:'off' probe can be a stale read taken while the tunnel
          // drains. In turbo mode that never terminates the fetch: keep
          // rotating and re-probing until a hop reports warp on, or abort.
          recordEvent('error', 'OpenHop turbo: WARP leak probe — continuing rotation instead of stopping')
        }
      }
      if (
        !turbo &&
        !rotated &&
        outcome !== 'deferred'
      ) {
        lastGiveupReason = 'transient-exhausted'
        hopStats.userFailures += 1
        recordEvent('error', `OpenHop gave up after transient error (${label})`)
        return trackActiveResponse(exhaustedTransientResponse(error), releaseSlot)
      }
      const backoff = rotationBackoffMs(rotations)
      if (backoff > 0) {
        await raceWithAbort(sleepMs(backoff), signal)
      }
      prepared.init = applyRefreshedHeaders(prepared.init, refreshHeaders)
      throwIfAborted(signal)
      continue
    }
    if (
      response.status !== 429 &&
      response.status !== 402 &&
      response.status !== 403
    ) {
      // Only genuine successes count as usage telemetry. Non-2xx outcomes
      // (auth, validation, server errors) also reach this branch because
      // they are not quota responses; counting them as `ok` would inflate
      // the block's apparent consumption.
      if (attemptBlock && response.ok) {
        recordSuccess(attemptBlock)
        recordBlockRequest(attemptBlock, 'ok')
      }
      if (response.ok) hopStats.userSuccesses += 1
      transientSameEgressStreak = 0
      return trackActiveResponse(response, releaseSlot)
    }
    const text = await response.text()
    const headers = new Headers(response.headers)
    if (isGoActiveRefusal(text)) {
      headers.set('x-should-retry', 'false')
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
        releaseSlot,
      )
    }
    if (!isFreeLimitResponse(response.status, text, headers)) {
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
        releaseSlot,
      )
    }
    hopStats.freeLimitHits += 1
    hopStats.lastLimitAt = Date.now()
    if (attemptBlock) {
      recordFreeLimitHit(attemptBlock)
      recordBlockRequest(attemptBlock, 'limit')
    }
    recordEvent('limit', `Free usage limit hit (HTTP ${response.status})`)
    // Circuit breaker accounting (turbo only — bounded mode already has
    // its max-rotations give-up below, and the breaker silently overriding
    // an explicit MAX_ROTATIONS cap must not happen). A hit counts only
    // when this attempt ran at a newer rotation epoch than the previous
    // attempt of this fetch. Throttle-shaped hits carrying a future
    // Retry-After are not counted: the window may simply not have reset
    // yet, and tripping on them misdiagnoses a per-minute throttle as
    // account-bound quota. 402/403 refusals are excluded — for them the
    // free-quota hint text would be wrong.
    const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'))
    if (
      turbo &&
      breakerLimit > 0 &&
      response.status === 429 &&
      !(retryAfterMs !== undefined && retryAfterMs > 0) &&
      previousAttemptEpoch !== undefined &&
      attemptEpoch > previousAttemptEpoch
    ) {
      verifiedChangeSurvivals += 1
      if (verifiedChangeSurvivals >= breakerLimit) breakerTripped = true
    }
    previousAttemptEpoch = attemptEpoch
    if (breakerTripped) {
      headers.set('x-should-retry', 'false')
      headers.set('x-openhop-giveup', 'rotation-ineffective')
      lastGiveupReason = 'rotation-ineffective'
      hopStats.userFailures += 1
      recordEvent(
        'limit',
        `OpenHop circuit breaker: free limit survived ${verifiedChangeSurvivals} verified egress changes — rotation is ineffective, surfacing the limit (/connect, wait for reset, or use your own API key)`,
      )
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
        releaseSlot,
      )
    }
    // Turbo contract: elapsed time never terminates a fetch. Checkpoints
    // only log progress (and the backoff below grows per rotation). The
    // only exits are success, caller abort, or — when turbo is off — the
    // bounded rotation budget.
    if (turbo) {
      noteTurboCheckpoint(fetchStartedAt, maxElapsedMs, turboCheckpoint, `free-limit hit (HTTP ${response.status})`)
    }
    if (!turbo && rotations >= maxRotations) {
      headers.set('x-should-retry', 'false')
      headers.set('x-openhop-giveup', 'max-rotations')
      lastGiveupReason = 'max-rotations'
      hopStats.userFailures += 1
      recordEvent('limit', 'OpenHop gave up: max-rotations')
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
        releaseSlot,
      )
    }
    if (!isReplayableInput(input, init)) {
      releaseSlot?.()
      throw new TypeError('OpenHop cannot retry a request with a non-replayable body')
    }
    throwIfAborted(signal)
    let confirmedBurn = isQuotaExhaustionResponse(response.status, text)
    // Refused-chat guard (reference `_chat_refused`): a block that answered
    // successfully within the last 180s is not burnt on message wording
    // alone — the refusal may be per-chat/per-request (moderation, context,
    // a gateway rewrite), not the egress quota. Rotate anyway (the user
    // request must not be stuck), but skip the burn and the shared report
    // so a healthy address is not blacklisted for everyone. A structured
    // FreeUsageLimitError signal always burns, recent success or not.
    if (confirmedBurn && attemptBlock && !hasStructuredFreeLimitSignal(text)) {
      const lastOk = lastSuccessAtFor(attemptBlock)
      if (lastOk !== undefined && Date.now() - lastOk < 180_000) {
        confirmedBurn = false
        recordEvent(
          'limit',
          `Refused-chat guard: ${attemptBlock} succeeded ${Math.round((Date.now() - lastOk) / 1000)}s ago and this 429 has no structured free-limit code — rotating without burning or reporting`,
        )
      }
    }
    const providerResetAt = confirmedBurn
      ? providerResetAtFromResponse({ headers: response.headers, body: text })
      : undefined
    // Burn/switch the block this attempt actually used — never the current
    // global, which a concurrent fetch may have already rotated away from.
    // At startup no probe has run yet, so the snapshot can be empty; resolve
    // it with one probe now (before any switch) so the burn lands on the
    // right address instead of being silently dropped.
    let switchBlock = attemptBlock
    if (!switchBlock && !probeDisabled()) {
      const identity = await raceWithAbort(probeEgressIdentity(), signal).catch(
        () => undefined,
      )
      switchBlock = normalizeEgressBlock(identity?.address)
    }
    // Pass the attempt's epoch so the rotation originator can tell a stale
    // snapshot (epoch moved: a concurrent rotation already left this block
    // behind) from a merely unprobed one (epoch unchanged: the pre-hop probe
    // still measures the address this attempt actually used).
    const switchEpoch = rotationEpoch === attemptEpoch ? attemptEpoch : undefined
    // Wait-for-back (reference `_wait_for_back`): a SHORT real Retry-After
    // (<=150s by default; env `VAPECODE_OPENHOP_WAIT_FOR_BACK_MS`, 0
    // disables) means the window may simply roll over soon — keep this
    // address, wait out the window (+5s margin), force a re-probe, and
    // retry the same egress instead of burning a fresh shared address.
    // The fabricated 60–75 min wait never reaches here (parseRetryAfterMs
    // discards it). Counted like a self-inflicted retry so it never
    // consumes the caller's rotation budget; capped at 2 waits per fetch.
    const waitForBackMs = (() => {
      const raw = Number(process.env.VAPECODE_OPENHOP_WAIT_FOR_BACK_MS)
      return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 150_000
    })()
    const shortRetryAfterMs =
      retryAfterMs !== undefined && retryAfterMs > 0 && retryAfterMs <= waitForBackMs
        ? retryAfterMs
        : undefined
    if (
      shortRetryAfterMs !== undefined &&
      waitForBackMs > 0 &&
      response.status === 429 &&
      confirmedBurn &&
      waitBacksUsed < 2 &&
      rotationEpoch === attemptEpoch &&
      !isBurnedBlock(switchBlock ?? '')
    ) {
      waitBacksUsed += 1
      selfInflictedRetries += 1
      const waitMs = shortRetryAfterMs + 5_000
      recordEvent(
        'limit',
        `Wait-for-back: ${switchBlock ?? attemptBlock ?? 'this egress'} asked for ${Math.round(shortRetryAfterMs / 1000)}s — waiting ${Math.round(waitMs / 1000)}s on the same address instead of burning a fresh one`,
      )
      releaseSlot?.()
      releaseSlot = undefined
      await raceWithAbort(sleepMs(waitMs), signal).catch(() => undefined)
      throwIfAborted(signal)
      // Force a fresh probe so the next attempt re-verifies this block
      // instead of trusting the pre-wait identity snapshot.
      cachedIdentity = undefined
      cachedIdentityAt = 0
      prepared.init = applyRefreshedHeaders(prepared.init, refreshHeaders)
      continue
    }
    if (confirmedBurn && switchBlock) {
      // Burn locally before the buffered switch: a standby/pool flip does not
      // go through rotateForFreeLimit, and the old block must still be blacklisted.
      markBurnedBlock(switchBlock, Date.now(), providerResetAt)
      if (poolEnabled()) {
        void markPoolEntryBurned(switchBlock, providerResetAt).catch(() => undefined)
      }
      if (brokerEnabled()) {
        void getBrokerClient()
          .then(client => client.markBurned(switchBlock, Date.now(), providerResetAt))
          .catch(() => undefined)
      }
    }
    // Share the burned exit with other OpenHop users BEFORE switching address:
    // the report itself leaves through the exit that hit the limit, and the
    // service checks the connecting address against the reported hash.
    const sharedMode = rotationMode()
    if (
      confirmedBurn &&
      switchBlock &&
      (sharedMode === 'warp' ||
        sharedMode === 'tor' ||
        sharedMode === 'vpn' ||
        sharedMode === 'wireguard') &&
      isSharedBurnEnabled()
    ) {
      const reportMode = sharedMode === 'wireguard' ? 'vpn' : sharedMode
      const [sharedOk, sharedWhy] = await raceWithAbort(
        reportSharedBurnHit(reportMode, switchBlock, selectedProxyAddress()),
        signal,
      ).catch((): [boolean, string] => [false, 'aborted'])
      recordEvent(
        'limit',
        sharedOk
          ? `Shared burn list: shared that ${switchBlock} is used up (${sharedWhy})`
          : `Shared burn list: couldn't share ${switchBlock} (${sharedWhy})`,
      )
      if (sharedOk && sharedMode === 'tor') scheduleTorSharedExclusions()
    }
    // Instant switch first: a pre-warmed standby or a mined pool entry costs
    // no WARP hop. Only when both are exhausted do we pay a live rotation.
    let rotated = await raceWithAbort(
      tryBufferedEgressSwitch(switchBlock, signal),
      signal,
    ).catch(() => false)
    if (!rotated) {
      rotated = await rotateForFreeLimit(
        confirmedBurn,
        rotations + 1,
        signal,
        switchBlock,
        switchEpoch,
        providerResetAt,
      )
    }
    const outcome = rotated ? 'rotated' : getLastRotationOutcome() ?? 'failed'
    if (outcome === 'rotated') {
      hopStats.retries += 1
      failedRotations = 0
    } else if (outcome === 'failed' || outcome === 'warp-off') {
      // Deferred rotations (cooldown/lease contention) did not hop and must
      // not burn the failed-rotation budget; the max-rotations bound still
      // terminates the loop in non-turbo mode.
      failedRotations += 1
      if (turbo && failedRotations % TURBO_FAILED_ROTATION_MILESTONE === 0) {
        recordEvent(
          'error',
          `OpenHop turbo: ${failedRotations} consecutive failed rotations — continuing (Esc to stop)`,
        )
      }
      if (turbo && outcome === 'warp-off') {
        // warp:'off' here means the post-hop probe raced the tunnel switch;
        // the next rotation re-probes. Never terminal in turbo.
        recordEvent('error', 'OpenHop turbo: WARP leak probe — continuing rotation instead of stopping')
      }
      if (turbo && !turboCanRotate()) {
        // Rotation is temporarily unavailable (CLI missing / mode none).
        // Turbo still must not surface the 429: keep the fetch alive on
        // backoff so a recovered transport (or caller abort) decides.
        recordEvent('error', 'OpenHop turbo: rotation unavailable — holding on backoff instead of surfacing free-limit (Esc to stop)')
      }
    }
    // Turbo contract (hard): a free-limit response is NEVER returned to the
    // caller. Only non-turbo mode gives up here; turbo falls through to the
    // backoff + retry below until success or caller abort. (Rotation being
    // unavailable / repeatedly failing / warp-off are all retryable states
    // in turbo, not terminal ones.)
    if (!turbo && !rotated && outcome !== 'deferred') {
      headers.set('x-should-retry', 'false')
      headers.set('x-openhop-giveup', 'turbo-off')
      lastGiveupReason = 'turbo-off'
      hopStats.userFailures += 1
      recordEvent('limit', 'OpenHop gave up: turbo-off')
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
        releaseSlot,
      )
    }
    const backoff = rotationBackoffMs(rotations)
    if (backoff > 0) {
      await raceWithAbort(sleepMs(backoff), signal)
    }
    prepared.init = applyRefreshedHeaders(prepared.init, refreshHeaders)
    throwIfAborted(signal)
  }
}

/**
 * Coordinated OpenHop cache reset: broker shared state first (so peers stop
 * re-persisting the old ledger), then local files — every `openhop_*.json`
 * in the state dir except the broker registry (`openhop-broker.json`,
 * discovery for the still-running broker) — plus the local burned ledger.
 * Returns the relative file names removed.
 */
export async function resetOpenHopCache(): Promise<string[]> {
  const removed: string[] = []
  try {
    const client = await getBrokerClient().catch(() => undefined)
    if (client) await client.resetCache().catch(() => false)
  } catch {
    // Broker unreachable: local reset below still applies.
  }
  clearBurnedBlocks()
  resetSharedBurnState()
  try {
    const { readdirSync, unlinkSync } = await import('node:fs')
    const dir = openHopStateDir()
    const keep = new Set(['openhop-broker.json'])
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('openhop_') && name !== 'openhop.log') continue
      if (keep.has(name)) continue
      try {
        unlinkSync(join(dir, name))
        removed.push(name)
      } catch {
        // Best effort per file.
      }
    }
  } catch {
    // State dir may not exist yet.
  }
  recordEvent('rotation', 'OpenHop cache reset (broker + local files)')
  return removed
}

export interface OpenHopPressure {
  /** 0..1 share of finished requests that ultimately succeeded for the user. */
  successRate: number
  /** 0..1 share of finished requests that ultimately failed for the user. */
  failureRate: number
  successes: number
  failures: number
  total: number
}

/**
 * User-outcome summary for the /openhop panel metric: a request counts as a
 * success when it ultimately completed (even after rotation retries), and
 * as a failure when an error was surfaced to the user. This matches what
 * the user experienced, unlike raw free-limit hit counts.
 */
export function getOpenHopPressure(): OpenHopPressure {
  const successes = hopStats.userSuccesses
  const failures = hopStats.userFailures
  const total = successes + failures
  return {
    successRate: total > 0 ? successes / total : 1,
    failureRate: total > 0 ? failures / total : 0,
    successes,
    failures,
    total,
  }
}

export function getOpenHopStatus(): {
  enabled: boolean
  gatewayUrl?: string
  warpConfigured: boolean
  warpAvailable: boolean | undefined
  turbo: boolean
  maxRotations: 'infinity' | number
  hopTries: number
  rotationBudgetMs: number
  maxElapsedMs: number | null
  lastRotationError?: string
} {
  const rotations = maxFreeLimitRotations()
  return {
    enabled: !isOpenHopDisabled(),
    gatewayUrl: gatewayPort ? `http://127.0.0.1:${gatewayPort}` : undefined,
    warpConfigured: Boolean(resolveEgressProxyAddress()),
    warpAvailable: getProxyAvailable(),
    turbo: isOpenHopTurboModeEnabled(),
    maxRotations: rotations === Number.POSITIVE_INFINITY ? 'infinity' : rotations,
    hopTries: hopTries(),
    rotationBudgetMs: rotationBudgetMs(),
    maxElapsedMs: turboMaxElapsedMs(),
    lastRotationError,
  }
}

export function getOpenHopStats(): OpenHopStats {
  const mode = isOpenHopDisabled() ? 'none' : rotationMode()
  const warpKeeper = getWarpKeeperSnapshot()
  const cleanEndpoint = getCleanEndpointSnapshot()
  const torExclude = getTorExcludeLastResult()
  const edgePin = getEdgePinSnapshot()
  return {
    enabled: !isOpenHopDisabled(),
    gatewayUrl: gatewayPort ? `http://127.0.0.1:${gatewayPort}` : undefined,
    gatewayPort: gatewayPort || undefined,
    startedAt: gatewayStartedAt ?? moduleStartedAt,
    rotationMode: mode,
    activeTransport: isOpenHopDisabled() ? undefined : effectiveTransport(),
    proxyAddress: isOpenHopDisabled() ? undefined : (poolEndpointOverride ?? resolveEgressProxyAddress()),
    proxyAvailable: getProxyAvailable(),
    warpCliFound: Boolean(findWarpCli()),
    torControlAddress: torControlAddress(),
    fetchRequests: hopStats.fetchRequests,
    gatewayRequests: hopStats.gatewayRequests,
    tunnelConnections: hopStats.tunnelConnections,
    gatewayErrors: hopStats.gatewayErrors,
    proxyConnections: hopStats.proxyConnections,
    directConnections: hopStats.directConnections,
    proxyFailures: hopStats.proxyFailures,
    freeLimitHits: hopStats.freeLimitHits,
    transientErrors: hopStats.transientErrors,
    pendingFetches,
    retries: hopStats.retries,
    coalescedWaits: hopStats.coalescedWaits,
    rotationsSucceeded: hopStats.rotationsSucceeded,
    rotationsFailed: hopStats.rotationsFailed,
    lastRequestAt: hopStats.lastRequestAt,
    lastLimitAt: hopStats.lastLimitAt,
    lastRotationAt: hopStats.lastRotationAt,
    lastRotationError,
    lastGiveupReason,
    lastEgressBlock,
    burnedBlocks: burnedBlockCount(),
    pacing: pacingEnabled(),
    pacingWaits: hopStats.pacingWaits,
    pacingWaitedMs: hopStats.pacingWaitedMs,
    warpKeeperEnabled: warpKeeper.enabled,
    warpKeeperConnected: warpKeeper.connected,
    warpKeeperLastCheckAt: warpKeeper.checkedAt || undefined,
    warpKeeperRepairs: hopStats.warpKeeperRepairs,
    torRelaysChecked: torExclude.relays,
    torSharedExcluded: torExclude.excluded,
    cleanEndpointEnabled: cleanEndpoint.enabled,
    cleanEndpoint: cleanEndpoint.endpoint,
    cleanEndpointLatencyMs: cleanEndpoint.latencyMs,
    cleanEndpointHeals: hopStats.cleanEndpointHeals,
    edgePin: edgePin.enabled,
    edgePinnedEdge: edgePin.pinnedEdge,
    edgePinLocalAddress: edgePin.localAddress,
    edgePinnedConnections: hopStats.edgePinnedConnections,
    sharedBurnEnabled: isSharedBurnEnabled(),
    sharedListedBlocks: sharedBurnLiveCount(),
    concurrencyWaits: hopStats.concurrencyWaits,
    concurrencyWaitedMs: hopStats.concurrencyWaitedMs,
    bytesUp: hopStats.bytesUp,
    bytesDown: hopStats.bytesDown,
    turbo: isOpenHopTurboModeEnabled(),
    maxRotations:
      maxFreeLimitRotations() === Number.POSITIVE_INFINITY
        ? 'infinity'
        : maxFreeLimitRotations(),
    hopTries: hopTries(),
    rotationBudgetMs: rotationBudgetMs(),
    maxElapsedMs: turboMaxElapsedMs(),
    recent: hopStats.recent.slice(),
  }
}
