import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  selectModelApi,
  getCatalog,
  getCatalogModel,
  getCatalogProvider,
  getOpenCodeCatalogModel,
  getOpenCodeFreeModels,
  getOpenCodeModels,
  getProviderCatalogModel,
  getProviderModelMetadata,
  refreshCatalog,
  resetCatalogState,
} from '../../src/services/provider/catalogSync.ts'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-catalog-'))
const dataDir = join(tempRoot, 'data')
const configDir = join(tempRoot, 'config')
process.env.OPENCODE_DATA_DIR = dataDir
process.env.OPENCODE_CONFIG_DIR = configDir
delete process.env.OPENCODE_MODELS_PATH
delete process.env.VAPECODE_MODELS_PATH
delete process.env.OPENCODE_MODELS_URL
delete process.env.VAPECODE_MODELS_OFFLINE
delete process.env.VAPECODE_SKIP_MODELS_SYNC
delete process.env.VAPECODE_MODELS_URL

const v2Catalog = {
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    env: ['OPENCODE_API_KEY'],
    models: {
      'dynamic-free': {
        id: 'dynamic-free',
        type: 'chat',
        name: 'Dynamic Free',
        modalities: { input: ['text'], output: ['text'] },
        capabilities: { tools: { supported: true }, reasoning: { supported: false }, temperature: true },
        limit: { context: 100000, input: 100000, output: 16000 },
        cost: {
          text: {
            input: { price: 0, cache: { read: 0, write: 0 } },
            output: { price: 0 },
          },
        },
        recommended_api: 'chat-completions',
        api: {
          'chat-completions': {
            base_url: 'https://example.test/v1',
            sdk: { aisdk: '@ai-sdk/openai-compatible', opencodeai: '@opencode/openai/chat' },
          },
        },
      },
      'dynamic-paid': {
        id: 'dynamic-paid',
        type: 'chat',
        name: 'Dynamic Paid',
        modalities: { input: ['text', 'image'], output: ['text'] },
        capabilities: { tools: { supported: true }, reasoning: { supported: true }, temperature: true },
        limit: { context: 200000, input: 200000, output: 32000 },
        cost: {
          text: {
            input: { price: 3, cache: { read: 0.3, write: { '5m': 3.75 } } },
            output: { price: 15 },
          },
        },
        recommended_api: 'responses',
        api: {
          'chat-completions': {
            base_url: 'https://example.test/v1',
            sdk: { aisdk: '@ai-sdk/openai-compatible', opencodeai: '@opencode/openai/chat' },
          },
          responses: {
            base_url: 'https://example.test/v1',
            sdk: { aisdk: '@ai-sdk/openai', opencodeai: '@opencode/openai/responses' },
            compatibility: { reasoning_field: 'reasoning' },
          },
        },
      },
      'deprecated-free': {
        id: 'deprecated-free',
        type: 'chat',
        name: 'Deprecated Free',
        status: 'deprecated',
        modalities: { input: ['text'], output: ['text'] },
        capabilities: { tools: { supported: true }, reasoning: { supported: false }, temperature: true },
        limit: { context: 100000, input: 100000, output: 16000 },
        cost: {
          text: {
            input: { price: 0, cache: { read: 0, write: 0 } },
            output: { price: 0 },
          },
        },
        recommended_api: 'chat-completions',
        api: {
          'chat-completions': {
            base_url: 'https://example.test/v1',
            sdk: { aisdk: '@ai-sdk/openai-compatible', opencodeai: '@opencode/openai/chat' },
          },
        },
      },
      'unserved-test': {
        id: 'unserved-test',
        type: 'chat',
        name: 'Unserved Test',
        modalities: { input: ['text'], output: ['text'] },
        capabilities: { tools: { supported: true }, reasoning: { supported: false }, temperature: true },
        limit: { context: 100000, input: 100000, output: 16000 },
        cost: {
          text: {
            input: { price: 0, cache: { read: 0, write: 0 } },
            output: { price: 0 },
          },
        },
        recommended_api: 'chat-completions',
        api: {
          'chat-completions': {
            base_url: 'https://example.test/v1',
            sdk: { aisdk: '@ai-sdk/openai-compatible', opencodeai: '@opencode/openai/chat' },
          },
        },
      },
    },
  },
  testprov: {
    id: 'testprov',
    name: 'Test Provider',
    env: ['TEST_KEY'],
    models: {
      'test-model': {
        id: 'test-model',
        type: 'chat',
        name: 'Test Model',
        modalities: { input: ['text', 'image'], output: ['text'] },
        capabilities: { tools: { supported: true }, reasoning: { supported: true }, temperature: true },
        limit: { context: 128000, input: 120000, output: 8000 },
        cost: {
          text: {
            input: { price: 1, cache: { read: 0.1, write: 1.25 } },
            output: { price: 2 },
          },
        },
        recommended_api: 'generate-content',
        api: {
          'chat-completions': {
            base_url: 'https://testprov.test/v1',
            sdk: { aisdk: '@ai-sdk/openai-compatible', opencodeai: '@opencode/openai/chat' },
          },
          'generate-content': {
            base_url: 'https://testprov.test/google',
            sdk: { aisdk: '@ai-sdk/google', opencodeai: '@opencode/google' },
            compatibility: { reasoning_field: 'thought_summary' },
          },
        },
      },
      'embedding-model': {
        id: 'embedding-model',
        type: 'embedding',
        name: 'Embedding Model',
        modalities: { input: ['text'], output: ['text'] },
        capabilities: {},
        limit: { context: 8000, output: 0 },
        api: {},
      },
    },
  },
}

