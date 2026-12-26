// Sync the bundled model-catalog snapshot from upstream OpenCode.
//
// Vapecode matches OpenCode's model: the catalog ships bundled with the
// binary (so offline first-run still shows models) and refreshes at runtime
// from the same feeds. This script regenerates that bundled snapshot from
// the upstream sources catalogSync.ts already uses:
//
//   1. OpenCode's own bundled provider catalogs (packages/ai/src/providers/
//      catalog/<provider>.json in anomalyco/opencode) — richest metadata.
//   2. models.opencode.ai experimental v2 and models.dev v2/v1 as merge
//      fallbacks for providers OpenCode does not bundle.
//
// The snapshot is stored in the *normalized* record format catalogSync.ts
// already consumes (Record<string, CatalogProviderInfo>), so loading it needs
// no conversion at runtime. Normalization here mirrors normalizeCatalog /
// convertRepoCatalog / selectModelApi in catalogSync.ts — keep them in sync:
// if those functions change shape, regenerate and bump CACHE_VERSION there.
//
// Usage: bun scripts/release/sync-catalog.mjs [--keep] [--out <path>]
//   --out   snapshot destination (default src/services/provider/catalog/
//           snapshot.json relative to repo root)
//   --keep  write snapshot.tmp.json and exit without replacing the snapshot
//           (for CI diff inspection)
//
// Exit codes: 0 on success (snapshot written), 1 on fetch/normalize failure
// (nothing written) so release wiring can fall back to the committed
// snapshot. Never throws past main().

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const defaultOut = join(repoRoot, 'src', 'services', 'provider', 'catalog', 'snapshot.json')

const args = process.argv.slice(2)
const keepOnly = args.includes('--keep')
const outIndex = args.indexOf('--out')
const outPath = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1]) : defaultOut

// Keep in sync with catalogSync.ts SUPPORTED_APIS / DEFAULT_SOURCES.
const SUPPORTED_APIS = [
  'chat-completions',
  'messages',
  'responses',
  'generate-content',
  'interactions',
  'mistral-chat',
]
const SUPPORTED_PROTOCOLS = new Set(SUPPORTED_APIS)

const OPENCODE_CATALOG_BASE =
  'https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/ai/src/providers/catalog'
// Bundled catalogs upstream publishes today (same set catalogSync fetches).
// Extend when upstream adds a provider catalog file here.
const BUNDLED_PROVIDERS = ['opencode', 'anthropic', 'openai']

const SOURCES = [
  ...BUNDLED_PROVIDERS.map(p => `${OPENCODE_CATALOG_BASE}/${p}.json`),
  'https://models.opencode.ai/experimental/v2.0/api.json?type=chat',
  'https://models.dev/experimental/v2.0/api.json?type=chat',
  'https://models.dev/api.json',
]

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Mirror of catalogSync.ts selectModelApi (bundled() semantics). */
function selectModelApi(buckets, modelID, recommendedApi, servedApis) {
  const matches = api => {
    const bucket = buckets[api]
    return isRecord(bucket) && Object.hasOwn(bucket, modelID)
  }
  if (recommendedApi && servedApis.includes(recommendedApi) && matches(recommendedApi)) {
    return recommendedApi
  }
  return servedApis.find(matches)
}

/** Mirror of the served-API defaults in providers/types.ts (DEFAULT_HTTP_APIS). */
function servedApisFor(providerID) {
  // Every registered provider serves all six APIs except the two
  // *-compatible definitions, whose baseURL/apis differ per definition; the
  // bundled catalogs only exist for opencode/anthropic/openai today, all of
  // which serve the full set. Keep this list conservative: bundled bucket
  // selection needs the served list to pick recommended_api correctly.
  void providerID
  return SUPPORTED_APIS
}

