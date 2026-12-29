import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { OpenCodeProviderConfig, ResolvedOpenCodeModel } from '../config.js'
import { getEgressRotationEpoch } from '../../openhop/egress.js'
import { getSessionId } from '../../../bootstrap/state.js'
import { resolveOpenCodeUserAgent } from '../constants.js'
import { freebuffClientVersion, getFreebuffCatalogCache } from '../../freebuff/api.js'

const OPENCODE_ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
let lastOpenCodeTimestamp = 0
let openCodeIdCounter = 0
let cachedOpenCodeSession: { source: string; epoch: number; id: string } | undefined
let cachedOpenCodeProject: { cwd: string; id: string } | undefined
// Trace context (W3C traceparent + B3), mirroring the official client's
// AI-SDK/telemetry headers the v2 gateway gate weighs. The trace-id is
// stable per CLI session + egress epoch (like the session id above); the
// span-id rotates per request.
let cachedOpenCodeTrace: { source: string; epoch: number; traceId: string } | undefined

function randomHex(byteCount: number): string {
  return Array.from(randomBytes(byteCount), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Current trace context for outbound requests. `traceparent` =
 * `00-<trace-id>-<span-id>-01`; `b3` = `<trace-id>-<span-id>-1`.
 * The trace-id is cached per session source + egress rotation epoch so a
 * rotated egress starts a fresh trace, exactly like the session id.
 */
export function openCodeTraceContext(): { traceId: string; spanId: string } {
  const source = getSessionId()
  const epoch = getEgressRotationEpoch()
  if (
    cachedOpenCodeTrace?.source !== source ||
    cachedOpenCodeTrace.epoch !== epoch
  ) {
    cachedOpenCodeTrace = { source, epoch, traceId: randomHex(16) }
  }
  return { traceId: cachedOpenCodeTrace.traceId, spanId: randomHex(8) }
}

export function createOpenCodeSessionId(): string {
  const timestamp = Date.now()
  if (timestamp !== lastOpenCodeTimestamp) {
    lastOpenCodeTimestamp = timestamp
    openCodeIdCounter = 0
  }
  openCodeIdCounter += 1
  const current = BigInt(timestamp) * 0x1000n + BigInt(openCodeIdCounter)
  // OpenCode creates session IDs with descending identifiers; the free-model
  // gateway rejects ascending-shaped IDs with the free-limit response.
  const value = ~current
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, '0'),
  ).join('')
  const random = Array.from(randomBytes(14), (byte) => OPENCODE_ID_CHARS[byte % 62]).join('')
  return `ses_${time}${random}`
}

export function openCodeSessionId(): string {
  const override = process.env.VAPECODE_OPENCODE_SESSION_ID?.trim()
  if (override) return override
  const source = getSessionId()
  const epoch = getEgressRotationEpoch()
  if (
    cachedOpenCodeSession?.source !== source ||
    cachedOpenCodeSession.epoch !== epoch
  ) {
    cachedOpenCodeSession = { source, epoch, id: createOpenCodeSessionId() }
  }
  return cachedOpenCodeSession.id
}

function canonicalProjectCwd(cwd: string): string {
  try {
    return realpathSync.native(cwd)
  } catch {
    // Nonexistent or unreadable paths keep the caller's spelling so the hash
    // remains deterministic for tests and for directories not yet created.
    return cwd
  }
}

export function openCodeProjectId(cwd = process.cwd()): string {
  const canonical = canonicalProjectCwd(cwd)
  if (cachedOpenCodeProject?.cwd !== canonical) {
    // OpenCode derives a directory project's ID from its canonical working
    // directory; the free-model gateway keys its request checks on this header.
    cachedOpenCodeProject = {
      cwd: canonical,
      id: createHash('sha1').update(`directory:${canonical}`).digest('hex'),
    }
  }
  return cachedOpenCodeProject.id
}

function freshSessionPerRequest(): boolean {
  const raw = process.env.VAPECODE_OPENHOP_FRESH_SESSION
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

/** Set W3C/B3 trace headers from the current trace context. */
export function setOpenCodeTraceHeaders(headers: Headers): void {
  const { traceId, spanId } = openCodeTraceContext()
  headers.set('traceparent', `00-${traceId}-${spanId}-01`)
  headers.set('b3', `${traceId}-${spanId}-1`)
}

export function setOpenCodeSessionHeaders(headers: Headers): void {
  // The free tier accounts a made-up session id separately from a real chat's
  // session, and that made-up counter does not come back with a new address —
  // so a fresh random id per request made every rotation pointless. Keep one
  // id per CLI session, refreshed only when the egress address changes.
  // Set VAPECODE_OPENHOP_FRESH_SESSION=1 for the old per-request behaviour.
  const session = freshSessionPerRequest() ? createOpenCodeSessionId() : openCodeSessionId()
  headers.set('x-opencode-session-id', session)
  headers.set('x-session-affinity', session)
  headers.set('X-Session-Id', session)
  headers.set('x-opencode-session', session)
  headers.set('x-opencode-client', 'cli')
  headers.set('x-opencode-project', openCodeProjectId())
  setOpenCodeTraceHeaders(headers)
}

export function setAuthHeader(headers: Headers, resolved: ResolvedOpenCodeModel, token: string | undefined): void {
  if (!token) return
  if (resolved.authStyle === 'x-api-key') headers.set('x-api-key', token)
  else if (resolved.authStyle === 'x-goog-api-key') headers.set('x-goog-api-key', token)
  else headers.set('authorization', `Bearer ${token}`)
}

export function buildProtocolHeaders(
  incomingHeaders: HeadersInit | undefined,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
): Headers {
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  mergeCustomHeaders(headers, resolved.provider, resolved.providerID === 'openhop')
  setAuthHeader(headers, resolved, token)
  headers.set('user-agent', resolveOpenCodeUserAgent())
  setOpenCodeSessionHeaders(headers)
  if (resolved.providerID === 'freebuff') {
    headers.set('x-freebuff-catalog-protocol', '1')
    headers.set('x-freebuff-client', 'cli')
    headers.set('x-freebuff-client-version', freebuffClientVersion())
    headers.set('x-freebuff-sse-gzip-recovery', '1')
    const fetchId = getFreebuffCatalogCache()?.fetchId
    if (fetchId) headers.set('x-freebuff-catalog-fetch', fetchId)
  }
  return headers
}

export function getHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined
  try {
    return new Headers(headers).get(name) ?? undefined
  } catch {
    return undefined
  }
}

const AUTH_HEADER_NAMES = new Set(['authorization', 'x-api-key', 'x-goog-api-key'])

export function mergeCustomHeaders(
  headers: Headers,
  provider: OpenCodeProviderConfig | undefined,
  stripAuthHeaders = false,
): void {
  const custom = {
    ...((provider?.headers ?? {}) as Record<string, string>),
    ...(((provider?.settings as any)?.headers ?? {}) as Record<string, string>),
    ...(((provider?.options as any)?.headers ?? {}) as Record<string, string>),
  }
  for (const [name, value] of Object.entries(custom)) {
    if (stripAuthHeaders && AUTH_HEADER_NAMES.has(name.toLowerCase())) continue
    if (typeof value === 'string') headers.set(name, value)
  }
}
