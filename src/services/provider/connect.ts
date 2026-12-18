import { spawn } from 'node:child_process'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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
import { clearOpenCodePlanCache } from './plan.js'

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
  canOpenBrowser?: boolean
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
const REFRESH_LOCK_STALE_MS = 30_000
const REFRESH_LOCK_TIMEOUT_MS = 15_000
const REFRESH_LOCK_POLL_MS = 50
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 60_000
const MAX_DEVICE_EXPIRY_MS = 30 * 60 * 1000

const pendingConnectCredentials = new Map<string, OpenCodeConnectCredential>()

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
  const pending = pendingConnectCredentials.get(path)
  if (pending) return pending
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
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  let fd: number | undefined
  try {
    fd = openTempFileSync(temp)
    writeFileSync(fd, JSON.stringify(credential, null, 2))
    closeFdSync(fd)
    fd = undefined
    renameSync(temp, path)
  } catch (error) {
    if (fd !== undefined) closeFdSync(fd)
    try {
      rmSync(temp, { force: true })
    } catch {
      // Best-effort cleanup of the temporary secret file.
    }
    pendingConnectCredentials.set(path, credential)
    clearOpenCodePlanCache()
    throw error
  }
  pendingConnectCredentials.delete(path)
  clearOpenCodePlanCache()
}

function openTempFileSync(path: string): number {
  // Use O_CREAT|O_EXCL|O_WRONLY with 0600 so the secret is never readable by
  // other users between creation and chmod.
  return openSync(
    path,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    0o600,
  )
}

function closeFdSync(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // ignore
  }
}

export function clearOpenCodeConnectCredential(): void {
  pendingConnectCredentials.delete(connectFilePath())
  clearOpenCodePlanCache()
  try {
    rmSync(connectFilePath(), { force: true })
  } catch {
    // A missing or locked file is equivalent to disconnected for this run.
  }
  try {
    rmSync(`${connectFilePath()}.lock`, { force: true })
  } catch {
    // Best-effort lock cleanup.
  }
}

export interface CredentialCleanupResult {
  connectFile: { removed: boolean; error?: string }
  database: { removed: number; error?: string }
  legacyAuthJson: { removed: boolean; error?: string }
}

async function openCredentialDb(): Promise<any> {
  const sqlite = await import('node:sqlite')
  const DatabaseSync = (sqlite as any).DatabaseSync
  if (!DatabaseSync) throw new Error('node:sqlite DatabaseSync is unavailable')
  const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
  } catch {
    // Older sqlite builds may not expose busy_timeout via exec; retry below.
  }
  return db
}

function rowMatchesTokens(value: any, tokens: { access?: string; refresh?: string }): boolean {
  if (!tokens.access && !tokens.refresh) return true
  const access = typeof value?.access === 'string' ? value.access : undefined
  const refresh = typeof value?.refresh === 'string' ? value.refresh : undefined
  const key = typeof value?.key === 'string' ? value.key : undefined
  if (tokens.access && (access === tokens.access || key === tokens.access)) return true
  if (tokens.refresh && refresh === tokens.refresh) return true
  return false
}

async function removeDbCredentialRows(
  providerID: string,
  tokens?: { access?: string; refresh?: string },
): Promise<{ removed: number; error?: string }> {
  const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
  if (!existsSync(dbPath)) return { removed: 0 }
  let db: any
  try {
    db = await openCredentialDb()
    const rows = db
      .prepare('SELECT id, value FROM credential WHERE integration_id = ?')
      .all(providerID)
    let removed = 0
    for (const row of rows ?? []) {
      let parsed: any
      try {
        parsed = JSON.parse(row.value)
      } catch {
        parsed = undefined
      }
      if (!rowMatchesTokens(parsed, tokens ?? {})) continue
      const result = db.prepare('DELETE FROM credential WHERE id = ?').run(row.id)
      if (result?.changes !== 1) {
        throw new Error(`credential row ${row.id} was not removed`)
      }
      removed += 1
    }
    const remaining = db
      .prepare('SELECT COUNT(*) AS count FROM credential WHERE integration_id = ?')
      .get(providerID)
    const remainingCount = Number(remaining?.count ?? 0)
    if (!tokens && remainingCount > 0) {
      throw new Error(`${remainingCount} credential row(s) still present after deletion`)
    }
    return { removed }
  } catch (error: any) {
    return { removed: 0, error: error?.message ?? String(error) }
  } finally {
    try {
      db?.close?.()
    } catch {
      // ignore close errors
    }
  }
}

