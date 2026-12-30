import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Experiment harness for the free-model quota limit source.
//
// Upstream OpenCode distinguishes two 429 bodies on free models:
//   - FreeUsageLimitError    -> anonymous per-egress limit; rotating the egress
//                               /64 resets it (safe to burn + hop).
//   - FreeLimitGoActiveError -> the workspace has OpenCode Go, so the refusal is
//                               about model selection ("switch to a Go model").
//                               Hopping egress cannot fix it and it must never
//                               burn the block or retry.
//
// Default mode is fully offline: a local mock upstream + SOCKS5 mock + trace
// mock + fake warp CLI (same approach as scripts/test-openhop.mts). Set
// VAPECODE_LIVE_QUOTA_PROBE=1 to run the opt-in live probe against OpenCode
// inference with both auth variants; it is never run automatically.

const liveProbe = process.env.VAPECODE_LIVE_QUOTA_PROBE === '1'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-free-quota-'))
const fakeWarpLog = join(tempRoot, 'warp.log')
const fakeWarpCli = join(
  tempRoot,
  process.platform === 'win32' ? 'fake-warp.cmd' : 'fake-warp.sh',
)
if (process.platform === 'win32') {
  writeFileSync(
    fakeWarpCli,
    `@echo off\r\necho %*>>"${fakeWarpLog}"\r\necho {"status":"Connected"}\r\nexit /b 0\r\n`,
  )
} else {
  writeFileSync(
    fakeWarpCli,
    `#!/bin/sh\necho "$@" >> "${fakeWarpLog}"\necho '{"status":"Connected"}'\n`,
    { mode: 0o755 },
  )
}

let freeLimitHits = 0
let freeLimitRetryAfterHits = 0
let goActiveHits = 0
let turboLimitHits = 0
let turboAlwaysHits = 0
let breakerHits = 0
const requestBodies: string[] = []
const traceQueue: Array<{ ip: string; warp?: string }> = []
let traceFallbackCounter = 0
const traceServer = createHttpServer((_req, res) => {
  let entry = traceQueue.shift()
  if (!entry) {
    traceFallbackCounter += 1
    entry = {
      ip: `2a09:bac5:9000:${traceFallbackCounter.toString(16).padStart(4, '0')}::1`,
      warp: 'on',
    }
  }
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end(`fl=1\nip=${entry.ip}\nwarp=${entry.warp ?? 'on'}\ncolo=SJC\n`)
})

function warpHopCount(): number {
  if (!existsSync(fakeWarpLog)) return 0
  return readFileSync(fakeWarpLog, 'utf8')
    .split('\n')
    .filter(line => line.includes('rotate-keys')).length
}

function readBody(req: any): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

const FREE_USAGE_LIMIT_BODY = {
  type: 'error',
  error: {
    type: 'FreeUsageLimitError',
    message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
  },
}

const GO_ACTIVE_BODY = {
  type: 'error',
  error: {
    type: 'FreeLimitGoActiveError',
    message: 'Free usage limit reached. This workspace has OpenCode Go.',
  },
  metadata: { workspace: 'wrk_go', reason: 'go_active' },
}

const upstreamServer = createHttpServer(async (req, res) => {
  const raw = await readBody(req)
  requestBodies.push(raw)
  const body = raw.toLowerCase()
  if (body.includes('go active')) {
    goActiveHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify(GO_ACTIVE_BODY))
    return
  }
  if (body.includes('breaker please')) {
    breakerHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify(FREE_USAGE_LIMIT_BODY))
    return
  }
  if (body.includes('turbo limit always')) {
    turboAlwaysHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify(FREE_USAGE_LIMIT_BODY))
    return
  }
  if (body.includes('turbo limit please') && turboLimitHits < 6) {
    turboLimitHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify(FREE_USAGE_LIMIT_BODY))
    return
  }
  if (body.includes('free limit retry-after') && freeLimitRetryAfterHits === 0) {
    freeLimitRetryAfterHits += 1
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '3600',
    })
    res.end(JSON.stringify(FREE_USAGE_LIMIT_BODY))
    return
  }
  if (body.includes('transient throttle')) {
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '30',
    })
    res.end(JSON.stringify({ error: { message: 'Too Many Requests' } }))
    return
  }
  if (
    body.includes('free limit') &&
    !body.includes('retry-after') &&
    freeLimitHits === 0
  ) {
    freeLimitHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify(FREE_USAGE_LIMIT_BODY))
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id: 'cmpl_ok', choices: [{ message: { content: 'ok' } }] }))
})

