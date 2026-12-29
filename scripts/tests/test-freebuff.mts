import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-freebuff-'))
process.env.VAPECODE_FREEBUFF_DIR = tempRoot
delete process.env.FREEBUFF_API_KEY
delete process.env.FREEBUFF_AUTH_TOKEN

const temptf = await import('../../src/utils/temptf/index.ts')
const freebuff = await import('../../src/services/freebuff/api.ts')
const login = await import('../../src/services/freebuff/login.ts')
const registry = await import('../../src/services/provider/registry.ts')
const routeErrors = await import('../../src/services/provider/route/errors.ts')
const providerConfig = await import('../../src/services/provider/config.ts')
const modelOptions = await import('../../src/utils/model/modelOptions.ts')

function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => handler(req, res, body))
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

const json = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

// --- temp.tf client -------------------------------------------------------
const temptfRequests: Array<{ method?: string; url?: string; origin?: string; body?: string }> = []
const temptfServer = await listen((req, res, body) => {
  temptfRequests.push({ method: req.method, url: req.url, origin: req.headers.origin, body })
  if (req.url?.startsWith('/api/account')) {
    json(res, 200, { email: 'Tester+abc123@gmail.com' })
    return
  }
  if (req.url === '/api/check') {
    json(res, 200, {
      data: [
        { subject: '123456 is your Freebuff code', date: '2026-12-29T10:00:00.000Z', from: 'james@mail.freebuff.app' },
        { subject: 'Older 111111 is your Freebuff code', date: '2026-12-28T10:00:00.000Z' },
        { subject: 'Welcome to temp.tf', date: '2026-12-29T11:00:00.000Z' },
      ],
    })
    return
  }
  json(res, 404, { error: 'not found' })
})

try {
  const address = await temptf.getNewAddress({ baseUrl: temptfServer.url, provider: 'outlook', plus: true, dot: false })
  assert.equal(address, 'tester+abc123@gmail.com')
  assert.match(temptfRequests[0].url ?? '', /providers=outlook/)
  assert.match(temptfRequests[0].url ?? '', /plus=1/)
  assert.match(temptfRequests[0].url ?? '', /dot=0/)

  const inbox = await temptf.getAddressInbox(address, { baseUrl: temptfServer.url })
  assert.equal(inbox.length, 3)
  const checkRequest = temptfRequests.find((request) => request.url === '/api/check')
  assert.equal(checkRequest?.origin, temptfServer.url)

  const latest = await temptf.getLatestCode(address, { baseUrl: temptfServer.url })
  assert.equal(latest?.code, '123456')

  const filtered = await temptf.getLatestCode(address, {
    baseUrl: temptfServer.url,
    since: '2026-12-29T09:00:00.000Z',
  })
  assert.equal(filtered?.code, '123456')

  assert.equal(
    login.isEmailRateLimited(
      "We’ve sent several emails to this address already. Check your inbox and spam folder, or request another in about 2 hours.",
    ),
    true,
  )
  assert.equal(login.isEmailRateLimited('Too many emails to this address'), true)
  assert.equal(login.isEmailRateLimited('Check your email / Enter the 6-digit code we sent to x@gmail.com'), false)
  assert.equal(login.isEmailRateLimited('{"ok":true,"next":"code"}'), false)

  // Cloudflare challenge detection routes the login to a human instead of
  // waiting passively for a page that will never appear on its own.
  assert.equal(
    login.freebuffCloudflareChallengeReason({
      url: 'https://freebuff.com/cdn-cgi/challenge-platform/h/b/xyz',
      title: 'Just a moment...',
      bodyText: 'Just a moment...',
      html: '',
    }),
    'Cloudflare challenge page',
  )
  assert.equal(
    login.freebuffCloudflareChallengeReason({
      url: 'https://freebuff.com/login',
      title: 'Verify you are human',
      bodyText: 'Verify you are human',
      html: '<div class="cf-turnstile"></div>',
    }),
    'Cloudflare human verification',
  )
  assert.equal(
    login.freebuffCloudflareChallengeReason({
      url: 'https://freebuff.com/login',
      title: 'Login',
      bodyText: 'Welcome back',
      html: '<iframe src="https://challenges.cloudflare.com/turnstile/v0/api.js"></iframe>',
    }),
    'Cloudflare Turnstile verification',
  )
  assert.equal(
    login.freebuffCloudflareChallengeReason({
      url: 'https://freebuff.com/login',
      title: 'Login',
      bodyText: 'Enter the 6-digit code we sent to x@gmail.com',
      html: '<main>login</main>',
    }),
    undefined,
  )
} finally {
  await temptfServer.close()
}

