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
  isConnectCredentialExpiring,
  readOpenCodeConnectCredential,
  refreshOpenCodeConnectCredential,
} from './connect.js'
import {
  OPENCODE_CLIENT_ID,
  OPENCODE_CONSOLE_SERVER,
  OPENCODE_USER_AGENT,
} from './constants.js'
import { OpenCodeAuthError } from './errors.js'

export { OpenCodeAuthError } from './errors.js'

const EXPIRY_MARGIN_MS = 5 * 60 * 1000
const OAUTH_REQUEST_TIMEOUT_MS = 15_000

async function writeDbCredentialValue(id: string, value: StoredCredentialValue): Promise<void> {
  const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
  let db: any
  try {
    const sqlite = await import('node:sqlite')
    const DatabaseSync = (sqlite as any).DatabaseSync
    if (!DatabaseSync) return
    db = new DatabaseSync(dbPath)
    db.prepare('UPDATE credential SET value = ?, time_updated = ? WHERE id = ?').run(
      JSON.stringify(value),
      Date.now(),
      id,
    )
  } catch {
    // Refreshed token still works in-memory for this run even if the DB is read-only.
  } finally {
    try {
      db?.close?.()
    } catch {
      // ignore close errors
    }
  }
}

function normalizeConsoleServer(metadata: Record<string, any> | undefined): string {
  const raw = metadata?.server
  if (typeof raw !== 'string' || !raw.trim()) return OPENCODE_CONSOLE_SERVER
  let server = raw.trim().replace(/\/+$/, '')
  try {
    const url = new URL(server)
    if (url.hostname === 'console.opencode.ai') {
      return OPENCODE_CONSOLE_SERVER
    }
  } catch {
    return OPENCODE_CONSOLE_SERVER
  }
  if (server.endsWith('/console')) return server
  return server
}

const inflightRefresh = new Map<string, Promise<StoredCredentialValue>>()

async function refreshOpenCodeOAuth(
  row: StoredCredentialRow,
): Promise<StoredCredentialValue> {
  const value = row.value
  if (value.type !== 'oauth' || !value.refresh) return value
  // Another caller may have refreshed while we were waiting for the DB read.
  const latest = readOpenCodeDbCredential('opencode')
  if (latest && latest.id === row.id) {
    const latestValue = latest.value
    if (
      latestValue.type === 'oauth' &&
      (!latestValue.expires || latestValue.expires > Date.now() + EXPIRY_MARGIN_MS)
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
        'user-agent': OPENCODE_USER_AGENT,
      },
      body,
      signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      if (response.status === 400 && text.includes('invalid_grant')) {
        throw new OpenCodeAuthError(
          'OpenCode credentials are no longer valid. Run /connect to sign in again.',
        )
      }
      throw new OpenCodeAuthError(
        `Failed to refresh OpenCode credentials (HTTP ${response.status}). Run /connect if this persists.`,
      )
    }
    const json: any = await response.json()
    const access = json?.access_token
    if (typeof access !== 'string' || !access) {
      throw new OpenCodeAuthError('OpenCode token refresh response did not include an access token.')
    }
    const refresh =
      typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : value.refresh
    const expiresInSec = Number(json.expires_in)
    const expires =
      Number.isFinite(expiresInSec) && expiresInSec > 0
        ? Date.now() + expiresInSec * 1000
        : Date.now() + 3600 * 1000
    const next: StoredCredentialValue = {
      ...value,
      access,
      refresh,
      expires,
      metadata: {
        ...(value.metadata ?? {}),
        ...(json.org_id ? { orgID: json.org_id } : {}),
      },
    }
    await writeDbCredentialValue(row.id, next)
    return next
  })()

  inflightRefresh.set(row.id, promise)
  try {
    return await promise
  } finally {
    inflightRefresh.delete(row.id)
  }
}

function isCredentialExpiring(value: StoredCredentialValue): boolean {
  return Boolean(value.expires && value.expires > 0 && value.expires <= Date.now() + EXPIRY_MARGIN_MS)
}

export async function resolveOpenCodeCredential(params: {
  providerID: string
  provider?: OpenCodeProviderConfig
  baseURL?: string
}): Promise<{ token: string | undefined; source: string }> {
  const { providerID, provider, baseURL } = params

  for (const envName of getProviderEnvCandidates(providerID, provider)) {
    const envValue = process.env[envName]
    if (envValue && envValue.trim()) {
      return { token: envValue.trim(), source: `env:${envName}` }
    }
  }

  const configuredKey = getConfiguredProviderApiKey(provider)
  if (configuredKey) return { token: configuredKey, source: 'config' }

  const connected =
    providerID === 'opencode' ? readOpenCodeConnectCredential() : undefined
  if (connected) {
    let value = connected
    if (isConnectCredentialExpiring(value) && value.refresh) {
      try {
        value = await refreshOpenCodeConnectCredential(value)
      } catch (error) {
        if (isConnectCredentialExpiring(value)) throw error
        // Still-valid token: use it and retry refresh on the next request.
      }
    }
    return { token: value.access, source: 'vapecode:connect' }
  }

  const row = readOpenCodeDbCredential(providerID)
  if (row) {
    let value = row.value
    if (value.type === 'key' && value.key) {
      return { token: value.key, source: 'opencode.db:key' }
    }
    if (value.type === 'oauth' && value.access) {
      if (providerID === 'opencode' && value.refresh && isCredentialExpiring(value)) {
        try {
          value = await refreshOpenCodeOAuth(row)
        } catch (error) {
          if (isCredentialExpiring(value)) throw error
          // Still-valid token: use it and let the next refresh cycle retry.
        }
      }
      return { token: value.access, source: 'opencode.db:oauth' }
    }
  }

  const legacy = readOpenCodeLegacyCredential(providerID)
  if (legacy) {
    if (legacy.type === 'key' && legacy.key) {
      return { token: legacy.key, source: 'auth.json:key' }
    }
    if (legacy.type === 'oauth' && legacy.access) {
      return { token: legacy.access, source: 'auth.json:oauth' }
    }
  }

  if (providerID === 'opencode') {
    return { token: 'public', source: 'opencode:public' }
  }

  if (baseURL && isLocalOpenCodeUrl(baseURL)) {
    return { token: undefined, source: 'local' }
  }

  const envHint = getProviderEnvCandidates(providerID, provider)[0]
  throw new OpenCodeAuthError(
    `No credentials found for OpenCode provider "${providerID}". Configure it in OpenCode or set ${envHint}.`,
  )
}
