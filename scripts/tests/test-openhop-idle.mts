// Regression: OpenHop background work (pool refill, predictive standby prep,
// Tor safety miner) must only run while a fetch is recent. An idle process
// must never hop WARP on its own timers — that churn disconnects the user's
// normal browsing. Foreground rotation during a live fetch is unaffected.
//
// Strategy: stub SOCKS + upstream locally (never real WARP), drive one live
// fetch through a free-limit 429 that triggers rotation + pool refill arming,
// then assert no background hops happen after the fetch ends + grace expiry.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-openhop-idle-'))
const stateDir = join(tempRoot, 'state')
mkdirSync(stateDir, { recursive: true })
process.env.VAPECODE_OPENHOP_STATE_DIR = stateDir
delete process.env.VAPECODE_OPENHOP_DISABLE
process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE = '1'
// Rotation is exercised but must never touch real WARP: the stub SOCKS
// endpoint serves every egress, so hops are just re-probes (warp-cli hop
// attempts fail fast to the stubbed path via probe verification).
process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
process.env.VAPECODE_OPENHOP_TURBO = '0'
process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
process.env.VAPECODE_OPENHOP_PROBE = '1'
process.env.VAPECODE_OPENHOP_POOL_SIZE = '5'
// Strict gate: no grace window — background work only while in flight.
process.env.VAPECODE_OPENHOP_IDLE_GRACE_MS = '0'
delete process.env.VAPECODE_OPENHOP_BACKGROUND

let upstreamMode: 'limit' | 'ok' = 'limit'
const upstreamServer = createHttpServer((req, res) => {
  if (req.url?.includes('/cdn-cgi/trace')) {
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    res.end('fl=1\nip=2a09:bac5:d560:1::\nwarp=on\ncolo=IAD\n')
    return
  }
  if (upstreamMode === 'limit') {
    res.writeHead(429, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ error: { message: 'FreeUsageLimitError: daily limit', code: 'free_usage_limit' } }))
    return
  }
  res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
  res.end(JSON.stringify({ ok: true }))
})
await new Promise<void>((resolve, reject) => {
  upstreamServer.once('error', reject)
  upstreamServer.listen(0, '127.0.0.1', resolve)
})
const upstreamAddress = upstreamServer.address()
assert(upstreamAddress && typeof upstreamAddress === 'object')
const upstreamPort = upstreamAddress.port

// SOCKS5 stub forwarding everything to the local upstream.
let connectCount = 0
const socksServer: Server = createServer((socket: Socket) => {
  let buffer = Buffer.alloc(0)
  let stage: 'greeting' | 'request' | 'tunnel' = 'greeting'
  let upstream: Socket | undefined
  const fail = () => socket.destroy()
  const processBuffer = () => {
    if (stage === 'greeting') {
      if (buffer.length < 2) return
      if (buffer[0] !== 0x05) return fail()
      const methods = buffer[1]
      if (buffer.length < 2 + methods) return
      socket.write(Buffer.from([0x05, 0x00]))
      buffer = buffer.subarray(2 + methods)
      stage = 'request'
      processBuffer()
    }
    if (stage === 'request') {
      if (buffer.length < 4) return
      if (buffer[0] !== 0x05 || buffer[1] !== 0x01) return fail()
      const atyp = buffer[3]
      let offset = 0
      if (atyp === 0x01) { if (buffer.length < 10) return; offset = 8 }
      else if (atyp === 0x03) { if (buffer.length < 5) return; offset = 5 + buffer[4]; if (buffer.length < offset + 2) return }
      else if (atyp === 0x04) { if (buffer.length < 22) return; offset = 20 }
      else return fail()
      if (buffer.length < offset + 2) return
      connectCount += 1
      const leftover = buffer.subarray(offset + 2)
      buffer = Buffer.alloc(0)
      stage = 'tunnel'
      socket.removeAllListeners('data')
      upstream = createConnection(upstreamPort, '127.0.0.1', () => {
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        if (leftover.length) upstream?.write(leftover)
        upstream?.pipe(socket)
        socket.pipe(upstream!)
        socket.resume()
      })
      upstream.on('error', () => socket.destroy())
      socket.on('close', () => upstream?.destroy())
    }
  }
  socket.on('data', (chunk: Buffer) => {
    if (stage === 'tunnel') { upstream?.write(chunk); return }
    buffer = Buffer.concat([buffer, chunk])
    processBuffer()
  })
  socket.on('error', () => upstream?.destroy())
})
await new Promise<void>((resolve, reject) => {
  socksServer.once('error', reject)
  socksServer.listen(0, '127.0.0.1', resolve)
})
const socksAddress = socksServer.address()
assert(socksAddress && typeof socksAddress === 'object')
process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksAddress.port}`
process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${upstreamPort}/cdn-cgi/trace`

