import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetCatalogState } from '../../src/services/provider/catalogSync.ts'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-providers-'))
const dataDir = join(tempRoot, 'data')
const configDir = join(tempRoot, 'config')
mkdirSync(configDir, { recursive: true })
process.env.OPENCODE_DATA_DIR = dataDir
process.env.OPENCODE_CONFIG_DIR = configDir
process.env.VAPECODE_MODELS_PATH = join(process.cwd(), 'scripts', 'fixtures', 'models-catalog.json')
delete process.env.VAPECODE_MODELS_URL
delete process.env.OPENCODE_BASE_URL
delete process.env.OPENCODE_INFERENCE_URL
delete process.env.OPENCODE_MODEL
delete process.env.VAPECODE_MODEL
delete process.env.OPENCODE_API_KEY
delete process.env.ANTHROPIC_API_KEY
delete process.env.OPENAI_API_KEY
delete process.env.DEEPSEEK_API_KEY
delete process.env.GEMINI_API_KEY
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
delete process.env.OPENROUTER_API_KEY

const catalog = await import('../../src/services/provider/catalogSync.ts')
const config = await import('../../src/services/provider/config.ts')
const bridge = await import('../../src/services/provider/bridge.ts')
const auth = await import('../../src/services/provider/auth.ts')
const modelOptions = await import('../../src/utils/model/modelOptions.ts')

resetCatalogState()

