import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { basename, dirname, join } from 'node:path'
import { tryAcquirePidFileLock, isPidAlive } from './fileLock.js'
import { openHopRootDir } from './identity.js'
import {
  clearTorExcludeExitNodes,
  getTorRelayAddresses,
  ownsTorControl,
  probeTorControl,
  setTorExcludeExitNodes,
  torControlAddress,
} from './tor.js'
import { sharedBurnListedAmong } from './sharedBurn.js'

/**
 * Automatic managed Tor for the App, modeled on the reference OpenHop's
 * tor_manager.py: when a Tor hop is needed and no Tor answering on
 * 9050/9150 exists, the App downloads the pinned Tor Expert Bundle,
 * verifies its SHA256, extracts the core set, and spawns it detached on
 * 127.0.0.1:9050/9051. No Launcher, no reinstall, no user setup.
 *
 * Hardening vs the reference (which only checks download size > 1MB):
 * - Version and per-platform SHA256 are pinned in TOR_PIN below (Tor
 *   Browser 16.0.4 / tor 0.4.9.18, BSD-3, see third_party/tor/LICENSE);
 *   a checksum mismatch aborts instead of executing whatever arrived.
 * - Extraction passes an explicit member list to the system tar and
 *   never follows paths outside the Tor dir (zip-slip safe by list).
 * - Spawn is guarded by a PID-file lock so parallel sessions cannot
 *   double-download or double-spawn; losers poll for the winner's Tor.
 * - A Tor we do not own (Tor Browser 9150, system/foreign 9050) is used
 *   read-only and never killed or reconfigured (PID+GETINFO gate).
 *
 * Opt-outs: VAPECODE_SKIP_TOR=1|true|yes|on disables all of this;
 * VAPECODE_TOR_DIR / VAPECODE_TOR_BIN override locations;
 * VAPECODE_TOR_BUNDLE_URL overrides the download base (tests/mirrors).
 */

export const TOR_SOCKS_PORT = 9050
export const TOR_CONTROL_PORT = 9051
export const TOR_BROWSER_SOCKS_PORT = 9150
export const TOR_BROWSER_CONTROL_PORT = 9151

const SPAWN_LOCK_NAME = 'tor-spawn.lock'
const DOWNLOAD_LOCK_NAME = 'tor-download.lock'
const TOR_READY_TIMEOUT_MS = 25_000
const DOWNLOAD_TIMEOUT_MS = 120_000

export interface TorPin {
  version: string
  torVersion: string
  baseUrl: string
  sha256: Record<string, string>
}

/** Pinned upstream bundle (Tor Browser 16.0.4 / tor 0.4.9.18). */
export const TOR_PIN: TorPin = {
  version: '16.0.4',
  torVersion: '0.4.9.18',
  baseUrl: 'https://dist.torproject.org/torbrowser/16.0.4',
  sha256: {
    'windows-x86_64': 'a604c095282582fb7a466a47c945715f0ea148cbe8bbfe71a070970c702dbbd9',
    'linux-x86_64': 'a5ac5838df392c793e98170ff86b4de01d85e9ac11a6471e5c8b6b60c83fc6c7',
    'linux-aarch64': 'e0d3c391e5e94a9052e2a88c3d37548923b6f4a1b6011645d399a0ee7932ce98',
    'macos-x86_64': 'ef8d2b4e251b4649816caccac4b1006c0b44aa1d61ee7f08f3e10bb7724a6fd0',
    'macos-aarch64': 'cad68d130daeaa24a10a6dd3c42174f5c20cbc0a91e84a9e0a88422fafebf0c8',
  },
}

const TOR_MIRROR_HOSTS = [
  'dist.torproject.org',
  'archive.org',
  'tor.calyxinstitute.org',
  'tor.eff.org',
]