const v1Catalog = {
  v1prov: {
    id: 'v1prov',
    name: 'V1 Provider',
    npm: '@ai-sdk/openai',
    env: ['V1_KEY'],
    models: {
      'v1-model': {
        id: 'v1-model',
        name: 'V1 Model',
        type: 'chat',
        tool_call: true,
        reasoning: true,
        reasoning_options: [
          { type: 'effort', values: ['low', 'high'] },
          { type: 'budget_tokens', min: 1024, max: 8192 },
        ],
        temperature: true,
        interleaved: { field: 'reasoning_content' },
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 64000, output: 4000 },
        cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
      },
      'v1-embedding': {
        id: 'v1-embedding',
        name: 'V1 Embedding',
        type: 'embedding',
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 8192, output: 0 },
      },
    },
  },
}

const mergeSourceA = {
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    env: ['OPENCODE_API_KEY'],
    models: {
      'merge-target': {
        id: 'merge-target',
        type: 'chat',
        name: 'Merge Target',
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
        api: { 'chat-completions': {} },
      },
      'merge-kept': {
        id: 'merge-kept',
        type: 'chat',
        name: 'Merge Kept',
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
        api: { 'chat-completions': {} },
      },
    },
  },
}

const mergeSourceB = {
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    env: ['OPENCODE_API_KEY'],
    models: {
      'merge-target': {
        id: 'merge-target',
        type: 'chat',
        name: 'Merge Target',
        status: 'deprecated',
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
        api: { 'chat-completions': {} },
      },
      'merge-kept': {
        id: 'merge-kept',
        type: 'chat',
        name: 'Merge Kept',
        status: 'active',
        family: 'merge-family',
        release_date: '2026-01-01',
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
        api: { 'chat-completions': {} },
      },
    },
  },
}

