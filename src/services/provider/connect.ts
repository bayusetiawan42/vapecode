import { spawn } from 'node:child_process'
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
import { join } from 'node:path'
import { getOpenCodeDataDir } from './config.js'
export { hasOpenCodePaidAccess } from './config.js'
import {
  OPENCODE_CLIENT_ID,
  OPENCODE_CONNECT_FILE,
  OPENCODE_CONSOLE_SERVER,
  resolveOpenCodeUserAgent,
} from './constants.js'
import { DatabaseSync } from '../../utils/sqlite.js'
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
  /** Store entry id (v2 wrapper). Absent on a freshly built credential. */
  id?: string
  /** User-visible account label (v2 wrapper). */
  label?: string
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
  /** Active store entry id, when the store holds accounts. */
  credentialID?: string
  label?: string
}

export interface OpenCodeConnectAccount {
  id: string
  label: string
  email?: string
  orgName?: string
  target: OpenCodeConnectTarget
  expires: number
  connectedAt: number
  active: boolean
}

/**
 * Multi-account store (v2): one file holds every signed-in OpenCode
 * account plus which one is active. The per-entry payload is the v1
 * credential shape unchanged; the wrapper adds only id/label. A v1 file
 * (top-level `access`) parses as a single-entry store and is rewritten
 * in v2 shape on the first mutation (lazy migration, never on read).
 * Downgrade note: a pre-v2 binary reads a v2 file as "not connected".
 */
interface ConnectStoreFile {
  version: 2
  activeId: string | null
  credentials: Array<OpenCodeConnectCredential & { id: string; label: string }>
}

const EXPIRY_MARGIN_MS = 5 * 60 * 1000
const AUTH_REQUEST_TIMEOUT_MS = 15_000
const REFRESH_LOCK_STALE_MS = 30_000
const REFRESH_LOCK_TIMEOUT_MS = 15_000
const REFRESH_LOCK_POLL_MS = 50
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 60_000
const MAX_DEVICE_EXPIRY_MS = 30 * 60 * 1000

// Pending (unsaved) credentials keyed by store path, then by entry id, so
// one account's failed disk write never shadows another account.
const pendingConnectCredentials = new Map<string, Map<string, OpenCodeConnectCredential>>()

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

/**
 * Deterministic id for id-less (v1) entries, stable across reads until
 * the first mutation writes a real id. Without this, every read mints a
 * fresh random id: refresh persists the rotated token into a phantom
 * second entry while the active entry keeps the consumed token,
 * remove/activate no-op against ids that never match a re-read, and the
 * plan cache (bound to credentialID) can never hit on a v1 file.
 */
function deterministicEntryId(raw: any): string {
  const identity = [
    typeof raw.server === 'string' ? raw.server : '',
    typeof raw.accountID === 'string' ? raw.accountID : '',
    typeof raw.email === 'string' ? raw.email : '',
    typeof raw.access === 'string' ? raw.access : '',
  ].join('\n')
  return createHash('sha256').update(identity).digest('hex').slice(0, 32)
}

function normalizeCredentialEntry(raw: any): (OpenCodeConnectCredential & { id: string; label: string }) | undefined {
  if (!raw || typeof raw !== 'object' || typeof raw.access !== 'string' || !raw.access) {
    return undefined
  }
  const id = typeof raw.id === 'string' && raw.id ? raw.id : deterministicEntryId(raw)
  const credential: OpenCodeConnectCredential = {
    version: 1,
    providerID: 'opencode',
    target: raw.target === 'zen' || raw.target === 'go' ? raw.target : 'console',
    server:
      typeof raw.server === 'string' && raw.server.trim()
        ? raw.server
        : OPENCODE_CONSOLE_SERVER,
    access: raw.access,
    refresh: typeof raw.refresh === 'string' ? raw.refresh : undefined,
    expires: Number.isFinite(raw.expires) ? Number(raw.expires) : 0,
    accountID: typeof raw.accountID === 'string' ? raw.accountID : undefined,
    email: typeof raw.email === 'string' ? raw.email : undefined,
    orgID: typeof raw.orgID === 'string' ? raw.orgID : undefined,
    orgName: typeof raw.orgName === 'string' ? raw.orgName : undefined,
    connectedAt: Number.isFinite(raw.connectedAt) ? Number(raw.connectedAt) : Date.now(),
  }
  const label =
    typeof raw.label === 'string' && raw.label.trim()
      ? raw.label
      : (credential.orgName ?? credential.email ?? credential.accountID ?? 'OpenCode account')
  return { ...credential, id, label }
}