/** True when automatic managed Tor is disabled by the user. */
export function isTorSetupSkipped(): boolean {
  const value = (process.env.VAPECODE_SKIP_TOR ?? process.env.VAPECODE_TOR_SKIP)?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

/**
 * Directory holding the managed Tor. Follows the install root on POSIX
 * (~/.vapecode/tor); on Windows the App lives in %LOCALAPPDATA%\vapecode
 * while OpenHop state stays in ~/.vapecode, so prefer the install root
 * there as well. VAPECODE_TOR_DIR always wins; VAPECODE_INSTALL_DIR is
 * honored when set.
 */
export function torDir(): string {
  const override = process.env.VAPECODE_TOR_DIR?.trim()
  if (override) return override
  const installDir = process.env.VAPECODE_INSTALL_DIR?.trim()
  if (installDir) return join(installDir, 'tor')
  if (process.platform === 'win32' && process.env.LOCALAPPDATA?.trim()) {
    return join(process.env.LOCALAPPDATA, 'vapecode', 'tor')
  }
  return join(openHopRootDir(), 'tor')
}

export function torPidFile(): string {
  return join(torDir(), 'tor.pid')
}

export function torLogFile(): string {
  return join(torDir(), 'tor.log')
}

export function torDataDir(): string {
  return join(torDir(), 'data')
}

function geoipFile(): string {
  return join(torDir(), 'geoip')
}

function geoip6File(): string {
  return join(torDir(), 'geoip6')
}

export function torBinaryName(): string {
  return process.platform === 'win32' ? 'tor.exe' : 'tor'
}

/** Read the Tor PID file; undefined when missing/unparseable. */
export function readManagedTorPid(): number | undefined {
  try {
    const pid = Number(readFileSync(torPidFile(), 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/**
 * Bundle platform for this host (fetch-tor naming), or undefined when
 * the Tor Project publishes no expert bundle for it (windows-aarch64).
 */
export function bundlePlatform(): string | undefined {
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : undefined
  if (!arch) return undefined
  if (process.platform === 'win32') return arch === 'x86_64' ? 'windows-x86_64' : undefined
  if (process.platform === 'linux') return `linux-${arch}`
  if (process.platform === 'darwin') return `macos-${arch}`
  return undefined
}

/**
 * Locate a Tor executable: our extracted copy first, then the explicit
 * VAPECODE_TOR_BIN override, then a `tor` on PATH.
 */
export function findTorExe(): string | undefined {
  const extracted = join(torDir(), torBinaryName())
  if (existsSync(extracted)) return extracted
  const override = process.env.VAPECODE_TOR_BIN?.trim()
  if (override && existsSync(override)) return override
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const dir of (process.env.PATH ?? '').split(separator)) {
    if (!dir) continue
    const candidate = join(dir, torBinaryName())
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // keep searching
    }
  }
  return undefined
}

/**
 * SOCKS5 liveness probe (same handshake the reference uses): sends the
 * greeting and checks the version+method reply. Never throws.
 */
export function testSocks5Alive(port: number, timeoutMs = 1200): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.on('connect', () => socket.write(Buffer.from([0x05, 0x01, 0x00])))
    socket.on('data', chunk => finish(chunk.length >= 2 && chunk[0] === 0x05 && chunk[1] === 0x00))
    socket.on('error', () => finish(false))
  })
}

export type ActiveTorTarget =
  | { kind: 'tor-browser'; host: string; port: number }
  | { kind: 'managed'; host: string; port: number }
  | { kind: 'foreign'; host: string; port: number }

/**
 * First live Tor SOCKS service, Tor Browser first (9150), then a Tor on
 * 9050 whose PID matches our PID file (managed), then any other 9050
 * listener (foreign: usable read-only, never touched).
 */
export async function getActiveTorTarget(): Promise<ActiveTorTarget | undefined> {
  if (await testSocks5Alive(TOR_BROWSER_SOCKS_PORT)) {
    return { kind: 'tor-browser', host: '127.0.0.1', port: TOR_BROWSER_SOCKS_PORT }
  }
  if (await testSocks5Alive(TOR_SOCKS_PORT)) {
    const pid = readManagedTorPid()
    return { kind: pid && isPidAlive(pid) ? 'managed' : 'foreign', host: '127.0.0.1', port: TOR_SOCKS_PORT }
  }
  return undefined
}

/** True when our recorded Tor process is alive and answering ownership. */
export async function managedTorIsOurs(): Promise<boolean> {
  const pid = readManagedTorPid()
  if (!pid || !isPidAlive(pid)) return false
  return ownsTorControl(pid, torControlAddress())
}

