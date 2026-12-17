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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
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

async function waitForConnected(warpBin: string): Promise<boolean> {
  const deadline = Date.now() + WARP_CONNECT_TIMEOUT_MS
  while (Date.now() < deadline) {
    const status = await readWarpStatus(warpBin)
    if (status.connected) return true
    await sleep(1000)
  }
  return false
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
