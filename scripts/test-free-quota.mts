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
const requestBodies: string[] = []
const traceQueue: Array<{ ip: string; warp?: string }> = []
const traceServer = createHttpServer((_req, res) => {
  const entry = traceQueue.shift() ?? { ip: '2a09:bac5:1111:2222::1', warp: 'on' }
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

  const egress = await import('../src/services/openhop/egress.ts')
  const identity = await import('../src/services/openhop/identity.ts')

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
  traceQueue.push({ ip: before1 }, { ip: after1 })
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
  assert.equal(goActiveHits, 1)
  assert.equal(requestBodies.filter(body => body.includes('go active please')).length, 1)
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
  //    x-should-retry:false instead of looping.
  identity.clearBurnedBlocks()
  freeLimitHits = 0
  resetTrace()
  process.env.VAPECODE_OPENHOP_ROTATION = 'none'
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

  console.log('Recorded decision: free model quota is per-egress on anonymous FreeUsageLimitError (rotatable); FreeLimitGoActiveError is a workspace/plan model-selection refusal and must not rotate.')

  if (liveProbe) {
    // Opt-in live probe: compare anonymous `Bearer public` against the stored
    // OAuth credential across rotations. Never part of the default suite.
    process.env.VAPECODE_OPENHOP_ROTATION = process.env.VAPECODE_OPENHOP_ROTATION || 'warp'
    const baseUrl = process.env.OPENCODE_BASE_URL || 'https://opencode.ai/inference'
    const model = process.env.OPENCODE_MODEL || 'opencode/deepseek-v4.1-flash-free'
    const authModule = await import('../src/services/provider/auth.ts')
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
