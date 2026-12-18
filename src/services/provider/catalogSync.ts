// Dynamic model/provider catalog. Primary source is OpenCode's own bundled
// provider catalogs (anomalyco/opencode `packages/ai/src/providers/catalog`),
// which carry richer capability data (notably reasoning effort levels).
// models.dev remains a fallback/merge source for providers OpenCode does not
// bundle (google, deepseek, openrouter, custom providers, ...).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { resolveProviderDefinition, type ProviderLanguageApi } from './registry.js'

export type OpenCodeCatalogApi =
  | 'chat-completions'
  | 'messages'
  | 'responses'
  | 'generate-content'
  | 'interactions'
  | 'mistral-chat'

export interface OpenCodeCatalogReasoningDefault {
  type: 'toggle' | 'effort' | 'budget'
  value: boolean | string | number
}

export interface OpenCodeCatalogModel {
  id: string
  api: OpenCodeCatalogApi
  context: number
  input: number
  output: number
  /** Upstream model status (e.g. `deprecated`), when the catalog carries it. */
  status?: string
  inputPrice: number
  outputPrice: number
  cacheReadPrice: number
  cacheWritePrice: number
  /** Input and output prices are both 0 (displayed as `$0`). */
  zeroCost: boolean
  /**
   * Genuinely free model: zero cost and a `-free` model ID. Only these are
   * offered to users who have not run `/connect`.
   */
  free: boolean
  reasoning: boolean
  /** Reasoning effort levels the model accepts, e.g. none/minimal/low/.../max. */
  reasoningEfforts?: string[]
  /** Model default reasoning mode (toggle / effort / budget). */
  reasoningDefault?: OpenCodeCatalogReasoningDefault
  /** Whether the model supports toggling reasoning on/off. */
  reasoningToggle?: boolean
  /** Token budget bounds for budget-based reasoning. */
  reasoningBudget?: { min?: number; max?: number }
  /** Whether the model accepts reasoning effort updates mid-conversation. */
  reasoningUpdates?: boolean
  tools: boolean
  temperature: boolean
  vision: boolean
  reasoningField: string
  maxTokensField?: string
}

// OpenCode's own bundled provider catalogs are the primary source: they carry
// the full capability surface (including reasoning effort levels) that the
// models.dev feed only partially exposes. Everything else is fallback/merge.
const OPENCODE_CATALOG_BASE =
  'https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/ai/src/providers/catalog'

const DEFAULT_SOURCES = [
  `${OPENCODE_CATALOG_BASE}/opencode.json`,
  `${OPENCODE_CATALOG_BASE}/anthropic.json`,
  `${OPENCODE_CATALOG_BASE}/openai.json`,
  'https://models.opencode.ai/experimental/v2.0/api.json?type=chat',
  'https://models.dev/experimental/v2.0/api.json?type=chat',
  'https://models.dev/api.json',
]

// Bump when normalized model fields change so stale caches are ignored.
const CACHE_VERSION = 3
const CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 15_000
const STARTUP_TIMEOUT_MS = 5_000

const SUPPORTED_APIS: OpenCodeCatalogApi[] = [
  'chat-completions',
  'messages',
  'responses',
  'generate-content',
  'interactions',
  'mistral-chat',
]

const SUPPORTED_PROTOCOLS = new Set<string>([
  'chat-completions',
  'messages',
  'responses',
  'generate-content',
  'interactions',
  'mistral-chat',
])

export interface CatalogApiInfo {
  protocol: string
  api?: OpenCodeCatalogApi
  baseUrl?: string
  sdk?: { aisdk?: string; opencodeai?: string }
  compatibility?: { reasoningField?: string; maxTokensField?: string; mediaInput?: string }
}

export interface CatalogModelInfo {
  id: string
  name: string
  providerID: string
  type: string
  api: OpenCodeCatalogApi
  recommendedApi?: string
  family?: string
  releaseDate?: string
  status?: string
  apis: Record<string, CatalogApiInfo>
  catalog: OpenCodeCatalogModel
}

export interface CatalogProviderInfo {
  id: string
  name: string
  env: string[]
  doc?: string
  models: Record<string, CatalogModelInfo>
}

export interface CatalogSnapshot {
  source: string
  updatedAt: number
  providers: Record<string, CatalogProviderInfo>
}

interface CatalogCacheMeta {
  version?: number
  updatedAt: number
  etag?: string
  digest?: string
  source?: string
  /** Per-source ETags/digests so multi-source refreshes revalidate correctly. */
  sources?: Record<string, { etag?: string; digest?: string }>
}

interface CatalogCacheFile {
  meta: CatalogCacheMeta
  providers: Record<string, CatalogProviderInfo>
}

export interface CatalogRefreshResult {
  ok: boolean
  source?: string
  updatedAt?: number
  providers?: number
  models?: number
  fromCache?: boolean
  error?: string
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR) return resolve(process.env.OPENCODE_DATA_DIR)
  const xdg = process.env.XDG_DATA_HOME
  return join(xdg ? resolve(xdg) : join(homedir(), '.local', 'share'), 'opencode')
}

function getConfigDir(): string {
  if (process.env.OPENCODE_CONFIG_DIR) return resolve(process.env.OPENCODE_CONFIG_DIR)
  const xdg = process.env.XDG_CONFIG_HOME
  return join(xdg ? resolve(xdg) : join(homedir(), '.config'), 'opencode')
}

function getCacheCandidates(): string[] {
  return [
    join(getDataDir(), 'cache', 'vapecode-models.json'),
    join(getConfigDir(), 'cache', 'vapecode-models.json'),
  ]
}

function isOffline(): boolean {
  const value = process.env.VAPECODE_MODELS_OFFLINE ?? process.env.VAPECODE_SKIP_MODELS_SYNC
  return typeof value === 'string' && /^(1|true|yes)$/i.test(value.trim())
}

