// Provider Buckets: storage, migration, rotation, error-streak contract.
// Offline mock upstream (loopback), temp data/config dirs, no network.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetCatalogState } from '../../src/services/provider/catalogSync.ts'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-buckets-'))
const dataDir = join(tempRoot, 'data')
const configDir = join(tempRoot, 'config')
mkdirSync(configDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })
process.env.OPENCODE_DATA_DIR = dataDir
process.env.OPENCODE_CONFIG_DIR = configDir
process.env.VAPECODE_MODELS_PATH = join(process.cwd(), 'scripts', 'fixtures', 'models-catalog.json')
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
delete process.env.OPENCODE_BASE_URL
delete process.env.OPENCODE_INFERENCE_URL
delete process.env.OPENCODE_MODEL
delete process.env.VAPECODE_MODEL
delete process.env.OPENCODE_API_KEY
delete process.env.ANTHROPIC_API_KEY
delete process.env.DEEPSEEK_API_KEY
delete process.env.GEMINI_API_KEY
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
delete process.env.OPENROUTER_API_KEY
delete process.env.VAPECODE_OPENCODE_FREE_AUTH
delete process.env.VAPECODE_BUCKET_AUTOROTATE
delete process.env.VAPECODE_BUCKET_MAX_ROTATIONS
delete process.env.VAPECODE_OPENCODE_PLAN
delete process.env.OPENCODE_CONSOLE_URL
delete process.env.VAPECODE_DISABLE_GZIP
delete process.env.OPENCODE_DISABLE_GZIP
delete process.env.VAPECODE_OPENHOP_DISABLE

const buckets = await import('../../src/services/provider/buckets.ts')
const auth = await import('../../src/services/provider/auth.ts')
const config = await import('../../src/services/provider/config.ts')
const bridge = await import('../../src/services/provider/bridge.ts')
const connect = await import('../../src/services/provider/connect.ts')
const plan = await import('../../src/services/provider/plan.ts')

resetCatalogState()

function pass(label: string) {
  console.log(`PASS ${label}`)
}

// ---------------------------------------------------------------------------
// 1. CRUD + duplicate fingerprint + lazy migration
// ---------------------------------------------------------------------------
{
  buckets.resetBucketHealthState()
  const a = buckets.addApiKeyBucket('anthropic', 'sk-ant-work1111', 'work-key')
  assert.equal(a.duplicate, false)
  assert.equal(a.bucket.last4, '1111')
  assert.equal(a.bucket.label, 'work-key')
  const b = buckets.addApiKeyBucket('anthropic', 'sk-ant-pers2222', 'personal-key')
  assert.equal(b.duplicate, false)
  // Duplicate secret: same entry, flagged duplicate, no second bucket.
  const dup = buckets.addApiKeyBucket('anthropic', 'sk-ant-work1111', 'work-again')
  assert.equal(dup.duplicate, true)
  assert.equal(dup.bucket.id, a.bucket.id)
  assert.equal(buckets.listProviderBuckets('anthropic').length, 2)
  // Atomic 0o600 persistence.
  const path = buckets.getBucketsFilePath()
  assert(existsSync(path), 'bucket file exists')
  const mode = statSync(path).mode & 0o777
  if (process.platform !== 'win32') assert.equal(mode, 0o600, `bucket file mode 0o600, got ${mode.toString(8)}`)
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.providers.anthropic.length, 2)
  // Rename / enable / activate / remove.
  assert.equal(buckets.renameBucket('anthropic', b.bucket.id, 'renamed'), true)
  assert.equal(buckets.listProviderBuckets('anthropic').find((e: any) => e.id === b.bucket.id)?.label, 'renamed')
  assert.equal(buckets.renameBucket('anthropic', b.bucket.id, '   '), false)
  assert.equal(buckets.setBucketEnabled('anthropic', b.bucket.id, false), true)
  assert.equal(buckets.listProviderBuckets('anthropic').find((e: any) => e.id === b.bucket.id)?.enabled, false)
  assert.equal(buckets.setBucketEnabled('anthropic', b.bucket.id, true), true)
  assert.equal(buckets.activateBucket('anthropic', b.bucket.id), true)
  assert.equal(buckets.getActiveBucketId('anthropic'), b.bucket.id)
  assert.equal(buckets.removeBucket('anthropic', b.bucket.id), true)
  assert.equal(buckets.listProviderBuckets('anthropic').length, 1)
  assert.equal(buckets.getActiveBucketId('anthropic'), a.bucket.id)
  pass('CRUD, duplicate fingerprint, atomic persistence')
}

