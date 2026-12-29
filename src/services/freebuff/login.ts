import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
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
  version: 1
  email: string
  savedAt: string
  cookies: FreebuffCookie[]
}

export type FreebuffLoginProgress =
  | { phase: 'rotate'; attempt: number; ok: boolean; detail?: string }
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
  sessionStatus?: unknown
  reason?: string
}

const DEFAULT_BASE_URL = 'https://freebuff.com'
const DEFAULT_ATTEMPTS = 6
const DEFAULT_PROVIDERS: TempTfProvider[] = ['gmail', 'outlook', 'hotmail']
const CODE_TIMEOUT_MS = 90_000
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

function saveAuthFile(path: string, email: string, cookies: FreebuffCookie[]): void {
  const payload: FreebuffAuthFile = {
    version: 1,
    email,
    savedAt: new Date().toISOString(),
    cookies,
  }
  writeFileSync(path, JSON.stringify(payload, null, 2), { mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600)
    } catch {}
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
  const headless = options.headless ?? process.env.VAPECODE_FREEBUFF_HEADLESS === '1'
  const report = (event: FreebuffLoginProgress) => options.onProgress?.(event)

  mkdirSync(freebuffRootDir(), { recursive: true })
  mkdirSync(profileDir, { recursive: true })

  const chromium = await loadChromium()
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless,
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    args: ['--disable-blink-features=AutomationControlled'],
  })

  let lastReason = 'login failed'
  let alreadyRotated = false
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      await context.close().catch(() => {})
      return { ok: false, attempts: attempt - 1, authFile, reason: 'Login cancelled' }
    }
    const provider = providers[(attempt - 1) % providers.length]!

    // Step 1: rotate IP with WARP before each attempt (best effort).
    // A rate-limit hit already rotated for this attempt, so skip it once.
    if (options.rotateIp !== false && !alreadyRotated) {
      const warp = await rotateFreebuffIp({ enabled: options.rotateIp })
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
      await page.locator('input[placeholder="Email"]').waitFor({ state: 'visible', timeout: 45_000 })
      // Let React hydrate so the Continue button runs the API flow instead of
      // the browser's native form submit (/login?email=...).
      await page.waitForTimeout(1200)
      await page.locator('input[placeholder="Email"]').fill(email)
      await page.waitForTimeout(300)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      // The signup challenge (Turnstile + reCAPTCHA) can take ~20-30s to settle.
      // Wait for the code page, but bail early when the email throttle appears.
      const navDeadline = Date.now() + 90_000
      let codePageReady = false
      while (Date.now() < navDeadline) {
        if (options.signal?.aborted) throw new Error('Login cancelled')
        if (rateLimitHit) break
        if (/\/login\/email/.test(page.url())) {
          const visible = await page
            .locator('input[name="code"]')
            .isVisible()
            .catch(() => false)
          if (visible) {
            codePageReady = true
            break
          }
        }
        const body = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')
        if (isEmailRateLimited(body)) {
          rateLimitHit = { detail: body.slice(0, 240) }
          break
        }
        await sleep(500, options.signal)
      }
      if (rateLimitHit) {
        const detail = rateLimitHit.detail
        report({ phase: 'rate-limited', attempt, email, detail })
        lastReason = 'email rate limited (rotating WARP IP)'
        // Spent egress IP: rotate WARP now, then retry with a new address.
        const warp = await rotateFreebuffIp({ enabled: true })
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
      await page.locator('input[name="code"]').fill(code)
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

      // Logged in. Let the redirect settle, then save the session cookies.
      await page.waitForTimeout(4000)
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
      saveAuthFile(authFile, email, rawCookies)

      let sessionStatus: unknown
      try {
        const res = await page.request.get(`${baseUrl}/api/web/freebuff-session`, { failOnStatusCode: false })
        sessionStatus = await res.json().catch(() => ({ status: res.status() }))
      } catch {}

      report({ phase: 'logged-in', attempt, email })
      await page.close().catch(() => {})
      await context.close().catch(() => {})
      return { ok: true, email, attempts: attempt, authFile, sessionStatus }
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
