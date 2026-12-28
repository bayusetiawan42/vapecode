// Provider Buckets: multiple credentials per provider with sticky
// rotation on rotatable failures. See the provider_bucket_plan:
// unified `vapecode-buckets.json` (0o600, atomic + lock-guarded) for all
// providers, lazy migration from `vapecode-auth.json` (opencode OAuth)
// and `opencode.json` single apiKey, per-request errorStreak (0..10)
// that resets on every new request and on any 2xx, `openhop` strictly
// isolated (never reads buckets), env credentials strictly single-source.
//
// Health (cooldown/auth-error) lives in memory plus a non-secret
// persisted cache so a restart does not immediately re-hit a bucket
// whose quota is known exhausted. Credentials are never rewritten by
// health updates.

import { createHash, randomUUID } from 'node:crypto'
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
import { dirname, join } from 'node:path'
import { getGlobalConfig } from '../../utils/settings/config.js'
import { logForDebugging } from '../../utils/telemetry/debug.js'
import { getOpenCodeDataDir, getConfiguredProviderApiKey, loadOpenCodeConfig } from './config.js'
import {
  getOpenCodeConnectCredentialById,
  listOpenCodeConnectAccounts,
  type OpenCodeConnectCredential,
} from './connect.js'
import { providerResetAtFromResponse } from '../openhop/identity.js'
import type { ProviderFailureClass, ProviderFailureClassification } from './route/classify.js'

export type ProviderBucketKind = 'oauth' | 'api-key'

export interface ProviderBucketEntry {
  /** Stable random UUID (or deterministic hash during lazy migration). */
  id: string
  providerID: string
  label: string
  kind: ProviderBucketKind
  enabled: boolean
  /** API key payload (when kind === 'api-key'). */
  apiKey?: string
  /** OAuth payload (when kind === 'oauth', reusing OpenCodeConnectCredential shape). */
  oauth?: OpenCodeConnectCredential
  /** SHA-256 hex of the secret (duplicate detection; mismatch-safe display uses last4 only). */
  fingerprint: string
  /** Last 4 characters for display. */
  last4?: string
  createdAt: number
  updatedAt: number
}

export interface ProviderBucketFile {
  version: 1
  /** Active (sticky) bucket id per provider. */
  activeByProvider: Record<string, string>
  /** Ordered buckets per provider. */
  providers: Record<string, ProviderBucketEntry[]>
}

export interface BucketHealthState {
  status: 'ready' | 'cooldown' | 'auth-error'
  /** Epoch ms when cooldown expires (from Retry-After / resetsAt / backoff). */
  cooldownUntil?: number
  /** Last failure class from classifyProviderFailure(). */
  lastFailureKind?: ProviderFailureClass
  lastErrorMessage?: string
  lastUsedAt?: number
  lastFailedAt?: number
  consecutiveFailures: number
}

export interface ProviderRotationState {
  /** Last request's peak/active error streak for UI display (0..max). Reset to 0 on every new request and on 2xx. */
  errorStreak: number
  lastRotatedAt?: number
  /** Last cursor index for round-robin fallback when active bucket fails. */
  lastBucketIndex: number
}

export interface BucketSelectionResult {
  bucket: ProviderBucketEntry
  /** Position of the selected bucket in the provider list (for cursor seeding). */
  index: number
  readyCount: number
  totalEligible: number
  /** All eligible buckets are in cooldown/auth-error/disabled right now. */
  exhausted: boolean
  earliestCooldownUntil?: number
}

export const DEFAULT_BUCKET_MAX_ROTATIONS = 10

const BUCKETS_FILE = 'vapecode-buckets.json'
const HEALTH_FILE = 'vapecode-bucket-health.json'
// Same stale/lock discipline as connect.ts's store lock.
const LOCK_STALE_MS = 30_000
const LOCK_TIMEOUT_MS = 15_000
const LOCK_POLL_MS = 50

const RATE_LIMIT_BACKOFF_MS = [15_000, 30_000, 60_000, 5 * 60 * 1000]
const INTERNAL_BACKOFF_MS = [10_000, 30_000, 60_000]
const QUOTA_FALLBACK_MS = 60 * 60 * 1000

// ---------------------------------------------------------------------------
// Paths & store I/O
// ---------------------------------------------------------------------------

export function getBucketsFilePath(): string {
  return join(getOpenCodeDataDir(), BUCKETS_FILE)
}

function getBucketHealthPath(): string {
  return join(getOpenCodeDataDir(), 'cache', HEALTH_FILE)
}

function ensureDataDir(): void {
  mkdirSync(getOpenCodeDataDir(), { recursive: true })
}