const requests: Array<{ url: string; headers: Record<string, any> }> = []
let v2Etag = '"etag-v2-1"'
let v2Requests = 0
// Live OpenCode gateway model IDs served by the mock `/models` endpoint.
let liveModelIds = ['dynamic-free', 'dynamic-paid', 'dynamic-only-served', 'deprecated-free']
let mergeAEtag = '"merge-a-1"'
let mergeBEtag = '"merge-b-1"'
let mergeBLateModel = false

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  requests.push({ url: req.url ?? '', headers: req.headers })
  if (req.url === '/v2') {
    v2Requests += 1
    if (req.headers['if-none-match'] === v2Etag) {
      res.writeHead(304, { etag: v2Etag })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', etag: v2Etag })
    res.end(JSON.stringify(v2Catalog))
    return
  }
  if (req.url === '/v1') {
    res.writeHead(200, { 'content-type': 'application/json', etag: '"etag-v1-1"' })
    res.end(JSON.stringify(v1Catalog))
    return
  }
  if (req.url === '/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: liveModelIds.map((id) => ({ id, object: 'model' })) }))
    return
  }
  if (req.url === '/models-fail') {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'upstream failed' }))
    return
  }
  if (req.url === '/merge-a') {
    if (req.headers['if-none-match'] === mergeAEtag) {
      res.writeHead(304, { etag: mergeAEtag })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', etag: mergeAEtag })
    res.end(JSON.stringify(mergeSourceA))
    return
  }
  if (req.url === '/merge-b') {
    if (req.headers['if-none-match'] === mergeBEtag) {
      res.writeHead(304, { etag: mergeBEtag })
      res.end()
      return
    }
    const body = mergeBLateModel
      ? {
          ...mergeSourceB,
          opencode: {
            ...mergeSourceB.opencode,
            models: {
              ...mergeSourceB.opencode.models,
              'merge-late-model': {
                id: 'merge-late-model',
                type: 'chat',
                name: 'Merge Late Model',
                cost: { text: { input: { price: 0 }, output: { price: 0 } } },
                api: { 'chat-completions': {} },
              },
            },
          },
        }
      : mergeSourceB
    res.writeHead(200, { 'content-type': 'application/json', etag: mergeBEtag })
    res.end(JSON.stringify(body))
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not found' }))
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert(address && typeof address === 'object')
const port = address.port
const v2Url = `http://127.0.0.1:${port}/v2`
const v1Url = `http://127.0.0.1:${port}/v1`
const modelsUrl = `http://127.0.0.1:${port}/models`
const modelsFailUrl = `http://127.0.0.1:${port}/models-fail`
const mergeAUrl = `http://127.0.0.1:${port}/merge-a`
const mergeBUrl = `http://127.0.0.1:${port}/merge-b`

try {
  // 1. Refresh from a v2 mock server and verify normalization.
  process.env.VAPECODE_MODELS_URL = v2Url
  process.env.VAPECODE_OPENCODE_MODELS_URL = modelsUrl
  resetCatalogState()
  const first = await refreshCatalog({ force: true })
  assert.equal(first.ok, true)
  assert.equal(first.source, v2Url)
  assert.equal(first.providers, 2)
  // test-model is chat; embedding-model is skipped.
  assert.equal(first.models, 3)
  assert.equal(first.fromCache, undefined)

  const snapshot = getCatalog()
  assert(snapshot)
  assert.equal(snapshot.source, v2Url)
  const provider = getCatalogProvider('testprov')
  assert(provider)
  assert.deepEqual(provider.env, ['TEST_KEY'])
  const model = getCatalogModel('testprov', 'test-model')
  assert(model)
  assert.equal(model.api, 'generate-content')
  assert.equal(model.catalog.context, 128000)
  assert.equal(model.catalog.output, 8000)
  assert.equal(model.catalog.inputPrice, 1)
  assert.equal(model.catalog.outputPrice, 2)
  assert.equal(model.catalog.cacheReadPrice, 0.1)
  assert.equal(model.catalog.cacheWritePrice, 1.25)
  assert.equal(model.catalog.free, false)
  assert.equal(model.catalog.reasoning, true)
  assert.equal(model.catalog.tools, true)
  assert.equal(model.catalog.vision, true)
  assert.equal(model.catalog.reasoningField, 'thought_summary')
  assert.equal(model.recommendedApi, 'generate-content')
  assert.equal(model.apis['chat-completions'].api, 'chat-completions')
  assert.equal(model.apis['generate-content'].baseUrl, 'https://testprov.test/google')
  // embedding model skipped
  assert.equal(getCatalogModel('testprov', 'embedding-model'), undefined)

  // Dynamic catalog overrides the bundled opencode catalog.
  const openCodeProvider = getCatalogProvider('opencode')
  assert(openCodeProvider)
  const paid = getCatalogModel('opencode', 'dynamic-paid')
  assert(paid)
  assert.equal(paid.api, 'responses')
  assert.equal(paid.catalog.cacheWritePrice, 3.75)
  assert.equal(paid.catalog.cacheReadPrice, 0.3)
  assert.equal(paid.catalog.free, false)
  assert.equal(paid.catalog.reasoningField, 'reasoning')
  const dynamicModels = getOpenCodeModels()
  // Deprecated models are dropped; active models not served by the gateway's
  // live /models list are dropped for the OpenCode provider only.
  assert.deepEqual(Object.keys(dynamicModels).sort(), ['dynamic-free', 'dynamic-paid'])
  assert.deepEqual(getOpenCodeFreeModels(), ['dynamic-free'])
  assert.equal(getOpenCodeCatalogModel('dynamic-paid')?.id, 'dynamic-paid')
  assert.equal(getOpenCodeCatalogModel('deprecated-free'), undefined)
  assert.equal(getOpenCodeCatalogModel('unserved-test'), undefined)
  // Non-OpenCode providers are never intersected with the OpenCode gateway list.
  assert.equal(getCatalogModel('testprov', 'test-model')?.id, 'test-model')

  // 2. Cache file written to dataDir/cache/vapecode-models.json.
  const cacheFile = join(dataDir, 'cache', 'vapecode-models.json')
  assert.equal(existsSync(cacheFile), true)
  const cached = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(cached.meta.source, v2Url)
  assert.equal(cached.meta.etag, v2Etag)
  assert.equal(typeof cached.meta.updatedAt, 'number')

  // 3. Fresh in-memory cache respects TTL and skips the network.
  const beforeCachedCall = v2Requests
  const cachedResult = await refreshCatalog()
  assert.equal(cachedResult.ok, true)
  assert.equal(cachedResult.fromCache, true)
  assert.equal(v2Requests, beforeCachedCall)

  // 4. Stale cache triggers conditional request with ETag; 304 keeps catalog.
  const stale = {
    ...cached,
    meta: { ...cached.meta, updatedAt: Date.now() - 30 * 60 * 1000 },
  }
  writeFileSync(cacheFile, JSON.stringify(stale))
  resetCatalogState()
  const beforeEtag = requests.length
  const revalidated = await refreshCatalog()
  assert.equal(revalidated.ok, true)
  assert.equal(revalidated.fromCache, true)
  assert.equal(v2Requests, beforeCachedCall + 1)
  const etagRequest = requests[beforeEtag]
  assert.equal(etagRequest.headers['if-none-match'], v2Etag)

  // 5. Cache reloaded from disk after reset when offline flag not set but URL unavailable.
  resetCatalogState()
  const fromDisk = getCatalog()
  assert(fromDisk)
  assert.equal(fromDisk.providers.testprov.models['test-model'].catalog.context, 128000)

  // 6. v1 catalog conversion fallback.
  process.env.VAPECODE_MODELS_URL = v1Url
  resetCatalogState()
  const v1Result = await refreshCatalog({ force: true })
  assert.equal(v1Result.ok, true)
  assert.equal(v1Result.source, v1Url)
  assert.equal(v1Result.providers, 1)
  assert.equal(v1Result.models, 1)
  const v1Model = getCatalogModel('v1prov', 'v1-model')
  assert(v1Model)
  // v1 provider with @ai-sdk/openai defaults to the responses protocol.
  assert.equal(v1Model.api, 'responses')
  assert.equal(v1Model.catalog.context, 64000)
  assert.equal(v1Model.catalog.output, 4000)
  assert.equal(v1Model.catalog.inputPrice, 1)
  assert.equal(v1Model.catalog.outputPrice, 2)
  assert.equal(v1Model.catalog.cacheReadPrice, 0.1)
  assert.equal(v1Model.catalog.cacheWritePrice, 0.2)
  assert.equal(v1Model.catalog.free, false)
  assert.equal(v1Model.catalog.reasoning, true)
  assert.equal(v1Model.catalog.tools, true)
  assert.equal(v1Model.catalog.reasoningField, 'reasoning_content')
  assert.equal(v1Model.apis['responses'].sdk?.aisdk, '@ai-sdk/openai')
  // non-chat v1 model skipped
  assert.equal(getCatalogModel('v1prov', 'v1-embedding'), undefined)
  assert.equal(getProviderModelMetadata('v1prov', 'v1-model')?.name, 'V1 Model')

  // 6b. Live /models lookup failure: refresh still succeeds and deprecation
  // filtering still applies (live intersection is simply skipped).
  process.env.VAPECODE_MODELS_URL = v2Url
  process.env.VAPECODE_OPENCODE_MODELS_URL = modelsFailUrl
  resetCatalogState()
  const liveFailResult = await refreshCatalog({ force: true })
  assert.equal(liveFailResult.ok, true)
  assert.equal(getOpenCodeCatalogModel('deprecated-free'), undefined)
  assert.equal(getOpenCodeCatalogModel('dynamic-free')?.id, 'dynamic-free')
  assert.ok(getOpenCodeCatalogModel('unserved-test'))

  // 6c. Merge enrichment across sequential sources: a later source marking a
  // model deprecated overrides the earlier entry, while non-deprecated
  // metadata enriches without overwriting existing fields.
  process.env.VAPECODE_MODELS_URL = `${mergeAUrl},${mergeBUrl}`
  resetCatalogState()
  const mergeResult = await refreshCatalog({ force: true })
  assert.equal(mergeResult.ok, true)
  assert.equal(getOpenCodeCatalogModel('merge-target'), undefined)
  const mergeKept = getCatalogModel('opencode', 'merge-kept')
  assert(mergeKept)
  assert.equal(mergeKept.status, 'active')
  assert.equal(mergeKept.family, 'merge-family')
  assert.equal(mergeKept.releaseDate, '2026-01-01')
  assert.equal(mergeKept.catalog.status, 'active')

  // 6c-2. selectModelApi mirrors OpenCode's bundled(): prefer recommended_api
  // when served and present in its bucket, else the first served bucket.
  const buckets = {
    responses: { 'm-1': {} },
    'chat-completions': { 'm-1': {}, 'm-2': {} },
  }
  assert.equal(
    selectModelApi(buckets, 'm-1', 'responses', ['chat-completions', 'responses']),
    'responses',
  )
  assert.equal(
    selectModelApi(buckets, 'm-1', 'responses', ['chat-completions']),
    'chat-completions',
  )
  assert.equal(
    selectModelApi(buckets, 'm-2', 'responses', ['chat-completions', 'responses']),
    'chat-completions',
  )

  // 6c-3. Multi-source ETag revalidation stores per-source ETags: all-304
  // refreshes from cache; a changed source forces a fresh merge instead of
  // mixing stale and fresh data.
  const multiCacheFile = join(dataDir, 'cache', 'vapecode-models.json')
  const multiCached = JSON.parse(readFileSync(multiCacheFile, 'utf8'))
  assert.equal(multiCached.meta.sources[mergeAUrl].etag, mergeAEtag)
  assert.equal(multiCached.meta.sources[mergeBUrl].etag, mergeBEtag)
  writeFileSync(
    multiCacheFile,
    JSON.stringify({
      ...multiCached,
      meta: { ...multiCached.meta, updatedAt: Date.now() - 30 * 60 * 1000 },
    }),
  )
  resetCatalogState()
  const beforeMulti = requests.length
  const multiCachedResult = await refreshCatalog()
  assert.equal(multiCachedResult.ok, true)
  assert.equal(multiCachedResult.fromCache, true)
  const multiRequests = requests.slice(beforeMulti)
  assert.equal(multiRequests.length, 2)
  assert.equal(multiRequests[0].headers['if-none-match'], mergeAEtag)
  assert.equal(multiRequests[1].headers['if-none-match'], mergeBEtag)

  // Stale cache again, now with merge-b changed: merge-b's new model lands.
  const multiStale = JSON.parse(readFileSync(multiCacheFile, 'utf8'))
  writeFileSync(
    multiCacheFile,
    JSON.stringify({
      ...multiStale,
      meta: { ...multiStale.meta, updatedAt: Date.now() - 30 * 60 * 1000 },
    }),
  )
  mergeBEtag = '"merge-b-2"'
  mergeBLateModel = true
  resetCatalogState()
  const beforeMixed = requests.length
  const mixedResult = await refreshCatalog()
  assert.equal(mixedResult.ok, true)
  assert.equal(mixedResult.fromCache, undefined)
  assert.ok(getCatalogModel('opencode', 'merge-late-model'))
  assert.ok(getCatalogModel('opencode', 'merge-kept'))
  // merge-a was revalidated (304) and then re-fetched to keep the merge sound.
  const mixedRequests = requests.slice(beforeMixed)
  assert(
    mixedRequests.some(
      (req) => req.url === '/merge-a' && req.headers['if-none-match'] === mergeAEtag,
    ),
  )
  assert(
    mixedRequests.some(
      (req) => req.url === '/merge-a' && req.headers['if-none-match'] === undefined,
    ),
  )
  assert(
    mixedRequests.some(
      (req) => req.url === '/merge-b' && req.headers['if-none-match'] === '"merge-b-1"',
    ),
  )

  // 6d. Local-path refresh applies deprecation filtering without any network.
  const localCatalogPath = join(tempRoot, 'local-catalog.json')
  writeFileSync(
    localCatalogPath,
    JSON.stringify({
      ...v2Catalog,
      testprov: {
        ...v2Catalog.testprov,
        models: {
          ...v2Catalog.testprov.models,
          'deprecated-test-model': {
            ...v2Catalog.testprov.models['test-model'],
            id: 'deprecated-test-model',
            name: 'Deprecated Test Model',
            status: 'deprecated',
          },
        },
      },
    }),
  )
  process.env.VAPECODE_MODELS_PATH = localCatalogPath
  const requestsBeforeLocal = requests.length
  resetCatalogState()
  const localResult = await refreshCatalog({ force: true })
  assert.equal(localResult.ok, true)
  assert.equal(requests.length, requestsBeforeLocal)
  assert.equal(getOpenCodeCatalogModel('deprecated-free'), undefined)
  assert.equal(getOpenCodeCatalogModel('dynamic-free')?.id, 'dynamic-free')
  assert.equal(getCatalogModel('testprov', 'deprecated-test-model'), undefined)
  assert.equal(getCatalogModel('testprov', 'test-model')?.id, 'test-model')
  delete process.env.VAPECODE_MODELS_PATH
  delete process.env.OPENCODE_MODELS_PATH
  process.env.VAPECODE_MODELS_URL = v2Url
  process.env.VAPECODE_OPENCODE_MODELS_URL = modelsUrl

  // 7. Offline mode: no network, but the bundled snapshot still serves
  //    models (seeded in ensureLoaded before the offline flag is honored).
  //    Remove the disk cache written by earlier scenarios so this models
  //    a true offline first run (a valid cache would win over the snapshot).
  try { rmSync(join(dataDir, 'cache', 'vapecode-models.json'), { force: true }) } catch { /* ignore */ }
  process.env.VAPECODE_MODELS_OFFLINE = '1'
  resetCatalogState()
  const offlineCatalog = getCatalog()
  assert(offlineCatalog, 'offline catalog must fall back to the bundled snapshot')
  assert.equal(offlineCatalog.source, 'bundled-snapshot')
  const offlineResult = await refreshCatalog({ force: true })
  assert.equal(offlineResult.ok, false)
  assert.match(offlineResult.error ?? '', /offline/i)
  assert(Object.keys(getOpenCodeModels()).length > 0, 'bundled snapshot must carry opencode models offline')
  assert(getOpenCodeFreeModels().includes('deepseek-v4.1-flash-free'))
  assert.equal(getOpenCodeCatalogModel('deepseek-v4.1-flash-free')?.id, 'deepseek-v4.1-flash-free')
  // Regression: snapshot models must resolve for non-OpenCode providers
  // too (a trim that dropped `apis` crashed resolveApiBaseURL offline),
  // and pricing must come from the runtime normalizer (paid models are
  // not $0 offline).
  const { resolveOpenCodeModel } = await import('../../src/services/provider/config.ts')
  for (const model of [
    'anthropic/claude-haiku-4-5',
    'deepseek/deepseek-chat',
    'google/gemini-2.5-flash',
    'openai/gpt-4.1',
  ]) {
    const resolved = resolveOpenCodeModel(model)
    assert.ok(resolved.baseURL.length > 0, `${model} must resolve offline`)
  }
  const haiku = getProviderCatalogModel('anthropic', 'claude-haiku-4-5')
  assert.equal(haiku?.zeroCost, false, 'paid models must not price at $0 offline')

  console.log('PASS catalog refresh, cache TTL/ETag, v1 conversion, offline bundled snapshot')
} finally {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()))
  server.closeAllConnections?.()
  await closed
  rmSync(tempRoot, { recursive: true, force: true })
}
