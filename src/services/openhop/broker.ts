import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { markBurnedBlock, normalizeEgressBlock, openHopStateDir } from './identity.js'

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
  getLedger(): Promise<Record<string, number>>
  markBurned(block: string, at?: number): Promise<void>
  reportIdentity(identity: OpenHopBrokerReportIdentity): Promise<void>
  getIdentity(): Promise<OpenHopBrokerIdentity | undefined>
  reportEvent(event: OpenHopBrokerEventInput): Promise<void>
  getStats(): Promise<OpenHopBrokerStats>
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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === 'EPERM'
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

function readLockPid(path: string): number | undefined {
  try {
    const raw = readFileSync(path, 'utf8').trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

function acquireBrokerLock(): boolean {
  try {
    ensureStateDir()
    const path = lockPath()
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx')
        try {
          writeFileSync(fd, String(process.pid))
        } finally {
          closeSync(fd)
        }
        return true
      } catch (error: any) {
        if (error?.code !== 'EEXIST') return false
        const holderPid = readLockPid(path)
        if (holderPid !== undefined && isPidAlive(holderPid)) return false
        // Stale lock (dead holder): remove and retry the exclusive create.
        try {
          unlinkSync(path)
        } catch {
          // Lost the race to another cleaner; retry once.
        }
      }
    }
    return false
  } catch {
    return false
  }
}

function releaseBrokerLock(): void {
  try {
    unlinkSync(lockPath())
  } catch {
    // Already removed.
  }
}

function readLocalLedger(): Record<string, number> {
  const ledger: Record<string, number> = {}
  try {
    const path = burnedPath()
    if (!existsSync(path)) return ledger
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return ledger
    for (const [rawBlock, at] of Object.entries(parsed)) {
      if (typeof at !== 'number' || !Number.isFinite(at)) continue
      const block = normalizeEgressBlock(rawBlock)
      if (!block) continue
      if (ledger[block] === undefined || at > ledger[block]) ledger[block] = at
    }
  } catch {
    // A corrupt ledger only costs one extra rotation.
  }
  return ledger
}

