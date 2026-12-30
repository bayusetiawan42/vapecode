import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openHopStateDir } from './identity.js'
import { tryAcquirePidFileLock } from './fileLock.js'
import { getGlobalConfig } from '../../utils/settings/config.js'

/**
 * Cross-user shared burn list ("openhop Turbo" protocol), a port of the
 * reference OpenHop's src/turbo.py.
 *
 * When this machine hits OpenCode's free limit on a WARP / Tor / VPN exit it
 * reports that exit to openhop.cfd through the exit itself. The service keeps
 * only a day-salted hash of the address (never the address) until OpenCode's
 * daily reset (01:05 UTC), and every OpenHop user can download that list so a
 * fresh egress selection skips addresses other users already used up today
 * instead of spending a request to discover it.
 *
 * Wire contract (shared with the reference client):
 *   POST /api/turbo/hit      {mode, inst, expect, at, since}
 *   GET  /api/turbo/list?since=<cursor>
 * Entries are rows [hash16, utcDay, mode, at].
 *
 * Route rule: every request MUST leave through the egress it is about (the
 * service checks the connecting address against `expect`); if no proxy route
 * is available nothing is sent. Custom proxies are never reported.
 */

const DEFAULT_SERVICE_URL = 'https://openhop.cfd'
const SHARED_MODES = new Set(['warp', 'tor', 'vpn'])
// 15 min like the reference: its list rides the notices feed refreshed
// every 900s, and MIN_ASK_GAP forbids asking more often than that. A 90-min
// cadence left the local list up to 90 min stale against blocks other users
// burned in the meantime.
const SYNC_EVERY_MS = 15 * 60_000
const MIN_ASK_GAP_MS = 15 * 60_000
const PAUSE_AFTER_MS = 30 * 60_000
const BACKOFF_FIRST_MS = 5 * 60_000
const BACKOFF_MAX_MS = 2 * 3600_000
const BACKOFF_JITTER = 0.2
const RESET_AFTER_MIDNIGHT_SECONDS = 3900 // 01:05 UTC, like the reference next_free_reset
const REQUEST_TIMEOUT_S = 6
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const STATE_FILE = 'openhop-shared-burn.json'
const LOCK_FILE = 'openhop-shared-burn.lock'
const STATE_RECHECK_MS = 250
// A block whose report just failed is not POSTed again until this elapses:
// concurrent 429s from the same exit would otherwise pile identical hits on
// the service (the live service answers 404 while paused).
const REPORT_FAIL_COOLDOWN_MS = 60_000
// Mirrors the reference client's UA so the shared service identifies the
// protocol the same way it does for OpenHop installs.
const CLIENT_UA = 'openhop/4.1.4'

export interface SharedBurnStatus {
  enabled: boolean
  state: 'on' | 'paused' | 'starting' | 'off'
  listed: number
  skippedToday: number
  reportedToday: number
  skippedTotal: number
  reportedTotal: number
  synced: number
  lastOk: number
}

type SharedBurnRow = [day: string, mode: string, at: number]

interface SharedBurnCounters {
  skipped?: number
  reported?: number
}

interface SharedBurnState {
  /** Random per-install id (32 hex), only used by the service to cap reports. */
  inst: string
  entries: Record<string, SharedBurnRow>
  next?: number
  total?: number
  synced?: number
  lastOk?: number
  lastAsk?: number
  fails?: number
  retryAt?: number
  today?: { day?: string; skipped?: number; reported?: number }
  totals?: SharedBurnCounters
}

// --------------------------------------------------------------------- enable

export function isOpenHopSharedBurnDisabled(): boolean {
  return (
    process.env.VAPECODE_OPENHOP_DISABLE === '1' ||
    process.env.VAPECODE_OPENHOP_DISABLE === 'true'
  )
}

const SHARED_BURN_ENV = 'VAPECODE_OPENHOP_SHARED_BURN'

