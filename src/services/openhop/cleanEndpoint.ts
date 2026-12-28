import { execFile } from 'node:child_process'
import net from 'node:net'
import { getGlobalConfig } from '../../utils/settings/config.js'
import { findWarpCli, getWarpConnectionStatus, runWarpCli } from './warp.js'

/**
 * Clean Cloudflare WARP endpoint switcher, a port of the reference
 * clean_endpoint.py: in restricted countries the default WARP entry point is
 * blocked. Vapecode uses it as a fallback after the normal WARP repair fails:
 * benchmark the known clean endpoints and connect through the fastest one.
 *
 * Switching uses `warp-cli tunnel endpoint set <IP:PORT>`, then key rotation
 * and connect; the endpoint stays until `resetWarpEndpoint` or WARP resets it.
 */

export const KNOWN_CLEAN_ENDPOINTS = [
  // Standard Cloudflare WireGuard (port 2408)
  '162.159.192.1:2408',
  '162.159.192.2:2408',
  '162.159.193.1:2408',
  '162.159.193.5:2408',
  '162.159.195.1:2408',
  '188.114.96.1:2408',
  '188.114.97.1:2408',
  '188.114.98.1:2408',
  '188.114.99.1:2408',
  // Alternative ports used by the reference client (500/4500/1701/854/880)
  '162.159.192.1:500',
  '162.159.193.1:500',
  '188.114.96.1:500',
  '188.114.97.1:500',
  '162.159.192.1:4500',
  '162.159.193.1:4500',
  '188.114.96.1:4500',
  '188.114.97.1:4500',
  '162.159.192.1:1701',
  '162.159.193.1:1701',
  '162.159.192.1:854',
  '162.159.193.1:854',
  '162.159.192.1:880',
  '162.159.193.1:880',
] as const

const PROBE_TIMEOUT_MS = 1_500
const CONNECT_WAIT_MS = 5_000
const CONNECT_POLL_MS = 500

export interface CleanEndpointSnapshot {
  enabled: boolean
  endpoint?: string
  latencyMs?: number
  healedAt?: number
  lastError?: string
}

export interface CleanEndpointResult {
  enabled: boolean
  ok: boolean
  endpoint?: string
  latencyMs?: number
  message: string
}

function envFlag(): boolean | undefined {
  const raw = process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return undefined
}

export function isCleanEndpointEnabled(): boolean {
  const env = envFlag()
  if (env !== undefined) return env
  if (process.env.NODE_ENV === 'test') return false
  try {
    return getGlobalConfig().openhopCleanEndpoint !== false
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** TCP reachability probe used as the fallback when ICMP is blocked. */
export function probeEndpointTcp(endpoint: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<number | undefined> {
  const index = endpoint.lastIndexOf(':')
  const host = (index > 0 ? endpoint.slice(0, index) : endpoint).trim()
  if (!host) return Promise.resolve(undefined)
  const started = Date.now()
  return new Promise(resolve => {
    const socket = net.connect({ host, port: 80 })
    let settled = false
    const finish = (latency: number | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(latency)
    }
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    socket.on('connect', () => finish(Math.max(1, Date.now() - started)))
    socket.on('error', () => finish(undefined))
  })
}

/**
 * Measure round-trip latency to a Cloudflare WARP endpoint in milliseconds.
 * Tries system ping first (ICMP), then a TCP connect fallback, like the
 * reference `test_endpoint_latency`.
 */
export function probeEndpointLatency(
  endpoint: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<number | undefined> {
  const host = endpoint.split(':')[0]?.trim()
  if (!host) return Promise.resolve(undefined)
  const timeoutS = Math.max(0.5, timeoutMs / 1000)
  return new Promise(resolve => {
    const args =
      process.platform === 'win32'
        ? ['-n', '1', '-w', String(Math.max(500, Math.floor(timeoutMs))), host]
        : ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutS))), host]
    execFile('ping', args, { timeout: timeoutMs + 500, windowsHide: true }, async (error, stdout) => {
      if (!error) {
        const match = /time[=<](\d+(?:\.\d+)?)\s*ms/i.exec(String(stdout ?? ''))
        resolve(match ? Math.round(Number(match[1]) * 10) / 10 : 1)
        return
      }
      resolve(await probeEndpointTcp(endpoint, timeoutMs))
    })
  })
}

export type EndpointProbe = (endpoint: string, timeoutMs?: number) => Promise<number | undefined>

/**
 * Benchmark the endpoints concurrently and return the fastest reachable one.
 * `probe` is injectable for tests.
 */
