import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getLatestCode, getNewAddress, type TempTfProvider } from '../../utils/temptf/index.js'
import { rotateFreebuffIp } from './warp.js'

export interface FreebuffCookie {
  name: string
  value: string
  domain: string
  path: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: string
}

export interface FreebuffAuthFile {
  version: 1 | 2
  email: string
  savedAt: string
  cookies: FreebuffCookie[]
  /** CLI bearer token from the Codebuff device-auth exchange. */
  authToken?: string
  userId?: string
  fingerprintId?: string
  fingerprintHash?: string
  sessionStatus?: unknown
}

export interface FreebuffCliToken {
  authToken: string
  userId?: string
  fingerprintId: string
  fingerprintHash: string
}

export type FreebuffLoginProgress =
  | { phase: 'rotate'; attempt: number; ok: boolean; detail?: string }
  | { phase: 'challenge'; attempt: number; reason: string }
  | { phase: 'address'; attempt: number; email: string; provider: TempTfProvider }
  | { phase: 'code-requested'; attempt: number; email: string }
  | { phase: 'rate-limited'; attempt: number; email: string; detail: string }
  | { phase: 'code-received'; attempt: number; email: string }
  | { phase: 'verify'; attempt: number; email: string; status: number; error?: string }
  | { phase: 'retry'; attempt: number; reason: string }
  | { phase: 'logged-in'; attempt: number; email: string }

export interface FreebuffLoginOptions {
  attempts?: number
  providers?: TempTfProvider[]
  rotateIp?: boolean
  headless?: boolean
  /** How long to wait for a human to finish a Cloudflare check. */
  challengeTimeoutMs?: number
  /**
   * Browser egress proxy for the sign-in Chrome. `undefined` uses
   * `VAPECODE_FREEBUFF_PROXY` or the local WARP SOCKS proxy when reachable;
   * `false` (or env `direct`/`0`/`off`/`none`) keeps the browser direct.
   */
  proxy?: string | false
  profileDir?: string
  authFile?: string
  baseUrl?: string
  codeTimeoutMs?: number
  onProgress?: (event: FreebuffLoginProgress) => void
  signal?: AbortSignal
}

export interface FreebuffLoginResult {
  ok: boolean
  email?: string
  attempts: number
  authFile: string
  authToken?: string
  sessionStatus?: unknown
  reason?: string
}

const DEFAULT_BASE_URL = 'https://freebuff.com'
const DEFAULT_ATTEMPTS = 6
const DEFAULT_PROVIDERS: TempTfProvider[] = ['gmail', 'outlook', 'hotmail']
const CODE_TIMEOUT_MS = 90_000
const CHALLENGE_TIMEOUT_MS = 10 * 60_000
const CHALLENGE_NAV_TIMEOUT_MS = 90_000
const TRACKER_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'connect.facebook.net',
  'analytics.tiktok.com',
  'analytics-ipv6.tiktokw.us',
  'static.ads-twitter.com',
  'www.redditstatic.com',
  'fpjscdn.net',
  'www.google-analytics.com',
  'www.googletagmanager.com',
  'bat.bing.com',
  'px.ads.linkedin.com',
  'snap.licdn.com',
  't.co',
  'us.i.posthog.com',
  'sentry.io',
  'static.cloudflareinsights.com',
]

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Login cancelled'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Login cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function freebuffRootDir(): string {
  const override = process.env.VAPECODE_FREEBUFF_DIR?.trim()
  return override || join(homedir(), '.vapecode')
}

export function freebuffAuthFile(): string {
  return join(freebuffRootDir(), 'freebuff-auth.json')
}

export function freebuffProfileDir(): string {
  return join(freebuffRootDir(), 'freebuff-profile')
}

/** Load playwright-core without letting the bundler try to resolve it statically. */
async function loadChromium(): Promise<any> {
  try {
    const dynamicImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string,
    ) => Promise<any>
    const mod = await dynamicImport('playwright-core')
    if (mod?.chromium) return mod.chromium
  } catch {
    // Fall through to the actionable error below.
  }
  throw new Error(
    'playwright-core is required for `vapecode freebuff login`. Install it first: bun add playwright-core',
  )
}