/**
 * Parse the store file in either shape. A v1 file (top-level `access`)
 * becomes a one-entry store in memory only; nothing is written back on
 * read. Pending (unsaved) entries overlay the disk entries by id.
 */
function readConnectStore(): ConnectStoreFile {
  const path = connectFilePath()
  let store: ConnectStoreFile = { version: 2, activeId: null, credentials: [] }
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.version === 2 && Array.isArray(parsed.credentials)) {
        const seenIds = new Set<string>()
        const entries = parsed.credentials
          .map((entry: any) => normalizeCredentialEntry(entry))
          .filter((entry: any): entry is NonNullable<typeof entry> => {
            if (!entry || seenIds.has(entry.id)) return false
            seenIds.add(entry.id)
            return true
          })
        const activeId =
          typeof parsed.activeId === 'string' && entries.some((e: any) => e.id === parsed.activeId)
            ? parsed.activeId
            : (entries[0]?.id ?? null)
        store = { version: 2, activeId, credentials: entries }
      } else if (parsed && typeof parsed === 'object' && typeof parsed.access === 'string' && parsed.access) {
        const single = normalizeCredentialEntry(parsed)
        if (single) store = { version: 2, activeId: single.id, credentials: [single] }
      }
    } catch {
      // Corrupt store reads as empty; the next mutation rewrites it.
    }
  }
  const pending = pendingConnectCredentials.get(path)
  if (pending && pending.size > 0) {
    for (const pendingCredential of pending.values()) {
      const entry = normalizeCredentialEntry(pendingCredential)
      if (!entry) continue
      const index = store.credentials.findIndex((e) => e.id === entry.id)
      if (index >= 0) store.credentials[index] = entry
      else store.credentials.push(entry)
      if (store.activeId === null) store.activeId = entry.id
    }
    // A pending entry that is the active one wins for reads.
    const activePending = pending.get(store.activeId ?? '')
    if (activePending) {
      const entry = normalizeCredentialEntry(activePending)
      if (entry) {
        const index = store.credentials.findIndex((e) => e.id === entry.id)
        if (index >= 0) store.credentials[index] = entry
      }
    }
  }
  return store
}

function writeConnectStore(store: ConnectStoreFile): void {
  ensureDataDir()
  const path = connectFilePath()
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

/**
 * One store lock for every read-modify-write writer (create, activate,
 * update, remove, refresh persist). Reuses the refresh lock file so a
 * refresh and a panel mutation can never interleave a lost update.
 * The lock is synchronous: callers hold it only for the brief
 * read-modify-write critical section, never across network awaits.
 */
let storeLockDepth = 0

function withStoreLock<T>(fn: () => T): T {
  // Already held by this process (refresh holds the lock across the
  // network call and may need to remove a dead entry inside it).
  if (storeLockDepth > 0) return fn()
  ensureDataDir()
  const lockPath = `${connectFilePath()}.lock`
  const deadline = Date.now() + REFRESH_LOCK_TIMEOUT_MS
  while (true) {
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
        if (Date.now() - st.mtimeMs > REFRESH_LOCK_STALE_MS) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        throw new OpenCodeAuthError('Timed out waiting for the OpenCode credential store. Try again.')
      }
      // Brief spin: the critical section is synchronous and short.
      const spinUntil = Date.now() + REFRESH_LOCK_POLL_MS
      while (Date.now() < spinUntil) {
        // busy-wait for the poll interval
      }
    }
  }
}

function defaultLabel(credential: OpenCodeConnectCredential): string {
  return credential.label?.trim() || credential.orgName || credential.email || credential.accountID || 'OpenCode account'
}