function fingerprintOf(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function last4Of(secret: string): string | undefined {
  const trimmed = secret.trim()
  return trimmed.length >= 4 ? trimmed.slice(-4) : undefined
}

function defaultApiKeyLabel(providerID: string, count: number): string {
  return count > 0 ? `bucket-${count + 1}` : 'bucket-1'
}

function normalizeBucketEntry(raw: any, providerID: string): ProviderBucketEntry | undefined {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return undefined
  const kind: ProviderBucketKind = raw.kind === 'oauth' ? 'oauth' : 'api-key'
  const secret =
    kind === 'oauth'
      ? (typeof raw.oauth?.access === 'string' ? raw.oauth.access : '')
      : (typeof raw.apiKey === 'string' ? raw.apiKey : '')
  if (!secret) return undefined
  const fingerprint = typeof raw.fingerprint === 'string' && raw.fingerprint ? raw.fingerprint : fingerprintOf(secret)
  return {
    id: raw.id,
    providerID,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label : 'bucket',
    kind,
    enabled: raw.enabled !== false,
    ...(kind === 'api-key' ? { apiKey: secret } : { oauth: raw.oauth as OpenCodeConnectCredential }),
    fingerprint,
    last4: typeof raw.last4 === 'string' && raw.last4 ? raw.last4 : last4Of(secret),
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
  }
}

function readBucketFileRaw(): ProviderBucketFile {
  const path = getBucketsFilePath()
  const empty: ProviderBucketFile = { version: 1, activeByProvider: {}, providers: {} }
  if (!existsSync(path)) return empty
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return empty
    const providers: Record<string, ProviderBucketEntry[]> = {}
    const rawProviders = parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : {}
    for (const [providerID, list] of Object.entries(rawProviders)) {
      if (!Array.isArray(list)) continue
      const entries = list
        .map((entry: any) => normalizeBucketEntry(entry, providerID))
        .filter((entry): entry is ProviderBucketEntry => Boolean(entry))
      if (entries.length > 0) providers[providerID] = entries
    }
    const activeByProvider: Record<string, string> = {}
    const rawActive = parsed.activeByProvider && typeof parsed.activeByProvider === 'object' ? parsed.activeByProvider : {}
    for (const [providerID, id] of Object.entries(rawActive)) {
      if (typeof id === 'string' && providers[providerID]?.some((e) => e.id === id)) {
        activeByProvider[providerID] = id
      }
    }
    for (const [providerID, entries] of Object.entries(providers)) {
      if (!activeByProvider[providerID] && entries[0]) activeByProvider[providerID] = entries[0].id
    }
    return { version: 1, activeByProvider, providers }
  } catch {
    return empty
  }
}

function openTempFileSync(path: string): number {
  return openSync(path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600)
}

function closeFdSync(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // ignore
  }
}

function writeBucketFile(store: ProviderBucketFile): void {
  ensureDataDir()
  const path = getBucketsFilePath()
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  let fd: number | undefined
  try {
    fd = openTempFileSync(temp)
    writeFileSync(fd, JSON.stringify(store, null, 2))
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
    throw error
  }
}

let storeLockDepth = 0

function withBucketStoreLock<T>(fn: () => T): T {
  if (storeLockDepth > 0) return fn()
  ensureDataDir()
  const lockPath = `${getBucketsFilePath()}.lock`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    try {
      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      } finally {
        closeFdSync(fd)
      }
      storeLockDepth++
      try {
        return fn()
      } finally {
        storeLockDepth--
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
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for the provider bucket store. Try again.')
      }
      const spinUntil = Date.now() + LOCK_POLL_MS
      while (Date.now() < spinUntil) {
        // brief spin; the critical section is synchronous and short
      }
    }
  }
}

function mutateBucketStore<T>(fn: (store: ProviderBucketFile) => T): T {
  return withBucketStoreLock(() => {
    const store = readBucketFileRaw()
    const result = fn(store)
    // Drop empty provider lists and dangling actives on every write.
    for (const id of Object.keys(store.providers)) {
      if (store.providers[id]!.length === 0) delete store.providers[id]
    }
    for (const [providerID, activeId] of Object.entries(store.activeByProvider)) {
      if (!store.providers[providerID]?.some((e) => e.id === activeId)) {
        const first = store.providers[providerID]?.[0]
        if (first) store.activeByProvider[providerID] = first.id
        else delete store.activeByProvider[providerID]
      }
    }
    writeBucketFile(store)
    return result
  })
}

// ---------------------------------------------------------------------------
// Lazy migration (read-only views; copies, never destructive deletes)
// ---------------------------------------------------------------------------

/**
 * Existing opencode OAuth accounts as virtual buckets. Reuses the
 * connect.ts v2 entries verbatim (ids included) so the plan cache,
 * keyed by credentialID, keeps hitting across the migration boundary.
 * Only consumed when the provider has no explicit bucket file entries:
 * once `vapecode-buckets.json` has opencode entries, they win and
 * `vapecode-auth.json` stays as the untouched rollback copy.
 */
