import net from 'node:net'

export interface TorHopResult {
  ok: boolean
  output: string
}

const TOR_CONTROL_TIMEOUT_MS = 8_000
const DEFAULT_TOR_WAIT_MS = 11_000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function torControlAddress(): string {
  return process.env.VAPECODE_OPENHOP_TOR_CONTROL?.trim() || '127.0.0.1:9051'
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

function signalNewNym(): Promise<{ ok: boolean; output: string }> {
  const address = parseHostPort(torControlAddress(), 9051)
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
 * Ask an already-running Tor SOCKS client for a fresh exit circuit. We only
 * rotate Tor when configured (VAPECODE_OPENHOP_SOCKS points at 9050/9150 or
 * VAPECODE_OPENHOP_ROTATION=tor); standalone WARP setups keep using Warp.
 */
export async function hopTorOnce(): Promise<TorHopResult> {
  const result = await signalNewNym()
  if (!result.ok) {
    return { ok: false, output: result.output || 'Tor control port did not accept SIGNAL NEWNYM' }
  }
  await sleep(torWaitMs())
  return { ok: true, output: result.output }
}