// --- Freebuff catalog + session admission --------------------------------
let admissions = 0
const seenHeaders: Record<string, string | string[] | undefined>[] = []
const apiServer = await listen((req, res, body) => {
  seenHeaders.push(req.headers)
  if (req.url === '/api/v1/freebuff/models') {
    if (req.headers.authorization === 'Bearer bad-token') {
      json(res, 403, { error: 'account_suspended', message: 'Your account has been suspended for activity that violates the Freebuff terms of service.' })
      return
    }
    json(res, 200, {
      protocol: 1,
      version: 'test',
      issuedAt: 1,
      refreshAt: 2,
      fetchId: 'fetch-1',
      rows: [
        { key: 'deepseek/deepseek-v4-flash', handle: 'fbm1.handle-flash', displayName: 'DeepSeek V4.1 Flash', access: 'open', efforts: ['low', 'high'], multimodal: false },
        { key: 'locked/model', handle: 'fbm1.handle-locked', displayName: 'Locked Model', access: 'locked' },
      ],
    })
    return
  }
  if (req.url === '/api/v1/freebuff/session/admission' && req.method === 'POST') {
    admissions += 1
    if (req.headers['x-freebuff-model'] !== 'fbm1.handle-flash') {
      json(res, 409, { status: 'model_mismatch', message: `unexpected model header ${String(req.headers['x-freebuff-model'])}` })
      return
    }
    json(res, 200, { status: 'active', model: 'deepseek/deepseek-v4-flash', expiresAt: new Date(Date.now() + 3600_000).toISOString() })
    return
  }
  json(res, 404, { error: 'not found' })
})

try {
  const snapshot = await freebuff.refreshFreebuffCatalog('test-token', { baseUrl: `${apiServer.url}/api/v1` })
  assert.equal(snapshot.rows.length, 2)
  assert.equal(snapshot.fetchId, 'fetch-1')
  const catalogHeaders = seenHeaders.find((headers) => headers['x-freebuff-catalog-protocol'] === '1')
  assert.ok(catalogHeaders, 'catalog request must carry x-freebuff-catalog-protocol')
  assert.equal(catalogHeaders?.['x-freebuff-client'], 'cli')

  assert.equal(freebuff.freebuffWireModelId('deepseek/deepseek-v4-flash'), 'fbm1.handle-flash')
  assert.equal(freebuff.freebuffWireModelId('fbm1.already'), 'fbm1.already')
  assert.equal(freebuff.freebuffWireModelId('unknown/model'), 'unknown/model')

  const options = freebuff.getFreebuffCatalogModelsForOptions()
  assert.ok(options['deepseek/deepseek-v4-flash'])
  assert.equal(options['deepseek/deepseek-v4-flash'].api, 'chat-completions')
  assert.equal(options['locked/model'], undefined)

  freebuff.resetFreebuffAdmissions()
  await freebuff.ensureFreebuffSession('test-token', 'deepseek/deepseek-v4-flash', { baseUrl: `${apiServer.url}/api/v1` })
  await freebuff.ensureFreebuffSession('test-token', 'deepseek/deepseek-v4-flash', { baseUrl: `${apiServer.url}/api/v1` })
  assert.equal(admissions, 1, 'admission should be reused for the same token+model')

  const admissionHeaders = seenHeaders.find((headers) => headers['x-freebuff-model'] === 'fbm1.handle-flash')
  assert.equal(admissionHeaders?.['x-freebuff-wallet-spend-limit'], 'session')
  assert.equal(admissionHeaders?.['x-freebuff-catalog-fetch'], 'fetch-1')

  await assert.rejects(
    () => freebuff.refreshFreebuffCatalog('bad-token', { baseUrl: `${apiServer.url}/api/v1` }),
    (error: any) => error instanceof freebuff.FreebuffApiError && error.status === 403 && error.code === 'account_suspended',
  )
} finally {
  freebuff.resetFreebuffAdmissions()
  await apiServer.close()
}

