import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OpenCodeProviderConfig } from './config.js'
import { getOpenCodeDataDir } from './config.js'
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

interface StoredCredentialValue {
  type: 'key' | 'oauth' | 'external' | 'api' | 'wellknown'
  key?: string
  token?: string
  access?: string
  refresh?: string
  expires?: number
  methodID?: string
  metadata?: Record<string, any>
}

interface StoredCredentialRow {
  id: string
  value: StoredCredentialValue
}

const PROVIDER_ENV_VARS: Record<string, string[]> = {
  opencode: ['OPENCODE_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  groq: ['GROQ_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  xai: ['XAI_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  fireworks: ['FIREWORKS_API_KEY'],
  perplexity: ['PERPLEXITY_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'],
  deepinfra: ['DEEPINFRA_API_KEY'],
  google: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  groq_ai: ['GROQ_API_KEY'],
}

function providerEnvCandidates(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
): string[] {
  const candidates: string[] = []
  if (Array.isArray(provider?.env)) {
    for (const name of provider.env) {
      if (typeof name === 'string' && name.trim()) candidates.push(name.trim())
    }
  }
  for (const name of PROVIDER_ENV_VARS[providerID] ?? []) {
    if (!candidates.includes(name)) candidates.push(name)
  }
  const derived = `${providerID.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
  if (!candidates.includes(derived)) candidates.push(derived)
  return candidates
}

function getConfiguredApiKey(provider: OpenCodeProviderConfig | undefined): string | undefined {
  const settings = {
    ...(provider?.options ?? {}),
    ...(provider?.settings ?? {}),
  }
  const candidates = [settings.apiKey, settings.api_key, provider?.options?.apiKey]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function readLegacyAuthJson(): Record<string, any> | undefined {
  const path = join(getOpenCodeDataDir(), 'auth.json')
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function getLegacyEntry(providerID: string): StoredCredentialValue | undefined {
  const auth = readLegacyAuthJson()
  if (!auth) return undefined
  const entry = auth[providerID] ?? auth[`${providerID}/`]
  if (!entry || typeof entry !== 'object') return undefined
  if (entry.type === 'api') {
    return typeof entry.key === 'string' ? { type: 'key', key: entry.key, metadata: entry.metadata } : undefined
  }
  if (entry.type === 'wellknown') {
    const token = entry.key ?? entry.token
    return typeof token === 'string' ? { type: 'key', key: token, metadata: entry.metadata } : undefined
  }
  if (entry.type === 'oauth') {
    if (typeof entry.access !== 'string') return undefined
    return {
      type: 'oauth',
      access: entry.access,
      refresh: typeof entry.refresh === 'string' ? entry.refresh : undefined,
      expires: typeof entry.expires === 'number' ? entry.expires : 0,
      methodID: entry.methodID,
      metadata: {
        ...(entry.metadata ?? {}),
        ...(entry.accountId ? { accountID: entry.accountId } : {}),
        ...(entry.enterpriseUrl ? { server: entry.enterpriseUrl } : {}),
      },
    }
  }
  return undefined
}

function parseStoredValue(raw: unknown): StoredCredentialValue | undefined {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!value || typeof value !== 'object' || typeof (value as any).type !== 'string') {
      return undefined
    }
    return value as StoredCredentialValue
  } catch {
    return undefined
  }
}

async function readDbCredential(providerID: string): Promise<StoredCredentialRow | undefined> {
  const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
  if (!existsSync(dbPath)) return undefined
  let db: any
  try {
    const sqlite = await import('node:sqlite')
    const DatabaseSync = (sqlite as any).DatabaseSync
    if (!DatabaseSync) return undefined
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare(
        'SELECT id, value FROM credential WHERE integration_id = ? AND active = 1 ORDER BY time_created DESC, id DESC LIMIT 1',
      )
      .get(providerID)
    if (!row || typeof row.id !== 'string') return undefined
    const value = parseStoredValue(row.value)
    if (!value) return undefined
    return { id: row.id, value }
  } catch {
    return undefined
  } finally {
    try {
      db?.close?.()
    } catch {
      // ignore close errors
    }
  }
}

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
  const latest = await readDbCredential('opencode')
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

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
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

  for (const envName of providerEnvCandidates(providerID, provider)) {
    const envValue = process.env[envName]
    if (envValue && envValue.trim()) {
      return { token: envValue.trim(), source: `env:${envName}` }
    }
  }

  const configuredKey = getConfiguredApiKey(provider)
  if (configuredKey) return { token: configuredKey, source: 'config' }

  const connected = readOpenCodeConnectCredential()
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

  const row = await readDbCredential(providerID)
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

  const legacy = getLegacyEntry(providerID)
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

  if (baseURL && isLocalUrl(baseURL)) {
    return { token: undefined, source: 'local' }
  }

  const envHint = providerEnvCandidates(providerID, provider)[0]
  throw new OpenCodeAuthError(
    `No credentials found for OpenCode provider "${providerID}". Configure it in OpenCode or set ${envHint}.`,
  )
}