export function migratedOpenCodeBuckets(): ProviderBucketEntry[] {
  const accounts = listOpenCodeConnectAccounts()
  const entries: ProviderBucketEntry[] = []
  for (const account of accounts) {
    const credential = getOpenCodeConnectCredentialById(account.id)
    if (!credential) continue
    entries.push({
      id: account.id,
      providerID: 'opencode',
      label: account.label,
      kind: 'oauth',
      enabled: true,
      oauth: credential,
      fingerprint: fingerprintOf(credential.access),
      last4: last4Of(credential.access),
      createdAt: account.connectedAt,
      updatedAt: account.connectedAt,
    })
  }
  return entries
}

/**
 * Virtual bucket for a configured single `opencode.json` apiKey. Read-only
 * until the user adds a second key for the provider (then mutations
 * materialize it into the bucket file, preserving the key).
 */
function implicitConfigBucket(providerID: string): ProviderBucketEntry | undefined {
  try {
    const provider = loadOpenCodeConfig().providers[providerID]
    const apiKey = getConfiguredProviderApiKey(provider)
    if (!apiKey) return undefined
    const id = `config:${createHash('sha256').update(`${providerID}:${apiKey}`).digest('hex').slice(0, 32)}`
    return {
      id,
      providerID,
      label: 'config key',
      kind: 'api-key',
      enabled: true,
      apiKey,
      fingerprint: fingerprintOf(apiKey),
      last4: last4Of(apiKey),
      createdAt: 0,
      updatedAt: 0,
    }
  } catch {
    return undefined
  }
}

/**
 * Persist virtual buckets (migrated opencode accounts already present in
 * the connect reader + implicit config key) into the bucket file. Called
 * on first mutation for a provider so nothing is ever silently dropped.
 * Idempotent: existing explicit entries always win.
 */
function materializeMigratedBuckets(providerID: string, store: ProviderBucketFile): void {
  if (store.providers[providerID]?.length) return
  const virtual: ProviderBucketEntry[] = []
  if (providerID === 'opencode') virtual.push(...migratedOpenCodeBuckets())
  const implicit = implicitConfigBucket(providerID)
  if (implicit) virtual.push(implicit)
  if (virtual.length === 0) return
  store.providers[providerID] = virtual
  if (!store.activeByProvider[providerID] || !virtual.some((e) => e.id === store.activeByProvider[providerID])) {
    store.activeByProvider[providerID] = virtual[0]!.id
  }
}

// ---------------------------------------------------------------------------
// Store reads
// ---------------------------------------------------------------------------

export function loadBucketStore(): ProviderBucketFile {
  return readBucketFileRaw()
}

/** Explicit bucket-file entries plus virtual migration buckets when the
 *  provider has no explicit entries yet. `openhop` always returns []. */
export function listProviderBuckets(providerID: string): ProviderBucketEntry[] {
  if (providerID === 'openhop') return []
  const store = readBucketFileRaw()
  if (store.providers[providerID]?.length) return store.providers[providerID]!
  const virtual: ProviderBucketEntry[] = []
  if (providerID === 'opencode') virtual.push(...migratedOpenCodeBuckets())
  const implicit = implicitConfigBucket(providerID)
  if (implicit) virtual.push(implicit)
  return virtual
}

/**
 * Buckets for display and selection. For `opencode` this heals accounts
 * that exist in the connect store but were never mirrored into explicit
 * buckets (signed in before the post-sign-in sync existed), so a third
 * account actually shows up instead of being silently stranded.
 */
export function listProviderBucketsForUi(providerID: string): ProviderBucketEntry[] {
  if (providerID === 'opencode' && hasExplicitProviderBuckets(providerID)) {
    try {
      return syncOpenCodeOAuthBucketsFromConnect()
    } catch {
      // Healing is best-effort; fall through to the explicit list.
    }
  }
  return listProviderBuckets(providerID)
}

export function listProviderBucketViewsForUi(
  providerID: string,
): Array<{ bucket: ProviderBucketEntry; health: BucketHealthState; active: boolean }> {
  const bucketsList = listProviderBucketsForUi(providerID)
  const activeId = getActiveBucketId(providerID)
  return bucketsList.map((bucket) => ({
    bucket,
    health: getBucketHealth(bucket.id),
    active: bucket.id === activeId,
  }))
}

export function getActiveBucketId(providerID: string): string | undefined {
  if (providerID === 'openhop') return undefined
  const store = readBucketFileRaw()
  const activeId = store.activeByProvider[providerID]
  if (activeId && store.providers[providerID]?.some((e) => e.id === activeId)) return activeId
  return listProviderBuckets(providerID)[0]?.id
}

export function getBucketById(providerID: string, bucketID: string): ProviderBucketEntry | undefined {
  return listProviderBuckets(providerID).find((e) => e.id === bucketID)
}