function pruneLedger(ledger: Record<string, number>, now: number = Date.now()): void {
  for (const [block, at] of Object.entries(ledger)) {
    if (now - at >= BURN_KEEP_MS) delete ledger[block]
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
let brokerLedger: Record<string, number> = {}
let brokerIdentity: OpenHopBrokerIdentity | undefined
const statsRing: OpenHopBrokerEvent[] = []
const statsCounters: Record<string, number> = {}

function loadBrokerState(): void {
  brokerLedger = readLocalLedger()
  pruneLedger(brokerLedger)
  brokerIdentity = undefined
  rotationLease = undefined
  statsRing.length = 0
  for (const key of Object.keys(statsCounters)) delete statsCounters[key]
}

function persistBrokerLedger(): void {
  try {
    ensureStateDir()
    // Merge disk first so burns written directly by a client (identity.ts
    // saveLedger path) survive the broker's overwrite, and vice versa.
    const disk = readLocalLedger()
    for (const [block, at] of Object.entries(disk)) {
      if (brokerLedger[block] === undefined || at > brokerLedger[block]) {
        brokerLedger[block] = at
      }
    }
    pruneLedger(brokerLedger)
    writeFileSync(burnedPath(), JSON.stringify(brokerLedger))
  } catch {
    // In-memory ledger still guards the broker until exit.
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
    const requested = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? body.ttlMs : DEFAULT_ROTATION_TTL_MS
    const ttlMs = Math.min(MAX_ROTATION_TTL_MS, Math.max(1_000, Math.floor(requested)))
    const requestedToken =
      typeof body.fencingToken === 'number' && Number.isFinite(body.fencingToken)
        ? Math.floor(body.fencingToken)
        : undefined
    const now = Date.now()
    if (rotationLease && rotationLease.expiresAt > now && rotationLease.holder !== holder) {
      bumpCounter('locksRejected')
      respondJson(response, 200, { acquired: false, retryAfterMs: rotationLease.expiresAt - now })
      return
    }
    // Same-holder heartbeat: only the current fencing generation may renew.
    // A stale holder whose lease was taken over must not resurrect its token.
    if (
      rotationLease &&
      rotationLease.expiresAt > now &&
      rotationLease.holder === holder &&
      requestedToken !== undefined &&
      requestedToken !== rotationLease.fencingToken
    ) {
      bumpCounter('locksRejected')
      respondJson(response, 200, {
        acquired: false,
        retryAfterMs: Math.max(0, rotationLease.expiresAt - now),
      })
      return
    }
    const fencingToken =
      rotationLease &&
      rotationLease.expiresAt > now &&
      rotationLease.holder === holder &&
      requestedToken === rotationLease.fencingToken
        ? rotationLease.fencingToken
        : ++rotationFencingCounter
    rotationLease = { holder, expiresAt: now + ttlMs, fencingToken }
    bumpCounter('locksAcquired')
    respondJson(response, 200, { acquired: true, fencingToken })
    return
  }

  if (method === 'POST' && path === '/rotation/unlock') {
    const body = (await readJsonBody(request)) ?? {}
    const holder = typeof body.holder === 'string' ? body.holder.trim() : ''
    const requestedToken =
      typeof body.fencingToken === 'number' && Number.isFinite(body.fencingToken)
        ? Math.floor(body.fencingToken)
        : undefined
    let released = false
    if (
      holder &&
      rotationLease &&
      rotationLease.holder === holder &&
      (requestedToken === undefined || requestedToken === rotationLease.fencingToken)
    ) {
      rotationLease = undefined
      released = true
    }
    respondJson(response, 200, { released })
    return
  }

  if (method === 'GET' && path === '/ledger') {
    // Refresh from disk so direct-file burns (identity.ts) are visible even
    // if this broker has not been told about them yet.
    const disk = readLocalLedger()
    for (const [block, at] of Object.entries(disk)) {
      if (brokerLedger[block] === undefined || at > brokerLedger[block]) {
        brokerLedger[block] = at
      }
    }
    pruneLedger(brokerLedger)
    respondJson(response, 200, brokerLedger)
    return
  }

  if (method === 'POST' && path === '/ledger/mark') {
    const body = (await readJsonBody(request)) ?? {}
    const key = normalizeEgressBlock(typeof body.block === 'string' ? body.block : undefined)
    if (!key) {
      respondJson(response, 400, { error: 'invalid block' })
      return
    }
    const at = typeof body.at === 'number' && Number.isFinite(body.at) ? body.at : Date.now()
    const current = brokerLedger[key]
    if (current === undefined || at > current) brokerLedger[key] = at
    pruneLedger(brokerLedger)
    persistBrokerLedger()
    bumpCounter('burnedMarked')
    respondJson(response, 200, { ok: true, block: key, at: brokerLedger[key] ?? at })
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
    const kind = typeof raw.kind === 'string' && raw.kind ? raw.kind : 'event'
    const message = typeof raw.message === 'string' ? raw.message : ''
    const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : Date.now()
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

export async function getBrokerClient(): Promise<OpenHopBrokerClient> {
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
        ttlMs: typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : DEFAULT_ROTATION_TTL_MS,
        ...(typeof fencingToken === 'number' && Number.isFinite(fencingToken)
          ? { fencingToken }
          : {}),
      })
      if (json && typeof json.acquired === 'boolean') {
        return {
          acquired: json.acquired,
          retryAfterMs: typeof json.retryAfterMs === 'number' ? json.retryAfterMs : undefined,
          fencingToken:
            typeof json.fencingToken === 'number' && Number.isFinite(json.fencingToken)
              ? json.fencingToken
              : undefined,
        }
      }
      // No broker: never deadlock this session on a missing coordinator.
      return { acquired: true }
    },

    async releaseRotationLock(holder: string, fencingToken?: number): Promise<void> {
      await call('POST', '/rotation/unlock', {
        holder,
        ...(typeof fencingToken === 'number' && Number.isFinite(fencingToken)
          ? { fencingToken }
          : {}),
      })
    },

    async getLedger(): Promise<Record<string, number>> {
      const json = await call('GET', '/ledger')
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        const ledger: Record<string, number> = {}
        for (const [rawBlock, at] of Object.entries(json)) {
          if (typeof at !== 'number' || !Number.isFinite(at)) continue
          const block = normalizeEgressBlock(rawBlock)
          if (!block) continue
          if (ledger[block] === undefined || at > ledger[block]) ledger[block] = at
        }
        return ledger
      }
      return readLocalLedger()
    },

    async markBurned(block: string, at?: number): Promise<void> {
      const key = normalizeEgressBlock(block)
      if (!key) return
      const result = await call('POST', '/ledger/mark', {
        block: key,
        at: typeof at === 'number' && Number.isFinite(at) ? at : Date.now(),
      })
      if (!result) {
        try {
          markBurnedBlock(key, typeof at === 'number' && Number.isFinite(at) ? at : Date.now())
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
          at: typeof json.at === 'number' && Number.isFinite(json.at) ? json.at : Date.now(),
        }
        if (typeof json.warp === 'string') identity.warp = json.warp
        if (typeof json.colo === 'string') identity.colo = json.colo
        return identity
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
  }
}