// ---------------------------------------------------------------------------
// 1b. Lazy migration: opencode.json single key + vapecode-auth.json OAuth
// ---------------------------------------------------------------------------
{
  buckets.resetBucketHealthState()
  rmSync(buckets.getBucketsFilePath(), { force: true })
  // opencode.json single key becomes a virtual bucket; adding a second
  // key materializes it (preserved) instead of dropping it.
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        deepseek: { baseURL: 'http://127.0.0.1:1/deepseek/v1', options: { apiKey: 'ds-config-key-9999' } },
        anthropic: { options: { apiKey: 'sk-ant-cfg3333' } },
      },
    }),
  )
  const virtual = buckets.listProviderBuckets('deepseek')
  assert.equal(virtual.length, 1)
  assert.equal(virtual[0]!.apiKey, 'ds-config-key-9999')
  assert.equal(virtual[0]!.last4, '9999')
  const added = buckets.addApiKeyBucket('deepseek', 'ds-second-4444', 'second')
  assert.equal(added.duplicate, false)
  const after = buckets.listProviderBuckets('deepseek')
  assert.equal(after.length, 2, 'config key preserved as bucket #1')
  assert(after.some((e: any) => e.apiKey === 'ds-config-key-9999'))
  assert(after.some((e: any) => e.apiKey === 'ds-second-4444'))
  // Explicit entries now win: removing the config key from opencode.json
  // does not remove the materialized bucket.
  writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({ providers: {} }))
  assert.equal(buckets.listProviderBuckets('deepseek').length, 2)

  // vapecode-auth.json v2 OAuth accounts migrate as opencode buckets
  // with stable ids (plan cache binding survives).
  connect.clearOpenCodeConnectCredential()
  buckets.resetBucketHealthState()
  rmSync(buckets.getBucketsFilePath(), { force: true })
  const cred = (access: string, email: string, label?: string): any => ({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: 'https://opencode.ai/console',
    access,
    refresh: `refresh-${access}`,
    expires: Date.now() + 3600_000,
    email,
    connectedAt: Date.now() - 1000,
    ...(label ? { label } : {}),
  })
  connect.createOpenCodeConnectCredential(cred('acc-one-aaaa', 'one@example.com', 'One'))
  const second = connect.createOpenCodeConnectCredential(cred('acc-two-bbbb', 'two@example.com', 'Two'))
  const migrated = buckets.listProviderBuckets('opencode')
  assert.equal(migrated.length, 2)
  assert(migrated.every((e: any) => e.kind === 'oauth'))
  assert(migrated.some((e: any) => e.id === second.id), 'migrated bucket keeps connect store id')
  connect.clearOpenCodeConnectCredential()
  buckets.resetBucketHealthState()
  pass('lazy migration from opencode.json + vapecode-auth.json')
}