function handleSocksConnection(socket: net.Socket) {
  let buffer = Buffer.alloc(0)
  let stage: 'greeting' | 'request' | 'tunnel' = 'greeting'
  const onData = (chunk: Buffer) => {
    if (stage === 'tunnel') return
    buffer = Buffer.concat([buffer, chunk])
    processBuffer()
  }
  const fail = () => socket.destroy()
  const processBuffer = () => {
    if (stage === 'greeting') {
      if (buffer.length < 2) return
      if (buffer[0] !== 0x05) return fail()
      const methods = buffer[1]
      if (buffer.length < 2 + methods) return
      if (!Array.from(buffer.subarray(2, 2 + methods)).includes(0x00)) return fail()
      socket.write(Buffer.from([0x05, 0x00]))
      buffer = buffer.subarray(2 + methods)
      stage = 'request'
      processBuffer()
    }
    if (stage === 'request') {
      if (buffer.length < 4) return
      if (buffer[0] !== 0x05 || buffer[1] !== 0x01) return fail()
      const atyp = buffer[3]
      let host = ''
      let offset = 0
      if (atyp === 0x01) {
        if (buffer.length < 10) return
        host = Array.from(buffer.subarray(4, 8)).join('.')
        offset = 8
      } else if (atyp === 0x03) {
        if (buffer.length < 5) return
        const length = buffer[4]
        if (buffer.length < 5 + length + 2) return
        host = buffer.subarray(5, 5 + length).toString('utf8')
        offset = 5 + length
      } else if (atyp === 0x04) {
        if (buffer.length < 4 + 16 + 2) return
        const parts: string[] = []
        for (let index = 0; index < 16; index += 2) {
          parts.push(buffer.subarray(4 + index, 6 + index).readUInt16BE(0).toString(16))
        }
        host = parts.join(':')
        offset = 4 + 16
      } else {
        return fail()
      }
      if (buffer.length < offset + 2) return
      const port = buffer.readUInt16BE(offset)
      const leftover = buffer.subarray(offset + 2)
      buffer = Buffer.alloc(0)
      stage = 'tunnel'
      socket.off('data', onData)
      const pending: Buffer[] = []
      const onPending = (chunk: Buffer) => pending.push(chunk)
      socket.on('data', onPending)
      const target = net.connect({ host, port }, () => {
        if (socket.destroyed) {
          target.destroy()
          return
        }
        socket.off('data', onPending)
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]))
        const data = pending.length ? Buffer.concat([leftover, ...pending]) : leftover
        if (data.length) target.write(data)
        target.pipe(socket)
        socket.pipe(target)
        socket.resume()
      })
      target.on('error', () => socket.destroy())
      socket.on('close', () => target.destroy())
      socket.on('error', () => target.destroy())
    }
  }
  socket.on('data', onData)
  socket.on('error', () => {})
}

