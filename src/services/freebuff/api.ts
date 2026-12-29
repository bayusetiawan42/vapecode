import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { freebuffRootDir } from './login.js'

/**
 * Freebuff model catalog + session admission helpers for the API at
 * www.codebuff.com (same backend as the Codebuff/Freebuff CLI).
 *
 * - GET  /api/v1/freebuff/models            (Bearer token; catalog protocol 1)
 * - POST /api/v1/freebuff/session/admission (Bearer token + x-freebuff-model)
 * - POST /api/v1/chat/completions           (OpenAI-compatible, Bearer token)
 *
 * Catalog rows carry an opaque per-account `handle`; chats/admission send the
 * handle, while persisted model ids use the row's stable `key`.
 */

export const FREEBUFF_PROVIDER_ID = 'freebuff'
export const FREEBUFF_API_BASE = 'https://www.codebuff.com/api/v1'
export const FREEBUFF_WEB_BASE = 'https://www.codebuff.com'

export interface FreebuffCatalogRow {
  key: string
  handle: string
  displayName?: string
  tagline?: string
  access?: 'open' | 'locked'
  premium?: boolean
  contextWindow?: number
  efforts?: string[]
  defaultEffort?: string
  vision?: boolean
}

export interface FreebuffCatalogSnapshot {
  version: 1
  fetchedAt: number
  fetchId?: string
  rows: FreebuffCatalogRow[]
}

export interface FreebuffFallbackModel {
  id: string
  name: string
  context: number
}

/** Built-in picks used before the first catalog sync (and for limited access). */
export const FREEBUFF_FALLBACK_MODELS: FreebuffFallbackModel[] = [
  { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4.1 Flash', context: 128_000 },
  { id: 'deepseek/deepseek-v4-flash-fast', name: 'DeepSeek V4.1 Flash Fast', context: 128_000 },
  { id: 'mimo/mimo-v2.5', name: 'MiMo 2.5', context: 128_000 },
  { id: 'upstage/solar-pro4', name: 'Solar Pro 4', context: 128_000 },
  { id: 'upstage/solar-mini4', name: 'Solar Mini 4', context: 128_000 },
]

export class FreebuffApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'FreebuffApiError'
  }
}

function cacheFile(): string {
  return join(freebuffRootDir(), 'cache', 'freebuff-models.json')
}

export function getFreebuffCatalogCache(): FreebuffCatalogSnapshot | null {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile(), 'utf8')) as FreebuffCatalogSnapshot
    if (!parsed || !Array.isArray(parsed.rows)) return null
    return parsed
  } catch {
    return null
  }
}

function saveCatalogCache(snapshot: FreebuffCatalogSnapshot): void {
  try {
    mkdirSync(join(freebuffRootDir(), 'cache'), { recursive: true })
    writeFileSync(cacheFile(), JSON.stringify(snapshot, null, 2))
  } catch {
    // Cache write is best-effort.
  }
}

interface FreebuffDeviceKeyRecord {
  version: 1
  publicKey: string
  privateKey: string
  registrations: Record<string, string>
}

interface FreebuffAuthInfo {
  authToken?: string
  userId?: string
}

function deviceKeyFile(): string {
  return join(freebuffRootDir(), 'freebuff-device-key.json')
}

