import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { OpenCodeProviderConfig, ResolvedOpenCodeModel } from '../config.js'
import { getEgressRotationEpoch } from '../../openhop/egress.js'
import { getSessionId } from '../../../bootstrap/state.js'
import { OPENCODE_USER_AGENT } from '../constants.js'

const OPENCODE_ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
let lastOpenCodeTimestamp = 0
let openCodeIdCounter = 0
let cachedOpenCodeSession: { source: string; epoch: number; id: string } | undefined
let cachedOpenCodeProject: { cwd: string; id: string } | undefined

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
  mergeCustomHeaders(headers, resolved.provider)
  setAuthHeader(headers, resolved, token)
  headers.set('user-agent', OPENCODE_USER_AGENT)
  setOpenCodeSessionHeaders(headers)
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

export function mergeCustomHeaders(
  headers: Headers,
  provider: OpenCodeProviderConfig | undefined,
): void {
  const custom = {
    ...((provider?.headers ?? {}) as Record<string, string>),
    ...(((provider?.settings as any)?.headers ?? {}) as Record<string, string>),
    ...(((provider?.options as any)?.headers ?? {}) as Record<string, string>),
  }
  for (const [name, value] of Object.entries(custom)) {
    if (typeof value === 'string') headers.set(name, value)
  }
}