function tarExe(): string | undefined {
  // Prefer the platform tar: on Git-Bash/Windows the bare `tar` can be a
  // GNU tar that cannot resolve `C:\...` paths (it treats `C:` as a host).
  const candidates =
    process.platform === 'win32'
      ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), 'tar.exe', 'tar']
      : ['tar']
  for (const candidate of candidates) {
    try {
      spawnSync(candidate, ['--version'], { stdio: 'ignore' })
      return candidate
    } catch {
      // try next
    }
  }
  return undefined
}

/** Core set inside the expert bundle: binary + bundled libs + geoip. */
function pickCoreFiles(entries: string[]): string[] {
  const files: string[] = []
  for (const entry of entries) {
    if (entry === 'tor/tor' || entry === 'tor/tor.exe') files.push(entry)
    else if (/^tor\/lib[^/]+\.(so|dylib)([.].*)?$/.test(entry)) files.push(entry)
    else if (entry === 'data/geoip' || entry === 'data/geoip6') files.push(entry)
  }
  return files
}

function mirrorUrls(platform: string): string[] {
  const file = `tor-expert-bundle-${platform}-${TOR_PIN.version}.tar.gz`
  const override = process.env.VAPECODE_TOR_BUNDLE_URL?.trim()
  const urls: string[] = []
  if (override) urls.push(override.replace(/\/+$/, '') + (override.endsWith(file) ? '' : `/${file}`))
  for (const host of TOR_MIRROR_HOSTS) {
    urls.push(
      host === 'archive.org'
        ? `https://archive.org/download/${file.replace(/\.tar\.gz$/, '')}/${file}`
        : `https://${host}/torbrowser/${TOR_PIN.version}/${file}`,
    )
  }
  urls.push(`${TOR_PIN.baseUrl}/${file}`)
  return [...new Set(urls)]
}

async function downloadBundle(platform: string, dest: string): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    for (const url of mirrorUrls(platform)) {
      try {
        const response = await fetch(url, { redirect: 'follow', signal: controller.signal })
        if (!response.ok || !response.body) continue
        const bytes = Buffer.from(await response.arrayBuffer())
        // Reference floor (>1MB) plus the real gate below: pinned SHA256.
        if (bytes.length <= 1024 * 1024) continue
        const expected = TOR_PIN.sha256[platform]
        if (expected) {
          const actual = createHash('sha256').update(bytes).digest('hex')
          if (actual !== expected) continue
        }
        writeFileSync(dest, bytes)
        return true
      } catch {
        // next mirror
      }
    }
    return false
  } finally {
    clearTimeout(timer)
  }
}

export interface DownloadTorResult {
  ok: boolean
  reason?: string
  exe?: string
}

/**
 * Download (if needed) and extract the pinned Tor bundle into torDir().
 * Idempotent: an already-extracted binary returns immediately. Guarded
 * by the download lock so concurrent sessions download once; the loser
 * re-checks for the winner's extracted binary.
 */
