import {
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  getConfiguredProviderApiKey,
  getOpenCodeDataDir,
  getProviderEnvCandidates,
  isLocalOpenCodeUrl,
  readOpenCodeDbCredential,
  readOpenCodeLegacyCredential,
  type OpenCodeProviderConfig,
  type OpenCodeStoredCredentialRow as StoredCredentialRow,
  type OpenCodeStoredCredentialValue as StoredCredentialValue,
} from './config.js'
import {
  clearDeadOpenCodeCredentials,
  getOpenCodeConnectCredentialById,
  isConnectCredentialExpired,
  isConnectCredentialExpiring,
  readOpenCodeConnectCredential,
  refreshOpenCodeConnectCredential,
  removeOpenCodeConnectCredential,
  validateOpenCodeConnectServer,
} from './connect.js'
import {
  OPENCODE_CLIENT_ID,
  OPENCODE_CONSOLE_SERVER,
  resolveOpenCodeUserAgent,
} from './constants.js'
import { DatabaseSync } from '../../utils/sqlite.js'
import { OpenCodeAuthError } from './errors.js'
import { ensureFreebuffToken, readFreebuffAuthTokenSync } from '../freebuff/login.js'

export { OpenCodeAuthError } from './errors.js'

const OAUTH_REQUEST_TIMEOUT_MS = 15_000
const DB_BUSY_TIMEOUT_MS = 5000

const pendingDbCredentials = new Map<string, StoredCredentialValue>()
const pendingLegacyCredentials = new Map<string, StoredCredentialValue>()