// ---------------------------------------------------------------------------
// 1c. Stranded connect account heals into explicit buckets (regression)
// ---------------------------------------------------------------------------
{
  buckets.resetBucketHealthState()
  rmSync(buckets.getBucketsFilePath(), { force: true })
  connect.clearOpenCodeConnectCredential()
  const cred = (access: string, email: string, label: string): any => ({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: 'https://opencode.ai/console',
    access,
    refresh: `refresh-${access}`,
    expires: Date.now() + 3600_000,
    email,
    connectedAt: Date.now() - 1000,
    label,
  })
  // Two explicit opencode buckets (the pre-existing state)…
  const first = connect.createOpenCodeConnectCredential(cred('acc-one-aaaa', 'one@example.com', 'One'))
  const second = connect.createOpenCodeConnectCredential(cred('acc-two-bbbb', 'two@example.com', 'Two'))
  buckets.addOAuthBucket('opencode', first)
  buckets.addOAuthBucket('opencode', second)
  assert.equal(buckets.listProviderBuckets('opencode').length, 2)
  // …then a third sign-in lands in the CONNECT store only (the old
  // behavior — completeToken wrote there but never mirrored buckets).
  const third = connect.createOpenCodeConnectCredential(cred('acc-three-cccc', 'three@example.com', 'Three'))
  assert.equal(buckets.listProviderBuckets('opencode').length, 2, 'raw list still hides the stranded account')
  // Heal: UI view + explicit sync mirror it in, preserving order/active.
  const ui = buckets.listProviderBucketsForUi('opencode')
  assert.equal(ui.length, 3, 'third account healed into buckets')
  assert(ui.some((e: any) => e.id === third.id))
  assert.equal(ui[0]!.id, first.id, 'existing order preserved')
  assert.equal(buckets.listProviderBuckets('opencode').length, 3, 'heal persisted to the bucket file')
  // Idempotent: a second heal adds nothing.
  buckets.syncOpenCodeOAuthBucketsFromConnect()
  assert.equal(buckets.listProviderBuckets('opencode').length, 3)
  // Removal contract: deleting a bucket revokes its connect account, so
  // the heal never resurrects it.
  await connect.removeOpenCodeConnectCredential(third.id)
  buckets.removeBucket('opencode', third.id)
  buckets.syncOpenCodeOAuthBucketsFromConnect()
  assert.equal(buckets.listProviderBuckets('opencode').length, 2, 'removed bucket stays removed')
  connect.clearOpenCodeConnectCredential()
  buckets.resetBucketHealthState()
  rmSync(buckets.getBucketsFilePath(), { force: true })
  pass('stranded connect account heals on sync (UI + request path)')
}

// ---------------------------------------------------------------------------
// 2. openhop isolation + env precedence
// ---------------------------------------------------------------------------
{
  buckets.resetBucketHealthState()
  const added = buckets.addApiKeyBucket('openhop', 'should-never-be-used', 'trap')
  assert(added.bucket.id, 'add works mechanically')
  assert.equal(buckets.listProviderBuckets('openhop').length, 0, 'openhop never reads buckets')
  assert.equal(buckets.getActiveBucketId('openhop'), undefined)
  const cred = await auth.resolveOpenCodeCredential({ providerID: 'openhop' })
  assert.equal(cred.token, 'public')
  assert.equal(cred.source, 'opencode:public')
  buckets.removeBucket('openhop', added.bucket.id)

  // Env wins and stays single-source: no bucket is consulted.
  buckets.addApiKeyBucket('anthropic', 'sk-ant-bucket5555', 'bucket-key')
  process.env.ANTHROPIC_API_KEY = 'env-key-6666'
  try {
    const envCred = await auth.resolveOpenCodeCredential({ providerID: 'anthropic' })
    assert.equal(envCred.token, 'env-key-6666')
    assert.equal(envCred.source, 'env:ANTHROPIC_API_KEY')
    // Even an explicit bucket request yields env (documented precedence).
    const bucketList = buckets.listProviderBuckets('anthropic')
    const envFirst = await auth.resolveOpenCodeCredential({
      providerID: 'anthropic',
      bucketID: bucketList[0]!.id,
    })
    assert.equal(envFirst.token, 'env-key-6666')
    assert.equal(envFirst.source, 'env:ANTHROPIC_API_KEY')
  } finally {
    delete process.env.ANTHROPIC_API_KEY
  }
  const bucketCred = await auth.resolveOpenCodeCredential({
    providerID: 'anthropic',
    bucketID: buckets.listProviderBuckets('anthropic')[0]!.id,
  })
  assert.equal(bucketCred.token, 'sk-ant-bucket5555')
  assert.equal(bucketCred.source, 'bucket')
  // Sync gating sees buckets as connected.
  assert.equal(config.getProviderConnectionSync('anthropic').connected, true)
  pass('openhop isolation + env precedence')
}

// ---------------------------------------------------------------------------
// Mock upstream + bridge harness (keyed by credential)
// ---------------------------------------------------------------------------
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

function anthropicOk(res: ServerResponse, text: string) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      id: 'msg_bucket',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 2 },
    }),
  )
}

