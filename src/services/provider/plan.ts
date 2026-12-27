import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  isConnectCredentialExpired,
  isConnectCredentialExpiring,
  readOpenCodeConnectCredential,
  refreshOpenCodeConnectCredential,
  type OpenCodeConnectCredential,
} from './connect.js'

export type OpenCodePlanStatus = 'paid' | 'free' | 'unknown'

interface OpenCodePlanCacheEntry {
  version: 1
  server: string
  accountID?: string
  orgID?: string
  /** Store entry id the entry was probed for (v2 stores). */
  credentialID?: string
  accessHash: string
  status: 'paid' | 'free'
  checkedAt: number
  expiresAt: number
}

const DEFAULT_PLAN_TIMEOUT_MS = 3000
const DEFAULT_PLAN_TTL_MS = 300000

const inflightPlanProbes = new Map<string, Promise<OpenCodePlanStatus>>()

function planDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR) return resolve(process.env.OPENCODE_DATA_DIR)
  const xdg = process.env.XDG_DATA_HOME
  return join(xdg ? resolve(xdg) : join(homedir(), '.local', 'share'), 'opencode')
}

function planCachePath(): string {
  return join(planDataDir(), 'cache', 'opencode-plan.json')
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number(raw.trim())
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function planTimeoutMs(): number {
  return Math.max(1, positiveIntEnv('VAPECODE_OPENCODE_PLAN_TIMEOUT_MS', DEFAULT_PLAN_TIMEOUT_MS))
}

function planTtlMs(): number {
  return Math.max(1, positiveIntEnv('VAPECODE_OPENCODE_PLAN_TTL_MS', DEFAULT_PLAN_TTL_MS))
}

function hashAccess(access: string): string {
  return createHash('sha256').update(access).digest('hex')
}

function normalizeOptionalId(value: any): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function isOpenCodeAuthBypassed(): boolean {
  const raw = process.env.VAPECODE_SKIP_AUTH
  if (raw === undefined) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

function envPlanOverride(): OpenCodePlanStatus | undefined {
  const raw = process.env.VAPECODE_OPENCODE_PLAN
  if (!raw) return undefined
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === 'paid' ||
    normalized === '1' ||
    normalized === 'true' ||
    normalized === 'yes'
  ) {
    return 'paid'
  }
  if (
    normalized === 'free' ||
    normalized === '0' ||
    normalized === 'false' ||
    normalized === 'no'
  ) {
    return 'free'
  }
  return undefined
}

function readValidCacheEntry(
  credential: OpenCodeConnectCredential,
): OpenCodePlanCacheEntry | undefined {
  try {
    const path = planCachePath()
    if (!existsSync(path)) return undefined
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return undefined
    if (parsed.version !== 1) return undefined
    if (parsed.status !== 'paid' && parsed.status !== 'free') return undefined
    if (
      typeof parsed.expiresAt !== 'number' ||
      !Number.isFinite(parsed.expiresAt) ||
      parsed.expiresAt <= Date.now()
    ) {
      return undefined
    }
    if (typeof parsed.checkedAt !== 'number' || !Number.isFinite(parsed.checkedAt)) {
      return undefined
    }
    if (parsed.server !== credential.server) return undefined
    // Account binding: a different store entry (or a pre-v2 entry with no
    // id) never reuses another account's probe result.
    if (normalizeOptionalId(parsed.credentialID) !== normalizeOptionalId(credential.id)) return undefined
    if (parsed.accessHash !== hashAccess(credential.access)) return undefined
    if (normalizeOptionalId(parsed.accountID) !== normalizeOptionalId(credential.accountID)) {
      return undefined
    }
    if (normalizeOptionalId(parsed.orgID) !== normalizeOptionalId(credential.orgID)) {
      return undefined
    }
    return parsed as OpenCodePlanCacheEntry
  } catch {
    return undefined
  }
}

function writePlanCache(
  credential: OpenCodeConnectCredential,
  accessHash: string,
  status: 'paid' | 'free',
): void {
  try {
    const now = Date.now()
    const entry: OpenCodePlanCacheEntry = {
      version: 1,
      server: credential.server,
      ...(credential.accountID !== undefined ? { accountID: credential.accountID } : {}),
      ...(credential.orgID !== undefined ? { orgID: credential.orgID } : {}),
      ...(credential.id !== undefined ? { credentialID: credential.id } : {}),
      accessHash,
      status,
      checkedAt: now,
      expiresAt: now + planTtlMs(),
    }
    const path = planCachePath()
    try {
      mkdirSync(dirname(path), { recursive: true })
    } catch {
      // Best-effort directory creation.
    }
    const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(entry, null, 2), { mode: 0o600 })
      renameSync(temp, path)
    } catch {
      try {
        rmSync(temp, { force: true })
      } catch {
        // Best-effort cleanup of the temporary cache file.
      }
    }
  } catch {
    // Never let cache persistence failures break probing.
  }
}

