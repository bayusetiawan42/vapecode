import { findWarpCli, hopWarpOnce } from '../openhop/warp.js'

export interface FreebuffWarpResult {
  /** True when a rotation was actually attempted. */
  attempted: boolean
  ok: boolean
  output: string
}

/**
 * Rotate the public IP through Cloudflare WARP before a Freebuff sign-in
 * attempt, reusing the existing OpenHop WARP helpers. Disable with
 * `VAPECODE_FREEBUFF_WARP=0`. Never throws.
 */
export async function rotateFreebuffIp(
  options: { enabled?: boolean } = {},
): Promise<FreebuffWarpResult> {
  if (options.enabled === false || process.env.VAPECODE_FREEBUFF_WARP === '0') {
    return { attempted: false, ok: false, output: 'WARP rotation disabled' }
  }
  if (!findWarpCli()) {
    return { attempted: false, ok: false, output: 'warp-cli not found' }
  }
  try {
    const result = await hopWarpOnce()
    return { attempted: true, ok: result.ok, output: result.output }
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    }
  }
}
