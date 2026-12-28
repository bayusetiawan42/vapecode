import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { hopTorOnce, parseHostPort } from './tor.js'
import { hopWarpOnce } from './warp.js'
import { withBrokerLease } from './broker.js'
import { sharedBurnListed } from './sharedBurn.js'
import {
  isBurnedBlock,
  isCloudflareAddress,
  markBurnedBlock,
  nextDailyResetAt,
  normalizeEgressBlock,
  openHopStateDir,
  parseCloudflareTrace,
  type EgressIdentity,
} from './identity.js'
const DEFAULT_WARP_SOCKS = '127.0.0.1:40000'
const DEFAULT_TOR_SOCKS = '127.0.0.1:9050'

/**
 * Local twin of egress.ts's default endpoint resolution. pool.ts must not
 * import egress.ts: egress.ts imports pool.ts for free-limit flipping, and
 * the cycle would make module init order-dependent.
 */
function defaultPoolEndpoint(): string {
  const explicit = (
    process.env.VAPECODE_OPENHOP_SOCKS?.trim() ||
    process.env.OPENHOP_SOCKS_PROXY?.trim() ||
    ''
  )
    .split(',')[0]
    ?.trim()
  if (explicit) return explicit
  const mode = process.env.VAPECODE_OPENHOP_ROTATION?.trim().toLowerCase()
  if (mode === 'tor' || process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim()) {
    return DEFAULT_TOR_SOCKS
  }
  return process.env.VAPECODE_OPENHOP_WARP_SOCKS?.trim() || DEFAULT_WARP_SOCKS
}

/**
 * Pool of verified SOCKS egress endpoints ("IP mining").
 *
 * Each entry is a local/remote SOCKS proxy whose egress /64 was measured
 * through Cloudflare's trace endpoint and confirmed to be a Cloudflare WARP
 * address. Mining stores verified blocks persistently so a free-limit hit can
 * flip to a fresh, already-proven egress instead of paying for a live rotation
 * round trip.
 */

export interface PooledEgress {
  /** SOCKS endpoint, normalized to 'host:port'. */
  endpoint: string
  /** Normalized /64 prefix (or IPv4 address) the egress leaves with. */
  block: string
  /** Last verified egress address reported by the trace. */
  address: string
  warp?: string
  colo?: string
  verifiedAt: number
  lastUsedAt?: number
  burnedAt?: number
  /** Provider-supplied reset instant for this burn, when known. */
  burnedResetAt?: number
  healthy: boolean
  failCount: number
}

interface TraceTarget {
  host: string
  port: number
  path: string
  secure: boolean
}

const POOL_FILE = 'openhop-pool.json'
const DEFAULT_POOL_SIZE = 5
const MAX_POOL_SIZE = 20
const MAX_REFILL_HOPS = 5
const HEALTH_TIMEOUT_MS = 3_000
const DEFAULT_PROBE_TIMEOUT_MS = 4_000
const MAX_TRACE_BYTES = 8_192

const TRACE_TARGETS: TraceTarget[] = [
  { host: 'opencode.ai', port: 443, path: '/cdn-cgi/trace', secure: true },
  { host: 'cloudflare.com', port: 443, path: '/cdn-cgi/trace', secure: true },
  { host: 'one.one.one.one', port: 443, path: '/cdn-cgi/trace', secure: true },
]

function resolvePoolSize(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_POOL_SIZE)
  if (Number.isFinite(raw)) {
    return Math.max(1, Math.min(MAX_POOL_SIZE, Math.floor(raw)))
  }
  return DEFAULT_POOL_SIZE
}

/** Pool capacity at process start; env override clamped to 1..20. */
export const MAX_POOL = resolvePoolSize()

function probeTimeoutMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_POOL_PROBE_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw), DEFAULT_PROBE_TIMEOUT_MS)
  }
  return DEFAULT_PROBE_TIMEOUT_MS
}

function traceTargets(): TraceTarget[] {
  const override = process.env.VAPECODE_OPENHOP_TRACE_URL?.trim()
  if (override) {
    try {
      const url = new URL(override)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        const secure = url.protocol === 'https:'
        const port = url.port ? Number(url.port) : secure ? 443 : 80
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          return [
            {
              host: url.hostname,
              port,
              path: `${url.pathname}${url.search}` || '/cdn-cgi/trace',
              secure,
            },
          ]
        }
      }
    } catch {
      // Malformed override: keep the default trace endpoints.
    }
  }
  return TRACE_TARGETS
}

