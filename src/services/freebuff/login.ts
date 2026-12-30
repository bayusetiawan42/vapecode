import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getLatestCode, getNewAddress, type TempTfProvider } from '../../utils/temptf/index.js'
import { setClipboard } from '../../ink/termio/osc.js'
import { createSignal } from '../../utils/signal.js'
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
  | { phase: 'browser-opened'; attempt: number; url: string }
  | { phase: 'address'; attempt: number; email: string; provider: TempTfProvider }
  | { phase: 'email-copied'; attempt: number; email: string }
  | { phase: 'challenge'; attempt: number; reason: string }
  | { phase: 'code-received'; attempt: number; email: string; code: string }
  | { phase: 'otp-copied'; attempt: number; code: string }
  | { phase: 'checking-auth'; attempt: number }
  | { phase: 'rate-limited'; attempt: number; email: string; detail: string }
  | { phase: 'retry'; attempt: number; reason: string }
  | { phase: 'logged-in'; attempt: number; email: string }

/**
 * Transient UI status for an in-flight browser sign-in, consumed by the
 * FreebuffLoginPanel in the REPL. Service code emits; the TUI subscribes.
 * `null` clears. Outside the TUI nobody listens, so the standalone
 * `vapecode freebuff login` command keeps printing guide lines.
 */
export interface FreebuffLoginUiStatus {
  /** Current step line, e.g. "Waiting for the code". */
  verb: string
  /** User-only guide line (next step), shown in the panel. */
  hint: string
  /** temp.tf address for this cycle (Copy button label). */
  email?: string
  /** OTP once the inbox poll found it (Copy button label). */
  code?: string
}
const freebuffLoginStatusChanged = createSignal<[FreebuffLoginUiStatus | null]>()
let currentFreebuffLoginStatus: FreebuffLoginUiStatus | null = null

export function subscribeFreebuffLoginStatus(
  listener: (status: FreebuffLoginUiStatus | null) => void,
): () => void {
  return freebuffLoginStatusChanged.subscribe(listener)
}

export function getFreebuffLoginStatus(): FreebuffLoginUiStatus | null {
  return currentFreebuffLoginStatus
}

function setFreebuffLoginStatus(status: FreebuffLoginUiStatus | null): void {
  currentFreebuffLoginStatus = status
  freebuffLoginStatusChanged.emit(status)
}

/**
 * Commands issued from the login panel buttons (Copy / Open browser / Retry).
 * They land in the same queue the terminal guide keys feed, so panel and
 * CLI shortcut behave identically.
 */
export type FreebuffLoginPanelCommand = 'copy' | 'open' | 'refresh'
const freebuffLoginPanelCommandSignal = createSignal<[FreebuffLoginPanelCommand]>()
const pendingFreebuffLoginPanelCommands: FreebuffLoginPanelCommand[] = []

export function emitFreebuffLoginPanelCommand(command: FreebuffLoginPanelCommand): void {
  pendingFreebuffLoginPanelCommands.push(command)
  freebuffLoginPanelCommandSignal.emit(command)
}

export function subscribeFreebuffLoginPanelCommands(
  listener: (command: FreebuffLoginPanelCommand) => void,
): () => void {
  return freebuffLoginPanelCommandSignal.subscribe(listener)
}

export function drainFreebuffLoginPanelCommands(): FreebuffLoginPanelCommand[] {
  return pendingFreebuffLoginPanelCommands.splice(0, pendingFreebuffLoginPanelCommands.length)
}