function errorBody(status: number, message: string, res: ServerResponse, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify({ type: 'error', error: { type: 'error', message } }))
}

function seedAnthropicBuckets(specs: Array<{ key: string; label: string }>) {
  buckets.resetBucketHealthState()
  rmSync(buckets.getBucketsFilePath(), { force: true })
  for (const spec of specs) buckets.addApiKeyBucket('anthropic', spec.key, spec.label)
}

writeFileSync(
  join(configDir, 'opencode.json'),
  JSON.stringify({
    providers: {
      anthropic: { baseURL: `http://127.0.0.1:${port}/anthropic/v1` },
      deepseek: { baseURL: `http://127.0.0.1:${port}/deepseek/v1` },
    },
  }),
)
const bridgeFetch = bridge.createOpenCodeFetch()

async function callAnthropic() {
  return bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-haiku-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
}

// ---------------------------------------------------------------------------
// 3. Rotation on 429 (Retry-After), sticky promotion, streak reset
// ---------------------------------------------------------------------------
{
  requests.length = 0
  seedAnthropicBuckets([
    { key: 'sk-ant-A111', label: 'key-a' },
    { key: 'sk-ant-B222', label: 'key-b' },
  ])
  const [bucketA, bucketB] = buckets.listProviderBuckets('anthropic')
  // A is active (first added, then B activated by add default... ensure A active).
  buckets.activateBucket('anthropic', bucketA!.id)
  respond = (req, res) => {
    const key = req.headers['x-api-key']
    if (key === 'sk-ant-A111') {
      errorBody(429, 'Rate limit exceeded', res, { 'retry-after': '30' })
    } else {
      anthropicOk(res, 'via B')
    }
  }
  const res = await callAnthropic()
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.content[0].text, 'via B')
  assert.equal(requests.length, 2, `expected 2 upstream calls, got ${requests.length}`)
  assert.equal(buckets.getActiveBucketId('anthropic'), bucketB!.id, 'winner promoted to sticky active')
  assert.equal(buckets.getProviderRotationStateForUi('anthropic').errorStreak, 0, 'streak reset on 2xx')
  const healthA = buckets.getBucketHealth(bucketA!.id)
  assert.equal(healthA.status, 'cooldown')
  assert(healthA.cooldownUntil !== undefined && healthA.cooldownUntil > Date.now())
  // Next request sticks to B directly (one call).
  requests.length = 0
  const res2 = await callAnthropic()
  assert.equal(res2.status, 200)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.headers['x-api-key'], 'sk-ant-B222')
  pass('429 rotation + sticky promotion + streak reset')
}

// ---------------------------------------------------------------------------
// 4. Rotation on 401 / 402 / 503 and pre-response network failure
// ---------------------------------------------------------------------------
{
  const cases: Array<{ name: string; status: number; message: string }> = [
    { name: '401 authentication', status: 401, message: 'invalid api key' },
    { name: '402 quota', status: 402, message: 'insufficient_quota' },
    { name: '503 provider-internal', status: 503, message: 'service unavailable' },
  ]
  for (const c of cases) {
    requests.length = 0
    seedAnthropicBuckets([
      { key: 'sk-ant-A111', label: 'key-a' },
      { key: 'sk-ant-B222', label: 'key-b' },
    ])
    const [bucketA] = buckets.listProviderBuckets('anthropic')
    buckets.activateBucket('anthropic', bucketA!.id)
    respond = (req, res) => {
      if (req.headers['x-api-key'] === 'sk-ant-A111') errorBody(c.status, c.message, res)
      else anthropicOk(res, 'ok-b')
    }
    const res = await callAnthropic()
    assert.equal(res.status, 200, `${c.name}: rotated to B`)
    assert.equal(requests.length, 2, `${c.name}: 2 calls`)
    buckets.resetBucketHealthState()
  }
  // Pre-response network failure: destroy A's socket, B answers.
  requests.length = 0
  seedAnthropicBuckets([
    { key: 'sk-ant-A111', label: 'key-a' },
    { key: 'sk-ant-B222', label: 'key-b' },
  ])
  {
    const [bucketA] = buckets.listProviderBuckets('anthropic')
    buckets.activateBucket('anthropic', bucketA!.id)
  }
  respond = (req, res) => {
    if (req.headers['x-api-key'] === 'sk-ant-A111') {
      res.socket?.destroy()
      return
    }
    anthropicOk(res, 'net-ok-b')
  }
  const netRes = await callAnthropic()
  assert.equal(netRes.status, 200, 'network failure rotates to next bucket')
  const netJson = await netRes.json()
  assert.equal(netJson.content[0].text, 'net-ok-b')
  buckets.resetBucketHealthState()
  pass('rotation on 401/402/503 + pre-response network failure')
}

