import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { tryAcquirePidFileLock } from './fileLock.js'
import {
  markBurnedBlock,
  nextDailyResetAt,
  normalizeEgressBlock,
  openHopStateDir,
  type BurnedBlockRecord,
  type BurnedLedgerEntry,
} from './identity.js'

/**
 * Shared-state broker for OpenHop egress rotation.
 *
 * Concurrent vapecode sessions each run their own rotation loop. Without a
 * shared authority they race their per-process locks, rotate the same egress
 * away from each other and burn quota twice. The broker is a tiny loopback
 * HTTP server that the first process hosts (and every other process discovers
 * through `openhop-broker.json`): it owns one global rotation lease, the burnt
 * block ledger, the last known good egress identity and a bounded telemetry
 * ring. Every failure mode is fail-open so a missing broker never deadlocks a
 * session.
 */

const BROKER_TOKEN_HEADER = 'x-openhop-broker-token'
const REGISTRY_FILE = 'openhop-broker.json'
const LOCK_FILE = 'openhop-broker.lock'
const BURNED_FILE = 'openhop-burned.json'
const BURN_KEEP_MS = 3 * 86400 * 1000
const STATS_RING_LIMIT = 200
const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_ROTATION_TTL_MS = 30_000
const MAX_ROTATION_TTL_MS = 10 * 60_000
const BROKER_REQUEST_TIMEOUT_MS = 2_000
const HEALTH_PROBE_TIMEOUT_MS = 800
const BROKER_WAIT_TOTAL_MS = 1_500
const BROKER_WAIT_STEP_MS = 100

export interface OpenHopBrokerEvent {
  at: number
  kind: string
  message: string
  block?: string
}

export interface OpenHopBrokerIdentity {
  block: string
  address: string
  warp?: string
  colo?: string
  at: number
}

export interface OpenHopBrokerHealth {
  ok: boolean
  pid?: number
  uptimeMs?: number
}

export interface OpenHopRotationLock {
  acquired: boolean
  retryAfterMs?: number
  /** Fencing token: only the latest lease generation may act as holder. */
  fencingToken?: number
}

export interface OpenHopBrokerStats {
  recent: OpenHopBrokerEvent[]
  counters: Record<string, number>
}

export interface OpenHopBrokerReportIdentity {
  block?: string
  address: string
  warp?: string
  colo?: string
  at?: number
}

export interface OpenHopBrokerEventInput {
  at?: number
  kind: string
  message: string
  block?: string
}

export interface OpenHopBrokerClient {
  health(): Promise<OpenHopBrokerHealth>
  acquireRotationLock(holder: string, ttlMs?: number, fencingToken?: number): Promise<OpenHopRotationLock>
  releaseRotationLock(holder: string, fencingToken?: number): Promise<void>
  getLedger(): Promise<Record<string, BurnedLedgerEntry>>
  markBurned(block: string, at?: number, resetAt?: number): Promise<void>
  reportIdentity(identity: OpenHopBrokerReportIdentity): Promise<void>
  getIdentity(): Promise<OpenHopBrokerIdentity | undefined>
  reportEvent(event: OpenHopBrokerEventInput): Promise<void>
  getStats(): Promise<OpenHopBrokerStats>
  /** Coordinated shared-cache reset (broker ledger/identity/stats). */
  resetCache(): Promise<boolean>
}

interface BrokerInfoFile {
  pid: number
  port: number
  token: string
  startedAt: number
}

interface BrokerTarget {
  port: number
  token: string
}

interface RotationLease {
  holder: string
  expiresAt: number
  fencingToken: number
}

// ---------------------------------------------------------------------------
// Paths and tiny fs helpers
// ---------------------------------------------------------------------------

function registryPath(): string {
  return join(openHopStateDir(), REGISTRY_FILE)
}

function lockPath(): string {
  return join(openHopStateDir(), LOCK_FILE)
}

function burnedPath(): string {
  return join(openHopStateDir(), BURNED_FILE)
}

function ensureStateDir(): void {
  try {
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  } catch {
    // Best effort: callers fail open when the directory is unavailable.
  }
}

/** Finite integer from an untyped JSON value, or undefined. */
function finiteInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : undefined
}