/** User switch: config `openhopSharedBurn` (default true), env overrides. */
export function isSharedBurnEnabled(): boolean {
  if (isOpenHopSharedBurnDisabled()) return false
  const raw = process.env[SHARED_BURN_ENV]?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  // Tests run without the user's config: default off unless opted in, so no
  // unit test ever spawns curl against the live service.
  if (process.env.NODE_ENV === 'test') return false
  try {
    return getGlobalConfig().openhopSharedBurn !== false
  } catch {
    // Config unreadable (standalone scripts): stay off; env opts in.
    return false
  }
}

function serviceUrl(): string {
  const raw =
    process.env.VAPECODE_OPENHOP_SHARED_BURN_URL?.trim() ||
    process.env.OPENHOP_TURBO_URL?.trim() ||
    DEFAULT_SERVICE_URL
  return raw.replace(/\/+$/, '')
}

// ------------------------------------------------------------- address keys

function parseIpv4(value: string): string | undefined {
  const parts = value.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined
  return octets.join('.')
}

function expandIpv6(value: string): number[] | undefined {
  let work = value
  const lastColon = work.lastIndexOf(':')
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const mapped = parseIpv4(work.slice(lastColon + 1))
    if (!mapped) return undefined
    const octets = mapped.split('.').map(Number)
    const high = ((octets[0] << 8) | octets[1]).toString(16)
    const low = ((octets[2] << 8) | octets[3]).toString(16)
    work = `${work.slice(0, lastColon + 1)}${high}:${low}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return undefined
  const splitSide = (side: string): string[] | undefined => {
    if (!side) return []
    const groups = side.split(':')
    if (groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return undefined
    return groups
  }
  const left = splitSide(halves[0])
  if (!left) return undefined
  if (halves.length === 1) {
    if (left.length !== 8) return undefined
    return left.map(group => Number.parseInt(group, 16))
  }
  const right = splitSide(halves[1])
  if (!right) return undefined
  const missing = 8 - left.length - right.length
  if (missing < 1) return undefined
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  return groups.map(group => Number.parseInt(group, 16))
}

/**
 * Canonical address exactly as the reference `turbo.canon()` writes it:
 * IPv4 itself, IPv6 first four groups unpadded + "::/64". Accepts raw
 * addresses and vapecode's normalized ledger keys (padded + trailing "::").
 */
export function sharedBurnCanon(address: string | undefined): string {
  const clean = (address ?? '')
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split('%')[0]
    .toLowerCase()
  if (!clean) return ''
  if (!clean.includes(':')) return parseIpv4(clean) ?? ''
  const groups = expandIpv6(clean)
  if (!groups) return ''
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`
  }
  const firstFour = groups.slice(0, 4).map(group => group.toString(16))
  return `${firstFour.join(':')}::/64`
}

export function sharedBurnUtcDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

/** Epoch seconds when entries from this UTC day stop counting (01:05 UTC next day). */
export function sharedBurnDayExpiry(day: string): number {
  const start = Date.parse(`${day}T00:00:00Z`)
  if (!Number.isFinite(start)) return 0
  return start / 1000 + 86400 + RESET_AFTER_MIDNIGHT_SECONDS
}

/** The listed key for an address on a UTC day ('' if it isn't an address). */
export function sharedBurnKey(day: string, address: string): string {
  const canon = sharedBurnCanon(address)
  if (!canon) return ''
  return createHash('sha256').update(`openhop-turbo:${day}:${canon}`).digest('hex').slice(0, 16)
}

// --------------------------------------------------------------- local state

function stateFilePath(): string {
  return join(openHopStateDir(), STATE_FILE)
}

function lockFilePath(): string {
  return join(openHopStateDir(), LOCK_FILE)
}

function stateMtimeMs(): number {
  try {
    return statSync(stateFilePath()).mtimeMs
  } catch {
    return 0
  }
}

function freshInst(): string {
  return randomBytes(16).toString('hex')
}