function removeLegacyCredentialEntry(
  providerID: string,
  tokens?: { access?: string; refresh?: string },
): { removed: boolean; error?: string } {
  const path = join(getOpenCodeDataDir(), 'auth.json')
  if (!existsSync(path)) return { removed: false }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { removed: false }
    let removed = false
    for (const key of [providerID, `${providerID}/`]) {
      const entry = parsed[key]
      if (!entry || typeof entry !== 'object') continue
      const entryTokens = {
        access: typeof entry.access === 'string' ? entry.access : undefined,
        refresh: typeof entry.refresh === 'string' ? entry.refresh : undefined,
      }
      const matches =
        !tokens ||
        (!tokens.access && !tokens.refresh) ||
        (tokens.access && (entryTokens.access === tokens.access || entry.key === tokens.access)) ||
        (tokens.refresh && entryTokens.refresh === tokens.refresh)
      if (!matches) continue
      delete parsed[key]
      removed = true
    }
    if (!removed) return { removed: false }
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`
    let fd: number | undefined
    try {
      fd = openTempFileSync(temp)
      writeFileSync(fd, JSON.stringify(parsed, null, 2))
      closeFdSync(fd)
      fd = undefined
      renameSync(temp, path)
    } catch (error) {
      if (fd !== undefined) closeFdSync(fd)
      try {
        rmSync(temp, { force: true })
      } catch {
        // ignore temp cleanup
      }
      throw error
    }
    verifyFileRemovedEntry(path, providerID)
    return { removed: true }
  } catch (error: any) {
    return { removed: false, error: error?.message ?? String(error) }
  }
}

function verifyFileRemovedEntry(path: string, providerID: string): void {
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (parsed && (parsed[providerID] !== undefined || parsed[`${providerID}/`] !== undefined)) {
    throw new Error('legacy auth entry is still present after write')
  }
}

export async function clearDeadOpenCodeCredentials(
  tokens?: {
    access?: string
    refresh?: string
  },
  providerID = 'opencode',
): Promise<void> {
  const credential = readOpenCodeConnectCredential()
  if (credential && providerID === 'opencode') {
    const matches =
      !tokens ||
      (!tokens.access && !tokens.refresh) ||
      (tokens.access && credential.access === tokens.access) ||
      (tokens.refresh && credential.refresh === tokens.refresh)
    if (matches) clearOpenCodeConnectCredential()
  }
  await removeDbCredentialRows(providerID, tokens).catch(() => undefined)
  try {
    removeLegacyCredentialEntry(providerID, tokens)
  } catch {
    // Best-effort for dead legacy entries.
  }
  clearOpenCodePlanCache()
}

export async function clearAllOpenCodeStoredCredentials(): Promise<CredentialCleanupResult> {
  const filePath = connectFilePath()
  let fileResult: CredentialCleanupResult['connectFile']
  try {
    clearOpenCodeConnectCredential()
    if (existsSync(filePath)) {
      fileResult = { removed: false, error: 'connect credential file still exists' }
    } else {
      fileResult = { removed: true }
    }
  } catch (error: any) {
    fileResult = { removed: false, error: error?.message ?? String(error) }
  }
  const database = await removeDbCredentialRows('opencode')
  const legacy = removeLegacyCredentialEntry('opencode')
  clearOpenCodePlanCache()
  return { connectFile: fileResult, database, legacyAuthJson: legacy }
}

export function validateOpenCodeConnectServer(value: string | undefined): string {
  return validateStoredServer(value)
}

export function isConnectCredentialExpiring(
  credential: OpenCodeConnectCredential,
): boolean {
  if (!Number.isFinite(credential.expires) || credential.expires <= 0) {
    // Missing/non-positive expiry must not be treated as never-expiring.
    return true
  }
  return credential.expires <= Date.now() + EXPIRY_MARGIN_MS
}

export function isConnectCredentialExpired(credential: OpenCodeConnectCredential): boolean {
  if (!Number.isFinite(credential.expires) || credential.expires <= 0) {
    return true
  }
  return credential.expires <= Date.now()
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

function isLoopbackHostname(hostname: string): boolean {
  const host =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname
  const normalized = host.toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1'
  )
}

function isAllowedServerUrl(url: URL): boolean {
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:') return isLoopbackHostname(url.hostname)
  return false
}

function normalizeServer(value: string | undefined): string {
  const raw = value?.trim() || OPENCODE_CONSOLE_SERVER
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OpenCodeAuthError(`Invalid OpenCode Console URL: ${raw}`)
  }
  if (!isAllowedServerUrl(url)) {
    throw new OpenCodeAuthError(
      'OpenCode Console URL must use HTTPS (HTTP is only allowed for loopback hosts).',
    )
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

function validateStoredServer(value: string | undefined): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new OpenCodeAuthError('Stored OpenCode Console URL is missing.')
  }
  return normalizeServer(value)
}

function isSafeVerificationUrl(raw: string, server: string): boolean {
  try {
    const serverUrl = new URL(server)
    const url = new URL(raw, `${server}/`)
    if (url.username || url.password) return false
    if (url.origin !== serverUrl.origin) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && isAllowedServerUrl(serverUrl)
  } catch {
    return false
  }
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
  const intervalMs = clampPollIntervalMs(
    Number.isFinite(interval) && interval > 0 ? interval * 1000 : 5000,
  )
  const expiresMs =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? Math.min(expiresIn * 1000, MAX_DEVICE_EXPIRY_MS)
      : 10 * 60 * 1000
  const verificationUrl = new URL(
    body.verification_uri_complete,
    `${server}/`,
  ).href
  return {
    target,
    server,
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUrl,
    canOpenBrowser: isSafeVerificationUrl(verificationUrl, server),
    intervalMs,
    expiresAt: Date.now() + expiresMs,
  }
}

function clampPollIntervalMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 5000
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(ms)))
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
  const server = validateStoredServer(session.server)
  const { user, orgs } = await fetchAccount(server, access, options)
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
    server,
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
  let intervalMs = clampPollIntervalMs(session.intervalMs)
  let transientFailures = 0
  const server = validateStoredServer(session.server)
  while (Date.now() < session.expiresAt) {
    const remaining = session.expiresAt - Date.now()
    if (remaining <= 0) break
    await sleep(Math.min(intervalMs, remaining), options.signal)
    if (Date.now() >= session.expiresAt) break
    let response: Response
    let body: any
    try {
      response = await fetch(`${server}/auth/device/token`, {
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
      body = await readJson(response)
    } catch (error: any) {
      options.signal?.throwIfAborted()
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      // Transient network failure: back off and retry until the device code
      // expires instead of aborting the whole sign-in.
      transientFailures += 1
      if (transientFailures > 6) {
        throw new OpenCodeAuthError(
          `OpenCode sign-in request failed: ${error?.message ?? String(error)}`,
        )
      }
      const backoff = Math.min(1000 * 2 ** (transientFailures - 1), intervalMs * 4)
      const remainingAfter = session.expiresAt - Date.now()
      if (remainingAfter > 0) {
        await sleep(Math.min(backoff, remainingAfter), options.signal)
      }
      continue
    }
    transientFailures = 0
    options.signal?.throwIfAborted()
    if (response.ok && typeof body?.access_token === 'string') {
      return completeToken(session, body, options)
    }
    if (body?.error === 'authorization_pending') continue
    if (body?.error === 'slow_down') {
      intervalMs = clampPollIntervalMs(intervalMs + 5000)
      options.onSlowDown?.(intervalMs)
      continue
    }
    if (response.status >= 500) {
      transientFailures += 1
      if (transientFailures <= 6) continue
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

function readConnectCredentialFromDisk(): OpenCodeConnectCredential | undefined {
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

function refreshLockPath(): string {
  return `${connectFilePath()}.lock`
}

async function acquireRefreshLock(
  signal?: AbortSignal,
): Promise<() => void> {
  ensureDataDir()
  const lockPath = refreshLockPath()
  const deadline = Date.now() + REFRESH_LOCK_TIMEOUT_MS
  while (true) {
    signal?.throwIfAborted()
    try {
      const fd = openSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      )
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      } finally {
        closeFdSync(fd)
      }
      return () => {
        try {
          rmSync(lockPath, { force: true })
        } catch {
          // Best-effort unlock.
        }
      }
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > REFRESH_LOCK_STALE_MS) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        // Lock disappeared between attempts; retry immediately.
        continue
      }
      if (Date.now() >= deadline) {
        throw new OpenCodeAuthError(
          'Timed out waiting for another OpenCode token refresh. Try again.',
        )
      }
      await sleep(REFRESH_LOCK_POLL_MS, signal)
    }
  }
}

function persistRefreshedCredential(next: OpenCodeConnectCredential): void {
  let lastError: any
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeOpenCodeConnectCredential(next)
      clearOpenCodePlanCache()
      return
    } catch (error) {
      lastError = error
    }
  }
  throw Object.assign(
    new OpenCodeAuthError(
      `Refreshed OpenCode credentials could not be saved: ${lastError?.message ?? String(lastError)}. Run /connect or fix permissions for the data directory.`,
    ),
    { code: 'CREDENTIAL_PERSIST_FAILED' },
  )
}

export async function refreshOpenCodeConnectCredential(
  credential: OpenCodeConnectCredential,
  options: OpenCodeConnectRequestOptions = {},
): Promise<OpenCodeConnectCredential> {
  const server = validateStoredServer(credential.server)
  if (!credential.refresh) return credential
  const key = `${server}\n${credential.refresh}`
  const existing = inflightConnectRefresh.get(key)
  if (existing) return existing
  const promise = (async () => {
    const release = await acquireRefreshLock(options.signal)
    try {
      // Re-read under the cross-process lock: another process may have already
      // rotated the single-use refresh token. In-memory pending credentials
      // (from a prior persistence failure) take priority over the stale disk
      // copy.
      const latest = readOpenCodeConnectCredential()
      let base = credential
      if (latest) {
        if (
          !isConnectCredentialExpiring(latest) &&
          latest.refresh !== credential.refresh
        ) {
          return latest
        }
        base = latest
      }
      if (!base.refresh) {
        if (!isConnectCredentialExpiring(base)) return base
        throw new OpenCodeAuthError(
          'OpenCode session expired. Run /connect to sign in again.',
        )
      }
      const baseServer = validateStoredServer(base.server)
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: base.refresh,
        client_id: OPENCODE_CLIENT_ID,
      })
      const response = await fetch(`${baseServer}/auth/device/token`, {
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
          await clearDeadOpenCodeCredentials({
            access: base.access,
            refresh: base.refresh,
          })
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
        ...base,
        server: baseServer,
        access: json.access_token,
        refresh:
          typeof json.refresh_token === 'string' && json.refresh_token
            ? json.refresh_token
            : base.refresh,
        expires:
          Number.isFinite(expiresIn) && expiresIn > 0
            ? Date.now() + expiresIn * 1000
            : Date.now() + 3600 * 1000,
        ...(typeof json.org_id === 'string'
          ? {
              orgID: json.org_id,
              orgName:
                base.orgID === json.org_id && base.orgName
                  ? base.orgName
                  : json.org_id,
            }
          : {}),
      }
      options.signal?.throwIfAborted()
      persistRefreshedCredential(next)
      return next
    } finally {
      release()
    }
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
  if (credential?.refresh || credential?.access) {
    let server: string | undefined
    try {
      server = validateStoredServer(credential.server)
    } catch {
      server = undefined
    }
    if (server) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      try {
        const tokens: Array<[string, string]> = []
        if (credential.refresh) tokens.push([credential.refresh, 'refresh_token'])
        if (credential.access) tokens.push([credential.access, 'access_token'])
        for (const [token, hint] of tokens) {
          await fetch(`${server}/auth/oauth/revoke`, {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded',
              'user-agent': OPENCODE_USER_AGENT,
            },
            body: new URLSearchParams({
              token,
              token_type_hint: hint,
              client_id: OPENCODE_CLIENT_ID,
            }),
            signal: controller.signal,
          }).catch(() => undefined)
        }
      } finally {
        clearTimeout(timer)
      }
    }
  }
  clearOpenCodeConnectCredential()
  clearOpenCodePlanCache()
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