function tokenMatches(expected: string, candidate: string | undefined): boolean {
  if (!expected || !candidate) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(candidate, 'utf8')
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function readRegistry(): BrokerInfoFile | undefined {
  try {
    const path = registryPath()
    if (!existsSync(path)) return undefined
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return undefined
    const { pid, port, token, startedAt } = parsed
    if (!Number.isInteger(pid) || pid <= 0) return undefined
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
    if (typeof token !== 'string' || !token) return undefined
    return {
      pid,
      port,
      token,
      startedAt: typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : 0,
    }
  } catch {
    return undefined
  }
}

function writeRegistry(info: BrokerInfoFile): void {
  try {
    ensureStateDir()
    writeFileSync(registryPath(), JSON.stringify(info))
  } catch {
    // The broker still serves in-process callers; discovery is best effort.
  }
}

function removeRegistryIfMatches(info: BrokerInfoFile): void {
  try {
    const current = readRegistry()
    if (!current) return
    if (current.pid === info.pid && current.token === info.token) unlinkSync(registryPath())
  } catch {
    // Already gone or unreadable.
  }
}

let brokerLockRelease: (() => void) | undefined

function acquireBrokerLock(): boolean {
  ensureStateDir()
  brokerLockRelease = tryAcquirePidFileLock(lockPath())
  return brokerLockRelease !== undefined
}

function releaseBrokerLock(): void {
  brokerLockRelease?.()
  brokerLockRelease = undefined
}

function normalizeBrokerEntry(value: unknown): BurnedBlockRecord | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { at: Math.floor(value) }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const at = typeof record.at === 'number' && Number.isFinite(record.at) && record.at > 0
    ? Math.floor(record.at)
    : undefined
  if (at === undefined) return undefined
  const resetAt = typeof record.resetAt === 'number' && Number.isFinite(record.resetAt) && record.resetAt > 0
    ? Math.floor(record.resetAt)
    : undefined
  return resetAt === undefined ? { at } : { at, resetAt }
}

function mergeBrokerRecord(
  ledger: Record<string, BurnedBlockRecord>,
  block: string,
  record: BurnedBlockRecord,
): boolean {
  const current = ledger[block]
  if (!current) {
    ledger[block] = { ...record }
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

function serializeBrokerLedger(
  ledger: Record<string, BurnedBlockRecord>,
): Record<string, BurnedLedgerEntry> {
  return Object.fromEntries(
    Object.entries(ledger).map(([block, record]) => [
      block,
      record.resetAt === undefined ? record.at : { at: record.at, resetAt: record.resetAt },
    ]),
  )
}

function brokerBurnExpiry(record: BurnedBlockRecord): number {
  return record.resetAt ?? nextDailyResetAt(record.at)
}

function readLocalLedger(): Record<string, BurnedBlockRecord> {
  const ledger: Record<string, BurnedBlockRecord> = {}
  try {
    const parsed = JSON.parse(readFileSync(burnedPath(), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return ledger
    for (const [rawBlock, value] of Object.entries(parsed)) {
      const record = normalizeBrokerEntry(value)
      if (!record) continue
      const block = normalizeEgressBlock(rawBlock)
      if (!block) continue
      mergeBrokerRecord(ledger, block, record)
    }
  } catch {
    // A corrupt ledger only costs one extra rotation.
  }
  return ledger
}

function burnedPathMtimeMs(): number {
  try {
    return statSync(burnedPath()).mtimeMs
  } catch {
    return 0
  }
}

function pruneLedger(ledger: Record<string, BurnedBlockRecord>, now: number = Date.now()): void {
  for (const [block, record] of Object.entries(ledger)) {
    // Expired entries are unburned even though identity.ts may retain
    // legacy numeric entries for up to three days as historical evidence.
    // Keeping them in the broker's authoritative response would resurrect
    // them in clients. Provider reset timestamps win when present.
    if (now - record.at >= BURN_KEEP_MS || now >= brokerBurnExpiry(record)) delete ledger[block]
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// HTTP helpers (loopback only, never throw)
// ---------------------------------------------------------------------------

interface HttpJsonResult {
  status: number
  json: any
}

function httpJson(
  port: number,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs: number = BROKER_REQUEST_TIMEOUT_MS,
): Promise<HttpJsonResult | undefined> {
  return new Promise(resolve => {
    let settled = false
    const finish = (value: HttpJsonResult | undefined) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let payload: string | undefined
    try {
      payload = body === undefined ? undefined : JSON.stringify(body)
    } catch {
      finish(undefined)
      return
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      [BROKER_TOKEN_HEADER]: token,
    }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(payload))
    }
    let request: ReturnType<typeof httpRequest>
    try {
      request = httpRequest({ host: '127.0.0.1', port, method, path, headers }, response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('error', () => finish(undefined))
        response.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8').trim()
            const parsed = text ? JSON.parse(text) : undefined
            finish({ status: response.statusCode ?? 0, json: parsed })
          } catch {
            finish(undefined)
          }
        })
      })
    } catch {
      finish(undefined)
      return
    }
    request.on('error', () => finish(undefined))
    request.setTimeout(timeoutMs, () => {
      try {
        request.destroy()
      } catch {
        // already destroyed
      }
      finish(undefined)
    })
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

function respondJson(response: ServerResponse, status: number, payload: unknown): void {
  try {
    if (response.writableEnded) return
    const text = JSON.stringify(payload ?? null)
    response.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    })
    response.end(text)
  } catch {
    try {
      response.destroy()
    } catch {
      // nothing left to do
    }
  }
}

function readJsonBody(request: IncomingMessage): Promise<Record<string, any> | undefined> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (value: Record<string, any> | undefined) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    request.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        finish(undefined)
        return
      }
      chunks.push(chunk)
    })
    request.on('error', () => finish(undefined))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        finish({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        finish(parsed && typeof parsed === 'object' ? parsed : undefined)
      } catch {
        finish(undefined)
      }
    })
  })
}