function emptyState(): SharedBurnState {
  return { inst: freshInst(), entries: {} }
}

function normalizeRow(value: unknown): SharedBurnRow | undefined {
  if (!Array.isArray(value) || value.length < 3) return undefined
  const [day, mode, at] = value as unknown[]
  if (typeof day !== 'string' || !sharedBurnDayExpiry(day)) return undefined
  const atMs = Number(at)
  return [day, String(mode ?? 'w'), Number.isFinite(atMs) ? Math.floor(atMs) : Date.now()]
}

function normalizeState(raw: unknown): SharedBurnState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState()
  const data = raw as Record<string, unknown>
  const inst = typeof data.inst === 'string' && data.inst.length === 32 ? data.inst : freshInst()
  const entries: Record<string, SharedBurnRow> = {}
  if (data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
    for (const [hash, row] of Object.entries(data.entries as Record<string, unknown>)) {
      if (hash.length !== 16) continue
      const normalized = normalizeRow(row)
      if (normalized) entries[hash] = normalized
    }
  }
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const state: SharedBurnState = { inst, entries }
  const next = num(data.next)
  if (next !== undefined) state.next = next
  const total = num(data.total)
  if (total !== undefined) state.total = total
  const synced = num(data.synced)
  if (synced !== undefined) state.synced = synced
  const lastOk = num(data.lastOk)
  if (lastOk !== undefined) state.lastOk = lastOk
  const lastAsk = num(data.lastAsk)
  if (lastAsk !== undefined) state.lastAsk = lastAsk
  const fails = num(data.fails)
  if (fails !== undefined) state.fails = fails
  const retryAt = num(data.retryAt)
  if (retryAt !== undefined) state.retryAt = retryAt
  if (data.today && typeof data.today === 'object' && !Array.isArray(data.today)) {
    const today = data.today as Record<string, unknown>
    const parsed: { day?: string; skipped?: number; reported?: number } = {}
    if (typeof today.day === 'string') parsed.day = today.day
    const skipped = num(today.skipped)
    if (skipped !== undefined) parsed.skipped = skipped
    const reported = num(today.reported)
    if (reported !== undefined) parsed.reported = reported
    state.today = parsed
  }
  if (data.totals && typeof data.totals === 'object' && !Array.isArray(data.totals)) {
    const totals = data.totals as Record<string, unknown>
    const parsed: SharedBurnCounters = {}
    const skipped = num(totals.skipped)
    if (skipped !== undefined) parsed.skipped = skipped
    const reported = num(totals.reported)
    if (reported !== undefined) parsed.reported = reported
    state.totals = parsed
  }
  pruneEntries(state, Date.now())
  return state
}