function getLocalPath(): string | undefined {
  const value = process.env.VAPECODE_MODELS_PATH ?? process.env.OPENCODE_MODELS_PATH
  return value && value.trim() ? value.trim() : undefined
}

function getSources(): string[] {
  const override = process.env.VAPECODE_MODELS_URL ?? process.env.OPENCODE_MODELS_URL
  if (override && override.trim()) {
    return override
      .split(',')
      .map((url) => url.trim())
      .filter(Boolean)
  }
  return DEFAULT_SOURCES
}

// ---------------------------------------------------------------------------
// models.dev v1 -> v2 conversion (mirrors OpenCode's models-dev/v1.ts)
// ---------------------------------------------------------------------------

const RESPONSES_BY_DEFAULT = new Set(['@ai-sdk/openai', '@ai-sdk/azure', '@ai-sdk/xai'])

export function isV1Catalog(catalog: Record<string, unknown>): boolean {
  return Object.values(catalog).some(
    (provider) => isRecord(provider) && typeof provider.npm === 'string',
  )
}

function convertV1Cost(input: any): any {
  if (!isRecord(input)) return undefined
  const tiers = Array.isArray(input.tiers) ? input.tiers.filter(isRecord) : []
  return {
    text: {
      input: {
        price: typeof input.input === 'number' ? input.input : 0,
        cache: { read: input.cache_read, write: input.cache_write },
        overrides: tiers.map((tier: any) => ({
          when: { context: { gt: tier?.tier?.size ?? 0 } },
          price: tier?.input,
          cache: { read: tier?.cache_read, write: tier?.cache_write },
        })),
      },
      output: {
        price: typeof input.output === 'number' ? input.output : 0,
        overrides: tiers.map((tier: any) => ({
          when: { context: { gt: tier?.tier?.size ?? 0 } },
          price: tier?.output,
        })),
      },
    },
  }
}

function convertV1Reasoning(model: any): any {
  if (!model.reasoning) return { supported: false }
  const options: any[] = Array.isArray(model.reasoning_options) ? model.reasoning_options : []
  const effort = options.find((option) => option?.type === 'effort')
  const budget = options.find((option) => option?.type === 'budget_tokens')
  return {
    supported: true,
    ...(options.some((option) => option?.type === 'toggle') ? { toggle: true } : {}),
    ...(effort
      ? {
          effort: (Array.isArray(effort.values) ? effort.values : []).filter(
            (value: unknown): value is string => value !== null && value !== 'null' && typeof value === 'string',
          ),
        }
      : {}),
    ...(budget
      ? {
          budget: {
            ...(budget.min !== undefined ? { min: budget.min } : {}),
            ...(budget.max !== undefined ? { max: budget.max } : {}),
          },
        }
      : {}),
  }
}

function convertV1Model(model: any, provider: any): any {
  const npm = model.provider?.npm ?? provider.npm
  const shape = model.provider?.shape
  const protocol =
    shape === 'responses' || (shape === undefined && RESPONSES_BY_DEFAULT.has(npm))
      ? 'responses'
      : 'chat-completions'
  const field =
    typeof model.interleaved === 'string'
      ? model.interleaved
      : isRecord(model.interleaved) && typeof model.interleaved.field === 'string'
        ? model.interleaved.field
        : undefined
  return {
    id: model.id,
    type: model.type ?? 'chat',
    name: model.name,
    family: model.family,
    release_date: model.release_date,
    status: model.status,
    modalities: model.modalities ?? { input: ['text'], output: ['text'] },
    capabilities: {
      tools: { supported: model.tool_call ?? false },
      reasoning: convertV1Reasoning(model),
      temperature: model.temperature,
    },
    limit: model.limit,
    cost: model.cost ? convertV1Cost(model.cost) : undefined,
    api: {
      [protocol]: {
        base_url: model.provider?.api ?? provider.api ?? '',
        sdk: { aisdk: npm },
        ...(field ? { compatibility: { reasoning_field: field } } : {}),
      },
    },
  }
}

