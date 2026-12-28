import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-connect-'))
const dataDir = join(tempRoot, 'data')
const configDir = join(tempRoot, 'config')
const planCachePath = join(dataDir, 'cache', 'opencode-plan.json')

process.env.OPENCODE_DATA_DIR = dataDir
process.env.OPENCODE_CONFIG_DIR = configDir
delete process.env.VAPECODE_MODELS_OFFLINE
delete process.env.VAPECODE_SKIP_MODELS_SYNC
delete process.env.VAPECODE_MODELS_URL
process.env.VAPECODE_MODELS_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/models-catalog.json',
)
delete process.env.OPENCODE_API_KEY
delete process.env.OPENCODE_CONSOLE_URL
delete process.env.XDG_DATA_HOME
delete process.env.XDG_CONFIG_HOME
delete process.env.VAPECODE_OPENCODE_PLAN
delete process.env.VAPECODE_OPENCODE_PLAN_TTL_MS
delete process.env.VAPECODE_OPENCODE_PLAN_TIMEOUT_MS
delete process.env.VAPECODE_SKIP_AUTH
delete process.env.VAPECODE_BUCKET_AUTOROTATE
delete process.env.VAPECODE_BUCKET_MAX_ROTATIONS

let pollCount = 0
let refreshCount = 0
let revokeCount = 0
let lastRefreshBody = ''
let lastRevokeBody = ''
const revokeBodies: string[] = []
let chatRequestCount = 0
let lastChatAuth: string | undefined
let configNonce = 0
let stallDeviceCode = false
let stallTokenPoll = false
let stallRefresh = false
let stallAccount = false
let paidPlan = false
let configBehavior: 'normal' | 'http500' | 'http404' | 'malformed' | 'stall' = 'normal'
let budgetsBehavior: '404' | '403' | 'empty' | 'nonEmpty' | 'stall' = '404'
let usageBehavior: '404' | '403' | 'ok' | 'stall' = '404'
let configRequestCount = 0
let budgetsRequestCount = 0
let usageRequestCount = 0
let lastConfigAuth: string | undefined
let lastConfigOrgId: string | undefined

function removePlanCacheFile(): void {
  rmSync(planCachePath, { force: true })
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} did not settle within ${ms}ms`))
    }, ms)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function rejectionOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('Expected promise to reject')
}

function writeConfigFile(value: unknown | undefined): void {
  const path = join(configDir, 'opencode.json')
  if (value === undefined) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(configDir, { recursive: true })
  configNonce += 1
  writeFileSync(
    path,
    `${JSON.stringify(value, null, 2)}\n// ${'x'.repeat(configNonce)}\n`,
  )
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const raw = await readBody(req)
  const contentType = String(req.headers['content-type'] ?? '')
  const url = req.url ?? ''

  if (req.method === 'POST' && url === '/auth/device/code') {
    if (stallDeviceCode) return
    const body = JSON.parse(raw || '{}')
    assert.equal(body.client_id, 'opencode-cli')
    assert.equal(body.supports_org_scope, true)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        device_code: 'device-123',
        user_code: 'ABCD-1234',
        verification_uri_complete: '/console/device?code=ABCD-1234',
        expires_in: 30,
        interval: 0.01,
      }),
    )
    return
  }

  if (req.method === 'POST' && url === '/auth/device/token') {
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(raw)
      if (params.get('grant_type') === 'refresh_token') {
        if (params.get('refresh_token') === 'refresh-invalid-grant') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        if (stallRefresh) return
        refreshCount += 1
        lastRefreshBody = raw
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: `access-refreshed-${refreshCount}`,
            refresh_token: `refresh-rotated-${refreshCount}`,
            expires_in: 3600,
            org_id: 'org-2',
          }),
        )
        return
      }
    }
    if (stallTokenPoll) return
    const body = JSON.parse(raw || '{}')
    if (body.device_code === 'device-account-stall') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          access_token: 'access-account-stall',
          refresh_token: 'refresh-account-stall',
          expires_in: 3600,
        }),
      )
      return
    }
    assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code')
    assert.equal(body.device_code, 'device-123')
    pollCount += 1
    if (pollCount === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'authorization_pending' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        access_token: 'access-initial',
        refresh_token: 'refresh-initial',
        expires_in: 3600,
        org_id: 'org-2',
      }),
    )
    return
  }

  if (req.method === 'POST' && url === '/auth/oauth/revoke') {
    revokeCount += 1
    lastRevokeBody = raw
    revokeBodies.push(raw)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
    return
  }

  if (req.method === 'POST' && url.endsWith('/chat/completions')) {
    chatRequestCount += 1
    lastChatAuth = req.headers.authorization
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'test-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
    return
  }

  if (req.method === 'GET' && url === '/api/v2/config') {
    configRequestCount += 1
    lastConfigAuth = req.headers.authorization
    lastConfigOrgId =
      typeof req.headers['x-org-id'] === 'string' ? req.headers['x-org-id'] : undefined
    if (configBehavior === 'stall') return
    if (configBehavior === 'http500') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'internal_error' }))
      return
    }
    if (configBehavior === 'http404') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    if (configBehavior === 'malformed') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{not valid json')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        providers: paidPlan ? { opencode: {}, 'opencode-go': {} } : { opencode: {} },
      }),
    )
    return
  }

  if (req.method === 'GET' && url === '/api/policies/current-budgets') {
    budgetsRequestCount += 1
    if (budgetsBehavior === 'stall') return
    if (budgetsBehavior === '403') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    if (budgetsBehavior === '404') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        budgetsBehavior === 'empty' ? { budgets: [] } : { budgets: [{ id: 'budget-1' }] },
      ),
    )
    return
  }

  if (req.method === 'GET' && url === '/zen/go/v1/usage') {
    usageRequestCount += 1
    if (usageBehavior === 'stall') return
    if (usageBehavior === '403') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    if (usageBehavior === '404') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ usage: { requests: 1 } }))
    return
  }

  if (req.method === 'GET' && url === '/api/user') {
    if (stallAccount) return
    assert.equal(req.headers.authorization, 'Bearer access-initial')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'user-1', email: 'dev@example.com' }))
    return
  }

  if (req.method === 'GET' && url === '/api/orgs') {
    if (stallAccount) return
    assert.equal(req.headers.authorization, 'Bearer access-initial')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify([
        { id: 'org-1', name: 'Alpha' },
        { id: 'org-2', name: 'Beta' },
      ]),
    )
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not_found' }))
})