function readAuthInfo(): FreebuffAuthInfo {
  try {
    const parsed = JSON.parse(readFileSync(join(freebuffRootDir(), 'freebuff-auth.json'), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function loadOrCreateDeviceKey(): FreebuffDeviceKeyRecord {
  const path = deviceKeyFile()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as FreebuffDeviceKeyRecord
    if (
      parsed?.version === 1 &&
      typeof parsed.publicKey === 'string' &&
      typeof parsed.privateKey === 'string'
    ) {
      if (!parsed.registrations || typeof parsed.registrations !== 'object') parsed.registrations = {}
      return parsed
    }
  } catch {}
  const pair = generateKeyPairSync('ed25519')
  const publicDer = pair.publicKey.export({ format: 'der', type: 'spki' })
  const privateDer = pair.privateKey.export({ format: 'der', type: 'pkcs8' })
  const record: FreebuffDeviceKeyRecord = {
    version: 1,
    publicKey: Buffer.from(publicDer.subarray(publicDer.length - 32)).toString('base64url'),
    privateKey: Buffer.from(privateDer).toString('base64url'),
    registrations: {},
  }
  saveDeviceKey(record)
  return record
}

function saveDeviceKey(record: FreebuffDeviceKeyRecord): void {
  try {
    const path = deviceKeyFile()
    mkdirSync(freebuffRootDir(), { recursive: true })
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(path, 0o600)
      } catch {}
    }
  } catch {}
}

function deviceScope(token: string, apiHost: string): string {
  const info = readAuthInfo()
  if (info.userId && info.authToken === token) return `${apiHost} user:${info.userId}`
  const digest = createHash('sha256').update(token).digest('hex').slice(0, 32)
  return `${apiHost} token:${digest}`
}

async function ensureDeviceRegistration(
  token: string,
  apiHost: string,
  record: FreebuffDeviceKeyRecord,
): Promise<string | undefined> {
  const scope = deviceScope(token, apiHost)
  const known = record.registrations[scope]
  if (known) return known
  try {
    const res = await fetch(`${apiHost}/api/v1/freebuff/device-keys`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ publicKey: record.publicKey, client: 'cli' }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return undefined
    const body = (await res.json().catch(() => null)) as { keyId?: unknown } | null
    if (typeof body?.keyId !== 'string' || !body.keyId) return undefined
    record.registrations[scope] = body.keyId
    saveDeviceKey(record)
    return body.keyId
  } catch {
    return undefined
  }
}

function bodyBytes(body: string | Uint8Array | ArrayBuffer | null | undefined): Uint8Array {
  if (body === null || body === undefined) return new Uint8Array(0)
  if (typeof body === 'string') return new TextEncoder().encode(body)
  return body instanceof Uint8Array ? body : new Uint8Array(body)
}

/**
 * Add the three device-signing headers (`x-freebuff-device-key`, `-ts`, `-sig`)
 * to an outgoing catalog/session/completions request. The signature covers the
 * method, path, timestamp, sha256 of the exact body bytes and the catalog fetch id.
 */
export async function addFreebuffDeviceHeaders(
  headers: Headers,
  token: string,
  request: {
    method: string
    url: string
    body?: string | Uint8Array | ArrayBuffer | null
    fetchId?: string
  },
): Promise<void> {
  let origin: string
  let pathname: string
  try {
    const parsed = new URL(request.url)
    origin = parsed.origin
    pathname = parsed.pathname
  } catch {
    return
  }
  const record = loadOrCreateDeviceKey()
  const keyId = await ensureDeviceRegistration(token, origin, record)
  if (!keyId) return
  try {
    const timestampMs = Date.now()
    const digest = createHash('sha256').update(bodyBytes(request.body)).digest('hex')
    const payload = [
      'freebuff-device-v1',
      request.method.toUpperCase(),
      pathname,
      String(timestampMs),
      digest,
      request.fetchId ?? '',
    ].join('\n')
    const privateKey = createPrivateKey({
      key: Buffer.from(record.privateKey, 'base64url'),
      format: 'der',
      type: 'pkcs8',
    })
    const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64url')
    headers.set('x-freebuff-device-key', keyId)
    headers.set('x-freebuff-device-ts', String(timestampMs))
    headers.set('x-freebuff-device-sig', signature)
  } catch {
    // Signing is best-effort; the server decides whether it accepts the request.
  }
}

export function freebuffCatalogHeaders(token: string, fetchId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    'x-freebuff-catalog-protocol': '1',
    'x-freebuff-client': 'cli',
    ...(fetchId ? { 'x-freebuff-catalog-fetch': fetchId } : {}),
  }
}

async function parseError(res: Response): Promise<FreebuffApiError> {
  const text = await res.text().catch(() => '')
  let code: string | undefined
  let message = text.slice(0, 300)
  try {
    const json = JSON.parse(text)
    if (typeof json?.error === 'string') code = json.error
    if (typeof json?.message === 'string') message = json.message
  } catch {}
  if (res.status === 401) {
    return new FreebuffApiError(
      'Freebuff session is not valid. Run `vapecode freebuff login` to sign in again.',
      res.status,
      code,
    )
  }
  if (code === 'account_suspended') {
    return new FreebuffApiError(
      `Freebuff account is suspended: ${message}`,
      res.status,
      code,
    )
  }
  return new FreebuffApiError(
    `Freebuff API error (HTTP ${res.status}): ${message || 'request failed'}`,
    res.status,
    code,
  )
}