export async function downloadAndExtractTor(): Promise<DownloadTorResult> {
  if (isTorSetupSkipped()) return { ok: false, reason: 'managed Tor disabled by VAPECODE_SKIP_TOR' }
  const existing = findTorExe()
  if (existing && existing.startsWith(torDir())) return { ok: true, exe: existing }

  const platform = bundlePlatform()
  if (!platform) return { ok: false, reason: `no Tor expert bundle for ${process.platform}-${process.arch}` }
  if (!TOR_PIN.sha256[platform]) return { ok: false, reason: `Tor bundle unpinned for ${platform}` }

  mkdirSync(torDir(), { recursive: true })
  mkdirSync(torDataDir(), { recursive: true })

  const release = tryAcquirePidFileLock(join(torDir(), DOWNLOAD_LOCK_NAME))
  if (!release) {
    // Another session is downloading right now; poll briefly.
    const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500))
      const ready = findTorExe()
      if (ready && ready.startsWith(torDir())) return { ok: true, exe: ready }
    }
    return { ok: false, reason: 'another session holds the Tor download lock' }
  }
  try {
    const raced = findTorExe()
    if (raced && raced.startsWith(torDir())) return { ok: true, exe: raced }

    const tarPath = join(torDir(), `tor-expert-bundle-${process.pid}.tar.gz`)
    if (!(await downloadBundle(platform, tarPath))) {
      return { ok: false, reason: 'Tor bundle download failed (mirrors unreachable or checksum mismatch)' }
    }

    const tar = tarExe()
    if (!tar) return { ok: false, reason: 'no tar binary found (needed to unpack the Tor bundle)' }

    let listing = ''
    try {
      const out = spawnSync(tar, ['-tzf', tarPath], { encoding: 'utf8', timeout: 30_000 })
      listing = String(out.stdout ?? '')
    } catch {
      listing = ''
    }
    const core = pickCoreFiles(listing.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
    if (!core.some((f) => f === 'tor/tor' || f === 'tor/tor.exe')) {
      return { ok: false, reason: 'downloaded bundle contained no tor binary in the core set' }
    }

    const extracted = spawnSync(tar, ['-xzf', tarPath, '-C', torDir(), ...core], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    try {
      unlinkSync(tarPath)
    } catch {
      // already gone
    }
    if (extracted.status !== 0) {
      return { ok: false, reason: `Tor bundle extraction failed (${String(extracted.stderr ?? '').trim().slice(0, 200) || 'tar error'})` }
    }

    // Flatten tor/<name> and data/<name> into the payload root so spawn
    // paths and GeoIP lookups stay one level deep (same layout the old
    // Launcher extraction produced).
    for (const entry of core) {
      const base = basename(entry)
      const src = join(torDir(), entry)
      const dest = join(torDir(), base)
      if (src !== dest && existsSync(src)) {
        try {
          renameSync(src, dest)
        } catch {
          // best effort; findTorExe also checks tor/ below
        }
      }
      if (process.platform !== 'win32') {
        try {
          chmodSync(dest, 0o755)
        } catch {
          // best effort
        }
      }
    }
    try {
      // Remove now-empty bundle subdirs when possible (ignore if not).
      rmdirSync(join(torDir(), 'tor'))
    } catch {
      // subdir may still hold files: harmless
    }

    const exe = findTorExe()
    if (!exe) return { ok: false, reason: 'Tor was unpacked but the tor binary was not found' }
    // Marker so repeat calls short-circuit even if PATH lookup changes.
    try {
      writeFileSync(join(torDir(), '.version'), TOR_PIN.torVersion)
    } catch {
      // best effort
    }
    return { ok: true, exe }
  } finally {
    release()
  }
}

function writePidFile(pid: number): void {
  mkdirSync(torDir(), { recursive: true })
  writeFileSync(torPidFile(), String(pid))
}

export interface StartTorResult {
  ok: boolean
  /** Why it failed, when ok is false (human-readable, no secrets). */
  reason?: string
  pid?: number
  /** True when an already-running Tor (ours or the user's) was reused. */
  reused?: boolean
}

/**
 * Start our portable Tor detached, or reuse whatever Tor is already
 * live. Never starts a second Tor when Tor Browser or a foreign 9050
 * daemon is answering. Guarded by the spawn lock; concurrent callers
 * get the winner's outcome by re-probing after the lock.
 */
export async function startPortableTor(exeOverride?: string): Promise<StartTorResult> {
  const active = await getActiveTorTarget()
  if (active) {
    return { ok: true, reused: true, pid: active.kind === 'managed' ? readManagedTorPid() : undefined }
  }
  const release = tryAcquirePidFileLock(join(torDir(), SPAWN_LOCK_NAME))
  if (!release) {
    // Another session is spawning right now; poll briefly for its Tor.
    const deadline = Date.now() + TOR_READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500))
      if (await testSocks5Alive(TOR_SOCKS_PORT)) return { ok: true, reused: true }
    }
    return { ok: false, reason: 'another session holds the Tor spawn lock' }
  }
  try {
    const raced = await getActiveTorTarget()
    if (raced) return { ok: true, reused: true }
    const exe = exeOverride ?? findTorExe()
    if (!exe) return { ok: false, reason: 'tor binary not found (automatic download unavailable)' }
    mkdirSync(torDataDir(), { recursive: true })
    const args = [
      '--SocksPort', `127.0.0.1:${TOR_SOCKS_PORT}`,
      '--ControlPort', `127.0.0.1:${TOR_CONTROL_PORT}`,
      '--CookieAuthentication', '0',
      '--DataDirectory', torDataDir(),
      '--Log', `notice file ${torLogFile()}`,
    ]
    if (existsSync(geoipFile())) args.push('--GeoIPFile', geoipFile())
    if (existsSync(geoip6File())) args.push('--GeoIPv6File', geoip6File())
    const env: Record<string, string> = { ...(process.env as Record<string, string>) }
    if (process.platform !== 'win32') {
      // Linux/macOS bundles ship their own OpenSSL/libevent next to the
      // binary; the loader must prefer them over system libraries.
      const libVar = process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'
      env[libVar] = [torDir(), env[libVar]].filter(Boolean).join(':')
    }
    let child: ChildProcess
    try {
      child = spawn(exe, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env,
      })
    } catch (error) {
      return { ok: false, reason: `could not spawn tor: ${error instanceof Error ? error.message : String(error)}` }
    }
    child.unref()
    if (!child.pid) return { ok: false, reason: 'tor spawn returned no pid' }
    writePidFile(child.pid)
    const deadline = Date.now() + TOR_READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500))
      if (await testSocks5Alive(TOR_SOCKS_PORT)) return { ok: true, pid: child.pid }
      if (!isPidAlive(child.pid)) return { ok: false, reason: 'tor exited during bootstrap' }
    }
    return { ok: false, reason: 'tor SOCKS port did not answer within bootstrap timeout' }
  } finally {
    release()
  }
}