// ---------------------------------------------------------------------------
// In-process broker state
// ---------------------------------------------------------------------------

let brokerServer: Server | undefined
let brokerPort = 0
let brokerToken = ''
let brokerStartedAt = 0
let brokerHosting = false
let brokerStartPromise: Promise<BrokerTarget | undefined> | undefined
let exitCleanupRegistered = false
const brokerSockets = new Set<Socket>()

let rotationLease: RotationLease | undefined
let rotationFencingCounter = 0
let brokerLedger: Record<string, BurnedBlockRecord> = {}
let brokerIdentity: OpenHopBrokerIdentity | undefined
const statsRing: OpenHopBrokerEvent[] = []
const statsCounters: Record<string, number> = {}

function loadBrokerState(): void {
  brokerLedger = readLocalLedger()
  brokerLedgerDiskMtimeMs = burnedPathMtimeMs()
  pruneLedger(brokerLedger)
  brokerIdentity = undefined
  rotationLease = undefined
  statsRing.length = 0
  for (const key of Object.keys(statsCounters)) delete statsCounters[key]
}

let brokerLedgerDiskMtimeMs = 0

function mergeDiskLedgerIntoBroker(): void {
  const mtime = burnedPathMtimeMs()
  if (mtime === brokerLedgerDiskMtimeMs) return
  brokerLedgerDiskMtimeMs = mtime
  for (const [block, record] of Object.entries(readLocalLedger())) {
    mergeBrokerRecord(brokerLedger, block, record)
  }
}

function persistBrokerLedger(): void {
  // Same pid lock identity.ts uses for its writes: the broker is just
  // another writer of the shared file, so its merge-on-write must be
  // serialized the same way. When a client holds the lock, skip — the
  // client's merge covers the file and the next persist retries.
  const release = tryAcquirePidFileLock(join(openHopStateDir(), 'openhop-burned.lock'))
  if (!release) return
  try {
    ensureStateDir()
    brokerLedgerDiskMtimeMs = 0
    mergeDiskLedgerIntoBroker()
    pruneLedger(brokerLedger)
    writeFileSync(burnedPath(), JSON.stringify(serializeBrokerLedger(brokerLedger)))
    brokerLedgerDiskMtimeMs = burnedPathMtimeMs()
  } catch {
    // In-memory ledger still guards the broker until exit.
  } finally {
    release()
  }
}

function bumpCounter(name: string): void {
  statsCounters[name] = (statsCounters[name] ?? 0) + 1
}

function registerExitCleanup(): void {
  if (exitCleanupRegistered) return
  exitCleanupRegistered = true
  process.on('exit', () => {
    if (!brokerHosting || !brokerToken) return
    try {
      const current = readRegistry()
      if (current && current.pid === process.pid && current.token === brokerToken) {
        unlinkSync(registryPath())
      }
    } catch {
      // Best effort on shutdown.
    }
  })
}

