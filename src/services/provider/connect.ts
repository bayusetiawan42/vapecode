import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { getOpenCodeDataDir } from './config.js'
export { hasOpenCodePaidAccess } from './config.js'
import {
  OPENCODE_CLIENT_ID,
  OPENCODE_CONNECT_FILE,
  OPENCODE_CONSOLE_SERVER,
  OPENCODE_USER_AGENT,
} from './constants.js'
import { OpenCodeAuthError } from './errors.js'

export type OpenCodeConnectTarget = 'console' | 'zen' | 'go'

export interface OpenCodeConnectCredential {
  version: 1
  providerID: 'opencode'
  target: OpenCodeConnectTarget
  server: string
  access: string
  refresh?: string
  expires: number
  accountID?: string
  email?: string
  orgID?: string
  orgName?: string
  connectedAt: number
}

export interface OpenCodeDeviceSession {
  target: OpenCodeConnectTarget
  server: string
  deviceCode: string
  userCode: string
  verificationUrl: string
  intervalMs: number
  expiresAt: number
}

export interface OpenCodeConnectStatus {
  connected: boolean
  email?: string
  orgName?: string
  target?: OpenCodeConnectTarget
  expires?: number
  server?: string
}

const EXPIRY_MARGIN_MS = 5 * 60 * 1000
const AUTH_REQUEST_TIMEOUT_MS = 15_000

export interface OpenCodeConnectRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

function withRequestTimeout(options: OpenCodeConnectRequestOptions = {}): AbortSignal {
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : AUTH_REQUEST_TIMEOUT_MS
  const timeout = AbortSignal.timeout(timeoutMs)
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
}

function connectFilePath(): string {
  return join(getOpenCodeDataDir(), OPENCODE_CONNECT_FILE)
}

function ensureDataDir(): void {
  mkdirSync(getOpenCodeDataDir(), { recursive: true })
}

export function getOpenCodeConnectPath(): string {
  return connectFilePath()
}

export function readOpenCodeConnectCredential(): OpenCodeConnectCredential | undefined {
  const path = connectFilePath()
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.access !== 'string' ||
      !parsed.access
    ) {
      return undefined
    }
    return {
      version: 1,
      providerID: 'opencode',
      target:
        parsed.target === 'zen' || parsed.target === 'go' ? parsed.target : 'console',
      server:
        typeof parsed.server === 'string' && parsed.server.trim()
          ? parsed.server
          : OPENCODE_CONSOLE_SERVER,
      access: parsed.access,
      refresh: typeof parsed.refresh === 'string' ? parsed.refresh : undefined,
      expires: Number.isFinite(parsed.expires) ? Number(parsed.expires) : 0,
      accountID: typeof parsed.accountID === 'string' ? parsed.accountID : undefined,
      email: typeof parsed.email === 'string' ? parsed.email : undefined,
      orgID: typeof parsed.orgID === 'string' ? parsed.orgID : undefined,
      orgName: typeof parsed.orgName === 'string' ? parsed.orgName : undefined,
      connectedAt: Number.isFinite(parsed.connectedAt) ? Number(parsed.connectedAt) : Date.now(),
    }
  } catch {
    return undefined
  }
}

export function writeOpenCodeConnectCredential(
  credential: OpenCodeConnectCredential,
): void {
  ensureDataDir()
  const path = connectFilePath()
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, JSON.stringify(credential, null, 2), { mode: 0o600 })
  try {
    chmodSync(temp, 0o600)
  } catch {
    // Windows ignores POSIX modes.
  }
  renameSync(temp, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows ignores POSIX modes.
  }
}

export function clearOpenCodeConnectCredential(): void {
  try {
    rmSync(connectFilePath(), { force: true })
  } catch {
    // A missing or locked file is equivalent to disconnected for this run.
  }
}

export function isConnectCredentialExpiring(
  credential: OpenCodeConnectCredential,
): boolean {
  return Boolean(
    credential.expires &&
      credential.expires > 0 &&
      credential.expires <= Date.now() + EXPIRY_MARGIN_MS,
  )
}

export function getOpenCodeConnectStatus(): OpenCodeConnectStatus {
  const credential = readOpenCodeConnectCredential()
  if (!credential) return { connected: false }
  return {
    connected: true,
    email: credential.email,
    orgName: credential.orgName,
    target: credential.target,
    expires: credential.expires,
    server: credential.server,
  }
}