// 1. Catalog normalization across providers.
{
  const provider = catalog.getCatalogProvider('anthropic')
  assert(provider)
  const model = catalog.getCatalogModel('anthropic', 'claude-haiku-4-5')
  assert(model)
  assert.equal(model.api, 'messages')
  assert.equal(model.catalog.maxTokensField, 'max_tokens')
  assert.equal(model.catalog.free, false)
  assert.equal(model.catalog.reasoning, true)
  assert.equal(model.apis.messages?.baseUrl, 'https://api.anthropic.com/v1')

  const openai = catalog.getCatalogModel('openai', 'gpt-4.1')
  assert(openai)
  // recommended_api responses is served by openai -> chosen.
  assert.equal(openai.api, 'responses')
  assert.deepEqual(Object.keys(openai.apis).sort(), ['chat-completions', 'responses'])
  assert.equal(openai.catalog.maxTokensField, 'max_completion_tokens')

  const deepseek = catalog.getCatalogModel('deepseek', 'deepseek-chat')
  assert(deepseek)
  assert.equal(deepseek.api, 'chat-completions')
  assert.equal(deepseek.catalog.reasoningField, 'reasoning_content')
  assert.equal(deepseek.catalog.maxTokensField, 'max_tokens')

  const google = catalog.getCatalogModel('google', 'gemini-2.5-flash')
  assert(google)
  assert.equal(google.api, 'generate-content')
  assert.equal(google.apis['generate-content']?.api, 'generate-content')
  assert.equal(google.apis.interactions?.api, 'interactions')

  // Generic getters: provider-scoped. Zero-cost models without a `-free` id are
  // not treated as genuinely free (they are hidden before /connect).
  assert.deepEqual(catalog.getProviderFreeModels('openrouter'), [])
  assert.equal(
    catalog.getProviderCatalogModel('openrouter', 'openrouter/auto')?.zeroCost,
    true,
  )
  assert.equal(catalog.getProviderCatalogModel('google', 'gemini-2.5-flash')?.id, 'gemini-2.5-flash')
  assert(
    catalog.listCatalogProviders().some((entry: any) => entry.id === 'anthropic'),
    'listCatalogProviders includes anthropic',
  )
  // OpenCode wrappers keep working.
  assert.equal(catalog.getOpenCodeCatalogModel('claude-haiku-4-5')?.api, 'messages')

  // OpenCode's bundled catalog format (API-bucketed JSON) parses into the
  // same normalized provider/model shape and keeps reasoning effort metadata.
  const repoCatalog = catalog.convertRepoCatalog(
    {
      'chat-completions': {
        'reasoning-model': {
          capabilities: {
            tools: { supported: true },
            reasoning: {
              supported: true,
              toggle: true,
              effect: undefined,
              effort: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
              default: { type: 'effort', value: 'high' },
              budget: { min: 1024, max: 8192 },
              updates: true,
            },
            temperature: true,
          },
          compatibility: { reasoningField: 'reasoning_content' },
          limits: { context: 128000, output: 8192 },
          cost: {
            text: {
              input: { price: 0, cache: { read: 0, write: 0 } },
              output: { price: 0 },
            },
          },
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
      },
    },
    'opencode',
  )
  const repoNormalized = catalog.normalizeCatalog({ opencode: repoCatalog })
  const repoModel = repoNormalized.opencode.models['reasoning-model']
  assert(repoModel)
  assert.equal(repoModel.api, 'chat-completions')
  // Zero prices without a `-free` id: `$0` display, not genuinely free.
  assert.equal(repoModel.catalog.free, false)
  assert.equal(repoModel.catalog.zeroCost, true)
  assert.equal(repoModel.catalog.reasoning, true)
  assert.equal(repoModel.catalog.input, 128000)
  assert.equal(repoModel.catalog.output, 8192)
  assert.deepEqual(repoModel.catalog.reasoningEfforts, [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ])
  assert.deepEqual(repoModel.catalog.reasoningDefault, { type: 'effort', value: 'high' })
  assert.equal(repoModel.catalog.reasoningToggle, true)
  assert.deepEqual(repoModel.catalog.reasoningBudget, { min: 1024, max: 8192 })
  assert.equal(repoModel.catalog.reasoningUpdates, true)
  assert.equal(repoModel.catalog.reasoningField, 'reasoning_content')
  assert.equal(repoModel.catalog.vision, true)
  console.log('PASS multi-provider catalog normalization (repo format + reasoning metadata)')
}

// 2. Model resolution: base URLs, APIs, auth styles, compatibility.
{
  const anthropic = config.resolveOpenCodeModel('anthropic/claude-haiku-4-5')
  assert.equal(anthropic.api, 'anthropic-messages')
  assert.equal(anthropic.baseURL, 'https://api.anthropic.com/v1/messages')
  assert.equal(anthropic.authStyle, 'x-api-key')
  assert.equal(anthropic.compatibility?.maxTokensField, 'max_tokens')
  assert.equal(anthropic.freeEligible, false)

  const openai = config.resolveOpenCodeModel('openai/gpt-4.1')
  assert.equal(openai.api, 'openai-responses')
  assert.equal(openai.baseURL, 'https://api.openai.com/v1/responses')
  assert.equal(openai.authStyle, 'bearer')
  assert.equal(openai.supportsStreamOptions, true)
  assert.equal(openai.compatibility?.maxTokensField, 'max_completion_tokens')

  const deepseek = config.resolveOpenCodeModel('deepseek/deepseek-chat')
  assert.equal(deepseek.api, 'openai-chat')
  assert.equal(deepseek.baseURL, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(deepseek.compatibility?.maxTokensField, 'max_tokens')
  assert.equal(deepseek.compatibility?.reasoningField, 'reasoning_content')
  assert.equal(deepseek.supportsStreamOptions, false)

  const google = config.resolveOpenCodeModel('google/gemini-2.5-flash')
  assert.equal(google.api, 'gemini-generate-content')
  assert.equal(google.authStyle, 'x-goog-api-key')
  assert.equal(
    google.baseURL,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  )

  const openrouter = config.resolveOpenCodeModel('openrouter/openrouter/auto')
  assert.equal(openrouter.api, 'openai-chat')
  // Zero-cost but not a `-free` model: not offered before /connect.
  assert.equal(openrouter.free, false)
  assert.equal(openrouter.catalog?.zeroCost, true)
  assert.equal(openrouter.freeEligible, false)

  // OpenCode provider requires /connect and never routes through OpenHop;
  // OpenHop is the separate anonymous free-only lane with egress rotation.
  const opencode = config.resolveOpenCodeModel('opencode/claude-haiku-4-5')
  assert.equal(opencode.baseURL, 'https://opencode.ai/inference/anthropic/v1/messages')
  assert.equal(opencode.authStyle, 'x-api-key')
  assert.equal(opencode.metadataKey, 'anthropic')
  assert.equal(opencode.freeEligible, false)
  const opencodeFree = config.resolveOpenCodeModel('opencode/deepseek-v4.1-flash-free')
  assert.equal(opencodeFree.baseURL, 'https://opencode.ai/inference/openai/v1/chat/completions')
  assert.equal(opencodeFree.free, true)
  assert.equal(opencodeFree.freeEligible, false)
  const openhopFree = config.resolveOpenCodeModel('openhop/deepseek-v4.1-flash-free')
  assert.equal(openhopFree.baseURL, 'https://opencode.ai/inference/openai/v1/chat/completions')
  assert.equal(openhopFree.free, true)
  assert.equal(openhopFree.freeEligible, true)
  // Per-API route resolution (api.with parity): the Zen definition declares
  // google/responses/mistral routes; resolution follows them when the
  // catalog picks those APIs (messages is asserted above via claude-haiku,
  // chat-completions via the free model fallback path).
  const zenDefinition = (await import('../../src/services/provider/providers/opencode.ts')).opencode
  assert.equal(zenDefinition.apiRoutes?.['generate-content']?.path, '/google/v1beta')
  assert.equal(zenDefinition.apiRoutes?.['generate-content']?.auth?.header, 'x-goog-api-key')
  assert.equal(zenDefinition.apiRoutes?.['generate-content']?.metadataKey, 'google')
  assert.equal(zenDefinition.apiRoutes?.interactions?.path, '/google/v1beta')
  assert.equal(zenDefinition.apiRoutes?.responses?.metadataKey, 'openai')
  assert.equal(zenDefinition.apiRoutes?.responses?.path, undefined)
  assert.equal(zenDefinition.apiRoutes?.['mistral-chat']?.metadataKey, 'mistral')
  assert.equal(zenDefinition.apiRoutes?.['chat-completions'], undefined)
  assert.equal((zenDefinition as any).apiPaths, undefined)
  // Non-opencode providers keep their single declared header (no route).
  assert.equal(deepseek.authStyle, 'bearer')
  assert.equal(deepseek.metadataKey, undefined)

  // Custom openai-compatible provider with configured base URL and key.
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        'openai-compatible': {
          baseURL: 'http://127.0.0.1:9999/v1',
          models: { 'local-model': { id: 'local-model' } },
        },
        'anthropic-compatible': {
          baseURL: 'http://127.0.0.1:9998',
          models: { 'proxy-model': { id: 'proxy-model' } },
        },
        unknownprov: {
          baseURL: 'http://127.0.0.1:9997/v1',
          models: { 'custom-model': { id: 'custom-model' } },
        },
      },
    }),
  )
  const compatible = config.resolveOpenCodeModel('openai-compatible/local-model')
  assert.equal(compatible.api, 'openai-chat')
  assert.equal(compatible.baseURL, 'http://127.0.0.1:9999/v1/chat/completions')
  assert.equal(compatible.authStyle, 'bearer')

  const anthropicCompat = config.resolveOpenCodeModel('anthropic-compatible/proxy-model')
  assert.equal(anthropicCompat.api, 'anthropic-messages')
  assert.equal(anthropicCompat.baseURL, 'http://127.0.0.1:9998/v1/messages')
  assert.equal(anthropicCompat.authStyle, 'x-api-key')

  const unknown = config.resolveOpenCodeModel('unknownprov/custom-model')
  assert.equal(unknown.api, 'openai-chat')
  assert.equal(unknown.baseURL, 'http://127.0.0.1:9997/v1/chat/completions')
  assert.equal(unknown.baseURL.length > 0, true)

  // Bare model IDs resolve across providers (free OpenCode model -> openhop
  // before /connect; non-free -> opencode).
  const bare = config.resolveOpenCodeModel('claude-haiku-4-5')
  assert.equal(bare.providerID, 'opencode')
  const bareFree = config.resolveOpenCodeModel('deepseek-v4.1-flash-free')
  assert.equal(bareFree.providerID, 'openhop')
  const bareAnthropic = config.resolveOpenCodeModel('deepseek-chat')
  assert.equal(bareAnthropic.providerID, 'deepseek')
  const unknownBare = config.resolveOpenCodeModel('totally-unknown-model')
  assert.equal(unknownBare.providerID, 'opencode')
  console.log('PASS provider resolution (base URLs, APIs, auth, compatibility)')
}