/**
 * Cached plan status for one specific credential (bucket rotation):
 * looks up a valid cache entry bound to `credentialID` without
 * probing and without falling back to the active account. Env
 * overrides apply globally; otherwise a missing/mismatched entry is
 * 'unknown' (fail-open for probing, fail-closed for paid gating in
 * the bucket filter, which only skips buckets cached 'free').
 */
export function getCachedOpenCodePlanStatusForCredential(credentialID: string): OpenCodePlanStatus {
  try {
    const override = envPlanOverride()
    if (override) return override
    const credential = readOpenCodeConnectCredential()
    if (!credential || credential.id !== credentialID) return 'unknown'
    const entry = readValidCacheEntry(credential)
    return entry ? entry.status : 'unknown'
  } catch {
    return 'unknown'
  }
}

export function getCachedOpenCodePlanStatusSync(): OpenCodePlanStatus {
  try {
    const override = envPlanOverride()
    if (override) return override
    const credential = readOpenCodeConnectCredential()
    if (!credential) return 'unknown'
    const entry = readValidCacheEntry(credential)
    if (!entry) return 'unknown'
    return entry.status
  } catch {
    return 'unknown'
  }
}

export function hasOpenCodePaidPlanSync(): boolean {
  return getCachedOpenCodePlanStatusSync() === 'paid'
}

function createProbeSignal(caller?: AbortSignal): {
  signal?: AbortSignal
  cleanup: () => void
} {
  try {
    const timeout = AbortSignal.timeout(planTimeoutMs())
    if (!caller) return { signal: timeout, cleanup: () => {} }
    const anyFn = (AbortSignal as any).any
    if (typeof anyFn === 'function') {
      return { signal: anyFn.call(AbortSignal, [caller, timeout]), cleanup: () => {} }
    }
    const controller = new AbortController()
    const abort = () => {
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }
    if (caller.aborted) abort()
    else caller.addEventListener('abort', abort, { once: true })
    timeout.addEventListener('abort', abort, { once: true })
    return {
      signal: controller.signal,
      cleanup: () => {
        try {
          caller.removeEventListener('abort', abort)
        } catch {
          // ignore
        }
      },
    }
  } catch {
    return { signal: caller, cleanup: () => {} }
  }
}

