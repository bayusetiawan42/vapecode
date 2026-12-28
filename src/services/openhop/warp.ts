import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export interface WarpHopResult {
  ok: boolean
  output: string
}

const WARP_COMMAND_TIMEOUT_MS = 20_000
const WARP_CONNECT_TIMEOUT_MS = 45_000
const WARP_REPAIR_WAIT_MS = 10_000
const WARP_POST_CONNECT_SETTLE_MS = 1_500
const WARP_STATUS_POLL_MS = 300
const WARP_PROXY_PORT = 40000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function warpPostConnectSettleMs(): number {
  const raw = process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS?.trim()
  if (!raw) return WARP_POST_CONNECT_SETTLE_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : WARP_POST_CONNECT_SETTLE_MS
}

const WARP_FAST_POLL_TIMEOUT_MS = 15_000
const WARP_FAST_SETTLE_MS = 500
const WARP_FAST_RECONNECT_SLEEP_MS = 250

type WarpFastHopMode = 'keys' | 'reconnect' | 'both'

function warpFastHopModeFromEnv(): WarpFastHopMode | '0' | undefined {
  const raw = process.env.VAPECODE_OPENHOP_FAST_HOP?.trim().toLowerCase()
  if (!raw) return undefined
  if (raw === '0' || raw === 'off' || raw === 'false' || raw === 'disabled') return '0'
  if (raw === 'keys' || raw === 'reconnect' || raw === 'both') return raw
  return undefined
}

export function fastHopEnabled(): boolean {
  return warpFastHopModeFromEnv() !== '0'
}

function warpRepairWaitMs(): number {
  const raw = process.env.VAPECODE_WARP_REPAIR_WAIT_MS?.trim()
  if (!raw) return WARP_REPAIR_WAIT_MS
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : WARP_REPAIR_WAIT_MS
}

export function findWarpCli(): string | undefined {
  const override = process.env.VAPECODE_WARP_CLI?.trim() || process.env.WARP_CLI?.trim()
  if (override) return override

  const candidates: string[] = []
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = process.env.LOCALAPPDATA
    candidates.push(
      join(programFiles, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
      join(programFilesX86, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
    )
    if (localAppData) {
      candidates.push(join(localAppData, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli',
      '/usr/local/bin/warp-cli',
      '/opt/homebrew/bin/warp-cli',
    )
  } else {
    candidates.push(
      '/usr/bin/warp-cli',
      '/bin/warp-cli',
      '/usr/local/bin/warp-cli',
      '/opt/cloudflare-warp/bin/warp-cli',
    )
  }
  candidates.push(join(homedir(), '.local', 'bin', 'warp-cli'))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  const pathEntries = (process.env.PATH || '').split(delimiter).filter(Boolean)
  const names =
    process.platform === 'win32' ? ['warp-cli.exe', 'warp-cli.cmd'] : ['warp-cli']
  for (const dir of pathEntries) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function quoteWindowsCommandArgument(value: string): string {
  if (/[\0\r\n"%]/.test(value)) {
    throw new Error('Invalid WARP command argument')
  }
  if (value.length > 0 && !/[\s&|<>^(),;!]/.test(value)) return value
  return `"${value}"`
}

function spawnWarpProcess(file: string, args: string[]): ChildProcess {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const comspec = process.env.ComSpec?.trim() || 'cmd.exe'
    const commandLine = `"${[file, ...args]
      .map(quoteWindowsCommandArgument)
      .join(' ')}"`
    return spawn(comspec, ['/d', '/s', '/c', commandLine], {
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  return spawn(file, args, {
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill()
    } catch {
      // Process already exited.
    }
    return Promise.resolve()
  }
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const taskkillPath = join(systemRoot, 'System32', 'taskkill.exe')
    const taskkill = existsSync(taskkillPath) ? taskkillPath : 'taskkill'
    return new Promise(resolve => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
        killer.once('error', () => {
          try {
            child.kill()
          } catch {
            // Process already exited.
          }
          done()
        })
        killer.once('close', done)
      } catch {
        try {
          child.kill()
        } catch {
          // Process already exited.
        }
        done()
      }
    })
  }
  return new Promise(resolve => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already exited.
      }
    }
    resolve()
  })
}

export function runCommand(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; output: string }> {
  return new Promise(resolve => {
    let child: ChildProcess
    try {
      child = spawnWarpProcess(file, args)
    } catch (error: any) {
      resolve({ code: 1, output: error?.message ?? String(error) })
      return
    }
    let output = ''
    let settled = false
    let timedOut = false
    let childClosed = false
    let killerDone = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (fallbackTimer) clearTimeout(fallbackTimer)
      resolve({ code, output: output.trim() })
    }
    const maybeFinishTimedOut = () => {
      if (timedOut && childClosed && killerDone) finish(124)
    }
    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      void killProcessTree(child).finally(() => {
        killerDone = true
        maybeFinishTimedOut()
      })
      fallbackTimer = setTimeout(() => finish(124), 2000)
    }, timeoutMs)
    child.stdout?.on('data', chunk => {
      output += chunk.toString()
      if (output.length > 16_000) output = output.slice(-16_000)
    })
    child.stderr?.on('data', chunk => {
      output += chunk.toString()
      if (output.length > 16_000) output = output.slice(-16_000)
    })
    child.on('error', error => {
      output += `\n${error.message}`
      if (timedOut) {
        childClosed = true
        maybeFinishTimedOut()
      } else {
        finish(1)
      }
    })
    child.on('close', code => {
      childClosed = true
      if (timedOut) {
        maybeFinishTimedOut()
      } else {
        finish(code ?? 1)
      }
    })
  })
}