function stripBrackets(host: string): string {
  return host.length >= 2 && host.startsWith('[') && host.endsWith(']')
    ? host.slice(1, -1)
    : host
}

/** Accept 'host:port' or 'socks5://host:port' and store 'host:port'. */
function normalizeEndpoint(raw: string | undefined): string | undefined {
  let value = (raw ?? '').trim()
  if (!value) return undefined
  value = value.replace(/^socks5h?:\/\//i, '').replace(/^socks:\/\//i, '')
  const at = value.lastIndexOf('@')
  if (at !== -1) value = value.slice(at + 1)
  value = value.replace(/\/+$/, '')
  if (!value) return undefined
  const { host, port } = parseHostPort(value, 1080)
  if (!host || !port) return undefined
  const normalizedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${normalizedHost}:${port}`
}

function poolFile(): string {
  return join(openHopStateDir(), POOL_FILE)
}

function sanitizeEntry(raw: any): PooledEgress | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const endpoint = normalizeEndpoint(typeof raw.endpoint === 'string' ? raw.endpoint : '')
  if (!endpoint) return undefined
  const block = normalizeEgressBlock(
    typeof raw.block === 'string' && raw.block ? raw.block : typeof raw.address === 'string' ? raw.address : '',
  )
  if (!block) return undefined
  const entry: PooledEgress = {
    endpoint,
    block,
    address: typeof raw.address === 'string' ? raw.address : '',
    verifiedAt: Number.isFinite(raw.verifiedAt) ? Number(raw.verifiedAt) : Date.now(),
    healthy: raw.healthy !== false,
    failCount: Number.isFinite(raw.failCount) && raw.failCount >= 0 ? Math.floor(raw.failCount) : 0,
  }
  if (typeof raw.warp === 'string' && raw.warp) entry.warp = raw.warp
  if (typeof raw.colo === 'string' && raw.colo) entry.colo = raw.colo
  if (Number.isFinite(raw.lastUsedAt)) entry.lastUsedAt = Number(raw.lastUsedAt)
  if (Number.isFinite(raw.burnedAt)) entry.burnedAt = Number(raw.burnedAt)
  if (Number.isFinite(raw.burnedResetAt) && Number(raw.burnedResetAt) > 0) {
    entry.burnedResetAt = Number(raw.burnedResetAt)
  }
  return entry
}

function loadPoolSync(): PooledEgress[] {
  try {
    const path = poolFile()
    if (!existsSync(path)) return []
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.entries)
        ? parsed.entries
        : []
    const byBlock = new Map<string, PooledEgress>()
    for (const raw of list) {
      const entry = sanitizeEntry(raw)
      if (!entry) continue
      const existing = byBlock.get(entry.block)
      if (!existing || entry.verifiedAt > existing.verifiedAt) byBlock.set(entry.block, entry)
    }
    return [...byBlock.values()].slice(0, MAX_POOL_SIZE)
  } catch {
    return []
  }
}

export async function loadPool(): Promise<PooledEgress[]> {
  return loadPoolSync()
}

export async function savePool(entries: PooledEgress[]): Promise<void> {
  try {
    const cleaned = (Array.isArray(entries) ? entries : [])
      .map(sanitizeEntry)
      .filter((entry): entry is PooledEgress => Boolean(entry))
      .slice(0, MAX_POOL_SIZE)
    const dir = openHopStateDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(poolFile(), JSON.stringify(cleaned, null, 2))
  } catch {
    // Best effort: a failed write only costs the pool for the next run.
  }
}

export function burnedResetAtForEntry(entry: PooledEgress): number | undefined {
  return entry.burnedResetAt ?? (entry.burnedAt !== undefined ? nextDailyResetAt(entry.burnedAt) : undefined)
}

function isEntryBurned(entry: PooledEgress, now: number = Date.now()): boolean {
  const resetAt = burnedResetAtForEntry(entry)
  if (resetAt !== undefined && now < resetAt) return true
  return isBurnedBlock(entry.block, now) || sharedBurnListed(entry.block, now)
}

function isUsable(entry: PooledEgress, now: number = Date.now()): boolean {
  return entry.healthy && !isEntryBurned(entry, now)
}

function parseHttpBody(raw: string): string | undefined {
  const index = raw.indexOf('\r\n\r\n')
  if (index === -1) return undefined
  const headers = raw.slice(0, index).toLowerCase()
  const body = raw.slice(index + 4)
  if (!headers.includes('transfer-encoding: chunked')) return body || undefined
  return decodeChunked(body) || undefined
}

function decodeChunked(body: string): string {
  let out = ''
  let rest = body
  while (rest.length > 0) {
    const lineEnd = rest.indexOf('\r\n')
    if (lineEnd === -1) break
    const size = Number.parseInt(rest.slice(0, lineEnd).trim(), 16)
    if (!Number.isFinite(size) || size <= 0) break
    const start = lineEnd + 2
    if (rest.length < start + size) break
    out += rest.slice(start, start + size)
    rest = rest.slice(start + size + 2)
  }
  return out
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

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`Timed out connecting to ${host}:${port}`))
    }, Math.max(1, timeoutMs))
    socket.once('connect', () => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function socks5Connect(
  proxy: string,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const address = parseHostPort(proxy, 1080)
  const socket = await connectTcp(address.host, address.port, Math.min(timeoutMs, 2_500))
  const timer = setTimeout(() => {
    socket.destroy(new Error('SOCKS5 probe timed out'))
  }, Math.max(1, timeoutMs))
  try {
    const reader = new SocketReader(socket)
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    const method = await reader.read(2)
    if (method[0] !== 0x05 || method[1] !== 0x00) {
      throw new Error('SOCKS5 proxy rejected the no-auth method')
    }
    const targetHost = stripBrackets(host.trim())
    let atyp: number
    let addressPart: Buffer
    if (net.isIP(targetHost) === 4) {
      atyp = 0x01
      addressPart = Buffer.from(targetHost.split('.').map(part => Number(part)))
    } else {
      // Trace hosts are DNS names; rare IPv6 literals also go as a name.
      const hostBuffer = Buffer.from(targetHost, 'utf8')
      if (hostBuffer.length > 255) throw new Error('SOCKS5 target hostname is too long')
      atyp = 0x03
      addressPart = Buffer.concat([Buffer.from([hostBuffer.length]), hostBuffer])
    }
    socket.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, atyp]),
        addressPart,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ]),
    )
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
    clearTimeout(timer)
    return socket
  } catch (error) {
    clearTimeout(timer)
    socket.destroy()
    throw error
  }
}

function startTls(socket: net.Socket, host: string, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const hostname = stripBrackets(host)
    const tlsSocket = tlsConnect({
      socket,
      servername: net.isIP(hostname) ? undefined : hostname,
    })
    let settled = false
    const timer = setTimeout(() => {
      fail(new Error('TLS probe timed out'))
    }, Math.max(1, timeoutMs))
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        tlsSocket.destroy()
      } catch {
        // already closed
      }
      try {
        socket.destroy()
      } catch {
        // already closed
      }
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    tlsSocket.once('secureConnect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(tlsSocket)
    })
    tlsSocket.once('error', fail)
    socket.resume()
  })
}

function readTraceResponse(
  socket: net.Socket,
  host: string,
  port: number,
  path: string,
  timeoutMs: number,
): Promise<string | undefined> {
  return new Promise(resolve => {
    let raw = ''
    let settled = false
    const finish = (text?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        // already closed
      }
      resolve(text)
    }
    const timer = setTimeout(() => finish(undefined), Math.max(1, timeoutMs))
    socket.on('data', chunk => {
      raw += chunk.toString('utf8')
      if (raw.length > MAX_TRACE_BYTES) finish(parseHttpBody(raw))
    })
    socket.once('end', () => finish(parseHttpBody(raw)))
    socket.once('close', () => finish(parseHttpBody(raw)))
    socket.once('error', () => finish(undefined))
    const hostHeader = port === 443 || port === 80 ? host : `${host}:${port}`
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nUser-Agent: vapecode-openhop-pool\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
    )
    socket.resume()
  })
}

/** Probe the egress identity through one specific SOCKS5 endpoint. */
async function probeIdentityThrough(
  endpoint: string,
  timeoutMs: number = probeTimeoutMs(),
): Promise<EgressIdentity | undefined> {
  const deadline = Date.now() + timeoutMs
  for (const target of traceTargets()) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    let connection: net.Socket | undefined
    try {
      const socket = await socks5Connect(endpoint, target.host, target.port, remaining)
      connection = socket
      if (target.secure) {
        const remainingTls = deadline - Date.now()
        if (remainingTls <= 0) {
          socket.destroy()
          break
        }
        connection = await startTls(socket, target.host, remainingTls)
      }
      const remainingHttp = deadline - Date.now()
      if (remainingHttp <= 0) {
        connection.destroy()
        break
      }
      const body = await readTraceResponse(
        connection,
        target.host,
        target.port,
        target.path,
        remainingHttp,
      )
      if (body) {
        const identity = parseCloudflareTrace(body)
        if (identity) return identity
      }
    } catch {
      // Try the next trace endpoint within the remaining budget.
    } finally {
      try {
        connection?.destroy()
      } catch {
        // already closed
      }
    }
  }
  return undefined
}

export async function mineEgress(endpoint?: string): Promise<PooledEgress | undefined> {
  try {
    const normalized = normalizeEndpoint(endpoint ?? defaultPoolEndpoint())
    if (!normalized) return undefined
    const identity = await probeIdentityThrough(normalized)
    if (!identity || !isCloudflareAddress(identity.address)) return undefined
    const block = normalizeEgressBlock(identity.address)
    if (!block) return undefined
    const now = Date.now()
    const pool = loadPoolSync()
    const fresh: PooledEgress = {
      endpoint: normalized,
      block,
      address: identity.address,
      verifiedAt: now,
      healthy: true,
      failCount: 0,
    }
    if (identity.warp) fresh.warp = identity.warp
    if (identity.colo) fresh.colo = identity.colo

    const existingIndex = pool.findIndex(item => item.block === block)
    if (existingIndex !== -1) {
      const existing = pool[existingIndex]
      const merged: PooledEgress = { ...existing, ...fresh }
      if (existing.lastUsedAt !== undefined) merged.lastUsedAt = existing.lastUsedAt
      const existingResetAt = burnedResetAtForEntry(existing)
      if (existing.burnedAt !== undefined && existingResetAt !== undefined && now < existingResetAt) {
        merged.burnedAt = existing.burnedAt
        if (existing.burnedResetAt !== undefined) merged.burnedResetAt = existing.burnedResetAt
      }
      pool[existingIndex] = merged
      await savePool(pool)
      return merged
    }

    let next = pool.filter(item => !isEntryBurned(item, now))
    while (next.length >= resolvePoolSize()) {
      const healthy = next.filter(item => item.healthy)
      const candidates = healthy.length > 0 ? healthy : next
      const at = (item: PooledEgress) => item.lastUsedAt ?? item.verifiedAt
      let victim = candidates[0]
      for (const item of candidates) {
        if (at(item) < at(victim)) victim = item
      }
      next = next.filter(item => item !== victim)
    }
    next.push(fresh)
    await savePool(next)
    return fresh
  } catch {
    return undefined
  }
}

/**
 * Re-probe one pooled endpoint and report the block it currently leaves
 * with. Used before adopting a pooled egress so a stale stored block (the
 * endpoint may have rotated externally since mining) is never trusted
 * blindly. Returns undefined when the endpoint cannot be verified.
 */
export async function verifyPoolEndpointBlock(
  endpoint: string,
): Promise<string | undefined> {
  try {
    const identity = await probeIdentityThrough(endpoint)
    if (!identity) return undefined
    return normalizeEgressBlock(identity.address) || undefined
  } catch {
    return undefined
  }
}

/**
 * Pick the best healthy, non-burned entry. Lower failCount wins, then the
 * least-recently-used entry, then the oldest verification. The returned entry
 * is marked used.
 */
export async function pickFreshEgress(
  blockToAvoid?: string,
): Promise<PooledEgress | undefined> {
  try {
    const avoid = normalizeEgressBlock(blockToAvoid)
    const now = Date.now()
    const pool = loadPoolSync()
    const candidates = pool.filter(
      entry => isUsable(entry, now) && (!avoid || entry.block !== avoid),
    )
    if (candidates.length === 0) return undefined
    const usedAt = (entry: PooledEgress) => entry.lastUsedAt ?? 0
    let best = candidates[0]
    for (const entry of candidates) {
      if (entry.failCount !== best.failCount) {
        if (entry.failCount < best.failCount) best = entry
        continue
      }
      if (usedAt(entry) !== usedAt(best)) {
        if (usedAt(entry) < usedAt(best)) best = entry
        continue
      }
      if (entry.verifiedAt < best.verifiedAt) best = entry
    }
    best.lastUsedAt = now
    await savePool(pool)
    return best
  } catch {
    return undefined
  }
}

async function hopOnce(): Promise<{ ok: boolean; output: string }> {
  const explicit = process.env.VAPECODE_OPENHOP_ROTATION?.trim().toLowerCase()
  if (explicit === 'none' || explicit === 'off' || explicit === 'disabled' || explicit === 'false') {
    return { ok: false, output: 'egress rotation is disabled' }
  }
  let mode: 'warp' | 'tor' = 'warp'
  if (explicit === 'tor') mode = 'tor'
  else if (explicit === 'warp') mode = 'warp'
  else if (process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim()) mode = 'tor'
  else {
    const explicitSocks = process.env.VAPECODE_OPENHOP_SOCKS?.trim()
    if (explicitSocks) {
      const { port } = parseHostPort(explicitSocks.split(',')[0].trim(), 40000)
      if (port === 9050 || port === 9150) mode = 'tor'
    }
  }
  if (mode !== 'tor') return hopWarpOnce()
  // Tor hops may download/restart the managed Tor (torManager), moving
  // host-global paths other sessions share. Run under the rotation
  // lease; contention skips the hop (fail-open to current pool entries).
  // refillPool already holds pool-refill, in which case this acquires
  // tor-restart nested-or-contended harmlessly (broker is per-holder).
  const leased = await withBrokerLease(
    'tor-restart',
    120_000,
    async () => hopTorOnce(),
    async () => ({ ok: false, output: 'tor hop skipped: a peer holds the rotation lease' }),
  )
  return leased ?? { ok: false, output: 'tor hop skipped: rotation lease unavailable' }
}

/**
 * Mine the current egress, then hop and mine again until the pool holds
 * MAX_POOL usable entries or MAX_REFILL_HOPS hops fail. Bounded, never throws.
 *
 * The hops move the host-global tunnel, so (see broker.ts acquireBrokerLease)
 * the refill runs under the shared rotation lease, acquired here so direct
 * callers cannot bypass it. When a peer holds the lease, refill is a no-op
 * returning the current pool.
 */
export async function refillPool(): Promise<PooledEgress[]> {
  try {
    const result = await withBrokerLease(
      'pool-refill',
      120_000,
      async () => {
        const max = resolvePoolSize()
        const usableCount = (entries: PooledEgress[]) =>
          entries.filter(entry => isUsable(entry)).length
        let pool = loadPoolSync()
        if (usableCount(pool) >= max) return pool
        await mineEgress().catch(() => undefined)
        pool = loadPoolSync()
        for (let attempt = 0; attempt < MAX_REFILL_HOPS; attempt++) {
          if (usableCount(pool) >= max) break
          const hop = await hopOnce()
          if (!hop.ok) break
          await mineEgress().catch(() => undefined)
          pool = loadPoolSync()
        }
        return pool
      },
      () => loadPoolSync(),
    )
    return result ?? loadPoolSync()
  } catch {
    return loadPoolSync()
  }
}

export async function markPoolEntryBurned(
  block: string,
  resetAt?: number,
  burnedAt: number = Date.now(),
): Promise<void> {
  try {
    const key = normalizeEgressBlock(block)
    if (!key) return
    const now = burnedAt
    const providerReset = resetAt !== undefined && Number.isFinite(resetAt) && resetAt > 0
      ? Math.floor(resetAt)
      : undefined
    const pool = loadPoolSync()
    let changed = false
    for (const entry of pool) {
      if (entry.block !== key) continue
      entry.burnedAt = now
      if (providerReset !== undefined) entry.burnedResetAt = providerReset
      changed = true
    }
    markBurnedBlock(key, now, providerReset)
    if (changed) await savePool(pool)
  } catch {
    // Never throw to callers.
  }
}

export async function healthCheckPool(): Promise<PooledEgress[]> {
  try {
    const pool = loadPoolSync()
    if (pool.length === 0) return pool
    const timeout = Math.min(HEALTH_TIMEOUT_MS, probeTimeoutMs())
    const results = await Promise.all(
      pool.map(async (entry): Promise<PooledEgress> => {
        const identity = await probeIdentityThrough(entry.endpoint, timeout)
        if (identity && isCloudflareAddress(identity.address)) {
          const now = Date.now()
          const block = normalizeEgressBlock(identity.address)
          const next: PooledEgress = {
            ...entry,
            address: identity.address,
            verifiedAt: now,
            healthy: true,
            failCount: 0,
          }
          if (block) next.block = block
          if (identity.warp) next.warp = identity.warp
          if (identity.colo) next.colo = identity.colo
          return next
        }
        return { ...entry, healthy: false, failCount: entry.failCount + 1 }
      }),
    )
    const byBlock = new Map<string, PooledEgress>()
    for (const entry of results) {
      const existing = byBlock.get(entry.block)
      if (!existing || entry.verifiedAt > existing.verifiedAt) byBlock.set(entry.block, entry)
    }
    const next = [...byBlock.values()].slice(0, MAX_POOL_SIZE)
    await savePool(next)
    return next
  } catch {
    return loadPoolSync()
  }
}

/**
 * Reconsider pool entries whose stored burn belongs to a previous daily
 * window. The ledger timestamp alone proves only that the block's quota
 * window rolled over; the stored endpoint may have moved to another block
 * since it was mined. Probe one candidate at a time (bounded by the probe
 * timeout), retain the endpoint only when it still verifies on the same
 * block, and always clear the stale `burnedAt` for an expired entry.
 *
 * Entries whose block is still burned in the shared ledger are left marked
 * and untouched. The function never throws and is intended for detached
 * background runs, never the foreground request path.
 */
export async function reviveExpiredPoolBurns(
  now: number = Date.now(),
  maxProbes: number = MAX_POOL_SIZE,
): Promise<{ revived: string[]; cleared: string[]; probed: number }> {
  const revived: string[] = []
  const cleared: string[] = []
  let probed = 0
  try {
    const pool = loadPoolSync()
    let changed = false
    const candidates: PooledEgress[] = []
    for (const entry of pool) {
      if (entry.burnedAt === undefined) continue
      const resetAt = burnedResetAtForEntry(entry)
      if (resetAt === undefined || now < resetAt) continue
      if (isBurnedBlock(entry.block, now) || sharedBurnListed(entry.block, now)) continue
      candidates.push(entry)
    }
    if (candidates.length === 0) return { revived, cleared, probed }

    const deadline = now + Math.max(1, Math.floor(maxProbes) || 0) * probeTimeoutMs()
    for (const candidate of candidates) {
      if (probed >= maxProbes || Date.now() >= deadline) break
      probed += 1
      const identity = await probeIdentityThrough(
        candidate.endpoint,
        Math.min(probeTimeoutMs(), Math.max(1, deadline - Date.now())),
      ).catch(() => undefined)
      const current = candidate
      if (!pool.includes(current)) continue
      const originalBlock = current.block
      delete current.burnedAt
      delete current.burnedResetAt
      cleared.push(originalBlock)
      changed = true
      const probedBlock = identity ? normalizeEgressBlock(identity.address) : ''
      if (identity && probedBlock && isCloudflareAddress(identity.address)) {
        if (probedBlock === originalBlock) {
          current.address = identity.address
          current.verifiedAt = Date.now()
          current.healthy = true
          current.failCount = 0
          if (identity.warp) current.warp = identity.warp
          if (identity.colo) current.colo = identity.colo
          revived.push(current.block)
        } else {
          // The endpoint moved. Keep the verified new identity under its
          // actual block instead of pretending the old block is usable.
          current.block = probedBlock
          current.address = identity.address
          current.verifiedAt = Date.now()
          current.healthy = true
          current.failCount = 0
          if (identity.warp) current.warp = identity.warp
          if (identity.colo) current.colo = identity.colo
          if (!isBurnedBlock(probedBlock, Date.now()) && !sharedBurnListed(probedBlock, Date.now())) revived.push(probedBlock)
        }
      } else {
        current.healthy = false
        current.failCount += 1
      }
    }
    // Entries we did not get to probe still have a stale daily marker; clear
    // it so a later usable check is governed by the shared ledger. They stay
    // unhealthy/unverified until a probe proves the endpoint.
    for (const candidate of candidates) {
      if (!pool.includes(candidate) || candidate.burnedAt === undefined) continue
      const originalBlock = candidate.block
      delete candidate.burnedAt
      delete candidate.burnedResetAt
      cleared.push(originalBlock)
      changed = true
    }
    if (changed) await savePool(pool)
  } catch {
    // Background maintenance only: a failed revival must never affect a fetch.
  }
  return { revived, cleared, probed }
}

export function poolSummary(): { size: number; healthy: number; burned: number } {
  const pool = loadPoolSync()
  const now = Date.now()
  let healthy = 0
  let burned = 0
  for (const entry of pool) {
    const entryBurned = isEntryBurned(entry, now)
    if (entryBurned) burned += 1
    if (entry.healthy && !entryBurned) healthy += 1
  }
  return { size: pool.length, healthy, burned }
}

export async function clearPool(): Promise<void> {
  try {
    const path = poolFile()
    if (existsSync(path)) unlinkSync(path)
  } catch {
    try {
      await savePool([])
    } catch {
      // Never throw to callers.
    }
  }
}