function buildProbeHeaders(credential: OpenCodeConnectCredential): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${credential.access}`,
    accept: 'application/json',
  }
  if (credential.orgID) headers['x-org-id'] = credential.orgID
  return headers
}

async function readJsonBody(response: Response): Promise<any | undefined> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

async function probePlanStatus(
  credential: OpenCodeConnectCredential,
  signal?: AbortSignal,
): Promise<OpenCodePlanStatus> {
  const headers = buildProbeHeaders(credential)
  let base: string
  try {
    base = credential.server.replace(/\/+$/, '')
    // Validate the server URL up front; invalid URLs skip probing.
    new URL(base)
  } catch {
    return 'unknown'
  }

  // Primary: /api/v2/config — paid iff providers["opencode-go"] exists.
  try {
    const response = await fetch(`${base}/api/v2/config`, { headers, signal })
    if (response.ok) {
      const json = await readJsonBody(response)
      if (json !== null && typeof json === 'object') {
        const providers = (json as any).providers
        const paid =
          providers !== null &&
          typeof providers === 'object' &&
          Object.prototype.hasOwnProperty.call(providers, 'opencode-go')
        return paid ? 'paid' : 'free'
      }
    }
  } catch {
    // Fall through to the next probe.
  }

  // Fallback 1: /api/policies/current-budgets.
  try {
    const response = await fetch(`${base}/api/policies/current-budgets`, {
      headers,
      signal,
    })
    if (response.status === 403) return 'free'
    if (response.ok) {
      const json = await readJsonBody(response)
      if (json !== null && typeof json === 'object') {
        let nonEmpty: boolean
        if (Array.isArray(json)) {
          nonEmpty = json.length > 0
        } else if (Array.isArray((json as any).budgets)) {
          nonEmpty = (json as any).budgets.length > 0
        } else {
          nonEmpty = Object.keys(json).length > 0
        }
        return nonEmpty ? 'paid' : 'free'
      }
    }
  } catch {
    // Fall through to the next probe.
  }

  // Fallback 2: <origin>/zen/go/v1/usage.
  let origin: string | undefined
  try {
    origin = new URL(credential.server).origin
  } catch {
    origin = undefined
  }
  if (origin) {
    try {
      const response = await fetch(`${origin}/zen/go/v1/usage`, { headers, signal })
      if (response.status === 403) return 'free'
      if (response.ok) {
        const json = await readJsonBody(response)
        if (json !== null && typeof json === 'object') return 'paid'
      }
    } catch {
      // Swallow and report unknown below.
    }
  }

  return 'unknown'
}

export async function getOpenCodePlanStatus(options: {
  force?: boolean
  signal?: AbortSignal
} = {}): Promise<OpenCodePlanStatus> {
  try {
    const override = envPlanOverride()
    if (override) return override

    let credential = readOpenCodeConnectCredential()
    if (!credential) return 'unknown'

    if (
      isConnectCredentialExpired(credential) ||
      isConnectCredentialExpiring(credential)
    ) {
      try {
        await refreshOpenCodeConnectCredential(
          credential,
          options.signal ? { signal: options.signal } : {},
        )
      } catch {
        return 'unknown'
      }
      credential = readOpenCodeConnectCredential()
      if (!credential || isConnectCredentialExpired(credential)) return 'unknown'
    }

    const activeCredential = credential
    const accessHash = hashAccess(activeCredential.access)

    if (!options.force) {
      const cached = readValidCacheEntry(activeCredential)
      if (cached) return cached.status
    }

    // Keyed by account + token hash: two accounts sharing an access
    // string must never coalesce into one probe promise.
    const probeKey = `${activeCredential.id ?? ''}\n${accessHash}`
    const existing = inflightPlanProbes.get(probeKey)
    if (existing) return existing

    const promise = (async (): Promise<OpenCodePlanStatus> => {
      const { signal, cleanup } = createProbeSignal(options.signal)
      try {
        const status = await probePlanStatus(activeCredential, signal)
        if (status === 'paid' || status === 'free') {
          writePlanCache(activeCredential, accessHash, status)
        }
        return status
      } catch {
        return 'unknown'
      } finally {
        cleanup()
      }
    })()

    inflightPlanProbes.set(probeKey, promise)
    try {
      return await promise
    } finally {
      if (inflightPlanProbes.get(probeKey) === promise) {
        inflightPlanProbes.delete(probeKey)
      }
    }
  } catch {
    return 'unknown'
  }
}

export async function refreshOpenCodePlanStatus(options: {
  signal?: AbortSignal
} = {}): Promise<OpenCodePlanStatus> {
  return getOpenCodePlanStatus({ force: true, ...(options.signal ? { signal: options.signal } : {}) })
}

export function clearOpenCodePlanCache(): void {
  inflightPlanProbes.clear()
  try {
    rmSync(planCachePath(), { force: true })
  } catch {
    // Best-effort cache invalidation.
  }
}

export function needsOpenCodeSignInSync(): boolean {
  if (isOpenCodeAuthBypassed()) return false
  try {
    const credential = readOpenCodeConnectCredential()
    if (!credential) return true
    return isConnectCredentialExpired(credential)
  } catch {
    return true
  }
}

export async function needsOpenCodeSignIn(options: {
  signal?: AbortSignal
} = {}): Promise<boolean> {
  try {
    if (isOpenCodeAuthBypassed()) return false
    let credential = readOpenCodeConnectCredential()
    if (!credential) return true
    if (
      isConnectCredentialExpired(credential) ||
      isConnectCredentialExpiring(credential)
    ) {
      let refreshFailed = false
      try {
        await refreshOpenCodeConnectCredential(
          credential,
          options.signal ? { signal: options.signal } : {},
        )
      } catch {
        refreshFailed = true
      }
      credential = readOpenCodeConnectCredential()
      if (refreshFailed || !credential || isConnectCredentialExpired(credential)) {
        return true
      }
      return false
    }
    return false
  } catch {
    return true
  }
}