async function handleBrokerRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const rawToken = request.headers[BROKER_TOKEN_HEADER]
  const candidate = typeof rawToken === 'string' ? rawToken.trim() : undefined
  if (!tokenMatches(brokerToken, candidate)) {
    respondJson(response, 401, { error: 'invalid broker token' })
    return
  }
  const path = (request.url ?? '/').split('?')[0]
  const method = (request.method ?? 'GET').toUpperCase()

  if (method === 'GET' && path === '/health') {
    respondJson(response, 200, { ok: true, pid: process.pid, uptimeMs: Date.now() - brokerStartedAt })
    return
  }

  if (method === 'POST' && path === '/rotation/lock') {
    const body = (await readJsonBody(request)) ?? {}
    const holder = typeof body.holder === 'string' ? body.holder.trim() : ''
    if (!holder) {
      respondJson(response, 400, { error: 'holder required' })
      return
    }
    const requestedTtl = finiteInt(body.ttlMs) ?? DEFAULT_ROTATION_TTL_MS
    const ttlMs = Math.min(MAX_ROTATION_TTL_MS, Math.max(1_000, requestedTtl))
    const requestedToken = finiteInt(body.fencingToken)
    const now = Date.now()
    if (rotationLease && rotationLease.expiresAt > now && rotationLease.holder !== holder) {
      bumpCounter('locksRejected')
      respondJson(response, 200, { acquired: false, retryAfterMs: rotationLease.expiresAt - now })
      return
    }
    // Heartbeat for an existing lease: the fencing token is mandatory. A
    // tokenless or stale-token renewal must not mint a new generation —
    // that would let an ex-holder rotate generations under the real one.
    if (
      rotationLease &&
      rotationLease.expiresAt > now &&
      rotationLease.holder === holder &&
      requestedToken !== undefined
    ) {
      if (requestedToken !== rotationLease.fencingToken) {
        bumpCounter('locksRejected')
        respondJson(response, 200, {
          acquired: false,
          retryAfterMs: Math.max(0, rotationLease.expiresAt - now),
        })
        return
      }
      rotationLease.expiresAt = now + ttlMs
      bumpCounter('locksAcquired')
      respondJson(response, 200, { acquired: true, fencingToken: rotationLease.fencingToken })
      return
    }
    if (rotationLease && rotationLease.expiresAt > now && rotationLease.holder === holder) {
      // No token on a live same-holder lease: reject rather than renew.
      bumpCounter('locksRejected')
      respondJson(response, 200, {
        acquired: false,
        retryAfterMs: Math.max(0, rotationLease.expiresAt - now),
      })
      return
    }
    const fencingToken = ++rotationFencingCounter
    rotationLease = { holder, expiresAt: now + ttlMs, fencingToken }
    bumpCounter('locksAcquired')
    respondJson(response, 200, { acquired: true, fencingToken })
    return
  }

  if (method === 'POST' && path === '/rotation/unlock') {
    const body = (await readJsonBody(request)) ?? {}
    const holder = typeof body.holder === 'string' ? body.holder.trim() : ''
    const requestedToken = finiteInt(body.fencingToken)
    let released = false
    if (
      holder &&
      rotationLease &&
      rotationLease.holder === holder &&
      requestedToken !== undefined &&
      requestedToken === rotationLease.fencingToken
    ) {
      rotationLease = undefined
      released = true
    }
    respondJson(response, 200, { released })
    return
  }

  if (method === 'GET' && path === '/ledger') {
    // Refresh from disk (mtime-guarded) so direct-file burns (identity.ts)
    // are visible even if this broker has not been told about them yet.
    mergeDiskLedgerIntoBroker()
    pruneLedger(brokerLedger)
    respondJson(response, 200, serializeBrokerLedger(brokerLedger))
    return
  }

  if (method === 'POST' && path === '/ledger/mark') {
    const body = (await readJsonBody(request)) ?? {}
    const key = normalizeEgressBlock(typeof body.block === 'string' ? body.block : undefined)
    if (!key) {
      respondJson(response, 400, { error: 'invalid block' })
      return
    }
    const at = typeof body.at === 'number' && Number.isFinite(body.at) ? Math.floor(body.at) : Date.now()
    const resetAt = typeof body.resetAt === 'number' && Number.isFinite(body.resetAt) && body.resetAt > 0
      ? Math.floor(body.resetAt)
      : undefined
    mergeBrokerRecord(brokerLedger, key, resetAt === undefined ? { at } : { at, resetAt })
    pruneLedger(brokerLedger)
    persistBrokerLedger()
    bumpCounter('burnedMarked')
    const saved = brokerLedger[key]
    respondJson(response, 200, {
      ok: true,
      block: key,
      at: saved?.at ?? at,
      ...(saved?.resetAt === undefined ? {} : { resetAt: saved.resetAt }),
    })
    return
  }

  if (method === 'POST' && path === '/identity') {
    const body = (await readJsonBody(request)) ?? {}
    const address = typeof body.address === 'string' ? body.address.trim() : ''
    if (!address) {
      respondJson(response, 400, { error: 'address required' })
      return
    }
    const block = normalizeEgressBlock(
      typeof body.block === 'string' && body.block.trim() ? body.block : address,
    )
    const at = typeof body.at === 'number' && Number.isFinite(body.at) ? body.at : Date.now()
    // Fencing by observation time: a slow holder finishing an old hop must
    // not overwrite the fresher identity a newer holder already published.
    if (brokerIdentity && at < brokerIdentity.at) {
      bumpCounter('identityStaleRejected')
      respondJson(response, 200, brokerIdentity)
      return
    }
    const next: OpenHopBrokerIdentity = { block, address, at }
    if (typeof body.warp === 'string') next.warp = body.warp
    if (typeof body.colo === 'string') next.colo = body.colo
    brokerIdentity = next
    respondJson(response, 200, next)
    return
  }

  if (method === 'GET' && path === '/identity') {
    respondJson(response, 200, brokerIdentity ?? null)
    return
  }

  if (method === 'POST' && path === '/stats') {
    const body = (await readJsonBody(request)) ?? {}
    const raw = body.event && typeof body.event === 'object' ? body.event : body
    if (!raw || typeof raw !== 'object') {
      respondJson(response, 400, { error: 'event required' })
      return
    }
    const rawKind = typeof raw.kind === 'string' && raw.kind ? raw.kind : 'event'
    // Allowlist counter keys: arbitrary client-supplied kinds must not grow
    // the counter map without bound.
    const kind = /^[a-z][a-z0-9_-]{0,31}$/.test(rawKind) ? rawKind : 'event'
    const message = typeof raw.message === 'string' ? raw.message : ''
    const at = finiteInt(raw.at) ?? Date.now()
    const entry: OpenHopBrokerEvent = { at, kind, message }
    if (typeof raw.block === 'string' && raw.block.trim()) entry.block = raw.block.trim()
    statsRing.push(entry)
    if (statsRing.length > STATS_RING_LIMIT) statsRing.splice(0, statsRing.length - STATS_RING_LIMIT)
    bumpCounter('events')
    bumpCounter(`kind:${kind}`)
    respondJson(response, 200, { ok: true, count: statsRing.length })
    return
  }

  if (method === 'GET' && path === '/stats') {
    respondJson(response, 200, { recent: statsRing, counters: statsCounters })
    return
  }

  if (method === 'POST' && path === '/cache/reset') {
    // Coordinated cache reset: the broker owns the shared ledger in memory,
    // so deleting files alone would be undone by the next persist/merge.
    // Clearing here (and persisting the empty ledger under the shared lock)
    // is what makes the reset stick across sessions. Clients clear their
    // local snapshot on the same call (see resetOpenHopCache in egress).
    brokerLedger = {}
    brokerIdentity = undefined
    rotationLease = undefined
    statsRing.length = 0
    for (const key of Object.keys(statsCounters)) delete statsCounters[key]
    brokerLedgerDiskMtimeMs = 0
    persistBrokerLedger()
    bumpCounter('cacheResets')
    respondJson(response, 200, { ok: true })
    return
  }

  respondJson(response, 404, { error: 'not found' })
}