/** True when the bucket file holds explicit (persisted) entries for the
 *  provider. Virtual migration buckets (connect accounts, config key)
 *  do not count: once explicit entries exist they take precedence. */
export function hasExplicitProviderBuckets(providerID: string): boolean {
  return Boolean(readBucketFileRaw().providers[providerID]?.length)
}

/** Active explicit bucket when enabled, else the first enabled explicit
 *  bucket; undefined when no explicit entry is enabled. */
export function getExplicitActiveBucket(providerID: string): ProviderBucketEntry | undefined {
  const store = readBucketFileRaw()
  const list = store.providers[providerID]
  if (!list?.length) return undefined
  const active = list.find((e) => e.id === store.activeByProvider[providerID])
  if (active?.enabled) return active
  return list.find((e) => e.enabled)
}

export function hasProviderBuckets(providerID: string): boolean {
  return listProviderBuckets(providerID).length > 0
}

/** Sync connected check used by config.ts gating: any enabled bucket (or
 *  any bucket at all — resolution still honors env first) counts. */
export function hasEnabledProviderBucket(providerID: string): boolean {
  return listProviderBuckets(providerID).some((e) => e.enabled)
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export interface AddApiKeyBucketResult {
  bucket: ProviderBucketEntry
  /** True when the same secret was already stored for this provider. */
  duplicate: boolean
}

export function addApiKeyBucket(
  providerID: string,
  apiKey: string,
  label?: string,
  options: { activate?: boolean } = {},
): AddApiKeyBucketResult {
  const trimmed = apiKey.trim()
  if (!trimmed) throw new Error('API key must not be empty.')
  const fingerprint = fingerprintOf(trimmed)
  let result: AddApiKeyBucketResult | undefined
  mutateBucketStore((store) => {
    materializeMigratedBuckets(providerID, store)
    const list = store.providers[providerID] ?? (store.providers[providerID] = [])
    const existing = list.find((e) => e.fingerprint === fingerprint)
    if (existing) {
      result = { bucket: existing, duplicate: true }
      return
    }
    const now = Date.now()
    const entry: ProviderBucketEntry = {
      id: randomUUID(),
      providerID,
      label: label?.trim() || defaultApiKeyLabel(providerID, list.length),
      kind: 'api-key',
      enabled: true,
      apiKey: trimmed,
      fingerprint,
      last4: last4Of(trimmed),
      createdAt: now,
      updatedAt: now,
    }
    list.push(entry)
    if ((options.activate ?? true) || !store.activeByProvider[providerID]) {
      store.activeByProvider[providerID] = entry.id
    }
    result = { bucket: entry, duplicate: false }
  })
  return result!
}

/**
 * Mirror every connect-store account into an explicit opencode bucket.
 * Used after a fresh device sign-in and as a one-shot heal for accounts
 * that were stranded in the connect store before this sync existed
 * (once explicit buckets exist, the connect store is otherwise ignored,
 * so a newly signed-in account would never become a rotatable bucket).
 * Idempotent: existing bucket ids win, order and active are preserved,
 * and nothing is ever removed here — removal stays an explicit action.
 */
export function syncOpenCodeOAuthBucketsFromConnect(): ProviderBucketEntry[] {
  if (!hasExplicitProviderBuckets('opencode')) return listProviderBuckets('opencode')
  const accounts = migratedOpenCodeBuckets()
  if (accounts.length === 0) return listProviderBuckets('opencode')
  let added = false
  mutateBucketStore((store) => {
    materializeMigratedBuckets('opencode', store)
    const list = store.providers.opencode ?? (store.providers.opencode = [])
    for (const account of accounts) {
      if (list.some((e) => e.id === account.id)) continue
      list.push(account)
      added = true
    }
  })
  if (added) {
    try {
      logForDebugging(
        `provider buckets: mirrored ${accounts.length} OpenCode connect account(s) into buckets`,
        { level: 'info' },
      )
    } catch {
      // Debug logging must never break sign-in.
    }
  }
  return listProviderBuckets('opencode')
}

/** Persist an opencode OAuth credential as a bucket (mirrors the connect
 *  credential; the connect store remains the source for refresh). */
export function addOAuthBucket(
  providerID: string,
  credential: OpenCodeConnectCredential,
  label?: string,
): ProviderBucketEntry {
  const fingerprint = fingerprintOf(credential.access)
  let entry: ProviderBucketEntry | undefined
  mutateBucketStore((store) => {
    materializeMigratedBuckets(providerID, store)
    const list = store.providers[providerID] ?? (store.providers[providerID] = [])
    const existing = list.find((e) => e.id === credential.id || e.fingerprint === fingerprint)
    const now = Date.now()
    if (existing) {
      existing.oauth = credential
      existing.fingerprint = fingerprint
      existing.last4 = last4Of(credential.access)
      existing.updatedAt = now
      if (label?.trim()) existing.label = label.trim()
      entry = existing
    } else {
      entry = {
        id: credential.id ?? randomUUID(),
        providerID,
        label: label?.trim() || credential.label?.trim() || credential.orgName || credential.email || 'OpenCode account',
        kind: 'oauth',
        enabled: true,
        oauth: credential,
        fingerprint,
        last4: last4Of(credential.access),
        createdAt: credential.connectedAt || now,
        updatedAt: now,
      }
      list.push(entry)
    }
    store.activeByProvider[providerID] = entry!.id
  })
  return entry!
}

export function renameBucket(providerID: string, bucketID: string, label: string): boolean {
  const trimmed = label.trim()
  if (!trimmed) return false
  let ok = false
  mutateBucketStore((store) => {
    materializeMigratedBuckets(providerID, store)
    const entry = store.providers[providerID]?.find((e) => e.id === bucketID)
    if (!entry) return
    entry.label = trimmed
    entry.updatedAt = Date.now()
    ok = true
  })
  return ok
}

export function setBucketEnabled(providerID: string, bucketID: string, enabled: boolean): boolean {
  let ok = false
  mutateBucketStore((store) => {
    materializeMigratedBuckets(providerID, store)
    const entry = store.providers[providerID]?.find((e) => e.id === bucketID)
    if (!entry) return
    entry.enabled = enabled
    entry.updatedAt = Date.now()
    ok = true
  })
  return ok
}

export function activateBucket(providerID: string, bucketID: string): boolean {
  let ok = false
  mutateBucketStore((store) => {
    materializeMigratedBuckets(providerID, store)
    if (!store.providers[providerID]?.some((e) => e.id === bucketID)) return
    store.activeByProvider[providerID] = bucketID
    ok = true
  })
  return ok
}

export function removeBucket(providerID: string, bucketID: string): boolean {
  let ok = false
  mutateBucketStore((store) => {
    materializeMigratedBuckets(providerID, store)
    const list = store.providers[providerID]
    if (!list) return
    const index = list.findIndex((e) => e.id === bucketID)
    if (index < 0) return
    list.splice(index, 1)
    if (store.activeByProvider[providerID] === bucketID) {
      const first = list[0]
      if (first) store.activeByProvider[providerID] = first.id
      else delete store.activeByProvider[providerID]
    }
    ok = true
  })
  if (ok) {
    bucketHealth.delete(bucketID)
    persistBucketHealth()
  }
  return ok
}

/** Persist a refreshed OAuth credential back into its bucket entry. */
export function updateBucketOAuthCredential(providerID: string, bucketID: string, credential: OpenCodeConnectCredential): boolean {
  let ok = false
  mutateBucketStore((store) => {
    const entry = store.providers[providerID]?.find((e) => e.id === bucketID)
    if (!entry || entry.kind !== 'oauth') return
    entry.oauth = credential
    entry.fingerprint = fingerprintOf(credential.access)
    entry.last4 = last4Of(credential.access)
    entry.updatedAt = Date.now()
    ok = true
  })
  return ok
}

// ---------------------------------------------------------------------------
// Gating (env > global config > default)
// ---------------------------------------------------------------------------

export function isBucketAutoRotateEnabled(): boolean {
  const env = process.env.VAPECODE_BUCKET_AUTOROTATE?.trim().toLowerCase()
  if (env === '0' || env === 'false' || env === 'off' || env === 'no') return false
  if (env === '1' || env === 'true' || env === 'on' || env === 'yes') return true
  try {
    return getGlobalConfig().autoRotateToAvailableBucketProvider !== false
  } catch {
    return true
  }
}

export function getBucketMaxRotations(): number {
  const raw = process.env.VAPECODE_BUCKET_MAX_ROTATIONS?.trim()
  if (raw) {
    const value = Number(raw)
    if (Number.isFinite(value) && value > 0) return Math.floor(value)
  }
  return DEFAULT_BUCKET_MAX_ROTATIONS
}

// ---------------------------------------------------------------------------
// Health state (in-memory + persisted non-secret cache)
// ---------------------------------------------------------------------------

const bucketHealth = new Map<string, BucketHealthState>()
const rotationByProvider = new Map<string, ProviderRotationState>()
let healthLoadedForPath: string | undefined

function loadPersistedHealth(): void {
  const path = getBucketHealthPath()
  if (healthLoadedForPath === path) return
  healthLoadedForPath = path
  if (bucketHealth.size > 0) return
  try {
    if (!existsSync(path)) return
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return
    for (const [bucketID, raw] of Object.entries(parsed)) {
      const state = normalizeHealthState(raw)
      if (state) bucketHealth.set(bucketID, state)
    }
  } catch {
    // Corrupt health cache reads as empty; runtime state rebuilds it.
  }
}

function normalizeHealthState(raw: any): BucketHealthState | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const status = raw.status === 'cooldown' || raw.status === 'auth-error' || raw.status === 'ready'
    ? raw.status
    : 'ready'
  return {
    status,
    cooldownUntil: Number.isFinite(Number(raw.cooldownUntil)) && Number(raw.cooldownUntil) > 0
      ? Number(raw.cooldownUntil)
      : undefined,
    lastFailureKind: typeof raw.lastFailureKind === 'string' ? raw.lastFailureKind as ProviderFailureClass : undefined,
    lastErrorMessage: typeof raw.lastErrorMessage === 'string' ? raw.lastErrorMessage : undefined,
    lastUsedAt: Number.isFinite(Number(raw.lastUsedAt)) ? Number(raw.lastUsedAt) : undefined,
    lastFailedAt: Number.isFinite(Number(raw.lastFailedAt)) ? Number(raw.lastFailedAt) : undefined,
    consecutiveFailures: Number.isFinite(Number(raw.consecutiveFailures)) ? Math.max(0, Math.floor(Number(raw.consecutiveFailures))) : 0,
  }
}