function normalizeServer(value: string | undefined): string {
  const raw = value?.trim() || OPENCODE_CONSOLE_SERVER
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OpenCodeAuthError(`Invalid OpenCode Console URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OpenCodeAuthError('OpenCode Console URL must use HTTP or HTTPS.')
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

async function readJson(response: Response): Promise<any> {
  const text = await response.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { error: text }
  }
}

export async function startOpenCodeDeviceAuth(
  target: OpenCodeConnectTarget = 'console',
  options: OpenCodeConnectRequestOptions = {},
): Promise<OpenCodeDeviceSession> {
  const server = normalizeServer(process.env.OPENCODE_CONSOLE_URL)
  const response = await fetch(`${server}/auth/device/code`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': OPENCODE_USER_AGENT,
    },
    body: JSON.stringify({
      client_id: OPENCODE_CLIENT_ID,
      supports_org_scope: true,
    }),
    signal: withRequestTimeout(options),
  })
  const body = await readJson(response)
  options.signal?.throwIfAborted()
  if (!response.ok) {
    throw new OpenCodeAuthError(
      `Could not start OpenCode sign-in (HTTP ${response.status})${body?.error ? `: ${body.error}` : ''}.`,
    )
  }
  if (
    typeof body?.device_code !== 'string' ||
    typeof body?.user_code !== 'string' ||
    typeof body?.verification_uri_complete !== 'string'
  ) {
    throw new OpenCodeAuthError('OpenCode sign-in response was missing device details.')
  }
  const expiresIn = Number(body.expires_in)
  const interval = Number(body.interval)
  return {
    target,
    server,
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUrl: new URL(body.verification_uri_complete, `${server}/`).href,
    intervalMs:
      Number.isFinite(interval) && interval > 0 ? interval * 1000 : 5000,
    expiresAt:
      Date.now() +
      (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 10 * 60 * 1000),
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

interface UserResponse {
  id?: string
  email?: string
}

interface OrgResponse {
  id?: string
  name?: string
}

async function fetchAccount(
  server: string,
  access: string,
  options: OpenCodeConnectRequestOptions = {},
): Promise<{ user?: UserResponse; org?: OrgResponse; orgs: OrgResponse[] }> {
  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${access}`,
    'user-agent': OPENCODE_USER_AGENT,
  }
  const [userResult, orgsResult] = await Promise.all([
    fetch(`${server}/api/user`, {
      headers,
      signal: withRequestTimeout(options),
    })
      .then(async response => (response.ok ? await readJson(response) : undefined))
      .catch(() => {
        options.signal?.throwIfAborted()
        return undefined
      }),
    fetch(`${server}/api/orgs`, {
      headers,
      signal: withRequestTimeout(options),
    })
      .then(async response => (response.ok ? await readJson(response) : undefined))
      .catch(() => {
        options.signal?.throwIfAborted()
        return undefined
      }),
  ])
  options.signal?.throwIfAborted()
  const orgs = Array.isArray(orgsResult)
    ? (orgsResult.filter(org => org && typeof org.id === 'string') as OrgResponse[])
    : []
  const user =
    userResult && typeof userResult === 'object'
      ? (userResult as UserResponse)
      : undefined
  return { user, orgs }
}

async function completeToken(
  session: OpenCodeDeviceSession,
  token: any,
  options: OpenCodeConnectRequestOptions = {},
): Promise<OpenCodeConnectCredential> {
  const access = token?.access_token
  if (typeof access !== 'string' || !access) {
    throw new OpenCodeAuthError('OpenCode sign-in response did not include an access token.')
  }
  const refresh = typeof token.refresh_token === 'string' ? token.refresh_token : undefined
  const expiresIn = Number(token.expires_in)
  const expires =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : Date.now() + 3600 * 1000
  const { user, orgs } = await fetchAccount(session.server, access, options)
  const selectedOrg =
    typeof token.org_id === 'string'
      ? orgs.find(item => item.id === token.org_id)
      : orgs.sort(
          (a, b) =>
            String(a.name ?? '').localeCompare(String(b.name ?? '')) ||
            String(a.id).localeCompare(String(b.id)),
        )[0]
  const credential: OpenCodeConnectCredential = {
    version: 1,
    providerID: 'opencode',
    target: session.target,
    server: session.server,
    access,
    refresh,
    expires,
    accountID: user?.id,
    email: user?.email,
    orgID: selectedOrg?.id,
    orgName: selectedOrg?.name,
    connectedAt: Date.now(),
  }
  options.signal?.throwIfAborted()
  writeOpenCodeConnectCredential(credential)
  return credential
}