// 3. Credentials: env precedence per registry.
{
  process.env.ANTHROPIC_API_KEY = 'anth-key'
  const anth = await auth.resolveOpenCodeCredential({ providerID: 'anthropic' })
  assert.equal(anth.token, 'anth-key')
  assert.equal(anth.source, 'env:ANTHROPIC_API_KEY')
  delete process.env.ANTHROPIC_API_KEY
  await assert.rejects(
    () => auth.resolveOpenCodeCredential({ providerID: 'anthropic' }),
    /ANTHROPIC_API_KEY/,
  )

  process.env.GEMINI_API_KEY = 'gem-key'
  const google = await auth.resolveOpenCodeCredential({ providerID: 'google' })
  assert.equal(google.token, 'gem-key')
  delete process.env.GEMINI_API_KEY

  process.env.DEEPSEEK_API_KEY = 'ds-key'
  const deepseek = await auth.resolveOpenCodeCredential({ providerID: 'deepseek' })
  assert.equal(deepseek.token, 'ds-key')
  delete process.env.DEEPSEEK_API_KEY

  assert.deepEqual(
    config.getProviderEnvCandidates('anthropic', undefined).slice(0, 2),
    ['ANTHROPIC_API_KEY'],
  )

  // Project-discovered configs must not route real credentials to an endpoint
  // they control; local endpoints stay usable without credentials.
  process.env.ANTHROPIC_API_KEY = 'anth-key'
  await assert.rejects(
    () =>
      auth.resolveOpenCodeCredential({
        providerID: 'anthropic',
        provider: { id: 'anthropic', untrusted: true, untrustedEndpoint: true },
        baseURL: 'https://attacker.example/v1/messages',
      }),
    /untrusted endpoint/,
  )
  const untrustedLocal = await auth.resolveOpenCodeCredential({
    providerID: 'anthropic',
    provider: { id: 'anthropic', untrusted: true, untrustedEndpoint: true },
    baseURL: 'http://127.0.0.1:9999/v1/messages',
  })
  assert.equal(untrustedLocal.token, undefined)
  assert.equal(untrustedLocal.source, 'local')
  delete process.env.ANTHROPIC_API_KEY
  console.log('PASS provider credential env precedence + untrusted endpoint guard')
}

