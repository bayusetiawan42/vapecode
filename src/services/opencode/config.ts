import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import { OPENCODE_CONNECT_FILE } from './constants.js'
import {
  OPENCODE_FREE_MODELS,
  OPENCODE_MODELS,
  getOpenCodeCatalogModel,
  getOpenCodeFreeModels,
  getOpenCodeModels,
  type OpenCodeCatalogModel,
} from './catalog.js'
import {
  getProviderEnv,
  getProviderModelMetadata,
  startupCatalogRefresh,
  type CatalogModelInfo,
} from './catalogSync.js'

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

export function getProviderEnvCandidates(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
): string[] {
  const candidates: string[] = []
  if (Array.isArray(provider?.env)) {
    for (const name of provider.env) {
      if (typeof name === 'string' && name.trim()) candidates.push(name.trim())
    }
  }
  for (const name of getProviderEnv(providerID) ?? []) {
    if (!candidates.includes(name)) candidates.push(name)
  }
  for (const name of PROVIDER_ENV_VARS[providerID] ?? []) {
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

let nodeSqliteRequire: any
function loadNodeSqlite(): any | undefined {
  try {
    if (!nodeSqliteRequire) nodeSqliteRequire = createRequire(import.meta.url)
    return nodeSqliteRequire('node:sqlite')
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
    const sqlite = loadNodeSqlite()
    const DatabaseSync = sqlite?.DatabaseSync
    if (!DatabaseSync) return undefined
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

function hasOpenCodeConnectCredentialSync(): boolean {
  try {
    const file = join(getOpenCodeDataDir(), OPENCODE_CONNECT_FILE)
    if (!existsSync(file)) return false
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Boolean(typeof parsed?.access === 'string' && parsed.access)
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
  for (const envName of getProviderEnvCandidates(providerID, provider)) {
    const envValue = process.env[envName]
    if (envValue && envValue.trim()) return `env:${envName}`
  }
  if (getConfiguredProviderApiKey(provider)) return 'config'
  if (hasOpenCodeConnectCredentialSync()) return 'vapecode:connect'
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
  if (providerID === OPENCODE_DEFAULT_PROVIDER) return 'opencode:public'
  if (baseURL && isLocalOpenCodeUrl(baseURL)) return 'local'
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

function getConfigFiles(cwd = process.cwd()): string[] {
  const files: string[] = []
  const configDir = getOpenCodeConfigDir()
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const path = join(configDir, name)
    if (existsSync(path)) files.push(path)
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
  const seen = new Set(files)
  for (const dir of dirs) {
    for (const base of [join(dir, '.opencode'), dir]) {
      for (const name of ['opencode.json', 'opencode.jsonc']) {
        const path = join(base, name)
        if (seen.has(path)) continue
        if (existsSync(path)) {
          files.push(path)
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

function mergeProviderConfig(
  existing: OpenCodeProviderConfig | undefined,
  incoming: any,
  id: string,
): OpenCodeProviderConfig {
  const next: OpenCodeProviderConfig = {
    ...(existing ?? { id }),
    id,
    ...incoming,
    settings: { ...(existing?.settings ?? {}), ...(incoming?.settings ?? {}) },
    options: { ...(existing?.options ?? {}), ...(incoming?.options ?? {}) },
    headers: { ...(existing?.headers ?? {}), ...(incoming?.headers ?? {}) },
    body: { ...(existing?.body ?? {}), ...(incoming?.body ?? {}) },
    models: mergeModelMaps(existing?.models, incoming?.models),
  }
  if (incoming?.env) next.env = [...incoming.env]
  return next
}

function normalizeConfig(raw: any, providers: Record<string, OpenCodeProviderConfig>, path: string) {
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
      providers[id] = mergeProviderConfig(providers[id], legacy, id)
    }
  }

  if (raw.providers && typeof raw.providers === 'object') {
    for (const [id, value] of Object.entries<any>(raw.providers)) {
      if (!value || typeof value !== 'object') continue
      providers[id] = mergeProviderConfig(providers[id], value, id)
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
      return {
        providerID: OPENCODE_DEFAULT_PROVIDER,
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
      const st = statSync(file)
      signature += `${file}:${st.mtimeMs}:${st.size}|`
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
      const text = readFileSync(file, 'utf8')
      const errors: any[] = []
      const parsed = parseJsonc(text, errors, { allowTrailingComma: true })
      if (!parsed || typeof parsed !== 'object') continue
      normalizeConfig(parsed, providers, file)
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
  if (getOpenCodeCatalogModel(trimmed)) return `${OPENCODE_DEFAULT_PROVIDER}/${trimmed}`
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

export function getDefaultOpenCodeSelection(): OpenCodeSelection {
  const fallback: OpenCodeSelection = {
    providerID: OPENCODE_DEFAULT_PROVIDER,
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
  if (selection.providerID === OPENCODE_DEFAULT_PROVIDER) {
    const catalog = getOpenCodeCatalogModel(selection.modelID)
    if (catalog && !catalog.free && !hasOpenCodePaidAccess(config)) {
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
  if (typeof configured === 'string' && configured.trim()) {
    return normalizeInferenceRoot(configured)
  }
  return OPENCODE_DEFAULT_INFERENCE_URL
}

function mapCatalogApi(api: string | undefined): OpenCodeApiKind {
  switch (api) {
    case 'messages':
      return 'anthropic-messages'
    case 'chat-completions':
      return 'openai-chat'
    case 'responses':
      return 'openai-responses'
    case 'generate-content':
      return 'gemini-generate-content'
    case 'interactions':
      return 'google-interactions'
    case 'mistral-chat':
      return 'mistral-chat'
    default:
      return 'unsupported'
  }
}

export function getAuthStyleForApi(api: OpenCodeApiKind): OpenCodeAuthStyle {
  if (api === 'anthropic-messages') return 'x-api-key'
  if (api === 'gemini-generate-content' || api === 'google-interactions') return 'x-goog-api-key'
  return 'bearer'
}

function detectCustomProviderApi(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
  modelConfig: any,
  baseURL: string,
  metadata?: CatalogModelInfo,
): OpenCodeApiKind {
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
  if (metadata) {
    const mapped = mapCatalogApi(metadata.api)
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

const KNOWN_PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  xai: 'https://api.x.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  together: 'https://api.together.xyz/v1',
  ollama: 'http://localhost:11434/v1',
  lmstudio: 'http://localhost:1234/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
}

function getCustomProviderBaseURL(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
  metadata?: CatalogModelInfo,
): string {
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
  const known = KNOWN_PROVIDER_BASE_URLS[providerID]
  if (known) return known
  if (metadata) {
    for (const entry of Object.values(metadata.apis)) {
      if (entry.baseUrl) return trimTrailingSlash(entry.baseUrl)
    }
  }
  return ''
}

function resolveGoogleBase(base: string): string {
  const trimmed = trimTrailingSlash(base)
  if (trimmed.endsWith('/v1beta')) return trimmed
  if (!hasPath(trimmed)) return `${trimmed}/v1beta`
  return trimmed
}

function hasPath(url: string): boolean {
  try {
    const pathname = new URL(url).pathname
    return pathname.length > 1 && pathname !== '/'
  } catch {
    return true
  }
}

function buildEndpoint(
  baseURL: string,
  api: OpenCodeApiKind,
  wireModelID?: string,
): string {
  if (!baseURL) return ''
  const base = trimTrailingSlash(baseURL)
  if (api === 'gemini-generate-content') {
    const googleBase = resolveGoogleBase(base)
    const model = encodeURIComponent(wireModelID || '')
    return `${googleBase}/models/${model}:streamGenerateContent?alt=sse`
  }
  if (api === 'google-interactions') {
    if (base.endsWith('/interactions')) return base
    return `${resolveGoogleBase(base)}/interactions`
  }
  if (api === 'mistral-chat') {
    if (base.endsWith('/chat/completions')) return base
    if (base.endsWith('/v1')) return `${base}/chat/completions`
    if (hasPath(base)) return `${base}/chat/completions`
    return `${base}/v1/chat/completions`
  }
  if (api === 'openai-chat') {
    if (base.endsWith('/chat/completions')) return base
    if (base.endsWith('/v1')) return `${base}/chat/completions`
    if (hasPath(base)) return `${base}/chat/completions`
    return `${base}/v1/chat/completions`
  }
  if (api === 'anthropic-messages') {
    if (base.endsWith('/messages')) return base
    if (base.endsWith('/v1')) return `${base}/messages`
    if (hasPath(base)) return `${base}/messages`
    return `${base}/v1/messages`
  }
  if (api === 'openai-responses') {
    if (base.endsWith('/responses')) return base
    if (base.endsWith('/v1')) return `${base}/responses`
    if (hasPath(base)) return `${base}/responses`
    return `${base}/v1/responses`
  }
  return base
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
      providerID === OPENCODE_DEFAULT_PROVIDER ||
      config.providers[providerID] ||
      KNOWN_PROVIDER_BASE_URLS[providerID] ||
      modelID
    ) {
      return { providerID, modelID }
    }
  }

  if (getOpenCodeCatalogModel(withoutVariant)) {
    return { providerID: OPENCODE_DEFAULT_PROVIDER, modelID: withoutVariant }
  }

  if (withoutVariant === selection.modelID) {
    return { providerID: selection.providerID, modelID: selection.modelID }
  }

  // Claude Code still asks for Claude aliases and model IDs in internal code
  // paths (titles, classifiers, etc.). Route anything that is not an OpenCode
  // catalog model to the configured default model.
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

export function resolveOpenCodeModel(requestedModel?: string): ResolvedOpenCodeModel {
  const config = loadOpenCodeConfig()
  const selection = getDefaultOpenCodeSelection()
  const { providerID, modelID } = resolveProviderAndModel(requestedModel, selection, config)
  const provider = config.providers[providerID]
  const { wireModelID, modelConfig } = resolveModelConfig(provider, modelID)
  const catalog =
    providerID === OPENCODE_DEFAULT_PROVIDER
      ? getOpenCodeCatalogModel(modelID) ?? getOpenCodeCatalogModel(wireModelID)
      : undefined

  if (providerID === OPENCODE_DEFAULT_PROVIDER) {
    const root = trimTrailingSlash(getInferenceRoot(provider))
    let api: OpenCodeApiKind = catalog ? mapCatalogApi(catalog.api) : 'openai-chat'
    if (api === 'unsupported') api = 'openai-chat'
    let baseURL: string
    switch (api) {
      case 'anthropic-messages':
        baseURL = buildEndpoint(`${root}/anthropic/v1`, api, wireModelID)
        break
      case 'gemini-generate-content':
      case 'google-interactions':
        baseURL = buildEndpoint(`${root}/google/v1beta`, api, wireModelID)
        break
      default:
        baseURL = buildEndpoint(`${root}/openai/v1`, api, wireModelID)
    }
    return {
      providerID,
      modelID,
      wireModelID,
      displayModel: `${providerID}/${modelID}`,
      api,
      catalog,
      provider,
      baseURL,
      authStyle: getAuthStyleForApi(api),
      free: catalog?.free ?? false,
    }
  }

  const metadata =
    getProviderModelMetadata(providerID, modelID) ??
    getProviderModelMetadata(providerID, wireModelID)
  const base = getCustomProviderBaseURL(providerID, provider, metadata)
  const api = detectCustomProviderApi(providerID, provider, modelConfig, base, metadata)
  return {
    providerID,
    modelID,
    wireModelID,
    displayModel: `${providerID}/${modelID}`,
    api,
    catalog: metadata?.catalog,
    provider,
    baseURL: buildEndpoint(base, api, wireModelID),
    authStyle: getAuthStyleForApi(api),
    free: metadata ? metadata.catalog.free : isZeroCostModel(modelConfig),
  }
}

export function getOpenCodeProviderSettings(provider: OpenCodeProviderConfig | undefined) {
  return getConfiguredProviderSettings(provider)
}

export { OPENCODE_MODELS, OPENCODE_FREE_MODELS, getOpenCodeCatalogModel }