/** Fetch `/api/v1/freebuff/models` and update the on-disk catalog cache. */
export async function refreshFreebuffCatalog(
  token: string,
  options: { baseUrl?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<FreebuffCatalogSnapshot> {
  const base = (options.baseUrl ?? FREEBUFF_API_BASE).replace(/\/+$/, '')
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const url = `${base}/freebuff/models`
  const headers = new Headers(freebuffCatalogHeaders(token))
  await addFreebuffDeviceHeaders(headers, token, { method: 'GET', url })
  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal,
  })
  if (!res.ok) throw await parseError(res)
  const json: any = await res.json()
  const rawRows: any[] = Array.isArray(json?.rows) ? json.rows : []
  const rows: FreebuffCatalogRow[] = rawRows
    .filter((row) => row && typeof row.key === 'string' && typeof row.handle === 'string')
    .map((row) => ({
      key: row.key,
      handle: row.handle,
      displayName: typeof row.displayName === 'string' ? row.displayName : undefined,
      tagline: typeof row.tagline === 'string' ? row.tagline : undefined,
      access: row.access === 'locked' ? 'locked' : row.access === 'open' ? 'open' : undefined,
      premium: typeof row.premium === 'boolean' ? row.premium : undefined,
      contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : undefined,
      efforts: Array.isArray(row.efforts) ? row.efforts.filter((e: unknown) => typeof e === 'string') : undefined,
      defaultEffort: typeof row.defaultEffort === 'string' ? row.defaultEffort : undefined,
      vision: typeof row.multimodal === 'boolean' ? row.multimodal : undefined,
    }))
  const snapshot: FreebuffCatalogSnapshot = {
    version: 1,
    fetchedAt: Date.now(),
    ...(typeof json?.fetchId === 'string' ? { fetchId: json.fetchId } : {}),
    rows,
  }
  saveCatalogCache(snapshot)
  return snapshot
}

/** Map a persisted model key (or legacy id) to the catalog handle sent on the wire. */
export function freebuffWireModelId(modelID: string): string {
  if (modelID.startsWith('fbm1.')) return modelID
  const rows = getFreebuffCatalogCache()?.rows ?? []
  const byKey = rows.find((row) => row.key === modelID)
  if (byKey) return byKey.handle
  const byHandle = rows.find((row) => row.handle === modelID)
  if (byHandle) return byHandle.handle
  return modelID
}

/** Model records shaped like catalog entries for the model picker. */
export function getFreebuffCatalogModelsForOptions(): Record<string, any> {
  const rows = getFreebuffCatalogCache()?.rows ?? []
  const result: Record<string, any> = {}
  const source = rows.length
    ? rows
        .filter((row) => row.access !== 'locked')
        .map((row) => ({
          id: row.key,
          name: row.displayName ?? row.key,
          context: row.contextWindow ?? 128_000,
          reasoning: Boolean(row.efforts?.length),
          vision: row.vision === true,
        }))
    : FREEBUFF_FALLBACK_MODELS.map((model) => ({
        id: model.id,
        name: model.name,
        context: model.context,
        reasoning: true,
        vision: false,
      }))
  for (const model of source) {
    result[model.id] = {
      id: model.id,
      api: 'chat-completions',
      context: model.context,
      input: 0,
      output: 0,
      inputPrice: 0,
      outputPrice: 0,
      cacheReadPrice: 0,
      cacheWritePrice: 0,
      zeroCost: true,
      free: true,
      reasoning: model.reasoning,
      tools: true,
      temperature: true,
      vision: model.vision,
      reasoningField: 'reasoning_effort',
    }
  }
  return result
}

interface CachedAdmission {
  expiresAt: number
}

const activeAdmissions = new Map<string, CachedAdmission>()
const ADMISSION_TTL_MS = 50 * 60 * 1000

/**
 * Open (or reuse) a Freebuff hour for this token + model handle. The
 * chat-completions gate requires an active session; admission returns the
 * account's live row. Successful admissions are cached briefly so a turn's
 * many model steps share one hour instead of recalling POST each step.
 */