/**
 * Stop only the Tor our PID file names, and only while GETINFO still
 * proves that PID owns the control port. A reused/unknown PID is never
 * killed by name — process-name matching is how other people's daemons
 * die.
 */
export async function stopPortableTor(): Promise<boolean> {
  const pid = readManagedTorPid()
  if (!pid || !isPidAlive(pid)) return false
  if (!(await ownsTorControl(pid, torControlAddress()))) return false
  try {
    process.kill(pid)
  } catch {
    return false
  }
  try {
    unlinkSync(torPidFile())
  } catch {
    // already gone
  }
  return true
}

/**
 * Restart only the managed Tor this process owns, then report success.
 * Ownership gate identical to stopPortableTor's (PID file + GETINFO).
 */
export async function restartManagedTor(): Promise<StartTorResult> {
  const pid = readManagedTorPid()
  if (!pid || !isPidAlive(pid)) {
    return { ok: false, reason: 'no live managed Tor pid to restart' }
  }
  if (!(await ownsTorControl(pid, torControlAddress()))) {
    return { ok: false, reason: 'managed Tor pid does not own the control port; refusing to restart a foreign Tor' }
  }
  const stopped = await stopPortableTor()
  if (!stopped) return { ok: false, reason: 'managed Tor stop was refused by the ownership gate' }
  // Wait briefly for the port to release so the respawn does not race.
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (!(await testSocks5Alive(TOR_SOCKS_PORT, 400))) break
    await new Promise(r => setTimeout(r, 250))
  }
  return startPortableTor()
}

/**
 * IPv4 addresses of the relays the managed Tor knows, cached. Empty when
 * the control port is not owned by our managed Tor (same ownership gate as
 * the reference tor_relay_addresses), so a foreign Tor is never queried.
 */
export async function torRelayAddresses(): Promise<string[]> {
  const pid = readManagedTorPid()
  if (!pid || !isPidAlive(pid)) return []
  if (!(await ownsTorControl(pid, torControlAddress()))) return []
  try {
    return await getTorRelayAddresses(torControlAddress())
  } catch {
    return []
  }
}

/** Pure half of the pre-filter: which relay IPv4s are on the shared burn list today. */
export function filterSharedListedRelays(relays: string[], now: number = Date.now()): string[] {
  return sharedBurnListedAmong(relays, now)
}

let torExcludeInFlight: Promise<{
  ok: boolean
  relays: number
  excluded: string[]
  reason?: string
}> | undefined
let torExcludeAppliedSignature = ''
let torExcludeLastResult = { relays: 0, excluded: 0 }

export function getTorExcludeLastResult(): { relays: number; excluded: number } {
  return { ...torExcludeLastResult }
}

