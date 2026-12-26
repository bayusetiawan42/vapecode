// Automatic managed Tor tests (host-safe, offline).
//
// Serves a fake Tor Expert Bundle from a local HTTP server whose SHA256
// is pinned through the manager's own pin table override seam, then
// drives downloadAndExtractTor/ensureManagedTor in a temp dir. Covers:
// extract-on-scroll semantics (flatten + chmod), checksum mismatch
// rejection, foreign-Tor safety (never spawned over/killed), and the
// SKIP_TOR opt-out. No real network, no real Tor binary executed.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const results: string[] = []
function pass(name: string) {
  results.push(name)
  console.log(`PASS ${name}`)
}

const tmp = mkdtempSync(join(tmpdir(), 'vapecode-torauto-test-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tmp, 'state')
process.env.VAPECODE_TOR_DIR = join(tmp, 'tor')
delete process.env.VAPECODE_SKIP_TOR

const {
  TOR_PIN,
  bundlePlatform,
  downloadAndExtractTor,
  ensureManagedTor,
  findTorExe,
  getActiveTorTarget,
  isTorSetupSkipped,
  stopPortableTor,
  testSocks5Alive,
  torBinaryName,
  torDir,
  torPidFile,
} = await import('../../src/services/openhop/torManager.ts')
const { probeTorControl, ownsTorControl } = await import('../../src/services/openhop/tor.ts')
import net from 'node:net'

// --- fake bundle -----------------------------------------------------------
function buildFakeBundle(): Buffer {
  const stage = join(tmp, 'bundle-stage')
  mkdirSync(join(stage, 'tor'), { recursive: true })
  mkdirSync(join(stage, 'data'), { recursive: true })
  // Incompressible >1MB payload: downloadBundle enforces the reference's
  // size floor on the downloaded bytes before the SHA256 gate (a repeated
  // character would gzip far below the floor).
  writeFileSync(join(stage, 'tor', torBinaryName()), Buffer.concat([Buffer.from('FAKE-TOR-BINARY'), randomBytes(1024 * 1024)]))
  writeFileSync(join(stage, 'tor', 'libevent-2.1.so.7'), 'FAKE-LIB')
  writeFileSync(join(stage, 'data', 'geoip'), 'geoip-data')
  writeFileSync(join(stage, 'data', 'geoip6'), 'geoip6-data')
  const tarPath = join(tmp, 'fake-bundle.tar.gz')
  const tar = process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  const run = spawnSync(tar, ['-czf', tarPath, '-C', stage, 'tor', 'data'], { encoding: 'utf8' })
  assert.equal(run.status, 0, `tar failed: ${run.stderr}`)
  return readFileSync(tarPath)
}

const bundle = buildFakeBundle()
const bundleSha = createHash('sha256').update(bundle).digest('hex')
const platform = bundlePlatform()
assert.ok(platform, 'host platform must have a pinned bundle in tests')

// Pin seam: rewrite the platform checksum to the fake bundle's hash.
const mutablePin = TOR_PIN as unknown as { sha256: Record<string, string> }
const originalSha = mutablePin.sha256[platform!]
mutablePin.sha256[platform!] = bundleSha

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': bundle.length })
  res.end(bundle)
})
await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
const { port } = server.address() as AddressInfo
process.env.VAPECODE_TOR_BUNDLE_URL = `http://127.0.0.1:${port}`

// --- download + extract -----------------------------------------------------
{
  const result = await downloadAndExtractTor()
  assert.equal(result.ok, true, result.reason)
  assert.ok(result.exe, 'extract returns binary path')
  assert.ok(readFileSync(join(torDir(), torBinaryName()), 'utf8').startsWith('FAKE-TOR-BINARY'))
  assert.equal(readFileSync(join(torDir(), 'geoip'), 'utf8'), 'geoip-data')
  assert.ok(existsSync(join(torDir(), 'data')), 'data dir exists')
  // Second call short-circuits without re-downloading.
  const again = await downloadAndExtractTor()
  assert.equal(again.ok, true)
  assert.equal(again.exe, result.exe)
  pass('downloadAndExtractTor verifies, extracts, flattens; idempotent')
}