export function convertV1Catalog(catalog: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [key, value] of Object.entries(catalog)) {
    if (!isRecord(value) || typeof value.npm !== 'string') {
      out[key] = value
      continue
    }
    if (typeof value.id !== 'string' || typeof value.name !== 'string' || !isRecord(value.models)) {
      continue
    }
    const models: Record<string, any> = {}
    for (const [id, rawModel] of Object.entries(value.models)) {
      if (
        !isRecord(rawModel) ||
        typeof rawModel.id !== 'string' ||
        typeof rawModel.name !== 'string'
      ) {
        continue
      }
      models[id] = convertV1Model(rawModel, value)
    }
    out[key] = {
      id: value.id,
      name: value.name,
      env: Array.isArray(value.env) ? value.env : [],
      doc: value.doc,
      models,
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// OpenCode bundled catalog (API-bucketed) -> models.dev v2 shape
// ---------------------------------------------------------------------------
//
// anomalyco/opencode ships `packages/ai/src/providers/catalog/<provider>.json`
// as `{ <api>: { <modelID>: { capabilities, compatibility, limits, cost,
// modalities } } }`. There is no provider id, model name/type or base URL in
// the file, so those come from the source name and the provider registry.

function isRepoCatalog(catalog: Record<string, unknown>): boolean {
  const keys = Object.keys(catalog)
  if (keys.length === 0) return false
  return keys.every(
    (key) =>
      SUPPORTED_PROTOCOLS.has(key) &&
      isRecord(catalog[key]) &&
      !isRecord((catalog[key] as Record<string, unknown>).models),
  )
}

function repoCatalogProviderID(source: string | undefined, raw: Record<string, any>): string {
  if (typeof raw.provider === 'string' && raw.provider) return raw.provider
  if (typeof raw.id === 'string' && raw.id && !SUPPORTED_PROTOCOLS.has(raw.id)) return raw.id
  if (source) {
    const file = basename(source.split('?')[0]).replace(/\.json$/i, '')
    if (file && file !== 'api' && file !== 'catalog' && file !== 'models') return file
  }
  return 'opencode'
}

/**
 * Pick the API bucket a model belongs to, mirroring OpenCode's `bundled()`
 * catalog helper: the model's `recommended_api` when the provider serves it,
 * else the first served API whose bucket contains the model.
 */
export function selectModelApi(
  buckets: Record<string, Record<string, unknown> | undefined>,
  modelID: string,
  recommendedApi: string | undefined,
  servedApis: readonly string[],
): string | undefined {
  const matches = (api: string) => {
    const bucket = buckets[api]
    return isRecord(bucket) && Object.hasOwn(bucket, modelID)
  }
  if (recommendedApi && servedApis.includes(recommendedApi) && matches(recommendedApi)) {
    return recommendedApi
  }
  return servedApis.find(matches)
}

export function convertRepoCatalog(
  catalog: Record<string, Record<string, any>>,
  providerID: string,
): Record<string, any> {
  const definition = resolveProviderDefinition(providerID)
  const servedApis = SUPPORTED_APIS.filter((api) => definition.apis.includes(api))
  const buckets: Record<string, Record<string, any>> = {}
  for (const api of SUPPORTED_APIS) {
    const bucket = catalog[api]
    if (isRecord(bucket)) buckets[api] = bucket
  }
  const modelIDs = new Set<string>()
  for (const bucket of Object.values(buckets)) {
    for (const modelID of Object.keys(bucket)) modelIDs.add(modelID)
  }
  const models: Record<string, any> = {}
  for (const modelID of modelIDs) {
    const present: Record<string, Record<string, any>> = {}
    let recommended: string | undefined
    for (const api of SUPPORTED_APIS) {
      const entry = buckets[api]?.[modelID]
      if (!isRecord(entry)) continue
      present[api] = entry
      if (!recommended && typeof entry.recommended_api === 'string') recommended = entry.recommended_api
    }
    const api =
      selectModelApi(present, modelID, recommended, servedApis) ?? Object.keys(present)[0]
    if (!api) continue
    const entry = present[api]
    const compatibility = isRecord(entry.compatibility) ? entry.compatibility : undefined
    models[modelID] = {
      id: modelID,
      name: modelID,
      type: 'chat',
      modalities: entry.modalities,
      capabilities: entry.capabilities,
      limit: entry.limits,
      cost: entry.cost,
      recommended_api: api,
      api: {
        [api]: compatibility ? { compatibility } : {},
      },
    }
  }
  return {
    id: providerID,
    name: definition.name,
    env: definition.auth.env,
    models,
  }
}

// ---------------------------------------------------------------------------
// v2 normalization
// ---------------------------------------------------------------------------

// Mirrors OpenCode's `script/catalog.ts` PROVIDERS table and `models-dev.ts`
// route(): the protocol name is the API when the server serves it; otherwise
// the `sdk.opencodeai` package path / `sdk.aisdk` name maps to it.
const SDK_OPENCODEAI_ENTRYPOINTS: Array<[string, OpenCodeCatalogApi]> = [
  ['/google/interactions', 'interactions'],
  ['/openai/responses', 'responses'],
  ['/openai/chat', 'chat-completions'],
  ['/google', 'generate-content'],
  ['/mistral', 'mistral-chat'],
  ['/anthropic-compatible', 'messages'],
  ['/anthropic', 'messages'],
]

const SDK_AISDK_PACKAGES: Array<[string, OpenCodeCatalogApi]> = [
  ['@ai-sdk/anthropic', 'messages'],
  ['@ai-sdk/openai-compatible', 'chat-completions'],
  ['@ai-sdk/groq', 'chat-completions'],
  ['@ai-sdk/google', 'generate-content'],
  ['@ai-sdk/google-vertex', 'generate-content'],
  ['@ai-sdk/mistral', 'mistral-chat'],
  ['@ai-sdk/openai', 'responses'],
  ['@ai-sdk/azure', 'responses'],
  ['@ai-sdk/xai', 'responses'],
]

function mapSdkEntrypoint(sdk: string | undefined): OpenCodeCatalogApi | undefined {
  if (!sdk) return undefined
  for (const [suffix, api] of SDK_OPENCODEAI_ENTRYPOINTS) {
    if (sdk.endsWith(suffix)) return api
  }
  return undefined
}

function mapAisdk(sdk: string | undefined): OpenCodeCatalogApi | undefined {
  if (!sdk) return undefined
  for (const [name, api] of SDK_AISDK_PACKAGES) {
    if (sdk === name || sdk.startsWith(`${name}/`)) return api
  }
  if (sdk.includes('anthropic')) return 'messages'
  if (sdk.includes('mistral')) return 'mistral-chat'
  if (sdk.startsWith('@ai-sdk/google')) return 'generate-content'
  return undefined
}

function mapApiEntry(
  protocol: string,
  entry: any,
): OpenCodeCatalogApi | undefined {
  const opencodeSdk = typeof entry?.sdk?.opencodeai === 'string' ? entry.sdk.opencodeai : undefined
  const aisdk = typeof entry?.sdk?.aisdk === 'string' ? entry.sdk.aisdk : undefined
  if (protocol === 'chat-completions') {
    // OpenCode's mistral provider sends `mistral-chat` over the Chat Completions shape.
    if (opencodeSdk && mapSdkEntrypoint(opencodeSdk) === 'mistral-chat') return 'mistral-chat'
    if (aisdk && mapAisdk(aisdk) === 'mistral-chat') return 'mistral-chat'
    return 'chat-completions'
  }
  if (SUPPORTED_PROTOCOLS.has(protocol)) {
    return protocol as OpenCodeCatalogApi
  }
  const mapped = mapSdkEntrypoint(opencodeSdk) ?? mapAisdk(aisdk)
  if (mapped) return mapped
  return undefined
}

function firstCacheWrite(value: unknown): number {
  if (typeof value === 'number') return value
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      if (typeof item === 'number') return item
    }
  }
  return 0
}

function priceNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeReasoningDefault(value: unknown): OpenCodeCatalogReasoningDefault | undefined {
  if (!isRecord(value)) return undefined
  const type = value.type
  const raw = value.value
  if (type === 'toggle' && typeof raw === 'boolean') return { type, value: raw }
  if (type === 'effort' && typeof raw === 'string') return { type, value: raw }
  if (type === 'budget' && typeof raw === 'number') return { type, value: raw }
  return undefined
}

function normalizeReasoningBudget(value: unknown): { min?: number; max?: number } | undefined {
  if (!isRecord(value)) return undefined
  const min = typeof value.min === 'number' ? value.min : undefined
  const max = typeof value.max === 'number' ? value.max : undefined
  if (min === undefined && max === undefined) return undefined
  return { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) }
}

function normalizeReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const efforts = value.filter(
    (effort): effort is string => typeof effort === 'string' && effort.length > 0,
  )
  return efforts.length > 0 ? efforts : undefined
}

/** Extract the richer reasoning metadata OpenCode's catalogs carry. */
function readReasoningMeta(reasoning: Record<string, any>): {
  efforts?: string[]
  default?: OpenCodeCatalogReasoningDefault
  toggle?: boolean
  budget?: { min?: number; max?: number }
  updates?: boolean
} {
  return {
    efforts: normalizeReasoningEfforts(reasoning.effort),
    default: normalizeReasoningDefault(reasoning.default),
    toggle: reasoning.toggle === true ? true : undefined,
    budget: normalizeReasoningBudget(reasoning.budget),
    updates: reasoning.updates === true ? true : undefined,
  }
}

function isFreeModelId(id: string): boolean {
  return id.toLowerCase().endsWith('-free')
}

function normalizeModel(
  providerID: string,
  modelKey: string,
  raw: any,
): CatalogModelInfo | undefined {
  if (!isRecord(raw)) return undefined
  const id = typeof raw.id === 'string' && raw.id ? raw.id : modelKey
  const type = typeof raw.type === 'string' ? raw.type : 'chat'
  // Only chat models are offered for sessions, matching OpenCode.
  if (type !== 'chat') return undefined

  const definition = resolveProviderDefinition(providerID)
  const servedByProvider = new Set<ProviderLanguageApi>(definition.apis)
  const apis: Record<string, CatalogApiInfo> = {}
  for (const [protocol, rawApi] of Object.entries(isRecord(raw.api) ? raw.api : {})) {
    if (!isRecord(rawApi)) continue
    const compatibility = isRecord(rawApi.compatibility) ? rawApi.compatibility : undefined
    apis[protocol] = {
      protocol,
      api: mapApiEntry(protocol, rawApi),
      baseUrl: typeof rawApi.base_url === 'string' ? rawApi.base_url : undefined,
      sdk: isRecord(rawApi.sdk)
        ? {
            aisdk: typeof rawApi.sdk.aisdk === 'string' ? rawApi.sdk.aisdk : undefined,
            opencodeai: typeof rawApi.sdk.opencodeai === 'string' ? rawApi.sdk.opencodeai : undefined,
          }
        : undefined,
      compatibility: compatibility
        ? {
            // OpenCode's bundled catalogs use camelCase; models.dev uses
            // snake_case. Accept both.
            reasoningField:
              typeof compatibility.reasoning_field === 'string'
                ? compatibility.reasoning_field
                : typeof compatibility.reasoningField === 'string'
                  ? compatibility.reasoningField
                  : undefined,
            maxTokensField:
              typeof compatibility.max_tokens_field === 'string'
                ? compatibility.max_tokens_field
                : typeof compatibility.maxTokensField === 'string'
                  ? compatibility.maxTokensField
                  : undefined,
            mediaInput:
              typeof compatibility.media_input === 'string'
                ? compatibility.media_input
                : typeof compatibility.mediaInput === 'string'
                  ? compatibility.mediaInput
                  : undefined,
          }
        : undefined,
    }
  }

  const recommendedApi = typeof raw.recommended_api === 'string' ? raw.recommended_api : undefined
  const servedApis = Object.values(apis).filter(
    (entry) => entry.api && servedByProvider.has(entry.api),
  )
  const fallbackApis = servedApis.length > 0
    ? servedApis
    : Object.values(apis).filter((entry) => entry.api)
  const chosen =
    fallbackApis.find((entry) => entry.protocol === recommendedApi) ??
    fallbackApis.find((entry) => entry.api === recommendedApi) ??
    fallbackApis[0]
  const api: OpenCodeCatalogApi = chosen?.api ?? 'chat-completions'
  const chosenEntry = chosen ? apis[chosen.protocol] : undefined

  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {}
  const tools = isRecord(capabilities.tools) ? capabilities.tools : {}
  const reasoning = isRecord(capabilities.reasoning) ? capabilities.reasoning : {}
  const limit = isRecord(raw.limit) ? raw.limit : {}
  const context = typeof limit.context === 'number' ? limit.context : 200000
  const input = typeof limit.input === 'number' ? limit.input : context
  const output = typeof limit.output === 'number' ? limit.output : 32000
  const cost = isRecord(raw.cost) ? raw.cost : undefined
  const textCost = isRecord(cost?.text) ? cost.text : undefined
  const inputCost = isRecord(textCost?.input) ? textCost.input : undefined
  const outputCost = isRecord(textCost?.output) ? textCost.output : undefined
  const inputPrice = typeof inputCost?.price === 'number' ? inputCost.price : undefined
  const outputPrice = typeof outputCost?.price === 'number' ? outputCost.price : undefined
  const zeroCost = inputPrice === 0 && outputPrice === 0
  const free = zeroCost && isFreeModelId(id)
  const modalities = isRecord(raw.modalities) ? raw.modalities : {}
  const inputModalities: unknown[] = Array.isArray(modalities.input) ? modalities.input : []
  const reasoningMeta = readReasoningMeta(reasoning)
  const status = typeof raw.status === 'string' ? raw.status : undefined

  const catalog: OpenCodeCatalogModel = {
    id,
    api,
    context,
    input,
    output,
    ...(status ? { status } : {}),
    inputPrice: inputPrice ?? 0,
    outputPrice: outputPrice ?? 0,
    cacheReadPrice: priceNumber(inputCost?.cache?.read) ?? 0,
    cacheWritePrice: firstCacheWrite(inputCost?.cache?.write),
    zeroCost,
    free,
    reasoning: Boolean(reasoning.supported),
    ...(reasoningMeta.efforts ? { reasoningEfforts: reasoningMeta.efforts } : {}),
    ...(reasoningMeta.default ? { reasoningDefault: reasoningMeta.default } : {}),
    ...(reasoningMeta.toggle ? { reasoningToggle: true } : {}),
    ...(reasoningMeta.budget ? { reasoningBudget: reasoningMeta.budget } : {}),
    ...(reasoningMeta.updates ? { reasoningUpdates: true } : {}),
    tools: Boolean(tools.supported),
    temperature: Boolean(capabilities.temperature),
    vision: inputModalities.some(
      (modality) => typeof modality === 'string' && modality.startsWith('image'),
    ),
    reasoningField:
      chosenEntry?.compatibility?.reasoningField ??
      definition.compatibility?.reasoningField ??
      'reasoning_content',
    maxTokensField:
      chosenEntry?.compatibility?.maxTokensField ?? definition.compatibility?.maxTokensField,
  }

  return {
    id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : id,
    providerID,
    type,
    api,
    recommendedApi,
    family: typeof raw.family === 'string' ? raw.family : undefined,
    releaseDate: typeof raw.release_date === 'string' ? raw.release_date : undefined,
    status,
    apis,
    catalog,
  }
}

