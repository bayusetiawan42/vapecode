import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import net from 'node:net'
import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from 'undici'
import { findWarpCli, hopWarpOnce } from './warp.js'
import { hopTorOnce, parseHostPort, torControlAddress } from './tor.js'

const DEFAULT_WARP_SOCKS = '127.0.0.1:40000'
const DEFAULT_TOR_SOCKS = '127.0.0.1:9050'
const WARP_RECHECK_MS = 30_000
const DEFAULT_MAX_FREE_LIMIT_ROTATIONS = 6
const DEFAULT_PROXY_WAIT_MS = 6_000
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
  rotationMode: 'warp' | 'tor' | 'none'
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
  retries: number
  rotationsSucceeded: number
  rotationsFailed: number
  lastRequestAt?: number
  lastLimitAt?: number
  lastRotationAt?: number
  lastRotationError?: string
  bytesUp: number
  bytesDown: number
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
  retries: 0,
  rotationsSucceeded: 0,
  rotationsFailed: 0,
  lastRequestAt: undefined as number | undefined,
  lastLimitAt: undefined as number | undefined,
  lastRotationAt: undefined as number | undefined,
  bytesUp: 0,
  bytesDown: 0,
  recent: [] as OpenHopEvent[],
}

function recordEvent(kind: OpenHopEventKind, message: string): void {
  hopStats.recent.push({ at: Date.now(), kind, message })
  if (hopStats.recent.length > RECENT_EVENT_LIMIT) {
    hopStats.recent.splice(0, hopStats.recent.length - RECENT_EVENT_LIMIT)
  }
}

let gatewayServer: Server | undefined
let gatewayPort = 0
let gatewayStartPromise: Promise<number> | undefined
let gatewayDispatcher: Dispatcher | undefined
let dispatcherPromise: Promise<Dispatcher> | undefined
const proxyAvailability = new Map<string, { available: boolean; checkedAt: number }>()
const gatewaySockets = new Set<net.Socket>()
let proxyRoundRobin = 0
let rotationEpoch = 0
let activeFetches = 0
let rotationPromise: Promise<boolean> | undefined
let lastRotationError: string | undefined

function explicitProxyAddress(): string | undefined {
  const value =
    process.env.VAPECODE_OPENHOP_SOCKS?.trim() ||
    process.env.OPENHOP_SOCKS_PROXY?.trim()
  return value || undefined
}

function explicitRotationMode(): 'warp' | 'tor' | 'none' | undefined {
  const explicit = process.env.VAPECODE_OPENHOP_ROTATION?.trim().toLowerCase()
  if (explicit === 'tor' || explicit === 'warp' || explicit === 'none') return explicit
  if (explicit === 'off' || explicit === 'disabled' || explicit === 'false') return 'none'
  if (process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim()) return 'tor'
  return undefined
}

export function resolveEgressProxyAddresses(): string[] {
  const explicit = explicitProxyAddress()
  if (explicit) {
    const list = explicit
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean)
    if (list.length > 0) return list
  }
  return [rotationMode() === 'tor' ? DEFAULT_TOR_SOCKS : DEFAULT_WARP_SOCKS]
}

export function resolveEgressProxyAddress(): string {
  return resolveEgressProxyAddresses()[0]
}

function selectedProxyAddress(): string {
  const list = resolveEgressProxyAddresses()
  return list[proxyRoundRobin % list.length]
}

function getProxyAvailable(): boolean | undefined {
  return proxyAvailability.get(selectedProxyAddress())?.available
}

export function getEgressRotationEpoch(): number {
  return rotationEpoch
}

function isOpenHopDisabled(): boolean {
  return (
    process.env.VAPECODE_OPENHOP_DISABLE === '1' ||
    process.env.VAPECODE_OPENHOP_DISABLE === 'true'
  )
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
): Promise<net.Socket> {
  if (signal?.aborted) throw abortReason(signal)
  return await new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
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
  return mode === 'warp' || mode === 'tor'
}

