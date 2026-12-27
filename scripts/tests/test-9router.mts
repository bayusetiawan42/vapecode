import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-9router-'))
const dataDir = join(tempRoot, 'data')
const configDir = join(tempRoot, 'config')
mkdirSync(configDir, { recursive: true })
process.env.OPENCODE_DATA_DIR = dataDir
process.env.OPENCODE_CONFIG_DIR = configDir
process.env.VAPECODE_MODELS_PATH = join(process.cwd(), 'scripts', 'fixtures', 'models-catalog.json')
delete process.env.NINEROUTER_BASE_URL
delete process.env.NINEROUTER_API_KEY
delete process.env.OPENCODE_API_KEY

const { resetCatalogState } = await import('../../src/services/provider/catalogSync.ts')
const config = await import('../../src/services/provider/config.ts')
const auth = await import('../../src/services/provider/auth.ts')
const bridge = await import('../../src/services/provider/bridge.ts')
const registry = await import('../../src/services/provider/registry.ts')
const ninerouter = await import('../../src/services/provider/ninerouter.ts')
const modelOptions = await import('../../src/utils/model/modelOptions.ts')
const context = await import('../../src/utils/model/context.ts')

resetCatalogState()
ninerouter.resetNineRouterState()

// 1. Declarative registration & URL helpers.
{
  const def = registry.getRegisteredProvider('9router')
  assert(def, '9router must be registered')
  assert.equal(def.id, '9router')
  assert.equal(def.name, '9Router')
  assert.equal(def.baseURL, 'http://localhost:20128/v1')
  assert.deepEqual(def.auth.env, ['NINEROUTER_API_KEY'])
  assert.equal(def.auth.header, 'authorization')
  assert.equal(def.freeEligible, undefined)
  assert(registry.PREFERRED_PROVIDER_ORDER.includes('9router'))

  assert.equal(
    ninerouter.getNineRouterModelsURL('http://localhost:20128/v1'),
    'http://localhost:20128/v1/models',
  )
  assert.equal(
    ninerouter.getNineRouterModelsURL('http://localhost:20128'),
    'http://localhost:20128/v1/models',
  )
  assert.equal(
    ninerouter.getNineRouterModelsURL('http://localhost:20128/v1/models'),
    'http://localhost:20128/v1/models',
  )
  assert.equal(
    ninerouter.getNineRouterModelsURL('http://localhost:20128/proxy/v1/'),
    'http://localhost:20128/proxy/v1/models',
  )
  assert.equal(
    ninerouter.getNineRouterChatURL('http://localhost:20128/v1/models'),
    'http://localhost:20128/v1/chat/completions',
  )

  // Connection status: local default requires no /connect.
  const conn = config.getProviderConnectionSync('9router')
  assert.equal(conn.connected, true)
  assert.equal(conn.local, true)
  assert.equal(conn.source, 'local')

  // Always present in /model provider list, never routes to /connect.
  const initialRows = modelOptions.getModelProviderOptions()
  const row = initialRows.find((r: any) => r.providerID === '9router')
  assert(row, '9router row must appear in /model provider list')
  assert.equal(row.name, '9Router')
  assert.equal(row.connected, false)
  assert.equal(row.connectable, false)
  assert.equal(row.statusLabel, 'Not running')
  assert.match(String(row.unavailableHint), /Not running/)
  console.log('PASS registration, URL helpers, and offline /model row')
}

