import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { getGlobalConfig } from '../../utils/settings/config.js'
import { openHopRootDir } from './identity.js'
import { parseHostPort } from './tor.js'

/**
 * WireGuard egress via wireproxy, a port of the reference wg_manager idea:
 * every `*.conf` in the WireGuard profiles folder is one server. The selected
 * profile is copied with a `[Socks5] BindAddress` section and handed to a
 * local `wireproxy` process; OpenHop then uses that local SOCKS5 proxy as its
 * egress and rotates by switching profiles.
 *
 * The `wireproxy` binary is taken from `VAPECODE_WIREPROXY_BIN` or PATH (it is
 * not downloaded automatically here; SHA-256 verification applies when a
 * user-supplied binary is replaced by a pinned download in a future release).
 */

export interface WireguardProfile {
  name: string
  path: string
}

export interface WireguardSnapshot {
  enabled: boolean
  profile?: string
  available: boolean
  profiles: number
  proxyAddress: string
  lastError?: string
}

export interface WireguardStartResult {
  ok: boolean
  profile?: string
  proxyAddress: string
  output: string
}

const START_WAIT_MS = 6_000
const POLL_MS = 200

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function wireguardDir(): string {
  const override = process.env.VAPECODE_WIREGUARD_DIR?.trim()
  if (override) return override
  return join(openHopRootDir(), 'wireguard')
}

export function wireguardProfilesDir(): string {
  const override = process.env.VAPECODE_WIREGUARD_PROFILES_DIR?.trim()
  if (override) return override
  return join(wireguardDir(), 'profiles')
}

export function wireguardPort(): number {
  const raw = Number(process.env.VAPECODE_OPENHOP_WIREGUARD_PORT)
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : 40110
}

export function wireguardProxyAddress(): string {
  const explicit = process.env.VAPECODE_OPENHOP_WIREGUARD_SOCKS?.trim()
  if (explicit) return explicit
  return `127.0.0.1:${wireguardPort()}`
}

export function findWireproxyBin(): string | undefined {
  const override = process.env.VAPECODE_WIREPROXY_BIN?.trim()
  if (override) return override
  const exe = process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy'
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function listWireguardProfiles(): WireguardProfile[] {
  try {
    const dir = wireguardProfilesDir()
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter(name => name.toLowerCase().endsWith('.conf'))
      .sort()
      .map(name => ({ name: name.replace(/\.conf$/i, ''), path: join(dir, name) }))
  } catch {
    return []
  }
}

function validateProfileText(text: string): boolean {
  return /\[Interface\]/i.test(text) && /\[Peer\]/i.test(text)
}

export function selectedWireguardProfile(): WireguardProfile | undefined {
  const profiles = listWireguardProfiles()
  if (profiles.length === 0) return undefined
  const wanted =
    process.env.VAPECODE_OPENHOP_WIREGUARD_PROFILE?.trim() ||
    (() => {
      try {
        return getGlobalConfig().openhopWireguardProfile?.trim() || ''
      } catch {
        return ''
      }
    })()
  if (wanted) {
    const match = profiles.find(
      profile => profile.name === wanted || profile.name.toLowerCase() === wanted.toLowerCase(),
    )
    if (match) return match
  }
  return profiles[0]
}

let activeChild: ChildProcess | undefined
let activeProfile: string | undefined
let lastError: string | undefined

function tcpReachable(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.on('connect', () => finish(true))
    socket.on('error', () => finish(false))
  })
}

function isChildAlive(child: ChildProcess | undefined): boolean {
  return Boolean(child && child.exitCode === null && !child.killed)
}

export function stopWireguardProxy(): void {
  const child = activeChild
  if (child) {
    try {
      if (process.platform === 'win32' && child.pid) {
        // Kill the whole tree: a .cmd/bat wrapper would otherwise leave the
        // real tunnel process holding the local SOCKS port.
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
      } else {
        child.kill()
      }
    } catch {
      // already gone
    }
  }
  activeChild = undefined
  activeProfile = undefined
}

export function getWireguardSnapshot(): WireguardSnapshot {
  return {
    enabled: isWireguardModeAvailable(),
    profile: activeProfile,
    available: isChildAlive(activeChild),
    profiles: listWireguardProfiles().length,
    proxyAddress: wireguardProxyAddress(),
    lastError,
  }
}

function isWireguardModeAvailable(): boolean {
  return listWireguardProfiles().length > 0
}

export function resetWireguardState(): void {
  stopWireguardProxy()
  lastError = undefined
}

/**
 * Start (or reuse) wireproxy for a profile. Generates the bound config under
 * the WireGuard data dir from the selected profile, spawns the binary, and
 * waits until the local SOCKS5 port accepts connections.
 */