export function listOpenCodeConnectAccounts(): OpenCodeConnectAccount[] {
  const store = readConnectStore()
  return store.credentials.map((entry) => ({
    id: entry.id,
    label: entry.label,
    email: entry.email,
    orgName: entry.orgName,
    target: entry.target,
    expires: entry.expires,
    connectedAt: entry.connectedAt,
    active: entry.id === store.activeId,
  }))
}

export function getActiveOpenCodeConnectCredential(): OpenCodeConnectCredential | undefined {
  const store = readConnectStore()
  const entry = store.credentials.find((e) => e.id === store.activeId) ?? store.credentials[0]
  return entry ? { ...entry } : undefined
}

export function readOpenCodeConnectCredential(): OpenCodeConnectCredential | undefined {
  return getActiveOpenCodeConnectCredential()
}

/** Full credential (secret-bearing) for one store entry by id. Used by
 *  the provider-bucket migration and by per-bucket OAuth refresh. */
export function getOpenCodeConnectCredentialById(id: string): OpenCodeConnectCredential | undefined {
  const store = readConnectStore()
  const entry = store.credentials.find((e) => e.id === id)
  return entry ? { ...entry } : undefined
}

/** Sync pending-aware presence check for gating code that cannot afford
 * the store reader (picker visibility). Mirrors read semantics. */
export function hasPendingConnectCredentialSync(): boolean {
  const pending = pendingConnectCredentials.get(connectFilePath())
  return Boolean(pending && pending.size > 0)
}

/**
 * Append a credential and make it active (unless `activate: false` and an
 * account is already active). A credential for the same account identity
 * replaces its entry in place and inherits its label, mirroring the
 * reference settle semantics: a re-sign-in refreshes that account
 * instead of duplicating it, other accounts stay untouched.
 */
export function createOpenCodeConnectCredential(
  credential: OpenCodeConnectCredential,
  options: { activate?: boolean } = {},
): OpenCodeConnectCredential {
  const entry = normalizeCredentialEntry({
    ...credential,
    id: credential.id ?? randomUUID(),
    label: credential.label ?? defaultLabel(credential),
  })!
  let created: OpenCodeConnectCredential | undefined
  withStoreLock(() => {
    const store = readConnectStore()
    // Settle keys, strongest first: exact token equality, then account
    // identity. The org-only branch additionally requires the candidate
    // to carry no accountID/email of its own, so two different people in
    // one org never collapse into one entry.
    const sameIdentity = (candidate: OpenCodeConnectCredential) =>
      (credential.access && candidate.access === credential.access) ||
      (credential.refresh && candidate.refresh === credential.refresh) ||
      (credential.accountID && candidate.accountID === credential.accountID) ||
      (credential.email && candidate.email === credential.email) ||
      (credential.orgID &&
        candidate.orgID === credential.orgID &&
        credential.accountID === undefined &&
        credential.email === undefined &&
        candidate.accountID === undefined &&
        candidate.email === undefined)
    const existingIndex = store.credentials.findIndex(
      (e) => e.id === entry.id || sameIdentity(e),
    )
    if (existingIndex >= 0) {
      const existing = store.credentials[existingIndex]!
      entry.id = existing.id
      // A caller-provided label wins; otherwise inherit the existing one.
      entry.label = credential.label?.trim() || existing.label
      store.credentials[existingIndex] = entry
    } else {
      store.credentials.push(entry)
    }
    const shouldActivate = options.activate ?? true
    if (shouldActivate || store.activeId === null) {
      store.activeId = entry.id
    }
    writeConnectStore(store)
    const pending = pendingConnectCredentials.get(connectFilePath())
    pending?.delete(entry.id)
    created = { ...entry }
  })
  clearOpenCodePlanCache()
  return created!
}

export function activateOpenCodeConnectCredential(id: string): boolean {
  let ok = false
  withStoreLock(() => {
    const store = readConnectStore()
    if (!store.credentials.some((e) => e.id === id)) return
    store.activeId = id
    writeConnectStore(store)
    ok = true
  })
  if (ok) clearOpenCodePlanCache()
  return ok
}