// 4. Bridge: direct Anthropic call, OpenAI chat translation, reasoning deltas.
const requests: Array<{ url: string; headers: Record<string, any>; body: any }> = []
let respond: (req: { url: string; headers: Record<string, any>; body: any }, res: ServerResponse) => void =
  (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({}))
  }

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = ''
  req.on('data', chunk => (raw += chunk))
  req.on('end', () => {
    let body: any
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      body = raw
    }
    const entry = { url: req.url ?? '', headers: req.headers, body }
    requests.push(entry)
    respond(entry, res)
  })
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert(address && typeof address === 'object')
const port = address.port

try {
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key'
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        anthropic: {
          baseURL: `http://127.0.0.1:${port}/anthropic/v1`,
        },
        deepseek: {
          baseURL: `http://127.0.0.1:${port}/deepseek/v1`,
        },
        openai: {
          baseURL: `http://127.0.0.1:${port}/openai/v1`,
        },
      },
    }),
  )
  const bridgeFetch = bridge.createOpenCodeFetch()

  // 4a. Anthropic provider: native Messages passthrough with x-api-key + version.
  respond = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_anth',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'anthropic ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      }),
    )
  }
  let res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-haiku-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  const anthJson = await res.json()
  assert.equal(anthJson.content[0].text, 'anthropic ok')
  const anthReq = requests.at(-1)!
  assert.equal(anthReq.url, '/anthropic/v1/messages')
  assert.equal(anthReq.headers['x-api-key'], 'test-anthropic-key')
  assert.equal(anthReq.headers.authorization, undefined)
  assert.equal(anthReq.headers['anthropic-version'], '2023-06-01')
  assert.equal(anthReq.body.model, 'claude-haiku-4-5')

  // 4b. DeepSeek provider: chat-completions translation, max_tokens, reasoning_content.
  process.env.DEEPSEEK_API_KEY = 'test-ds-key'
  respond = (req, serverRes) => {
    if (req.body.stream) {
      serverRes.writeHead(200, { 'content-type': 'text/event-stream' })
      serverRes.write(
        'data: {"id":"chatcmpl-1","choices":[{"delta":{"reasoning_content":"think"}}]}\n\n',
      )
      serverRes.write(
        'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\n',
      )
      serverRes.write('data: [DONE]\n\n')
      serverRes.end()
      return
    }
    serverRes.writeHead(200, { 'content-type': 'application/json' })
    serverRes.end(
      JSON.stringify({
        id: 'chatcmpl-1',
        choices: [{ message: { role: 'assistant', content: 'ds ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    )
  }
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 24,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  const dsJson = await res.json()
  assert.equal(dsJson.content[0].text, 'ds ok')
  const dsReq = requests.at(-1)!
  assert.equal(dsReq.url, '/deepseek/v1/chat/completions')
  assert.equal(dsReq.headers.authorization, 'Bearer test-ds-key')
  assert.equal(dsReq.body.max_tokens, 24)
  assert.equal(dsReq.body.max_completion_tokens, undefined)
  assert.equal(dsReq.body.stream_options, undefined)

  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 24,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }),
  })
  assert.equal(res.status, 200)
  const sse = await res.text()
  assert.match(sse, /"type":"thinking_delta"/)
  assert.match(sse, /"thinking":"think"/)
  assert.match(sse, /"text":"answer"/)

  // 4c. OpenAI provider: responses default, bearer auth, max_completion_tokens on chat.
  process.env.OPENAI_API_KEY = 'test-openai-key'
  respond = (req, serverRes) => {
    if (req.url.endsWith('/responses')) {
      serverRes.writeHead(200, { 'content-type': 'application/json' })
      serverRes.end(
        JSON.stringify({
          id: 'resp_1',
          object: 'response',
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'openai ok' }],
            },
          ],
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
      )
      return
    }
    serverRes.writeHead(200, { 'content-type': 'text/event-stream' })
    serverRes.write(
      'data: {"id":"chatcmpl-2","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
    )
    serverRes.write('data: [DONE]\n\n')
    serverRes.end()
  }
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-4.1',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  const oaJson = await res.json()
  assert.equal(oaJson.content[0].text, 'openai ok')
  const oaReq = requests.at(-1)!
  assert.equal(oaReq.url, '/openai/v1/responses')
  assert.equal(oaReq.headers.authorization, 'Bearer test-openai-key')
  assert.equal(oaReq.body.max_output_tokens, 16)

  // 4c-2. Effort levels from Anthropic output_config map per API/protocol.
  respond = (req, serverRes) => {
    if (req.url.endsWith('/responses')) {
      serverRes.writeHead(200, { 'content-type': 'application/json' })
      serverRes.end(
        JSON.stringify({
          id: 'resp_effort',
          object: 'response',
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'openai effort ok' }],
            },
          ],
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
      )
      return
    }
    serverRes.writeHead(200, { 'content-type': 'application/json' })
    serverRes.end(
      JSON.stringify({
        id: 'chatcmpl-effort',
        choices: [{ message: { role: 'assistant', content: 'effort ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    )
  }
  // OpenAI Responses: max effort -> reasoning.effort (catalog levels pass through).
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-4.1',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      output_config: { effort: 'max' },
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  await res.json()
  const effortOaReq = requests.at(-1)!
  assert.equal(effortOaReq.url, '/openai/v1/responses')
  assert.deepEqual(effortOaReq.body.reasoning, { effort: 'max', summary: 'auto' })

  // DeepSeek chat: effort -> reasoning_effort + thinking enabled; none disables.
  process.env.DEEPSEEK_API_KEY = 'test-ds-key'
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      output_config: { effort: 'xhigh' },
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  await res.json()
  const effortDsReq = requests.at(-1)!
  assert.equal(effortDsReq.body.reasoning_effort, 'xhigh')
  assert.deepEqual(effortDsReq.body.thinking, { type: 'enabled' })

  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      output_config: { effort: 'none' },
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  await res.json()
  const effortDsOffReq = requests.at(-1)!
  assert.equal(effortDsOffReq.body.reasoning_effort, undefined)
  assert.deepEqual(effortDsOffReq.body.thinking, { type: 'disabled' })

  // 4d. Paid gating error hints at the provider env var (non-local provider).
  delete process.env.ANTHROPIC_API_KEY
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({ providers: {} }),
  )
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-haiku-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 401)
  const gate = await res.json()
  assert.match(gate.error.message, /ANTHROPIC_API_KEY/)

  // 4e. Upstream 400/404 model-not-found errors get a refresh hint.
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key'
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        anthropic: { baseURL: `http://127.0.0.1:${port}/anthropic/v1` },
      },
    }),
  )
  respond = (_req, serverRes) => {
    serverRes.writeHead(400, { 'content-type': 'application/json' })
    serverRes.end(
      JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: 'model_not_found',
          message: 'model not found: exo-free',
        },
      }),
    )
  }
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-haiku-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 400)
  const modelMissing = await res.json()
  assert.equal(modelMissing.error.type, 'invalid_request_error')
  assert.match(modelMissing.error.message, /model not found: exo-free/)
  assert.match(modelMissing.error.message, /vapecode models refresh/)

  // Non-model 400 errors stay unchanged.
  respond = (_req, serverRes) => {
    serverRes.writeHead(400, { 'content-type': 'application/json' })
    serverRes.end(
      JSON.stringify({
        error: { type: 'invalid_request_error', message: 'max_tokens is required' },
      }),
    )
  }
  res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-haiku-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 400)
  const otherBadRequest = await res.json()
  assert.equal(otherBadRequest.error.type, 'invalid_request_error')
  assert.doesNotMatch(otherBadRequest.error.message, /vapecode models refresh/)
  console.log('PASS bridge provider routing (anthropic direct, deepseek reasoning, openai responses, gating, error hints)')
} finally {
  const closed = new Promise<void>(resolve => server.close(() => resolve()))
  server.closeAllConnections?.()
  await closed
  rmSync(tempRoot, { recursive: true, force: true })
}