export function normalizeCatalog(
  rawCatalog: Record<string, any>,
): Record<string, CatalogProviderInfo> {
  const providers: Record<string, CatalogProviderInfo> = {}
  for (const [providerKey, rawProvider] of Object.entries(rawCatalog)) {
    if (!isRecord(rawProvider) || !isRecord(rawProvider.models)) continue
    const providerID = typeof rawProvider.id === 'string' && rawProvider.id ? rawProvider.id : providerKey
    const models: Record<string, CatalogModelInfo> = {}
    for (const [modelKey, rawModel] of Object.entries(rawProvider.models)) {
      const model = normalizeModel(providerID, modelKey, rawModel)
      if (model) models[model.id] = model
    }
    providers[providerKey] = {
      id: providerID,
      name: typeof rawProvider.name === 'string' ? rawProvider.name : providerID,
      env: Array.isArray(rawProvider.env)
        ? rawProvider.env.filter((name: unknown): name is string => typeof name === 'string')
        : [],
      doc: typeof rawProvider.doc === 'string' ? rawProvider.doc : undefined,
      models,
    }
  }
  return providers
}

function decodeCatalogJson(text: string, source?: string): Record<string, any> {
  const parsed = JSON.parse(text)
  if (!isRecord(parsed)) throw new Error('Model catalog response is not a JSON object')
  if (isV1Catalog(parsed)) return convertV1Catalog(parsed)
  if (isRepoCatalog(parsed)) {
    const providerID = repoCatalogProviderID(source, parsed)
    return { [providerID]: convertRepoCatalog(parsed as Record<string, Record<string, any>>, providerID) }
  }
  return parsed
}

/**
 * Merge a normalized catalog into an accumulator. Earlier sources win (the
 * OpenCode bundled catalogs are richer), so fallback sources only fill in
 * providers/models that are missing or have no metadata yet.
 */
function mergeCatalog(
  target: Record<string, CatalogProviderInfo>,
  incoming: Record<string, CatalogProviderInfo>,
): void {
  for (const [key, provider] of Object.entries(incoming)) {
    const existing =
      target[key] ?? Object.values(target).find((entry) => entry.id === provider.id)
    if (!existing) {
      target[key] = provider
      continue
    }
    for (const [modelID, model] of Object.entries(provider.models)) {
      const existingModel = existing.models[modelID]
      if (!existingModel) {
        existing.models[modelID] = model
        continue
      }
      // Enrich metadata that earlier (bundled) catalogs lack. Deprecation is
      // authoritative: a later source marking a model deprecated always wins.
      if (!existingModel.family && model.family) existingModel.family = model.family
      if (!existingModel.releaseDate && model.releaseDate) existingModel.releaseDate = model.releaseDate
      if (!existingModel.status && model.status) existingModel.status = model.status
      if (!existingModel.catalog.status && model.catalog.status) {
        existingModel.catalog.status = model.catalog.status
      }
      if (model.status === 'deprecated' || model.catalog.status === 'deprecated') {
        existingModel.status = 'deprecated'
        existingModel.catalog.status = 'deprecated'
      }
    }
    if (!existing.env.length && provider.env.length) existing.env = provider.env
    if (!existing.doc && provider.doc) existing.doc = provider.doc
    if (!existing.name && provider.name) existing.name = provider.name
  }
}

/**
 * Drop catalog models that must not be offered for sessions:
 * - any model marked `deprecated` (for every provider);
 * - for the OpenCode gateway provider (and any free-eligible provider), when a
 *   live served-id set is known, models that upstream does not serve.
 */