export function updateOpenCodeConnectCredential(
  id: string,
  patch: { label?: string },
): boolean {
  if (patch.label !== undefined && !patch.label.trim()) return false
  let ok = false
  withStoreLock(() => {
    const store = readConnectStore()
    const entry = store.credentials.find((e) => e.id === id)
    if (!entry) return
    if (patch.label !== undefined) entry.label = patch.label.trim()
    writeConnectStore(store)
    ok = true
  })
  return ok
}

/**
 * Remove one account. Removing the active account activates the newest
 * remaining entry. Removing the last account deletes the store file, so
 * "not connected" stays exactly the pre-store behavior.
 */
export function removeOpenCodeConnectCredential(id: string): boolean {
  let ok = false
  withStoreLock(() => {
    const store = readConnectStore()
    const index = store.credentials.findIndex((e) => e.id === id)
    if (index < 0) return
    const [removed] = store.credentials.splice(index, 1)
    pendingConnectCredentials.get(connectFilePath())?.delete(removed.id)
    if (store.credentials.length === 0) {
      store.activeId = null
      try {
        rmSync(connectFilePath(), { force: true })
      } catch {
        // Missing/locked file is equivalent to disconnected.
      }
    } else {
      if (store.activeId === removed.id) {
        const newest = [...store.credentials].sort((a, b) => b.connectedAt - a.connectedAt)[0]!
        store.activeId = newest.id
      }
      writeConnectStore(store)
    }
    ok = true
  })
  if (ok) {
    clearOpenCodePlanCache()
    // Drop the mirrored opencode bucket for this account (same id):
    // sync gating reads buckets as connected, and the bucket heal must
    // not resurrect a removed account. Best-effort, lazy-required to
    // avoid a connect<->buckets import cycle at module init.
    try {
      const { removeBucket } = require('./buckets.js') as typeof import('./buckets.js')
      removeBucket('opencode', id)
    } catch {
      // The connect store is authoritative; a stale bucket is inert.
    }
  }
  return ok
}

/**
 * Persist a refreshed credential into its own entry only. Called under
 * the refresh lock; re-reads by id inside the store lock so another
 * account's concurrent mutation is never clobbered.
 */
function persistRefreshedCredentialEntry(next: OpenCodeConnectCredential): void {
  if (!next.id) {
    createOpenCodeConnectCredential(next)
    return
  }
  withStoreLock(() => {
    const store = readConnectStore()
    const index = store.credentials.findIndex((e) => e.id === next.id)
    const entry = normalizeCredentialEntry({ ...next, label: next.label ?? defaultLabel(next) })!
    entry.id = next.id
    if (index >= 0) {
      entry.label = next.label?.trim() || store.credentials[index]!.label
      store.credentials[index] = entry
    } else {
      store.credentials.push(entry)
      if (store.activeId === null) store.activeId = entry.id
    }
    writeConnectStore(store)
    pendingConnectCredentials.get(connectFilePath())?.delete(entry.id)
  })
  clearOpenCodePlanCache()
}

export function writeOpenCodeConnectCredential(
  credential: OpenCodeConnectCredential,
): void {
  // Back-compat entry point: upsert by identity and activate (the old
  // single-object write semantics), now without discarding other accounts.
  try {
    createOpenCodeConnectCredential(credential)
  } catch (error) {
    const path = connectFilePath()
    const id = credential.id ?? randomUUID()
    const pendingCredential = { ...credential, id, label: credential.label ?? defaultLabel(credential) }
    let byId = pendingConnectCredentials.get(path)
    if (!byId) {
      byId = new Map()
      pendingConnectCredentials.set(path, byId)
    }
    byId.set(id, pendingCredential)
    clearOpenCodePlanCache()
    throw error
  }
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
  // Disconnect also drops the opencode OAuth buckets mirrored from the
  // connect store: sync gating reads buckets as connected, so leaving
  // them would resurrect "connected" after every disconnect. API-key
  // buckets (and other providers) are untouched.
  try {
    const { listProviderBuckets, removeBucket } = require('./buckets.js') as typeof import('./buckets.js')
    for (const bucket of listProviderBuckets('opencode')) {
      if (bucket.kind === 'oauth') removeBucket('opencode', bucket.id)
    }
  } catch {
    // Best-effort: the connect store below is authoritative.
  }
  // Take the store lock so a concurrent refresh in another process
  // cannot resurrect the file after the delete, and never delete a
  // lock file owned by another process (that would unlock its holder).
  try {
    withStoreLock(() => {
      try {
        rmSync(connectFilePath(), { force: true })
      } catch {
        // A missing or locked file is equivalent to disconnected.
      }
    })
  } catch {
    try {
      rmSync(connectFilePath(), { force: true })
    } catch {
      // Best effort: missing/locked file reads as disconnected.
    }
  }
}