function readDiskState(): SharedBurnState {
  try {
    const path = stateFilePath()
    if (!existsSync(path)) return emptyState()
    return normalizeState(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    // A corrupt cache only costs one sync, never a crash.
    return emptyState()
  }
}

let cached: SharedBurnState | undefined
let cachedMtimeMs = 0
let cachedCheckedAt = 0

function loadState(): SharedBurnState {
  if (cached) {
    const now = Date.now()
    if (now - cachedCheckedAt >= STATE_RECHECK_MS) {
      cachedCheckedAt = now
      const currentMtime = stateMtimeMs()
      if (currentMtime !== cachedMtimeMs) {
        cached = readDiskState()
        cachedMtimeMs = currentMtime
      }
    }
    return cached
  }
  cached = readDiskState()
  cachedMtimeMs = stateMtimeMs()
  cachedCheckedAt = Date.now()
  return cached
}

function pruneEntries(state: SharedBurnState, nowMs: number): void {
  const nowSec = nowMs / 1000
  for (const [hash, row] of Object.entries(state.entries)) {
    if (sharedBurnDayExpiry(row[0]) <= nowSec) delete state.entries[hash]
  }
}

function mergeCounters(target: SharedBurnState, source: SharedBurnState): void {
  if (!target.totals && !source.totals) return
  const out: SharedBurnCounters = { ...(target.totals ?? {}) }
  for (const key of ['skipped', 'reported'] as const) {
    const a = out[key] ?? 0
    const b = source.totals?.[key] ?? 0
    if (a || b) out[key] = Math.max(a, b)
  }
  target.totals = out
}

function saveState(state: SharedBurnState, mergeFromDisk = true): void {
  const release = tryAcquirePidFileLock(lockFilePath())
  if (!release) return
  try {
    mkdirSync(openHopStateDir(), { recursive: true })
    let toWrite = state
    if (mergeFromDisk) {
      const disk = readDiskState()
      pruneEntries(state, Date.now())
      // Keep peer entries this process has not seen yet; ours win on conflict.
      for (const [hash, row] of Object.entries(disk.entries)) {
        if (!state.entries[hash]) state.entries[hash] = row
      }
      mergeCounters(state, disk)
      if (state.next === undefined && disk.next !== undefined) state.next = disk.next
      if (state.total === undefined && disk.total !== undefined) state.total = disk.total
      toWrite = state
    }
    const tmp = `${stateFilePath()}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(toWrite))
    try {
      renameSync(tmp, stateFilePath())
    } catch {
      // Windows can refuse replacing an open file: fall back to a direct write.
      writeFileSync(stateFilePath(), JSON.stringify(toWrite))
    }
    if (cached === toWrite) {
      cachedMtimeMs = stateMtimeMs()
      cachedCheckedAt = Date.now()
    }
  } catch {
    // Best effort: in-memory state still guards this process.
  } finally {
    release()
  }
}

function bumpToday(state: SharedBurnState, name: 'skipped' | 'reported', nowMs: number): void {
  const day = sharedBurnUtcDay(nowMs)
  const today =
    state.today && state.today.day === day ? state.today : ({ day } as { day?: string; skipped?: number; reported?: number })
  today[name] = (today[name] ?? 0) + 1
  state.today = today
  const totals: SharedBurnCounters = { ...(state.totals ?? {}) }
  totals[name] = (totals[name] ?? 0) + 1
  state.totals = totals
}

// ------------------------------------------------------------------ backoff

function backoffWaitMs(fails: number, rand: number = Math.random()): number {
  if (fails <= 0) return 0
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.min(fails - 1, 10))
  return base * (1 - BACKOFF_JITTER + 2 * BACKOFF_JITTER * rand)
}

function backingOff(state: SharedBurnState, nowMs: number): boolean {
  const fails = state.fails ?? 0
  if (fails <= 0) return false
  let retryAt = state.retryAt
  if (typeof retryAt !== 'number') retryAt = (state.lastAsk ?? 0) + backoffWaitMs(fails, 0.5)
  retryAt = Math.min(retryAt, (state.lastAsk ?? 0) + BACKOFF_MAX_MS * (1 + BACKOFF_JITTER))
  return nowMs < retryAt
}

function markFailed(state: SharedBurnState, _why: string, nowMs: number): void {
  const fails = (state.fails ?? 0) + 1
  state.fails = fails
  state.retryAt = nowMs + backoffWaitMs(fails)
}

function serverTrouble(status: number): boolean {
  // 404 counts too: the live service answers the write route with 404 while
  // paused, and retrying it on every 429 just spams the log. Treating it as
  // trouble routes it into the same backoff as 5xx / no-answer.
  return status === 0 || status === 404 || status === 429 || status >= 500
}

function mergeBody(state: SharedBurnState, body: Record<string, unknown>, nowMs: number): void {
  if (body.full) state.entries = {}
  const rows = Array.isArray(body.entries) ? body.entries : []
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 4) continue
    const [hash, day, mode, at] = row as unknown[]
    if (typeof hash !== 'string' || hash.length !== 16) continue
    if (typeof day !== 'string' || !sharedBurnDayExpiry(day)) continue
    const atMs = Number(at)
    state.entries[hash] = [day, String(mode ?? 'w'), Number.isFinite(atMs) ? Math.floor(atMs) : nowMs]
  }
  const nextRaw = Number(body.next)
  if (Number.isFinite(nextRaw)) state.next = Math.floor(nextRaw)
  const totalRaw = Number(body.total)
  state.total =
    Number.isFinite(totalRaw) && totalRaw >= 0 ? Math.floor(totalRaw) : Object.keys(state.entries).length
  state.synced = nowMs
  state.lastOk = nowMs
  state.fails = 0
  delete state.retryAt
  pruneEntries(state, nowMs)
}

// ------------------------------------------------------------------ network

function routeFlags(proxyAddress?: string): string[] | undefined {
  const rawRoute = process.env.VAPECODE_OPENHOP_SHARED_BURN_ROUTE?.trim().toLowerCase()
  if (rawRoute === 'direct') return ['--noproxy', '*']
  if (rawRoute === 'none' || rawRoute === 'off' || rawRoute === '0') return undefined
  const proxy = (
    proxyAddress ||
    process.env.VAPECODE_OPENHOP_SHARED_BURN_SOCKS ||
    ''
  ).trim()
  if (!proxy) return undefined
  // VPN mode: the exit is the VPN itself; curl binds to the adapter address
  // when one is known and avoids any proxy.
  if (proxy.startsWith('vpn://')) {
    const bind = proxy.slice('vpn://'.length).trim()
    if (bind && bind !== 'auto' && net.isIP(bind) !== 0) {
      return ['--interface', bind, '--noproxy', '*']
    }
    return ['--noproxy', '*']
  }
  // Always through the exit (the service verifies the source address against
  // the reported hash). `--noproxy ""` overrides any NO_PROXY env for curl.
  return ['-x', `socks5h://${proxy}`, '--noproxy', '']
}

function curlBinary(): string {
  const override = process.env.VAPECODE_CURL_BIN?.trim()
  if (override) return override
  return process.platform === 'win32' ? 'curl.exe' : 'curl'
}

function requestJson(
  method: 'GET' | 'POST',
  path: string,
  body: Record<string, unknown> | undefined,
  proxyAddress?: string,
  timeoutSeconds: number = REQUEST_TIMEOUT_S,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routeFlags(proxyAddress)
  if (!route) return Promise.resolve({ status: 0, body: {} })
  const args = [
    '-q',
    ...route,
    '-s',
    '-m',
    String(Math.max(1, Math.ceil(timeoutSeconds))),
    '-A',
    CLIENT_UA,
    '-w',
    '\n%{http_code}',
    '-X',
    method,
  ]
  if (body !== undefined) {
    args.push('-H', 'Content-Type: application/json', '--data-binary', JSON.stringify(body))
  }
  args.push(`${serviceUrl()}${path}`)
  return new Promise(resolve => {
    execFile(
      curlBinary(),
      args,
      {
        timeout: (timeoutSeconds + 3) * 1000,
        windowsHide: true,
        maxBuffer: MAX_RESPONSE_BYTES,
      },
      (error, stdout) => {
        const out = String(stdout ?? '').replace(/\r?\n$/, '')
        const split = out.lastIndexOf('\n')
        const code = Number((split >= 0 ? out.slice(split + 1) : '').trim())
        if (!Number.isFinite(code) || code <= 0) {
          resolve({ status: 0, body: {} })
          return
        }
        const text = split >= 0 ? out.slice(0, split) : ''
        let parsed: unknown = {}
        try {
          parsed = text ? JSON.parse(text) : {}
        } catch {
          parsed = {}
        }
        resolve({
          status: code,
          body: parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {},
        })
        void error
      },
    )
  })
}

// -------------------------------------------------------------- public reads

export function sharedBurnListedAmong(addresses: string[], now: number = Date.now()): string[] {
  if (!isSharedBurnEnabled() || addresses.length === 0) return []
  const state = loadState()
  const hashes = Object.keys(state.entries)
  if (hashes.length === 0) return []
  const nowSec = now / 1000
  const days = [
    ...new Set(
      hashes
        .map(hash => state.entries[hash]?.[0])
        .filter((day): day is string => typeof day === 'string' && sharedBurnDayExpiry(day) > nowSec),
    ),
  ]
  if (days.length === 0) return []
  return addresses.filter(address => {
    if (!address) return false
    return days.some(day => {
      const key = sharedBurnKey(day, address)
      return key !== '' && Object.prototype.hasOwnProperty.call(state.entries, key)
    })
  })
}

/** True when another OpenHop user already hit the free limit on this address today. */
export function sharedBurnListed(address: string | undefined, now: number = Date.now()): boolean {
  if (!address) return false
  return sharedBurnListedAmong([address], now).length > 0
}

/** Number of live (not yet expired) shared entries in the local copy. */
export function sharedBurnLiveCount(now: number = Date.now()): number {
  const state = loadState()
  const nowSec = now / 1000
  let count = 0
  for (const row of Object.values(state.entries)) {
    if (sharedBurnDayExpiry(row[0]) > nowSec) count += 1
  }
  return count
}

export function noteSharedBurnSkip(n: number = 1, now: number = Date.now()): void {
  if (!Number.isFinite(n) || n <= 0) return
  const state = loadState()
  for (let i = 0; i < Math.floor(n); i++) bumpToday(state, 'skipped', now)
  saveState(state)
}

// ------------------------------------------------------------- public writes

export async function sharedBurnSync(
  mode: string,
  proxyAddress?: string,
  force = false,
): Promise<boolean> {
  if (!SHARED_MODES.has(mode) || !isSharedBurnEnabled()) return false
  const now = Date.now()
  const state = loadState()
  const age = now - (state.synced ?? 0)
  if (!force && age < SYNC_EVERY_MS) return true
  if (backingOff(state, now)) return false
  if (
    state.lastAsk !== undefined &&
    now - state.lastAsk >= 0 &&
    now - state.lastAsk < MIN_ASK_GAP_MS
  ) {
    return (state.synced ?? 0) > 0 && age < SYNC_EVERY_MS
  }
  if (!routeFlags(proxyAddress)) return false
  const hasEntries = Object.keys(state.entries).length > 0
  const since = hasEntries ? Math.floor(state.next ?? 0) : 0
  state.lastAsk = now
  saveState(state)
  const result = await requestJson('GET', `/api/turbo/list?since=${since}`, undefined, proxyAddress)
  const current = loadState()
  const nowAfter = Date.now()
  if (result.status === 200 && result.body.ok) {
    mergeBody(current, result.body, nowAfter)
    saveState(current)
    return true
  }
  if (serverTrouble(result.status)) markFailed(current, `list ${result.status || 'no answer'}`, nowAfter)
  saveState(current)
  return result.status === 200
}

/**
 * Tell the shared service this exit just hit the free limit. Must be called
 * BEFORE the egress changes, because the request itself goes through that
 * exit. Returns [stored-or-already-listed, short reason].
 */
// In-flight hit reports keyed by day-salted hash, so concurrent 429s from the
// same exit share one POST instead of stacking identical reports. Entries are
// dropped when the report settles; failures leave a short per-block cooldown.
const inflightReports = new Map<string, Promise<[boolean, string]>>()
const failedReportAt = new Map<string, number>()

export async function reportSharedBurnHit(
  mode: string,
  block: string,
  proxyAddress?: string,
  atMs: number = Date.now(),
): Promise<[boolean, string]> {
  if (!SHARED_MODES.has(mode)) return [false, 'mode']
  if (!isSharedBurnEnabled()) return [false, 'off']
  const canon = sharedBurnCanon(block)
  if (!canon) return [false, 'no exit address']
  const now = Date.now()
  const at = Math.min(now, Math.max(now - 600_000, atMs))
  const reportKey = sharedBurnKey(sharedBurnUtcDay(at), block)
  const inflight = inflightReports.get(reportKey)
  if (inflight) return inflight
  const lastFailedAt = failedReportAt.get(reportKey) ?? 0
  if (lastFailedAt > 0 && now - lastFailedAt < REPORT_FAIL_COOLDOWN_MS) {
    return [false, 'recently failed for this exit']
  }
  const state = loadState()
  if (backingOff(state, now)) return [false, "openhop.cfd didn't answer a moment ago (backing off)"]
  if (!routeFlags(proxyAddress)) return [false, 'no way to send it through the exit']
  const hasEntries = Object.keys(state.entries).length > 0
  const body = {
    mode,
    inst: state.inst,
    expect: reportKey,
    at: Math.floor(at),
    since: hasEntries ? Math.floor(state.next ?? 0) : 0,
  }
  const promise = (async (): Promise<[boolean, string]> => {
    const result = await requestJson('POST', '/api/turbo/hit', body, proxyAddress)
    const current = loadState()
    const nowAfter = Date.now()
    if (result.status === 200 && result.body.ok) {
      mergeBody(current, result.body, nowAfter)
      bumpToday(current, 'reported', nowAfter)
      saveState(current)
      failedReportAt.delete(reportKey)
      return [true, result.body.stored ? 'listed' : 'already listed']
    }
    // Keep the numeric status even when the server sends a code: the live
    // service answers 404 with an empty body, and "404" alone hid that.
    const code = typeof result.body.code === 'string' ? result.body.code : ''
    const reason = code ? `${result.status || 'no answer'} ${code}` : String(result.status || 'no answer')
    failedReportAt.set(reportKey, nowAfter)
    if (serverTrouble(result.status)) markFailed(current, `report ${reason}`, nowAfter)
    saveState(current)
    return [false, reason]
  })()
  inflightReports.set(reportKey, promise)
  try {
    return await promise
  } finally {
    if (inflightReports.get(reportKey) === promise) inflightReports.delete(reportKey)
  }
}

export function sharedBurnStatus(now: number = Date.now()): SharedBurnStatus {
  const enabled = isSharedBurnEnabled()
  const state = loadState()
  const nowSec = now / 1000
  const listed = Object.values(state.entries).filter(row => sharedBurnDayExpiry(row[0]) > nowSec).length
  const today =
    state.today && state.today.day === sharedBurnUtcDay(now) ? state.today : {}
  const lastOk = state.lastOk ?? 0
  const fails = state.fails ?? 0
  let status: SharedBurnStatus['state']
  if (!enabled) {
    status = 'off'
  } else if (!lastOk) {
    status = fails >= 1 ? 'paused' : 'starting'
  } else if (now - lastOk > PAUSE_AFTER_MS && fails >= 1) {
    status = 'paused'
  } else {
    status = 'on'
  }
  return {
    enabled,
    state: status,
    listed: status === 'on' ? Math.max(listed, state.total ?? 0) : listed,
    skippedToday: today.skipped ?? 0,
    reportedToday: today.reported ?? 0,
    skippedTotal: state.totals?.skipped ?? 0,
    reportedTotal: state.totals?.reported ?? 0,
    synced: state.synced ?? 0,
    lastOk,
  }
}

/** Clear the cached shared list (OpenHop cache reset). Keeps the install id. */
export function resetSharedBurnState(): void {
  const current = cached ?? loadState()
  cached = { inst: current.inst, entries: {}, totals: { skipped: 0, reported: 0 } }
  cachedMtimeMs = 0
  cachedCheckedAt = Date.now()
  saveState(cached, false)
  cachedMtimeMs = stateMtimeMs()
  cachedCheckedAt = Date.now()
}