async function startBrokerServer(): Promise<BrokerTarget | undefined> {
  const token = randomBytes(32).toString('base64url')
  loadBrokerState()
  brokerToken = token
  const server = createServer((request, response) => {
    void handleBrokerRequest(request, response).catch(() => {
      try {
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
        if (!response.writableEnded) response.end(JSON.stringify({ error: 'broker error' }))
      } catch {
        // never crash the host process
      }
    })
  })
  server.on('connection', socket => {
    brokerSockets.add(socket)
    socket.on('close', () => brokerSockets.delete(socket))
  })
  server.on('error', () => {
    // Never crash the host process on a listener error.
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      try {
        server.close()
      } catch {
        // ignore
      }
      brokerToken = ''
      return undefined
    }
    server.unref()
    brokerServer = server
    brokerPort = address.port
    brokerStartedAt = Date.now()
    brokerHosting = true
    registerExitCleanup()
    return { port: address.port, token }
  } catch {
    try {
      server.close()
    } catch {
      // ignore
    }
    brokerToken = ''
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Discovery / hosting
// ---------------------------------------------------------------------------

async function discoverHealthyBroker(timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS): Promise<BrokerTarget | undefined> {
  const info = readRegistry()
  if (!info) return undefined
  const result = await httpJson(info.port, info.token, 'GET', '/health', undefined, timeoutMs)
  if (result && result.status === 200 && result.json && result.json.ok === true) {
    return { port: info.port, token: info.token }
  }
  removeRegistryIfMatches(info)
  return undefined
}

async function waitForBroker(totalMs: number = BROKER_WAIT_TOTAL_MS): Promise<BrokerTarget | undefined> {
  const deadline = Date.now() + totalMs
  while (Date.now() < deadline) {
    const found = await discoverHealthyBroker(400)
    if (found) return found
    await sleep(BROKER_WAIT_STEP_MS)
  }
  return undefined
}

export async function ensureBroker(): Promise<BrokerTarget | undefined> {
  if (brokerHosting && brokerPort > 0 && brokerToken) {
    return { port: brokerPort, token: brokerToken }
  }
  if (brokerStartPromise) return await brokerStartPromise
  brokerStartPromise = (async () => {
    try {
      const existing = await discoverHealthyBroker()
      if (existing) return existing
      for (let attempt = 0; attempt < 2; attempt++) {
        if (acquireBrokerLock()) {
          try {
            // Another process may have finished starting before we got the lock.
            const raced = await discoverHealthyBroker(400)
            if (raced) return raced
            const started = await startBrokerServer()
            if (!started) return undefined
            writeRegistry({
              pid: process.pid,
              port: started.port,
              token: started.token,
              startedAt: brokerStartedAt,
            })
            return started
          } finally {
            releaseBrokerLock()
          }
        }
        // Someone else is starting the broker; give it a moment to publish.
        const waited = await waitForBroker()
        if (waited) return waited
      }
      return undefined
    } catch {
      return undefined
    }
  })().finally(() => {
    brokerStartPromise = undefined
  })
  return await brokerStartPromise
}

export async function closeBroker(): Promise<void> {
  if (brokerStartPromise) {
    try {
      await brokerStartPromise
    } catch {
      // ignore
    }
  }
  const server = brokerServer
  const token = brokerToken
  brokerServer = undefined
  brokerHosting = false
  if (server) {
    for (const socket of brokerSockets) {
      try {
        socket.destroy()
      } catch {
        // already closed
      }
    }
    brokerSockets.clear()
    if (token) {
      try {
        const current = readRegistry()
        if (current && current.pid === process.pid && current.token === token) unlinkSync(registryPath())
      } catch {
        // best effort
      }
    }
    await new Promise<void>(resolve => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }
  brokerPort = 0
  brokerToken = ''
  brokerStartedAt = 0
  rotationLease = undefined
}

// ---------------------------------------------------------------------------
// Client API (fail-open)
// ---------------------------------------------------------------------------

let sharedClientPromise: Promise<OpenHopBrokerClient> | undefined
let localFencingCounter = 0

export function getBrokerClient(): Promise<OpenHopBrokerClient> {
  // Memoized per process: discovery (registry read + health probe) and the
  // identity cache are only paid once instead of per event/burn call.
  sharedClientPromise ??= createBrokerClient()
  return sharedClientPromise
}

async function createBrokerClient(): Promise<OpenHopBrokerClient> {
  let target: BrokerTarget | undefined
  try {
    target = await ensureBroker()
  } catch {
    target = undefined
  }
  let cachedIdentity: OpenHopBrokerIdentity | undefined

  const resolveTarget = async (): Promise<BrokerTarget | undefined> => {
    if (target) return target
    try {
      target = await ensureBroker()
    } catch {
      target = undefined
    }
    return target
  }

  const call = async (method: string, path: string, body?: unknown): Promise<any | undefined> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await resolveTarget()
      if (!current) return undefined
      const result = await httpJson(current.port, current.token, method, path, body)
      if (result && result.status >= 200 && result.status < 300) return result.json
      if (!result || result.status === 401) {
        // Broker went away or restarted with a new token: re-discover once.
        target = undefined
        continue
      }
      return undefined
    }
    return undefined
  }

  return {
    async health(): Promise<OpenHopBrokerHealth> {
      const json = await call('GET', '/health')
      if (json && json.ok === true) {
        return {
          ok: true,
          pid: typeof json.pid === 'number' ? json.pid : undefined,
          uptimeMs: typeof json.uptimeMs === 'number' ? json.uptimeMs : undefined,
        }
      }
      return { ok: false }
    },

    async acquireRotationLock(
      holder: string,
      ttlMs?: number,
      fencingToken?: number,
    ): Promise<OpenHopRotationLock> {
      const json = await call('POST', '/rotation/lock', {
        holder,
        ttlMs: finiteInt(ttlMs) ?? DEFAULT_ROTATION_TTL_MS,
        ...(finiteInt(fencingToken) !== undefined ? { fencingToken: finiteInt(fencingToken) } : {}),
      })
      if (json && typeof json.acquired === 'boolean') {
        return {
          acquired: json.acquired,
          retryAfterMs: finiteInt(json.retryAfterMs),
          fencingToken: finiteInt(json.fencingToken),
        }
      }
      // No broker reachable: fail open, but still hand out a local fencing
      // token so heartbeat/unlock semantics stay uniform for callers.
      return { acquired: true, fencingToken: fencingToken ?? ++localFencingCounter }
    },

    async releaseRotationLock(holder: string, fencingToken?: number): Promise<void> {
      await call('POST', '/rotation/unlock', {
        holder,
        ...(finiteInt(fencingToken) !== undefined ? { fencingToken: finiteInt(fencingToken) } : {}),
      })
    },

    async getLedger(): Promise<Record<string, BurnedLedgerEntry>> {
      const json = await call('GET', '/ledger')
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        const ledger: Record<string, BurnedBlockRecord> = {}
        for (const [rawBlock, value] of Object.entries(json)) {
          const record = normalizeBrokerEntry(value)
          if (!record) continue
          const block = normalizeEgressBlock(rawBlock)
          if (!block) continue
          mergeBrokerRecord(ledger, block, record)
        }
        return serializeBrokerLedger(ledger)
      }
      return serializeBrokerLedger(readLocalLedger())
    },

    async markBurned(block: string, at?: number, resetAt?: number): Promise<void> {
      const key = normalizeEgressBlock(block)
      if (!key) return
      const burnedAt = typeof at === 'number' && Number.isFinite(at) ? Math.floor(at) : Date.now()
      const providerReset = resetAt !== undefined && Number.isFinite(resetAt) && resetAt > 0
        ? Math.floor(resetAt)
        : undefined
      const result = await call('POST', '/ledger/mark', {
        block: key,
        at: burnedAt,
        ...(providerReset === undefined ? {} : { resetAt: providerReset }),
      })
      if (!result) {
        try {
          markBurnedBlock(key, burnedAt, providerReset)
        } catch {
          // best effort local fallback
        }
      }
    },

    async reportIdentity(identity: OpenHopBrokerReportIdentity): Promise<void> {
      const address = (identity?.address ?? '').trim()
      if (!address) return
      const block = normalizeEgressBlock(identity.block ?? address)
      const at = typeof identity.at === 'number' && Number.isFinite(identity.at) ? identity.at : Date.now()
      const next: OpenHopBrokerIdentity = { block, address, at }
      if (typeof identity.warp === 'string') next.warp = identity.warp
      if (typeof identity.colo === 'string') next.colo = identity.colo
      cachedIdentity = next
      await call('POST', '/identity', next)
    },

    async getIdentity(): Promise<OpenHopBrokerIdentity | undefined> {
      const json = await call('GET', '/identity')
      if (json && typeof json.address === 'string') {
        const identity: OpenHopBrokerIdentity = {
          block: typeof json.block === 'string' ? json.block : normalizeEgressBlock(json.address),
          address: json.address,
          at: finiteInt(json.at) ?? Date.now(),
        }
        if (typeof json.warp === 'string') identity.warp = json.warp
        if (typeof json.colo === 'string') identity.colo = json.colo
        // Server is authoritative: a fresh server identity replaces (never
        // resurrects) the local cache, and a stale local entry is dropped.
        if (!cachedIdentity || identity.at >= cachedIdentity.at) {
          cachedIdentity = identity
        }
        return cachedIdentity.at >= identity.at ? cachedIdentity : identity
      }
      return cachedIdentity
    },

    async reportEvent(event: OpenHopBrokerEventInput): Promise<void> {
      if (!event) return
      const entry: OpenHopBrokerEvent = {
        at: typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : Date.now(),
        kind: typeof event.kind === 'string' && event.kind ? event.kind : 'event',
        message: typeof event.message === 'string' ? event.message : '',
      }
      if (typeof event.block === 'string' && event.block.trim()) entry.block = event.block.trim()
      await call('POST', '/stats', { event: entry })
    },

    async getStats(): Promise<OpenHopBrokerStats> {
      const json = await call('GET', '/stats')
      if (json && typeof json === 'object') {
        return {
          recent: Array.isArray(json.recent) ? json.recent : [],
          counters: json.counters && typeof json.counters === 'object' ? json.counters : {},
        }
      }
      return { recent: [], counters: {} }
    },

    async resetCache(): Promise<boolean> {
      const json = await call('POST', '/cache/reset', {})
      return Boolean(json && json.ok === true)
    },
  }
}