try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`
  process.env.OPENCODE_CONSOLE_URL = baseUrl

  const connect = await import('../../src/services/provider/connect.ts')
  const auth = await import('../../src/services/provider/auth.ts')
  const plan = await import('../../src/services/provider/plan.ts')
  const modelOptions = await import('../../src/utils/model/modelOptions.ts')
  const catalog = await import('../../src/services/provider/catalogSync.ts')
  const config = await import('../../src/services/provider/config.ts')
  const bridge = await import('../../src/services/provider/bridge.ts')
  const bridgeFetch = bridge.createOpenCodeFetch()
  // Isolated bucket store: completeToken mirrors sign-ins into buckets,
  // and hasOpenCodePaidAccess reads them — a leftover bucket file from
  // another suite must not leak paid access into the disconnect checks.
  const buckets = await import('../../src/services/provider/buckets.ts')
  rmSync(buckets.getBucketsFilePath(), { force: true })
  buckets.resetBucketHealthState()

  await plan.getOpenCodePlanStatus().then(status => assert.equal(status, 'unknown'))
  assert.equal(existsSync(planCachePath), false)

  assert.equal(connect.getOpenCodeConnectStatus().connected, false)
  assert.equal(connect.hasOpenCodePaidAccess(), false)

  process.env.OPENCODE_MODEL = 'opencode/claude-haiku-4-5'
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  console.log('PASS paid configured default falls back to a free model before /connect')

  const catalogModels = catalog.getOpenCodeModels()
  const freeCount = Object.values(catalogModels).filter(model => model.free).length
  const beforeOptions = modelOptions.getModelOptions()
  const beforeOpenHopOptions = beforeOptions.filter(option =>
    typeof option.value === 'string' && option.value.startsWith('openhop/'),
  )
  const beforeOpenCodeOptions = beforeOptions.filter(option =>
    typeof option.value === 'string' && option.value.startsWith('opencode/'),
  )
  assert.equal(beforeOpenHopOptions.length, freeCount)
  assert(
    beforeOpenHopOptions.every(option => {
      const modelID = String(option.value).slice('openhop/'.length)
      return catalogModels[modelID]?.free === true
    }),
  )
  assert.equal(beforeOpenCodeOptions.length, 0)
  assert.match(beforeOptions[0].label, /free/i)
  console.log('PASS model picker hides opencode until /connect and exposes openhop free models')

  const session = await connect.startOpenCodeDeviceAuth('console')
  assert.equal(session.userCode, 'ABCD-1234')
  assert.equal(session.verificationUrl, `${baseUrl}/console/device?code=ABCD-1234`)
  assert.equal(session.deviceCode, 'device-123')
  assert.equal(session.intervalMs, 1000)
  console.log('PASS device authorization request')

  const credential = await connect.pollOpenCodeDeviceAuth(session)
  assert.equal(pollCount, 2)
  assert.equal(credential.access, 'access-initial')
  assert.equal(credential.refresh, 'refresh-initial')
  assert.equal(credential.email, 'dev@example.com')
  assert.equal(credential.orgID, 'org-2')
  assert.equal(credential.orgName, 'Beta')
  assert.equal(credential.target, 'console')
  assert(existsSync(connect.getOpenCodeConnectPath()))
  assert.equal(connect.getOpenCodeConnectStatus().connected, true)
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  assert.equal(config.hasOpenCodeConnectAccessSync(), true)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  // Paid status is not verified yet, so non-free models stay hidden.
  const freeOptionsAfterConnect = modelOptions.getModelOptions().filter(option => {
    if (typeof option.value !== 'string' || !option.value.startsWith('opencode/')) return false
    const modelID = option.value.slice('opencode/'.length)
    return catalogModels[modelID]?.free === false
  })
  assert.equal(freeOptionsAfterConnect.length, 0)
  console.log('PASS device polling, account lookup, and credential persistence')

  // Free plan verification: paid models remain hidden, free models remain visible,
  // and default selection still falls back to the free model.
  writeConfigFile({
    providers: {
      opencode: {
        models: { 'zero-paid': { cost: { input: 0, output: 0 } } },
      },
    },
  })
  const planConfigBefore = configRequestCount
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'free')
  assert.equal(configRequestCount, planConfigBefore + 1)
  assert.equal(lastConfigAuth, 'Bearer access-initial')
  assert.equal(lastConfigOrgId, 'org-2')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(config.hasOpenCodePaidPlanAccess(), false)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  const freePlanOptions = modelOptions.getModelOptions()
  const freePlanOpenCodeOptions = freePlanOptions.filter(option =>
    typeof option.value === 'string' && option.value.startsWith('opencode/'),
  )
  assert.equal(freePlanOpenCodeOptions.length, freeCount)
  assert(
    freePlanOpenCodeOptions.every(option => {
      const modelID = String(option.value).slice('opencode/'.length)
      return catalogModels[modelID]?.free === true
    }),
  )
  assert.equal(
    freePlanOptions.some(option => option.value === 'opencode/zero-paid'),
    false,
  )
  console.log('PASS free plan refresh keeps paid models hidden after /connect')

  // Paid plan verification unlocks paid and non-free $0 models and the configured
  // paid default.
  paidPlan = true
  const paidPlanConfigBefore = configRequestCount
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'paid')
  assert.equal(configRequestCount, paidPlanConfigBefore + 1)
  assert.equal(plan.hasOpenCodePaidPlanSync(), true)
  assert.equal(config.hasOpenCodePaidPlanAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'claude-haiku-4-5')
  const afterOptions = modelOptions.getModelOptions()
  const paidOption = afterOptions.find(option => {
    if (typeof option.value !== 'string' || !option.value.startsWith('opencode/')) return false
    const modelID = option.value.slice('opencode/'.length)
    return catalogModels[modelID]?.free === false
  })
  assert(paidOption, 'paid models should appear after /connect')
  const zeroCostOption = afterOptions.find(option => option.value === 'opencode/zero-paid')
  assert(zeroCostOption, 'non-free $0 models should appear with a verified paid plan')
  const paidPlanFreeOptions = afterOptions.filter(option => {
    if (typeof option.value !== 'string' || !option.value.startsWith('opencode/')) return false
    return catalogModels[option.value.slice('opencode/'.length)]?.free === true
  })
  assert.equal(paidPlanFreeOptions.length, freeCount)
  writeConfigFile(undefined)
  console.log('PASS model picker unlocks paid models after /connect')

  connect.writeOpenCodeConnectCredential({
    ...credential,
    access: 'access-expired',
    refresh: 'refresh-initial',
    expires: Date.now() - 1000,
  })
  const resolved = await auth.resolveOpenCodeCredential({ providerID: 'opencode' })
  assert.equal(resolved.source, 'vapecode:connect')
  assert.equal(resolved.token, 'access-refreshed-1')
  assert.equal(refreshCount, 1)
  assert(lastRefreshBody.includes('refresh_token=refresh-initial'))
  assert(lastRefreshBody.includes('client_id=opencode-cli'))
  const refreshed = connect.readOpenCodeConnectCredential()
  assert.equal(refreshed?.access, 'access-refreshed-1')
  assert.equal(refreshed?.refresh, 'refresh-rotated-1')
  assert.equal(refreshed?.orgID, 'org-2')
  assert(refreshed?.expires && refreshed.expires > Date.now())
  console.log('PASS expired /connect credential refreshes automatically')

  connect.writeOpenCodeConnectCredential({
    ...refreshed!,
    expires: Date.now() - 1000,
  })
  const [first, second] = await Promise.all([
    auth.resolveOpenCodeCredential({ providerID: 'opencode' }),
    auth.resolveOpenCodeCredential({ providerID: 'opencode' }),
  ])
  assert.equal(first.token, 'access-refreshed-2')
  assert.equal(second.token, 'access-refreshed-2')
  assert.equal(refreshCount, 2)
  console.log('PASS concurrent refreshes are deduplicated')

  await connect.revokeOpenCodeConnectCredential()
  assert.equal(revokeCount, 2)
  assert(lastRevokeBody.includes('token_type_hint=access_token'))
  assert.equal(lastRevokeBody.includes('access-refreshed-2'), true)
  assert.equal(connect.getOpenCodeConnectStatus().connected, false)
  assert(revokeBodies.some(body => body.includes('token_type_hint=refresh_token')))
  assert(revokeBodies.some(body => body.includes('refresh-rotated-2')))
  assert.equal(existsSync(connect.getOpenCodeConnectPath()), false)
  assert.equal(connect.getOpenCodeConnectStatus().connected, false)
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  console.log('PASS disconnect revokes and clears credentials')

  // Credentials whose `expires` is missing/non-positive are not treated as
  // never-expiring; without a refresh token they are cleared and rejected.
  connect.writeOpenCodeConnectCredential({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-zero-expiry',
    expires: 0,
    connectedAt: Date.now(),
  })
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  const zeroExpiryError = await rejectionOf(
    auth.resolveOpenCodeCredential({ providerID: 'opencode' }),
  )
  assert.match(zeroExpiryError.message, /\/connect/)
  assert.equal(existsSync(connect.getOpenCodeConnectPath()), false)
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  const openHopCred = await auth.resolveOpenCodeCredential({ providerID: 'openhop' })
  assert.equal(openHopCred.source, 'opencode:public')
  assert.equal(openHopCred.token, 'public')
  console.log('PASS expires<=0 without refresh is treated as expired and cleared')

  // A dead refresh token (invalid_grant) clears credentials from disk and
  // stops reporting paid access instead of retrying forever.
  connect.writeOpenCodeConnectCredential({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-dead',
    refresh: 'refresh-invalid-grant',
    expires: Date.now() - 1000,
    connectedAt: Date.now(),
  })
  const invalidGrantError = await rejectionOf(
    auth.resolveOpenCodeCredential({ providerID: 'opencode' }),
  )
  assert.match(invalidGrantError.message, /Run \/connect/)
  assert.equal(existsSync(connect.getOpenCodeConnectPath()), false)
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  console.log('PASS invalid_grant clears dead credentials')

  // HTTPS is required for non-loopback console servers; cleartext HTTP is
  // allowed only for loopback hosts.
  process.env.OPENCODE_CONSOLE_URL = 'http://console.example.test'
  await assert.rejects(
    () => connect.startOpenCodeDeviceAuth('console'),
    /HTTPS/,
  )
  process.env.OPENCODE_CONSOLE_URL = 'http://localhost:1'
  await assert.rejects(
    () => connect.startOpenCodeDeviceAuth('console', { timeoutMs: 50 }),
    error => error?.name !== 'OpenCodeAuthError',
  )
  process.env.OPENCODE_CONSOLE_URL = baseUrl
  console.log('PASS console server URL validation requires HTTPS except loopback')

  const paidModelOptionPresent = () =>
    modelOptions.getModelOptions().some(option => {
      if (typeof option.value !== 'string' || !option.value.startsWith('opencode/')) {
        return false
      }
      return catalogModels[option.value.slice('opencode/'.length)]?.free === false
    })

  // Paid access must recognize provider-specific env vars. Picker visibility
  // stays gated on /connect (vapecode-auth.json) regardless of other credential
  // sources.
  process.env.CUSTOM_OPENCODE_KEY = 'custom-env-key'
  writeConfigFile({ providers: { opencode: { env: ['CUSTOM_OPENCODE_KEY'] } } })
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  assert.equal(paidModelOptionPresent(), false)
  delete process.env.CUSTOM_OPENCODE_KEY
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  assert.equal(paidModelOptionPresent(), false)
  console.log('PASS paid access recognizes provider env vars')

  // Paid access must recognize configured provider keys (including settings.api_key).
  writeConfigFile({ providers: { opencode: { settings: { api_key: 'config-key' } } } })
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  assert.equal(paidModelOptionPresent(), false)
  writeConfigFile(undefined)
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  console.log('PASS paid access recognizes configured provider keys')

  // Paid access must recognize active opencode.db credentials.
  const dbPath = join(dataDir, 'opencode.db')
  mkdirSync(dataDir, { recursive: true })
  {
    const { DatabaseSync } = await import('../../src/utils/sqlite.ts')
    const db = new DatabaseSync(dbPath)
    db.exec(
      'CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)',
    )
    db.prepare('DELETE FROM credential').run()
    const now = Date.now()
    db.prepare(
      'INSERT INTO credential (id, integration_id, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'cred-1',
      'opencode',
      JSON.stringify({ type: 'key', key: 'db-key' }),
      1,
      now,
      now,
    )
    db.close()
  }
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  // opencode.db credentials do not count as /connect for the picker.
  assert.equal(paidModelOptionPresent(), false)
  const dbResolved = await auth.resolveOpenCodeCredential({ providerID: 'opencode' })
  assert.equal(dbResolved.source, 'opencode.db:key')
  assert.equal(dbResolved.token, 'db-key')
  rmSync(dbPath, { force: true })
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  console.log('PASS paid access recognizes opencode.db credentials')

  // Paid access must recognize legacy auth.json and pass through the bridge;
  // the public opencode fallback must still not unlock paid models.
  const authJsonPath = join(dataDir, 'auth.json')
  writeFileSync(authJsonPath, JSON.stringify({ opencode: { type: 'api', key: 'legacy-key' } }))
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  const legacyResolved = await auth.resolveOpenCodeCredential({ providerID: 'opencode' })
  assert.equal(legacyResolved.source, 'auth.json:key')
  assert.equal(legacyResolved.token, 'legacy-key')
  process.env.OPENCODE_BASE_URL = baseUrl
  const paidBody = {
    model: 'opencode/deepseek-v4.1-flash',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  }
  let bridgeResponse = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(paidBody),
  })
  assert.equal(bridgeResponse.status, 200)
  assert.equal(lastChatAuth, 'Bearer legacy-key')
  rmSync(authJsonPath, { force: true })
  process.env.OPENCODE_BASE_URL = 'https://opencode.ai/inference'
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  const chatRequestsBeforeRejected = chatRequestCount
  bridgeResponse = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(paidBody),
  })
  assert.equal(bridgeResponse.status, 401)
  const rejectedPaid = await bridgeResponse.json()
  assert.match(rejectedPaid.error.message, /sign-in|connect/i)
  assert.equal(chatRequestCount, chatRequestsBeforeRejected)
  console.log('PASS bridge paid gate honors legacy auth and rejects public fallback')

  // Request-time plan gating: a connected credential with a cached free plan
  // rejects non-free models with a paid-plan hint without hitting upstream.
  paidPlan = false
  connect.writeOpenCodeConnectCredential({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-bridge',
    expires: Date.now() + 3600_000,
    connectedAt: Date.now(),
  })
  process.env.OPENCODE_BASE_URL = baseUrl
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'free')
  const chatRequestsBeforePlanGate = chatRequestCount
  bridgeResponse = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(paidBody),
  })
  assert.equal(bridgeResponse.status, 403)
  const rejectedFreePlan = await bridgeResponse.json()
  assert.match(rejectedFreePlan.error.message, /paid plan/i)
  assert.equal(chatRequestCount, chatRequestsBeforePlanGate)
  process.env.OPENCODE_BASE_URL = 'https://opencode.ai/inference'
  await connect.revokeOpenCodeConnectCredential()
  assert.equal(existsSync(planCachePath), false)
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  console.log('PASS bridge plan gate rejects non-free models on a verified free plan')

  // Configured custom providers are available according to their own
  // credentials or local endpoints, not only OpenCode account state.
  writeConfigFile({
    providers: {
      localprov: {
        options: { baseURL: `${baseUrl}/local/v1` },
        models: { lm: { cost: { input: 1, output: 1 } } },
      },
      keyed: {
        env: ['KEYED_API_KEY'],
        options: { baseURL: 'https://keyed.example.test/v1' },
        models: { km: { cost: { input: 1, output: 1 } } },
      },
    },
  })
  let providerOptions = modelOptions.getModelOptions()
  assert.equal(providerOptions.some(option => option.value === 'localprov/lm'), true)
  assert.equal(providerOptions.some(option => option.value === 'keyed/km'), false)
  bridgeResponse = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'localprov/lm',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }),
  })
  assert.equal(bridgeResponse.status, 200)
  assert.equal(lastChatAuth, undefined)
  process.env.KEYED_API_KEY = 'keyed-secret'
  providerOptions = modelOptions.getModelOptions()
  assert.equal(providerOptions.some(option => option.value === 'keyed/km'), true)
  const keyedProvider = config.loadOpenCodeConfig().providers.keyed
  const keyedResolved = await auth.resolveOpenCodeCredential({
    providerID: 'keyed',
    provider: keyedProvider,
    baseURL: 'https://keyed.example.test/v1',
  })
  assert.equal(keyedResolved.source, 'env:KEYED_API_KEY')
  assert.equal(keyedResolved.token, 'keyed-secret')
  delete process.env.KEYED_API_KEY
  writeConfigFile(undefined)
  console.log('PASS custom provider visibility and bridge access follow provider credentials/local URLs')

  // Custom provider model costs use OpenCode's { input, output } schema (or an
  // array of tiers), with a legacy nested text-cost fallback.
  writeConfigFile({
    providers: {
      costprov: {
        options: { baseURL: 'https://cost.example.test/v1' },
        models: {
          'free-obj': { cost: { input: 0, output: 0 } },
          'free-arr': {
            cost: [
              { input: 0, output: 0 },
              { input: 0, output: 0 },
            ],
          },
          mixed: {
            cost: [
              { input: 0, output: 0 },
              { input: 1, output: 0 },
            ],
          },
          partial: {
            cost: [
              { input: 0, output: 0 },
              { input: 0 },
            ],
          },
          paid: { cost: { input: 1, output: 2 } },
          'legacy-free': {
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
        },
      },
    },
  })
  assert.equal(config.resolveOpenCodeModel('costprov/free-obj').free, true)
  assert.equal(config.resolveOpenCodeModel('costprov/free-arr').free, true)
  assert.equal(config.resolveOpenCodeModel('costprov/legacy-free').free, true)
  assert.equal(config.resolveOpenCodeModel('costprov/mixed').free, false)
  assert.equal(config.resolveOpenCodeModel('costprov/partial').free, false)
  assert.equal(config.resolveOpenCodeModel('costprov/paid').free, false)
  const costOptions = modelOptions.getModelOptions()
  assert.equal(costOptions.some(option => option.value === 'costprov/free-obj'), true)
  assert.equal(costOptions.some(option => option.value === 'costprov/free-arr'), true)
  assert.equal(costOptions.some(option => option.value === 'costprov/mixed'), false)
  assert.equal(costOptions.some(option => option.value === 'costprov/paid'), false)
  writeConfigFile(undefined)
  console.log('PASS custom zero-cost model detection and picker visibility')

  // IPv6 loopback URLs are local endpoints even though URL.hostname keeps brackets.
  const ipv6Resolved = await auth.resolveOpenCodeCredential({
    providerID: 'ipv6local',
    baseURL: 'http://[::1]:11434/v1',
  })
  assert.equal(ipv6Resolved.source, 'local')
  assert.equal(ipv6Resolved.token, undefined)
  assert.equal(
    config.hasOpenCodeModelAccessSync({
      providerID: 'ipv6local',
      baseURL: 'http://[::1]:11434/v1',
    }),
    true,
  )
  writeConfigFile({
    providers: {
      ipv6local: {
        options: { baseURL: 'http://[::1]:11434/v1' },
        models: { lm: { cost: { input: 1, output: 1 } } },
      },
    },
  })
  assert.equal(
    modelOptions.getModelOptions().some(option => option.value === 'ipv6local/lm'),
    true,
  )
  process.env.OPENCODE_BASE_URL = 'http://[::1]:11434/v1'
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  process.env.OPENCODE_BASE_URL = 'https://opencode.ai/inference'
  writeConfigFile(undefined)
  console.log('PASS IPv6 local URL detection')

  process.env.OPENCODE_BASE_URL = 'https://opencode.ai/inference'

  stallDeviceCode = true
  const startTimeout = await withDeadline(
    rejectionOf(connect.startOpenCodeDeviceAuth('console', { timeoutMs: 100 })),
    3000,
    'device auth start timeout',
  )
  assert.equal(startTimeout?.name, 'TimeoutError')
  stallDeviceCode = false
  console.log('PASS device authorization request times out against a stalled server')

  stallDeviceCode = true
  const startAbort = new AbortController()
  setTimeout(() => startAbort.abort(), 50)
  const startAbortError = await withDeadline(
    rejectionOf(
      connect.startOpenCodeDeviceAuth('console', {
        signal: startAbort.signal,
        timeoutMs: 5000,
      }),
    ),
    3000,
    'device auth start abort',
  )
  assert.equal(startAbortError?.name, 'AbortError')
  stallDeviceCode = false
  console.log('PASS device authorization request honors caller abort')

  const pollSession: connect.OpenCodeDeviceSession = {
    target: 'console',
    server: baseUrl,
    deviceCode: 'device-stalled',
    userCode: 'STALL-1',
    verificationUrl: `${baseUrl}/console/device?code=STALL-1`,
    intervalMs: 1,
    expiresAt: Date.now() + 60_000,
  }
  stallTokenPoll = true
  const pollAbort = new AbortController()
  setTimeout(() => pollAbort.abort(), 50)
  const pollAbortError = await withDeadline(
    rejectionOf(
      connect.pollOpenCodeDeviceAuth(pollSession, {
        signal: pollAbort.signal,
        timeoutMs: 5000,
      }),
    ),
    3000,
    'device poll abort',
  )
  assert.equal(pollAbortError?.name, 'AbortError')
  const pollTimeoutError = await withDeadline(
    rejectionOf(connect.pollOpenCodeDeviceAuth(pollSession, { timeoutMs: 100 })),
    3000,
    'device poll timeout',
  )
  assert.equal(pollTimeoutError?.name, 'TimeoutError')
  stallTokenPoll = false
  console.log('PASS device polling honors timeout and caller abort')

  stallRefresh = true
  const refreshCredential: connect.OpenCodeConnectCredential = {
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-timeout-test',
    refresh: 'refresh-timeout-test',
    expires: Date.now() - 1000,
    connectedAt: Date.now(),
  }
  const refreshTimeoutError = await withDeadline(
    rejectionOf(
      connect.refreshOpenCodeConnectCredential(refreshCredential, { timeoutMs: 100 }),
    ),
    3000,
    'connect refresh timeout',
  )
  assert.equal(refreshTimeoutError?.name, 'TimeoutError')
  stallRefresh = false
  assert.equal(existsSync(connect.getOpenCodeConnectPath()), false)
  console.log('PASS connect credential refresh times out against a stalled server')

  stallAccount = true
  const accountCredential = await withDeadline(
    connect.pollOpenCodeDeviceAuth(
      { ...pollSession, deviceCode: 'device-account-stall' },
      { timeoutMs: 100 },
    ),
    3000,
    'account lookup timeout',
  )
  assert.equal(accountCredential.access, 'access-account-stall')
  assert.equal(accountCredential.email, undefined)
  assert.equal(accountCredential.orgID, undefined)
  assert.equal(accountCredential.orgName, undefined)
  connect.clearOpenCodeConnectCredential()
  stallAccount = false
  console.log('PASS account lookup timeouts do not block credential persistence')

  stallAccount = true
  const accountAbort = new AbortController()
  setTimeout(() => accountAbort.abort(), 50)
  const accountAbortError = await withDeadline(
    rejectionOf(
      connect.pollOpenCodeDeviceAuth(
        { ...pollSession, deviceCode: 'device-account-stall' },
        { signal: accountAbort.signal, timeoutMs: 5000 },
      ),
    ),
    3000,
    'account lookup abort',
  )
  assert.equal(accountAbortError?.name, 'AbortError')
  assert.equal(existsSync(connect.getOpenCodeConnectPath()), false)
  stallAccount = false
  console.log('PASS account lookup honors caller abort without persisting credentials')

  // -------------------------------------------------------------------------
  // Paid-plan verification: cache, fail-closed probing, env overrides, and
  // sign-in gating.
  // -------------------------------------------------------------------------
  removePlanCacheFile()
  plan.clearOpenCodePlanCache()
  configBehavior = 'normal'
  budgetsBehavior = '404'
  usageBehavior = '404'
  paidPlan = false
  delete process.env.VAPECODE_OPENCODE_PLAN
  delete process.env.VAPECODE_OPENCODE_PLAN_TTL_MS
  delete process.env.VAPECODE_OPENCODE_PLAN_TIMEOUT_MS
  delete process.env.VAPECODE_SKIP_AUTH
  connect.clearOpenCodeConnectCredential()

  assert.equal(existsSync(planCachePath), false)
  assert.equal(await plan.getOpenCodePlanStatus(), 'unknown')
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(config.hasOpenCodePaidPlanAccess(), false)
  assert.equal(plan.isOpenCodeAuthBypassed(), false)
  assert.equal(plan.needsOpenCodeSignInSync(), true)
  assert.equal(await plan.needsOpenCodeSignIn(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  console.log('PASS plan status is unknown and sign-in is required without a credential')

  // Env overrides apply even without a credential for the sync plan getter,
  // but picker/default access still requires /connect credentials.
  process.env.VAPECODE_OPENCODE_PLAN = 'paid'
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'paid')
  assert.equal(plan.hasOpenCodePaidPlanSync(), true)
  assert.equal(config.hasOpenCodePaidPlanAccess(), false)
  process.env.VAPECODE_OPENCODE_PLAN = 'free'
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'free')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  delete process.env.VAPECODE_OPENCODE_PLAN
  console.log('PASS plan env override applies without a credential')

  const writePlanCredential = (
    overrides: Partial<connect.OpenCodeConnectCredential> = {},
  ): void => {
    connect.writeOpenCodeConnectCredential({
      version: 1,
      providerID: 'opencode',
      target: 'console',
      server: baseUrl,
      access: 'access-plan',
      refresh: 'refresh-plan',
      expires: Date.now() + 3600_000,
      connectedAt: Date.now(),
      ...overrides,
    })
  }

  writePlanCredential()
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(plan.needsOpenCodeSignInSync(), false)
  assert.equal(await plan.needsOpenCodeSignIn(), false)
  assert.equal(existsSync(planCachePath), false)
  console.log('PASS valid connect credential clears the sign-in requirement')

  // Cache hit, TTL expiry, and force refresh.
  removePlanCacheFile()
  paidPlan = false
  const cacheRequestsBefore = configRequestCount
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'free')
  assert.equal(configRequestCount, cacheRequestsBefore + 1)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'free')
  assert.equal(await plan.getOpenCodePlanStatus(), 'free')
  assert.equal(configRequestCount, cacheRequestsBefore + 1)
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'free')
  assert.equal(configRequestCount, cacheRequestsBefore + 2)
  // TTL window must comfortably exceed the probe-to-read gap on slow
  // hosts: 20ms raced the very next assertion. 250ms still proves expiry
  // after the sleep below without timing luck.
  process.env.VAPECODE_OPENCODE_PLAN_TTL_MS = '250'
  removePlanCacheFile()
  paidPlan = true
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'paid')
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'paid')
  const beforeExpiryRequests = configRequestCount
  await new Promise(resolve => setTimeout(resolve, 300))
  paidPlan = false
  assert.equal(await plan.getOpenCodePlanStatus(), 'free')
  assert.equal(configRequestCount, beforeExpiryRequests + 1)
  delete process.env.VAPECODE_OPENCODE_PLAN_TTL_MS
  console.log('PASS plan cache hits, TTL expiry, and force refresh')

  // Concurrent probes for the same credential share one request.
  removePlanCacheFile()
  paidPlan = true
  configBehavior = 'normal'
  const concurrentBefore = configRequestCount
  const [concurrentA, concurrentB] = await Promise.all([
    plan.getOpenCodePlanStatus({ force: true }),
    plan.getOpenCodePlanStatus({ force: true }),
  ])
  assert.equal(concurrentA, 'paid')
  assert.equal(concurrentB, 'paid')
  assert.equal(configRequestCount, concurrentBefore + 1)
  console.log('PASS concurrent plan probes are deduplicated')

  // Caller abort signals cancel in-flight probes and fail closed.
  removePlanCacheFile()
  configBehavior = 'stall'
  budgetsBehavior = 'stall'
  usageBehavior = 'stall'
  const planAbort = new AbortController()
  setTimeout(() => planAbort.abort(), 50)
  const abortedPlanResult = await withDeadline(
    plan.getOpenCodePlanStatus({ force: true, signal: planAbort.signal }),
    2000,
    'plan probe abort',
  )
  assert.equal(abortedPlanResult, 'unknown')
  configBehavior = 'normal'
  budgetsBehavior = '404'
  usageBehavior = '404'
  console.log('PASS plan probe honors caller abort')

  // Fail-closed: HTTP 500, malformed JSON, and timeouts yield unknown and hide
  // paid models.
  removePlanCacheFile()
  configBehavior = 'http500'
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'unknown')
  assert.equal(existsSync(planCachePath), false)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(config.hasOpenCodePaidPlanAccess(), false)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  assert.equal(paidModelOptionPresent(), false)
  configBehavior = 'normal'
  console.log('PASS plan probe fails closed on HTTP 500')

  removePlanCacheFile()
  configBehavior = 'malformed'
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'unknown')
  assert.equal(existsSync(planCachePath), false)
  configBehavior = 'normal'
  console.log('PASS plan probe fails closed on malformed config JSON')

  removePlanCacheFile()
  process.env.VAPECODE_OPENCODE_PLAN_TIMEOUT_MS = '50'
  configBehavior = 'stall'
  budgetsBehavior = 'stall'
  usageBehavior = 'stall'
  const timeoutStarted = Date.now()
  const timeoutResult = await withDeadline(
    plan.getOpenCodePlanStatus({ force: true }),
    2000,
    'plan probe timeout',
  )
  assert.equal(timeoutResult, 'unknown')
  assert(Date.now() - timeoutStarted < 2000)
  delete process.env.VAPECODE_OPENCODE_PLAN_TIMEOUT_MS
  configBehavior = 'normal'
  budgetsBehavior = '404'
  usageBehavior = '404'
  assert.equal(existsSync(planCachePath), false)
  console.log('PASS plan probe times out as unknown')

  // Fallback to /api/policies/current-budgets: 403 -> free, non-empty budgets
  // -> paid, empty budgets -> free.
  removePlanCacheFile()
  configBehavior = 'http500'
  budgetsBehavior = '403'
  const budgetsBefore = budgetsRequestCount
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'free')
  assert.equal(budgetsRequestCount, budgetsBefore + 1)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'free')
  configBehavior = 'http404'
  budgetsBehavior = 'nonEmpty'
  removePlanCacheFile()
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'paid')
  assert.equal(plan.hasOpenCodePaidPlanSync(), true)
  configBehavior = 'http500'
  budgetsBehavior = 'empty'
  removePlanCacheFile()
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'free')
  budgetsBehavior = '404'
  configBehavior = 'normal'
  console.log('PASS plan probe falls back to /api/policies/current-budgets')

  // Fallback to /zen/go/v1/usage: 403 -> free, object -> paid.
  removePlanCacheFile()
  configBehavior = 'http500'
  budgetsBehavior = '404'
  usageBehavior = 'ok'
  const usageBefore = usageRequestCount
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'paid')
  assert.equal(usageRequestCount, usageBefore + 1)
  removePlanCacheFile()
  usageBehavior = '403'
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'free')
  usageBehavior = '404'
  configBehavior = 'normal'
  console.log('PASS plan probe falls back to /zen/go/v1/usage')

  // Env override values override both server results and cache writes.
  writePlanCredential()
  removePlanCacheFile()
  paidPlan = false
  const paidOverrideRequests = configRequestCount
  for (const value of ['paid', '1', 'true', 'yes', 'PAID', ' Yes ']) {
    process.env.VAPECODE_OPENCODE_PLAN = value
    assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'paid')
    assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'paid')
    assert.equal(plan.hasOpenCodePaidPlanSync(), true)
  }
  assert.equal(configRequestCount, paidOverrideRequests)
  assert.equal(config.hasOpenCodePaidPlanAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'claude-haiku-4-5')
  assert.equal(paidModelOptionPresent(), true)

  paidPlan = true
  const freeOverrideRequests = configRequestCount
  for (const value of ['free', '0', 'false', 'no', 'FREE', ' No ']) {
    process.env.VAPECODE_OPENCODE_PLAN = value
    assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'free')
    assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'free')
    assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  }
  assert.equal(configRequestCount, freeOverrideRequests)
  assert.equal(config.hasOpenCodePaidPlanAccess(), false)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  assert.equal(paidModelOptionPresent(), false)

  // Unrecognized override values fall through to probing.
  removePlanCacheFile()
  paidPlan = true
  process.env.VAPECODE_OPENCODE_PLAN = 'maybe'
  const invalidOverrideRequests = configRequestCount
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'paid')
  assert.equal(configRequestCount, invalidOverrideRequests + 1)
  delete process.env.VAPECODE_OPENCODE_PLAN
  console.log('PASS VAPECODE_OPENCODE_PLAN overrides the probe result')

  // Expired credentials are refreshed before probing and the probe uses the
  // refreshed access token.
  removePlanCacheFile()
  paidPlan = true
  const refreshBeforeProbe = refreshCount
  writePlanCredential({ access: 'access-old-plan', expires: Date.now() - 1000 })
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'paid')
  assert.equal(refreshCount, refreshBeforeProbe + 1)
  assert.equal(
    connect.readOpenCodeConnectCredential()?.access,
    `access-refreshed-${refreshCount}`,
  )
  assert.equal(lastConfigAuth, `Bearer access-refreshed-${refreshCount}`)
  assert.equal(plan.hasOpenCodePaidPlanSync(), true)
  console.log('PASS expired credential refreshes before plan probing')

  // Expired credentials that cannot be refreshed fail closed.
  removePlanCacheFile()
  writePlanCredential({
    access: 'access-unrefreshable',
    refresh: undefined,
    expires: Date.now() - 1000,
  })
  assert.equal(await plan.getOpenCodePlanStatus({ force: true }), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(existsSync(planCachePath), false)
  console.log('PASS expired unrefreshable credential fails closed during probing')

  // Revoke/disconnect and writing a new credential clear the plan cache and
  // re-evaluate paid gating.
  writePlanCredential()
  removePlanCacheFile()
  paidPlan = true
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'paid')
  assert.equal(existsSync(planCachePath), true)
  assert.equal(plan.hasOpenCodePaidPlanSync(), true)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'paid')
  await connect.revokeOpenCodeConnectCredential()
  assert.equal(existsSync(planCachePath), false)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(config.hasOpenCodePaidPlanAccess(), false)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  assert.equal(paidModelOptionPresent(), false)
  console.log('PASS revoke/disconnect clears the plan cache and paid gating')

  writePlanCredential()
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'paid')
  assert.equal(existsSync(planCachePath), true)
  writePlanCredential({ access: 'access-plan-2' })
  assert.equal(existsSync(planCachePath), false)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  console.log('PASS writing a new credential invalidates the plan cache')

  // Cache entries are bound to the credential's access hash and org ID.
  writePlanCredential({ access: 'access-bound-a', orgID: 'org-2' })
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'paid')
  const connectPath = connect.getOpenCodeConnectPath()
  const storedCredential = JSON.parse(readFileSync(connectPath, 'utf8'))
  // v2 store shape: mutate the active entry in place.
  const activeEntry = storedCredential.credentials.find((e: any) => e.id === storedCredential.activeId)
  activeEntry.access = 'access-bound-b'
  writeFileSync(connectPath, JSON.stringify(storedCredential, null, 2))
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  assert.equal(await plan.getOpenCodePlanStatus(), 'paid')
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'paid')
  activeEntry.orgID = 'org-3'
  writeFileSync(connectPath, JSON.stringify(storedCredential, null, 2))
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown')
  assert.equal(plan.hasOpenCodePaidPlanSync(), false)
  console.log('PASS plan cache entries are bound to credential identity')

  // Sign-in requirement checks.
  writePlanCredential({ access: 'access-needs-expired', expires: Date.now() - 1000 })
  const refreshBeforeNeeds = refreshCount
  assert.equal(plan.needsOpenCodeSignInSync(), true)
  assert.equal(await plan.needsOpenCodeSignIn(), false)
  assert.equal(refreshCount, refreshBeforeNeeds + 1)
  assert.equal(plan.needsOpenCodeSignInSync(), false)
  console.log('PASS needsOpenCodeSignIn refreshes an expired refreshable credential')

  writePlanCredential({
    access: 'access-needs-unrefreshable',
    refresh: undefined,
    expires: Date.now() - 1000,
  })
  assert.equal(plan.needsOpenCodeSignInSync(), true)
  assert.equal(await plan.needsOpenCodeSignIn(), true)
  console.log('PASS needsOpenCodeSignIn reports expired unrefreshable credentials')

  writePlanCredential({
    access: 'access-needs-dead',
    refresh: 'refresh-invalid-grant',
    expires: Date.now() - 1000,
  })
  assert.equal(await plan.needsOpenCodeSignIn(), true)
  // The dead account entry is removed by the refresh failure; any other
  // stored accounts survive (multi-account store).
  assert.equal(
    connect.listOpenCodeConnectAccounts().some((a: any) => a.label === 'access-needs-dead' || a.email === 'dead@example.com'),
    false,
  )
  console.log('PASS needsOpenCodeSignIn reports dead refresh tokens')

  connect.clearOpenCodeConnectCredential()
  for (const value of ['1', 'true', 'yes', 'YES']) {
    process.env.VAPECODE_SKIP_AUTH = value
    assert.equal(plan.isOpenCodeAuthBypassed(), true)
    assert.equal(plan.needsOpenCodeSignInSync(), false)
    assert.equal(await plan.needsOpenCodeSignIn(), false)
  }
  delete process.env.VAPECODE_SKIP_AUTH
  assert.equal(plan.isOpenCodeAuthBypassed(), false)
  console.log('PASS VAPECODE_SKIP_AUTH bypasses the sign-in requirement')

  // Clean up plan state so nothing leaks into later assertions.
  await connect.revokeOpenCodeConnectCredential()
  removePlanCacheFile()
  assert.equal(existsSync(planCachePath), false)
  paidPlan = false
  configBehavior = 'normal'
  budgetsBehavior = '404'
  usageBehavior = '404'
  delete process.env.VAPECODE_OPENCODE_PLAN
  delete process.env.VAPECODE_OPENCODE_PLAN_TTL_MS
  delete process.env.VAPECODE_OPENCODE_PLAN_TIMEOUT_MS
  delete process.env.VAPECODE_SKIP_AUTH

  // --- Multi-account store v2 ---------------------------------------------
  // Clean slate, then a hand-written v1 file: reads must not rewrite it,
  // and the first mutation migrates it to v2 without losing the session.
  connect.clearOpenCodeConnectCredential()
  const v1Path = connect.getOpenCodeConnectPath()
  const v1Payload = {
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-v1',
    refresh: 'refresh-v1',
    expires: Date.now() + 3600_000,
    email: 'first@example.com',
    connectedAt: Date.now(),
  }
  writeFileSync(v1Path, JSON.stringify(v1Payload, null, 2))
  const v1RawBefore = readFileSync(v1Path, 'utf8')
  assert.equal(connect.readOpenCodeConnectCredential()?.access, 'access-v1')
  assert.equal(readFileSync(v1Path, 'utf8'), v1RawBefore, 'reads never rewrite a v1 file')
  assert.equal(config.hasOpenCodeConnectAccessSync(), true)

  const secondAccount = connect.createOpenCodeConnectCredential({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-second',
    refresh: 'refresh-second',
    expires: Date.now() + 3600_000,
    email: 'second@example.com',
    connectedAt: Date.now() + 1000,
  })
  const migrated = JSON.parse(readFileSync(v1Path, 'utf8'))
  assert.equal(migrated.version, 2)
  assert.equal(migrated.credentials.length, 2)
  assert.equal(migrated.activeId, secondAccount.id)
  assert.equal(connect.readOpenCodeConnectCredential()?.access, 'access-second')
  console.log('PASS v1 file migrates lazily on first mutation without losing the session')


  // Switch back to the migrated first account; rename it.
  const firstAccount = connect.listOpenCodeConnectAccounts().find((a: any) => a.email === 'first@example.com')!
  assert.ok(firstAccount)
  assert.equal(connect.activateOpenCodeConnectCredential(firstAccount.id), true)
  assert.equal(connect.readOpenCodeConnectCredential()?.access, 'access-v1')
  assert.equal(connect.updateOpenCodeConnectCredential(firstAccount.id, { label: 'Work account' }), true)
  assert.equal(connect.listOpenCodeConnectAccounts().find((a: any) => a.id === firstAccount.id)?.label, 'Work account')
  console.log('PASS switch and rename move the active account')

  // Plan cache of one account must not satisfy another account.
  removePlanCacheFile()
  paidPlan = true
  assert.equal(await plan.refreshOpenCodePlanStatus(), 'paid')
  assert.equal(connect.activateOpenCodeConnectCredential(secondAccount.id), true)
  assert.equal(plan.getCachedOpenCodePlanStatusSync(), 'unknown', 'other account cache must miss by credentialID')
  console.log('PASS plan cache does not leak across accounts')

  // Removing the active account activates the newest remaining entry.
  assert.equal(connect.removeOpenCodeConnectCredential(secondAccount.id), true)
  assert.equal(connect.readOpenCodeConnectCredential()?.access, 'access-v1')
  assert.equal(connect.listOpenCodeConnectAccounts().length, 1)
  console.log('PASS removing the active account activates the newest remaining')

  // Refresh touches only its own entry; invalid_grant kills only its account.
  const survivor = connect.readOpenCodeConnectCredential()!
  const dead = connect.createOpenCodeConnectCredential({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: baseUrl,
    access: 'access-dead',
    refresh: 'refresh-invalid-grant',
    expires: Date.now() - 1000,
    email: 'dead@example.com',
    connectedAt: Date.now() + 2000,
  })
  const emailsBefore = connect.listOpenCodeConnectAccounts().map((a: any) => a.email)
  await assert.rejects(
    () => connect.refreshOpenCodeConnectCredential(dead),
    /expired.*Run \/connect/i,
  )
  const emailsAfter = connect.listOpenCodeConnectAccounts().map((a: any) => a.email)
  assert.ok(!emailsAfter.includes('dead@example.com'))
  assert.ok(emailsAfter.includes('first@example.com'))
  assert.equal(connect.readOpenCodeConnectCredential()?.access, survivor.access)
  console.log('PASS invalid_grant removes only the dead account')

  // Regression: refreshing a still-v1 (never mutated) credential must
  // persist the rotated token into the SAME active entry. With per-read
  // random ids the rotated token landed in a phantom inactive entry and
  // the active entry kept the consumed single-use refresh token.
  connect.clearOpenCodeConnectCredential()
  writeFileSync(v1Path, JSON.stringify({
    ...v1Payload,
    access: 'access-v1-refresh',
    refresh: 'refresh-v1-refresh',
    expires: Date.now() - 1000,
    connectedAt: Date.now(),
  }, null, 2))
  const v1Cred = connect.readOpenCodeConnectCredential()!
  assert.ok(v1Cred.id)
  const refreshedV1 = await connect.refreshOpenCodeConnectCredential(v1Cred)
  assert.ok(refreshedV1.access.length > 0)
  assert.notEqual(refreshedV1.access, 'access-v1-refresh')
  const afterRefresh = JSON.parse(readFileSync(v1Path, 'utf8'))
  assert.equal(afterRefresh.version, 2)
  assert.equal(afterRefresh.credentials.length, 1, 'refresh must not duplicate the v1 entry')
  assert.equal(afterRefresh.credentials[0].id, afterRefresh.activeId)
  assert.equal(afterRefresh.credentials[0].access, refreshedV1.access)
  assert.equal(connect.readOpenCodeConnectCredential()?.access, refreshedV1.access)
  console.log('PASS v1 refresh persists the rotated token into the active entry')

  // Disconnect stays global: clear-all empties every source.
  const cleanup = await connect.clearAllOpenCodeStoredCredentials()
  assert.equal(cleanup.connectFile.removed, true)
  assert.equal(connect.listOpenCodeConnectAccounts().length, 0)
  assert.equal(existsSync(v1Path), false)
  console.log('PASS clear-all disconnect removes the whole store')
} finally {
  const closed = new Promise<void>(resolve => server.close(() => resolve()))
  server.closeAllConnections?.()
  await closed
  rmSync(tempRoot, { recursive: true, force: true })
}