// --- auto-login gate ------------------------------------------------------
// Stored token wins without a browser; missing token triggers one login;
// concurrent callers share the single flight; a failed login holds the
// 60s cooldown so one request cannot loop browser logins.
login.resetFreebuffAutoLogin()
assert.equal(login.freebuffAutoLoginEnabled(), process.env.NODE_ENV === 'test' ? false : true)
process.env.VAPECODE_FREEBUFF_AUTO_LOGIN = '0'
assert.equal(login.freebuffAutoLoginEnabled(), false)
delete process.env.VAPECODE_FREEBUFF_AUTO_LOGIN
{
  const authPath = login.freebuffAuthFile()
  const { writeFileSync } = await import('node:fs')
  writeFileSync(authPath, JSON.stringify({ version: 2, email: 'a@b.c', savedAt: new Date().toISOString(), cookies: [], authToken: 'stored-token' }))
  login.resetFreebuffAutoLogin()
  let calls = 0
  const fakeLogin = async () => {
    calls += 1
    return { ok: true, attempts: 1, authFile: authPath, authToken: 'fresh-token' }
  }
  assert.equal(await login.ensureFreebuffToken({ loginFn: fakeLogin as any }), 'stored-token')
  assert.equal(calls, 0, 'stored token must short-circuit auto-login')
  // force re-login returns the fresh token and persists nothing extra
  assert.equal(await login.ensureFreebuffToken({ force: true, loginFn: fakeLogin as any }), 'fresh-token')
  assert.equal(calls, 1)
  // missing token: single-flight across concurrent callers
  writeFileSync(authPath, JSON.stringify({ version: 2, email: 'a@b.c', savedAt: new Date().toISOString(), cookies: [] }))
  login.resetFreebuffAutoLogin()
  let slowCalls = 0
  const slowLogin = async () => {
    slowCalls += 1
    await new Promise((resolve) => setTimeout(resolve, 50))
    return { ok: true, attempts: 1, authFile: authPath, authToken: 'auto-token' }
  }
  const [a, b] = await Promise.all([
    login.ensureFreebuffToken({ loginFn: slowLogin as any }),
    login.ensureFreebuffToken({ loginFn: slowLogin as any }),
  ])
  assert.equal(a, 'auto-token')
  assert.equal(b, 'auto-token')
  assert.equal(slowCalls, 1, 'concurrent auto-login must share one flight')
  // failure cooldown: second call inside 60s must not re-run the login
  login.resetFreebuffAutoLogin()
  let failCalls = 0
  const failLogin = async () => {
    failCalls += 1
    return { ok: false, attempts: 6, authFile: authPath, reason: 'temp.tf code did not arrive in time' }
  }
  await assert.rejects(() => login.ensureFreebuffToken({ loginFn: failLogin as any }), /auto-login failed: temp\.tf code/)
  await assert.rejects(() => login.ensureFreebuffToken({ loginFn: failLogin as any }), /auto-login failed recently/)
  assert.equal(failCalls, 1, 'cooldown must block a second browser login')
  login.resetFreebuffAutoLogin()
  // disabled auto-login: missing token throws the manual remedy, never logs in
  process.env.VAPECODE_FREEBUFF_AUTO_LOGIN = '0'
  await assert.rejects(
    () => login.ensureFreebuffToken({ loginFn: failLogin as any }),
    /vapecode freebuff login/,
  )
  assert.equal(failCalls, 1)
  delete process.env.VAPECODE_FREEBUFF_AUTO_LOGIN
  login.resetFreebuffAutoLogin()
}