const DEFAULT_FREEBUFF_WARP_PROXY = '127.0.0.1:40000'

/**
 * Normalize a browser proxy setting for Playwright/Chromium. Accepts a full
 * proxy URL (`socks5://host:port`, `http://...`) or a bare `host:port`
 * (treated as SOCKS5, which is what the local WARP proxy speaks).
 * `false`, empty, and `direct`/`0`/`off`/`none` all mean "no proxy".
 */
export function freebuffBrowserProxyServer(value: string | false | undefined): string | undefined {
  if (value === false) return undefined
  const raw = value?.trim()
  if (!raw) return undefined
  if (/^(direct|0|off|none)$/i.test(raw)) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw.replace(/\/+$/, '')
  if (/^.+:\d+$/.test(raw)) return `socks5://${raw}`
  return undefined
}

function tcpReachable(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(timeoutMs, () => done(false))
  })
}

/**
 * Resolve the proxy for the sign-in browser: an explicit option wins, then
 * `VAPECODE_FREEBUFF_PROXY`, then the local WARP SOCKS proxy when it is
 * listening (so WARP rotation actually changes the browser egress IP).
 */
async function resolveFreebuffLoginProxy(
  option: string | false | undefined,
): Promise<{ server: string } | undefined> {
  if (option === false) return undefined
  const fromOption = freebuffBrowserProxyServer(option)
  if (option !== undefined) return fromOption ? { server: fromOption } : undefined
  const envRaw = process.env.VAPECODE_FREEBUFF_PROXY
  if (envRaw !== undefined && envRaw.trim()) {
    const fromEnv = freebuffBrowserProxyServer(envRaw)
    return fromEnv ? { server: fromEnv } : undefined
  }
  if (await tcpReachable('127.0.0.1', 40000)) {
    return { server: `socks5://${DEFAULT_FREEBUFF_WARP_PROXY}` }
  }
  return undefined
}