async function runWarp(
  warpBin: string,
  args: string[],
  timeoutMs: number = WARP_COMMAND_TIMEOUT_MS,
): Promise<{ code: number; output: string }> {
  const first = await runCommand(warpBin, ['--accept-tos', ...args], timeoutMs)
  if (first.code === 0) return first
  return await runCommand(warpBin, args, timeoutMs)
}

export async function runWarpCli(
  args: string[],
  timeoutMs: number = WARP_COMMAND_TIMEOUT_MS,
): Promise<{ code: number; output: string }> {
  const warpBin = findWarpCli()
  if (!warpBin) return { code: 127, output: 'warp-cli not found' }
  return await runWarp(warpBin, args, timeoutMs)
}

export async function getWarpConnectionStatus(): Promise<
  { connected: boolean; raw: string } | undefined
> {
  const warpBin = findWarpCli()
  if (!warpBin) return undefined
  return await readWarpStatus(warpBin)
}

async function readWarpStatus(
  warpBin: string,
): Promise<{ connected: boolean; raw: string }> {
  const { code, output } = await runWarp(warpBin, ['-j', 'status'], 10_000)
  if (code === 0) {
    const start = output.indexOf('{')
    const end = output.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(output.slice(start, end + 1))
        if (typeof parsed?.status === 'string') {
          return {
            connected: parsed.status.trim().toLowerCase() === 'connected',
            raw: parsed.status,
          }
        }
      } catch {
        // Fall through to the text status parser.
      }
    }
  }
  const lower = output.toLowerCase()
  const connected =
    /\bconnected\b/.test(lower) &&
    !/disconnected|\bconnecting\b|\bdisconnecting\b/.test(lower)
  return { connected, raw: output }
}

async function waitForConnected(
  warpBin: string,
  timeoutMs: number = WARP_CONNECT_TIMEOUT_MS,
  settleOverrideMs?: number,
): Promise<boolean> {
  // warp-cli connect can return before the daemon leaves the old session, and
  // the first status read then still reports the pre-hop Connected state.
  const settleMs = settleOverrideMs ?? warpPostConnectSettleMs()
  if (settleMs > 0) await sleep(settleMs)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await readWarpStatus(warpBin)
    if (status.connected) return true
    await sleep(WARP_STATUS_POLL_MS)
  }
  return false
}

async function ensureWarpProxySettings(
  warpBin: string,
  proxyPort: number,
): Promise<string[]> {
  const logs: string[] = []
  const { code, output } = await runWarp(warpBin, ['-j', 'settings', 'list'], 10_000)
  if (code !== 0) return logs
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  if (start === -1 || end <= start) return logs
  let settings: any
  try {
    const parsed = JSON.parse(output.slice(start, end + 1))
    settings = parsed?.settings ?? parsed
  } catch {
    return logs
  }
  if (!settings || typeof settings !== 'object') return logs
  if (
    typeof settings.operation_mode === 'string' &&
    settings.operation_mode.trim().toLowerCase() !== 'proxy'
  ) {
    const result = await runWarp(warpBin, ['mode', 'proxy'], 10_000)
    if (result.output) logs.push(result.output)
  }
  if (
    settings.proxy_port !== undefined &&
    Number(settings.proxy_port) !== proxyPort
  ) {
    const result = await runWarp(warpBin, ['proxy', 'port', String(proxyPort)], 10_000)
    if (result.output) logs.push(result.output)
  }
  return logs
}

/**
 * Restore a dead or disconnected WARP tunnel without touching its registration.
 * The first stage reconnects the existing session; if that does not bring the
 * tunnel back, a second stage resets the endpoint and rotates keys once.
 *
 * Settings are written only when they differ: every `warp-cli settings` write
 * drops the tunnel, so a healthy Connected state is never disturbed here.
 */