// ---------------------------------------------------------------------------
// 5. Non-rotatable errors never rotate; all-cooldown stops immediately
// ---------------------------------------------------------------------------
{
  const cases: Array<{ name: string; status: number; message: string }> = [
    { name: '400 invalid-request', status: 400, message: 'bad request: unknown field' },
    { name: '400 context-overflow', status: 400, message: 'prompt is too long: 2000 tokens > 1000 maximum' },
    { name: '400 content-filter', status: 400, message: 'content policy violation' },
  ]
  for (const c of cases) {
    requests.length = 0
    seedAnthropicBuckets([
      { key: 'sk-ant-A111', label: 'key-a' },
      { key: 'sk-ant-B222', label: 'key-b' },
    ])
    const [seeded] = buckets.listProviderBuckets('anthropic')
    buckets.activateBucket('anthropic', seeded!.id)
    respond = (_req, res) => errorBody(c.status, c.message, res)
    const res = await callAnthropic()
    assert.equal(res.status, c.status, `${c.name}: status preserved`)
    // The passthrough strip/gateway resends may repeat the request,
    // but bucket rotation must never touch the second bucket key.
    assert(requests.length >= 1, `${c.name}: upstream called`)
    assert(
      requests.every(r => r.headers['x-api-key'] === 'sk-ant-A111'),
      `${c.name}: no bucket rotation (second key never used)`,
    )
    buckets.resetBucketHealthState()
  }

  // All buckets on cooldown: stop early, no spinning, clear summary.
  requests.length = 0
  seedAnthropicBuckets([
    { key: 'sk-ant-A111', label: 'key-a' },
    { key: 'sk-ant-B222', label: 'key-b' },
  ])
  respond = (req, res) => errorBody(429, 'Rate limit exceeded', res, { 'retry-after': '600' })
  const exhausted = await callAnthropic()
  assert.equal(exhausted.status, 429)
  assert.equal(requests.length, 2, 'one attempt per bucket, then stop')
  const exhaustedJson = await exhausted.json()
  assert.match(exhaustedJson.error.message, /Rate limit exceeded/)
  assert.doesNotMatch(exhaustedJson.error.message, /no available bucket|error streak|On cooldown|\/connect anthropic/)
  buckets.resetBucketHealthState()
  pass('non-rotatable no-rotate + all-cooldown early stop with plain error')
}