export interface FreebuffLoginOptions {
  attempts?: number
  providers?: TempTfProvider[]
  rotateIp?: boolean
  /** @deprecated The real-browser login is always headed. Accepted for CLI compatibility, otherwise ignored. */
  headless?: boolean
  /** How long one login cycle may run before it rotates the IP and starts over. */
  cycleTimeoutMs?: number
  /** @deprecated Alias for `cycleTimeoutMs`, kept for compatibility. */
  challengeTimeoutMs?: number
  /** @deprecated Inbox polling now runs for the whole cycle. Accepted for compatibility, otherwise ignored. */
  codeTimeoutMs?: number
  /**
   * Browser egress proxy for the sign-in Chrome. `undefined` uses
   * `VAPECODE_FREEBUFF_PROXY` or the local WARP SOCKS proxy when reachable;
   * `false` (or env `direct`/`0`/`off`/`none`) keeps the browser direct.
   */
  proxy?: string | false
  profileDir?: string
  authFile?: string
  baseUrl?: string
  onProgress?: (event: FreebuffLoginProgress) => void
  signal?: AbortSignal
  /**
   * Test seams. Production defaults spawn the system browser, copy via the
   * shared clipboard helper, and read keys from process.stdin.
   */
  browserFactory?: (params: {
    profileDir: string
    proxyServer?: string
    baseUrl: string
    signal?: AbortSignal
  }) => Promise<FreebuffBrowserSession>
  copyFn?: (text: string) => Promise<void>
  input?: FreebuffKeyInput
  output?: { write(text: string): unknown }
  /** Test seam for the temp.tf client (offline suites inject a local server). */
  tempTfBaseUrl?: string
  /** Test seam for the Codebuff API base (offline suites inject a local server). */
  codebuffBaseUrl?: string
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
const CYCLE_TIMEOUT_MS = 10 * 60_000
const COOKIE_POLL_MS = 1000
const INBOX_POLL_MS = 1000
const BODY_POLL_MS = 3000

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

const DEFAULT_FREEBUFF_WARP_PROXY = '127.0.0.1:40000'

/**
 * Normalize a browser proxy setting for Chromium's `--proxy-server` flag.
 * Accepts a full proxy URL (`socks5://host:port`, `http://...`) or a bare
 * `host:port` (treated as SOCKS5, which is what the local WARP proxy speaks).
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

// ---------------------------------------------------------------------------
// Real-browser session over the Chrome DevTools Protocol
// ---------------------------------------------------------------------------

export interface FreebuffKeyInput {
  isTTY?: boolean
  isRaw?: boolean
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  setRawMode?: (mode: boolean) => void
  resume?: () => void
  pause?: () => void
}

/**
 * The live sign-in browser. CDP is used passively: cookie reads, navigation,
 * focus, and clicks on the authenticated Codebuff consent page only. The
 * freebuff.com login page and any Cloudflare/Turnstile challenge on it stay
 * entirely in the user's hands.
 */
export interface FreebuffBrowserSession {
  cookies(): Promise<FreebuffCookie[]>
  setCookie(cookie: {
    name: string
    value: string
    domain: string
    path: string
    secure?: boolean
    httpOnly?: boolean
    sameSite?: string
  }): Promise<void>
  navigate(url: string): Promise<void>
  evaluate<T = unknown>(expression: string): Promise<T | undefined>
  bodyText(): Promise<string>
  focus(): Promise<void>
  clickButtonByText(patterns: RegExp[]): Promise<boolean>
  close(): Promise<void>
}

interface CdpPending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class FreebuffCdpClient {
  private seq = 0
  private pending = new Map<number, CdpPending>()
  private socket: WebSocket | undefined
  onClose?: (error?: Error) => void