let exitCode = 0
try {
  await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  const socksServer = net.createServer(handleSocksConnection)
  await new Promise<void>(resolve => socksServer.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => traceServer.listen(0, '127.0.0.1', resolve))
  const upstreamAddress = upstreamServer.address()
  const socksAddress = socksServer.address()
  const traceAddress = traceServer.address()
  assert(upstreamAddress && typeof upstreamAddress === 'object')
  assert(socksAddress && typeof socksAddress === 'object')
  assert(traceAddress && typeof traceAddress === 'object')
  const upstreamPort = upstreamAddress.port
  const socksPort = socksAddress.port
  const tracePort = traceAddress.port

  mkdirSync(join(tempRoot, 'data'), { recursive: true })
  process.env.OPENCODE_DATA_DIR = join(tempRoot, 'data')
  process.env.OPENCODE_CONFIG_DIR = join(tempRoot, 'config')
  process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
  delete process.env.VAPECODE_OPENHOP_PROBE
  process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksPort}`
  process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`
  process.env.VAPECODE_WARP_CLI = fakeWarpCli
  process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = '0'
  process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS = '0'
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE = '1'
  delete process.env.VAPECODE_OPENHOP_ROTATION
  delete process.env.VAPECODE_OPENHOP_DISABLE
  delete process.env.VAPECODE_OPENHOP_HOP_TRIES
  delete process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS
  // Cross-session broker, mined pool, quota pacing and predictive pre-rotation
  // default ON in production; this harness asserts exact SOCKS hop counts, so
  // pin them off and cover them in their own scenarios.
  process.env.VAPECODE_OPENHOP_BROKER = '0'
  process.env.VAPECODE_OPENHOP_POOL = '0'
  process.env.VAPECODE_OPENHOP_PACING = '0'
  process.env.VAPECODE_OPENHOP_PREDICTIVE = '0'

  const egress = await import('../../src/services/openhop/egress.ts')
  const identity = await import('../../src/services/openhop/identity.ts')

  const directUrl = `http://127.0.0.1:${upstreamPort}/openai/v1/chat/completions`
  const post = (message: string) =>
    egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    })
  const resetTrace = () => {
    traceQueue.length = 0
  }

  // 1. FreeUsageLimitError (anonymous per-egress limit): confirmed burn, WARP
  //    hop, rotation epoch advances, retry succeeds.
  identity.clearBurnedBlocks()
  freeLimitHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  const before1 = '2a09:bac5:2101:0001::1'
  const after1 = '2a09:bac5:2101:0002::1'
  // Switch-block resolution probe first (snapshot empty at session start),
  // then the rotation's before-probe and the fresh block.
  traceQueue.push({ ip: before1 }, { ip: before1 }, { ip: after1 })
  const hopsBefore1 = warpHopCount()
  const epochBefore1 = egress.getEgressRotationEpoch()
  let response = await post('free limit please')
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(freeLimitHits, 1)
  assert.equal(warpHopCount(), hopsBefore1 + 1)
  assert.equal(egress.getEgressRotationEpoch(), epochBefore1 + 1)
  assert.equal(identity.isBurnedBlock(before1), true)
  assert.equal(identity.isBurnedBlock(after1), false)
  assert.equal(egress.getOpenHopStats().lastEgressBlock, '2a09:bac5:2101:0002::')
  console.log('PASS FreeUsageLimitError rotates egress, advances epoch, burns old block and retries')

  // 2. FreeLimitGoActiveError (workspace has OpenCode Go): the refusal is about
  //    model selection, not egress quota. No rotation, no burn, no retry, and
  //    the response is marked non-retryable.
  identity.clearBurnedBlocks()
  goActiveHits = 0
  resetTrace()
  const before2 = '2a09:bac5:2102:0001::1'
  traceQueue.push({ ip: before2 })
  const hopsBefore2 = warpHopCount()
  const epochBefore2 = egress.getEgressRotationEpoch()
  const statsBefore2 = egress.getOpenHopStats()
  response = await post('go active please')
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-should-retry'), 'false')
  const goBody = await response.json()
  assert.equal(goBody.error.type, 'FreeLimitGoActiveError')
  // Test-IP-first probes the fresh block first (one tiny request), then
  // the real request goes out and gets the same refusal. The GoActive
  // verdict is 'unknown' to the probe — never a burn/rotation — so both
  // requests are visible upstream but zero hops are spent.
  assert.equal(goActiveHits, 2)
  assert.equal(requestBodies.filter(body => body.includes('go active please')).length, 2)
  assert.equal(warpHopCount(), hopsBefore2)
  assert.equal(egress.getEgressRotationEpoch(), epochBefore2)
  assert.equal(identity.isBurnedBlock(before2), false)
  assert.equal(identity.burnedBlockCount(), 0)
  assert.equal(egress.getOpenHopStats().freeLimitHits, statsBefore2.freeLimitHits)
  console.log('PASS FreeLimitGoActiveError is returned without rotation, burn or retry')

  // 3. FreeUsageLimitError with retry-after still rotates (exhaustion wording
  //    wins over the retry-after throttle heuristic).
  identity.clearBurnedBlocks()
  freeLimitHits = 0
  resetTrace()
  const before3 = '2a09:bac5:2103:0001::1'
  const after3 = '2a09:bac5:2103:0002::1'
  traceQueue.push({ ip: before3 }, { ip: after3 })
  const epochBefore3 = egress.getEgressRotationEpoch()
  response = await post('free limit retry-after')
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(egress.getEgressRotationEpoch(), epochBefore3 + 1)
  assert.equal(identity.isBurnedBlock(before3), true)
  console.log('PASS exhaustion body with retry-after still rotates')

  // 4. Plain 429 with retry-after: transient throttle, returned as-is, no
  //    rotation and no burn (epoch unchanged).
  identity.clearBurnedBlocks()
  resetTrace()
  const epochBefore4 = egress.getEgressRotationEpoch()
  const hopsBefore4 = warpHopCount()
  response = await post('transient throttle')
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '30')
  await response.text()
  assert.equal(egress.getEgressRotationEpoch(), epochBefore4)
  assert.equal(warpHopCount(), hopsBefore4)
  assert.equal(identity.burnedBlockCount(), 0)
  console.log('PASS transient 429 with retry-after passes through unchanged')

  // 5. Exhaustion when rotation is unavailable returns the 429 with
  //    x-should-retry:false instead of looping. Bounded (non-turbo) mode
  //    only: with turbo ON this fetch would hold on backoff forever instead
  //    of surfacing — pin turbo off for this scenario.
  identity.clearBurnedBlocks()
  freeLimitHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_ROTATION = 'none'
  process.env.VAPECODE_OPENHOP_TURBO = '0'
  const before5 = '2a09:bac5:2105:0001::1'
  traceQueue.push({ ip: before5 })
  const epochBefore5 = egress.getEgressRotationEpoch()
  response = await post('free limit when rotation off')
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-should-retry'), 'false')
  await response.text()
  assert.equal(egress.getEgressRotationEpoch(), epochBefore5)
  assert.equal(identity.isBurnedBlock(before5), false)
  console.log('PASS exhausted free limit without rotation returns non-retryable 429')
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  delete process.env.VAPECODE_OPENHOP_TURBO

  // 6. Turbo mode resolution: explicit env wins; otherwise the global config
  //    default (openhopTurboMode: true) applies.
  const savedNodeEnv = process.env.NODE_ENV
  const savedTurboEnv = process.env.VAPECODE_OPENHOP_TURBO
  process.env.NODE_ENV = 'test'
  for (const value of ['1', 'true', 'on', 'TRUE', ' On ']) {
    process.env.VAPECODE_OPENHOP_TURBO = value
    assert.equal(egress.isOpenHopTurboModeEnabled(), true, `turbo env ${JSON.stringify(value)}`)
  }
  for (const value of ['0', 'false', 'off', 'FALSE', ' Off ']) {
    process.env.VAPECODE_OPENHOP_TURBO = value
    assert.equal(egress.isOpenHopTurboModeEnabled(), false, `turbo env ${JSON.stringify(value)}`)
  }
  delete process.env.VAPECODE_OPENHOP_TURBO
  assert.equal(egress.isOpenHopTurboModeEnabled(), true)
  // Env off overrides config true.
  process.env.VAPECODE_OPENHOP_TURBO = 'off'
  assert.equal(egress.isOpenHopTurboModeEnabled(), false)
  delete process.env.VAPECODE_OPENHOP_TURBO
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = savedNodeEnv
  if (savedTurboEnv === undefined) delete process.env.VAPECODE_OPENHOP_TURBO
  else process.env.VAPECODE_OPENHOP_TURBO = savedTurboEnv
  console.log('PASS isOpenHopTurboModeEnabled honors env overrides and global-config default')

  // 7. Turbo ON (default unlimited): FreeUsageLimitError rotates past the old
  //    cap of 3 rotations until the upstream succeeds. Breaker disabled here:
  //    this scenario exercises unbounded rotation, covered separately in 7b.
  identity.clearBurnedBlocks()
  turboLimitHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER = '0'
  process.env.VAPECODE_OPENHOP_TURBO = '1'
  delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
  const epochBefore7 = egress.getEgressRotationEpoch()
  const statsBefore7 = egress.getOpenHopStats()
  const turboMarker = 'turbo limit please'
  const hitsBefore7 = requestBodies.filter(body => body.includes(turboMarker)).length
  const hopsBefore7 = warpHopCount()
  response = await post(turboMarker)
  assert.equal(response.status, 200)
  await response.text()
  const hitsAfter7 = requestBodies.filter(body => body.includes(turboMarker)).length
  const statsAfter7 = egress.getOpenHopStats()
  assert.equal(turboLimitHits, 6)
  // Test-IP-first spends one probe per fresh block before the real request
  // (6 limited probes + the real attempts): upstream sees one more
  // 'turbo limit please' than the pre-probe count. The six 429s go to the
  // probes (burned + rotated silently, user payload untouched) and the
  // real request succeeds on the first working block.
  assert.equal(hitsAfter7 - hitsBefore7, 8)
  assert(statsAfter7.retries >= statsBefore7.retries + 6)
  assert(statsAfter7.freeLimitHits >= statsBefore7.freeLimitHits + 6)
  assert(egress.getEgressRotationEpoch() >= epochBefore7 + 6)
  assert(warpHopCount() >= hopsBefore7 + 6)
  console.log('PASS turbo mode rotates past the default cap until upstream succeeds')

  // 7b. Circuit breaker: in turbo mode, a free limit that survives egress
  //     rotations must surface non-retryable instead of rotating forever
  //     (the "quota is per-account now" world). Hits count only when the
  //     attempt ran at a newer rotation epoch than the previous attempt.
  //     Scenario 7 above disables the breaker outright (env 0) because it
  //     exercises unbounded rotation; tripping is covered here.
  identity.clearBurnedBlocks()
  breakerHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_TURBO = '1'
  process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER = '3'
  delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
  const breakerMarker = 'breaker please'
  const breakerHitsBefore = requestBodies.filter(body => body.includes(breakerMarker)).length
  const epochBeforeBreaker = egress.getEgressRotationEpoch()
  response = await post(breakerMarker)
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-should-retry'), 'false')
  assert.equal(response.headers.get('x-openhop-giveup'), 'rotation-ineffective')
  await response.text()
  const breakerHitsAfter = requestBodies.filter(body => body.includes(breakerMarker)).length
  // First hit is on the starting block; survivals 1..3 land on new blocks.
  assert.equal(breakerHitsAfter - breakerHitsBefore, 4)
  assert.equal(breakerHits, 4)
  assert.equal(egress.getEgressRotationEpoch(), epochBeforeBreaker + 3)
  assert.equal(egress.circuitBreakerLimit(), 3)
  delete process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER
  assert.equal(egress.circuitBreakerLimit(), 3)
  process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER = '0'
  assert.equal(egress.circuitBreakerLimit(), 0)
  delete process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER
  delete process.env.VAPECODE_OPENHOP_TURBO
  console.log('PASS circuit breaker surfaces persistent free limit after verified egress changes')

  // 7c. The breaker must still trip with probe-derived block identity
  //     unavailable (probe disabled): survivals count by rotation epoch,
  //     so a probe-less turbo fetch cannot spin forever.
  identity.clearBurnedBlocks()
  breakerHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_TURBO = '1'
  process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER = '3'
  process.env.VAPECODE_OPENHOP_PROBE = '0'
  delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
  const epochBeforeProbeLess = egress.getEgressRotationEpoch()
  const probeLessDeadline = Date.now() + 60_000
  response = await Promise.race([
    post(breakerMarker),
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('probe-less breaker fetch hung (no trip)')), 60_000),
    ),
  ])
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-openhop-giveup'), 'rotation-ineffective')
  await response.text()
  assert.equal(breakerHits, 4)
  assert.equal(egress.getEgressRotationEpoch(), epochBeforeProbeLess + 3)
  assert.ok(Date.now() < probeLessDeadline)
  delete process.env.VAPECODE_OPENHOP_PROBE
  delete process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER
  delete process.env.VAPECODE_OPENHOP_TURBO
  console.log('PASS circuit breaker trips without probe-derived block identity')

  // 8. Turbo OFF restores the default cap: fail fast after 3 rotations with a
  //    non-retryable 429.
  identity.clearBurnedBlocks()
  turboAlwaysHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER = '0'
  process.env.VAPECODE_OPENHOP_TURBO = 'off'
  delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
  const alwaysMarker = 'turbo limit always'
  const alwaysHitsBefore8 = requestBodies.filter(body => body.includes(alwaysMarker)).length
  const epochBefore8 = egress.getEgressRotationEpoch()
  response = await post(alwaysMarker)
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-should-retry'), 'false')
  await response.text()
  const alwaysHitsAfter8 = requestBodies.filter(body => body.includes(alwaysMarker)).length
  assert.equal(alwaysHitsAfter8 - alwaysHitsBefore8, 4)
  assert.equal(turboAlwaysHits, 4)
  assert.equal(egress.getEgressRotationEpoch(), epochBefore8 + 3)
  console.log('PASS turbo off caps rotations at 3 and returns non-retryable 429')

  // 9. Turbo contract (hard): an explicit VAPECODE_OPENHOP_MAX_ROTATIONS
  //    never caps a turbo fetch — the fetch keeps rotating past the env cap
  //    until the caller aborts. (The override still applies in bounded
  //    non-turbo mode, covered by scenario 8's default cap.)
  identity.clearBurnedBlocks()
  turboAlwaysHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_CIRCUIT_BREAKER = '0'
  process.env.VAPECODE_OPENHOP_TURBO = '1'
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '1'
  const epochBefore9 = egress.getEgressRotationEpoch()
  const controller9 = new AbortController()
  const pending9 = egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: alwaysMarker }),
    signal: controller9.signal,
  })
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert(turboAlwaysHits >= 2, `expected rotation past the env cap, got ${turboAlwaysHits} hits`)
  assert(egress.getEgressRotationEpoch() >= epochBefore9 + 1, 'expected at least one rotation past the env cap')
  let settled9 = false
  void pending9.then(() => { settled9 = true }).catch(() => { settled9 = true })
  assert.equal(settled9, false, 'turbo fetch settled at the env rotation cap instead of continuing')
  controller9.abort()
  await assert.rejects(pending9, /aborted/i)
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  delete process.env.VAPECODE_OPENHOP_TURBO
  console.log('PASS turbo ignores env rotation cap: keeps rotating until abort')

  // 10. FreeLimitGoActiveError still returns non-retryable without rotation
  //     when turbo mode is ON.
  identity.clearBurnedBlocks()
  goActiveHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_TURBO = '1'
  delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
  const epochBefore10 = egress.getEgressRotationEpoch()
  const hopsBefore10 = warpHopCount()
  const statsBefore10 = egress.getOpenHopStats()
  const goActiveHitsBefore10 = requestBodies.filter(body => body.includes('go active please')).length
  response = await post('go active please')
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-should-retry'), 'false')
  const goBodyTurbo = await response.json()
  assert.equal(goBodyTurbo.error.type, 'FreeLimitGoActiveError')
  assert.equal(goActiveHits, 1)
  assert.equal(
    requestBodies.filter(body => body.includes('go active please')).length,
    goActiveHitsBefore10 + 1,
  )
  assert.equal(warpHopCount(), hopsBefore10)
  assert.equal(egress.getEgressRotationEpoch(), epochBefore10)
  assert.equal(identity.burnedBlockCount(), 0)
  assert.equal(egress.getOpenHopStats().freeLimitHits, statsBefore10.freeLimitHits)
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  delete process.env.VAPECODE_OPENHOP_TURBO
  console.log('PASS turbo mode leaves FreeLimitGoActiveError non-retryable with no rotation')

  // 11. Turbo/tor-fallback config toggles (the /openhop Config tab writes
  //     these same keys): saveGlobalConfig flips are observable through
  //     isOpenHopTurboModeEnabled / isOpenHopTorFallbackEnabled. Under
  //     NODE_ENV=test only the in-memory TEST_GLOBAL_CONFIG_FOR_TESTING
  //     changes.
  const configModule = await import('../../src/utils/settings/config.ts')
  const commandNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'
  try {
    assert.equal(configModule.getGlobalConfig().openhopTurboMode, true)
    configModule.saveGlobalConfig(current => ({ ...current, openhopTurboMode: false }))
    assert.equal(egress.isOpenHopTurboModeEnabled(), false)
    configModule.saveGlobalConfig(current => ({ ...current, openhopTurboMode: true }))
    assert.equal(egress.isOpenHopTurboModeEnabled(), true)
    delete process.env.VAPECODE_OPENHOP_TOR_FALLBACK
    assert.equal(egress.isOpenHopTorFallbackEnabled(), false)
    configModule.saveGlobalConfig(current => ({ ...current, openhopTorFallback: true }))
    assert.equal(egress.isOpenHopTorFallbackEnabled(), true)
    configModule.saveGlobalConfig(current => ({ ...current, openhopTorFallback: false }))
    assert.equal(egress.isOpenHopTorFallbackEnabled(), false)
  } finally {
    if (commandNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = commandNodeEnv
  }
  console.log('PASS turbo/tor-fallback config toggles are observable via egress gates')

  console.log('Recorded decision: free model quota is per-egress on anonymous FreeUsageLimitError (rotatable); FreeLimitGoActiveError is a workspace/plan model-selection refusal and must not rotate.')

  if (liveProbe) {
    // Opt-in live probe: compare anonymous `Bearer public` against the stored
    // OAuth credential across rotations. Never part of the default suite.
    process.env.VAPECODE_OPENHOP_ROTATION = process.env.VAPECODE_OPENHOP_ROTATION || 'warp'
    const baseUrl = process.env.OPENCODE_BASE_URL || 'https://opencode.ai/inference'
    const model = process.env.OPENCODE_MODEL || 'opencode/deepseek-v4.1-flash-free'
    const authModule = await import('../../src/services/provider/auth.ts')
    const credential = await authModule.resolveOpenCodeCredential({
      providerID: 'opencode',
      provider: undefined,
      baseURL: baseUrl,
    })
    const variants: Array<{ name: string; token: string }> = [
      { name: 'public', token: 'public' },
    ]
    if (credential.token && credential.token !== 'public') {
      variants.push({ name: `oauth:${credential.source}`, token: credential.token })
    }
    for (const variant of variants) {
      const url = `${baseUrl.replace(/\/$/, '')}/openai/v1/chat/completions`
      const responseLive = await egress.openHopFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${variant.token}`,
          'x-opencode-client': 'cli',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      })
      const text = await responseLive.text()
      console.log(
        `LIVE ${variant.name}: status=${responseLive.status} retry-after=${responseLive.headers.get('retry-after') ?? '-'} body=${text.slice(0, 240)}`,
      )
    }
  } else {
    console.log('SKIP live quota probe (set VAPECODE_LIVE_QUOTA_PROBE=1 to run)')
  }
} catch (error) {
  exitCode = 1
  console.error(error)
} finally {
  await new Promise<void>(resolve => upstreamServer.close(() => resolve()))
  await new Promise<void>(resolve => traceServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

process.exit(exitCode)
