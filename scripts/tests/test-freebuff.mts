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

// --- human-in-the-loop guide (fake browser / clipboard / keys) ------------
// Success: email auto-copied at cycle start, OTP auto-copied when the inbox
// poll finds it, session cookie appears, token exchange completes.
{
  const { EventEmitter } = await import('node:events')
  const codeServer = await listen((req, res, body) => {
    if (req.url === '/api/auth/cli/code' && req.method === 'POST') {
      json(res, 200, { loginUrl: 'https://www.codebuff.com/login?auth_code=fake', fingerprintHash: 'hash-1', expiresAt: Date.now() + 60_000 })
      return
    }
    if (req.url?.startsWith('/api/auth/cli/status')) {
      json(res, 200, { user: { authToken: 'cli-token-123', id: 'user-1' } })
      return
    }
    if (req.url === '/api/web/freebuff-session') {
      json(res, 200, { status: 'active' })
      return
    }
    json(res, 404, { error: 'not found' })
  })
  const temptfGuideServer = await listen((req, res, body) => {
    if (req.url?.startsWith('/api/account')) {
      json(res, 200, { email: 'Guide+abc123@gmail.com' })
      return
    }
    if (req.url === '/api/check') {
      json(res, 200, {
        data: [{ subject: '654321 is your Freebuff code', date: new Date().toISOString(), from: 'james@mail.freebuff.app' }],
      })
      return
    }
    json(res, 404, { error: 'not found' })
  })
  try {
    let launches = 0
    let fakeBrowser: any
    const makeFakeBrowser = () => {
      launches += 1
      let cookieReads = 0
      const fake: any = {
        closed: false,
        navigated: [] as string[],
        setCookies: [] as any[],
        focused: 0,
        clicks: [] as string[],
      }
      fake.cookies = async () => {
        cookieReads += 1
        if (cookieReads < 3) return []
        return [
          { name: '__Secure-next-auth.session-token', value: 'session-value', domain: 'freebuff.com', path: '/' },
          { name: 'other', value: 'x', domain: 'freebuff.com', path: '/' },
        ]
      }
      fake.setCookie = async (cookie: any) => { fake.setCookies.push(cookie) }
      fake.navigate = async (url: string) => { fake.navigated.push(url) }
      fake.evaluate = async () => undefined
      fake.bodyText = async () => 'Welcome'
      fake.focus = async () => { fake.focused += 1 }
      fake.clickButtonByText = async (patterns: RegExp[]) => { fake.clicks.push(patterns.map((p) => p.source).join('|')); return true }
      fake.close = async () => { fake.closed = true }
      return fake
    }
    const copied: string[] = []
    const fakeInput: any = new EventEmitter()
    fakeInput.isTTY = true
    fakeInput.isRaw = false
    fakeInput.setRawMode = () => {}
    fakeInput.resume = () => {}
    fakeInput.pause = () => {}
    const progress: any[] = []
    const output = { text: '', write(chunk: string) { this.text += chunk } } as any
    const result = await login.loginFreebuff({
      attempts: 1,
      rotateIp: false,
      cycleTimeoutMs: 20_000,
      baseUrl: codeServer.url,
      codebuffBaseUrl: codeServer.url,
      tempTfBaseUrl: temptfGuideServer.url,
      browserFactory: async () => { fakeBrowser = makeFakeBrowser(); return fakeBrowser },
      copyFn: async (text: string) => { copied.push(text) },
      input: fakeInput,
      output,
      onProgress: (event) => progress.push(event),
    } as any)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.authToken, 'cli-token-123')
    assert.equal(launches, 1)
    assert.ok(copied.includes('guide+abc123@gmail.com'), 'email is auto-copied at cycle start')
    assert.ok(copied.includes('654321'), 'OTP is auto-copied when the inbox poll finds it')
    assert.ok(progress.some((e: any) => e.phase === 'browser-opened'))
    assert.ok(progress.some((e: any) => e.phase === 'email-copied'))
    assert.ok(progress.some((e: any) => e.phase === 'otp-copied'))
    assert.ok(progress.some((e: any) => e.phase === 'checking-auth'))
    assert.ok(progress.some((e: any) => e.phase === 'logged-in'))
    assert.equal(fakeBrowser.setCookies.length, 2)
    assert.equal(fakeBrowser.navigated[0], 'https://www.codebuff.com/login?auth_code=fake')
    assert.equal(fakeBrowser.closed, true)
    assert.match(output.text, /Keys: c copy again/)
    const saved = JSON.parse((await import('node:fs')).readFileSync(login.freebuffAuthFile(), 'utf8'))
    assert.equal(saved.authToken, 'cli-token-123')
    assert.equal(saved.version, 2)
  } finally {
    await codeServer.close()
    await temptfGuideServer.close()
  }
}