export async function pickFastestEndpoint(
  endpoints: readonly string[] = KNOWN_CLEAN_ENDPOINTS,
  probe: EndpointProbe = probeEndpointLatency,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<{ endpoint: string; latencyMs: number } | undefined> {
  const results: Array<{ endpoint: string; latencyMs: number }> = []
  await Promise.all(
    endpoints.map(async endpoint => {
      try {
        const latency = await probe(endpoint, timeoutMs)
        if (latency !== undefined && Number.isFinite(latency)) {
          results.push({ endpoint, latencyMs: latency })
        }
      } catch {
        // Unreachable endpoints are simply skipped.
      }
    }),
  )
  if (results.length === 0) return undefined
  results.sort((a, b) => a.latencyMs - b.latencyMs)
  return results[0]
}

let snapshot: CleanEndpointSnapshot = { enabled: false }

export function getCleanEndpointSnapshot(): CleanEndpointSnapshot {
  return { ...snapshot, enabled: isCleanEndpointEnabled() }
}

export interface HealEndpointOptions {
  probe?: EndpointProbe
  endpoints?: readonly string[]
  connectWaitMs?: number
  reset?: boolean
}

/**
 * Switch WARP to the fastest reachable clean endpoint and reconnect. When
 * `reset` is true, restore the normal entry point instead (`tunnel endpoint
 * reset`) and reconnect.
 */
export async function healWarpEndpoint(
  options: HealEndpointOptions = {},
): Promise<CleanEndpointResult> {
  if (!findWarpCli()) {
    return { enabled: isCleanEndpointEnabled(), ok: false, message: 'warp-cli not found' }
  }
  const enabled = isCleanEndpointEnabled()
  const waitMs = options.connectWaitMs ?? CONNECT_WAIT_MS
  const waitConnected = async (): Promise<boolean> => {
    const deadline = Date.now() + waitMs
    for (;;) {
      const status = await getWarpConnectionStatus()
      if (status?.connected) return true
      if (Date.now() >= deadline) return false
      await sleep(CONNECT_POLL_MS)
    }
  }

  if (options.reset) {
    await runWarpCli(['tunnel', 'endpoint', 'reset'], 10_000)
    await runWarpCli(['tunnel', 'rotate-keys'], 10_000)
    await runWarpCli(['connect'], 10_000)
    const ok = await waitConnected()
    snapshot = {
      enabled,
      healedAt: Date.now(),
      lastError: ok ? undefined : 'WARP did not reconnect after endpoint reset',
    }
    return {
      enabled,
      ok,
      message: ok ? 'WARP is back on its normal entry point.' : 'WARP did not reconnect after endpoint reset',
    }
  }

  if (!enabled) {
    snapshot = { enabled: false }
    return { enabled: false, ok: false, message: 'clean WARP endpoint is off' }
  }
  const fastest = await pickFastestEndpoint(
    options.endpoints ?? KNOWN_CLEAN_ENDPOINTS,
    options.probe ?? probeEndpointLatency,
  )
  if (!fastest) {
    snapshot = { enabled: true, healedAt: Date.now(), lastError: 'no clean endpoint answered' }
    return { enabled: true, ok: false, message: 'no clean endpoint answered' }
  }
  const setResult = await runWarpCli(['tunnel', 'endpoint', 'set', fastest.endpoint], 10_000)
  if (setResult.code !== 0) {
    snapshot = {
      enabled: true,
      healedAt: Date.now(),
      lastError: `endpoint set failed: ${setResult.output.slice(0, 160)}`,
    }
    return {
      enabled: true,
      ok: false,
      endpoint: fastest.endpoint,
      latencyMs: fastest.latencyMs,
      message: `couldn't set endpoint ${fastest.endpoint}: ${setResult.output.slice(0, 160) || 'warp-cli error'}`,
    }
  }
  await runWarpCli(['tunnel', 'rotate-keys'], 10_000)
  await runWarpCli(['connect'], 10_000)
  const connected = await waitConnected()
  snapshot = {
    enabled: true,
    endpoint: fastest.endpoint,
    latencyMs: fastest.latencyMs,
    healedAt: Date.now(),
    lastError: connected ? undefined : 'WARP did not report connected after switching endpoint',
  }
  return {
    enabled: true,
    ok: connected,
    endpoint: fastest.endpoint,
    latencyMs: fastest.latencyMs,
    message: connected
      ? `WARP is connected through ${fastest.endpoint} (${fastest.latencyMs} ms).`
      : `WARP set to ${fastest.endpoint} but did not report connected`,
  }
}

export function resetCleanEndpointState(): void {
  snapshot = { enabled: false }
}
