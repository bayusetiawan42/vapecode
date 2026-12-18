import { randomBytes } from 'node:crypto'
import type { OpenCodeProviderConfig, ResolvedOpenCodeModel } from '../config.js'
import { getEgressRotationEpoch } from '../../openhop/egress.js'
import { getSessionId } from '../../../bootstrap/state.js'
import { OPENCODE_USER_AGENT } from '../constants.js'

const OPENCODE_ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
let lastOpenCodeTimestamp = 0
let openCodeIdCounter = 0
let cachedOpenCodeSession: { source: string; epoch: number; id: string } | undefined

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

export function setOpenCodeSessionHeaders(headers: Headers): void {
  const session = openCodeSessionId()
  headers.set('x-opencode-session-id', session)
  headers.set('x-session-affinity', session)
  headers.set('X-Session-Id', session)
  headers.set('x-opencode-session', session)
  headers.set('x-opencode-client', 'cli')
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