async function connectEgress(
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  throwIfAborted(signal)
  const proxyAddress = selectedProxyAddress()
  const failClosed = hasExplicitEgressProxy()
  if (!isOpenHopDisabled() && (await warpIsAvailable(proxyAddress, signal))) {
    try {
      const socket = await connectViaSocks5(proxyAddress, host, port, signal)
      hopStats.proxyConnections += 1
      return socket
    } catch (error) {
      if (signal?.aborted) throw error
      // WARP/Tor can be installed but disconnected; direct egress keeps the CLI usable,
      // unless the user explicitly configured a proxy/rotation (then fail closed).
      proxyAvailability.set(proxyAddress, { available: false, checkedAt: Date.now() })
      hopStats.proxyFailures += 1
      if (failClosed) {
        recordEvent('proxy', `Proxy ${proxyAddress} unreachable — refusing direct egress`)
        throw new Error(
          `Configured egress proxy ${proxyAddress} is unreachable: ${error?.message ?? String(error)}`,
        )
      }
      recordEvent('proxy', `Proxy ${proxyAddress} unreachable — using direct egress`)
    }
  } else if (failClosed) {
    hopStats.proxyFailures += 1
    recordEvent('proxy', `Proxy ${proxyAddress} unavailable — refusing direct egress`)
    throw new Error(`Configured egress proxy ${proxyAddress} is unavailable`)
  }
  throwIfAborted(signal)
  const socket = await connectDirect(host, port, signal)
  hopStats.directConnections += 1
  return socket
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

async function startGateway(): Promise<number> {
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
          upstreamResponse.pipe(response)
        },
      )
      upstream = req
      req.setTimeout(GATEWAY_IDLE_TIMEOUT_MS, () => {
        abortDownstream()
        failResponse(504, 'upstream request timed out')
      })
      req.on('error', error => {
        abortDownstream()
        failResponse(502, error.message)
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
        upstream.setTimeout(GATEWAY_IDLE_TIMEOUT_MS, destroyBoth)
        clientSocket.setTimeout(GATEWAY_IDLE_TIMEOUT_MS, destroyBoth)
        upstream.on('close', () => {
          if (!clientSocket.destroyed && !clientSocket.writableEnded) {
            clientSocket.destroy()
          }
        })
        clientSocket.on('close', () => {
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
  const address = parseHostPort(proxyAddress, 40000)
  const deadline = Date.now() + proxyWaitMs()
  while (Date.now() < deadline) {
    try {
      const socket = await connectDirect(address.host, address.port)
      socket.destroy()
      return true
    } catch {
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
  return false
}

function rotationMode(): 'warp' | 'tor' | 'none' {
  const explicit = explicitRotationMode()
  if (explicit) return explicit
  const explicitAddress = explicitProxyAddress()
  if (explicitAddress) {
    const { port } = parseHostPort(explicitAddress, 40000)
    if (port === 9050 || port === 9150) return 'tor'
  }
  return 'warp'
}

async function rotateForFreeLimit(): Promise<boolean> {
  if (isOpenHopDisabled()) return false
  if (!rotationPromise) {
    rotationPromise = (async () => {
      try {
        const mode = rotationMode()
        if (mode === 'none') {
          lastRotationError = 'egress rotation is disabled'
          return false
        }
        const result = mode === 'tor' ? await hopTorOnce() : await hopWarpOnce()
        if (!result.ok) {
          lastRotationError = result.output
          hopStats.rotationsFailed += 1
          recordEvent('error', `Rotation failed (${mode}): ${result.output.slice(0, 120)}`)
          return false
        }
        const previous = gatewayDispatcher
        gatewayDispatcher = undefined
        if (previous) {
          // Close without awaiting so in-flight streams on the old dispatcher
          // can finish draining instead of being torn down mid-response.
          void previous.close().catch(() => {
            // Already closed.
          })
        }
        proxyAvailability.clear()
        const proxyList = resolveEgressProxyAddresses()
        proxyRoundRobin = proxyList.length > 1 ? (proxyRoundRobin + 1) % proxyList.length : 0
        const proxyAddress = selectedProxyAddress()
        const ready = await waitForEgressProxy(proxyAddress)
        if (!ready) {
          lastRotationError = `egress proxy (${proxyAddress}) is not accepting connections`
          hopStats.rotationsFailed += 1
          recordEvent('error', `Rotation failed: ${lastRotationError}`)
          return false
        }
        proxyAvailability.set(proxyAddress, { available: true, checkedAt: Date.now() })
        rotationEpoch += 1
        lastRotationError = undefined
        hopStats.rotationsSucceeded += 1
        hopStats.lastRotationAt = Date.now()
        recordEvent('rotation', `Rotated egress via ${mode}`)
        return true
      } catch (error: any) {
        lastRotationError = error?.message ?? String(error)
        hopStats.rotationsFailed += 1
        recordEvent('error', `Rotation failed: ${lastRotationError.slice(0, 120)}`)
        return false
      }
    })().finally(() => {
      rotationPromise = undefined
    })
  }
  return await rotationPromise
}

function isFreeLimitResponse(
  status: number,
  text: string,
  headers?: Headers,
): boolean {
  if (status !== 429 && status !== 402 && status !== 403) return false
  const lower = text.toLowerCase()
  const matched =
    lower.includes('free-limit') ||
    lower.includes('freeusagelimiterror') ||
    lower.includes('free usage limit') ||
    (lower.includes('free') &&
      (lower.includes('limit') ||
        lower.includes('quota') ||
        lower.includes('usage') ||
        lower.includes('exhaust'))) ||
    lower.includes('quotaexceeded') ||
    lower.includes('quota exceeded') ||
    lower.includes('usage limit reached')
  if (matched) return true
  // A plain 429 with no Retry-After is the free-tier limit rather than a
  // transient per-minute throttle (which carries Retry-After).
  if (status === 429 && !headers?.get('retry-after')) return true
  return false
}

function maxFreeLimitRotations(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_MAX_ROTATIONS)
  return Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_MAX_FREE_LIMIT_ROTATIONS
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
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

function proactiveRotationMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_PROACTIVE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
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

function trackActiveResponse(response: Response): Response {
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    return response
  }
  activeFetches += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    activeFetches = Math.max(0, activeFetches - 1)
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
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const refreshHeaders = init?.refreshHeaders
  throwIfAborted(signal)
  const prepared = normalizeFetchInput(input, init)
  const maxRotations = maxFreeLimitRotations()
  const proactive = maybeProactiveRotate()
  if (proactive) {
    await raceWithAbort(proactive, signal).catch(() => false)
  }
  for (let rotations = 0; ; rotations++) {
    throwIfAborted(signal)
    hopStats.fetchRequests += 1
    hopStats.lastRequestAt = Date.now()
    let response: Response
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
    if (
      response.status !== 429 &&
      response.status !== 402 &&
      response.status !== 403
    ) {
      return trackActiveResponse(response)
    }
    const text = await raceWithAbort(response.text(), signal)
    const headers = new Headers(response.headers)
    if (!isFreeLimitResponse(response.status, text, headers)) {
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
      )
    }
    hopStats.freeLimitHits += 1
    hopStats.lastLimitAt = Date.now()
    recordEvent('limit', `Free usage limit hit (HTTP ${response.status})`)
    if (rotations >= maxRotations) {
      headers.set('x-should-retry', 'false')
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
      )
    }
    if (!isReplayableInput(input, init)) {
      throw new TypeError('OpenHop cannot retry a request with a non-replayable body')
    }
    throwIfAborted(signal)
    const rotated = await raceWithAbort(rotateForFreeLimit(), signal)
    if (rotated) hopStats.retries += 1
    if (!rotated) {
      headers.set('x-should-retry', 'false')
      return trackActiveResponse(
        new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
      )
    }
    prepared.init = applyRefreshedHeaders(prepared.init, refreshHeaders)
    throwIfAborted(signal)
  }
}

export function getOpenHopStatus(): {
  enabled: boolean
  gatewayUrl?: string
  warpConfigured: boolean
  warpAvailable: boolean | undefined
  lastRotationError?: string
} {
  return {
    enabled: !isOpenHopDisabled(),
    gatewayUrl: gatewayPort ? `http://127.0.0.1:${gatewayPort}` : undefined,
    warpConfigured: Boolean(resolveEgressProxyAddress()),
    warpAvailable: getProxyAvailable(),
    lastRotationError,
  }
}

export function getOpenHopStats(): OpenHopStats {
  const mode = isOpenHopDisabled() ? 'none' : rotationMode()
  return {
    enabled: !isOpenHopDisabled(),
    gatewayUrl: gatewayPort ? `http://127.0.0.1:${gatewayPort}` : undefined,
    gatewayPort: gatewayPort || undefined,
    startedAt: gatewayStartedAt ?? moduleStartedAt,
    rotationMode: mode,
    proxyAddress: isOpenHopDisabled() ? undefined : resolveEgressProxyAddress(),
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
    retries: hopStats.retries,
    rotationsSucceeded: hopStats.rotationsSucceeded,
    rotationsFailed: hopStats.rotationsFailed,
    lastRequestAt: hopStats.lastRequestAt,
    lastLimitAt: hopStats.lastLimitAt,
    lastRotationAt: hopStats.lastRotationAt,
    lastRotationError,
    bytesUp: hopStats.bytesUp,
    bytesDown: hopStats.bytesDown,
    recent: hopStats.recent.slice(),
  }
}