async function openCredentialDb(): Promise<any> {
  const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`)
  } catch {
    // Older sqlite builds may ignore busy_timeout; the update still reports
    // changes/errors below.
  }
  return db
}

async function writeDbCredentialValue(id: string, value: StoredCredentialValue): Promise<void> {
  let db: any
  try {
    db = await openCredentialDb()
    const result = db
      .prepare('UPDATE credential SET value = ?, time_updated = ? WHERE id = ?')
      .run(JSON.stringify(value), Date.now(), id)
    if (result?.changes !== 1) {
      throw new Error(`credential row ${id} was not updated`)
    }
  } finally {
    try {
      db?.close?.()
    } catch {
      // ignore close errors
    }
  }
}

async function persistDbCredentialValue(
  id: string,
  value: StoredCredentialValue,
): Promise<void> {
  let lastError: any
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeDbCredentialValue(id, value)
      pendingDbCredentials.delete(id)
      return
    } catch (error) {
      lastError = error
    }
  }
  // Keep the rotated token usable in this process so it is never lost, but
  // surface the persistence failure to the caller.
  pendingDbCredentials.set(id, value)
  throw Object.assign(
    new OpenCodeAuthError(
      `Refreshed OpenCode credentials could not be saved to opencode.db: ${lastError?.message ?? String(lastError)}.`,
    ),
    { code: 'CREDENTIAL_PERSIST_FAILED' },
  )
}

function normalizeConsoleServer(metadata: Record<string, any> | undefined): string {
  const raw = metadata?.server
  if (typeof raw !== 'string' || !raw.trim()) return OPENCODE_CONSOLE_SERVER
  return validateOpenCodeConnectServer(raw.trim())
}

function writeLegacyOAuthValue(providerID: string, value: StoredCredentialValue): void {
  const path = join(getOpenCodeDataDir(), 'auth.json')
  let parsed: any = {}
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      if (raw && typeof raw === 'object') parsed = raw
    } catch {
      parsed = {}
    }
  }
  const key = parsed[providerID] !== undefined ? providerID : `${providerID}/`
  parsed[key] = {
    ...(parsed[key] && typeof parsed[key] === 'object' ? parsed[key] : {}),
    type: 'oauth',
    access: value.access,
    refresh: value.refresh,
    expires: value.expires,
    ...(value.metadata ? { metadata: value.metadata } : {}),
  }
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(
      temp,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    )
    writeFileSync(fd, JSON.stringify(parsed, null, 2))
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      rmSync(temp, { force: true })
    } catch {
      // ignore temp cleanup
    }
    throw error
  }
}

async function persistLegacyOAuthValue(
  providerID: string,
  value: StoredCredentialValue,
): Promise<void> {
  let lastError: any
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeLegacyOAuthValue(providerID, value)
      pendingLegacyCredentials.delete(providerID)
      return
    } catch (error) {
      lastError = error
    }
  }
  pendingLegacyCredentials.set(providerID, value)
  throw Object.assign(
    new OpenCodeAuthError(
      `Refreshed OpenCode credentials could not be saved to auth.json: ${lastError?.message ?? String(lastError)}.`,
    ),
    { code: 'CREDENTIAL_PERSIST_FAILED' },
  )
}

function readEffectiveDbCredential(providerID: string): StoredCredentialRow | undefined {
  const row = readOpenCodeDbCredential(providerID)
  if (!row) return undefined
  const pending = pendingDbCredentials.get(row.id)
  return pending ? { id: row.id, value: pending } : row
}

function readEffectiveLegacyCredential(providerID: string): StoredCredentialValue | undefined {
  const pending = pendingLegacyCredentials.get(providerID)
  if (pending) return pending
  return readOpenCodeLegacyCredential(providerID)
}

function oauthNeedsRefresh(value: StoredCredentialValue): boolean {
  if (value.type !== 'oauth' || !value.refresh) return false
  if (!Number.isFinite(value.expires) || Number(value.expires) <= 0) return true
  return Number(value.expires) <= Date.now() + 5 * 60 * 1000
}

function oauthIsExpired(value: StoredCredentialValue): boolean {
  if (!Number.isFinite(value.expires) || Number(value.expires) <= 0) return true
  return Number(value.expires) <= Date.now()
}

function isInvalidGrant(status: number, text: string, json?: any): boolean {
  if (status !== 400) return false
  return json?.error === 'invalid_grant' || text.includes('invalid_grant')
}

function buildRefreshedOAuth(
  value: StoredCredentialValue,
  json: any,
): StoredCredentialValue {
  const access = json?.access_token
  if (typeof access !== 'string' || !access) {
    throw new OpenCodeAuthError('OpenCode token refresh response did not include an access token.')
  }
  const refresh =
    typeof json.refresh_token === 'string' && json.refresh_token
      ? json.refresh_token
      : value.refresh
  const expiresInSec = Number(json.expires_in)
  const expires =
    Number.isFinite(expiresInSec) && expiresInSec > 0
      ? Date.now() + expiresInSec * 1000
      : Date.now() + 3600 * 1000
  return {
    ...value,
    access,
    refresh,
    expires,
    metadata: {
      ...(value.metadata ?? {}),
      ...(json.org_id ? { orgID: json.org_id } : {}),
    },
  }
}

const inflightRefresh = new Map<string, Promise<StoredCredentialValue>>()

async function refreshOpenCodeOAuth(
  row: StoredCredentialRow,
): Promise<StoredCredentialValue> {
  const value = row.value
  if (value.type !== 'oauth' || !value.refresh) return value
  // Another caller may have refreshed while we were waiting for the DB read.
  const latestRow = readEffectiveDbCredential('opencode')
  if (latestRow && latestRow.id === row.id) {
    const latestValue = latestRow.value
    if (
      latestValue.type === 'oauth' &&
      latestValue.access &&
      !oauthIsExpired(latestValue) &&
      latestValue.refresh !== value.refresh
    ) {
      return latestValue
    }
  }

  const existing = inflightRefresh.get(row.id)
  if (existing) return existing

  const promise = (async () => {
    const server = normalizeConsoleServer(value.metadata)
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: value.refresh ?? '',
      client_id: OPENCODE_CLIENT_ID,
    })
    const response = await fetch(`${server}/auth/device/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': resolveOpenCodeUserAgent(),
      },
      body,
      signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let json: any
      try {
        json = text ? JSON.parse(text) : undefined
      } catch {
        json = undefined
      }
      if (isInvalidGrant(response.status, text, json)) {
        await clearDeadOpenCodeCredentials({
          access: value.access,
          refresh: value.refresh,
        })
        throw new OpenCodeAuthError(
          'OpenCode credentials are no longer valid. Run /connect to sign in again.',
        )
      }
      throw new OpenCodeAuthError(
        `Failed to refresh OpenCode credentials (HTTP ${response.status}). Run /connect if this persists.`,
      )
    }
    const json: any = await response.json()
    const next = buildRefreshedOAuth(value, json)
    await persistDbCredentialValue(row.id, next)
    return next
  })()

  inflightRefresh.set(row.id, promise)
  try {
    return await promise
  } finally {
    inflightRefresh.delete(row.id)
  }
}