export function filterAvailableModels(
  providers: Record<string, CatalogProviderInfo>,
  liveModelIDs?: ReadonlySet<string>,
): Record<string, CatalogProviderInfo> {
  const filtered: Record<string, CatalogProviderInfo> = {}
  for (const [key, provider] of Object.entries(providers)) {
    const definition = resolveProviderDefinition(provider.id)
    const applyLive = Boolean(liveModelIDs) && (provider.id === 'opencode' || definition.freeEligible === true)
    const models: Record<string, CatalogModelInfo> = {}
    for (const [modelID, model] of Object.entries(provider.models)) {
      if (model.status === 'deprecated' || model.catalog.status === 'deprecated') continue
      if (applyLive && !liveModelIDs!.has(modelID) && !liveModelIDs!.has(model.id)) continue
      models[modelID] = model
    }
    filtered[key] = { ...provider, models }
  }
  return filtered
}

// ---------------------------------------------------------------------------
// Cache state
// ---------------------------------------------------------------------------

let memoryCatalog: CatalogSnapshot | undefined
let memoryMeta: CatalogCacheMeta | undefined
let memoryLoaded = false
let startupStarted = false

export function resetCatalogState(): void {
  memoryCatalog = undefined
  memoryMeta = undefined
  memoryLoaded = false
}

function countModels(providers: Record<string, CatalogProviderInfo>): number {
  let total = 0
  for (const provider of Object.values(providers)) total += Object.keys(provider.models).length
  return total
}

function buildSnapshot(
  providers: Record<string, CatalogProviderInfo>,
  meta: CatalogCacheMeta,
): CatalogSnapshot {
  return {
    source: meta.source ?? 'cache',
    updatedAt: meta.updatedAt,
    providers,
  }
}

function readCacheSync(): void {
  for (const file of getCacheCandidates()) {
    try {
      const text = readFileSync(file, 'utf8')
      const parsed = JSON.parse(text) as CatalogCacheFile
      if (
        !isRecord(parsed) ||
        !isRecord(parsed.meta) ||
        parsed.meta.version !== CACHE_VERSION ||
        typeof parsed.meta.updatedAt !== 'number' ||
        !isRecord(parsed.providers)
      ) {
        continue
      }
      memoryMeta = parsed.meta
      memoryCatalog = buildSnapshot(parsed.providers, parsed.meta)
      return
    } catch {
      // Missing or corrupt cache; try the next location.
    }
  }
}

function readLocalPathSync(path: string): boolean {
  try {
    const raw = decodeCatalogJson(readFileSync(path, 'utf8'), path)
    const providers = filterAvailableModels(normalizeCatalog(raw))
    if (Object.keys(providers).length === 0) return false
    const meta: CatalogCacheMeta = {
      version: CACHE_VERSION,
      updatedAt: Date.now(),
      source: path,
      digest: createHash('sha256').update(JSON.stringify(providers)).digest('hex'),
    }
    memoryMeta = meta
    memoryCatalog = buildSnapshot(providers, meta)
    return true
  } catch {
    return false
  }
}

function ensureLoaded(): void {
  if (memoryLoaded) return
  memoryLoaded = true
  if (isOffline()) return
  const localPath = getLocalPath()
  if (localPath) {
    if (readLocalPathSync(localPath)) return
  }
  readCacheSync()
}

async function writeCache(
  providers: Record<string, CatalogProviderInfo>,
  meta: CatalogCacheMeta,
): Promise<void> {
  const payload: CatalogCacheFile = { meta, providers }
  const body = JSON.stringify(payload)
  const candidates = getCacheCandidates()
  for (const file of candidates) {
    try {
      await mkdir(dirname(file), { recursive: true })
      const temp = `${file}.${process.pid}.tmp`
      await writeFile(temp, body, 'utf8')
      await rename(temp, file)
      return
    } catch {
      // Try the fallback cache location.
    }
  }
}

// ---------------------------------------------------------------------------
// Public read API
// ---------------------------------------------------------------------------

export function getCatalog(): CatalogSnapshot | undefined {
  if (isOffline()) return undefined
  ensureLoaded()
  return memoryCatalog
}

export function getCatalogProvider(providerID: string): CatalogProviderInfo | undefined {
  const providers = getCatalog()?.providers
  if (!providers) return undefined
  const direct = providers[providerID]
  if (direct) return direct
  return Object.values(providers).find((provider) => provider.id === providerID)
}

export function getCatalogModel(
  providerID: string,
  modelID: string,
): CatalogModelInfo | undefined {
  return getCatalogProvider(providerID)?.models[modelID]
}

export function listCatalogModels(providerID: string): string[] {
  const provider = getCatalogProvider(providerID)
  return provider ? Object.keys(provider.models).sort() : []
}

export function getProviderModelMetadata(
  providerID: string,
  modelID: string,
): CatalogModelInfo | undefined {
  return getCatalogModel(providerID, modelID)
}

export function getProviderEnv(providerID: string): string[] | undefined {
  const provider = getCatalogProvider(providerID)
  return provider && provider.env.length > 0 ? provider.env : undefined
}

export function listCatalogProviders(): CatalogProviderInfo[] {
  const providers = getCatalog()?.providers
  return providers ? Object.values(providers) : []
}

export function getProviderCatalogModels(
  providerID: string,
): Record<string, OpenCodeCatalogModel> {
  const provider = getCatalogProvider(providerID)
  if (!provider || Object.keys(provider.models).length === 0) return {}
  const models: Record<string, OpenCodeCatalogModel> = {}
  for (const [id, info] of Object.entries(provider.models)) {
    models[id] = info.catalog
  }
  return models
}

export function getProviderCatalogModel(
  providerID: string,
  modelID: string,
): OpenCodeCatalogModel | undefined {
  return getCatalogModel(providerID, modelID)?.catalog
}