function persistBucketHealth(): void {
  try {
    const path = getBucketHealthPath()
    mkdirSync(dirname(path), { recursive: true })
    const snapshot: Record<string, BucketHealthState> = {}
    for (const [bucketID, state] of bucketHealth) snapshot[bucketID] = state
    const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 })
      renameSync(temp, path)
    } catch {
      try {
        rmSync(temp, { force: true })
      } catch {
        // Best-effort cleanup.
      }
    }
  } catch {
    // Health persistence is best-effort; in-memory state still applies.
  }
}

export function getBucketHealth(bucketID: string): BucketHealthState {
  loadPersistedHealth()
  const existing = bucketHealth.get(bucketID)
  if (existing) {
    // Expired cooldowns heal lazily on read.
    if (existing.status === 'cooldown' && existing.cooldownUntil !== undefined && existing.cooldownUntil <= Date.now()) {
      existing.status = 'ready'
      existing.cooldownUntil = undefined
    }
    return existing
  }
  const fresh: BucketHealthState = { status: 'ready', consecutiveFailures: 0 }
  bucketHealth.set(bucketID, fresh)
  return fresh
}

/** UI-facing rotation state snapshot (last-request peak streak). */
export function getProviderRotationStateForUi(providerID: string): { errorStreak: number; maxRotations: number } {
  return {
    errorStreak: getProviderRotationState(providerID).errorStreak,
    maxRotations: getBucketMaxRotations(),
  }
}