// --- /model availability without a stored token ---------------------------
// Freebuff auto-login creates the token on first use, so the picker must
// report it connected (and list its models) even when no login has run
// yet. With auto-login disabled the old not-connected gate returns.
{
  const { writeFileSync } = await import('node:fs')
  writeFileSync(login.freebuffAuthFile(), JSON.stringify({ version: 2, email: 'a@b.c', savedAt: new Date().toISOString(), cookies: [] }))
  process.env.VAPECODE_FREEBUFF_AUTO_LOGIN = '1'
  const connected = providerConfig.getProviderConnectionSync('freebuff')
  assert.equal(connected.connected, true, 'freebuff with auto-login must be connected without a stored token')
  assert.equal(connected.source, 'freebuff:auto')
  const row = modelOptions.getModelProviderOptions().find((r: any) => r.providerID === 'freebuff')
  assert.ok(row, 'freebuff provider row must exist')
  assert.equal(row.connected, true)
  assert.equal(row.statusLabel, 'Connected')
  assert.ok(row.selectableModelCount > 0, 'freebuff models must be listed without a stored token')
  process.env.VAPECODE_FREEBUFF_AUTO_LOGIN = '0'
  const disconnected = providerConfig.getProviderConnectionSync('freebuff')
  assert.equal(disconnected.connected, false, 'freebuff with auto-login off and no token stays not connected')
  delete process.env.VAPECODE_FREEBUFF_AUTO_LOGIN
}

// --- provider registry ----------------------------------------------------
const definition = registry.getRegisteredProvider('freebuff')
assert.ok(definition)
assert.equal(definition?.name, 'Freebuff (experimental)')
assert.equal(definition?.baseURL, 'https://www.codebuff.com/api/v1')
assert.deepEqual(definition?.apis, ['chat-completions'])
assert.equal(definition?.auth.header, 'authorization')
assert.ok(registry.PREFERRED_PROVIDER_ORDER.includes('freebuff'))

// --- browser proxy normalization -----------------------------------------
assert.equal(login.freebuffBrowserProxyServer(undefined), undefined)
assert.equal(login.freebuffBrowserProxyServer(false), undefined)
assert.equal(login.freebuffBrowserProxyServer('  '), undefined)
assert.equal(login.freebuffBrowserProxyServer('direct'), undefined)
assert.equal(login.freebuffBrowserProxyServer('OFF'), undefined)
assert.equal(login.freebuffBrowserProxyServer('127.0.0.1:40000'), 'socks5://127.0.0.1:40000')
assert.equal(login.freebuffBrowserProxyServer('socks5://127.0.0.1:40000/'), 'socks5://127.0.0.1:40000')
assert.equal(login.freebuffBrowserProxyServer('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
assert.equal(login.freebuffBrowserProxyServer('not-a-proxy'), undefined)

// --- upstream free_mode_cli_required gate --------------------------------
const gateBody = {
  error: 'free_mode_cli_required',
  message:
    'Free mode is only available through the freebuff CLI. Install it with `npm i -g freebuff`, then run `freebuff`. Calling the API directly is not supported and may get your account banned.',
}
assert.equal(
  routeErrors.isFreebuffCliGateError(403, JSON.stringify(gateBody), gateBody, gateBody),
  true,
)
assert.equal(
  routeErrors.isFreebuffCliGateError(401, JSON.stringify(gateBody), gateBody, gateBody),
  false,
)
assert.equal(
  routeErrors.isFreebuffCliGateError(
    403,
    JSON.stringify({ error: 'account_suspended', message: 'suspended' }),
    { error: 'account_suspended' },
    { error: 'account_suspended' },
  ),
  false,
)

const gateResponse = await routeErrors.translateUpstreamError(
  new Response(JSON.stringify(gateBody), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  }),
  'freebuff',
)
assert.equal(gateResponse.status, 403)
assert.equal(gateResponse.headers.get('x-should-retry'), 'false')
const gateJson: any = await gateResponse.json()
assert.match(gateJson.error.message, /direct API request/)
assert.match(gateJson.error.message, /official Freebuff CLI/)
assert.match(gateJson.error.message, /OpenHop/)

rmSync(tempRoot, { recursive: true, force: true })
console.log('freebuff tests passed')