export function getProviderFreeModels(providerID: string): string[] {
  return Object.values(getProviderCatalogModels(providerID))
    .filter((model) => model.free)
    .map((model) => model.id)
    .sort()
}

export function getOpenCodeCatalogModel(id: string): OpenCodeCatalogModel | undefined {
  return getProviderCatalogModel('opencode', id)
}

export function getOpenCodeModels(): Record<string, OpenCodeCatalogModel> {
  return getProviderCatalogModels('opencode')
}

export function getOpenCodeFreeModels(): string[] {
  return getProviderFreeModels('opencode')
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

interface FetchOutcome {
  status: number
  text?: string
  etag?: string
}

async function fetchSource(url: string, etag: string | undefined, timeoutMs: number): Promise<FetchOutcome> {
  const headers: Record<string, string> = {
    'user-agent': 'vapecode-cli',
    accept: 'application/json',
  }
  if (etag) headers['if-none-match'] = etag
  const response = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (response.status === 304) {
    return { status: 304, etag: response.headers.get('etag') ?? etag }
  }
  if (!response.ok) {
    const error = new Error(`${url} returned HTTP ${response.status}`) as Error & { status?: number }
    error.status = response.status
    throw error
  }
  return {
    status: response.status,
    text: await response.text(),
    etag: response.headers.get('etag') ?? undefined,
  }
}

export interface CatalogRefreshOptions {
  force?: boolean
  timeoutMs?: number
}

const OPENCODE_DEFAULT_INFERENCE_URL = 'https://opencode.ai/inference'
const LIVE_MODELS_TIMEOUT_MS = 5_000

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

function normalizeInferenceRoot(value: string): string {
  const url = trimTrailingSlash(value.trim())
  for (const variant of ['/openai/v1', '/anthropic/v1', '/google/v1beta', '/xai/v1']) {
    if (url.endsWith(variant)) return url.slice(0, -variant.length)
  }
  return url
}

function getOpenCodeLiveModelsUrl(): string {
  const override = process.env.VAPECODE_OPENCODE_MODELS_URL
  if (override && override.trim()) return override.trim()
  const envRoot = process.env.OPENCODE_INFERENCE_URL ?? process.env.OPENCODE_BASE_URL
  const root =
    envRoot && envRoot.trim()
      ? normalizeInferenceRoot(envRoot)
      : OPENCODE_DEFAULT_INFERENCE_URL
  return `${root}/openai/v1/models`
}

/**
 * Best-effort fetch of the OpenCode gateway's live served model IDs.
 * Returns undefined on any error, timeout or empty response so refresh never
 * fails because of this lookup (live intersection is then skipped).
 */
async function fetchOpenCodeLiveModelIDs(timeoutMs: number): Promise<Set<string> | undefined> {
  try {
    const response = await fetch(getOpenCodeLiveModelsUrl(), {
      headers: { accept: 'application/json', 'user-agent': 'vapecode-cli' },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(timeoutMs, LIVE_MODELS_TIMEOUT_MS)),
    })
    if (!response.ok) return undefined
    const parsed = await response.json()
    const entries: unknown[] = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.data)
        ? parsed.data
        : []
    const ids = new Set<string>()
    for (const entry of entries) {
      if (typeof entry === 'string' && entry) ids.add(entry)
      else if (isRecord(entry) && typeof entry.id === 'string' && entry.id) ids.add(entry.id)
    }
    return ids.size > 0 ? ids : undefined
  } catch {
    return undefined
  }
}