export function getProviderRotationState(providerID: string): ProviderRotationState {
  let state = rotationByProvider.get(providerID)
  if (!state) {
    state = { errorStreak: 0, lastBucketIndex: 0 }
    rotationByProvider.set(providerID, state)
  }
  return state
}

export function resetBucketHealthState(): void {
  bucketHealth.clear()
  rotationByProvider.clear()
  healthLoadedForPath = undefined
  try {
    rmSync(getBucketHealthPath(), { force: true })
  } catch {
    // Best-effort test reset.
  }
}

export function clearBucketCooldown(providerID: string, bucketID: string): boolean {
  const existed = bucketHealth.has(bucketID)
  const state = getBucketHealth(bucketID)
  state.status = 'ready'
  state.cooldownUntil = undefined
  state.lastErrorMessage = undefined
  state.consecutiveFailures = 0
  persistBucketHealth()
  return existed || Boolean(getBucketById(providerID, bucketID))
}

// ---------------------------------------------------------------------------
// Rotation engine
// ---------------------------------------------------------------------------

export function isBucketReady(bucket: ProviderBucketEntry, now: number = Date.now()): boolean {
  if (!bucket.enabled) return false
  const health = getBucketHealth(bucket.id)
  if (health.status === 'auth-error') return false
  if (health.status === 'cooldown' && health.cooldownUntil !== undefined && health.cooldownUntil > now) return false
  return true
}

/**
 * Strict rotation gate built on classifyProviderFailure: rate-limit,
 * quota, authentication, and provider-internal failures (plus network
 * throws before response headers) rotate; everything payload-shaped
 * does not. `openhop` and user aborts never rotate.
 */
export function shouldRotateBucket(
  classification: ProviderFailureClassification | undefined,
  options: { isOpenHop?: boolean; signal?: AbortSignal; isNetworkError?: boolean } = {},
): boolean {
  if (options.isOpenHop) return false
  if (options.signal?.aborted) return false
  if (options.isNetworkError) return true
  if (!classification) return false
  // FreeLimitGoActiveError is a workspace/plan model-selection refusal:
  // resending the same model under a different key of the same bucket
  // set cannot fix which models the workspace may use. (A different
  // workspace bucket is skipped for paid models by the plan filter
  // before it is ever tried.)
  if (classification.codes.includes('freelimitgoactiveerror')) return false
  if (!classification.isRetryable) {
    // Retryability is the classifier's verdict for same-credential
    // resends; bucket rotation is a different credential entirely.
    // Only the payload-shaped classes are excluded below — auth and
    // quota failures are non-retryable on the same key by design but
    // exactly what rotation exists for.
  }
  switch (classification.kind) {
    case 'rate-limit':
    case 'quota-exceeded':
    case 'authentication':
    case 'provider-internal':
    case 'provider-unknown':
      return true
    default:
      return false
  }
}