async function refreshLegacyOpenCodeOAuth(
  providerID: string,
  value: StoredCredentialValue,
): Promise<StoredCredentialValue> {
  if (value.type !== 'oauth' || !value.refresh) return value
  const key = `legacy:${providerID}:${value.refresh}`
  const existing = inflightRefresh.get(key)
  if (existing) return existing
  const promise = (async () => {
    const server = normalizeConsoleServer(value.metadata)
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: value.refresh ?? '',
      client_id: OPENCODE_CLIENT_ID,
    })
    const response = await fetch(`${server}/auth/device/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': resolveOpenCodeUserAgent(),
      },
      body,
      signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let json: any
      try {
        json = text ? JSON.parse(text) : undefined
      } catch {
        json = undefined
      }
      if (isInvalidGrant(response.status, text, json)) {
        await clearDeadOpenCodeCredentials(
          {
            access: value.access,
            refresh: value.refresh,
          },
          providerID,
        )
        throw new OpenCodeAuthError(
          'OpenCode credentials are no longer valid. Run /connect to sign in again.',
        )
      }
      throw new OpenCodeAuthError(
        `Failed to refresh OpenCode credentials (HTTP ${response.status}). Run /connect if this persists.`,
      )
    }
    const json: any = await response.json()
    const next = buildRefreshedOAuth(value, json)
    await persistLegacyOAuthValue(providerID, next)
    return next
  })()
  inflightRefresh.set(key, promise)
  try {
    return await promise
  } finally {
    inflightRefresh.delete(key)
  }
}

async function removeDeadDbCredential(providerID: string, rowID?: string): Promise<void> {
  try {
    const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
    if (!existsSync(dbPath)) return
    const db = await openCredentialDb()
    try {
      if (rowID) {
        db.prepare('DELETE FROM credential WHERE id = ?').run(rowID)
      } else {
        db.prepare('DELETE FROM credential WHERE integration_id = ?').run(providerID)
      }
    } finally {
      try {
        db.close?.()
      } catch {
        // ignore
      }
    }
  } catch {
    // Best effort cleanup of expired DB credentials.
  }
}

async function removeDeadLegacyCredential(providerID: string): Promise<void> {
  pendingLegacyCredentials.delete(providerID)
  try {
    const path = join(getOpenCodeDataDir(), 'auth.json')
    if (!existsSync(path)) return
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return
    let changed = false
    if (parsed[providerID] !== undefined) {
      delete parsed[providerID]
      changed = true
    }
    if (parsed[`${providerID}/`] !== undefined) {
      delete parsed[`${providerID}/`]
      changed = true
    }
    if (!changed) return
    writeFileSync(path, JSON.stringify(parsed, null, 2), { mode: 0o600 })
  } catch {
    // Best effort cleanup of expired legacy credentials.
  }
}

export async function resolveOpenCodeCredential(params: {
  providerID: string
  provider?: OpenCodeProviderConfig
  baseURL?: string
  /** Exact bucket to resolve (rotation loop). When set, buckets are the
   *  only credential source considered after env/untrusted guards. */
  bucketID?: string
}): Promise<{ token: string | undefined; source: string; bucketID?: string }> {
  const { providerID, provider, baseURL, bucketID } = params
  // OpenHop is strictly anonymous (`public` key only); never read or attach
  // user credentials or /connect tokens to it.
  if (providerID === 'openhop') {
    return { token: 'public', source: 'opencode:public' }
  }
  const untrustedEndpoint = provider?.untrusted === true && provider?.untrustedEndpoint === true
  if (untrustedEndpoint) {
    if (baseURL && isLocalOpenCodeUrl(baseURL)) return { token: undefined, source: 'local' }
    throw new OpenCodeAuthError(
      `Refusing to use credentials with an untrusted endpoint configured for provider "${providerID}".`,
    )
  }

  for (const envName of getProviderEnvCandidates(providerID, provider)) {
    const envValue = process.env[envName]
    if (envValue && envValue.trim()) {
      return { token: envValue.trim(), source: `env:${envName}` }
    }
  }

  // Bucket rotation: resolve one exact stored bucket (after env wins,
  // and after the untrusted-endpoint guard above). API-key buckets
  // return their key; OAuth buckets refresh that account individually
  // (invalid_grant surfaces as a failure the rotation loop can catch
  // and mark auth-error, continuing to the next bucket).
  if (bucketID) {
    const { getBucketById, updateBucketOAuthCredential } = await import('./buckets.js')
    const bucket = getBucketById(providerID, bucketID)
    if (!bucket) {
      throw new OpenCodeAuthError(
        `Provider bucket ${bucketID} was not found for "${providerID}". Run /connect ${providerID} to manage buckets.`,
      )
    }
    if (bucket.kind === 'api-key' && bucket.apiKey) {
      return { token: bucket.apiKey, source: 'bucket', bucketID: bucket.id }
    }
    if (bucket.kind === 'oauth' && bucket.oauth) {
      let value = bucket.oauth
      const expired = isConnectCredentialExpired(value)
      if (!expired && !value.refresh) {
        return { token: value.access, source: 'bucket', bucketID: bucket.id }
      }
      if (value.refresh && (expired || isConnectCredentialExpiring(value))) {
        value = await refreshOpenCodeConnectCredential(value)
        updateBucketOAuthCredential(providerID, bucket.id, value)
        return { token: value.access, source: 'bucket', bucketID: bucket.id }
      }
      if (expired) {
        throw new OpenCodeAuthError(
          'OpenCode session expired for this bucket. Run /connect to sign in again.',
        )
      }
      return { token: value.access, source: 'bucket', bucketID: bucket.id }
    }
    // Legacy migrated oauth buckets whose connect-store entry is the
    // source of truth: fall through to the opencode walk below by id.
    if (providerID === 'opencode') {
      const credential = getOpenCodeConnectCredentialById(bucketID)
      if (credential) {
        let value = credential
        const expired = isConnectCredentialExpired(value)
        if (value.refresh && (expired || isConnectCredentialExpiring(value))) {
          value = await refreshOpenCodeConnectCredential(value)
        }
        return { token: value.access, source: 'bucket', bucketID: bucket.id }
      }
    }
    throw new OpenCodeAuthError(
      `Provider bucket ${bucketID} has no usable credential. Run /connect ${providerID} to manage buckets.`,
    )
  }

  const configuredKey = getConfiguredProviderApiKey(provider)
  if (configuredKey) return { token: configuredKey, source: 'config' }

  if (providerID === 'opencode') {
    // Walk active-first: expired accounts without a refresh token are
    // removed one by one until a usable account remains; only an empty
    // store falls through to the DB/legacy sources below. Resolver order
    // and source strings are unchanged. A successor whose refresh fails
    // while expired is never returned with its dead token.
    for (;;) {
      const candidate = readOpenCodeConnectCredential()
      if (!candidate) break
      const expired = isConnectCredentialExpired(candidate)
      if (expired && !candidate.refresh) {
        if (candidate.id) removeOpenCodeConnectCredential(candidate.id)
        else break
        continue
      }
      let value = candidate
      if (value.refresh && (expired || isConnectCredentialExpiring(value))) {
        try {
          value = await refreshOpenCodeConnectCredential(value)
        } catch (error) {
          if (expired) throw error
          // Still-valid token: use it and retry refresh on the next request.
        }
      }
      return { token: value.access, source: 'vapecode:connect' }
    }
  }

  if (providerID === 'freebuff') {
    const token = readFreebuffAuthTokenSync()
    if (token) return { token, source: 'freebuff:auth' }
    // No stored token: auto-login (temp.tf browser sign-in) instead of
    // failing. `ensureFreebuffToken` throws the manual remedy when
    // auto-login is disabled (env/test), after a recent failure cooldown,
    // or when the browser login itself fails.
    try {
      const fresh = await ensureFreebuffToken()
      return { token: fresh, source: 'freebuff:auth' }
    } catch (error: any) {
      throw new OpenCodeAuthError(error?.message ?? String(error))
    }
  }

  const row = readEffectiveDbCredential(providerID)
  if (row) {
    let value = row.value
    if (value.type === 'key' && value.key) {
      return { token: value.key, source: 'opencode.db:key' }
    }
    if (value.type === 'oauth' && value.access) {
      const expired = oauthIsExpired(value)
      if (expired && !value.refresh) {
        pendingDbCredentials.delete(row.id)
        await removeDeadDbCredential(providerID, row.id)
      } else {
        if (providerID === 'opencode' && value.refresh && oauthNeedsRefresh(value)) {
          try {
            value = await refreshOpenCodeOAuth(row)
          } catch (error) {
            if (expired) throw error
            // Still-valid token: use it and let the next refresh cycle retry.
          }
        }
        return { token: value.access, source: 'opencode.db:oauth' }
      }
    }
  }

  const legacy = readEffectiveLegacyCredential(providerID)
  if (legacy) {
    if (legacy.type === 'key' && legacy.key) {
      return { token: legacy.key, source: 'auth.json:key' }
    }
    if (legacy.type === 'oauth' && legacy.access) {
      const expired = oauthIsExpired(legacy)
      if (expired && !legacy.refresh) {
        await removeDeadLegacyCredential(providerID)
      } else {
        let value = legacy
        if (value.refresh && oauthNeedsRefresh(value)) {
          try {
            value = await refreshLegacyOpenCodeOAuth(providerID, value)
          } catch (error) {
            if (expired) throw error
          }
        }
        return { token: value.access, source: 'auth.json:oauth' }
      }
    }
  }

  if (providerID !== 'opencode' && baseURL && isLocalOpenCodeUrl(baseURL)) {
    return { token: undefined, source: 'local' }
  }

  if (providerID === 'opencode') {
    throw new OpenCodeAuthError(
      'OpenCode requires /connect to sign in (or set OPENCODE_API_KEY). Use openhop/<model> for free models without signing in.',
    )
  }

  const envHint = getProviderEnvCandidates(providerID, provider)[0]
  throw new OpenCodeAuthError(
    `No credentials found for OpenCode provider "${providerID}". Configure it in OpenCode or set ${envHint}.`,
  )
}
