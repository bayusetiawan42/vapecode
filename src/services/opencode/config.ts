import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import { OPENCODE_CONNECT_FILE } from './constants.js'
import {
  OPENCODE_FREE_MODELS,
  OPENCODE_MODELS,
  getOpenCodeCatalogModel,
  type OpenCodeCatalogModel,
} from './catalog.js'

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
  | 'unsupported'

export interface ResolvedOpenCodeModel {
  providerID: string
  modelID: string
  wireModelID: string
  displayModel: string
  api: OpenCodeApiKind
  catalog?: OpenCodeCatalogModel
  provider?: OpenCodeProviderConfig
  baseURL: string
  authStyle: 'x-api-key' | 'bearer'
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

function hasConfiguredPaidAccess(config: OpenCodeConfig): boolean {
  if (process.env.OPENCODE_API_KEY?.trim()) return true
  const provider = config.providers[OPENCODE_DEFAULT_PROVIDER]
  const settings = {
    ...(provider?.options ?? {}),
    ...(provider?.settings ?? {}),
  }
  for (const value of [settings.apiKey, settings.api_key]) {
    if (typeof value === 'string' && value.trim()) return true
  }
  try {
    const file = join(getOpenCodeDataDir(), OPENCODE_CONNECT_FILE)
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed?.access === 'string' && parsed.access) return true
    }
  } catch {
    // A malformed or unreadable connect file should behave like a signed-out user.
  }
  return false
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
    if (catalog && !catalog.free && !hasConfiguredPaidAccess(config)) {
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
  return OPENCODE_FREE_MODELS
}

export function listOpenCodeModels(): string[] {
  return Object.keys(OPENCODE_MODELS)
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
  }
}

function getInferenceRoot(provider: OpenCodeProviderConfig | undefined): string {
  const envRoot =
    process.env.OPENCODE_INFERENCE_URL ?? process.env.OPENCODE_BASE_URL
  if (envRoot && envRoot.trim()) return trimTrailingSlash(envRoot.trim())
  const settings = getConfiguredProviderSettings(provider)
  const configured = settings.baseURL ?? settings.baseUrl
  if (typeof configured === 'string' && configured.trim()) {
    const url = trimTrailingSlash(configured.trim())
    for (const variant of ['/openai/v1', '/anthropic/v1', '/google/v1beta', '/xai/v1']) {
      if (url.endsWith(variant)) return url.slice(0, -variant.length)
    }
    return url
  }
  return OPENCODE_DEFAULT_INFERENCE_URL
}

function detectCustomProviderApi(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
  modelConfig: any,
  baseURL: string,
): OpenCodeApiKind {
  const hints = [
    provider?.api,
    provider?.package,
    provider?.npm,
    provider?.canonical,
    modelConfig?.type,
    modelConfig?.package,
    modelConfig?.compatibility?.api,
  ]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase())
  const joined = `${hints.join(' ')} ${baseURL.toLowerCase()} ${providerID.toLowerCase()}`
  if (joined.includes('response')) return 'openai-responses'
  if (
    joined.includes('anthropic') ||
    joined.includes('claude') && joined.includes('/messages')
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
}

function getCustomProviderBaseURL(providerID: string, provider: OpenCodeProviderConfig | undefined): string {
  const settings = getConfiguredProviderSettings(provider)
  const configured = settings.baseURL ?? settings.baseUrl ?? settings.endpoint
  if (typeof configured === 'string' && configured.trim()) {
    return trimTrailingSlash(configured.trim())
  }
  return KNOWN_PROVIDER_BASE_URLS[providerID] ?? ''
}

function hasPath(url: string): boolean {
  try {
    const pathname = new URL(url).pathname
    return pathname.length > 1 && pathname !== '/'
  } catch {
    return true
  }
}

function buildEndpoint(baseURL: string, api: OpenCodeApiKind): string {
  if (!baseURL) return ''
  const base = trimTrailingSlash(baseURL)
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
    const root = getInferenceRoot(provider)
    let api: OpenCodeApiKind
    if (catalog) {
      if (KNOWN_MESSAGE_GROUPS.has(catalog.api)) api = 'anthropic-messages'
      else if (catalog.api === 'chat-completions') api = 'openai-chat'
      else if (catalog.api === 'responses') api = 'openai-responses'
      else api = 'unsupported'
    } else {
      api = 'openai-chat'
    }
    const baseURL =
      api === 'anthropic-messages'
        ? buildEndpoint(`${trimTrailingSlash(root)}/anthropic/v1`, api)
        : api === 'openai-chat'
          ? buildEndpoint(`${trimTrailingSlash(root)}/openai/v1`, api)
          : api === 'openai-responses'
            ? buildEndpoint(`${trimTrailingSlash(root)}/openai/v1`, api)
            : trimTrailingSlash(root)
    return {
      providerID,
      modelID,
      wireModelID,
      displayModel: `${providerID}/${modelID}`,
      api,
      catalog,
      provider,
      baseURL,
      authStyle: api === 'anthropic-messages' ? 'x-api-key' : 'bearer',
      free: catalog?.free ?? false,
    }
  }

  const base = getCustomProviderBaseURL(providerID, provider)
  const api = detectCustomProviderApi(providerID, provider, modelConfig, base)
  return {
    providerID,
    modelID,
    wireModelID,
    displayModel: `${providerID}/${modelID}`,
    api,
    catalog: undefined,
    provider,
    baseURL: buildEndpoint(base, api),
    authStyle: api === 'anthropic-messages' ? 'x-api-key' : 'bearer',
    free: Boolean(modelConfig?.cost?.text?.input?.price === 0 && modelConfig?.cost?.text?.output?.price === 0),
  }
}

export function getOpenCodeProviderSettings(provider: OpenCodeProviderConfig | undefined) {
  return getConfiguredProviderSettings(provider)
}

export { OPENCODE_MODELS, OPENCODE_FREE_MODELS, getOpenCodeCatalogModel }