function backoffFor(kind: ProviderFailureClass, consecutiveFailures: number): number {
  const index = Math.max(0, Math.min(consecutiveFailures - 1, 10))
  if (kind === 'rate-limit' || kind === 'provider-unknown') {
    return RATE_LIMIT_BACKOFF_MS[Math.min(index, RATE_LIMIT_BACKOFF_MS.length - 1)]!
  }
  if (kind === 'provider-internal') {
    return INTERNAL_BACKOFF_MS[Math.min(index, INTERNAL_BACKOFF_MS.length - 1)]!
  }
  return QUOTA_FALLBACK_MS
}

export interface BucketFailureInput {
  kind: ProviderFailureClass
  message?: string
  /** Absolute reset instant from Retry-After / resetsAt, when known. */
  resetAt?: number
  /** Retry-After delta in ms (already converted), when known. */
  retryAfterMs?: number
  /** Parsed upstream body, scanned for resetsAt fields. */
  body?: unknown
  headers?: Headers | Record<string, string | undefined>
}

/** Compute the cooldown-until for a rotatable failure. */
export function cooldownUntilForFailure(input: BucketFailureInput, consecutiveFailures: number, now: number = Date.now()): number | undefined {
  const fromProvider = providerResetAtFromResponse({
    headers: input.headers as any,
    body: input.body,
    burnedAt: now,
  })
  // Retry-After: 0 (or a past reset instant) means ready again immediately.
  if (fromProvider !== undefined) return fromProvider
  if (input.resetAt !== undefined && input.resetAt > now) return input.resetAt
  if (input.retryAfterMs !== undefined && input.retryAfterMs > 0) return now + input.retryAfterMs
  if (input.kind === 'authentication') return undefined
  return now + backoffFor(input.kind, consecutiveFailures)
}

export interface RecordBucketFailureResult {
  /** Error streak after this failure (1..maxRotations+). */
  errorStreak: number
  /** True when another rotation attempt is allowed (streak < max). */
  canRotate: boolean
  health: BucketHealthState
}

/**
 * Record a rotatable failure against one bucket: marks cooldown or
 * auth-error, increments the per-request error streak, and reports
 * whether the streak budget still allows another rotation. Callers
 * reset the streak at request start (resetErrorStreakForRequest) so
 * each request gets a fresh 0..max budget.
 */
export function recordBucketFailure(
  providerID: string,
  bucketID: string,
  failure: BucketFailureInput,
  now: number = Date.now(),
): RecordBucketFailureResult {
  const health = getBucketHealth(bucketID)
  health.consecutiveFailures += 1
  health.lastFailureKind = failure.kind
  health.lastFailedAt = now
  if (failure.message) health.lastErrorMessage = failure.message
  if (failure.kind === 'authentication') {
    health.status = 'auth-error'
    health.cooldownUntil = undefined
  } else {
    health.status = 'cooldown'
    health.cooldownUntil = cooldownUntilForFailure(failure, health.consecutiveFailures, now)
  }
  const rotation = getProviderRotationState(providerID)
  rotation.errorStreak += 1
  rotation.lastRotatedAt = now
  persistBucketHealth()
  const maxRotations = getBucketMaxRotations()
  return {
    errorStreak: rotation.errorStreak,
    canRotate: rotation.errorStreak < maxRotations,
    health,
  }
}

/** Reset the per-request streak. Called at the start of every request. */
export function resetErrorStreakForRequest(providerID: string): void {
  getProviderRotationState(providerID).errorStreak = 0
}

/**
 * Record a successful response through a bucket: streak resets to 0,
 * the winning bucket becomes the sticky active bucket, and its
 * transient cooldown/failure counters clear.
 */
export function recordBucketSuccess(providerID: string, bucketID: string): void {
  const rotation = getProviderRotationState(providerID)
  rotation.errorStreak = 0
  const health = getBucketHealth(bucketID)
  health.status = 'ready'
  health.cooldownUntil = undefined
  health.consecutiveFailures = 0
  health.lastUsedAt = Date.now()
  persistBucketHealth()
  // Promote the winner to sticky active. Virtual migrated buckets
  // materialize on first promotion so the new sticky pointer survives a
  // restart (the legacy files stay untouched either way).
  try {
    mutateBucketStore((s) => {
      materializeMigratedBuckets(providerID, s)
      if (s.providers[providerID]?.some((e) => e.id === bucketID)) {
        s.activeByProvider[providerID] = bucketID
      }
    })
  } catch {
    // Promotion is best-effort; the in-request winner still wins.
  }
}