export async function refreshCatalog(
  options: CatalogRefreshOptions = {},
): Promise<CatalogRefreshResult> {
  if (isOffline()) {
    return {
      ok: false,
      error: 'Model catalog sync is disabled (offline mode).',
    }
  }
  const force = options.force === true
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  // Local file override: read and normalize it directly.
  const localPath = getLocalPath()
  if (localPath) {
    try {
      const raw = decodeCatalogJson(await readFile(localPath, 'utf8'), localPath)
      const providers = filterAvailableModels(normalizeCatalog(raw))
      if (Object.keys(providers).length === 0) {
        return { ok: false, error: `Model catalog at ${localPath} contains no providers.` }
      }
      const meta: CatalogCacheMeta = {
        version: CACHE_VERSION,
        updatedAt: Date.now(),
        source: localPath,
        digest: createHash('sha256').update(JSON.stringify(providers)).digest('hex'),
      }
      memoryMeta = meta
      memoryCatalog = buildSnapshot(providers, meta)
      memoryLoaded = true
      return {
        ok: true,
        source: localPath,
        updatedAt: meta.updatedAt,
        providers: Object.keys(providers).length,
        models: countModels(providers),
      }
    } catch (error: any) {
      return { ok: false, error: `Failed to read ${localPath}: ${error?.message ?? String(error)}` }
    }
  }

  ensureLoaded()
  if (
    !force &&
    memoryCatalog &&
    memoryMeta &&
    Date.now() - memoryMeta.updatedAt < CACHE_TTL_MS
  ) {
    return {
      ok: true,
      source: memoryCatalog.source,
      updatedAt: memoryMeta.updatedAt,
      providers: Object.keys(memoryCatalog.providers).length,
      models: countModels(memoryCatalog.providers),
      fromCache: true,
    }
  }

  const errors: string[] = []
  const sources = getSources()
  const merged: Record<string, CatalogProviderInfo> = {}
  let mergedDigest: string | undefined
  const sourceMeta: Record<string, { etag?: string; digest?: string }> = {}
  const unchangedSources: string[] = []
  const fetchedText = new Map<string, { text: string; etag?: string }>()
  const previousSources = memoryMeta?.sources ?? {}

  const previousMetaFor = (source: string): { etag?: string; digest?: string } => {
    const stored = previousSources[source]
    if (stored) return stored
    // Legacy single-source cache files only carry a top-level etag.
    if (memoryMeta && memoryMeta.source === source && memoryMeta.etag) {
      return { etag: memoryMeta.etag, digest: memoryMeta.digest }
    }
    return {}
  }

  for (const source of sources) {
    const previous = previousMetaFor(source)
    try {
      const outcome = await fetchSource(
        source,
        force || !memoryCatalog ? undefined : previous.etag,
        timeoutMs,
      )
      if (outcome.status === 304 && memoryCatalog) {
        // This source is unchanged; keep its metadata and decide after all
        // sources have answered whether a rebuild is needed.
        unchangedSources.push(source)
        sourceMeta[source] = {
          etag: outcome.etag ?? previous.etag,
          digest: previous.digest,
        }
        continue
      }
      if (!outcome.text) throw new Error('Empty response')
      fetchedText.set(source, { text: outcome.text, etag: outcome.etag })
      sourceMeta[source] = {
        etag: outcome.etag,
        digest: createHash('sha256').update(outcome.text).digest('hex'),
      }
    } catch (error: any) {
      errors.push(`${source}: ${error?.message ?? String(error)}`)
    }
  }

  const sourceSetUnchanged =
    sources.length > 0 &&
    unchangedSources.length === sources.length &&
    Object.keys(previousSources).length === sources.length &&
    sources.every((source) => source in previousSources)

  if (sourceSetUnchanged && memoryCatalog) {
    // Every source is unchanged and none were added or removed: reuse cache.
    const now = Date.now()
    const meta: CatalogCacheMeta = {
      ...memoryMeta,
      version: CACHE_VERSION,
      updatedAt: now,
      source: sources[0],
      ...(sourceMeta[sources[0]]?.etag ? { etag: sourceMeta[sources[0]].etag } : {}),
      sources: sourceMeta,
    }
    memoryMeta = meta
    memoryCatalog = buildSnapshot(memoryCatalog.providers, meta)
    void writeCache(memoryCatalog.providers, meta).catch(() => {})
    return {
      ok: true,
      source: meta.source,
      updatedAt: meta.updatedAt,
      providers: Object.keys(memoryCatalog.providers).length,
      models: countModels(memoryCatalog.providers),
      fromCache: true,
    }
  }

  // At least one source changed (or the source list changed). Re-fetch any
  // source that answered 304 unconditionally so the merged catalog stays
  // consistent instead of mixing stale and fresh sources.
  for (const source of unchangedSources) {
    try {
      const outcome = await fetchSource(source, undefined, timeoutMs)
      if (!outcome.text) throw new Error('Empty response')
      fetchedText.set(source, { text: outcome.text, etag: outcome.etag })
      sourceMeta[source] = {
        etag: outcome.etag,
        digest: createHash('sha256').update(outcome.text).digest('hex'),
      }
    } catch (error: any) {
      errors.push(`${source}: ${error?.message ?? String(error)}`)
    }
  }

  for (const source of sources) {
    const fetched = fetchedText.get(source)
    if (!fetched) continue
    try {
      const raw = decodeCatalogJson(fetched.text, source)
      const providers = normalizeCatalog(raw)
      if (Object.keys(providers).length === 0) throw new Error('Catalog contained no providers')
      // Sources are layered (OpenCode bundles first, then models.dev), so merge
      // instead of stopping at the first success. Later sources fill gaps and
      // override per model, keeping the richer bundled metadata when it exists.
      mergeCatalog(merged, providers)
      mergedDigest = createHash('sha256')
        .update(`${mergedDigest ?? ''}:${fetched.text}`)
        .digest('hex')
    } catch (error: any) {
      errors.push(`${source}: ${error?.message ?? String(error)}`)
    }
  }

  if (Object.keys(merged).length > 0) {
    const hasLiveProvider = Object.values(merged).some(
      (provider) =>
        provider.id === 'opencode' ||
        resolveProviderDefinition(provider.id).freeEligible === true,
    )
    const liveModelIDs = hasLiveProvider
      ? await fetchOpenCodeLiveModelIDs(timeoutMs)
      : undefined
    const available = filterAvailableModels(merged, liveModelIDs)
    const meta: CatalogCacheMeta = {
      version: CACHE_VERSION,
      updatedAt: Date.now(),
      digest: mergedDigest,
      source: sources[0],
      ...(sourceMeta[sources[0]]?.etag ? { etag: sourceMeta[sources[0]].etag } : {}),
      sources: sourceMeta,
    }
    memoryMeta = meta
    memoryCatalog = buildSnapshot(available, meta)
    memoryLoaded = true
    await writeCache(available, meta).catch(() => {})
    return {
      ok: true,
      source: meta.source,
      updatedAt: meta.updatedAt,
      providers: Object.keys(available).length,
      models: countModels(available),
    }
  }

  if (memoryCatalog) {
    return {
      ok: true,
      source: memoryCatalog.source,
      updatedAt: memoryMeta?.updatedAt,
      providers: Object.keys(memoryCatalog.providers).length,
      models: countModels(memoryCatalog.providers),
      fromCache: true,
    }
  }
  return { ok: false, error: errors.join('; ') || 'Failed to refresh model catalog.' }
}

// Best-effort background refresh triggered at startup; never blocks and never
// throws. Skips the network while the cached catalog is still fresh.
export function startupCatalogRefresh(): void {
  if (startupStarted) return
  startupStarted = true
  if (isOffline()) return
  try {
    ensureLoaded()
    if (memoryMeta && Date.now() - memoryMeta.updatedAt < CACHE_TTL_MS) return
    void refreshCatalog({ timeoutMs: STARTUP_TIMEOUT_MS }).catch(() => undefined)
  } catch {
    // Catalog sync is best-effort.
  }
}

export function getCatalogApiList(): OpenCodeCatalogApi[] {
  return [...SUPPORTED_APIS]
}
