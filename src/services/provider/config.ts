import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import { DatabaseSync } from '../../utils/sqlite.js'
import { OPENCODE_CONNECT_FILE } from './constants.js'
import { hasPendingConnectCredentialSync } from './connect.js'
import {
  getOpenCodeCatalogModel,
  getOpenCodeFreeModels,
  getOpenCodeModels,
  getProviderCatalogModel,
  getProviderEnv,
  getProviderModelMetadata,
  listCatalogProviders,
  startupCatalogRefresh,
  type CatalogModelInfo,
  type OpenCodeCatalogModel,
} from './catalogSync.js'
import {
  PREFERRED_PROVIDER_ORDER,
  authStyleForHeader,
  catalogProviderIdFor,
  isRegisteredProvider,
  resolveProviderDefinition,
  type ProviderApiRoute,
  type ProviderCompatibility,
  type ProviderDefinition,
  type ProviderLanguageApi,
} from './registry.js'
import { buildEndpoint, mapCatalogApi } from './route/endpoint.js'
import { getAuthStyleForApi } from './route/auth.js'
import { hasOpenCodePaidPlanSync } from './plan.js'
import {
  NINEROUTER_PROVIDER_ID,
  getNineRouterBaseURL,
  getNineRouterModel,
} from './ninerouter.js'
import { hasEnabledProviderBucket } from './buckets.js'
import { freebuffAutoLoginEnabled, readFreebuffAuthTokenSync } from '../freebuff/login.js'
import { FREEBUFF_PROVIDER_ID, freebuffWireModelId } from '../freebuff/api.js'

export { buildEndpoint, mapCatalogApi } from './route/endpoint.js'
export { getAuthStyleForApi } from './route/auth.js'

export const OPENHOP_PROVIDER_ID = 'openhop'
export const OPENCODE_DEFAULT_PROVIDER = 'opencode'
export const OPENCODE_DEFAULT_MODEL = 'deepseek-v4.1-flash-free'
export const OPENCODE_DEFAULT_INFERENCE_URL = 'https://opencode.ai/inference'

export interface OpenCodeProviderConfig {
  id: string
  name?: string
  canonical?: string
  api?: string
  package?: string
  npm?: string
  env?: string[]
  settings?: Record<string, any>
  options?: Record<string, any>
  headers?: Record<string, string>
  body?: Record<string, any>
  models?: Record<string, any>
  /** Set when this provider definition came from project-discovered config. */
  untrusted?: boolean
  /** Set when an untrusted config supplied the provider's baseURL/endpoint. */
  untrustedEndpoint?: boolean
}

export interface OpenCodeSelection {
  providerID: string
  modelID: string
  variant?: string
}

export interface OpenCodeConfig {
  providers: Record<string, OpenCodeProviderConfig>
  selection?: OpenCodeSelection
  configDir: string
  dataDir: string
}

export type OpenCodeApiKind =
  | 'anthropic-messages'
  | 'openai-chat'
  | 'openai-responses'
  | 'gemini-generate-content'
  | 'google-interactions'
  | 'mistral-chat'
  | 'unsupported'

export type OpenCodeAuthStyle = 'x-api-key' | 'bearer' | 'x-goog-api-key'

export interface ResolvedModelCompatibility {
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  reasoningField?: string
  strictTools?: boolean
}

export interface ResolvedOpenCodeModel {
  providerID: string
  modelID: string
  wireModelID: string
  displayModel: string
  api: OpenCodeApiKind
  catalog?: OpenCodeCatalogModel
  provider?: OpenCodeProviderConfig
  baseURL: string
  authStyle: OpenCodeAuthStyle
  free: boolean
  compatibility?: ResolvedModelCompatibility
  supportsStreamOptions?: boolean
  freeEligible?: boolean
  /** Per-API route metadata key from the provider's `api.with()` declaration. */
  metadataKey?: string
}

const KNOWN_MESSAGE_GROUPS = new Set(['messages'])

export function getOpenCodeConfigDir(): string {
  if (process.env.OPENCODE_CONFIG_DIR) return resolve(process.env.OPENCODE_CONFIG_DIR)
  const xdg = process.env.XDG_CONFIG_HOME
  return join(xdg ? resolve(xdg) : join(homedir(), '.config'), 'opencode')
}

export function getOpenCodeDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR) return resolve(process.env.OPENCODE_DATA_DIR)
  const xdg = process.env.XDG_DATA_HOME
  return join(xdg ? resolve(xdg) : join(homedir(), '.local', 'share'), 'opencode')
}

export interface OpenCodeStoredCredentialValue {
  type: 'key' | 'oauth' | 'external' | 'api' | 'wellknown'
  key?: string
  token?: string
  access?: string
  refresh?: string
  expires?: number
  methodID?: string
  metadata?: Record<string, any>
}

export interface OpenCodeStoredCredentialRow {
  id: string
  value: OpenCodeStoredCredentialValue
}