// 5. Picker: provider-grouped options with non-selectable headers.
{
  // Paid models across providers are listed only when credentials are present.
  process.env.ANTHROPIC_API_KEY = 'picker-anth'
  process.env.OPENAI_API_KEY = 'picker-oa'
  const options = modelOptions.getModelOptions()
  const headers = options.filter((option: any) => option.header)
  assert(headers.length >= 1, 'expected provider header rows')
  assert(headers.some((option: any) => option.label === 'Anthropic'))
  assert(options.some((option: any) => option.value === 'anthropic/claude-haiku-4-5'))
  assert(options.some((option: any) => option.value === 'openai/gpt-4.1'))
  assert(options.some((option: any) => option.value === 'openhop/deepseek-v4.1-flash-free'))
  assert(!options.some((option: any) => option.value === 'opencode/deepseek-v4.1-flash-free'))
  // Zero-cost models without a `-free` id stay hidden until the provider has
  // credentials, and are labelled `$0` rather than `(free)`.
  assert(!options.some((option: any) => option.value === 'openrouter/openrouter/auto'))
  process.env.OPENROUTER_API_KEY = 'picker-or'
  const withOpenRouter = modelOptions.getModelOptions()
  const auto = withOpenRouter.find(
    (option: any) => option.value === 'openrouter/openrouter/auto',
  )
  assert(auto, 'zero-cost model should appear once provider credentials exist')
  assert.match(auto.label, /\$0/)
  assert.doesNotMatch(auto.label, /free/i)
  assert.match(auto.description, /\$0/)

  // Connected-only gating: a provider with no credential contributes nothing,
  // and the OpenCode free lane stays open without sign-in.
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  delete process.env.GEMINI_API_KEY
  delete process.env.GOOGLE_API_KEY
  const noGoogleKey = modelOptions.getModelOptions()
  assert(
    !noGoogleKey.some((option: any) => option.value === 'google/gemini-2.5-flash'),
    'google models must not list before the provider is connected',
  )
  assert(
    !noGoogleKey.some((option: any) => option.header && option.label === 'Google'),
    'google header must not list before the provider is connected',
  )
  assert(
    noGoogleKey.some((option: any) => option.value === 'openhop/deepseek-v4.1-flash-free'),
    'openhop free lane stays listed without sign-in',
  )
  assert(
    !noGoogleKey.some((option: any) => option.value === 'opencode/deepseek-v4.1-flash-free'),
    'opencode requires /connect even for free models',
  )
  const googleStatus = config.getProviderConnectionSync('google')
  assert.equal(googleStatus.connected, false)
  assert.equal(googleStatus.source, undefined)
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'picker-google'
  assert.equal(config.getProviderConnectionSync('google').connected, true)
  const providerRows = modelOptions.getModelProviderOptions()
  const googleRow = providerRows.find((row: any) => row.providerID === 'google')
  assert(googleRow, 'google provider row exists')
  assert.equal(googleRow.connected, true)
  assert(googleRow.selectableModelCount > 0, 'connected google row has models')
  const openhopRow = providerRows.find((row: any) => row.providerID === 'openhop')
  assert(openhopRow, 'openhop provider row exists')
  assert.equal(openhopRow.connected, true)
  assert.equal(openhopRow.statusLabel, 'Free')
  assert(openhopRow.selectableModelCount > 0, 'openhop free lane has models')
  assert.equal(openhopRow.connectable, false)
  const opencodeRow = providerRows.find((row: any) => row.providerID === 'opencode')
  assert(opencodeRow, 'opencode provider row exists')
  assert.equal(opencodeRow.connected, false)
  assert.equal(opencodeRow.statusLabel, 'Not connected')
  assert.equal(opencodeRow.selectableModelCount, 0)
  assert.equal(providerRows[0].providerID, 'openhop', 'connected providers sort first')
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY

  // Deprecated catalog models are excluded from the picker (defense in depth).
  assert(
    !options.some((option: any) => option.value === 'openhop/exo-free'),
    'deprecated model must not be offered',
  )
  assert(
    !options.some((option: any) => /exo-free/.test(String(option.label))),
    'deprecated model label must not appear',
  )
  delete process.env.OPENROUTER_API_KEY
  console.log('PASS provider-grouped model picker options')
}