/** Mirror of catalogSync.ts convertRepoCatalog (API-bucketed -> flat records). */
function convertRepoCatalog(catalog, providerID) {
  const servedApis = SUPPORTED_APIS.filter(api => servedApisFor(providerID).includes(api))
  const buckets = {}
  for (const api of SUPPORTED_APIS) {
    const bucket = catalog[api]
    if (isRecord(bucket)) buckets[api] = bucket
  }
  const modelIDs = new Set()
  for (const bucket of Object.values(buckets)) {
    for (const modelID of Object.keys(bucket)) modelIDs.add(modelID)
  }
  const models = {}
  for (const modelID of modelIDs) {
    const present = {}
    let recommended
    for (const api of SUPPORTED_APIS) {
      const entry = buckets[api]?.[modelID]
      if (!isRecord(entry)) continue
      present[api] = entry
      if (!recommended && typeof entry.recommended_api === 'string') recommended = entry.recommended_api
    }
    const api = selectModelApi(present, modelID, recommended, servedApis) ?? Object.keys(present)[0]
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
      ...(compatibility ? { compatibility } : {}),
      ...(isRecord(entry.reasoning) ? { reasoning: entry.reasoning } : {}),
      ...(typeof entry.status === 'string' ? { status: entry.status } : {}),
      ...(typeof entry.family === 'string' ? { family: entry.family } : {}),
      ...(typeof entry.release_date === 'string' ? { release_date: entry.release_date } : {}),
    }
  }
  return {
    id: providerID,
    name: providerID,
    models,
  }
}

function repoCatalogProviderID(source, raw) {
  if (typeof raw.provider === 'string' && raw.provider) return raw.provider
  if (typeof raw.id === 'string' && raw.id && !SUPPORTED_PROTOCOLS.has(raw.id)) return raw.id
  const file = source.split('?')[0].split('/').pop()?.replace(/\.json$/i, '')
  if (file && file !== 'api' && file !== 'catalog' && file !== 'models') return file
  return 'opencode'
}

function isRepoCatalog(parsed) {
  return Object.keys(parsed).some(key => SUPPORTED_PROTOCOLS.has(key))
}

function isV1Catalog(parsed) {
  // models.dev v1: { providerID: { models: {...} } } with no id marker at top.
  return Object.values(parsed).every(v => isRecord(v) && isRecord(v.models))
}

