import net from 'node:net'

export interface TorHopResult {
  ok: boolean
  output: string
}

const TOR_CONTROL_TIMEOUT_MS = 8_000
const DEFAULT_TOR_WAIT_MS = 11_000
const RELAY_CACHE_TTL_MS = 3_600_000
const MAX_RELAY_RESPONSE_BYTES = 8 * 1024 * 1024

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function torControlAddress(): string {
  return process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim() || '127.0.0.1:9051'
}

/** Control address for an explicit port, preserving an overridden host. */
export function torControlAddressForPort(port: number): string {
  const configured = process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim()
  if (!configured) return `127.0.0.1:${port}`
  const { host } = parseHostPort(configured, 9051)
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`
}

function parsePort(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined
  const port = Number(raw)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined
}

export function parseHostPort(value: string, fallbackPort: number): { host: string; port: number } {
  const trimmed = value.trim()
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    if (close > 1) {
      const host = trimmed.slice(1, close)
      const rest = trimmed.slice(close + 1)
      if (rest === '') return { host, port: fallbackPort }
      if (rest.startsWith(':')) {
        const port = parsePort(rest.slice(1))
        if (port !== undefined) return { host, port }
      }
    }
  }
  const firstColon = trimmed.indexOf(':')
  if (firstColon !== -1 && firstColon !== trimmed.lastIndexOf(':')) {
    const withoutZone = trimmed.split('%')[0]
    if (net.isIP(withoutZone) === 6) return { host: trimmed, port: fallbackPort }
  }
  const index = trimmed.lastIndexOf(':')
  if (index > 0 && firstColon === index) {
    const port = parsePort(trimmed.slice(index + 1))
    if (port !== undefined) return { host: trimmed.slice(0, index), port }
  }
  return { host: trimmed, port: fallbackPort }
}

function torWaitMs(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_TOR_WAIT_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TOR_WAIT_MS
}

/**
 * Minimal Tor control-port probing for the managed Tor lifecycle
 * (torManager.ts). Read-only and best-effort: every helper resolves
 * instead of throwing, and unknown keys simply come back absent.
 */
export interface TorControlInfo {
  pid?: number
  bootstrapProgress?: number
  version?: string
}

function torControlCommand(
  address: string,
  command: string,
  timeoutMs: number,
): Promise<string> {
  const { host, port } = parseHostPort(address, 9051)
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    let output = ''
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(output)
    }
    const timer = setTimeout(finish, timeoutMs)
    socket.on('connect', () => {
      socket.write(`AUTHENTICATE ""\r\n${command}\r\nQUIT\r\n`)
    })
    socket.on('data', chunk => {
      output += chunk.toString()
      if (output.length > 16000) output = output.slice(-16000)
    })
    socket.on('error', finish)
    socket.on('close', finish)
  })
}

export async function probeTorControl(
  address: string = torControlAddress(),
  timeoutMs = TOR_CONTROL_TIMEOUT_MS,
): Promise<TorControlInfo | undefined> {
  const bootstrap = await torControlCommand(address, 'GETINFO status/bootstrap-phase', timeoutMs)
  if (!bootstrap.includes('250')) return undefined
  const info: TorControlInfo = {}
  const progress = bootstrap.match(/BOOTSTRAP PROGRESS=(\d+)/)
  if (progress) info.bootstrapProgress = Number(progress[1])
  const [versionOut, pidOut] = await Promise.all([
    torControlCommand(address, 'GETINFO version', timeoutMs),
    torControlCommand(address, 'GETINFO process/pid', timeoutMs),
  ])
  const version = versionOut.match(/^250-version=([^\r\n]+)/m)
  if (version) info.version = version[1].trim()
  const pid = pidOut.match(/^250-process\/pid=(\d+)/m)
  if (pid) info.pid = Number(pid[1])
  return info
}

/**
 * True only when the Tor answering on the control port is the process
 * our PID file names. Gates anything that would reconfigure Tor
 * (restart, SETCONF): a user's own Tor Browser/system Tor is never
 * ours to touch. Fails closed when the build hides process/pid.
 */
export async function ownsTorControl(
  expectedPid: number | undefined,
  address: string = torControlAddress(),
): Promise<boolean> {
  if (!expectedPid || !Number.isInteger(expectedPid) || expectedPid <= 0) return false
  const info = await probeTorControl(address)
  return info?.pid === expectedPid
}

/**
 * Parse relay IPv4 addresses from a Tor `GETINFO ns/all` answer. A relay
 * line is `r nickname id digest published ip orport dirport`; only the IP
 * (field 5) is kept, deduplicated.
 */
export function parseTorRelayAddresses(output: string): string[] {
  const addrs = new Set<string>()
  for (const line of (output ?? '').split(/\r?\n/)) {
    if (!line.startsWith('r ')) continue
    const parts = line.trim().split(/\s+/)
    const ip = parts[5]
    if (ip && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split('.').every(p => Number(p) <= 255)) {
      addrs.add(ip)
    }
  }
  return [...addrs].sort()
}

/** Control command for large answers (consensus), no 16 KB tail cut. */
function torControlLargeCommand(
  address: string,
  command: string,
  timeoutMs: number,
): Promise<string> {
  const { host, port } = parseHostPort(address, 9051)
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    let output = ''
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(output)
    }
    const timer = setTimeout(finish, timeoutMs)
    socket.on('connect', () => {
      socket.write(`AUTHENTICATE ""\r\n${command}\r\nQUIT\r\n`)
    })
    socket.on('data', chunk => {
      output += chunk.toString()
      if (output.length > MAX_RELAY_RESPONSE_BYTES) {
        output = output.slice(-MAX_RELAY_RESPONSE_BYTES)
      }
      if (/\r?\n250 OK\r?\n/.test(output) || /\r?\n250 OK\s*$/.test(output)) finish()
    })
    socket.on('error', finish)
    socket.on('close', finish)
  })
}

let relayCache: { at: number; addrs: string[] } = { at: 0, addrs: [] }

export function resetTorRelayCache(): void {
  relayCache = { at: 0, addrs: [] }
}

/**
 * IPv4 addresses of every relay the querying Tor knows (GETINFO ns/all),
 * cached for an hour. Callers gate this on owning the Tor control port
 * (torManager.torRelayAddresses). Empty on failure.
 */
export async function getTorRelayAddresses(
  address: string = torControlAddress(),
  maxAgeMs: number = RELAY_CACHE_TTL_MS,
): Promise<string[]> {
  if (relayCache.addrs.length > 0 && Date.now() - relayCache.at < maxAgeMs) {
    return [...relayCache.addrs]
  }
  const output = await torControlLargeCommand(address, 'GETINFO ns/all', 15_000)
  if (!/^250/m.test(output)) return relayCache.addrs.length > 0 ? [...relayCache.addrs] : []
  const addrs = parseTorRelayAddresses(output)
  if (addrs.length > 0) relayCache = { at: Date.now(), addrs }
  return addrs.length > 0 ? [...addrs] : [...relayCache.addrs]
}

const MAX_EXCLUDE_EXIT_NODES = 200

function sanitizeExcludeNode(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (!/^[A-Za-z0-9_.:{}-]+$/.test(trimmed)) return undefined
  return trimmed
}

/**
 * Exclude Tor exit relays for the current session via SETCONF. The
 * ownership gate lives in torManager.setManagedTorExcludeExits; this
 * helper only speaks the protocol. Never SAVECONF: exclusions are
 * session-scoped and must not persist into the user's torrc.
 */
export async function setTorExcludeExitNodes(
  nodes: string[],
  address: string = torControlAddress(),
): Promise<{ ok: boolean; output: string }> {
  const clean = [...new Set(nodes.map(sanitizeExcludeNode).filter((node): node is string => Boolean(node)))]
    .slice(0, MAX_EXCLUDE_EXIT_NODES)
  const value = clean.length > 0 ? clean.join(',') : ''
  const output = await torControlCommand(address, `SETCONF ExcludeExitNodes=${value}`, TOR_CONTROL_TIMEOUT_MS)
  const ok = /(^|\n)250( |$)/.test(output) && output.includes('250 OK')
  return { ok, output: output.trim() || (ok ? 'ExcludeExitNodes updated' : 'Tor control rejected SETCONF') }
}

/** Clear session ExcludeExitNodes (empty SETCONF). */
export async function clearTorExcludeExitNodes(
  address: string = torControlAddress(),
): Promise<{ ok: boolean; output: string }> {
  return setTorExcludeExitNodes([], address)
}

function signalNewNym(addressValue: string = torControlAddress()): Promise<{ ok: boolean; output: string }> {
  const address = parseHostPort(addressValue, 9051)
  return new Promise(resolve => {
    const socket = net.connect({ host: address.host, port: address.port })
    let output = ''
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ ok, output: output.trim() })
    }
    const timer = setTimeout(() => finish(false), TOR_CONTROL_TIMEOUT_MS)
    socket.on('connect', () => {
      socket.write('AUTHENTICATE ""\r\nSIGNAL NEWNYM\r\nQUIT\r\n')
    })
    socket.on('data', chunk => {
      output += chunk.toString()
      if (output.length > 8000) output = output.slice(-8000)
    })
    socket.on('error', error => {
      output += `\n${error.message}`
      finish(false)
    })
    socket.on('close', () => {
      const okLines = (output.match(/^250\b/gm) ?? []).length
      finish(okLines >= 2)
    })
  })
}

/**
 * Rotate Tor to a fresh exit circuit, providing Tor automatically when
 * none is running (the reference OpenHop flow). Chain:
 *   1. NEWNYM on the configured control port (existing external Tor).
 *   2. Ensure managed Tor: reuse a live one, spawn the extracted copy,
 *      or download+verify+extract the pinned bundle on first use
 *      (torManager.ensureManagedTor, spawn-locked), then NEWNYM.
 *   3. Tor Browser control 9151 when its SOCKS 9150 is live (NEWNYM is
 *      a circuit rotation, never a reconfiguration of the user's Tor).
 *   4. Restart only our managed Tor (PID+GETINFO ownership gate) and
 *      NEWNYM the fresh daemon.
 * Each step is best-effort; the original failure is reported if all fail.
 * Tor mode is only entered when configured (VAPECODE_OPENHOP_SOCKS
 * 9050/9150, VAPECODE_OPENHOP_ROTATION=tor, control env, or the OpenHop
 * Tor safety net); standalone WARP setups keep using WARP.
 */
export async function hopTorOnce(): Promise<TorHopResult> {
  const result = await signalNewNym()
  if (result.ok) {
    await sleep(torWaitMs())
    return { ok: true, output: result.output }
  }
  const outputs = [result.output || 'Tor control port did not accept SIGNAL NEWNYM']

  // Automatic managed Tor (download on first use). Dynamic import keeps
  // tor.ts dependency-light at module init; torManager is the only
  // writer of the extracted payload/PID file.
  try {
    const { ensureManagedTor } = await import('./torManager.js')
    const ensured = await ensureManagedTor()
    if (ensured.ok) {
      const retry = await signalNewNym()
      if (retry.ok) {
        await sleep(torWaitMs())
        return { ok: true, output: retry.output }
      }
      outputs.push(retry.output || 'managed Tor control did not accept SIGNAL NEWNYM')
    } else if (ensured.reason) {
      outputs.push(ensured.reason)
    }
  } catch {
    // best effort: continue to the remaining fallbacks
  }

  // Tor Browser fallback: only when 9150 actually answers SOCKS.
  try {
    const { testSocks5Alive, TOR_BROWSER_SOCKS_PORT, TOR_BROWSER_CONTROL_PORT } = await import('./torManager.js')
    if (await testSocks5Alive(TOR_BROWSER_SOCKS_PORT, 1200)) {
      const browser = await signalNewNym(torControlAddressForPort(TOR_BROWSER_CONTROL_PORT))
      if (browser.ok) {
        await sleep(torWaitMs())
        return { ok: true, output: browser.output }
      }
      outputs.push(browser.output || 'Tor Browser control did not accept SIGNAL NEWNYM')
    }
  } catch {
    // best effort
  }

  // Owned-Tor restart: the only destructive step, ownership-gated.
  try {
    const { restartManagedTor } = await import('./torManager.js')
    const restarted = await restartManagedTor()
    if (restarted.ok) {
      const retry = await signalNewNym()
      if (retry.ok) {
        await sleep(torWaitMs())
        return { ok: true, output: retry.output }
      }
      outputs.push(retry.output || 'restarted Tor control did not accept SIGNAL NEWNYM')
    } else if (restarted.reason) {
      outputs.push(restarted.reason)
    }
  } catch {
    // best effort
  }

  return { ok: false, output: outputs.filter(Boolean).join('; ') }
}