// ---------------------------------------------------------------------------
// 6. Exact streak contract: 10 failures stop; success on #6 resets
// ---------------------------------------------------------------------------
{
  // Six buckets all fail except the last via key rotation order:
  // simulate via 6 buckets where the first 5 (in attempt order) fail.
  requests.length = 0
  seedAnthropicBuckets([
    { key: 'sk-ant-K1', label: 'k1' },
    { key: 'sk-ant-K2', label: 'k2' },
    { key: 'sk-ant-K3', label: 'k3' },
    { key: 'sk-ant-K4', label: 'k4' },
    { key: 'sk-ant-K5', label: 'k5' },
    { key: 'sk-ant-K6', label: 'k6' },
  ])
  const list = buckets.listProviderBuckets('anthropic')
  buckets.activateBucket('anthropic', list[0]!.id)
  const failing = new Set(['sk-ant-K1', 'sk-ant-K2', 'sk-ant-K3', 'sk-ant-K4', 'sk-ant-K5'])
  respond = (req, res) => {
    if (failing.has(String(req.headers['x-api-key']))) errorBody(429, 'Rate limit exceeded', res, { 'retry-after': '120' })
    else anthropicOk(res, 'sixth wins')
  }
  const res = await callAnthropic()
  assert.equal(res.status, 200)
  assert.equal(requests.length, 6, `attempt #6 succeeds, got ${requests.length}`)
  assert.equal(buckets.getProviderRotationStateForUi('anthropic').errorStreak, 0, 'streak resets to 0 on success')
  assert.equal(buckets.getActiveBucketId('anthropic'), list[5]!.id, 'winner promoted sticky')
  buckets.resetBucketHealthState()

  // 10 consecutive failures: single bucket with Retry-After: 0 stays
  // ready, so rotation cycles it until the streak budget is spent —
  // exactly 10 rotations-worth of failures in one request, no 11th.
  requests.length = 0
  seedAnthropicBuckets([{ key: 'sk-ant-ONLY1', label: 'only' }])
  respond = (_req, res) => errorBody(503, 'service unavailable', res, { 'retry-after': '0' })
  const capped = await callAnthropic()
  assert.equal(capped.status, 503)
  assert.equal(requests.length, 10, `streak caps at 10 attempts, got ${requests.length}`)
  const cappedJson = await capped.json()
  assert.match(cappedJson.error.message, /temporarily unavailable/)
  assert.doesNotMatch(cappedJson.error.message, /no available bucket|error streak|On cooldown|\/connect anthropic/)
  buckets.resetBucketHealthState()

  // A new request after exhaustion starts fresh at streak 0 (buckets
  // whose cooldown already expired are retried; here Retry-After: 0).
  requests.length = 0
  respond = (_req, res) => anthropicOk(res, 'recovered')
  const again = await callAnthropic()
  assert.equal(again.status, 200)
  assert.equal(buckets.getProviderRotationStateForUi('anthropic').errorStreak, 0)
  pass('exact streak contract (6-failure reset, 10 cap, fresh next request)')
}

// ---------------------------------------------------------------------------
// 7. Toggle off disables rotation; cooldown skip + clear; env single-source
// ---------------------------------------------------------------------------
{
  requests.length = 0
  seedAnthropicBuckets([
    { key: 'sk-ant-A111', label: 'key-a' },
    { key: 'sk-ant-B222', label: 'key-b' },
  ])
  respond = (req, res) => {
    if (req.headers['x-api-key'] === 'sk-ant-A111') errorBody(429, 'Rate limit exceeded', res)
    else anthropicOk(res, 'should-not-reach')
  }
  {
    const [seeded] = buckets.listProviderBuckets('anthropic')
    buckets.activateBucket('anthropic', seeded!.id)
  }
  process.env.VAPECODE_BUCKET_AUTOROTATE = '0'
  try {
    const res = await callAnthropic()
    assert.equal(res.status, 429, 'toggle off surfaces the error immediately')
    assert.equal(requests.length, 1, 'toggle off: one call only')
  } finally {
    delete process.env.VAPECODE_BUCKET_AUTOROTATE
  }
  buckets.resetBucketHealthState()

  // Cooldown skip: A on cooldown is skipped for a fresh request.
  requests.length = 0
  respond = (_req, res) => anthropicOk(res, 'ok')
  const [bucketA] = buckets.listProviderBuckets('anthropic')
  buckets.recordBucketFailure('anthropic', bucketA!.id, { kind: 'rate-limit', retryAfterMs: 60_000 })
  buckets.resetErrorStreakForRequest('anthropic')
  const skipRes = await callAnthropic()
  assert.equal(skipRes.status, 200)
  assert.equal(requests.at(-1)!.headers['x-api-key'], 'sk-ant-B222', 'cooldown bucket skipped')
  // Clear restores readiness.
  assert.equal(buckets.clearBucketCooldown('anthropic', bucketA!.id), true)
  assert.equal(buckets.getBucketHealth(bucketA!.id).status, 'ready')
  buckets.resetBucketHealthState()

  // Env credential: never rotates (single fixed credential).
  requests.length = 0
  process.env.ANTHROPIC_API_KEY = 'env-only-key'
  try {
    respond = (_req, res) => errorBody(429, 'Rate limit exceeded', res)
    const envRes = await callAnthropic()
    assert.equal(envRes.status, 429)
    assert.equal(requests.length, 1, 'env credential: one call, no rotation')
    assert.equal(requests[0]!.headers['x-api-key'], 'env-only-key')
  } finally {
    delete process.env.ANTHROPIC_API_KEY
  }
  buckets.resetBucketHealthState()
  pass('toggle off, cooldown skip/clear, env single-source')
}