// 2. Live mock 9router server: discovery, auth optional, chat-completions routing, nested model IDs.
const requests: Array<{ method: string; url: string; headers: Record<string, any>; body: any }> = []
let requireAuth = false
let modelsStatus = 200
let modelsPayload: any = {
  object: 'list',
  data: [
    {
      id: 'cc/claude-sonnet-4.5',
      object: 'model',
      owned_by: 'anthropic',
      context_length: 200000,
      max_output_tokens: 16000,
    },
    {
      id: 'my-combo',
      object: 'model',
      owned_by: 'combo',
      context_length: 64000,
    },
    {
      id: 'z-zai/glm-5.3-free',
      object: 'model',
      owned_by: 'z-zai',
      context_length: 1000000,
      max_completion_tokens: 128000,
      capabilities: {
        contextWindow: 1000000,
        maxOutput: 128000,
        tools: true,
        vision: true,
        reasoning: true,
      },
      thinking_levels: ['none', 'low', 'medium', 'high'],
    },
  ],
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = ''
  req.on('data', chunk => (raw += chunk))
  req.on('end', () => {
    let body: any
    try {
      body = raw ? JSON.parse(raw) : undefined
    } catch {
      body = raw
    }
    requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
    // Real 9Router answers /v1/models without a key even when requireApiKey is on.
    if (req.url === '/v1/models') {
      res.writeHead(modelsStatus, { 'content-type': 'application/json' })
      res.end(JSON.stringify(modelsPayload))
      return
    }
    if (req.url === '/v1/chat/completions') {
      if (requireAuth && req.headers.authorization !== 'Bearer secret-9r') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message: req.headers.authorization ? 'Invalid API key' : 'Missing API key',
              type: 'authentication_error',
              code: 'invalid_api_key',
            },
          }),
        )
        return
      }
      if (!body?.model) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Missing model' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-9r',
          choices: [{ message: { role: 'assistant', content: '9router ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
      )
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const addr = server.address()
assert(addr && typeof addr === 'object')
const baseURL = `http://127.0.0.1:${addr.port}/v1`
process.env.NINEROUTER_BASE_URL = baseURL

try {
  // 2a. Probe discovers models without any API key or /connect.
  const discovered = await ninerouter.probeNineRouterModels({ force: true })
  assert.equal(discovered.status, 'running')
  assert.equal(Object.keys(discovered.models).length, 3)
  assert.equal(discovered.models['cc/claude-sonnet-4.5'].context, 200000)
  assert.equal(discovered.models['cc/claude-sonnet-4.5'].output, 16000)
  assert.equal(discovered.modelOwners['my-combo'], 'combo')

  // Rich 9Router metadata: 1M context, nested capabilities, thinking levels.
  const glm = discovered.models['z-zai/glm-5.3-free']
  assert.equal(glm.context, 1000000)
  assert.equal(glm.output, 128000)
  assert.equal(glm.reasoning, true)
  assert.deepEqual(glm.reasoningEfforts, ['none', 'low', 'medium', 'high'])
  assert.equal(glm.vision, true)
  assert.equal(glm.tools, true)

  // Context window resolution must use runtime 9Router metadata instead of
  // falling back to the 200k default.
  assert.equal(context.getContextWindowForModel('9router/z-zai/glm-5.3-free'), 1000000)
  // Guard against drift: every discovered model's context must resolve through
  // the app's context-window helper to the same value (when >= 100k).
  for (const [id, model] of Object.entries(discovered.models)) {
    if (model.context >= 100000) {
      assert.equal(
        context.getContextWindowForModel(`9router/${id}`),
        model.context,
        `context mismatch for 9router/${id}`,
      )
    }
  }

  // Capabilities-only shape (no top-level limits) is still parsed.
  const capsOnly = ninerouter.parseNineRouterModelsResponse({
    data: [
      {
        id: 'caps/only',
        capabilities: {
          contextWindow: 256000,
          maxOutput: 32000,
          reasoning: { supported: true },
          tools: { supported: false },
          temperature: false,
        },
      },
    ],
  })
  assert.equal(capsOnly.models['caps/only'].context, 256000)
  assert.equal(capsOnly.models['caps/only'].output, 32000)
  assert.equal(capsOnly.models['caps/only'].reasoning, true)
  assert.equal(capsOnly.models['caps/only'].tools, false)
  assert.equal(capsOnly.models['caps/only'].temperature, false)

  // /model provider row flips to connected/Running with live model count.
  const runningRows = modelOptions.getModelProviderOptions()
  const runningRow = runningRows.find((r: any) => r.providerID === '9router')
  assert(runningRow)
  assert.equal(runningRow.connected, true)
  assert.equal(runningRow.statusLabel, 'Running')
  assert.equal(runningRow.selectableModelCount, 3)
  assert.equal(runningRow.connectable, false)

  // Models appear in getModelOptions() with nested IDs preserved.
  const allOptions = modelOptions.getModelOptions()
  const sonnet = allOptions.find((o: any) => o.value === '9router/cc/claude-sonnet-4.5')
  const combo = allOptions.find((o: any) => o.value === '9router/my-combo')
  assert(sonnet, 'nested 9router model should be listed')
  assert.match(sonnet.description, /200k context/)
  assert.match(sonnet.description, /anthropic/)
  assert(combo, 'combo model should be listed')
  assert.match(combo.description, /combo/)

  // 2b. Resolution preserves nested wire model ID and routes directly (not freeEligible).
  const resolved = config.resolveOpenCodeModel('9router/cc/claude-sonnet-4.5')
  assert.equal(resolved.providerID, '9router')
  assert.equal(resolved.modelID, 'cc/claude-sonnet-4.5')
  assert.equal(resolved.wireModelID, 'cc/claude-sonnet-4.5')
  assert.equal(resolved.baseURL, `${baseURL}/chat/completions`)
  assert.equal(resolved.api, 'openai-chat')
  assert.equal(resolved.authStyle, 'bearer')
  assert.equal(resolved.freeEligible, false)
  assert.equal(resolved.catalog?.context, 200000)

  // 2c. Bridge call succeeds without /connect or API key.
  const cred = await auth.resolveOpenCodeCredential({
    providerID: resolved.providerID,
    provider: resolved.provider,
    baseURL: resolved.baseURL,
  })
  assert.equal(cred.source, 'local')
  assert.equal(cred.token, undefined)

  const bridgeFetch = bridge.createOpenCodeFetch()
  const res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: '9router/cc/claude-sonnet-4.5',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.content[0].text, '9router ok')
  const chatReq = requests.at(-1)!
  assert.equal(chatReq.url, '/v1/chat/completions')
  assert.equal(chatReq.body.model, 'cc/claude-sonnet-4.5')
  assert.equal(chatReq.headers.authorization, undefined)

  // 2d. Auth-enabled 9router is detected even though /v1/models is public:
  // the row stays unconnected/dimmed, offers /connect, and hides its models.
  requireAuth = true
  const authFail = await ninerouter.probeNineRouterModels({ force: true })
  assert.equal(authFail.status, 'auth-error')
  assert.equal(authFail.models['cc/claude-sonnet-4.5'].context, 200000)
  assert.match(String(authFail.error), /requires an API key/i)
  const authFailRow = modelOptions.getModelProviderOptions().find((r: any) => r.providerID === '9router')
  assert.equal(authFailRow?.connected, false)
  assert.equal(authFailRow?.statusLabel, 'Auth required')
  assert.equal(authFailRow?.connectable, true)
  assert.match(String(authFailRow?.unavailableHint), /connect 9router/i)
  const authFailFlat = modelOptions.getModelOptions()
  assert.equal(
    authFailFlat.some((o: any) => String(o.value).startsWith('9router/')),
    false,
    '9router models must be hidden until the API key is set',
  )

  // A wrong key is rejected by the auth probe too.
  process.env.NINEROUTER_API_KEY = 'wrong-key'
  const badKey = await ninerouter.probeNineRouterModels({ force: true })
  assert.equal(badKey.status, 'auth-error')
  assert.match(String(badKey.error), /rejected the API key/i)

  process.env.NINEROUTER_API_KEY = 'secret-9r'
  const authOk = await ninerouter.probeNineRouterModels({ force: true })
  assert.equal(authOk.status, 'running')
  const authRes = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: '9router/my-combo',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(authRes.status, 200)
  assert.equal(requests.at(-1)!.headers.authorization, 'Bearer secret-9r')
  delete process.env.NINEROUTER_API_KEY
  requireAuth = false

  // 2e. Non-200 error state.
  modelsStatus = 500
  modelsPayload = { error: 'boom' }
  const errState = await ninerouter.probeNineRouterModels({ force: true })
  assert.equal(errState.status, 'error')
  assert.equal(Object.keys(errState.models).length, 0)

  // 2f. Config file baseURL works when env var is unset.
  delete process.env.NINEROUTER_BASE_URL
  modelsStatus = 200
  modelsPayload = { object: 'list', data: [{ id: 'cfg/model-1' }] }
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        '9router': {
          options: { baseURL },
        },
      },
    }),
  )
  const cfgResolved = config.resolveOpenCodeModel('9router/cfg/model-1')
  assert.equal(cfgResolved.baseURL, `${baseURL}/chat/completions`)
  const cfgProbe = await ninerouter.probeNineRouterModels({
    force: true,
    provider: config.loadOpenCodeConfig().providers['9router'],
  })
  assert.equal(cfgProbe.status, 'running')
  assert.ok(cfgProbe.models['cfg/model-1'])

  console.log('PASS live mock 9router discovery, auth, routing, and config override')
} finally {
  const closed = new Promise<void>(resolve => server.close(() => resolve()))
  server.closeAllConnections?.()
  await closed
}

// 3. Offline / unreachable port returns offline status and helpful bridge error.
{
  process.env.NINEROUTER_BASE_URL = `http://127.0.0.1:${addr.port}/v1`
  ninerouter.resetNineRouterState()
  const offline = await ninerouter.probeNineRouterModels({ force: true, timeoutMs: 1000 })
  assert.equal(offline.status, 'offline')
  assert.equal(Object.keys(offline.models).length, 0)

  const bridgeFetch = bridge.createOpenCodeFetch()
  const failRes = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: '9router/cc/claude-sonnet-4.5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(failRes.status, 502)
  const errJson = await failRes.json()
  assert.match(errJson.error.message, /9Router is not reachable/i)
  assert.match(errJson.error.message, /running/i)
  console.log('PASS unreachable 9router offline state and clear 502 hint')
}

rmSync(tempRoot, { recursive: true, force: true })
console.log('All 9router tests passed')