// ---------------------------------------------------------------------------
// Rotation lease (single owner for every path that hops the shared tunnel)
// ---------------------------------------------------------------------------

export type LeasePurpose = 'rotate' | 'pool-refill' | 'warp-repair' | 'tor-restart'

export interface BrokerLeaseHandle {
  broker: OpenHopBrokerClient
  holder: string
  fencingToken?: number
  retryAfterMs?: number
  heartbeat?: ReturnType<typeof setInterval>
}

export type BrokerLeaseResult =
  | { status: 'acquired'; handle: BrokerLeaseHandle }
  | { status: 'contended'; retryAfterMs?: number }
  | { status: 'disabled' }
  | { status: 'unavailable' }

export function brokerEnabled(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_BROKER?.trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'disabled' || raw === 'no')
}

/**
 * Acquire the broker's single host-global rotation lease. Every local path
 * that disconnects/reconnects the shared WARP tunnel — live rotation, pool
 * refill, tunnel repair — must go through this lease; otherwise two
 * processes hop the same daemon in parallel and one session's fresh address
 * is rotated away by another.
 *
 * Outcomes are explicit: `disabled` (env opt-out — proceed unleased),
 * `contended` (a peer holds it — defer), `unavailable` (no broker reachable
 * — proceed unleased, fail-open as before the lease existed).
 */
