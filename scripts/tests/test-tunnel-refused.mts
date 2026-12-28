// Regression: a CONNECT refused by the local gateway during a hop (the
// SOCKS relay is mid-rotation) must not surface to the caller as a terminal
// 502 "Proxy refused to open a tunnel". The gateway answers 502 with its own
// body prefix; openHopFetch must treat that as a transient egress failure,
// rotate/retry inside its budgets, and succeed once the relay answers again.
// A genuine upstream 502 (different body) must pass through untouched.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-tunnel-'))
const stateDir = join(tempRoot, 'state')
mkdirSync(stateDir, { recursive: true })
process.env.VAPECODE_OPENHOP_STATE_DIR = stateDir
delete process.env.VAPECODE_OPENHOP_DISABLE
// No real WARP hop in this harness: rotation is a no-op outcome, turbo is
// off, and the transient loop is bounded by maxRotations. The behavior under
// test (gateway 502 treated as transient and retried) does not need a hop.
process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE = '1'
process.env.VAPECODE_OPENHOP_ROTATION = 'none'
process.env.VAPECODE_OPENHOP_TURBO = '0'
process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '3'
process.env.VAPECODE_OPENHOP_PROBE = '0'

// Upstream that returns a genuine 502 on its first hit and 200 after, so the
// pass-through branch is exercised too.
let upstreamHits = 0
const upstreamServer = createHttpServer((_req, res) => {
  upstreamHits += 1
  if (upstreamHits === 1) {
    res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
    res.end('upstream itself is down')
    return
  }
  res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
  res.end('ok-upstream')
})
await new Promise<void>((resolve, reject) => {
  upstreamServer.once('error', reject)
  upstreamServer.listen(0, '127.0.0.1', resolve)
})
const upstreamAddress = upstreamServer.address()
assert(upstreamAddress && typeof upstreamAddress === 'object')
const upstreamPort = upstreamAddress.port

// SOCKS5 stub whose first CONNECT is refused with reply code 0x05 (connection
// refused), simulating the relay being mid-hop. Later CONNECTs are forwarded
// to the local upstream server. Greeting probes (no CONNECT follows) are not
// counted: only real CONNECT requests consume the refusal.
let connectAttempts = 0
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
      let offset = 0
      if (atyp === 0x01) {
        if (buffer.length < 10) return
        offset = 8
      } else if (atyp === 0x03) {
        if (buffer.length < 5) return
        offset = 5 + buffer[4]
        if (buffer.length < offset + 2) return
      } else if (atyp === 0x04) {
        if (buffer.length < 22) return
        offset = 20
      } else {
        return fail()
      }
      if (buffer.length < offset + 2) return
      connectAttempts += 1
      const leftover = buffer.subarray(offset + 2)
      buffer = Buffer.alloc(0)
      if (connectAttempts === 1) {
        // Refuse the first tunnel the way a mid-hop relay does.
        socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        socket.end()
        return
      }
      stage = 'tunnel'
      socket.removeAllListeners('data')
      upstream = createConnection(upstreamPort, '127.0.0.1', () => {
        socket.write(Buffer.from([
          0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1,
          (upstreamPort >> 8) & 0xff, upstreamPort & 0xff,
        ]))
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
    if (stage === 'tunnel') {
      upstream?.write(chunk)
      return
    }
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

try {
  // First fetch: the gateway refuses the first tunnel (502 with our prefix).
  // openHopFetch must retry internally and come back with the genuine
  // upstream 502 on the second hit, NOT a gateway 502 and NOT a throw.
  const first = await egress.openHopFetch(`http://127.0.0.1:${upstreamPort}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free', messages: [] }),
  })
  const firstBody = await first.text()
  assert.equal(first.status, 502)
  assert.equal(firstBody, 'upstream itself is down')
  assert(connectAttempts >= 2, `expected a retry after the refused tunnel, got ${connectAttempts} CONNECTs`)

  // Second fetch: tunnel now accepted, upstream answers 200.
  const second = await egress.openHopFetch(`http://127.0.0.1:${upstreamPort}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free', messages: [] }),
  })
  assert.equal(second.status, 200)
  assert.equal(await second.text(), 'ok-upstream')

  console.log('PASS gateway 502 during hop is retried internally; genuine upstream 502 passes through')
} finally {
  upstreamServer.close()
  socksServer.close()
  delete process.env.VAPECODE_OPENHOP_SOCKS
  delete process.env.VAPECODE_OPENHOP_TRACE_URL
  delete process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE
  delete process.env.VAPECODE_OPENHOP_ROTATION
  delete process.env.VAPECODE_OPENHOP_TURBO
  delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
  delete process.env.VAPECODE_OPENHOP_PROBE
  rmSync(tempRoot, { recursive: true, force: true })
  // Explicit exit: egress.ts arms unref'd background timers (pool refill,
  // predictive loop) and a gateway listener. Without this the test process
  // can linger as an idle zombie that keeps hopping WARP after the suite
  // has passed (observed live: a PID survived >1 day doing exactly that).
  process.exit(0)
}