export async function startWireguardProxy(
  profile?: WireguardProfile,
): Promise<WireguardStartResult> {
  const target = profile ?? selectedWireguardProfile()
  const proxyAddress = wireguardProxyAddress()
  if (!target) {
    lastError = 'no WireGuard profiles found'
    return { ok: false, proxyAddress, output: lastError }
  }
  const port = parseHostPort(proxyAddress, wireguardPort()).port
  if (isChildAlive(activeChild) && activeProfile === target.name) {
    const alive = await tcpReachable(parseHostPort(proxyAddress, port).host, port)
    if (alive) return { ok: true, profile: target.name, proxyAddress, output: 'reused running wireproxy' }
  }
  stopWireguardProxy()
  const bin = findWireproxyBin()
  if (!bin) {
    lastError = 'wireproxy binary not found (set VAPECODE_WIREPROXY_BIN or install wireproxy)'
    return { ok: false, profile: target.name, proxyAddress, output: lastError }
  }
  let confText = ''
  try {
    confText = readFileSync(target.path, 'utf8')
  } catch (error) {
    lastError = `cannot read profile ${target.name}: ${error instanceof Error ? error.message : String(error)}`
    return { ok: false, profile: target.name, proxyAddress, output: lastError }
  }
  if (!validateProfileText(confText)) {
    lastError = `profile ${target.name} is not a WireGuard config ([Interface]/[Peer] missing)`
    return { ok: false, profile: target.name, proxyAddress, output: lastError }
  }
  const runDir = wireguardDir()
  const activeConf = join(runDir, 'active.conf')
  try {
    mkdirSync(runDir, { recursive: true })
    const boundConf = /\[Socks5\]/i.test(confText)
      ? confText
      : `${confText.trimEnd()}\n\n[Socks5]\nBindAddress = ${proxyAddress}\n`
    writeFileSync(activeConf, boundConf)
  } catch (error) {
    lastError = `cannot write active WireGuard config: ${error instanceof Error ? error.message : String(error)}`
    return { ok: false, profile: target.name, proxyAddress, output: lastError }
  }
  try {
    let child: ChildProcess
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
      const comspec = process.env.ComSpec?.trim() || 'cmd.exe'
      const quote = (value: string): string =>
        value.length === 0 || /[\s&|<>^(),;!]/.test(value) ? `"${value}"` : value
      const commandLine = `"${[bin, '-c', activeConf].map(quote).join(' ')}"`
      child = spawn(comspec, ['/d', '/s', '/c', commandLine], {
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: 'ignore',
        detached: false,
      })
    } else {
      child = spawn(bin, ['-c', activeConf], {
        stdio: 'ignore',
        windowsHide: true,
        detached: false,
      })
    }
    activeChild = child
    activeProfile = target.name
    child.once('exit', () => {
      if (activeChild === child) {
        activeChild = undefined
        activeProfile = undefined
      }
    })
    child.once('error', error => {
      lastError = `wireproxy failed: ${error.message}`
    })
  } catch (error) {
    lastError = `wireproxy spawn failed: ${error instanceof Error ? error.message : String(error)}`
    return { ok: false, profile: target.name, proxyAddress, output: lastError }
  }
  const { host } = parseHostPort(proxyAddress, port)
  const deadline = Date.now() + START_WAIT_MS
  while (Date.now() < deadline) {
    if (await tcpReachable(host, port)) {
      lastError = undefined
      return { ok: true, profile: target.name, proxyAddress, output: `wireproxy listening on ${proxyAddress}` }
    }
    if (!isChildAlive(activeChild)) break
    await sleep(POLL_MS)
  }
  stopWireguardProxy()
  lastError = `wireproxy for ${target.name} did not open ${proxyAddress}`
  return { ok: false, profile: target.name, proxyAddress, output: lastError }
}

/** Make sure a wireproxy is running for the selected profile. */
export async function ensureWireguardProxy(): Promise<WireguardStartResult> {
  const target = selectedWireguardProfile()
  if (!target) {
    lastError = 'no WireGuard profiles found'
    return { ok: false, proxyAddress: wireguardProxyAddress(), output: lastError }
  }
  return await startWireguardProxy(target)
}

/** Switch to the next WireGuard profile and restart wireproxy on it. */
export async function rotateWireguardProfile(): Promise<WireguardStartResult> {
  const profiles = listWireguardProfiles()
  if (profiles.length === 0) {
    lastError = 'no WireGuard profiles found'
    return { ok: false, proxyAddress: wireguardProxyAddress(), output: lastError }
  }
  const currentName = activeProfile ?? selectedWireguardProfile()?.name
  const index = profiles.findIndex(profile => profile.name === currentName)
  const next = profiles[(index + 1 + profiles.length) % profiles.length]
  return await startWireguardProxy(next)
}
