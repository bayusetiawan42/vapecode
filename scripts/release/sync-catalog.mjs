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
// Normalization uses the runtime implementation itself (decodeCatalogJson /
// normalizeCatalog / mergeCatalog / filterAvailableModels imported from
// catalogSync.ts) so the snapshot can never drift from what the binary
// would produce online. If those functions change shape, regenerate and
// bump CACHE_VERSION there.
//
// Usage: bun scripts/release/sync-catalog.mjs [--keep] [--out <path>]
//   --out   snapshot destination (default src/services/provider/catalog/
//           snapshot.json relative to repo root)
//   --keep  write snapshot.tmp.json and exit without replacing the snapshot
//           (for CI diff inspection)
//
// Exit codes: 0 on success (snapshot written and verified), 1 on failure
// (nothing written; the write is atomic tmp+rename and only happens after
// verification) so release wiring can fall back to the committed snapshot.

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const defaultOut = join(repoRoot, 'src', 'services', 'provider', 'catalog', 'snapshot.json')

const args = process.argv.slice(2)
const keepOnly = args.includes('--keep')
const outIndex = args.indexOf('--out')
const outPath = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1]) : defaultOut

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

/**
 * Bundled-snapshot trim: the runtime fetch path keeps all 330 models.dev
 * providers, but the committed snapshot is a fallback seed, not a mirror.
 * Keep (a) every provider OpenCode bundles, (b) every registered provider
 * (derived from the runtime registry, so new providers are never silently
 * dropped), and (c) any provider whose models include a free ($0 + `-free`)
 * model — the offline picker must still offer the free lane. Everything
 * else stays reachable via the runtime feeds.
 */
function trimForBundle(providers, registeredIDs) {
  const kept = {}
  for (const [key, provider] of Object.entries(providers)) {
    const bundled = BUNDLED_PROVIDERS.includes(provider.id)
    const registered = registeredIDs.has(provider.id)
    const hasFree = Object.values(provider.models).some(model => model.catalog.free)
    if (!bundled && !registered && !hasFree) continue
    // Keep per-model `apis`: resolvers read per-API base URLs from it, and
    // dropping it crashed offline resolution for snapshot-only models.
    kept[key] = provider
  }
  return kept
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
  // Runtime normalization, imported so this script can never drift from
  // what the binary produces online.
  const catalogSync = await import('../../src/services/provider/catalogSync.ts')
  const registry = await import('../../src/services/provider/registry.ts')
  const { decodeCatalogJson, normalizeCatalog, mergeCatalog, filterAvailableModels } = catalogSync
  const registeredIDs = new Set(registry.PREFERRED_PROVIDER_ORDER ?? [])

  const merged = {}
  const digests = {}
  const errors = []
  let bundledOK = 0
  for (const source of SOURCES) {
    try {
      const text = await fetchSource(source)
      digests[source] = createHash('sha256').update(text).digest('hex')
      const raw = decodeCatalogJson(text, source)
      const providers = normalizeCatalog(raw)
      if (Object.keys(providers).length === 0) throw new Error('Catalog contained no providers')
      mergeCatalog(merged, providers)
      if (BUNDLED_PROVIDERS.some(p => source.endsWith(`/${p}.json`))) bundledOK++
    } catch (error) {
      errors.push(`${source}: ${error?.message ?? String(error)}`)
    }
  }
  if (Object.keys(merged).length === 0) {
    console.error('sync-catalog: no sources decoded; snapshot NOT written.')
    for (const line of errors) console.error(`  ${line}`)
    process.exit(1)
  }
  if (bundledOK < BUNDLED_PROVIDERS.length) {
    // A snapshot missing bundled sources is materially degraded; refuse
    // to ship it instead of silently writing a fallback-only seed.
    console.error(
      `sync-catalog: only ${bundledOK}/${BUNDLED_PROVIDERS.length} bundled sources decoded; snapshot NOT written.`,
    )
    for (const line of errors) console.error(`  ${line}`)
    process.exit(1)
  }
  const available = trimForBundle(filterAvailableModels(merged), registeredIDs)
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
  // Verify BEFORE replacing the committed snapshot: every provider must
  // have models, and every model must carry a catalog block.
  const reparsed = JSON.parse(body)
  if (!isRecord(reparsed.providers) || Object.keys(reparsed.providers).length === 0) {
    console.error('sync-catalog: snapshot verification failed (no providers)')
    process.exit(1)
  }
  for (const provider of Object.values(reparsed.providers)) {
    const models = Object.values(provider.models ?? {})
    if (models.length === 0) {
      console.error(`sync-catalog: snapshot verification failed (provider ${provider.id} has no models)`)
      process.exit(1)
    }
    for (const model of models) {
      if (!isRecord(model.catalog)) {
        console.error(`sync-catalog: snapshot verification failed (model ${model.id} has no catalog)`)
        process.exit(1)
      }
    }
  }
  const target = keepOnly ? outPath.replace(/\.json$/, '.tmp.json') : outPath
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, body, 'utf8')
  await rename(temp, target)
  console.log(
    `sync-catalog: wrote ${target} (${Object.keys(available).length} providers, ${modelCount} models, ${(Buffer.byteLength(body) / 1024).toFixed(0)} KiB)`,
  )
  if (errors.length) {
    console.log(`sync-catalog: ${errors.length} source(s) failed and were skipped:`)
    for (const line of errors) console.log(`  ${line}`)
  }
}

main().catch(error => {
  console.error(`sync-catalog: ${error?.message ?? String(error)}`)
  process.exit(1)
})