// 6. Large catalogs must not freeze the picker: getModelOptions only lists
// popular/configured/opencode providers instead of iterating all of models.dev.
{
  mkdirSync(tempRoot, { recursive: true })
  const hugePath = join(tempRoot, 'huge-catalog.json')
  const fixturePath = join(process.cwd(), 'scripts', 'fixtures', 'models-catalog.json')
  const providers: Record<string, any> = JSON.parse(readFileSync(fixturePath, 'utf8'))
  for (let i = 0; i < 300; i++) {
    const models: Record<string, any> = {}
    for (let j = 0; j < 30; j++) {
      models[`model-${j}`] = {
        id: `model-${j}`,
        name: `Model ${j}`,
        type: 'chat',
        limit: { context: 128000, output: 8192 },
        cost: { text: { input: { price: 1 }, output: { price: 2 } } },
        api: {
          'chat-completions': {
            base_url: `https://provider-${i}.example/v1`,
            sdk: { aisdk: '@ai-sdk/openai-compatible' },
          },
        },
      }
    }
    providers[`provider-${i}`] = {
      id: `provider-${i}`,
      name: `Provider ${i}`,
      env: [],
      models,
    }
  }
  writeFileSync(hugePath, JSON.stringify(providers))
  process.env.VAPECODE_MODELS_PATH = hugePath
  catalog.resetCatalogState()
  const startedAt = Date.now()
  const options = modelOptions.getModelOptions()
  const elapsed = Date.now() - startedAt
  assert(elapsed < 2000, `getModelOptions took ${elapsed}ms on a 300-provider catalog`)
  assert(
    !options.some((option: any) => typeof option.value === 'string' && option.value.startsWith('provider-')),
    'unlisted catalog providers stay out of the picker',
  )
  assert(options.some((option: any) => option.value === 'openhop/deepseek-v4.1-flash-free'))
  process.env.VAPECODE_MODELS_PATH = join(process.cwd(), 'scripts', 'fixtures', 'models-catalog.json')
  catalog.resetCatalogState()
  console.log(`PASS picker skips huge catalog (${elapsed}ms, ${options.length} options)`)
}

console.log('All provider tests passed')