export async function pollOpenCodeDeviceAuth(
  session: OpenCodeDeviceSession,
  options: OpenCodeConnectRequestOptions & {
    onSlowDown?: (intervalMs: number) => void
  } = {},
): Promise<OpenCodeConnectCredential> {
  let intervalMs = session.intervalMs
  while (Date.now() < session.expiresAt) {
    await sleep(intervalMs, options.signal)
    if (Date.now() >= session.expiresAt) break
    const response = await fetch(`${session.server}/auth/device/token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': OPENCODE_USER_AGENT,
      },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: session.deviceCode,
        client_id: OPENCODE_CLIENT_ID,
      }),
      signal: withRequestTimeout(options),
    })
    const body = await readJson(response)
    options.signal?.throwIfAborted()
    if (response.ok && typeof body?.access_token === 'string') {
      return completeToken(session, body, options)
    }
    if (body?.error === 'authorization_pending') continue
    if (body?.error === 'slow_down') {
      intervalMs += 5000
      options.onSlowDown?.(intervalMs)
      continue
    }
    if (body?.error === 'expired_token') {
      throw new OpenCodeAuthError('The OpenCode sign-in code expired. Run /connect again.')
    }
    if (body?.error === 'access_denied') {
      throw new OpenCodeAuthError('OpenCode sign-in was cancelled.')
    }
    throw new OpenCodeAuthError(
      `OpenCode sign-in failed${body?.error ? `: ${body.error}` : ` (HTTP ${response.status})`}.`,
    )
  }
  throw new OpenCodeAuthError('The OpenCode sign-in code expired. Run /connect again.')
}

const inflightConnectRefresh = new Map<string, Promise<OpenCodeConnectCredential>>()

export async function refreshOpenCodeConnectCredential(
  credential: OpenCodeConnectCredential,
  options: OpenCodeConnectRequestOptions = {},
): Promise<OpenCodeConnectCredential> {
  if (!credential.refresh) return credential
  const key = `${credential.server}\n${credential.refresh}`
  const existing = inflightConnectRefresh.get(key)
  if (existing) return existing
  const promise = (async () => {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: credential.refresh,
      client_id: OPENCODE_CLIENT_ID,
    })
    const response = await fetch(`${credential.server}/auth/device/token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': OPENCODE_USER_AGENT,
      },
      body,
      signal: withRequestTimeout(options),
    })
    const text = await response.text()
    let json: any = {}
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = { error: text }
    }
    if (!response.ok) {
      if (
        response.status === 400 &&
        (json?.error === 'invalid_grant' || text.includes('invalid_grant'))
      ) {
        throw new OpenCodeAuthError(
          'OpenCode session expired. Run /connect to sign in again.',
        )
      }
      throw new OpenCodeAuthError(
        `Could not refresh OpenCode credentials (HTTP ${response.status}). Run /connect to sign in again.`,
      )
    }
    if (typeof json.access_token !== 'string' || !json.access_token) {
      throw new OpenCodeAuthError('OpenCode token refresh response did not include an access token.')
    }
    const expiresIn = Number(json.expires_in)
    const next: OpenCodeConnectCredential = {
      ...credential,
      access: json.access_token,
      refresh:
        typeof json.refresh_token === 'string' && json.refresh_token
          ? json.refresh_token
          : credential.refresh,
      expires:
        Number.isFinite(expiresIn) && expiresIn > 0
          ? Date.now() + expiresIn * 1000
          : Date.now() + 3600 * 1000,
      ...(typeof json.org_id === 'string'
        ? {
            orgID: json.org_id,
            orgName:
              credential.orgID === json.org_id && credential.orgName
                ? credential.orgName
                : json.org_id,
          }
        : {}),
    }
    options.signal?.throwIfAborted()
    writeOpenCodeConnectCredential(next)
    return next
  })()
  inflightConnectRefresh.set(key, promise)
  try {
    return await promise
  } finally {
    inflightConnectRefresh.delete(key)
  }
}

export async function revokeOpenCodeConnectCredential(): Promise<void> {
  const credential = readOpenCodeConnectCredential()
  if (credential?.refresh) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      await fetch(`${credential.server}/auth/oauth/revoke`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': OPENCODE_USER_AGENT,
        },
        body: new URLSearchParams({
          token: credential.refresh,
          token_type_hint: 'refresh_token',
          client_id: OPENCODE_CLIENT_ID,
        }),
        signal: controller.signal,
      })
    } catch {
      // An unrevoked token still expires unused.
    } finally {
      clearTimeout(timer)
    }
  }
  clearOpenCodeConnectCredential()
}

export function openBrowser(url: string): void {
  const command =
    process.platform === 'darwin'
      ? { file: 'open', args: [url] }
      : process.platform === 'win32'
        ? { file: 'explorer.exe', args: [url] }
        : { file: 'xdg-open', args: [url] }
  try {
    const child = spawn(command.file, command.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', () => {
      // The URL is shown in the UI as a fallback.
    })
    child.unref()
  } catch {
    // The URL is shown in the UI as a fallback.
  }
}