// Guide keys: c re-copies, o focuses, r restarts the cycle; Esc cancels.
{
  const { EventEmitter } = await import('node:events')
  const temptfKeysServer = await listen((req, res, body) => {
    if (req.url?.startsWith('/api/account')) {
      json(res, 200, { email: 'Keys+abc123@gmail.com' })
      return
    }
    if (req.url === '/api/check') {
      json(res, 200, { data: [] })
      return
    }
    json(res, 404, { error: 'not found' })
  })
  try {
    let launches = 0
    const copied: string[] = []
    const focuses: number[] = []
    const fakeInput: any = new EventEmitter()
    fakeInput.isTTY = true
    fakeInput.isRaw = false
    fakeInput.setRawMode = () => {}
    fakeInput.resume = () => {}
    fakeInput.pause = () => {}
    const makeFakeBrowser = () => {
      const fake: any = { closed: false, focused: 0 }
      fake.cookies = async () => []
      fake.setCookie = async () => {}
      fake.navigate = async () => {}
      fake.evaluate = async () => undefined
      fake.bodyText = async () => 'Welcome'
      fake.focus = async () => { fake.focused += 1; focuses.push(fake.focused) }
      fake.clickButtonByText = async () => false
      fake.close = async () => { fake.closed = true }
      return fake
    }
    const output = { text: '', write(chunk: string) { this.text += chunk } } as any
    const pending = login.loginFreebuff({
      attempts: 2,
      rotateIp: false,
      cycleTimeoutMs: 60_000,
      tempTfBaseUrl: temptfKeysServer.url,
      browserFactory: async () => { launches += 1; return makeFakeBrowser() },
      copyFn: async (text: string) => { copied.push(text) },
      input: fakeInput,
      output,
    } as any)
    for (let i = 0; i < 200 && launches < 1; i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(launches, 1)
    fakeInput.emit('data', Buffer.from('c'))
    fakeInput.emit('data', Buffer.from('o'))
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(copied.filter((v) => v === 'keys+abc123@gmail.com').length >= 2, 'c re-copies the active value')
    assert.ok(focuses.length >= 1, 'o focuses the browser')
    fakeInput.emit('data', Buffer.from('r'))
    for (let i = 0; i < 200 && launches < 2; i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(launches, 2, 'r restarts the cycle with a fresh browser')
    fakeInput.emit('data', Buffer.from(''))
    const cancelled = await pending
    assert.equal(cancelled.ok, false)
    assert.match(cancelled.reason ?? '', /Login cancelled/)
  } finally {
    await temptfKeysServer.close()
  }
}

// Non-TTY stdin (pipe / -p) fails fast without a browser. A raw-mode stdin
// (the REPL owns the keyboard) must NOT steal keys or fail: the login runs
// keyless, still auto-copying email/OTP and watching for the session.
{
  const { EventEmitter } = await import('node:events')
  const piped: any = new EventEmitter()
  piped.isTTY = false
  piped.isRaw = false
  piped.setRawMode = () => {}
  await assert.rejects(
    () => login.loginFreebuff({ attempts: 1, input: piped, output: { write: () => {} } } as any),
    /interactive terminal/,
  )

  const rawBusy: any = new EventEmitter()
  rawBusy.isTTY = true
  rawBusy.isRaw = true
  let rawModeTouched = false
  rawBusy.setRawMode = () => { rawModeTouched = true }
  rawBusy.resume = () => {}
  rawBusy.pause = () => {}
  const rawCodeServer = await listen((req, res, body) => {
    if (req.url === '/api/auth/cli/code' && req.method === 'POST') {
      json(res, 200, { loginUrl: 'https://www.codebuff.com/login?auth_code=fake', fingerprintHash: 'hash-1', expiresAt: Date.now() + 60_000 })
      return
    }
    if (req.url?.startsWith('/api/auth/cli/status')) {
      json(res, 200, { user: { authToken: 'cli-token-123', id: 'user-1' } })
      return
    }
    if (req.url === '/api/web/freebuff-session') {
      json(res, 200, { status: 'active' })
      return
    }
    json(res, 404, { error: 'not found' })
  })
  const rawTemptf = await listen((req, res, body) => {
    if (req.url?.startsWith('/api/account')) {
      json(res, 200, { email: 'Raw+abc123@gmail.com' })
      return
    }
    if (req.url === '/api/check') {
      json(res, 200, { data: [] })
      return
    }
    json(res, 404, { error: 'not found' })
  })
  try {
    let cookieReads = 0
    const fakeBrowser: any = {
      closed: false,
      navigated: [] as string[],
      setCookies: [] as any[],
    }
    fakeBrowser.cookies = async () => {
      cookieReads += 1
      if (cookieReads < 2) return []
      return [{ name: '__Secure-next-auth.session-token', value: 'session-value', domain: 'freebuff.com', path: '/' }]
    }
    fakeBrowser.setCookie = async (cookie: any) => { fakeBrowser.setCookies.push(cookie) }
    fakeBrowser.navigate = async (url: string) => { fakeBrowser.navigated.push(url) }
    fakeBrowser.evaluate = async () => undefined
    fakeBrowser.bodyText = async () => 'Welcome'
    fakeBrowser.focus = async () => {}
    fakeBrowser.clickButtonByText = async () => true
    fakeBrowser.close = async () => { fakeBrowser.closed = true }
    const copied: string[] = []
    const output = { text: '', write(chunk: string) { this.text += chunk } } as any
    const rawResult = await login.loginFreebuff({
      attempts: 1,
      rotateIp: false,
      cycleTimeoutMs: 20_000,
      baseUrl: rawCodeServer.url,
      codebuffBaseUrl: rawCodeServer.url,
      tempTfBaseUrl: rawTemptf.url,
      browserFactory: async () => fakeBrowser,
      copyFn: async (text: string) => { copied.push(text) },
      input: rawBusy,
      output,
    } as any)
    assert.equal(rawResult.ok, true, `REPL-owned stdin must still sign in keyless: ${JSON.stringify(rawResult)}`)
    assert.equal(rawModeTouched, false, 'keyless mode must never fight the REPL for raw mode')
    assert.ok(copied.includes('raw+abc123@gmail.com'), 'email still auto-copied without keys')
    assert.equal(rawBusy.listenerCount('data'), 0, 'no guide key handler may be attached in keyless mode')
    assert.equal(output.text, '', 'keyless mode must never write raw guide lines over the Ink renderer')
    assert.equal(login.getFreebuffLoginStatus(), null, 'login status is cleared after the run')
  } finally {
    await rawCodeServer.close()
    await rawTemptf.close()
  }
}

// Panel buttons feed the same command queue as the terminal keys: emit ->
// drain -> acted on inside the cycle (copy re-copies, open focuses, refresh
// restarts). Covered via the public signal helpers plus a live no-keys run
// driven by panel commands instead of stdin keys.
{
  assert.deepEqual(login.drainFreebuffLoginPanelCommands(), [])
  login.emitFreebuffLoginPanelCommand('copy')
  login.emitFreebuffLoginPanelCommand('open')
  assert.deepEqual(login.drainFreebuffLoginPanelCommands(), ['copy', 'open'])
  assert.deepEqual(login.drainFreebuffLoginPanelCommands(), [])

  const { EventEmitter } = await import('node:events')
  const panelTemptf = await listen((req, res, body) => {
    if (req.url?.startsWith('/api/account')) {
      json(res, 200, { email: 'Panel+abc123@gmail.com' })
      return
    }
    if (req.url === '/api/check') {
      json(res, 200, { data: [] })
      return
    }
    json(res, 404, { error: 'not found' })
  })
  try {
    let launches = 0
    const copied: string[] = []
    let focuses = 0
    const rawBusy: any = new EventEmitter()
    rawBusy.isTTY = true
    rawBusy.isRaw = true
    rawBusy.setRawMode = () => {}
    rawBusy.resume = () => {}
    rawBusy.pause = () => {}
    const makeFakeBrowser = () => {
      const fake: any = { closed: false }
      fake.cookies = async () => []
      fake.setCookie = async () => {}
      fake.navigate = async () => {}
      fake.evaluate = async () => undefined
      fake.bodyText = async () => 'Welcome'
      fake.focus = async () => { focuses += 1 }
      fake.clickButtonByText = async () => false
      fake.close = async () => { fake.closed = true }
      return fake
    }
    const output = { text: '', write(chunk: string) { this.text += chunk } } as any
    const controller = new AbortController()
    const pending = login.loginFreebuff({
      attempts: 2,
      rotateIp: false,
      cycleTimeoutMs: 60_000,
      tempTfBaseUrl: panelTemptf.url,
      browserFactory: async () => { launches += 1; return makeFakeBrowser() },
      copyFn: async (text: string) => { copied.push(text) },
      input: rawBusy,
      output,
      signal: controller.signal,
    } as any)
    for (let i = 0; i < 200 && launches < 1; i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(launches, 1)
    login.emitFreebuffLoginPanelCommand('copy')
    login.emitFreebuffLoginPanelCommand('open')
    await new Promise((r) => setTimeout(r, 400))
    assert.ok(copied.filter((v) => v === 'panel+abc123@gmail.com').length >= 2, 'panel Copy re-copies the active value')
    assert.ok(focuses >= 1, 'panel Open focuses the browser')
    login.emitFreebuffLoginPanelCommand('refresh')
    for (let i = 0; i < 200 && launches < 2; i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(launches, 2, 'panel Retry restarts the cycle')
    controller.abort()
    const aborted = await pending
    assert.equal(aborted.ok, false)
    assert.match(aborted.reason ?? '', /Login cancelled/)
  } finally {
    await panelTemptf.close()
  }
}

rmSync(tempRoot, { recursive: true, force: true })
console.log('freebuff tests passed')