export interface SelectBucketOptions {
  /** Skip buckets whose cached opencode plan is 'free' (paid models). */
  requirePaidPlan?: boolean
  /** Predicate over a bucket (e.g. plan filter). Returning false skips it. */
  filter?: (bucket: ProviderBucketEntry) => boolean
  now?: number
}

/**
 * Sticky selection: the active bucket when ready; otherwise the next
 * ready bucket round-robin from the last cursor (skipping disabled,
 * cooldown, auth-error, and filter-rejected buckets). Never waits on
 * cooldowns — when nothing is ready, `exhausted` is true and the
 * caller surfaces a translated error immediately.
 */
export function selectBucketForRequest(providerID: string, options: SelectBucketOptions = {}): BucketSelectionResult | undefined {
  const buckets = listProviderBuckets(providerID)
  if (buckets.length === 0) return undefined
  const now = options.now ?? Date.now()
  const rotation = getProviderRotationState(providerID)
  const activeId = getActiveBucketId(providerID)
  const eligible = buckets.filter((b) => b.enabled)
  const ready = eligible.filter((b) => {
    if (!isBucketReady(b, now)) return false
    if (options.requirePaidPlan || options.filter) {
      // Filter application is left to the caller-supplied predicate;
      // requirePaidPlan is sugar handled by requestHandler via filter.
    }
    return options.filter ? options.filter(b) : true
  })

  let earliestCooldownUntil: number | undefined
  for (const bucket of eligible) {
    const health = getBucketHealth(bucket.id)
    if (health.status === 'cooldown' && health.cooldownUntil !== undefined && health.cooldownUntil > now) {
      if (earliestCooldownUntil === undefined || health.cooldownUntil < earliestCooldownUntil) {
        earliestCooldownUntil = health.cooldownUntil
      }
    }
  }

  if (ready.length === 0) {
    const first = buckets[0]!
    return {
      bucket: first,
      index: 0,
      readyCount: 0,
      totalEligible: eligible.length,
      exhausted: true,
      earliestCooldownUntil,
    }
  }

  const activeIndex = activeId ? buckets.findIndex((b) => b.id === activeId) : -1
  // Sticky until failure — but a cooling-down (or auth-error) active is
  // not hammered: when it is not ready and another bucket is, fall
  // through to the round-robin pick below. The cooled bucket stays
  // active; the next 2xx on the picked bucket promotes it instead.
  const activeReady = activeIndex >= 0 ? ready.find((b) => b.id === activeId) : undefined
  if (activeReady) {
    const index = buckets.findIndex((b) => b.id === activeReady.id)
    rotation.lastBucketIndex = index
    return { bucket: activeReady, index, readyCount: ready.length, totalEligible: eligible.length, exhausted: false, earliestCooldownUntil }
  }

  // Round-robin from the last cursor over the full list, ready buckets only.
  const start = Math.max(0, rotation.lastBucketIndex)
  for (let offset = 0; offset < buckets.length; offset++) {
    const index = (start + offset) % buckets.length
    const candidate = buckets[index]!
    if (ready.some((b) => b.id === candidate.id)) {
      rotation.lastBucketIndex = index
      return { bucket: candidate, index, readyCount: ready.length, totalEligible: eligible.length, exhausted: false, earliestCooldownUntil }
    }
  }
  // Unreachable (ready is non-empty), kept for type completeness.
  const fallback = ready[0]!
  return { bucket: fallback, index: buckets.findIndex((b) => b.id === fallback.id), readyCount: ready.length, totalEligible: eligible.length, exhausted: false, earliestCooldownUntil }
}

/** Snapshot for UI: bucket + health pairs and rotation state. */
export function listProviderBucketViews(providerID: string): Array<{ bucket: ProviderBucketEntry; health: BucketHealthState; active: boolean }> {
  const buckets = listProviderBuckets(providerID)
  const activeId = getActiveBucketId(providerID)
  return buckets.map((bucket) => ({
    bucket,
    health: getBucketHealth(bucket.id),
    active: bucket.id === activeId,
  }))
}

export function getEarliestBucketCooldown(providerID: string, now: number = Date.now()): number | undefined {
  let earliest: number | undefined
  for (const bucket of listProviderBuckets(providerID)) {
    const health = getBucketHealth(bucket.id)
    if (health.status === 'cooldown' && health.cooldownUntil !== undefined && health.cooldownUntil > now) {
      if (earliest === undefined || health.cooldownUntil < earliest) earliest = health.cooldownUntil
    }
  }
  return earliest
}

export function logBucketRotation(message: string): void {
  try {
    logForDebugging(message, { level: 'info' })
  } catch {
    // Debug logging must never break request handling.
  }
}