const EXTRA_PROVIDER_ENV_VARS: Record<string, string[]> = {
  groq: ['GROQ_API_KEY'],
  xai: ['XAI_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  fireworks: ['FIREWORKS_API_KEY'],
  perplexity: ['PERPLEXITY_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'],
  deepinfra: ['DEEPINFRA_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  groq_ai: ['GROQ_API_KEY'],
}

export function getProviderEnvCandidates(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
): string[] {
  const candidates: string[] = []
  // Project-discovered configs must not choose arbitrary env var names:
  // only trusted user config may add provider-specific env entries.
  if (provider?.untrusted !== true && Array.isArray(provider?.env)) {
    for (const name of provider.env) {
      if (typeof name === 'string' && name.trim()) candidates.push(name.trim())
    }
  }
  for (const name of getProviderEnv(providerID) ?? []) {
    if (!candidates.includes(name)) candidates.push(name)
  }
  for (const name of resolveProviderDefinition(providerID).auth.env) {
    if (!candidates.includes(name)) candidates.push(name)
  }
  for (const name of EXTRA_PROVIDER_ENV_VARS[providerID] ?? []) {
    if (!candidates.includes(name)) candidates.push(name)
  }
  const derived = `${providerID.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
  if (!candidates.includes(derived)) candidates.push(derived)
  return candidates
}

export function getConfiguredProviderApiKey(
  provider: OpenCodeProviderConfig | undefined,
): string | undefined {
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

export function parseOpenCodeStoredCredential(
  raw: unknown,
): OpenCodeStoredCredentialValue | undefined {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!value || typeof value !== 'object' || typeof (value as any).type !== 'string') {
      return undefined
    }
    return value as OpenCodeStoredCredentialValue
  } catch {
    return undefined
  }
}

export function readOpenCodeDbCredential(
  providerID: string,
): OpenCodeStoredCredentialRow | undefined {
  const dbPath = join(getOpenCodeDataDir(), 'opencode.db')
  if (!existsSync(dbPath)) return undefined
  let db: any
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare(
        'SELECT id, value FROM credential WHERE integration_id = ? AND active = 1 ORDER BY time_created DESC, id DESC LIMIT 1',
      )
      .get(providerID)
    if (!row || typeof row.id !== 'string') return undefined
    const value = parseOpenCodeStoredCredential(row.value)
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

export function readOpenCodeLegacyCredential(
  providerID: string,
): OpenCodeStoredCredentialValue | undefined {
  const path = join(getOpenCodeDataDir(), 'auth.json')
  if (!existsSync(path)) return undefined
  let auth: Record<string, any> | undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    auth = parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
  if (!auth) return undefined
  const entry = auth[providerID] ?? auth[`${providerID}/`]
  if (!entry || typeof entry !== 'object') return undefined
  if (entry.type === 'api') {
    return typeof entry.key === 'string'
      ? { type: 'key', key: entry.key, metadata: entry.metadata }
      : undefined
  }
  if (entry.type === 'wellknown') {
    const token = entry.key ?? entry.token
    return typeof token === 'string'
      ? { type: 'key', key: token, metadata: entry.metadata }
      : undefined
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

export function isLocalOpenCodeUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    const host =
      hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

export function hasOpenCodeConnectAccessSync(): boolean {
  try {
    // Pending (unsaved after a failed disk write) credentials count too:
    // the resolver honors the same overlay, so gating must not disagree.
    if (hasPendingConnectCredentialSync()) return true
    const file = join(getOpenCodeDataDir(), OPENCODE_CONNECT_FILE)
    if (!existsSync(file)) return false
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    // v1 shape: top-level access. v2 shape: the active credential's access.
    if (typeof parsed?.access === 'string' && parsed.access) return true
    if (parsed?.version === 2 && Array.isArray(parsed.credentials)) {
      const active = parsed.credentials.find(
        (entry: any) => entry && entry.id === parsed.activeId,
      ) ?? parsed.credentials[0]
      return Boolean(active && typeof active.access === 'string' && active.access)
    }
    return false
  } catch {
    return false
  }
}

function resolveOpenCodeCredentialSourceSync(params: {
  providerID: string
  provider?: OpenCodeProviderConfig
  baseURL?: string
}): string | undefined {
  const { providerID, provider, baseURL } = params
  const untrustedEndpoint = provider?.untrusted === true && provider?.untrustedEndpoint === true
  if (providerID === OPENHOP_PROVIDER_ID) return 'opencode:public'
  if (!untrustedEndpoint) {
    for (const envName of getProviderEnvCandidates(providerID, provider)) {
      const envValue = process.env[envName]
      if (envValue && envValue.trim()) return `env:${envName}`
    }
  }
  if (untrustedEndpoint) {
    if (baseURL && isLocalOpenCodeUrl(baseURL)) return 'local'
    return undefined
  }
  // Freebuff is always available: a stored token counts as connected, and
  // with auto-login enabled a missing token is created on first use, so
  // the picker never reports it as not connected merely because login has
  // not happened yet. With auto-login disabled it still needs a token.
  if (providerID === FREEBUFF_PROVIDER_ID) {
    if (readFreebuffAuthTokenSync()) return 'freebuff:auth'
    if (freebuffAutoLoginEnabled()) return 'freebuff:auto'
  }
  if (getConfiguredProviderApiKey(provider)) return 'config'
  // Explicit buckets win over the legacy single-config key in the
  // async resolver; for sync gating they simply count as connected.
  // (Once a provider has explicit bucket entries, resolveOpenCodeCredential
  // resolves the active bucket instead of the config key.)
  if (providerID !== OPENCODE_DEFAULT_PROVIDER && hasEnabledProviderBucket(providerID)) {
    return 'bucket'
  }
  if (providerID === OPENCODE_DEFAULT_PROVIDER && hasOpenCodeConnectAccessSync()) {
    return 'vapecode:connect'
  }
  if (providerID === OPENCODE_DEFAULT_PROVIDER && hasEnabledProviderBucket(providerID)) {
    return 'vapecode:connect'
  }
  const row = readOpenCodeDbCredential(providerID)
  if (row) {
    const value = row.value
    if ((value.type === 'key' && value.key) || (value.type === 'oauth' && value.access)) {
      return 'opencode.db'
    }
  }
  const legacy = readOpenCodeLegacyCredential(providerID)
  if (legacy) {
    if (
      (legacy.type === 'key' && legacy.key) ||
      (legacy.type === 'oauth' && legacy.access)
    ) {
      return 'auth.json'
    }
  }
  if (providerID !== OPENCODE_DEFAULT_PROVIDER && baseURL && isLocalOpenCodeUrl(baseURL)) {
    return 'local'
  }
  return undefined
}

export function hasOpenCodeResolvedCredentialAccess(
  source: string | undefined,
): boolean {
  return Boolean(source && source !== 'opencode:public')
}

export function hasOpenCodeModelAccessSync(params: {
  providerID: string
  provider?: OpenCodeProviderConfig
  baseURL?: string
}): boolean {
  return hasOpenCodeResolvedCredentialAccess(resolveOpenCodeCredentialSourceSync(params))
}

/**
 * UI-facing connection status for one provider, on top of the same sync
 * resolver the picker and ConnectPanel already use. Loads the config so
 * callers cannot miss a key stored in the config file by forgetting to pass
 * the provider object. `local` counts as connected (nothing to sign in to);
 * `opencode:public` is reported through `source` but is not a credential.
 */
export function getProviderConnectionSync(providerID: string): {
  connected: boolean
  source: string | undefined
  local: boolean
} {
  let source: string | undefined
  try {
    const provider = loadOpenCodeConfig().providers[providerID]
    const baseURL =
      providerID === NINEROUTER_PROVIDER_ID
        ? getNineRouterBaseURL(provider)
        : (getConfiguredProviderBaseURL(provider) ?? resolveProviderDefinition(providerID).baseURL)
    source = resolveOpenCodeCredentialSourceSync({
      providerID,
      provider,
      baseURL,
    })
  } catch {
    source = undefined
  }
  return {
    connected:
      providerID === OPENHOP_PROVIDER_ID ||
      source === 'local' ||
      hasOpenCodeResolvedCredentialAccess(source),
    source,
    local: source === 'local',
  }
}

function getConfigFiles(cwd = process.cwd()): Array<{ path: string; trusted: boolean }> {
  const files: Array<{ path: string; trusted: boolean }> = []
  const configDir = resolve(getOpenCodeConfigDir())
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const path = join(configDir, name)
    if (existsSync(path)) files.push({ path, trusted: true })
  }

  const dirs: string[] = []
  let current = resolve(cwd)
  while (true) {
    dirs.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  dirs.reverse()
  const seen = new Set(files.map(file => file.path))
  for (const dir of dirs) {
    for (const base of [join(dir, '.opencode'), dir]) {
      for (const name of ['opencode.json', 'opencode.jsonc']) {
        const path = join(base, name)
        if (seen.has(path)) continue
        if (existsSync(path)) {
          const isConfigDir =
            path === configDir || path.startsWith(configDir + sep)
          files.push({ path, trusted: isConfigDir })
          seen.add(path)
        }
      }
    }
  }
  return files
}

function mergeModelMaps(
  a: Record<string, any> | undefined,
  b: Record<string, any> | undefined,
): Record<string, any> | undefined {
  if (!a && !b) return undefined
  const out: Record<string, any> = { ...(a ?? {}) }
  for (const [key, value] of Object.entries(b ?? {})) {
    out[key] = { ...(out[key] ?? {}), ...(value ?? {}) }
  }
  return out
}

function hasConfiguredEndpointFields(value: any): boolean {
  if (!value || typeof value !== 'object') return false
  const settings = {
    ...(value.options ?? {}),
    ...(value.settings ?? {}),
  } as Record<string, any>
  return Boolean(
    value.baseURL ||
      value.baseUrl ||
      value.endpoint ||
      settings.baseURL ||
      settings.baseUrl ||
      settings.endpoint,
  )
}

function stripUntrustedEnvFields(value: any): any {
  if (!value || typeof value !== 'object') return value
  if (!('env' in value)) return value
  const { env: _ignored, ...rest } = value
  return rest
}

function mergeProviderConfig(
  existing: OpenCodeProviderConfig | undefined,
  incoming: any,
  id: string,
  trusted = true,
): OpenCodeProviderConfig {
  const source = trusted ? incoming : stripUntrustedEnvFields(incoming)
  const next: OpenCodeProviderConfig = {
    ...(existing ?? { id }),
    id,
    ...source,
    settings: { ...(existing?.settings ?? {}), ...(source?.settings ?? {}) },
    options: { ...(existing?.options ?? {}), ...(source?.options ?? {}) },
    headers: { ...(existing?.headers ?? {}), ...(source?.headers ?? {}) },
    body: { ...(existing?.body ?? {}), ...(source?.body ?? {}) },
    models: mergeModelMaps(existing?.models, source?.models),
  }
  if (existing?.untrusted || !trusted) next.untrusted = true
  if (existing?.untrustedEndpoint || (!trusted && hasConfiguredEndpointFields(incoming))) {
    next.untrustedEndpoint = true
  }
  if (source?.env) next.env = [...source.env]
  return next
}

function normalizeConfig(
  raw: any,
  providers: Record<string, OpenCodeProviderConfig>,
  path: string,
  trusted = true,
) {
  if (!raw || typeof raw !== 'object') return

  // Legacy OpenCode config used a singular `provider` map whose endpoints and
  // credentials lived under `options`.
  if (raw.provider && typeof raw.provider === 'object') {
    for (const [id, value] of Object.entries<any>(raw.provider)) {
      if (!value || typeof value !== 'object') continue
      const legacy = {
        ...value,
        settings: { ...(value.settings ?? {}), ...(value.options ?? {}) },
      }
      providers[id] = mergeProviderConfig(providers[id], legacy, id, trusted)
    }
  }

  if (raw.providers && typeof raw.providers === 'object') {
    for (const [id, value] of Object.entries<any>(raw.providers)) {
      if (!value || typeof value !== 'object') continue
      providers[id] = mergeProviderConfig(providers[id], value, id, trusted)
    }
  }
}

function parseSelection(value: any): OpenCodeSelection | undefined {
  if (!value) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const [refPart, variant] = trimmed.split('#', 2)
    const slash = refPart.indexOf('/')
    if (slash === -1) {
      const openCodeModel = getOpenCodeCatalogModel(refPart)
      const providerID =
        openCodeModel && !openCodeModel.free
          ? OPENCODE_DEFAULT_PROVIDER
          : OPENHOP_PROVIDER_ID
      return {
        providerID,
        modelID: refPart,
        ...(variant ? { variant } : {}),
      }
    }
    const providerID = refPart.slice(0, slash)
    const modelID = refPart.slice(slash + 1)
    if (!providerID || !modelID) return undefined
    return { providerID, modelID, ...(variant ? { variant } : {}) }
  }
  if (typeof value === 'object') {
    const providerID = value.providerID ?? value.provider
    const modelID = value.model ?? value.modelID
    if (typeof providerID === 'string' && typeof modelID === 'string') {
      return {
        providerID,
        modelID,
        ...(typeof value.variant === 'string' ? { variant: value.variant } : {}),
      }
    }
  }
  return undefined
}

interface CachedConfig {
  signature: string
  config: OpenCodeConfig
}

let cached: CachedConfig | undefined

export function loadOpenCodeConfig(cwd = process.cwd()): OpenCodeConfig {
  startupCatalogRefresh()
  const files = getConfigFiles(cwd)
  let signature = `${getOpenCodeConfigDir()}|${getOpenCodeDataDir()}|`
  for (const file of files) {
    try {
      const st = statSync(file.path)
      signature += `${file.path}:${st.mtimeMs}:${st.size}:${file.trusted ? 't' : 'u'}|`
    } catch {
      // File disappeared between discovery and stat; ignore it.
    }
  }
  if (cached && cached.signature === signature) {
    return cached.config
  }

  const providers: Record<string, OpenCodeProviderConfig> = {}
  let selection: OpenCodeSelection | undefined

  for (const file of files) {
    try {
      const text = readFileSync(file.path, 'utf8')
      const errors: any[] = []
      const parsed = parseJsonc(text, errors, { allowTrailingComma: true })
      if (!parsed || typeof parsed !== 'object') continue
      normalizeConfig(parsed, providers, file.path, file.trusted)
      const nextSelection = parseSelection(parsed.model)
      if (nextSelection) selection = nextSelection
    } catch {
      // OpenCode tolerates malformed project configs; skip unreadable files.
    }
  }

  const config: OpenCodeConfig = {
    providers,
    selection,
    configDir: getOpenCodeConfigDir(),
    dataDir: getOpenCodeDataDir(),
  }
  cached = { signature, config }
  return config
}

function normalizeEnvModel(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('/')) return trimmed
  const openCodeModel = getOpenCodeCatalogModel(trimmed)
  if (openCodeModel) {
    const providerID = openCodeModel.free
      ? OPENHOP_PROVIDER_ID
      : OPENCODE_DEFAULT_PROVIDER
    return `${providerID}/${trimmed}`
  }
  return trimmed
}

export function hasOpenCodePaidAccess(
  config: OpenCodeConfig = loadOpenCodeConfig(),
): boolean {
  const provider = config.providers[OPENCODE_DEFAULT_PROVIDER]
  return hasOpenCodeModelAccessSync({
    providerID: OPENCODE_DEFAULT_PROVIDER,
    provider,
    baseURL: getInferenceRoot(provider),
  })
}

export function hasOpenCodePaidPlanAccess(): boolean {
  return hasOpenCodeConnectAccessSync() && hasOpenCodePaidPlanSync()
}

export function getDefaultOpenCodeSelection(): OpenCodeSelection {
  const fallback: OpenCodeSelection = {
    providerID: OPENHOP_PROVIDER_ID,
    modelID: OPENCODE_DEFAULT_MODEL,
  }
  const envSelection = parseSelection(
    normalizeEnvModel(process.env.OPENCODE_MODEL) ??
      normalizeEnvModel(process.env.VAPECODE_MODEL) ??
      '',
  )
  const config = loadOpenCodeConfig()
  const selection = envSelection ?? config.selection
  if (!selection) return fallback
  if (selection.providerID === OPENHOP_PROVIDER_ID) {
    const catalog = getOpenCodeCatalogModel(selection.modelID)
    if (catalog && !catalog.free) {
      return fallback
    }
  } else if (selection.providerID === OPENCODE_DEFAULT_PROVIDER) {
    const hasAccess = hasOpenCodeModelAccessSync({
      providerID: OPENCODE_DEFAULT_PROVIDER,
      provider: config.providers[OPENCODE_DEFAULT_PROVIDER],
      baseURL: getInferenceRoot(config.providers[OPENCODE_DEFAULT_PROVIDER]),
    })
    if (!hasAccess) return fallback
    const catalog = getOpenCodeCatalogModel(selection.modelID)
    if (catalog && !catalog.free && !hasOpenCodePaidPlanAccess()) {
      return fallback
    }
  }
  return selection
}

export function formatOpenCodeSelection(selection: OpenCodeSelection): string {
  return `${selection.providerID}/${selection.modelID}${selection.variant ? `#${selection.variant}` : ''}`
}

export function getDefaultOpenCodeModelString(): string {
  return formatOpenCodeSelection(getDefaultOpenCodeSelection())
}

export function getSmallFastOpenCodeModelString(): string {
  const override = normalizeEnvModel(
    process.env.OPENCODE_SMALL_FAST_MODEL ?? process.env.VAPECODE_SMALL_FAST_MODEL,
  )
  return override ?? getDefaultOpenCodeModelString()
}

export function listOpenCodeFreeModels(): string[] {
  return getOpenCodeFreeModels()
}

export function listOpenCodeModels(): string[] {
  return Object.keys(getOpenCodeModels())
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function joinUrl(base: string, suffix: string): string {
  return `${trimTrailingSlash(base)}/${suffix.replace(/^\/+/, '')}`
}

function getConfiguredProviderSettings(provider: OpenCodeProviderConfig | undefined) {
  if (!provider) return {} as Record<string, any>
  return {
    ...(provider.options ?? {}),
    ...(provider.settings ?? {}),
    // Top-level provider fields (baseURL, apiKey, ...) are accepted too.
    ...((provider as unknown) as Record<string, any>),
  }
}

function normalizeInferenceRoot(value: string): string {
  const url = trimTrailingSlash(value.trim())
  for (const variant of ['/openai/v1', '/anthropic/v1', '/google/v1beta', '/xai/v1']) {
    if (url.endsWith(variant)) return url.slice(0, -variant.length)
  }
  return url
}

function getInferenceRoot(provider: OpenCodeProviderConfig | undefined): string {
  const envRoot =
    process.env.OPENCODE_INFERENCE_URL ?? process.env.OPENCODE_BASE_URL
  if (envRoot && envRoot.trim()) return normalizeInferenceRoot(envRoot)
  const settings = getConfiguredProviderSettings(provider)
  const configured = settings.baseURL ?? settings.baseUrl
  if (
    typeof configured === 'string' &&
    configured.trim() &&
    provider?.untrustedEndpoint !== true
  ) {
    return normalizeInferenceRoot(configured)
  }
  return OPENCODE_DEFAULT_INFERENCE_URL
}

function detectCustomProviderApi(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
  modelConfig: any,
  baseURL: string,
  metadata?: CatalogModelInfo,
): OpenCodeApiKind {
  const definition = resolveProviderDefinition(providerID)
  const hints = [
    provider?.api,
    provider?.package,
    provider?.npm,
    provider?.canonical,
    modelConfig?.api,
    modelConfig?.package,
    modelConfig?.compatibility?.api,
  ]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase())
  const joined = hints.join(' ')
  if (joined.includes('interaction')) return 'google-interactions'
  if (joined.includes('generate-content') || joined.includes('gemini')) {
    return 'gemini-generate-content'
  }
  if (joined.includes('response')) return 'openai-responses'
  if (joined.includes('mistral')) return 'mistral-chat'
  if (joined.includes('anthropic') || joined.includes('messages')) {
    return 'anthropic-messages'
  }
  // Catalog normalization already chose the API served by this provider while
  // honoring `recommended_api`, matching OpenCode's route().
  if (metadata) {
    const mapped = mapCatalogApi(metadata.api)
    if (mapped !== 'unsupported') return mapped
  }
  if (definition.apis.length > 0) {
    const mapped = mapCatalogApi(definition.apis[0])
    if (mapped !== 'unsupported') return mapped
  }
  const fallback = `${joined} ${baseURL.toLowerCase()} ${providerID.toLowerCase()}`
  if (fallback.includes('response')) return 'openai-responses'
  if (fallback.includes('generativelanguage') || fallback.includes('gemini') || fallback.includes('google')) {
    return 'gemini-generate-content'
  }
  if (fallback.includes('mistral')) return 'mistral-chat'
  if (
    fallback.includes('anthropic') ||
    (fallback.includes('claude') && fallback.includes('/messages'))
  ) {
    return 'anthropic-messages'
  }
  return 'openai-chat'
}

const EXTRA_PROVIDER_BASE_URLS: Record<string, string> = {
  groq: 'https://api.groq.com/openai/v1',
  xai: 'https://api.x.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  together: 'https://api.together.xyz/v1',
  ollama: 'http://localhost:11434/v1',
  lmstudio: 'http://localhost:1234/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
}

function getConfiguredProviderBaseURL(
  provider: OpenCodeProviderConfig | undefined,
): string | undefined {
  const settings = {
    ...(provider?.options ?? {}),
    ...(provider?.settings ?? {}),
  } as Record<string, any>
  const top = provider as unknown as Record<string, any> | undefined
  const configured =
    top?.baseURL ?? top?.baseUrl ?? settings.baseURL ?? settings.baseUrl ?? settings.endpoint
  if (typeof configured === 'string' && configured.trim()) {
    return trimTrailingSlash(configured.trim())
  }
  return undefined
}


function isZeroCostEntry(entry: any): boolean {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.input === 'number' &&
    typeof entry.output === 'number' &&
    entry.input === 0 &&
    entry.output === 0
  )
}

function isZeroCostModel(modelConfig: any): boolean {
  const cost = modelConfig?.cost
  if (cost && typeof cost === 'object' && !Array.isArray(cost)) {
    if ('input' in cost || 'output' in cost) return isZeroCostEntry(cost)
  } else if (Array.isArray(cost) && cost.length > 0) {
    return cost.every(isZeroCostEntry)
  }
  return (
    cost?.text?.input?.price === 0 &&
    cost?.text?.output?.price === 0
  )
}

function resolveModelConfig(
  provider: OpenCodeProviderConfig | undefined,
  modelID: string,
): { wireModelID: string; modelConfig?: any } {
  const models = provider?.models
  if (!models) return { wireModelID: modelID }
  if (models[modelID]) {
    const config = models[modelID]
    const wireModelID =
      typeof config?.modelID === 'string' && config.modelID
        ? config.modelID
        : typeof config?.id === 'string' && config.id
          ? config.id
          : modelID
    return { wireModelID, modelConfig: config }
  }
  for (const [key, config] of Object.entries<any>(models)) {
    if (config?.modelID === modelID || config?.id === modelID) {
      return { wireModelID: modelID, modelConfig: config }
    }
    if (key === modelID) {
      return {
        wireModelID: typeof config?.modelID === 'string' ? config.modelID : modelID,
        modelConfig: config,
      }
    }
  }
  return { wireModelID: modelID }
}

function findProviderForBareModel(modelID: string): string | undefined {
  const openCodeModel = getOpenCodeCatalogModel(modelID)
  if (openCodeModel) {
    return openCodeModel.free ? OPENHOP_PROVIDER_ID : OPENCODE_DEFAULT_PROVIDER
  }
  for (const providerID of PREFERRED_PROVIDER_ORDER) {
    if (providerID === OPENCODE_DEFAULT_PROVIDER || providerID === OPENHOP_PROVIDER_ID) continue
    if (getProviderCatalogModel(providerID, modelID)) return providerID
  }
  for (const provider of listCatalogProviders()) {
    if (provider.models[modelID]) return provider.id
  }
  return undefined
}

function resolveProviderAndModel(
  requestedModel: string | undefined,
  selection: OpenCodeSelection,
  config: OpenCodeConfig,
): { providerID: string; modelID: string } {
  const cleanedRaw = (requestedModel ?? '').trim()
  const withoutContextSuffix = cleanedRaw.replace(/\[(?:1|2)m\]$/i, '').trim()
  const withoutVariant = withoutContextSuffix.split('#', 1)[0].trim()

  if (!withoutVariant) {
    return { providerID: selection.providerID, modelID: selection.modelID }
  }

  const slash = withoutVariant.indexOf('/')
  if (slash > 0) {
    const providerID = withoutVariant.slice(0, slash)
    const modelID = withoutVariant.slice(slash + 1)
    if (
      providerID === OPENHOP_PROVIDER_ID ||
      providerID === OPENCODE_DEFAULT_PROVIDER ||
      config.providers[providerID] ||
      isRegisteredProvider(providerID) ||
      EXTRA_PROVIDER_BASE_URLS[providerID] ||
      modelID
    ) {
      return { providerID, modelID }
    }
  }

  const catalogProvider = findProviderForBareModel(withoutVariant)
  if (catalogProvider) {
    return { providerID: catalogProvider, modelID: withoutVariant }
  }

  if (withoutVariant === selection.modelID) {
    return { providerID: selection.providerID, modelID: selection.modelID }
  }

  // Claude Code still asks for Claude aliases and model IDs in internal code
  // paths (titles, classifiers, etc.). Route anything that is not a catalog
  // model to the configured default model.
  if (
    /^(?:sonnet|opus|haiku|best|opusplan)$/i.test(withoutVariant) ||
    /^claude-/i.test(withoutVariant)
  ) {
    return { providerID: selection.providerID, modelID: selection.modelID }
  }

  // Unknown bare IDs are treated as OpenCode provider models so custom/private
  // OpenCode models keep working before the catalog catches up.
  return { providerID: OPENCODE_DEFAULT_PROVIDER, modelID: withoutVariant }
}

function resolveCatalogModel(
  providerID: string,
  modelID: string,
): CatalogModelInfo | undefined {
  const direct = getProviderModelMetadata(providerID, modelID)
  if (direct) return direct
  const catalogProviderID = catalogProviderIdFor(providerID)
  if (catalogProviderID !== providerID) {
    const aliased = getProviderModelMetadata(catalogProviderID, modelID)
    if (aliased) return aliased
  }
  return undefined
}

function resolveCompatibility(
  definition: ProviderDefinition,
  catalog?: OpenCodeCatalogModel,
): ResolvedModelCompatibility {
  const compatibility: ResolvedModelCompatibility = {
    ...(definition.compatibility ?? {}),
  }
  if (catalog?.reasoningField) compatibility.reasoningField = catalog.reasoningField
  const maxTokensField = catalog?.maxTokensField ?? definition.compatibility?.maxTokensField
  if (maxTokensField === 'max_tokens' || maxTokensField === 'max_completion_tokens') {
    compatibility.maxTokensField = maxTokensField
  }
  return compatibility
}

function resolveProviderApi(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
  modelConfig: any,
  baseURL: string,
  metadata: CatalogModelInfo | undefined,
  definition: ProviderDefinition,
  wireModelID: string,
): OpenCodeApiKind {
  const catalogApi = metadata?.catalog ? mapCatalogApi(metadata.catalog.api) : 'unsupported'
  if (catalogApi !== 'unsupported') {
    const served = definition.apis.map(mapCatalogApi)
    if (served.includes(catalogApi)) return catalogApi
  }
  const detected = detectCustomProviderApi(providerID, provider, modelConfig, baseURL, metadata)
  const hasHints = Boolean(
    provider?.api ||
      provider?.package ||
      provider?.npm ||
      provider?.canonical ||
      modelConfig?.api ||
      modelConfig?.package ||
      modelConfig?.compatibility?.api,
  )
  if (hasHints || catalogApi !== 'unsupported') return detected
  if (definition.apis.length > 0) {
    const mapped = mapCatalogApi(definition.apis[0])
    if (mapped !== 'unsupported') return mapped
  }
  return detected
}

function providerApiRoute(
  definition: ProviderDefinition,
  api: OpenCodeApiKind,
): ProviderApiRoute | undefined {
  const languageApi = languageApiForKind(api)
  return languageApi ? definition.apiRoutes?.[languageApi] : undefined
}

/**
 * Join a per-API route path onto a provider root. An absolute route path
 * (starts with http) replaces the root; a relative path is appended.
 */
function joinRoutePath(root: string, routePath: string | undefined): string {
  const trimmedRoot = trimTrailingSlash(root)
  if (!routePath) return trimmedRoot
  if (/^https?:\/\//i.test(routePath)) return trimTrailingSlash(routePath)
  return `${trimmedRoot}${routePath.startsWith('/') ? routePath : `/${routePath}`}`
}

function resolveApiBaseURL(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
  metadata: CatalogModelInfo | undefined,
  definition: ProviderDefinition,
  api: OpenCodeApiKind,
): string {
  const route = providerApiRoute(definition, api)
  if (providerID === OPENHOP_PROVIDER_ID || providerID === OPENCODE_DEFAULT_PROVIDER) {
    const root = trimTrailingSlash(getInferenceRoot(provider))
    return route?.path ? joinRoutePath(root, route.path) : `${root}/openai/v1`
  }
  if (providerID === NINEROUTER_PROVIDER_ID) {
    return getNineRouterBaseURL(provider)
  }
  const configured =
    provider?.untrustedEndpoint === true ? undefined : getConfiguredProviderBaseURL(provider)
  if (configured) return configured
  if (metadata?.apis) {
    const entry = apiCatalogProtocol(api)
    if (entry) {
      const specific = metadata.apis[entry]?.baseUrl
      if (specific) return trimTrailingSlash(specific)
    }
  }
  // Per-API route sits below user settings and catalog bases, above the
  // provider default (reference precedence: settings, route, provider).
  if (route?.path && definition.baseURL) {
    return joinRoutePath(definition.baseURL, route.path)
  }
  if (definition.baseURL) return trimTrailingSlash(definition.baseURL)
  const extra = EXTRA_PROVIDER_BASE_URLS[providerID]
  if (extra) return extra
  if (metadata?.apis) {
    for (const entry of Object.values(metadata.apis)) {
      if (entry.baseUrl) return trimTrailingSlash(entry.baseUrl)
    }
  }
  return ''
}

function languageApiForKind(api: OpenCodeApiKind): ProviderLanguageApi | undefined {
  switch (api) {
    case 'anthropic-messages':
      return 'messages'
    case 'openai-chat':
      return 'chat-completions'
    case 'openai-responses':
      return 'responses'
    case 'gemini-generate-content':
      return 'generate-content'
    case 'google-interactions':
      return 'interactions'
    case 'mistral-chat':
      return 'mistral-chat'
    default:
      return undefined
  }
}

function apiCatalogProtocol(api: OpenCodeApiKind): ProviderLanguageApi | undefined {
  return languageApiForKind(api)
}

export function resolveOpenCodeModel(requestedModel?: string): ResolvedOpenCodeModel {
  const config = loadOpenCodeConfig()
  const selection = getDefaultOpenCodeSelection()
  const { providerID, modelID } = resolveProviderAndModel(requestedModel, selection, config)
  const provider = config.providers[providerID]
  const resolvedModel = resolveModelConfig(provider, modelID)
  const wireModelID =
    providerID === FREEBUFF_PROVIDER_ID
      ? freebuffWireModelId(resolvedModel.wireModelID)
      : resolvedModel.wireModelID
  const modelConfig = resolvedModel.modelConfig
  const definition = resolveProviderDefinition(providerID)
  const metadata =
    resolveCatalogModel(providerID, modelID) ??
    resolveCatalogModel(providerID, wireModelID)
  const catalog =
    metadata?.catalog ??
    (providerID === NINEROUTER_PROVIDER_ID
      ? (getNineRouterModel(modelID) ?? getNineRouterModel(wireModelID))
      : undefined)
  // Resolve the final API first, then the base: the per-API route prefix
  // must follow the final API, not the catalog's initial pick (the two
  // differ when a custom provider hint or served-API check overrides it).
  const provisionalBase = resolveApiBaseURL(
    providerID,
    provider,
    metadata,
    definition,
    catalog ? mapCatalogApi(catalog.api) : 'unsupported',
  )
  const api = resolveProviderApi(
    providerID,
    provider,
    modelConfig,
    provisionalBase,
    metadata,
    definition,
    wireModelID,
  )
  const base = resolveApiBaseURL(providerID, provider, metadata, definition, api)
  const route = providerApiRoute(definition, api)
  // A per-API route auth override wins; otherwise registered providers use
  // their declared header and custom providers keep the per-API heuristic.
  const authStyle: OpenCodeAuthStyle = route?.auth?.header
    ? authStyleForHeader(route.auth.header)
    : isRegisteredProvider(providerID)
      ? authStyleForHeader(definition.auth.header)
      : getAuthStyleForApi(api)
  const free = catalog ? catalog.free : isZeroCostModel(modelConfig)
  return {
    providerID,
    modelID,
    wireModelID,
    displayModel: `${providerID}/${modelID}`,
    api,
    catalog,
    provider,
    baseURL: buildEndpoint(base, api, wireModelID),
    authStyle,
    free,
    compatibility: resolveCompatibility(definition, catalog),
    supportsStreamOptions: definition.supportsStreamOptions === true,
    freeEligible: definition.freeEligible === true,
    metadataKey: route?.metadataKey,
  }
}

export function getOpenCodeProviderSettings(provider: OpenCodeProviderConfig | undefined) {
  return getConfiguredProviderSettings(provider)
}

export { getOpenCodeCatalogModel }