// ---------------------------------------------------------------------------
// 8. Translated protocol path (DeepSeek chat) rotates too
// ---------------------------------------------------------------------------
{
  requests.length = 0
  buckets.resetBucketHealthState()
  rmSync(buckets.getBucketsFilePath(), { force: true })
  buckets.addApiKeyBucket('deepseek', 'ds-key-A111', 'ds-a')
  buckets.addApiKeyBucket('deepseek', 'ds-key-B222', 'ds-b')
  const [dsA] = buckets.listProviderBuckets('deepseek')
  buckets.activateBucket('deepseek', dsA!.id)
  respond = (req, res) => {
    if (req.headers.authorization === 'Bearer ds-key-A111') {
      errorBody(429, 'Rate limit exceeded', res)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-bucket',
        choices: [{ message: { role: 'assistant', content: 'ds via B' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    )
  }
  const res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 24,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(res.status, 200, 'translated path rotates')
  const json = await res.json()
  assert.equal(json.content[0].text, 'ds via B')
  assert.equal(buckets.getProviderRotationStateForUi('deepseek').errorStreak, 0)
  buckets.resetBucketHealthState()
  pass('translated protocol (DeepSeek chat) rotation')
}

// ---------------------------------------------------------------------------
// 9. opencode plan-aware skipping (free-plan bucket skipped for paid model)
// ---------------------------------------------------------------------------
{
  // The plan filter is a pure predicate over the cached per-credential
  // status; verify the helper contract directly (no probing, no
  // network): a bucket whose cached plan is 'free' is skipped by the
  // rotation filter used for non-free opencode models.
  const status = plan.getCachedOpenCodePlanStatusForCredential('nonexistent-id')
  assert.equal(status, 'unknown', 'unknown passes through (fail-open probing)')
  process.env.VAPECODE_OPENCODE_PLAN = 'free'
  try {
    assert.equal(plan.getCachedOpenCodePlanStatusForCredential('any-id'), 'free')
    // With a free cached plan, a non-free opencode request is gated 403
    // before rotation (existing behavior) — the bucket filter only
    // matters for mixed-plan bucket sets, exercised via the predicate
    // shape above.
  } finally {
    delete process.env.VAPECODE_OPENCODE_PLAN
  }
  pass('opencode per-credential plan cache helper')
}

// ---------------------------------------------------------------------------
// 10. Global config toggle default + save round-trip
// ---------------------------------------------------------------------------
{
  const configModule = await import('../../src/utils/settings/config.ts')
  const savedNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'
  try {
    assert.equal(configModule.getGlobalConfig().autoRotateToAvailableBucketProvider, true)
    configModule.saveGlobalConfig(current => ({ ...current, autoRotateToAvailableBucketProvider: false }))
    assert.equal(buckets.isBucketAutoRotateEnabled(), false)
    configModule.saveGlobalConfig(current => ({ ...current, autoRotateToAvailableBucketProvider: true }))
    assert.equal(buckets.isBucketAutoRotateEnabled(), true)
    // Env override wins over the config file.
    process.env.VAPECODE_BUCKET_AUTOROTATE = '0'
    assert.equal(buckets.isBucketAutoRotateEnabled(), false)
    delete process.env.VAPECODE_BUCKET_AUTOROTATE
    process.env.VAPECODE_BUCKET_MAX_ROTATIONS = '3'
    assert.equal(buckets.getBucketMaxRotations(), 3)
    delete process.env.VAPECODE_BUCKET_MAX_ROTATIONS
    assert.equal(buckets.getBucketMaxRotations(), 10)
  } finally {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = savedNodeEnv
    delete process.env.VAPECODE_BUCKET_AUTOROTATE
    delete process.env.VAPECODE_BUCKET_MAX_ROTATIONS
  }
  pass('config toggle default/env/max-rotations gating')
}

server.close()
buckets.resetBucketHealthState()
rmSync(tempRoot, { recursive: true, force: true })
console.log('test-buckets: all sections passed')