const egress = await import('../../src/services/openhop/egress.ts')
const predictive = await import('../../src/services/openhop/predictive.ts')
const logPath = join(stateDir, '..', 'openhop.log')

function readLog(): string {
  // recordEvent appends under the vapecode root (parent of state dir here).
  const candidates = [logPath, join(tempRoot, 'openhop.log'), join(stateDir, 'openhop.log')]
  for (const p of candidates) {
    if (existsSync(p)) return readFileSync(p, 'utf8')
  }
  return ''
}

function rotationLogLines(log: string): string[] {
  return log.split('\n').filter(l => /rotation|Rotated egress|pool|refill/i.test(l))
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

let testPassed = false
try {
  // 1) Live fetch against a limiting upstream: foreground rotation path may
  //    run (it is caused by the request). We don't assert on its internals
  //    beyond the fetch completing without hanging.
  upstreamMode = 'limit'
  const limited = await egress
    .openHopFetch(`http://127.0.0.1:${upstreamPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free', messages: [] }),
    })
    .catch((e: unknown) => e)
  // A Response (even a terminal 429 after budgets) or a thrown error are both
  // acceptable here; what matters is the idle behavior below.
  assert(limited !== undefined, 'live fetch must settle one way or another')

  // Let any fetch-armed background timers fire while still "recent" is not
  // possible with grace=0 — the very next idle window must be quiet.
  const baselineConnects = connectCount
  const baselineLog = rotationLogLines(readLog()).length

  // 2) Idle window well past every background cadence (predictive 30s is
  //    too long for a test; the pool-refill arm is 250ms and the Tor miner
  //    2-3s — wait beyond those, and also tick predictive manually).
  await sleep(3_500)

  // Direct predictive tick while idle must be a no-op (activity provider).
  predictive.setActivityProvider(() => false)
  // prepareStandby with force must still refuse to hop while idle.
  const standby = await predictive.prepareStandby({ force: true })
  assert.equal(standby, undefined, 'prepareStandby must not hop while idle')

  const afterIdleLog = rotationLogLines(readLog()).length
  assert.equal(
    afterIdleLog,
    baselineLog,
    `background work logged rotations while idle (baseline ${baselineLog}, now ${afterIdleLog}):\n${rotationLogLines(readLog()).slice(-5).join('\n')}`,
  )
  // SOCKS connects may still occur from... nothing. Any new connect after the
  // fetch ended means background probing/hopping happened.
  assert.equal(
    connectCount,
    baselineConnects,
    `background work opened ${connectCount - baselineConnects} new SOCKS connects while idle`,
  )

  // 3) Escape hatch: BACKGROUND=1 re-opens the gate (predictive provider
  //    sees activity again). Forced standby prep then proceeds past the gate
  //    (it may still return undefined if no hook can rotate — the gate is
  //    what we assert: with the provider forced true the gate passes; the
  //    assertion is on the provider contract, verified via a counting hook).
  let hookCalls = 0
  predictive.setRotationHook(async () => { hookCalls += 1; return false })
  predictive.setIdentityProbe(async () => ({ address: '2a09:bac5:d560:1::', warp: 'on', colo: 'IAD' }))
  predictive.setActivityProvider(() => true)
  await predictive.prepareStandby({ force: true })
  assert(hookCalls >= 1, 'with activity present, standby prep must reach the rotation hook')

  console.log('PASS openhop background work is idle-gated; no hops without a recent fetch')
  testPassed = true
} catch (error) {
  console.error('FAIL openhop idle gate:', error)
  process.exitCode = 1
} finally {
  upstreamServer.close()
  socksServer.close()
  for (const name of [
    'VAPECODE_OPENHOP_SOCKS', 'VAPECODE_OPENHOP_TRACE_URL', 'VAPECODE_OPENHOP_ALLOW_PRIVATE',
    'VAPECODE_OPENHOP_ROTATION', 'VAPECODE_OPENHOP_TURBO', 'VAPECODE_OPENHOP_MAX_ROTATIONS',
    'VAPECODE_OPENHOP_PROBE', 'VAPECODE_OPENHOP_POOL_SIZE', 'VAPECODE_OPENHOP_IDLE_GRACE_MS',
    'VAPECODE_OPENHOP_BACKGROUND',
  ]) delete process.env[name]
  rmSync(tempRoot, { recursive: true, force: true })
  // Explicit exit: never linger as an idle zombie (see test-tunnel-refused).
  // stdout is piped in CI shells, so flush it synchronously first — a bare
  // process.exit() here can truncate the PASS line (observed in practice).
  try { process.stdout.write('') } catch { /* ignore */ }
  process.exit(testPassed ? 0 : 1)
}