function isBlockedHost(hostname: string): boolean {
  return TRACKER_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`))
}

/**
 * Freebuff's per-IP email throttle: "We've sent several emails to this
 * address already. Check your inbox and spam folder, or request another in
 * about 2 hours." A hit means the current egress IP is spent — rotate WARP.
 */
export function isEmailRateLimited(text: string): boolean {
  if (!text) return false
  return (
    /sent several emails? to this address/i.test(text) ||
    /emails? to this address/i.test(text) ||
    /check your inbox and spam folder/i.test(text) ||
    /request another in about/i.test(text) ||
    /(?:too many|several)\s+(?:emails?|codes?|requests?)/i.test(text) ||
    /(?:emails?|codes?|requests?).{0,40}this address/i.test(text) ||
    /this address.{0,40}(?:limit|hours?|inbox|spam)/i.test(text) ||
    /rate.?limit/i.test(text)
  )
}

interface RateLimitHit {
  detail: string
}

export interface FreebuffChallengeSnapshot {
  url: string
  title: string
  bodyText: string
  html: string
}

export function freebuffCloudflareChallengeReason(snapshot: FreebuffChallengeSnapshot): string | undefined {
  const url = snapshot.url.toLowerCase()
  const title = snapshot.title.toLowerCase()
  const body = snapshot.bodyText
  const html = snapshot.html.toLowerCase()
  if (url.includes('/cdn-cgi/challenge-platform/')) return 'Cloudflare challenge page'
  if (/just a moment/.test(title) || /just a moment/.test(body.toLowerCase())) {
    return 'Cloudflare "Just a moment" interstitial'
  }
  if (/verify you are human|verify you are not a robot/i.test(body)) {
    return 'Cloudflare human verification'
  }
  if (/challenges\.cloudflare\.com|turnstile|cf-turnstile/.test(html)) {
    return 'Cloudflare Turnstile verification'
  }
  if (/attention required.*cloudflare|cloudflare.*attention required/i.test(body)) {
    return 'Cloudflare attention-required page'
  }
  return undefined
}

async function readFreebuffChallengeSnapshot(page: any): Promise<FreebuffChallengeSnapshot> {
  const fallback: FreebuffChallengeSnapshot = { url: '', title: '', bodyText: '', html: '' }
  try {
    fallback.url = String(page.url() ?? '')
  } catch {}
  try {
    const data = await page.evaluate(() => ({
      title: document.title ?? '',
      bodyText: document.body?.innerText ?? '',
      html: document.documentElement?.outerHTML ?? '',
    }))
    return {
      url: fallback.url,
      title: typeof data?.title === 'string' ? data.title : '',
      bodyText: typeof data?.bodyText === 'string' ? data.bodyText : '',
      html: typeof data?.html === 'string' ? data.html : '',
    }
  } catch {
    return fallback
  }
}

async function waitForFreebuffChallengeClearance(params: {
  page: any
  attempt: number
  timeoutMs: number
  signal?: AbortSignal
  onProgress: (event: FreebuffLoginProgress) => void
  isReady: () => Promise<boolean>
}): Promise<boolean> {
  let notified = false
  const deadline = Date.now() + params.timeoutMs
  while (Date.now() < deadline) {
    if (params.signal?.aborted) throw new Error('Login cancelled')
    const snapshot = await readFreebuffChallengeSnapshot(params.page)
    const reason = freebuffCloudflareChallengeReason(snapshot)
    if (!reason) {
      if (await params.isReady().catch(() => false)) return true
      if (!notified) {
        notified = true
        params.onProgress({
          phase: 'challenge',
          attempt: params.attempt,
          reason: 'Cloudflare verification is pending',
        })
      }
    } else if (!notified || reason === 'Cloudflare Turnstile verification') {
      // Bring Chrome forward whenever a challenge is on screen; the user
      // completes Turnstile ("Verify you are human") themselves. Never
      // click or fill the challenge automatically.
      await params.page.bringToFront().catch(() => {})
      if (!notified) {
        notified = true
        params.onProgress({
          phase: 'challenge',
          attempt: params.attempt,
          reason,
        })
      }
    }
    await params.page.waitForTimeout(750).catch(() => sleep(750, params.signal))
  }
  return false
}

function saveAuthFile(path: string, payload: FreebuffAuthFile): void {
  writeFileSync(path, JSON.stringify(payload, null, 2), { mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600)
    } catch {}
  }
}

/** Sync token read used by the provider credential resolver. */
export function readFreebuffAuthTokenSync(): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(freebuffAuthFile(), 'utf8')) as FreebuffAuthFile | null
    const token = parsed?.authToken
    return typeof token === 'string' && token.trim() ? token.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Exchange the browser's NextAuth session for a Codebuff CLI bearer token.
 * codebuff.com accepts the same session cookie; the CLI device-auth page
 * (`/login?auth_code=...` -> `/onboard` -> Approve) then mints `authToken`,
 * which is what `/api/v1/chat/completions` and `/api/v1/freebuff/*` accept.
 */
export async function exchangeFreebuffCliToken(params: {
  context: any
  page: any
  freebuffBaseUrl?: string
  codebuffBaseUrl?: string
  signal?: AbortSignal
}): Promise<FreebuffCliToken> {
  const freebuffBase = (params.freebuffBaseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const codebuffBase = (params.codebuffBaseUrl ?? 'https://www.codebuff.com').replace(/\/+$/, '')
  const fingerprintId = randomUUID()

  const codeRes = await fetch(`${codebuffBase}/api/auth/cli/code`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: freebuffBase,
      referer: `${freebuffBase}/`,
    },
    body: JSON.stringify({ fingerprintId }),
    signal: params.signal,
  })
  const code = (await codeRes.json().catch(() => ({}))) as {
    loginUrl?: string
    fingerprintHash?: string
    expiresAt?: number
    error?: string
  }
  if (!codeRes.ok || !code.loginUrl || !code.fingerprintHash) {
    throw new Error(`CLI login code failed (HTTP ${codeRes.status}): ${code.error ?? 'empty response'}`)
  }

  // The freebuff.com session cookie is valid on codebuff.com too; copy it.
  const cookies: any[] = await params.context.cookies()
  const session = cookies.find((cookie: any) =>
    String(cookie?.name ?? '').includes('next-auth.session-token'),
  )
  if (!session) throw new Error('No NextAuth session cookie to exchange')
  await params.context.addCookies([
    {
      name: session.name,
      value: session.value,
      domain: 'www.codebuff.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
    {
      name: session.name,
      value: session.value,
      domain: 'codebuff.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])

  const page = params.page
  await page.goto(code.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.waitForTimeout(2500)

  const clickFirst = async (patterns: RegExp[]): Promise<boolean> => {
    for (const pattern of patterns) {
      const button = page.getByRole('button', { name: pattern }).first()
      if (await button.isVisible().catch(() => false)) {
        await button.click()
        return true
      }
    }
    return false
  }

  if (await clickFirst([/^Continue as/i, /^Continue$/i])) {
    await page.waitForTimeout(2500)
  }
  if (await clickFirst([/^Approve$/i])) {
    await page.waitForTimeout(2500)
  }

  const deadline = Date.now() + 30_000
  let authToken: string | undefined
  let userId: string | undefined
  while (Date.now() < deadline) {
    const query = new URLSearchParams({
      fingerprintId,
      fingerprintHash: code.fingerprintHash,
      expiresAt: String(code.expiresAt ?? ''),
    })
    const res = await fetch(`${codebuffBase}/api/auth/cli/status?${query}`, {
      headers: { accept: 'application/json' },
      signal: params.signal,
    })
    const body = (await res.json().catch(() => ({}))) as {
      user?: { authToken?: string; id?: string }
      error?: string
    }
    if (body.user?.authToken) {
      authToken = body.user.authToken
      userId = body.user.id
      break
    }
    await sleep(1500, params.signal)
  }
  if (!authToken) {
    throw new Error('CLI token exchange did not complete (approval was not accepted)')
  }
  return {
    authToken,
    userId,
    fingerprintId,
    fingerprintHash: code.fingerprintHash,
  }
}

/**
 * Sign in to freebuff.com with a disposable temp.tf address:
 * email -> code from temp.tf inbox -> verify. Retries with a fresh address
 * (and a WARP IP rotation when available) on `account_deleted` or timeout.
 */
export async function loginFreebuff(
  options: FreebuffLoginOptions = {},
): Promise<FreebuffLoginResult> {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const envAttempts = Number(process.env.VAPECODE_FREEBUFF_MAX_ATTEMPTS)
  const maxAttempts = Math.max(1, options.attempts ?? (Number.isFinite(envAttempts) && envAttempts > 0 ? envAttempts : DEFAULT_ATTEMPTS))
  const providers = options.providers?.length ? options.providers : DEFAULT_PROVIDERS
  const authFile = options.authFile ?? freebuffAuthFile()
  const profileDir = options.profileDir ?? freebuffProfileDir()
  const codeTimeoutMs = options.codeTimeoutMs ?? CODE_TIMEOUT_MS
  const challengeTimeoutMs =
    options.challengeTimeoutMs ??
    (Number.isFinite(Number(process.env.VAPECODE_FREEBUFF_CHALLENGE_TIMEOUT_MS))
      ? Number(process.env.VAPECODE_FREEBUFF_CHALLENGE_TIMEOUT_MS)
      : CHALLENGE_TIMEOUT_MS)
  const headless = options.headless ?? process.env.VAPECODE_FREEBUFF_HEADLESS === '1'
  const report = (event: FreebuffLoginProgress) => options.onProgress?.(event)
  // A headed browser is required whenever a human may need to finish a
  // Cloudflare check. Headless auto-login can still try the fast path, but
  // it must never burn the full retry loop on a challenge nobody can click.
  const challengeWaitMs = headless ? 0 : challengeTimeoutMs

  mkdirSync(freebuffRootDir(), { recursive: true })
  mkdirSync(profileDir, { recursive: true })

  const chromium = await loadChromium()
  const proxy = await resolveFreebuffLoginProxy(options.proxy)
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless,
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    args: ['--disable-blink-features=AutomationControlled'],
    ...(proxy ? { proxy } : {}),
  })

  let lastReason = 'login failed'
  let alreadyRotated = false
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      await context.close().catch(() => {})
      return { ok: false, attempts: attempt - 1, authFile, reason: 'Login cancelled' }
    }
    const provider = providers[(attempt - 1) % providers.length]!

    // Rotate only when explicitly asked or after a rate-limit hit; a plain
    // retry with a new temp.tf address needs no IP change.
    if (options.rotateIp === true && !alreadyRotated) {
      const warp = await rotateFreebuffIp({ enabled: true })
      report({ phase: 'rotate', attempt, ok: warp.ok, detail: warp.output.slice(0, 200) })
    }
    alreadyRotated = false

    let email: string
    try {
      email = await getNewAddress({ provider, plus: true, dot: false })
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error)
      report({ phase: 'retry', attempt, reason: lastReason })
      await sleep(1000, options.signal).catch(() => {})
      continue
    }
    report({ phase: 'address', attempt, email, provider })

    const startedAt = new Date(Date.now() - 2000).toISOString()
    const page = await context.newPage()
    try {
      await page.route('**/*', (route: any) => {
        const url = new URL(route.request().url())
        if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue()
        if (isBlockedHost(url.hostname)) return route.abort()
        return route.continue()
      })

      // Watch the email API responses for the per-IP throttle notice.
      let rateLimitHit: RateLimitHit | undefined
      const onResponse = async (res: any) => {
        try {
          const url = String(res.url())
          if (!/\/api\/auth\/email(?:\/delivery)?(?:$|[?#])/.test(url)) return
          const text = await res.text().catch(() => '')
          if (isEmailRateLimited(text)) {
            rateLimitHit = { detail: text.slice(0, 240) }
          }
        } catch {}
      }
      page.on('response', onResponse)

      await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      // Resolve form controls from the live DOM, not the URL: SPA navigation
      // can move the URL and re-render the form before the page settles, so
      // an element handle found early may be detached by the time we fill it.
      const emailInput = () => page.locator('input[placeholder="Email"]')
      const codeInput = () => page.locator('input[name="code"]')
      const emailReady = async (): Promise<boolean> =>
        emailInput()
          .isVisible()
          .catch(() => false)
      // The persistent profile may land on a "Welcome back" account chooser
      // (previous NextAuth session still in the profile) instead of the
      // email form. Switch accounts first so the fresh temp.tf address is
      // entered, not the remembered one.
      const useAnotherAccount = async (): Promise<boolean> => {
        const candidates = [
          page.getByRole('button', { name: /^use another account$/i }).first(),
          page.getByText(/^use another account$/i).first(),
          page.locator('a[href*="callbackUrl"], a[href*="signin"], button').filter({ hasText: /^use another account$/i }).first(),
        ]
        for (const candidate of candidates) {
          if (await candidate.isVisible().catch(() => false)) {
            await candidate.click().catch(() => {})
            return true
          }
        }
        return false
      }
      if (!(await emailReady())) {
        await useAnotherAccount()
        // The chooser may render a beat after domcontentloaded; give the
        // account switch a short window before the challenge wait below.
        const switchDeadline = Date.now() + 10_000
        while (!(await emailReady()) && Date.now() < switchDeadline) {
          if (options.signal?.aborted) throw new Error('Login cancelled')
          const snapshot = await readFreebuffChallengeSnapshot(page)
          if (freebuffCloudflareChallengeReason(snapshot)) break
          if (await useAnotherAccount()) {
            await page.waitForTimeout(300).catch(() => {})
            continue
          }
          await page.waitForTimeout(400).catch(() => sleep(400, options.signal))
        }
      }
      if (!(await emailReady())) {
        const cleared = await waitForFreebuffChallengeClearance({
          page,
          attempt,
          timeoutMs: challengeWaitMs,
          signal: options.signal,
          onProgress: report,
          isReady: emailReady,
        })
        if (!cleared) {
          lastReason = headless
            ? 'Cloudflare verification requires a visible browser; run `vapecode freebuff login` without --headless'
            : 'Cloudflare verification was not completed in time'
          report({ phase: 'retry', attempt, reason: lastReason })
          page.off('response', onResponse)
          await page.close().catch(() => {})
          await context.close().catch(() => {})
          return { ok: false, attempts: attempt, authFile, reason: lastReason }
        }
      }
      await emailInput().waitFor({ state: 'visible', timeout: 45_000 })
      // Let React hydrate so the Continue button runs the API flow instead of
      // the browser's native form submit (/login?email=...).
      await page.waitForTimeout(1200)
      await emailInput().waitFor({ state: 'visible', timeout: 45_000 })
      await emailInput().fill(email)
      await page.waitForTimeout(300)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      // The signup challenge (Turnstile + reCAPTCHA) can take ~20-30s to
      // settle. If Cloudflare puts a human check on screen, bring Chrome
      // forward and wait for the user to finish it; never click it for them.
      const codeReady = async (): Promise<boolean> => {
        // Element-first readiness: the code input itself is the signal. A
        // URL check can pass during SPA navigation and then the re-render
        // replaces the node, so never gate the form on the current URL.
        return codeInput()
          .isVisible()
          .catch(() => false)
      }
      const navDeadline = Date.now() + CHALLENGE_NAV_TIMEOUT_MS
      let codePageReady = false
      let challengeTimedOut = false
      while (Date.now() < navDeadline) {
        if (options.signal?.aborted) throw new Error('Login cancelled')
        if (rateLimitHit) break
        if (await codeReady()) {
          codePageReady = true
          break
        }
        const snapshot = await readFreebuffChallengeSnapshot(page)
        const challengeReason = freebuffCloudflareChallengeReason(snapshot)
        if (challengeReason) {
          if (challengeWaitMs <= 0) {
            challengeTimedOut = true
            break
          }
          const cleared = await waitForFreebuffChallengeClearance({
            page,
            attempt,
            timeoutMs: challengeWaitMs,
            signal: options.signal,
            onProgress: report,
            isReady: codeReady,
          })
          if (!cleared) {
            challengeTimedOut = true
            break
          }
          codePageReady = await codeReady()
          break
        }
        if (isEmailRateLimited(snapshot.bodyText)) {
          rateLimitHit = { detail: snapshot.bodyText.slice(0, 240) }
          break
        }
        await sleep(500, options.signal)
      }
      if (challengeTimedOut) {
        lastReason = headless
          ? 'Cloudflare verification requires a visible browser; run `vapecode freebuff login` without --headless'
          : 'Cloudflare verification was not completed in time'
        report({ phase: 'retry', attempt, reason: lastReason })
        page.off('response', onResponse)
        await page.close().catch(() => {})
        await context.close().catch(() => {})
        return { ok: false, attempts: attempt, authFile, reason: lastReason }
      }
      if (rateLimitHit) {
        const detail = rateLimitHit.detail
        report({ phase: 'rate-limited', attempt, email, detail })
        lastReason = 'email rate limited (rotating WARP IP)'
        // Spent egress IP: rotate WARP now, then retry with a new address.
        const warp = await rotateFreebuffIp({ enabled: options.rotateIp !== false })
        report({ phase: 'rotate', attempt, ok: warp.ok, detail: warp.output.slice(0, 200) })
        alreadyRotated = true
        report({ phase: 'retry', attempt, reason: lastReason })
        page.off('response', onResponse)
        await page.close().catch(() => {})
        continue
      }
      if (!codePageReady) {
        lastReason = 'code page did not appear (challenge timed out)'
        report({ phase: 'retry', attempt, reason: lastReason })
        page.off('response', onResponse)
        await page.close().catch(() => {})
        continue
      }
      report({ phase: 'code-requested', attempt, email })

      // Step 2: poll the temp.tf inbox for the newest Freebuff code.
      let code: string | undefined
      const deadline = Date.now() + codeTimeoutMs
      while (Date.now() < deadline) {
        if (options.signal?.aborted) throw new Error('Login cancelled')
        try {
          const match = await getLatestCode(email, { since: startedAt })
          if (match) {
            code = match.code
            break
          }
        } catch {
          // transient temp.tf error; keep polling
        }
        await sleep(1000, options.signal)
      }
      if (!code) {
        lastReason = 'temp.tf code did not arrive in time'
        report({ phase: 'retry', attempt, reason: lastReason })
        page.off('response', onResponse)
        await page.close().catch(() => {})
        continue
      }
      report({ phase: 'code-received', attempt, email })

      // Step 3: enter the code. The page submits automatically at 6 digits.
      const verifyPromise = page
        .waitForResponse(
          (res: any) =>
            res.url().includes('/api/auth/email') &&
            res.request().method() === 'POST' &&
            String(res.request().postData() ?? '').includes('"verify"'),
          { timeout: 30_000 },
        )
        .catch(() => null)
      // Re-resolve immediately before filling: the node readiness saw may
      // have been replaced by a late hydration/render pass.
      await codeInput().waitFor({ state: 'visible', timeout: 45_000 })
      await codeInput().fill(code)
      const verifyResponse = await verifyPromise
      const status: number = verifyResponse ? verifyResponse.status() : 0
      let bodyText = ''
      if (verifyResponse) {
        bodyText = await verifyResponse.text().catch(() => '')
      }
      let errorCode: string | undefined
      try {
        errorCode = bodyText ? JSON.parse(bodyText)?.code : undefined
      } catch {}
      report({
        phase: 'verify',
        attempt,
        email,
        status,
        error: errorCode ?? (status === 200 ? undefined : bodyText.slice(0, 160)),
      })

      if (status !== 200) {
        lastReason = errorCode || (status ? `verify HTTP ${status}` : 'verify request timeout')
        report({ phase: 'retry', attempt, reason: lastReason })
        await page.close().catch(() => {})
        continue
      }

      // Logged in. Let the redirect settle, then exchange the session for a
      // CLI bearer token (needed by the model/chat APIs).
      await page.waitForTimeout(4000)
      let cliToken: FreebuffCliToken | undefined
      let tokenError: string | undefined
      try {
        cliToken = await exchangeFreebuffCliToken({
          context,
          page,
          freebuffBaseUrl: baseUrl,
          signal: options.signal,
        })
      } catch (error) {
        tokenError = error instanceof Error ? error.message : String(error)
      }

      const rawCookies: FreebuffCookie[] = (await context.cookies())
        .filter((cookie: FreebuffCookie) => cookie.domain.includes('freebuff'))
        .map((cookie: FreebuffCookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          expires: cookie.expires,
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          sameSite: cookie.sameSite,
        }))

      let sessionStatus: unknown
      try {
        const cookieHeader = rawCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
        const res = await fetch(`${baseUrl}/api/web/freebuff-session`, {
          headers: { cookie: cookieHeader, accept: 'application/json' },
          signal: options.signal,
        })
        sessionStatus = await res.json().catch(() => ({ status: res.status() }))
      } catch {}

      saveAuthFile(authFile, {
        version: 2,
        email,
        savedAt: new Date().toISOString(),
        cookies: rawCookies,
        ...(cliToken
          ? {
              authToken: cliToken.authToken,
              userId: cliToken.userId,
              fingerprintId: cliToken.fingerprintId,
              fingerprintHash: cliToken.fingerprintHash,
            }
          : {}),
        ...(sessionStatus !== undefined ? { sessionStatus } : {}),
      })

      if (!cliToken) {
        lastReason = `CLI token exchange failed: ${tokenError ?? 'unknown error'}`
        report({ phase: 'retry', attempt, reason: lastReason })
        await page.close().catch(() => {})
        continue
      }

      report({ phase: 'logged-in', attempt, email })
      await page.close().catch(() => {})
      await context.close().catch(() => {})
      return {
        ok: true,
        email,
        attempts: attempt,
        authFile,
        authToken: cliToken.authToken,
        sessionStatus,
      }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error)
      report({ phase: 'retry', attempt, reason: lastReason })
      await page.close().catch(() => {})
      if (options.signal?.aborted) break
    }
  }

  await context.close().catch(() => {})
  return { ok: false, attempts: maxAttempts, authFile, reason: lastReason }
}

export async function readFreebuffAuth(): Promise<FreebuffAuthFile | null> {
  try {
    const text = await Bun.file(freebuffAuthFile()).text()
    const parsed = JSON.parse(text) as FreebuffAuthFile
    return parsed && typeof parsed.email === 'string' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Auto-login gate for the request path. `loginFreebuff` is the existing
 * temp.tf sign-in; this helper only decides WHEN to run it:
 *
 * - disabled by env when `VAPECODE_FREEBUFF_AUTO_LOGIN=0` (or tests set
 *   `NODE_ENV=test` without opting in via `=1`);
 * - returns the stored token unchanged when it exists and is not stale
 *   (401/403 handling lives in the caller, which passes `force: true`);
 * - otherwise runs `loginFreebuff` once — concurrent callers share the
 *   single in-flight promise — and returns the freshly saved token.
 *
 * `force` bypasses the stored-token fast path but still never runs a
 * second login while one is already in flight. Every failure is a throw
 * with the login reason (or the "auto-login disabled after failure"
 * cooldown guard) so callers surface one honest error instead of
 * looping re-logins inside a single request.
 */
export interface EnsureFreebuffTokenOptions {
  /** Ignore the stored token and sign in again (401/403 retry). */
  force?: boolean
  /** Abort signal forwarded to the browser login. */
  signal?: AbortSignal
  /** Progress events forwarded to `loginFreebuff`. */
  onProgress?: (event: FreebuffLoginProgress) => void
  /** Injection seam for tests: replaces the real browser login. */
  loginFn?: (options: FreebuffLoginOptions) => Promise<FreebuffLoginResult>
}

const FREEBUFF_AUTO_LOGIN_FAILURE_COOLDOWN_MS = 60_000
let inflightAutoLogin: Promise<string> | undefined
let lastAutoLoginFailureAt = 0
let lastAutoLoginFailureReason = ''

/** Display name shown wherever the provider is listed (picker, /connect, CLI). */
export const FREEBUFF_PROVIDER_DISPLAY_NAME = 'Freebuff (experimental)'

export function freebuffAutoLoginEnabled(): boolean {
  const raw = process.env.VAPECODE_FREEBUFF_AUTO_LOGIN?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true
  // Tests stay deterministic: auto-login never launches a browser unless a
  // test opts in explicitly with VAPECODE_FREEBUFF_AUTO_LOGIN=1.
  if (process.env.NODE_ENV === 'test') return false
  return true
}

/** Test hook: clears the single-flight promise and failure cooldown. */
export function resetFreebuffAutoLogin(): void {
  inflightAutoLogin = undefined
  lastAutoLoginFailureAt = 0
  lastAutoLoginFailureReason = ''
}

export async function ensureFreebuffToken(
  options: EnsureFreebuffTokenOptions = {},
): Promise<string> {
  const performLogin = options.loginFn ?? loginFreebuff
  const stored = readFreebuffAuthTokenSync()
  if (!options.force && stored) return stored
  if (!options.force && !stored && !freebuffAutoLoginEnabled()) {
    throw new Error(
      'Freebuff requires sign-in. Run `vapecode freebuff login` or set FREEBUFF_API_KEY.',
    )
  }
  if (inflightAutoLogin) return inflightAutoLogin

  const sinceFailureMs = Date.now() - lastAutoLoginFailureAt
  if (
    lastAutoLoginFailureAt > 0 &&
    sinceFailureMs < FREEBUFF_AUTO_LOGIN_FAILURE_COOLDOWN_MS &&
    !(options.signal?.aborted)
  ) {
    throw new Error(
      `Freebuff auto-login failed recently (${lastAutoLoginFailureReason}); retrying in ${Math.ceil((FREEBUFF_AUTO_LOGIN_FAILURE_COOLDOWN_MS - sinceFailureMs) / 1000)}s, or run \`vapecode freebuff login\` manually.`,
    )
  }

  const promise = (async (): Promise<string> => {
    const result = await performLogin({
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    })
    if (!result.ok || !result.authToken) {
      const reason = result.reason ?? 'login failed'
      lastAutoLoginFailureAt = Date.now()
      lastAutoLoginFailureReason = reason
      throw new Error(`Freebuff auto-login failed: ${reason}`)
    }
    lastAutoLoginFailureAt = 0
    lastAutoLoginFailureReason = ''
    return result.authToken
  })()
  inflightAutoLogin = promise
  try {
    return await promise
  } finally {
    if (inflightAutoLogin === promise) inflightAutoLogin = undefined
  }
}