export async function ensureFreebuffSession(
  token: string,
  model: string,
  options: { baseUrl?: string; signal?: AbortSignal; timeoutMs?: number; force?: boolean } = {},
): Promise<void> {
  const handle = freebuffWireModelId(model)
  const cacheKey = `${token.slice(0, 12)}:${handle}`
  const cached = activeAdmissions.get(cacheKey)
  if (!options.force && cached && cached.expiresAt > Date.now()) return

  const base = (options.baseUrl ?? FREEBUFF_API_BASE).replace(/\/+$/, '')
  const fetchId = getFreebuffCatalogCache()?.fetchId
  const endpoint = `${base}/freebuff/session/admission`
  const doAdmit = async (): Promise<Response> => {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      ...freebuffCatalogHeaders(token, fetchId),
      'x-freebuff-model': handle,
      'x-freebuff-wallet-spend-limit': 'session',
      'x-freebuff-client-version': process.env.FREEBUFF_CLIENT_VERSION || '0.2.39',
    })
    await addFreebuffDeviceHeaders(headers, token, { method: 'POST', url: endpoint, body: '', fetchId })
    return fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
    })
  }

  let res = await doAdmit()
  if (res.status === 409 || res.status === 410) {
    // Stale/superseded row: end the cached admission and try once more.
    activeAdmissions.delete(cacheKey)
    res = await doAdmit()
  }
  if (!res.ok) throw await parseError(res)
  let json: any = undefined
  try {
    json = await res.json()
  } catch {}
  if (json && json.status && json.status !== 'active') {
    // e.g. waiting_room_required / model_locked / rate_limited
    const message =
      typeof json.message === 'string'
        ? json.message
        : `Freebuff session not active (${String(json.status)})`
    throw new FreebuffApiError(message, res.status, String(json.status))
  }
  activeAdmissions.set(cacheKey, {
    expiresAt: Date.now() + (typeof json?.expiresAt === 'string' ? Math.max(60_000, Math.min(ADMISSION_TTL_MS, Date.parse(json.expiresAt) - Date.now())) : ADMISSION_TTL_MS),
  })
}

/** Drop cached admissions (tests / logout). */
export function resetFreebuffAdmissions(): void {
  activeAdmissions.clear()
}

interface ActiveRun {
  token: string
  model: string
  runId: string
  clientId: string
  expiresAt: number
}

let activeRun: ActiveRun | undefined
const RUN_TTL_MS = 30 * 60 * 1000

export function freebuffClientVersion(): string {
  return process.env.FREEBUFF_CLIENT_VERSION?.trim() || '0.2.39'
}

/**
 * Start a Codebuff agent run (`base3-free-catalog`) for the catalog-mode
 * completion request. Chat completions rejects a body whose `run_id` is not a
 * live run row. One run is kept per model for 30 minutes.
 */
export async function ensureFreebuffRun(
  token: string,
  modelHandle: string,
  options: { baseUrl?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  if (activeRun && activeRun.token === token && activeRun.model === modelHandle && activeRun.expiresAt > Date.now()) {
    return activeRun.runId
  }
  const base = (options.baseUrl ?? FREEBUFF_API_BASE).replace(/\/+$/, '')
  const url = `${base}/agent-runs`
  const fetchId = getFreebuffCatalogCache()?.fetchId
  const body = JSON.stringify({
    action: 'START',
    agentId: 'base3-free-catalog',
    ancestorRunIds: [],
  })
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...freebuffCatalogHeaders(token, fetchId),
    'x-freebuff-client-version': freebuffClientVersion(),
    'x-freebuff-sse-gzip-recovery': '1',
  })
  await addFreebuffDeviceHeaders(headers, token, { method: 'POST', url, body, fetchId })
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const res = await fetch(url, { method: 'POST', headers, body, signal })
  if (!res.ok) throw await parseError(res)
  const json: any = await res.json().catch(() => ({}))
  const runId = typeof json?.runId === 'string' ? json.runId : ''
  if (!runId) throw new FreebuffApiError('Freebuff did not return a run id', 502, 'no_run_id')
  activeRun = {
    token,
    model: modelHandle,
    runId,
    clientId: randomUUID(),
    expiresAt: Date.now() + RUN_TTL_MS,
  }
  return runId
}

/** `codebuff_metadata` attached to a Freebuff chat completions body. */
export function freebuffCompletionMetadata(): Record<string, string> | undefined {
  if (!activeRun || activeRun.expiresAt <= Date.now()) return undefined
  return {
    run_id: activeRun.runId,
    client_id: activeRun.clientId,
    cost_mode: 'free',
  }
}

export function resetFreebuffRuns(): void {
  activeRun = undefined
}