export async function repairWarpConnection(
  options: { forceReconnect?: boolean; proxyPort?: number } = {},
): Promise<WarpHopResult> {
  const warpBin = findWarpCli()
  if (!warpBin) return { ok: false, output: 'warp-cli not found' }
  const logs: string[] = []
  const record = (result: { code: number; output: string }) => {
    if (result.output) logs.push(result.output)
  }
  const forceReconnect = options.forceReconnect === true
  const proxyPort = options.proxyPort ?? WARP_PROXY_PORT
  const waitMs = warpRepairWaitMs()

  let status = await readWarpStatus(warpBin)
  if (!forceReconnect && status.connected) {
    return { ok: true, output: status.raw || logs.join('\n') }
  }
  // Let an in-flight boot handshake finish before disconnecting it.
  if (/connecting|reconnecting/.test(status.raw.toLowerCase())) {
    if (await waitForConnected(warpBin, waitMs)) {
      return { ok: true, output: logs.join('\n') || status.raw }
    }
  }

  const settingLogs = await ensureWarpProxySettings(warpBin, proxyPort)
  logs.push(...settingLogs)

  if (!forceReconnect) {
    status = await readWarpStatus(warpBin)
    if (status.connected) return { ok: true, output: logs.join('\n') || status.raw }
    record(await runWarp(warpBin, ['connect']))
    if (await waitForConnected(warpBin, waitMs)) {
      return { ok: true, output: logs.join('\n') }
    }
  } else {
    record(await runWarp(warpBin, ['disconnect']))
    await sleep(1000)
    record(await runWarp(warpBin, ['connect']))
    if (await waitForConnected(warpBin, waitMs)) {
      return { ok: true, output: logs.join('\n') }
    }
  }

  // Still unreachable: reset the endpoint and rotate keys once, keeping the
  // registration intact.
  record(await runWarp(warpBin, ['disconnect']))
  await sleep(1000)
  record(await runWarp(warpBin, ['tunnel', 'endpoint', 'reset']))
  record(await runWarp(warpBin, ['tunnel', 'rotate-keys']))
  record(await runWarp(warpBin, ['connect']))
  if (await waitForConnected(warpBin, waitMs)) {
    return { ok: true, output: logs.join('\n') }
  }
  return { ok: false, output: logs.join('\n') || 'WARP did not reconnect' }
}

/**
 * Ask Cloudflare WARP for a new IP /64 using the same gentle key rotation that
 * OpenHop's zen-hop uses. Returns ok=false when WARP is missing or never comes
 * back connected; callers keep the upstream error in that case.
 */
export async function hopWarpOnce(): Promise<WarpHopResult> {
  const warpBin = findWarpCli()
  if (!warpBin) {
    return { ok: false, output: 'warp-cli not found' }
  }
  const logs: string[] = []
  const record = (result: { code: number; output: string }) => {
    if (result.output) logs.push(result.output)
  }

  record(await runWarp(warpBin, ['tunnel', 'rotate-keys']))
  record(await runWarp(warpBin, ['tunnel', 'endpoint', 'reset']))
  record(await runWarp(warpBin, ['disconnect']))
  await sleep(1000)
  record(await runWarp(warpBin, ['connect']))

  const connected = await waitForConnected(warpBin)
  if (!connected) {
    return { ok: false, output: logs.join('\n') || 'WARP did not reconnect' }
  }
  return { ok: true, output: logs.join('\n') }
}

/**
 * Lighter-weight WARP hop that skips the endpoint reset and long settle used
 * by hopWarpOnce. Mode defaults to VAPECODE_OPENHOP_FAST_HOP (keys|reconnect|
 * both, 0 disables), falling back to 'keys'. Never throws.
 */
export async function hopWarpFast(
  options: {
    settleMs?: number
    pollTimeoutMs?: number
    mode?: WarpFastHopMode
  } = {},
): Promise<WarpHopResult> {
  const logs: string[] = []
  try {
    const warpBin = findWarpCli()
    if (!warpBin) {
      return { ok: false, output: 'warp-cli not found' }
    }
    const record = (result: { code: number; output: string }) => {
      if (result.output) logs.push(result.output)
    }
    const envMode = warpFastHopModeFromEnv()
    const mode: WarpFastHopMode =
      options.mode ?? (envMode && envMode !== '0' ? envMode : 'keys')
    const settleMs = options.settleMs ?? WARP_FAST_SETTLE_MS
    const pollTimeoutMs = options.pollTimeoutMs ?? WARP_FAST_POLL_TIMEOUT_MS

    if (mode === 'keys' || mode === 'both') {
      record(await runWarp(warpBin, ['tunnel', 'rotate-keys']))
    }
    if (mode === 'reconnect' || mode === 'both') {
      record(await runWarp(warpBin, ['disconnect']))
      await sleep(WARP_FAST_RECONNECT_SLEEP_MS)
      record(await runWarp(warpBin, ['connect']))
    }

    const connected = await waitForConnected(warpBin, pollTimeoutMs, settleMs)
    if (!connected) {
      return { ok: false, output: logs.join('\n') || 'WARP did not reconnect' }
    }
    return { ok: true, output: logs.join('\n') }
  } catch (error: any) {
    return { ok: false, output: logs.join('\n') || error?.message || String(error) }
  }
}
