// Handlers for `vapecode freebuff login` and `vapecode freebuff models`.
import {
  ensureFreebuffToken,
  FREEBUFF_FALLBACK_MODELS,
  FreebuffApiError,
  getFreebuffCatalogCache,
  loginFreebuff,
  readFreebuffAuthTokenSync,
  refreshFreebuffCatalog,
} from '../../services/freebuff/index.js'

export interface FreebuffLoginCliOptions {
  attempts?: string
  headless?: boolean
  noRotate?: boolean
}

export async function vapecodeFreebuffLoginHandler(options: FreebuffLoginCliOptions = {}): Promise<void> {
  const attempts = options.attempts ? Number(options.attempts) : undefined
  if (options.headless) {
    process.stderr.write('warning: --headless is deprecated and ignored; the sign-in browser is always visible.\n')
  }
  const result = await loginFreebuff({
    attempts: Number.isFinite(attempts) && attempts! > 0 ? attempts : undefined,
    rotateIp: options.noRotate ? false : undefined,
    onProgress: (event) => {
      switch (event.phase) {
        case 'rotate':
          if (event.detail === 'warp-cli not found' || event.detail === 'WARP rotation disabled') {
            process.stdout.write(`[attempt ${event.attempt}] WARP: ${event.detail}\n`)
          } else {
            process.stdout.write(`[attempt ${event.attempt}] WARP rotated: ${event.ok ? 'ok' : 'failed'}\n`)
          }
          break
        case 'browser-opened':
          process.stdout.write(`[attempt ${event.attempt}] Browser opened: ${event.url}\n`)
          break
        case 'address':
          process.stdout.write(`[attempt ${event.attempt}] temp.tf (${event.provider}): ${event.email}\n`)
          break
        case 'email-copied':
          process.stdout.write(`[attempt ${event.attempt}] Email copied to clipboard: ${event.email}\n`)
          break
        case 'otp-copied':
          process.stdout.write(`[attempt ${event.attempt}] Code copied to clipboard: ${event.code}\n`)
          break
        case 'checking-auth':
          process.stdout.write(`[attempt ${event.attempt}] Checking sign-in...\n`)
          break
        case 'challenge':
          process.stdout.write(
            `[attempt ${event.attempt}] Cloudflare verification needed (${event.reason}). Complete it in the browser window.\n`,
          )
          break
        case 'rate-limited':
          process.stdout.write(`[attempt ${event.attempt}] email rate limited — rotating WARP IP\n`)
          break
        case 'code-received':
          process.stdout.write(`[attempt ${event.attempt}] code received\n`)
          break
        case 'retry':
          process.stdout.write(`[attempt ${event.attempt}] retry: ${event.reason}\n`)
          break
        case 'logged-in':
          process.stdout.write(`[attempt ${event.attempt}] logged in as ${event.email}\n`)
          break
      }
    },
  })

  if (!result.ok) {
    process.stderr.write(`error: Freebuff login failed after ${result.attempts} attempt(s): ${result.reason ?? 'unknown'}\n`)
    process.exit(1)
  }
  process.stdout.write(`Saved session: ${result.authFile}\n`)
  if (result.authToken) process.stdout.write('CLI auth token saved.\n')
  if (result.sessionStatus && typeof result.sessionStatus === 'object') {
    const status = result.sessionStatus as any
    const parts = [String(status.status ?? 'unknown')]
    if (status.accessTier) parts.push(status.accessTier)
    if (status.countryBlockReason) parts.push(String(status.countryBlockReason))
    process.stdout.write(`Session: ${parts.join(' · ')}\n`)
  }
  process.exit(0)
}

export async function vapecodeFreebuffModelsHandler(options: { refresh?: boolean } = {}): Promise<void> {
  let token = process.env.FREEBUFF_API_KEY?.trim() || process.env.FREEBUFF_AUTH_TOKEN?.trim() || readFreebuffAuthTokenSync()
  if (!token) {
    // Auto-login (temp.tf browser sign-in) instead of exiting: the
    // catalog refresh needs a token, and ensureFreebuffToken throws the
    // manual remedy when auto-login is disabled (env/test) or fails.
    try {
      token = await ensureFreebuffToken()
    } catch (error: any) {
      process.stderr.write(`error: ${error?.message ?? String(error)}\n`)
      process.exit(1)
    }
  }
  if (options.refresh) {
    try {
      const snapshot = await refreshFreebuffCatalog(token)
      process.stdout.write(`Catalog refreshed: ${snapshot.rows.length} model(s)\n`)
    } catch (error) {
      if (error instanceof FreebuffApiError) {
        process.stderr.write(`error: ${error.message}\n`)
      } else {
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
      }
      process.exit(1)
    }
  }
  const cache = getFreebuffCatalogCache()
  if (cache?.rows.length) {
    for (const row of cache.rows) {
      const access = row.access === 'locked' ? ' [locked]' : ''
      process.stdout.write(`freebuff/${row.key}${access} — ${row.displayName ?? row.key}\n`)
    }
  } else {
    process.stdout.write('No cached Freebuff catalog; showing fallback models. Run with --refresh to fetch.\n')
    for (const model of FREEBUFF_FALLBACK_MODELS) {
      process.stdout.write(`freebuff/${model.id} — ${model.name}\n`)
    }
  }
  process.exit(0)
}