/** Mirror of catalogSync.ts normalizeModel (records -> CatalogModelInfo). */
function normalizeModel(providerID, modelKey, rawModel) {
  if (!isRecord(rawModel)) return undefined
  const id = typeof rawModel.id === 'string' && rawModel.id ? rawModel.id : modelKey
  // API resolution mirrors catalogSync normalizeModel: explicit api field,
  // else the repo-catalog recommended_api, else capabilities-derived guess
  // deferred to chat-completions default below.
  let api = typeof rawModel.api === 'string' ? rawModel.api : undefined
  if (!api && typeof rawModel.recommended_api === 'string') api = rawModel.recommended_api
  const apis = isRecord(rawModel.apis) ? rawModel.apis : {}
  const catalogApi =
    SUPPORTED_APIS.includes(api) ? api : (Object.keys(apis).find(a => SUPPORTED_APIS.includes(a)) ?? 'chat-completions')
  const limit = isRecord(rawModel.limit) ? rawModel.limit : {}
  const cost = isRecord(rawModel.cost) ? rawModel.cost : {}
  const context =
    typeof limit.context === 'number' ? limit.context : typeof rawModel.context === 'number' ? rawModel.context : 0
  const input = typeof limit.input === 'number' ? limit.input : typeof rawModel.input === 'number' ? rawModel.input : 0
  const output =
    typeof limit.output === 'number' ? limit.output : typeof rawModel.output === 'number' ? rawModel.output : 0
  const inputPrice = typeof cost.input === 'number' ? cost.input : 0
  const outputPrice = typeof cost.output === 'number' ? cost.output : 0
  const cacheReadPrice =
    typeof cost.cache_read === 'number' ? cost.cache_read : typeof cost.cacheRead === 'number' ? cost.cacheRead : 0
  const cacheWritePrice =
    typeof cost.cache_write === 'number' ? cost.cache_write : typeof cost.cacheWrite === 'number' ? cost.cacheWrite : 0
  const zeroCost = inputPrice === 0 && outputPrice === 0
  const free = zeroCost && id.toLowerCase().endsWith('-free')
  const reasoningInfo = isRecord(rawModel.reasoning) ? rawModel.reasoning : undefined
  const reasoning = reasoningInfo ? reasoningInfo.enabled !== false : Boolean(rawModel.reasoning)
  const reasoningEfforts =
    reasoningInfo && Array.isArray(reasoningInfo.efforts)
      ? reasoningInfo.efforts.filter(e => typeof e === 'string')
      : undefined
  let reasoningDefault
  if (reasoningInfo && isRecord(reasoningInfo.default)) {
    const d = reasoningInfo.default
    if ((d.type === 'toggle' || d.type === 'effort' || d.type === 'budget') && 'value' in d) {
      reasoningDefault = { type: d.type, value: d.value }
    }
  }
  const reasoningToggle =
    reasoningInfo && typeof reasoningInfo.toggle === 'boolean' ? reasoningInfo.toggle : undefined
  const reasoningBudget =
    reasoningInfo && isRecord(reasoningInfo.budget)
      ? {
          ...(typeof reasoningInfo.budget.min === 'number' ? { min: reasoningInfo.budget.min } : {}),
          ...(typeof reasoningInfo.budget.max === 'number' ? { max: reasoningInfo.budget.max } : {}),
        }
      : undefined
  const reasoningUpdates =
    reasoningInfo && typeof reasoningInfo.updates === 'boolean' ? reasoningInfo.updates : undefined
  const caps = isRecord(rawModel.capabilities) ? rawModel.capabilities : {}
  const tools = typeof caps.tools === 'boolean' ? caps.tools : Boolean(rawModel.tools)
  const temperature = typeof caps.temperature === 'boolean' ? caps.temperature : true
  const vision = typeof caps.vision === 'boolean' ? caps.vision : false
  const compatibility = isRecord(rawModel.compatibility) ? rawModel.compatibility : undefined
  const reasoningField =
    typeof compatibility?.reasoningField === 'string' ? compatibility.reasoningField : 'reasoning_effort'
  const maxTokensField =
    typeof compatibility?.maxTokensField === 'string' ? compatibility.maxTokensField : undefined
  const status = typeof rawModel.status === 'string' ? rawModel.status : undefined
  const catalog = {
    id,
    api: catalogApi,
    context,
    input,
    output,
    ...(status ? { status } : {}),
    inputPrice,
    outputPrice,
    cacheReadPrice,
    cacheWritePrice,
    zeroCost,
    free,
    reasoning,
    ...(reasoningEfforts && reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...(reasoningDefault ? { reasoningDefault } : {}),
    ...(reasoningToggle !== undefined ? { reasoningToggle } : {}),
    ...(reasoningBudget ? { reasoningBudget } : {}),
    ...(reasoningUpdates !== undefined ? { reasoningUpdates } : {}),
    tools,
    temperature,
    vision,
    reasoningField,
    ...(maxTokensField ? { maxTokensField } : {}),
  }
  return {
    id,
    name: typeof rawModel.name === 'string' ? rawModel.name : id,
    providerID,
    type: typeof rawModel.type === 'string' ? rawModel.type : 'chat',
    api: catalogApi,
    ...(typeof rawModel.recommended_api === 'string' ? { recommendedApi: rawModel.recommended_api } : {}),
    ...(typeof rawModel.family === 'string' ? { family: rawModel.family } : undefined),
    ...(typeof rawModel.release_date === 'string' ? { releaseDate: rawModel.release_date } : undefined),
    ...(status ? { status } : {}),
    apis,
    catalog,
  }
}

/** Mirror of catalogSync.ts normalizeCatalog. */
function normalizeCatalog(rawCatalog) {
  const providers = {}
  for (const [providerKey, rawProvider] of Object.entries(rawCatalog)) {
    if (!isRecord(rawProvider) || !isRecord(rawProvider.models)) continue
    const providerID =
      typeof rawProvider.id === 'string' && rawProvider.id ? rawProvider.id : providerKey
    const models = {}
    for (const [modelKey, rawModel] of Object.entries(rawProvider.models)) {
      const model = normalizeModel(providerID, modelKey, rawModel)
      if (model) models[model.id] = model
    }
    providers[providerKey] = {
      id: providerID,
      name: typeof rawProvider.name === 'string' ? rawProvider.name : providerID,
      env: Array.isArray(rawProvider.env)
        ? rawProvider.env.filter(name => typeof name === 'string')
        : [],
      ...(typeof rawProvider.doc === 'string' ? { doc: rawProvider.doc } : {}),
      models,
    }
  }
  return providers
}

function convertV1Catalog(parsed) {
  // models.dev v1 already matches the { provider: { models } } shape
  // normalizeCatalog expects; v1 model records carry api under `api` or
  // capabilities, handled by normalizeModel.
  return parsed
}

/** Mirror of catalogSync.ts decodeCatalogJson. */
function decodeCatalogJson(text, source) {
  const parsed = JSON.parse(text)
  if (!isRecord(parsed)) throw new Error('Model catalog response is not a JSON object')
  if (isV1Catalog(parsed)) return convertV1Catalog(parsed)
  if (isRepoCatalog(parsed)) {
    const providerID = repoCatalogProviderID(source, parsed)
    return { [providerID]: convertRepoCatalog(parsed, providerID) }
  }
  return parsed
}

/** Mirror of catalogSync.ts mergeCatalog (earlier sources win). */
function mergeCatalog(target, incoming) {
  for (const [key, provider] of Object.entries(incoming)) {
    const existing =
      target[key] ?? Object.values(target).find(entry => entry.id === provider.id)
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
 * Bundled-snapshot trim: the runtime fetch path keeps all 330 models.dev
 * providers, but the committed snapshot is a fallback seed, not a mirror.
 * Keep (a) every provider OpenCode bundles, (b) every registered provider,
 * and (c) any provider whose models include a free ($0 + `-free`) model —
 * the offline picker must still offer the free lane. Everything else stays
 * reachable via the runtime feeds.
 */
const REGISTERED_PROVIDERS = new Set([
  'opencode',
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'deepseek',
  'openai-compatible',
  'anthropic-compatible',
])

function trimForBundle(providers) {
  const kept = {}
  for (const [key, provider] of Object.entries(providers)) {
    const bundled = BUNDLED_PROVIDERS.includes(provider.id)
    const registered = REGISTERED_PROVIDERS.has(provider.id)
    const hasFree = Object.values(provider.models).some(model => model.catalog.free)
    if (!bundled && !registered && !hasFree) continue
    // Drop the per-model `apis` echo: normalizeCatalog stores the raw bucket
    // map, but the resolver only reads `api` + `recommendedApi`. Dropping it
    // in the snapshot halves the size with zero behavior change (runtime
    // merges re-add full records when the feed answers).
    const models = {}
    for (const [modelID, model] of Object.entries(provider.models)) {
      const { apis: _drop, ...rest } = model
      void _drop
      models[modelID] = rest
    }
    kept[key] = { ...provider, models }
  }
  return kept
}

/** Mirror of catalogSync.ts filterAvailableModels (no live intersection offline). */
function filterAvailableModels(providers) {
  const filtered = {}
  for (const [key, provider] of Object.entries(providers)) {
    const models = {}
    for (const [modelID, model] of Object.entries(provider.models)) {
      if (model.status === 'deprecated' || model.catalog.status === 'deprecated') continue
      models[modelID] = model
    }
    filtered[key] = { ...provider, models }
  }
  return filtered
}

async function fetchSource(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': 'vapecode-cli', accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
  return response.text()
}

async function main() {
  const merged = {}
  const digests = {}
  const errors = []
  for (const source of SOURCES) {
    try {
      const text = await fetchSource(source)
      digests[source] = createHash('sha256').update(text).digest('hex')
      const raw = decodeCatalogJson(text, source)
      const providers = normalizeCatalog(raw)
      if (Object.keys(providers).length === 0) throw new Error('Catalog contained no providers')
      mergeCatalog(merged, providers)
    } catch (error) {
      errors.push(`${source}: ${error?.message ?? String(error)}`)
    }
  }
  if (Object.keys(merged).length === 0) {
    console.error('sync-catalog: no sources decoded; snapshot NOT written.')
    for (const line of errors) console.error(`  ${line}`)
    process.exit(1)
  }
  const available = trimForBundle(filterAvailableModels(merged))
  const modelCount = Object.values(available).reduce(
    (sum, provider) => sum + Object.keys(provider.models).length,
    0,
  )
  const snapshot = {
    generatedAt: new Date().toISOString(),
    sources: SOURCES,
    digests,
    providers: available,
  }
  const body = `${JSON.stringify(snapshot, null, 2)}\n`
  const target = keepOnly ? outPath.replace(/\.json$/, '.tmp.json') : outPath
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, body, 'utf8')
  console.log(
    `sync-catalog: wrote ${target} (${Object.keys(available).length} providers, ${modelCount} models, ${(Buffer.byteLength(body) / 1024).toFixed(0)} KiB)`,
  )
  if (errors.length) {
    console.log(`sync-catalog: ${errors.length} source(s) failed and were skipped:`)
    for (const line of errors) console.log(`  ${line}`)
  }
  // Sanity: snapshot must round-trip through the runtime loader shape.
  const reparsed = JSON.parse(await readFile(target, 'utf8'))
  if (!isRecord(reparsed.providers) || Object.keys(reparsed.providers).length === 0) {
    console.error('sync-catalog: snapshot verification failed')
    process.exit(1)
  }
}

main().catch(error => {
  console.error(`sync-catalog: ${error?.message ?? String(error)}`)
  process.exit(1)
})