// --- checksum mismatch is rejected ------------------------------------------
{
  mutablePin.sha256[platform!] = '0'.repeat(64)
  // Fresh tor dir so the idempotent path does not mask the check.
  const freshTorDir = join(tmp, 'tor-bad')
  process.env.VAPECODE_TOR_DIR = freshTorDir
  const result = await downloadAndExtractTor()
  assert.equal(result.ok, false, 'mismatched checksum must reject the bundle')
  assert.ok(!existsSync(join(freshTorDir, torBinaryName())), 'no binary from a bad bundle')
  mutablePin.sha256[platform!] = bundleSha
  process.env.VAPECODE_TOR_DIR = join(tmp, 'tor')
  pass('checksum mismatch rejects the bundle and extracts nothing')
}

// --- SKIP_TOR opt-out --------------------------------------------------------
{
  process.env.VAPECODE_SKIP_TOR = '1'
  assert.equal(isTorSetupSkipped(), true)
  const result = await ensureManagedTor()
  assert.equal(result.ok, false)
  delete process.env.VAPECODE_SKIP_TOR
  assert.equal(isTorSetupSkipped(), false)
  pass('VAPECODE_SKIP_TOR disables automatic managed/fetch Tor')
}

// --- foreign Tor is reused read-only, never spawned over or killed ----------
{
  const probe = net.createServer()
  await new Promise<void>((resolveListen) => probe.listen(0, '127.0.0.1', () => resolveListen()))
  const address = probe.address() as AddressInfo
  // Hermetic: use the live 9050 only when the host already runs Tor there;
  // otherwise bind our own fake listener. Either way ensureManagedTor must
  // reuse, never spawn a second Tor, and stop must refuse.
  let bound = false
  const fake = net.createServer(socket => {
    socket.on('data', () => socket.write(Buffer.from([0x05, 0x00])))
  })
  if (!(await testSocks5Alive(9050, 800))) {
    await new Promise<void>((resolveListen, rejectListen) => {
      fake.once('error', rejectListen)
      fake.listen(9050, '127.0.0.1', () => resolveListen())
    })
    bound = true
  }
  try {
    writeFileSync(torPidFile(), String(process.pid))
    const target = await getActiveTorTarget()
    assert.ok(target, 'a Tor SOCKS listener must be detected')
    const ensured = await ensureManagedTor()
    assert.equal(ensured.ok, true)
    assert.equal(ensured.reused, true)
    const stopped = await stopPortableTor()
    assert.equal(stopped, false, 'must never kill a Tor we cannot prove we own')
    pass('foreign Tor on 9050 is reused read-only and never killed')
  } finally {
    if (bound) fake.close()
    probe.close()
    try { rmSync(torPidFile(), { force: true }) } catch { /* best effort */ }
  }
}

// --- ownership probes against a fake control port ---------------------------
function startFakeControl(pidToReport: number): Promise<{ port: number; close: () => void }> {
  return new Promise(resolveStart => {
    const srv = net.createServer(socket => {
      socket.on('data', chunk => {
        const text = chunk.toString()
        if (text.includes('GETINFO status/bootstrap-phase')) {
          socket.write('250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100 TAG=done SUMMARY="Done"\r\n250 OK\r\n')
        } else if (text.includes('GETINFO version')) {
          socket.write('250-version=0.0.0-fake\r\n250 OK\r\n')
        } else if (text.includes('GETINFO process/pid')) {
          socket.write(`250-process/pid=${pidToReport}\r\n250 OK\r\n`)
        } else if (text.includes('AUTHENTICATE')) {
          socket.write('250 OK\r\n')
        } else if (text.includes('QUIT')) {
          socket.end('250 closing connection\r\n')
        }
      })
    })
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address() as AddressInfo
      resolveStart({ port: address.port, close: () => srv.close() })
    })
  })
}

{
  const fake = await startFakeControl(process.pid)
  const addr = `127.0.0.1:${fake.port}`
  const info = await probeTorControl(addr, 2000)
  assert.equal(info?.bootstrapProgress, 100)
  assert.equal(info?.pid, process.pid)
  assert.equal(await ownsTorControl(process.pid, addr), true)
  assert.equal(await ownsTorControl(process.pid + 424242, addr), false)
  fake.close()
  pass('probeTorControl/ownsTorControl gate on GETINFO process/pid')
}

mutablePin.sha256[platform!] = originalSha
server.close()
rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length} tor-auto tests passed`)
process.exit(0)