/**
 * Turn the shared burn list (hashes only) back into exits Tor can skip:
 * listed relay IPv4s from the managed Tor consensus are applied with
 * SETCONF ExcludeExitNodes (session-only; an empty list clears it).
 * Best effort: foreign Tor is left alone.
 */
export async function applySharedBurnTorExclusions(
  now: number = Date.now(),
): Promise<{ ok: boolean; relays: number; excluded: string[]; reason?: string }> {
  if (torExcludeInFlight) return await torExcludeInFlight
  torExcludeInFlight = (async () => {
    try {
      const relays = await torRelayAddresses()
      if (relays.length === 0) {
        return {
          ok: false,
          relays: 0,
          excluded: [],
          reason: 'managed Tor relay list unavailable (not running or control port not owned)',
        }
      }
      const listed = filterSharedListedRelays(relays, now).slice(0, 200)
      const signature = listed.join(',')
      if (signature === torExcludeAppliedSignature) {
        return { ok: true, relays: relays.length, excluded: listed }
      }
      const result = await setManagedTorExcludeExits(listed)
      if (result.ok) {
        torExcludeAppliedSignature = signature
        torExcludeLastResult = { relays: relays.length, excluded: listed.length }
      }
      return {
        ok: result.ok,
        relays: relays.length,
        excluded: listed,
        reason: result.output,
      }
    } catch (error) {
      return {
        ok: false,
        relays: 0,
        excluded: [],
        reason: error instanceof Error ? error.message : String(error),
      }
    } finally {
      torExcludeInFlight = undefined
    }
  })()
  return await torExcludeInFlight
}

export function resetTorExcludeState(): void {
  torExcludeInFlight = undefined
  torExcludeAppliedSignature = ''
  torExcludeLastResult = { relays: 0, excluded: 0 }
}

/**
 * Apply session ExcludeExitNodes to the managed Tor only. Refuses
 * unless GETINFO proves the control port belongs to our PID file.
 * Never sends SAVECONF; caps in tor.ts; empty list clears.
 */
export async function setManagedTorExcludeExits(
  nodes: string[],
): Promise<{ ok: boolean; output: string }> {
  const pid = readManagedTorPid()
  if (!pid || !isPidAlive(pid)) {
    return { ok: false, output: 'no live managed Tor pid; ExcludeExitNodes not applied' }
  }
  if (!(await ownsTorControl(pid, torControlAddress()))) {
    return { ok: false, output: 'managed Tor does not own the control port; refusing to reconfigure a foreign Tor' }
  }
  return nodes.length > 0
    ? setTorExcludeExitNodes(nodes, torControlAddress())
    : clearTorExcludeExitNodes(torControlAddress())
}

/**
 * Ensure a usable Tor exists, downloading the pinned bundle on first
 * use (the reference OpenHop's start_portable_tor flow). Order:
 * live target reuse → local binary spawn → download+extract+spawn.
 * Never spawns over Tor Browser or a foreign 9050 listener.
 */
export async function ensureManagedTor(): Promise<StartTorResult> {
  if (isTorSetupSkipped()) return { ok: false, reason: 'managed Tor disabled by VAPECODE_SKIP_TOR' }
  const active = await getActiveTorTarget()
  if (active) {
    return { ok: true, reused: true, pid: active.kind === 'managed' ? readManagedTorPid() : undefined }
  }
  if (await managedTorIsOurs()) return { ok: true, reused: true }
  let exe = findTorExe()
  if (!exe) {
    const downloaded = await downloadAndExtractTor()
    if (!downloaded.ok) return { ok: false, reason: downloaded.reason ?? 'automatic Tor download unavailable' }
    exe = downloaded.exe
  }
  // dir() guard: also look inside tor/ subdir (unflattened fallback).
  if (exe && !existsSync(exe)) {
    const nested = join(torDir(), 'tor', torBinaryName())
    if (existsSync(nested)) exe = nested
  }
  return startPortableTor(exe)
}

/** Bootstrap progress for reporting; never throws. */
export async function torBootstrapProgress(): Promise<number | undefined> {
  const info = await probeTorControl(torControlAddress(), 3000)
  return info?.bootstrapProgress
}