export interface CredentialCleanupResult {
  connectFile: { removed: boolean; error?: string }
  database: { removed: number; error?: string }
  legacyAuthJson: { removed: boolean; error?: string }
}

async function openCredentialDb(): Promise<any> {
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
  if (providerID === 'opencode') {
    // Remove only the account whose tokens died; other accounts stay.
    // Full clear happens only when no token filter is given (global paths).
    const store = readConnectStore()
    const matches = (candidate: OpenCodeConnectCredential) =>
      !tokens ||
      (!tokens.access && !tokens.refresh) ||
      (tokens.access && candidate.access === tokens.access) ||
      (tokens.refresh && candidate.refresh === tokens.refresh)
    for (const entry of [...store.credentials]) {
      if (matches(entry)) removeOpenCodeConnectCredential(entry.id)
    }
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
    credentialID: credential.id,
    label: credential.label,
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
      'user-agent': resolveOpenCodeUserAgent(),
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
    'user-agent': resolveOpenCodeUserAgent(),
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
  // Append + activate: a second sign-in adds an account instead of
  // discarding the first; re-signing the same identity settles in place
  // (label inherited) inside createOpenCodeConnectCredential.
  const saved = createOpenCodeConnectCredential(credential)
  // Mirror the new account into the bucket store so it becomes a
  // rotatable bucket immediately (explicit buckets win over the
  // connect-store migration view once they exist).
  try {
    const { addOAuthBucket } = await import('./buckets.js')
    addOAuthBucket('opencode', saved)
  } catch {
    // Bucket mirroring is best-effort; the connect store is durable and
    // the next sync (UI list / request resolve) heals the mirror.
  }
  return saved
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
          'user-agent': resolveOpenCodeUserAgent(),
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
      storeLockDepth++
      return () => {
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
      persistRefreshedCredentialEntry(next)
      return
    } catch (error) {
      lastError = error
    }
  }
  // Keep the rotated token usable in this process (per-account pending),
  // but surface the persistence failure to the caller.
  const path = connectFilePath()
  const id = next.id ?? randomUUID()
  let byId = pendingConnectCredentials.get(path)
  if (!byId) {
    byId = new Map()
    pendingConnectCredentials.set(path, byId)
  }
  byId.set(id, { ...next, id })
  clearOpenCodePlanCache()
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
      // Re-read this account's entry under the cross-process lock: another
      // process may have already rotated its single-use refresh token.
      // Pending (unsaved) entries overlay disk in readConnectStore, so a
      // prior persistence failure still wins over the stale disk copy.
      const store = readConnectStore()
      const latest =
        (credential.id
          ? store.credentials.find((e) => e.id === credential.id)
          : undefined) ??
        store.credentials.find((e) => e.refresh === credential.refresh && e.access === credential.access) ??
        readOpenCodeConnectCredential()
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
          'user-agent': resolveOpenCodeUserAgent(),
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

async function revokeCredentialTokens(credential: OpenCodeConnectCredential): Promise<void> {
  let server: string | undefined
  try {
    server = validateStoredServer(credential.server)
  } catch {
    server = undefined
  }
  if (!server) return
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
          'user-agent': resolveOpenCodeUserAgent(),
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

/** Revoke and remove one account by id (panel manage step). */
export async function revokeOpenCodeConnectCredentialById(id: string): Promise<boolean> {
  const store = readConnectStore()
  const credential = store.credentials.find((e) => e.id === id)
  if (!credential) return false
  await revokeCredentialTokens(credential)
  return removeOpenCodeConnectCredential(id)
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
              'user-agent': resolveOpenCodeUserAgent(),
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