export async function acquireBrokerLease(
  purpose: LeasePurpose,
  ttlMs: number,
): Promise<BrokerLeaseResult> {
  if (!brokerEnabled()) return { status: 'disabled' }
  let broker: OpenHopBrokerClient
  try {
    broker = await getBrokerClient()
  } catch {
    return { status: 'unavailable' }
  }
  const holder = `${process.pid}-${purpose}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  let lease: OpenHopRotationLock
  try {
    lease = await broker.acquireRotationLock(holder, ttlMs)
  } catch {
    return { status: 'unavailable' }
  }
  if (lease.acquired === false) {
    return { status: 'contended', retryAfterMs: lease.retryAfterMs }
  }
  const handle: BrokerLeaseHandle = {
    broker,
    holder,
    fencingToken: lease.fencingToken,
  }
  // Heartbeat period derives from the broker-clamped TTL, not the requested
  // one: a turbo rotation may ask for hours, but grants cap at
  // MAX_ROTATION_TTL_MS, so an unclamped ttl/3 would effectively never fire
  // and the lease would silently expire mid-rotation.
  const heartbeatMs = Math.max(1_000, Math.floor(Math.min(ttlMs, MAX_ROTATION_TTL_MS) / 3))
  handle.heartbeat = setInterval(() => {
    void broker
      .acquireRotationLock(holder, ttlMs, handle.fencingToken)
      .then(renewed => {
        if (renewed.acquired === false) {
          // Fenced out: a newer holder generation owns the tunnel now.
          if (handle.heartbeat) clearInterval(handle.heartbeat)
          handle.heartbeat = undefined
        } else if (typeof renewed.fencingToken === 'number') {
          handle.fencingToken = renewed.fencingToken
        }
      })
      .catch(() => undefined)
  }, heartbeatMs)
  const heartbeatTimer = handle.heartbeat as unknown as { unref?: () => void }
  heartbeatTimer?.unref?.()
  return { status: 'acquired', handle }
}

export async function releaseBrokerLease(handle: BrokerLeaseHandle | undefined): Promise<void> {
  if (!handle) return
  if (handle.heartbeat) clearInterval(handle.heartbeat)
  handle.heartbeat = undefined
  await handle.broker.releaseRotationLock(handle.holder, handle.fencingToken).catch(() => undefined)
}

/**
 * Run `fn` under the rotation lease when one is acquired. Contention calls
 * `onContended` instead of running `fn` (returns undefined); disabled /
 * unavailable run `fn` unleased (fail-open).
 */
export async function withBrokerLease<T>(
  purpose: LeasePurpose,
  ttlMs: number,
  fn: () => Promise<T>,
  onContended?: () => Promise<T | undefined> | T | undefined,
): Promise<T | undefined> {
  const result = await acquireBrokerLease(purpose, ttlMs)
  if (result.status === 'contended') {
    return onContended ? await onContended() : undefined
  }
  if (result.status !== 'acquired') return fn()
  try {
    return await fn()
  } finally {
    await releaseBrokerLease(result.handle)
  }
}
