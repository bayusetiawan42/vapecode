// Handler for `vapecode freebuff login`.
import { loginFreebuff } from '../../services/freebuff/index.js'

export interface FreebuffLoginCliOptions {
  attempts?: string
  headless?: boolean
  noRotate?: boolean
}

export async function vapecodeFreebuffLoginHandler(options: FreebuffLoginCliOptions = {}): Promise<void> {
  const attempts = options.attempts ? Number(options.attempts) : undefined
  const result = await loginFreebuff({
    attempts: Number.isFinite(attempts) && attempts! > 0 ? attempts : undefined,
    headless: options.headless,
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
        case 'address':
          process.stdout.write(`[attempt ${event.attempt}] temp.tf (${event.provider}): ${event.email}\n`)
          break
        case 'code-requested':
          process.stdout.write(`[attempt ${event.attempt}] code requested, waiting for inbox...\n`)
          break
        case 'rate-limited':
          process.stdout.write(`[attempt ${event.attempt}] email rate limited — rotating WARP IP\n`)
          break
        case 'code-received':
          process.stdout.write(`[attempt ${event.attempt}] code received\n`)
          break
        case 'verify':
          process.stdout.write(
            `[attempt ${event.attempt}] verify: HTTP ${event.status}${event.error ? ` (${event.error})` : ''}\n`,
          )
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
  if (result.sessionStatus !== undefined) {
    process.stdout.write(`Session status: ${JSON.stringify(result.sessionStatus)}\n`)
  }
  process.exit(0)
}