  async connect(url: string): Promise<void> {
    const socket = new WebSocket(url)
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to the browser DevTools socket')), 15_000)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Could not connect to the browser DevTools socket'))
      }, { once: true })
    })
    socket.addEventListener('message', (event: any) => {
      let msg: any
      try {
        msg = JSON.parse(String(event.data ?? ''))
      } catch {
        return
      }
      if (typeof msg?.id !== 'number') return
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(`CDP error: ${msg.error.message ?? 'unknown error'}`))
      else entry.resolve(msg.result)
    })
    socket.addEventListener('close', () => {
      const error = new Error('Browser DevTools socket closed')
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(error)
      }
      this.pending.clear()
      this.onClose?.(error)
    })
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Browser DevTools socket is not connected'))
    }
    const id = ++this.seq
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out`))
      }, 15_000)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        socket.send(JSON.stringify(payload))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    try {
      this.socket?.close()
    } catch {}
    this.socket = undefined
  }
}

function findSystemBrowserExecutable(): string | undefined {
  const override = process.env.VAPECODE_FREEBUFF_BROWSER?.trim()
  if (override && existsSync(override)) return override
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = process.env['LOCALAPPDATA'] || join(homedir(), 'AppData', 'Local')
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    )
  }
  return candidates.find((candidate) => existsSync(candidate))
}

async function probeDevToolsWs(port: number, timeoutMs = 600): Promise<string | undefined> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return undefined
    const body = (await res.json().catch(() => null)) as { webSocketDebuggerUrl?: string } | null
    return typeof body?.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : undefined
  } catch {
    return undefined
  }
}

async function waitForDevToolsWs(child: ChildProcess, isExited: () => boolean): Promise<string> {
  let buffered = ''
  const fromStderr = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 15_000)
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString()
      const match = buffered.match(/DevTools listening on (ws:\/\/\S+)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    }
    child.stderr?.on('data', onData)
    child.once('error', () => {
      clearTimeout(timer)
      resolve(undefined)
    })
    child.once('exit', () => {
      // Fall through to the /json/version probe below.
      clearTimeout(timer)
      resolve(undefined)
    })
  })
  if (fromStderr) return fromStderr
  for (const port of [9222, 9223, 9224, 9225]) {
    if (isExited()) break
    const ws = await probeDevToolsWs(port)
    if (ws) return ws
  }
  const tail = buffered.trim().split(/\r?\n/).slice(-3).join(' | ')
  throw new Error(
    `Could not find the browser DevTools endpoint${tail ? ` (browser said: ${tail.slice(0, 300)})` : ''}. ` +
      'Make sure no other window is using the Freebuff browser profile, then press r to retry.',
  )
}

function mapCdpCookies(raw: any[]): FreebuffCookie[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((cookie) => cookie && typeof cookie.name === 'string')
    .map((cookie) => ({
      name: String(cookie.name),
      value: String(cookie.value ?? ''),
      domain: String(cookie.domain ?? ''),
      path: String(cookie.path ?? '/'),
      ...(typeof cookie.expires === 'number' && cookie.expires > 0 ? { expires: cookie.expires } : {}),
      ...(cookie.httpOnly ? { httpOnly: true } : {}),
      ...(cookie.secure ? { secure: true } : {}),
      ...(typeof cookie.sameSite === 'string' && cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    }))
}

async function launchFreebuffBrowser(params: {
  profileDir: string
  proxyServer?: string
  baseUrl: string
  signal?: AbortSignal
}): Promise<FreebuffBrowserSession> {
  const executable = findSystemBrowserExecutable()
  if (!executable) {
    throw new Error(
      'No Chrome or Edge browser was found. Install Google Chrome, or set VAPECODE_FREEBUFF_BROWSER to the browser executable.',
    )
  }
  const loginUrl = `${params.baseUrl.replace(/\/+$/, '')}/login`
  const args = [
    `--user-data-dir=${params.profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--window-size=1280,900',
    ...(params.proxyServer ? [`--proxy-server=${params.proxyServer}`] : []),
    loginUrl,
  ]
  const child = spawn(executable, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  })
  let exited = false
  child.once('exit', () => {
    exited = true
  })
  const wsUrl = await waitForDevToolsWs(child, () => exited).catch((error) => {
    void killFreebuffBrowserProcess(child).catch(() => {})
    throw error
  })
  const client = new FreebuffCdpClient()
  await client.connect(wsUrl).catch(async (error) => {
    await killFreebuffBrowserProcess(child).catch(() => {})
    throw error
  })
  // Attach to the page target that holds the login URL (fallback: first
  // page). The freshly spawned browser may need a moment before its page
  // target exists, so poll briefly instead of failing on the first read.
  // Note the wire shape: Target.getTargets returns { targetInfos: [...] }.
  const targetDeadline = Date.now() + 15_000
  let pageTarget: { targetId: string; type: string; url?: string } | undefined
  while (Date.now() < targetDeadline) {
    const result = await client
      .send<{ targetInfos?: Array<{ targetId: string; type: string; url?: string }> }>('Target.getTargets')
      .catch(() => undefined)
    const targets = Array.isArray(result?.targetInfos) ? result.targetInfos : []
    pageTarget =
      targets.find((t) => t.type === 'page' && String(t.url ?? '').includes('/login')) ??
      targets.find((t) => t.type === 'page')
    if (pageTarget?.targetId) break
    if (params.signal?.aborted) break
    await sleep(250).catch(() => {})
  }
  if (!pageTarget?.targetId) {
    await killFreebuffBrowserProcess(child).catch(() => {})
    client.close()
    throw new Error('The browser did not expose a page target. Press r to reopen it.')
  }
  const { sessionId } = await client.send<{ sessionId: string }>('Target.attachToTarget', {
    targetId: pageTarget.targetId,
    flatten: true,
  })
  await client.send('Page.enable', {}, sessionId).catch(() => {})
  await client.send('Runtime.enable', {}, sessionId).catch(() => {})
  await client.send('Network.enable', {}, sessionId).catch(() => {})

  const api: FreebuffBrowserSession = {
    async cookies() {
      // Browser-level read: Storage.getCookies needs no session and returns
      // every cookie in the profile, including httpOnly session cookies.
      const result = await client.send<{ cookies?: any[] }>('Storage.getCookies').catch(() => ({ cookies: [] }))
      return mapCdpCookies(result?.cookies ?? [])
    },
    async setCookie(cookie) {
      await client.send('Network.setCookie', { ...cookie }, sessionId)
    },
    async navigate(url) {
      await client.send('Page.navigate', { url }, sessionId)
    },
    async evaluate(expression) {
      const result = await client.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
        'Runtime.evaluate',
        { expression, returnByValue: true },
        sessionId,
      )
      if (result?.exceptionDetails) return undefined
      return result?.result?.value
    },
    async bodyText() {
      const text = await api.evaluate<string>('document.body ? document.body.innerText : ""')
      return typeof text === 'string' ? text : ''
    },
    async focus() {
      await client.send('Page.bringToFront', {}, sessionId).catch(() => {})
      await client.send('Target.activateTarget', { targetId: pageTarget.targetId }).catch(() => {})
    },
    async clickButtonByText(patterns) {
      const expression = `(() => {
        const wanted = ${JSON.stringify(patterns.map((pattern) => pattern.source))};
        const flags = ${JSON.stringify(patterns.map((pattern) => pattern.flags))};
        const candidates = Array.from(document.querySelectorAll('button, a, [role="button"]'));
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i];
          const text = (el.textContent || '').trim();
          if (!text) continue;
          for (let j = 0; j < wanted.length; j++) {
            const re = new RegExp(wanted[j], flags[j] || '');
            // Only the authenticated Codebuff consent page is navigated to
            // before this runs; login/Turnstile pages are never clicked.
            if (re.test(text)) { el.click(); return text; }
            if (re.test(el.getAttribute('aria-label') || '')) { el.click(); return text; }
          }
        }
        return null;
      })()`
      const clicked = await api.evaluate<string | null>(expression)
      return typeof clicked === 'string' && clicked.length > 0
    },
    async close() {
      await client.send('Browser.close').catch(() => {})
      client.close()
      await killFreebuffBrowserProcess(child)
    },
  }
  return api
}

function killFreebuffBrowserProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve()
    const done = () => resolve()
    child.once('exit', done)
    const timer = setTimeout(done, 4000)
    timer.unref?.()
    try {
      child.kill()
    } catch {}
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => {})
      killer.on('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    }
  })
}

// ---------------------------------------------------------------------------
// CLI token exchange (Codebuff consent page only — never the login page)
// ---------------------------------------------------------------------------

/**
 * Exchange the browser's NextAuth session for a Codebuff CLI bearer token.
 * codebuff.com accepts the same session cookie; the CLI device-auth page
 * (`/login?auth_code=...` -> `/onboard` -> Approve) then mints `authToken`,
 * which is what `/api/v1/chat/completions` and `/api/v1/freebuff/*` accept.
 * Consent clicks happen only after navigating to the Codebuff loginUrl.
 */
export async function exchangeFreebuffCliToken(params: {
  browser: FreebuffBrowserSession
  cookies: FreebuffCookie[]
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

  const session = params.cookies.find((cookie) => cookie.name.includes('next-auth.session-token'))
  if (!session) throw new Error('No NextAuth session cookie to exchange')
  for (const domain of ['www.codebuff.com', 'codebuff.com']) {
    await params.browser.setCookie({
      name: session.name,
      value: session.value,
      domain,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    })
  }

  await params.browser.navigate(code.loginUrl)
  await sleep(2500, params.signal).catch(() => {})
  if (await params.browser.clickButtonByText([/^Continue as/i, /^Continue$/i])) {
    await sleep(2500, params.signal).catch(() => {})
  }
  if (await params.browser.clickButtonByText([/^Approve$/i])) {
    await sleep(2500, params.signal).catch(() => {})
  }

  const deadline = Date.now() + 30_000
  let authToken: string | undefined
  let userId: string | undefined
  while (Date.now() < deadline) {
    const search = new URLSearchParams({
      fingerprintId,
      fingerprintHash: code.fingerprintHash,
      expiresAt: String(code.expiresAt ?? ''),
    })
    const res = await fetch(`${codebuffBase}/api/auth/cli/status?${search}`, {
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

// ---------------------------------------------------------------------------
// Human-in-the-loop sign-in
// ---------------------------------------------------------------------------

const FREEBUFF_LOGIN_TTY_REMEDY =
  'Freebuff sign-in needs an interactive terminal (this run is piped or has no terminal).\n' +
  'Run `vapecode freebuff login` in a normal terminal instead.'

/**
 * The guide keys need a free keyboard. Inside the REPL/TUI stdin is already
 * in raw mode and owned by Ink: stealing it would corrupt the prompt, so
 * the login proceeds without keys (clipboard + automatic OTP copy + cookie
 * watch still run) instead of failing. Only a genuinely non-interactive
 * run (pipe, no TTY) cannot do a human-guided browser sign-in at all.
 */
function freebuffGuideMode(options: FreebuffLoginOptions): 'keys' | 'no-keys' {
  const input = options.input ?? (process.stdin as unknown as FreebuffKeyInput)
  const output = options.output ?? process.stdout
  const inputTty = input.isTTY === true
  const outputTty = (output as { isTTY?: boolean }).isTTY === true || options.output !== undefined
  if (!inputTty || !outputTty) {
    throw new Error(FREEBUFF_LOGIN_TTY_REMEDY)
  }
  return input.isRaw === true ? 'no-keys' : 'keys'
}

type FreebuffGuideKey = 'copy' | 'open' | 'refresh' | 'check' | 'cancel' | 'other'

function decodeFreebuffGuideKey(chunk: Buffer | string): FreebuffGuideKey {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
  if (text.includes('\x03') || text.includes('\x1b')) return 'cancel'
  if (text.includes('\r') || text.includes('\n')) return 'check'
  const first = text.trim().toLowerCase()
  if (first.startsWith('c')) return 'copy'
  if (first.startsWith('o')) return 'open'
  if (first.startsWith('r')) return 'refresh'
  return 'other'
}

async function defaultCopyToClipboard(text: string, writeSequence = true): Promise<void> {
  const sequence = await setClipboard(text)
  // The OSC52/DCS sequence is terminal control output: safe for the
  // standalone CLI, but inside the Ink REPL it would corrupt the frame.
  // Native clipboard utilities have already fired by then.
  if (sequence && writeSequence) process.stdout.write(sequence)
}

interface FreebuffCycleState {
  email: string
  code?: string
  sessionCookie?: FreebuffCookie
  rateLimited?: string
}

/**
 * Sign in to freebuff.com with a disposable temp.tf address, guided by a
 * human in a real browser: the app copies the email (then the OTP) to the
 * clipboard, polls the inbox, and watches for the session cookie. Any
 * failure rotates the WARP IP and starts a fresh cycle.
 */
export async function loginFreebuff(
  options: FreebuffLoginOptions = {},
): Promise<FreebuffLoginResult> {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const envAttempts = Number(process.env.VAPECODE_FREEBUFF_MAX_ATTEMPTS)
  const maxAttempts = Math.max(
    1,
    options.attempts ?? (Number.isFinite(envAttempts) && envAttempts > 0 ? envAttempts : DEFAULT_ATTEMPTS),
  )
  const providers = options.providers?.length ? options.providers : DEFAULT_PROVIDERS
  const authFile = options.authFile ?? freebuffAuthFile()
  const profileDir = options.profileDir ?? freebuffProfileDir()
  const cycleTimeoutMs =
    options.cycleTimeoutMs ??
    options.challengeTimeoutMs ??
    (Number.isFinite(Number(process.env.VAPECODE_FREEBUFF_CYCLE_TIMEOUT_MS))
      ? Number(process.env.VAPECODE_FREEBUFF_CYCLE_TIMEOUT_MS)
      : Number.isFinite(Number(process.env.VAPECODE_FREEBUFF_CHALLENGE_TIMEOUT_MS))
        ? Number(process.env.VAPECODE_FREEBUFF_CHALLENGE_TIMEOUT_MS)
        : CYCLE_TIMEOUT_MS)
  const report = (event: FreebuffLoginProgress) => options.onProgress?.(event)
  const signal = options.signal
  const launchBrowser = options.browserFactory ?? launchFreebuffBrowser
  const input = options.input ?? (process.stdin as unknown as FreebuffKeyInput)
  const output = options.output ?? process.stdout
  const guideMode = freebuffGuideMode(options)
  const copyToClipboard =
    options.copyFn ?? ((text: string) => defaultCopyToClipboard(text, guideMode !== 'no-keys'))
  // In the REPL (no-keys) raw stdout writes corrupt Ink's rendering — the
  // same information goes to the spinner verb + notification hint instead.
  // The standalone CLI terminal keeps the printed guide lines.
  const writeGuide = (line: string) => {
    if (guideMode === 'no-keys') return
    try {
      output.write(`${line}\n`)
    } catch {}
  }
  const setStatus = (status: FreebuffLoginUiStatus | null) => {
    if (guideMode === 'no-keys') setFreebuffLoginStatus(status)
  }

  mkdirSync(freebuffRootDir(), { recursive: true })
  mkdirSync(profileDir, { recursive: true })

  const proxy = await resolveFreebuffLoginProxy(options.proxy)

  let lastReason = 'login failed'
  let keyHandler: ((chunk: Buffer | string) => void) | undefined
  let rawEnabledHere = false
  let cancelled = false
  const guideKeys: Array<{ key: FreebuffGuideKey; attempt: number }> = []

  const enableGuideKeys = () => {
    if (guideMode === 'no-keys' || keyHandler) return
    keyHandler = (chunk) => {
      const key = decodeFreebuffGuideKey(chunk)
      if (key === 'cancel') cancelled = true
      if (key !== 'other') guideKeys.push({ key, attempt: currentAttempt })
    }
    try {
      input.setRawMode?.(true)
      rawEnabledHere = true
    } catch {}
    input.on('data', keyHandler)
    input.resume?.()
  }
  const disableGuideKeys = () => {
    if (keyHandler) {
      try {
        input.off('data', keyHandler)
      } catch {}
      keyHandler = undefined
    }
    if (rawEnabledHere) {
      try {
        input.setRawMode?.(false)
      } catch {}
      rawEnabledHere = false
    }
  }

  let currentAttempt = 0
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      currentAttempt = attempt
      if (signal?.aborted || cancelled) {
        return { ok: false, attempts: attempt - 1, authFile, reason: 'Login cancelled' }
      }
      const provider = providers[(attempt - 1) % providers.length]!

      let email: string
      try {
        email = await getNewAddress({
          provider,
          plus: true,
          dot: false,
          ...(options.tempTfBaseUrl ? { baseUrl: options.tempTfBaseUrl } : {}),
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error)
        report({ phase: 'retry', attempt, reason: lastReason })
        await sleep(1000, signal).catch(() => {})
        continue
      }
      report({ phase: 'address', attempt, email, provider })
      setStatus({
        verb: 'Opening browser',
        hint: 'Freebuff sign-in: a browser window will open. Paste the copied email there and finish any human check in the browser.',
        email,
      })
      const startedAt = new Date(Date.now() - 2000).toISOString()
      const state: FreebuffCycleState = { email }

      let browser: FreebuffBrowserSession | undefined
      try {
        browser = await launchBrowser({
          profileDir,
          ...(proxy?.server ? { proxyServer: proxy.server } : {}),
          baseUrl,
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error)
        report({ phase: 'retry', attempt, reason: lastReason })
        if (attempt < maxAttempts) {
          await rotateCycleIp(attempt, options, report)
        }
        continue
      }

      try {
        report({ phase: 'browser-opened', attempt, url: `${baseUrl}/login` })
        writeGuide(`[attempt ${attempt}] Browser opened at ${baseUrl}/login`)
        writeGuide(`[attempt ${attempt}] Paste the copied email into the browser and finish any human check there.`)
        writeGuide(
          guideMode === 'keys'
            ? `[attempt ${attempt}] Keys: c copy again · o focus browser · r restart cycle · Enter re-check · Esc cancel`
            : `[attempt ${attempt}] Complete the sign-in in the browser window; email and code are copied to your clipboard automatically.`,
        )
        enableGuideKeys()

        await copyToClipboard(email).catch(() => {})
        report({ phase: 'email-copied', attempt, email })
        writeGuide(`[attempt ${attempt}] Email copied to clipboard: ${email}`)
        setStatus({
          verb: 'Waiting for sign-in in the browser',
          hint: `Email is on your clipboard: ${email}. Paste it in the browser and finish any human check there.`,
          email,
        })

        const cycleDeadline = Date.now() + cycleTimeoutMs
        // The persistent profile may already hold a previous session. Only a
        // session cookie that appears/changes after this cycle starts counts
        // as this sign-in succeeding; the remembered account alone does not.
        const baselineSessions = new Map(
          (await browser.cookies().catch(() => [] as FreebuffCookie[]))
            .filter((cookie) => cookie.name.includes('next-auth.session-token'))
            .map((cookie) => [`${cookie.name}@${cookie.domain}`, cookie.value]),
        )
        let lastInboxPollAt = 0
        let lastCookiePollAt = 0
        let lastBodyPollAt = 0
        let lastChallengeReason: string | undefined
        let forceCheckRequested = false
        let refreshRequested = false

        while (Date.now() < cycleDeadline) {
          if (signal?.aborted || cancelled) throw new Error('Login cancelled')
          // Panel buttons feed the same queue as the terminal guide keys.
          for (const command of drainFreebuffLoginPanelCommands()) {
            guideKeys.push({ key: command, attempt })
          }
          while (guideKeys.length) {
            const { key } = guideKeys.shift()!
            if (key === 'copy') {
              const value = state.code ?? state.email
              await copyToClipboard(value).catch(() => {})
              writeGuide(`[attempt ${attempt}] Copied: ${value}`)
            } else if (key === 'open') {
              await browser.focus().catch(() => {})
              writeGuide(`[attempt ${attempt}] Browser focused.`)
            } else if (key === 'refresh') {
              refreshRequested = true
            } else if (key === 'check') {
              forceCheckRequested = true
            }
          }
          if (refreshRequested) {
            lastReason = 'cycle restarted (refresh)'
            break
          }

          const now = Date.now()
          if (now - lastCookiePollAt >= COOKIE_POLL_MS || forceCheckRequested) {
            lastCookiePollAt = now
            const cookies = await browser.cookies().catch(() => [] as FreebuffCookie[])
            const session = cookies.find(
              (cookie) =>
                cookie.name.includes('next-auth.session-token') &&
                cookie.domain.includes('freebuff') &&
                baselineSessions.get(`${cookie.name}@${cookie.domain}`) !== cookie.value,
            )
            if (session) {
              state.sessionCookie = session
              break
            }
            if (forceCheckRequested) {
              forceCheckRequested = false
              report({ phase: 'checking-auth', attempt })
              writeGuide(`[attempt ${attempt}] No session cookie yet. Finish signing in in the browser, or press r to restart.`)
            }
          }

          if (!state.code && now - lastInboxPollAt >= INBOX_POLL_MS) {
            lastInboxPollAt = now
            try {
              const match = await getLatestCode(email, {
                since: startedAt,
                ...(options.tempTfBaseUrl ? { baseUrl: options.tempTfBaseUrl } : {}),
              })
              if (match) {
                state.code = match.code
                report({ phase: 'code-received', attempt, email, code: match.code })
                await copyToClipboard(match.code).catch(() => {})
                report({ phase: 'otp-copied', attempt, code: match.code })
                writeGuide(`[attempt ${attempt}] Code copied to clipboard: ${match.code}`)
                setStatus({
                  verb: 'Waiting for the code',
                  hint: `Code is on your clipboard: ${match.code}. Paste it in the browser to finish signing in.`,
                  email,
                  code: match.code,
                })
              }
            } catch {
              // Transient temp.tf errors keep polling for the whole cycle.
            }
          }

          if (now - lastBodyPollAt >= BODY_POLL_MS) {
            lastBodyPollAt = now
            const bodyText = await browser.bodyText().catch(() => '')
            if (isEmailRateLimited(bodyText)) {
              state.rateLimited = bodyText.slice(0, 240)
              break
            }
            const challengeReason = freebuffCloudflareChallengeReason({
              url: `${baseUrl}/login`,
              title: '',
              bodyText,
              html: bodyText,
            })
            if (challengeReason && challengeReason !== lastChallengeReason) {
              lastChallengeReason = challengeReason
              await browser.focus().catch(() => {})
              report({ phase: 'challenge', attempt, reason: challengeReason })
              writeGuide(`[attempt ${attempt}] Cloudflare verification is on screen (${challengeReason}). Complete it in the browser.`)
              setStatus({
                verb: 'Waiting for browser verification',
                hint: `Cloudflare verification is on screen (${challengeReason}). Complete it in the browser window; sign-in continues automatically.`,
                email,
                ...(state.code ? { code: state.code } : {}),
              })
            } else if (!challengeReason) {
              lastChallengeReason = undefined
            }
          }

          await sleep(250, signal).catch(() => {})
        }

        if (signal?.aborted || cancelled) throw new Error('Login cancelled')

        if (state.rateLimited) {
          report({ phase: 'rate-limited', attempt, email, detail: state.rateLimited })
          lastReason = 'email rate limited (rotating WARP IP)'
          report({ phase: 'retry', attempt, reason: lastReason })
          await browser.close().catch(() => {})
          browser = undefined
          if (attempt < maxAttempts) await rotateCycleIp(attempt, options, report)
          continue
        }

        if (!state.sessionCookie) {
          lastReason = refreshRequested
            ? 'cycle restarted (refresh)'
            : `sign-in did not complete within ${Math.round(cycleTimeoutMs / 1000)}s`
          report({ phase: 'retry', attempt, reason: lastReason })
          await browser.close().catch(() => {})
          browser = undefined
          if (attempt < maxAttempts) await rotateCycleIp(attempt, options, report)
          continue
        }

        report({ phase: 'checking-auth', attempt })
        setStatus({ verb: 'Finishing sign-in', hint: 'Signed in. Finishing the connection, this takes a moment.' })
        let cliToken: FreebuffCliToken | undefined
        let tokenError: string | undefined
        try {
          const allCookies = await browser.cookies().catch(() => [] as FreebuffCookie[])
          cliToken = await exchangeFreebuffCliToken({
            browser,
            cookies: allCookies,
            freebuffBaseUrl: baseUrl,
            ...(options.codebuffBaseUrl ? { codebuffBaseUrl: options.codebuffBaseUrl } : {}),
            ...(signal ? { signal } : {}),
          })
        } catch (error) {
          tokenError = error instanceof Error ? error.message : String(error)
        }

        const rawCookies = (await browser.cookies().catch(() => [] as FreebuffCookie[])).filter((cookie) =>
          cookie.domain.includes('freebuff'),
        )
        let sessionStatus: unknown
        try {
          const cookieHeader = rawCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
          const res = await fetch(`${baseUrl}/api/web/freebuff-session`, {
            headers: { cookie: cookieHeader, accept: 'application/json' },
            ...(signal ? { signal } : {}),
          })
          sessionStatus = await res.json().catch(() => ({ status: res.status }))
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
          await browser.close().catch(() => {})
          browser = undefined
          if (attempt < maxAttempts) await rotateCycleIp(attempt, options, report)
          continue
        }

        report({ phase: 'logged-in', attempt, email })
        await browser.close().catch(() => {})
        browser = undefined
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
        if (browser) await browser.close().catch(() => {})
        browser = undefined
        if (signal?.aborted || cancelled) break
        if (attempt < maxAttempts) await rotateCycleIp(attempt, options, report)
      } finally {
        if (browser) await browser.close().catch(() => {})
      }
    }

    return { ok: false, attempts: maxAttempts, authFile, reason: cancelled ? 'Login cancelled' : lastReason }
  } finally {
    disableGuideKeys()
    setFreebuffLoginStatus(null)
  }
}

async function rotateCycleIp(
  attempt: number,
  options: FreebuffLoginOptions,
  report: (event: FreebuffLoginProgress) => void,
): Promise<void> {
  const warp = await rotateFreebuffIp({ enabled: options.rotateIp !== false })
  report({ phase: 'rotate', attempt, ok: warp.ok, detail: warp.output.slice(0, 200) })
}

/**
 * Auto-login gate for the request path. `loginFreebuff` is the human-guided
 * browser sign-in; this helper only decides WHEN to run it:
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
