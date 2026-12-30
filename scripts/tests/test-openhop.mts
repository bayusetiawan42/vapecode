import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-openhop-'))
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
const slowWarpDir = join(tempRoot, 'slow warp & dir')
mkdirSync(slowWarpDir, { recursive: true })
const slowWarpCli = join(
  slowWarpDir,
  process.platform === 'win32' ? 'slow-warp.cmd' : 'slow-warp.sh',
)
const slowMarker = join(tempRoot, 'slow-marker.txt')
const argEchoCli = join(
  slowWarpDir,
  process.platform === 'win32' ? 'echo-arg.cmd' : 'echo-arg.sh',
)
const injectionMarker = join(tempRoot, 'injected.txt')
if (process.platform === 'win32') {
  writeFileSync(
    argEchoCli,
    `@echo off\r\necho ARG1=[%*]\r\nexit /b 0\r\n`,
  )
  writeFileSync(
    slowWarpCli,
    `@echo off\r\nstart "" /b cmd /d /s /c "ping -n 3 127.0.0.1 >nul & echo survived>"${slowMarker}""\r\nping -n 30 127.0.0.1 >nul\r\nexit /b 0\r\n`,
  )
} else {
  writeFileSync(argEchoCli, `#!/bin/sh\necho "ARG1=[$1]"\n`, { mode: 0o755 })
  writeFileSync(
    slowWarpCli,
    `#!/bin/sh\n(sleep 2; echo survived > "${slowMarker}") &\nsleep 30\n`,
    { mode: 0o755 },
  )
}
let freeLimitHits = 0
let torFreeLimitHits = 0
let directReplayHits = 0
let plain429Hits = 0
let alwaysLimitHits = 0
let turboCapHits = 0
let lateSuccessHits = 0
let torControlCommands = ''
let traceDelayMs = 0
const traceQueue: Array<{ ip: string; warp?: string; colo?: string }> = []
const traceServer = createHttpServer((_req, res) => {
  const reply = () => {
    const entry = traceQueue.shift() ?? { ip: '2a09:bac5:1111:2222::1', warp: 'on', colo: 'SJC' }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`fl=1\nip=${entry.ip}\nwarp=${entry.warp ?? 'on'}\ncolo=${entry.colo ?? 'SJC'}\n`)
  }
  if (traceDelayMs > 0) setTimeout(reply, traceDelayMs)
  else reply()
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

let ipv6UpstreamServer: ReturnType<typeof createHttpServer> | undefined

const upstreamRequests: Array<{
  url: string
  authorization?: string
  sessionId?: string
  projectId?: string
  client?: string
  userAgent?: string
  body: any
}> = []

const upstreamServer = createHttpServer(async (req, res) => {
  const raw = await readBody(req)
  let body: any = {}
  try {
    body = raw ? JSON.parse(raw) : {}
  } catch {
    body = {}
  }
  upstreamRequests.push({
    url: req.url ?? '',
    authorization: req.headers.authorization as string | undefined,
    sessionId: req.headers['x-opencode-session-id'] as string | undefined,
    projectId: req.headers['x-opencode-project'] as string | undefined,
    client: req.headers['x-opencode-client'] as string | undefined,
    userAgent: req.headers['user-agent'] as string | undefined,
    body,
  })
  const bodyText = JSON.stringify(body)
  if (bodyText.includes('plain 429') && plain429Hits === 0) {
    plain429Hits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Too Many Requests' } }))
    return
  }
  if (bodyText.includes('throttle with retry-after')) {
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '30',
    })
    res.end(JSON.stringify({ error: { message: 'Too Many Requests' } }))
    return
  }
  if (bodyText.includes('late success')) {
    lateSuccessHits += 1
    // Burn the first three egresses, then succeed: rotation must keep
    // trying past multiple free-limit 429s instead of surfacing one.
    if (lateSuccessHits <= 3) {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: {
            type: 'FreeUsageLimitError',
            message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
          },
        }),
      )
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, late: true }))
    return
  }
  if (bodyText.includes('turbo cap limit')) {
    turboCapHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          type: 'FreeUsageLimitError',
          message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
        },
      }),
    )
    return
  }
  if (
    bodyText.includes('always limit') ||
    bodyText.includes('non-replayable')
  ) {
    alwaysLimitHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          type: 'FreeUsageLimitError',
          message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
        },
      }),
    )
    return
  }
  if (bodyText.includes('direct replay') && directReplayHits === 0) {
    directReplayHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          type: 'FreeUsageLimitError',
          message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
        },
      }),
    )
    return
  }
  if (JSON.stringify(body).includes('rotate me') && freeLimitHits === 0) {
    freeLimitHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          type: 'FreeUsageLimitError',
          message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
        },
      }),
    )
    return
  }
  if (JSON.stringify(body).includes('rotate tor') && torFreeLimitHits === 0) {
    torFreeLimitHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          type: 'FreeUsageLimitError',
          message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
        },
      }),
    )
    return
  }
  if (req.url?.includes('/anthropic/v1/messages')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_paid',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'paid ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
    )
    return
  }
  if (req.url?.includes('/openai/v1/chat/completions')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl_mock',
        object: 'chat.completion',
        model: body.model,
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }),
    )
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
})

const socksConnections: Array<{ host: string; port: number }> = []
const socksHandshakeRecords: Array<{ host: string; port: number; closed: boolean }> = []
let socksReplyDelayMs = 0
let torDefaultSocksServer: net.Server | undefined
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
      const offered = Array.from(buffer.subarray(2, 2 + methods))
      if (!offered.includes(0x00)) return fail()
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
        if (buffer.length < 4 + 4 + 2) return
        host = Array.from(buffer.subarray(4, 8)).join('.')
        offset = 4 + 4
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
      buffer = buffer.subarray(offset + 2)
      stage = 'tunnel'
      socket.off('data', onData)
      socksConnections.push({ host, port })
      const record = { host, port, closed: false }
      socksHandshakeRecords.push(record)
      socket.once('close', () => {
        record.closed = true
      })
      const pendingChunks: Buffer[] = []
      const onPendingData = (chunk: Buffer) => {
        pendingChunks.push(chunk)
      }
      socket.on('data', onPendingData)
      socket.resume()
      const leftover = buffer
      buffer = Buffer.alloc(0)
      let target: net.Socket | undefined
      let delayTimer: ReturnType<typeof setTimeout> | undefined
      socket.once('close', () => {
        if (delayTimer) clearTimeout(delayTimer)
        target?.destroy()
      })
      const connectTarget = () => {
        if (socket.destroyed) return
        target = net.connect({ host, port }, () => {
          if (socket.destroyed) {
            target?.destroy()
            return
          }
          socket.off('data', onPendingData)
          const dataToForward = pendingChunks.length
            ? Buffer.concat([leftover, ...pendingChunks])
            : leftover
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]))
          if (dataToForward.length) target?.write(dataToForward)
          target?.pipe(socket)
          socket.pipe(target!)
          socket.resume()
        })
        target.on('error', () => socket.destroy())
      }
      if (socksReplyDelayMs > 0) {
        delayTimer = setTimeout(connectTarget, socksReplyDelayMs)
      } else {
        connectTarget()
      }
      socket.on('error', () => target?.destroy())
    }
  }

  socket.on('data', onData)
  socket.on('error', () => {})
}
const socksServer = net.createServer(handleSocksConnection)

const torControlServer = net.createServer(socket => {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    buffer += chunk
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n')
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (!line) continue
      torControlCommands += `${line}\n`
      if (line.startsWith('QUIT')) {
        socket.end('250 closing connection\r\n')
      } else {
        socket.write('250 OK\r\n')
      }
    }
  })
  socket.on('error', () => {})
})

let exitCode = 0
try {
  await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => socksServer.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => torControlServer.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => traceServer.listen(0, '127.0.0.1', resolve))
  const upstreamAddress = upstreamServer.address()
  const socksAddress = socksServer.address()
  const torControlAddress = torControlServer.address()
  const traceAddress = traceServer.address()
  assert(upstreamAddress && typeof upstreamAddress === 'object')
  assert(socksAddress && typeof socksAddress === 'object')
  assert(torControlAddress && typeof torControlAddress === 'object')
  assert(traceAddress && typeof traceAddress === 'object')
  const upstreamPort = upstreamAddress.port
  const socksPort = socksAddress.port
  const torControlPort = torControlAddress.port
  const tracePort = traceAddress.port

  delete process.env.VAPECODE_MODELS_OFFLINE
  delete process.env.VAPECODE_MODELS_URL
  delete process.env.VAPECODE_SKIP_MODELS_SYNC
  process.env.VAPECODE_MODELS_PATH = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../fixtures/models-catalog.json',
  )
  process.env.OPENCODE_DATA_DIR = join(tempRoot, 'data')
  process.env.OPENCODE_CONFIG_DIR = join(tempRoot, 'config')
  process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${upstreamPort}/inference`
  process.env.OPENCODE_MODEL = 'opencode/deepseek-v4.1-flash-free'
  process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
  process.env.VAPECODE_OPENHOP_PROBE = '0'
  process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksPort}`
  process.env.VAPECODE_WARP_CLI = fakeWarpCli
  process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = '0'
  process.env.FAKE_WARP_LOG = fakeWarpLog
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  // Legacy rotation assertions expect the full hop sequence (rotate-keys +
  // endpoint reset + disconnect + connect). Fast hop is the production
  // default; scenarios exercising it set the env explicitly.
  process.env.VAPECODE_OPENHOP_FAST_HOP = '0'
  // Rotation-failure cooldown is a cross-request stampede guard; scenarios
  // that fail a rotation and immediately rotate again pin it off.
  process.env.VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS = '0'
  // The new cross-session broker, mined egress pool, quota pacing and
  // predictive pre-rotation default ON in production. Legacy rotation
  // scenarios assert exact SOCKS connection counts and hop sequences, so pin
  // them off here and enable them per-scenario where covered.
  process.env.VAPECODE_OPENHOP_BROKER = '0'
  process.env.VAPECODE_OPENHOP_POOL = '0'
  process.env.VAPECODE_OPENHOP_PACING = '0'
  process.env.VAPECODE_OPENHOP_PREDICTIVE = '0'
  // Per-block concurrency cap and min-hop-gap are covered by their own
  // scenarios; legacy scenarios assert exact hop/probe counts with
  // back-to-back hops, so pin them off here and enable per-scenario.
  process.env.VAPECODE_OPENHOP_MAX_INFLIGHT_PER_BLOCK = '0'
  process.env.VAPECODE_OPENHOP_MIN_HOP_GAP_MS = '0'
  // Most scenarios pin the bounded (non-turbo) rotation policy explicitly;
  // turbo coverage sets VAPECODE_OPENHOP_TURBO=1 in its own blocks. Without
  // this, the config-throw fallback (turbo defaults ON) makes the legacy
  // expectations below nondeterministic.
  process.env.VAPECODE_OPENHOP_TURBO = '0'
  // Tests target loopback mock servers through the gateway; allowlist them.
  process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE = '1'
  delete process.env.OPENCODE_API_KEY
  delete process.env.VAPECODE_OPENHOP_DISABLE
  delete process.env.XDG_DATA_HOME
  delete process.env.XDG_CONFIG_HOME
  for (const key of [
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
  ]) {
    delete process.env[key]
  }

  const { createOpenCodeFetch } = await import('../../src/services/provider/bridge.ts')
  const connect = await import('../../src/services/provider/connect.ts')
  const catalog = await import('../../src/services/provider/catalogSync.ts')
  const egress = await import('../../src/services/openhop/egress.ts')
  const identity = await import('../../src/services/openhop/identity.ts')

  // 0a0. Turbo resolution: with no env override and an unreadable global
  //      config (standalone tests never enableConfigs), turbo defaults ON
  //      instead of silently downgrading — and the fallback is logged once.
  {
    const savedTurboFallbackEnv = process.env.VAPECODE_OPENHOP_TURBO
    delete process.env.VAPECODE_OPENHOP_TURBO
    try {
      assert.equal(egress.isOpenHopTurboModeEnabled(), true)
      assert.equal(egress.isOpenHopTurboModeEnabled(), true)
      const fallbackEvents = egress
        .getOpenHopStats()
        .recent.filter(event => event.message.includes('defaulting to ON'))
      assert.equal(fallbackEvents.length, 1)
      // Opting out stays explicit via env.
      process.env.VAPECODE_OPENHOP_TURBO = '0'
      assert.equal(egress.isOpenHopTurboModeEnabled(), false)
      process.env.VAPECODE_OPENHOP_TURBO = '1'
      assert.equal(egress.isOpenHopTurboModeEnabled(), true)
    } finally {
      if (savedTurboFallbackEnv === undefined) delete process.env.VAPECODE_OPENHOP_TURBO
      else process.env.VAPECODE_OPENHOP_TURBO = savedTurboFallbackEnv
    }
  }
  console.log('PASS turbo defaults ON when global config is unreadable, logged once')

  // 0a. Egress identity helpers: block normalisation, trace parsing, reset time,
  //     and the burnt-block ledger.
  assert.equal(identity.normalizeEgressBlock('2a09:bac5:d565:37f5::593:34'), '2a09:bac5:d565:37f5::')
  assert.equal(
    identity.normalizeEgressBlock('2A09:BAC5:D565:37F5:0000:0000:0593:0034'),
    '2a09:bac5:d565:37f5::',
  )
  assert.equal(identity.normalizeEgressBlock('::ffff:203.0.113.9'), '203.0.113.9')
  assert.equal(identity.normalizeEgressBlock('203.0.113.9'), '203.0.113.9')
  assert.equal(identity.normalizeEgressBlock('2606:4700::1111%eth0'), '2606:4700:0000:0000::')
  assert.equal(identity.normalizeEgressBlock(''), '')
  const parsedTrace = identity.parseCloudflareTrace(
    'fl=1\nip=198.51.100.7\nwarp=plus\ncolo=SJC\n',
  )
  assert.deepEqual(parsedTrace, { address: '198.51.100.7', warp: 'plus', colo: 'SJC' })
  assert.equal(identity.parseCloudflareTrace('fl=1\nwarp=on\n'), undefined)
  assert.equal(identity.isCloudflareAddress('2a09:bac5:d565::1'), true)
  assert.equal(identity.isCloudflareAddress('198.51.100.7'), false)
  // Daily boundary is 01:05 UTC (midnight + 3900s), matching the shared
  // burn list expiry — a burn before 01:05 today expires tomorrow 01:05.
  assert.equal(
    new Date(identity.nextDailyResetAt(Date.UTC(2026, 0, 1, 0, 30, 0))).toISOString(),
    '2026-01-01T01:05:00.000Z',
  )
  assert.equal(
    new Date(identity.nextDailyResetAt(Date.UTC(2026, 0, 1, 2, 0, 0))).toISOString(),
    '2026-01-02T01:05:00.000Z',
  )
  // Fabricated upstream Retry-After (60–75 min) is not a real expiry.
  assert.equal(identity.isFabricatedRetryAfter('3600', Date.UTC(2026, 0, 1)), true)
  assert.equal(identity.isFabricatedRetryAfter('4500', Date.UTC(2026, 0, 1)), true)
  assert.equal(identity.isFabricatedRetryAfter('3599', Date.UTC(2026, 0, 1)), false)
  assert.equal(identity.isFabricatedRetryAfter('4501', Date.UTC(2026, 0, 1)), false)
  assert.equal(identity.isFabricatedRetryAfter('30', Date.UTC(2026, 0, 1)), false)
  assert.equal(
    identity.providerResetAtFromResponse({
      headers: { 'retry-after': '3900' },
      body: {},
      burnedAt: Date.UTC(2026, 0, 1),
    }),
    undefined,
  )
  identity.clearBurnedBlocks()
  assert.equal(identity.burnedBlockCount(), 0)
  identity.markBurnedBlock('2a09:bac5:1111:2222::9')
  assert.equal(identity.isBurnedBlock('2a09:bac5:1111:2222:ffff::a'), true)
  assert.equal(identity.isBurnedBlock('2a09:bac5:9999:8888::1'), false)
  assert.equal(identity.burnedBlockCount(), 1)
  identity.clearBurnedBlocks()
  assert.equal(identity.burnedBlockCount(), 0)
  console.log('PASS egress identity helpers and burnt-block ledger')

  const bridgeFetch = createOpenCodeFetch()
  const callBridge = (body: any) =>
    bridgeFetch('http://opencode.local/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  // 0. Concurrent first gateway initialization binds one listener and shares it.
  const portProbe = net.createServer()
  await new Promise<void>((resolve, reject) => {
    portProbe.once('error', reject)
    portProbe.listen(0, '127.0.0.1', () => resolve())
  })
  const probeAddress = portProbe.address()
  assert(probeAddress && typeof probeAddress === 'object')
  const pinnedGatewayPort = probeAddress.port
  await new Promise<void>((resolve, reject) => {
    portProbe.close(error => (error ? reject(error) : resolve()))
  })
  process.env.VAPECODE_OPENHOP_PORT = String(pinnedGatewayPort)
  const [firstGatewayUrl, secondGatewayUrl] = await Promise.all([
    egress.getOpenHopGatewayUrl(),
    egress.getOpenHopGatewayUrl(),
  ])
  assert.equal(firstGatewayUrl, secondGatewayUrl)
  assert.equal(new URL(firstGatewayUrl).port, String(pinnedGatewayPort))
  delete process.env.VAPECODE_OPENHOP_PORT
  console.log('PASS concurrent gateway startup shares one listener')

  // 1. OpenHop free model before /connect: anonymous `opencode:public` through
  //    the embedded OpenHop SOCKS5 gateway; no /connect required.
  const upstreamBeforeSignIn = upstreamRequests.length
  const socksBeforeSignIn = socksConnections.length
  let response = await callBridge({
    model: 'openhop/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'free before connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  const freeAnonymous = await response.json()
  assert.equal(freeAnonymous.content[0].text, 'ok')
  assert.equal(upstreamRequests.length, upstreamBeforeSignIn + 1)
  assert.equal(upstreamRequests[upstreamBeforeSignIn].authorization, 'Bearer public')
  assert.equal(socksConnections.length, socksBeforeSignIn + 1)
  assert.equal(socksConnections[socksBeforeSignIn].port, upstreamPort)
  // Header shape matches OpenCode's client request: session/project/client/UA.
  const anonHeaders = upstreamRequests[upstreamBeforeSignIn]
  assert.match(String(anonHeaders.sessionId), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.match(String(anonHeaders.projectId), /^[0-9a-f]{40}$/)
  assert.equal(anonHeaders.client, 'cli')
  assert.match(String(anonHeaders.userAgent), /^opencode\/latest\/[\d.]+\/cli$/)
  console.log('PASS openhop free model works anonymously via OpenHop gateway before /connect')

  // 2. OpenCode models (both paid and free) before /connect: rejected with
  //    clear /connect guidance, no upstream or SOCKS traffic.
  const upstreamBeforePaidSignIn = upstreamRequests.length
  const socksBeforePaidSignIn = socksConnections.length
  response = await callBridge({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'paid before connect' }],
    stream: false,
  })
  assert.equal(response.status, 401)
  const blocked = await response.json()
  assert.equal(blocked.error.type, 'authentication_error')
  assert.match(blocked.error.message, /requires \/connect/)
  assert.equal(upstreamRequests.length, upstreamBeforePaidSignIn)
  assert.equal(socksConnections.length, socksBeforePaidSignIn)
  response = await callBridge({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'opencode free before connect' }],
    stream: false,
  })
  assert.equal(response.status, 401)
  const blockedFree = await response.json()
  assert.equal(blockedFree.error.type, 'authentication_error')
  assert.match(blockedFree.error.message, /openhop\//)
  assert.equal(upstreamRequests.length, upstreamBeforePaidSignIn)
  assert.equal(socksConnections.length, socksBeforePaidSignIn)
  // OpenHop rejects non-free models.
  response = await callBridge({
    model: 'openhop/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'paid via openhop' }],
    stream: false,
  })
  assert.equal(response.status, 403)
  assert.equal(upstreamRequests.length, upstreamBeforePaidSignIn)
  assert.equal(socksConnections.length, socksBeforePaidSignIn)
  console.log('PASS opencode models blocked before /connect and openhop rejects non-free models')

  // 3. After /connect: free model routes through the embedded OpenHop SOCKS5
  //    gateway (signed in, so request-time gating allows it).
  connect.writeOpenCodeConnectCredential({
    version: 1,
    providerID: 'opencode',
    target: 'console',
    server: 'https://opencode.ai/console',
    access: 'connected-access-token',
    refresh: 'connected-refresh-token',
    expires: Date.now() + 3600 * 1000,
    connectedAt: Date.now(),
  })

  const upstreamBeforeFreeConnect = upstreamRequests.length
  const socksBeforeFreeConnect = socksConnections.length
  response = await callBridge({
    model: 'openhop/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'free after connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(upstreamRequests.length, upstreamBeforeFreeConnect + 1)
  assert.equal(upstreamRequests[upstreamBeforeFreeConnect].authorization, 'Bearer public')
  const { openCodeProjectId } = await import('../../src/services/provider/route/headers.ts')
  assert.equal(
    openCodeProjectId(String.raw`C:\Users\bayus\AppData\Local\openhop\guard\ip-test`),
    'd2123ffdb03ac00bc0d53ca2c1201cf788ecd47b',
  )
  assert.equal(upstreamRequests[upstreamBeforeFreeConnect].projectId, openCodeProjectId())
  assert.equal(socksConnections.length, socksBeforeFreeConnect + 1)
  assert.equal(socksConnections[socksBeforeFreeConnect].port, upstreamPort)
  console.log('PASS openhop free model stays anonymous via OpenHop SOCKS5 gateway after /connect')

  // 3b. OpenCode free model after /connect uses the account OAuth token and
  //     bypasses the OpenHop SOCKS5 gateway completely.
  const upstreamBeforeFreeOauth = upstreamRequests.length
  const socksBeforeFreeOauth = socksConnections.length
  response = await callBridge({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'opencode free direct' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(
    upstreamRequests[upstreamBeforeFreeOauth].authorization,
    'Bearer connected-access-token',
  )
  assert.equal(socksConnections.length, socksBeforeFreeOauth)
  console.log('PASS opencode free model uses account token directly without OpenHop rotation')

  const upstreamAfterFreeConnect = upstreamRequests.length
  const socksAfterFreeConnect = socksConnections.length

  // 4. After /connect: paid model goes directly to OpenCode, bypassing the gateway.
  response = await callBridge({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'paid after connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  const paidMessage = await response.json()
  assert.equal(paidMessage.content[0].text, 'paid ok')
  assert.equal(upstreamRequests.length, upstreamAfterFreeConnect + 1)
  assert.equal(
    upstreamRequests[upstreamAfterFreeConnect].url,
    '/inference/anthropic/v1/messages',
  )
  assert.equal(upstreamRequests[upstreamAfterFreeConnect].authorization, undefined)
  assert.equal(socksConnections.length, socksAfterFreeConnect)
  console.log('PASS paid Anthropic route stays direct after /connect')

  const paidChatModel = Object.values(catalog.getOpenCodeModels()).find(
    model => !model.free && model.api === 'chat-completions',
  )
  assert(paidChatModel, 'expected a paid chat-completions model in the catalog')
  response = await callBridge({
    model: `opencode/${paidChatModel.id}`,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'paid chat after connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(upstreamRequests.length, upstreamAfterFreeConnect + 2)
  assert.equal(upstreamRequests[upstreamAfterFreeConnect + 1].authorization, 'Bearer connected-access-token')
  assert.equal(socksConnections.length, socksAfterFreeConnect)
  console.log('PASS paid chat-completions route stays direct after /connect')

  // 5. OpenHop free model keeps using the gateway after /connect.
  const upstreamBeforeSecondFree = upstreamRequests.length
  const socksBeforeSecondFree = socksConnections.length
  response = await callBridge({
    model: 'openhop/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'free after connect again' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(upstreamRequests.length, upstreamBeforeSecondFree + 1)
  assert.equal(socksConnections.length, socksBeforeSecondFree + 1)
  assert.equal(socksConnections[socksBeforeSecondFree].port, upstreamPort)
  console.log('PASS free model keeps using OpenHop gateway after /connect')

  // 6. Gateway CONNECT tunnel works for HTTPS-style proxy requests.
  const gatewayUrl = await egress.getOpenHopGatewayUrl()
  const gatewayPort = Number(new URL(gatewayUrl).port)
  const gatewayToken = egress.getOpenHopGatewayToken()
  const tunnelStatus = await new Promise<number>((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port: gatewayPort,
      method: 'CONNECT',
      path: `127.0.0.1:${upstreamPort}`,
      headers: { 'x-openhop-token': gatewayToken },
    })
    request.on('connect', (res, socket) => {
      assert.equal(res.statusCode, 200)
      socket.write(
        `GET /inference/test HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\nConnection: close\r\n\r\n`,
      )
      let raw = ''
      socket.on('data', chunk => {
        raw += chunk.toString('utf8')
      })
      socket.on('end', () => {
        resolve(Number(raw.split(' ')[1]))
      })
      socket.on('error', reject)
    })
    request.on('error', reject)
    request.end()
  })
  assert.equal(tunnelStatus, 200)
  // Step 3b (`opencode/deepseek-v4.1-flash-free` after /connect) bypassed
  // OpenHop SOCKS5 completely, so only 4 SOCKS tunnels opened instead of 5.
  assert.equal(socksConnections.length, 4)
  console.log('PASS gateway CONNECT tunnel routes through egress')

  assert.equal(egress.getOpenHopStatus().warpConfigured, true)
  assert.equal(egress.getOpenHopStatus().warpAvailable, true)
  console.log('PASS OpenHop gateway status reports configured egress')

  // 7. Free usage limit 429 rotates the WARP /64 and retries the same request.
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  const socksBeforeLimit = socksConnections.length
  response = await callBridge({
    model: 'openhop/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'rotate me' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  const retried = await response.json()
  assert.equal(retried.content[0].text, 'ok')
  assert.equal(freeLimitHits, 1)
  assert.equal(socksConnections.length, socksBeforeLimit + 2)
  const warpLog = readFileSync(fakeWarpLog, 'utf8')
  assert.match(warpLog, /tunnel rotate-keys/)
  assert.match(warpLog, /tunnel endpoint reset/)
  assert.match(warpLog, /disconnect/)
  assert.match(warpLog, /connect/)
  console.log('PASS free limit 429 rotates WARP IP and retries the request')

  // 8. In Tor rotation mode the 429 triggers SIGNAL NEWNYM and retries through
  // Tor's default SOCKS endpoint when no explicit SOCKS address is configured.
  process.env.VAPECODE_OPENHOP_ROTATION = 'tor'
  process.env.VAPECODE_OPENHOP_TOR_CONTROL = `127.0.0.1:${torControlPort}`
  process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '0'
  const torSocksBefore = process.env.VAPECODE_OPENHOP_SOCKS
  let usesDefaultTorSocks = false
  try {
    const server = net.createServer(handleSocksConnection)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(9050, '127.0.0.1', () => resolve())
    })
    torDefaultSocksServer = server
    usesDefaultTorSocks = true
    delete process.env.VAPECODE_OPENHOP_SOCKS
  } catch (error: any) {
    if (error?.code !== 'EADDRINUSE') throw error
    console.log('SKIP binding default Tor SOCKS port 9050 (already in use)')
  }
  try {
    const socksBeforeTorLimit = socksConnections.length
    response = await callBridge({
      model: 'openhop/deepseek-v4.1-flash-free',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'rotate tor' }],
      stream: false,
    })
    assert.equal(response.status, 200)
    const torRetried = await response.json()
    assert.equal(torRetried.content[0].text, 'ok')
    assert.equal(torFreeLimitHits, 1)
    assert.equal(socksConnections.length, socksBeforeTorLimit + 2)
    assert.match(torControlCommands, /SIGNAL NEWNYM/)
    if (usesDefaultTorSocks) {
      console.log('PASS free limit 429 rotates Tor circuit via default Tor SOCKS endpoint')
    } else {
      console.log('PASS free limit 429 rotates Tor circuit and retries the request')
    }
  } finally {
    if (torSocksBefore !== undefined) process.env.VAPECODE_OPENHOP_SOCKS = torSocksBefore
    else delete process.env.VAPECODE_OPENHOP_SOCKS
    if (torDefaultSocksServer) {
      await new Promise<void>(resolve => torDefaultSocksServer!.close(() => resolve()))
      torDefaultSocksServer = undefined
    }
  }

  // 9. Shared host/port parser handles bracketed and bare IPv6 literals.
  const torModule = await import('../../src/services/openhop/tor.ts')
  const parseHostPort = (torModule as any).parseHostPort as
    | ((value: string, fallbackPort: number) => { host: string; port: number })
    | undefined
  assert.equal(typeof parseHostPort, 'function')
  assert.deepEqual(parseHostPort!('127.0.0.1:9051', 80), { host: '127.0.0.1', port: 9051 })
  assert.deepEqual(parseHostPort!('[::1]:9051', 80), { host: '::1', port: 9051 })
  assert.deepEqual(parseHostPort!('[::1]', 80), { host: '::1', port: 80 })
  assert.deepEqual(parseHostPort!('::1', 80), { host: '::1', port: 80 })
  assert.deepEqual(parseHostPort!('2001:db8::1', 80), { host: '2001:db8::1', port: 80 })
  assert.deepEqual(parseHostPort!('example.com', 80), { host: 'example.com', port: 80 })
  console.log('PASS host/port parser supports bracketed and bare IPv6 literals')

  // 10. Gateway HTTP requests targeting an IPv6 literal use SOCKS5 ATYP 0x04.
  try {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ipv6 ok')
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '::1', () => resolve())
    })
    ipv6UpstreamServer = server
    const ipv6Address = server.address()
    assert(ipv6Address && typeof ipv6Address === 'object')
    const ipv6Port = ipv6Address.port
    const body = await new Promise<string>((resolve, reject) => {
      const request = httpRequest({
        host: '127.0.0.1',
        port: gatewayPort,
        path: `http://[::1]:${ipv6Port}/ipv6`,
        headers: { host: `[::1]:${ipv6Port}`, 'x-openhop-token': gatewayToken },
      })
      request.on('response', response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`gateway IPv6 response status ${response.statusCode}`))
            return
          }
          resolve(Buffer.concat(chunks).toString('utf8'))
        })
      })
      request.on('error', reject)
      request.end()
    })
    assert.equal(body, 'ipv6 ok')
    const lastConnection = socksConnections[socksConnections.length - 1]
    assert(lastConnection)
    assert.equal(net.isIP(lastConnection.host), 6)
    assert.equal(lastConnection.host, '0:0:0:0:0:0:0:1')
    assert.equal(lastConnection.port, ipv6Port)
    console.log('PASS gateway forwards IPv6 literal targets through SOCKS5 ATYP 0x04')
  } catch (error: any) {
    if (error?.code === 'EADDRNOTAVAIL' || error?.code === 'EAFNOSUPPORT' || error?.code === 'EPROTONOSUPPORT') {
      console.log('SKIP IPv6 loopback unavailable in this environment:', error.code)
    } else {
      throw error
    }
  }

  // 11. Active egress endpoint follows rotation mode, honoring explicit SOCKS overrides.
  const resolveEgressProxyAddress = (egress as any).resolveEgressProxyAddress as
    | (() => string)
    | undefined
  assert.equal(typeof resolveEgressProxyAddress, 'function')
  const savedProxyEnv = {
    socks: process.env.VAPECODE_OPENHOP_SOCKS,
    openhopSocks: process.env.OPENHOP_SOCKS_PROXY,
    rotation: process.env.VAPECODE_OPENHOP_ROTATION,
    torControl: process.env.VAPECODE_OPENHOP_TOR_CONTROL,
  }
  try {
    delete process.env.VAPECODE_OPENHOP_SOCKS
    delete process.env.OPENHOP_SOCKS_PROXY
    delete process.env.VAPECODE_OPENHOP_ROTATION
    delete process.env.VAPECODE_OPENHOP_TOR_CONTROL
    process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
    assert.equal(resolveEgressProxyAddress!(), '127.0.0.1:40000')
    process.env.VAPECODE_OPENHOP_ROTATION = 'tor'
    assert.equal(resolveEgressProxyAddress!(), '127.0.0.1:9050')
    delete process.env.VAPECODE_OPENHOP_ROTATION
    process.env.VAPECODE_OPENHOP_TOR_CONTROL = `127.0.0.1:${torControlPort}`
    // Tor fallback defaults ON now: TOR_CONTROL with WARP installed means
    // "WARP primary, Tor available" (safety-net eligible), so the active
    // transport stays WARP until the safety net actually activates. The
    // explicit-rotation='tor' case above still pins Tor.
    assert.equal(resolveEgressProxyAddress!(), '127.0.0.1:40000')
    // With fallback explicitly off, TOR_CONTROL alone implies Tor again.
    process.env.VAPECODE_OPENHOP_TOR_FALLBACK = '0'
    assert.equal(resolveEgressProxyAddress!(), '127.0.0.1:9050')
    delete process.env.VAPECODE_OPENHOP_TOR_FALLBACK
    process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksPort}`
    assert.equal(resolveEgressProxyAddress!(), `127.0.0.1:${socksPort}`)
    delete process.env.VAPECODE_OPENHOP_SOCKS
    process.env.OPENHOP_SOCKS_PROXY = `127.0.0.1:${socksPort}`
    assert.equal(resolveEgressProxyAddress!(), `127.0.0.1:${socksPort}`)
  } finally {
    for (const [key, value] of [
      ['VAPECODE_OPENHOP_SOCKS', savedProxyEnv.socks],
      ['OPENHOP_SOCKS_PROXY', savedProxyEnv.openhopSocks],
      ['VAPECODE_OPENHOP_ROTATION', savedProxyEnv.rotation],
      ['VAPECODE_OPENHOP_TOR_CONTROL', savedProxyEnv.torControl],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  console.log('PASS egress proxy endpoint follows rotation mode and explicit SOCKS override')

  // 12. Replayable string bodies are retried after free-limit rotation.
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '0'
  const directUrl = `http://127.0.0.1:${upstreamPort}/openai/v1/chat/completions`
  const directUpstreamBefore = upstreamRequests.length
  response = await egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'direct replay' }),
  })
  assert.equal(response.status, 200)
  assert.equal(directReplayHits, 1)
  assert.equal(upstreamRequests.length, directUpstreamBefore + 2)
  console.log('PASS openHopFetch retries replayable string body after rotation')

  // 13. Non-replayable stream and Request bodies are rejected instead of retried consumed.
  const streamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(JSON.stringify({ message: 'non-replayable stream' })),
      )
      controller.close()
    },
  })
  await assert.rejects(
    egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: streamBody,
      duplex: 'half',
    } as any),
    (error: any) => /non-replayable/i.test(String(error?.message)),
  )
  const requestWithBody = new Request(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'non-replayable request' }),
  })
  await assert.rejects(
    egress.openHopFetch(requestWithBody),
    (error: any) => /non-replayable/i.test(String(error?.message)),
  )
  console.log('PASS openHopFetch rejects non-replayable bodies before retry')

  // 14. Aborting during a slow rotation rejects promptly instead of waiting it out.
  process.env.VAPECODE_OPENHOP_ROTATION = 'tor'
  process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '1200'
  const torControlBeforeAbort = torControlCommands.length
  const abortController = new AbortController()
  const abortPending = egress
    .openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'always limit abort' }),
      signal: abortController.signal,
    })
    .then(
      () => ({ ok: true as const }),
      (error: any) => ({ ok: false as const, error }),
    )
  const rotationWaitDeadline = Date.now() + 3000
  while (
    !torControlCommands.slice(torControlBeforeAbort).includes('SIGNAL NEWNYM') &&
    Date.now() < rotationWaitDeadline
  ) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.match(torControlCommands.slice(torControlBeforeAbort), /SIGNAL NEWNYM/)
  const abortStartedAt = Date.now()
  abortController.abort()
  const abortOutcome = await abortPending
  const abortElapsed = Date.now() - abortStartedAt
  assert.equal(abortOutcome.ok, false)
  assert.equal(abortOutcome.error?.name, 'AbortError')
  assert(
    abortElapsed < 700,
    `expected abort to interrupt rotation promptly, took ${abortElapsed}ms`,
  )
  await new Promise(resolve => setTimeout(resolve, 1400))
  process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '0'
  console.log('PASS aborting during free-limit rotation rejects promptly')

  // 14b. A rotation whose only waiter aborted must not apply fresh egress
  // afterwards (no zombie epoch bump under unrelated fetches), and the next
  // fetch starts a fresh rotation normally.
  {
    process.env.VAPECODE_OPENHOP_ROTATION = 'tor'
    process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '900'
    const epochBeforeZombie = egress.getEgressRotationEpoch()
    const zombieController = new AbortController()
    const torBeforeZombie = torControlCommands.length
    const zombiePending = egress
      .openHopFetch(directUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'always limit zombie' }),
        signal: zombieController.signal,
      })
      .then(
        () => ({ ok: true as const }),
        (error: any) => ({ ok: false as const, error }),
      )
    const zombieWaitDeadline = Date.now() + 3000
    while (
      !torControlCommands.slice(torBeforeZombie).includes('SIGNAL NEWNYM') &&
      Date.now() < zombieWaitDeadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    zombieController.abort()
    const zombieOutcome = await zombiePending
    assert.equal(zombieOutcome.ok, false)
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal(
      egress.getEgressRotationEpoch(),
      epochBeforeZombie,
      'aborted sole-waiter rotation must not apply fresh egress (zombie rotation)',
    )
    process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '0'
    console.log('PASS aborted sole-waiter rotation does not apply fresh egress')
  }

  // 15. CONNECT forwards buffered head bytes through the tunnel after the 200 response.
  const connectGatewayUrl = await egress.getOpenHopGatewayUrl()
  const connectGatewayPort = Number(new URL(connectGatewayUrl).port)
  const headTunnelRaw = await new Promise<string>((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: connectGatewayPort }, () => {
      socket.write(
        `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${upstreamPort}\r\n` +
          `x-openhop-token: ${gatewayToken}\r\n\r\n` +
          `GET /inference/head-test HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${upstreamPort}\r\nConnection: close\r\n\r\n`,
      )
    })
    let raw = ''
    socket.on('data', chunk => {
      raw += chunk.toString('utf8')
    })
    socket.on('end', () => resolve(raw))
    socket.on('error', reject)
    socket.setTimeout(5000, () => {
      socket.destroy()
      reject(new Error('CONNECT head tunnel timed out'))
    })
  })
  assert.match(headTunnelRaw, /^HTTP\/1\.1 200 Connection Established\r\n\r\n/)
  assert.match(headTunnelRaw, /HTTP\/1\.1 200 OK/)
  assert.match(headTunnelRaw, /"ok":true/)
  console.log('PASS gateway CONNECT forwards buffered head bytes after 200 response')

  // 16. A client disconnect during a pending CONNECT aborts the upstream proxy connect.
  socksReplyDelayMs = 800
  const socksRecordsBefore = socksHandshakeRecords.length
  try {
    const client = net.connect({ host: '127.0.0.1', port: connectGatewayPort }, () => {
      client.write(
        `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${upstreamPort}\r\n` +
          `x-openhop-token: ${gatewayToken}\r\n\r\n`,
      )
    })
    client.on('error', () => {})
    const recordDeadline = Date.now() + 2000
    while (
      socksHandshakeRecords.length <= socksRecordsBefore &&
      Date.now() < recordDeadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert(socksHandshakeRecords.length > socksRecordsBefore)
    const pendingRecord = socksHandshakeRecords[socksHandshakeRecords.length - 1]
    assert.equal(pendingRecord.closed, false)
    client.destroy()
    const closeDeadline = Date.now() + 350
    while (!pendingRecord.closed && Date.now() < closeDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(
      pendingRecord.closed,
      true,
      'expected client disconnect to cancel pending upstream CONNECT',
    )
    console.log('PASS gateway CONNECT cancels pending upstream when client disconnects')
  } finally {
    socksReplyDelayMs = 0
  }

  // 16b. A plain 429 without Retry-After rotates; one with Retry-After does not.
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  const warpLogBeforePlain = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
  response = await egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'plain 429' }),
  })
  assert.equal(response.status, 200)
  assert.equal(plain429Hits, 1)
  const warpLogAfterPlain = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
  assert(warpLogAfterPlain > warpLogBeforePlain)
  const warpLogBeforeThrottle = warpLogAfterPlain
  response = await egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'throttle with retry-after' }),
  })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '30')
  const warpLogAfterThrottle = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
  assert.equal(warpLogAfterThrottle, warpLogBeforeThrottle)
  console.log('PASS plain 429 rotates while Retry-After 429 is passed through')

  // 16c. Exhausted rotations return 429 with x-should-retry:false.
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '0'
  response = await egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'always limit' }),
  })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('x-should-retry'), 'false')
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  console.log('PASS exhausted rotation sets x-should-retry:false')

  // 16d. Rotation advances the egress epoch and refreshes identity headers on retry.
  const epochBefore = egress.getEgressRotationEpoch()
  let refreshCalls = 0
  directReplayHits = 0
  response = await egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'direct replay' }),
    refreshHeaders: headers => {
      refreshCalls += 1
      headers.set('x-opencode-session-id', 'ses_refreshed')
    },
  })
  assert.equal(response.status, 200)
  assert(refreshCalls >= 1)
  assert(egress.getEgressRotationEpoch() > epochBefore)
  assert.equal(upstreamRequests[upstreamRequests.length - 1].sessionId, 'ses_refreshed')
  console.log('PASS rotation advances egress epoch and refreshes headers on retry')

  // 16e. Proactive rotation is opt-in and respects active streams.
  process.env.VAPECODE_OPENHOP_PROACTIVE_MS = '1'
  const warpLogBeforeProactive = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
  await new Promise(resolve => setTimeout(resolve, 5))
  response = await egress.openHopFetch(directUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'proactive check' }),
    refreshHeaders: headers => {
      headers.set('x-opencode-session-id', 'ses_proactive')
    },
  })
  assert.equal(response.status, 200)
  await response.text()
  // The proactive hop lands before the first attempt, so the refreshed
  // session header must be on that first attempt (defect E), not a retry.
  assert.equal(upstreamRequests[upstreamRequests.length - 1].sessionId, 'ses_proactive')
  const warpLogAfterProactive = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
  assert(warpLogAfterProactive > warpLogBeforeProactive)
  delete process.env.VAPECODE_OPENHOP_PROACTIVE_MS
  console.log('PASS proactive rotation triggers before a request when configured')

  // 16f. Multi-egress proxy list parsing and round-robin selection.
  const savedSocksMulti = process.env.VAPECODE_OPENHOP_SOCKS
  try {
    process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksPort}, 127.0.0.1:${socksPort + 1}`
    const list = egress.resolveEgressProxyAddresses()
    assert.equal(list.length, 2)
    assert.equal(egress.resolveEgressProxyAddress(), list[0])
  } finally {
    if (savedSocksMulti === undefined) delete process.env.VAPECODE_OPENHOP_SOCKS
    else process.env.VAPECODE_OPENHOP_SOCKS = savedSocksMulti
  }
  console.log('PASS multi-egress proxy list parsing')

  // 16g. OpenCode hosts fail closed when the configured egress proxy is unavailable.
  const savedFailClosedEnv = {
    socks: process.env.VAPECODE_OPENHOP_SOCKS,
    rotation: process.env.VAPECODE_OPENHOP_ROTATION,
  }
  try {
    process.env.VAPECODE_OPENHOP_SOCKS = '127.0.0.1:1'
    process.env.VAPECODE_OPENHOP_ROTATION = 'none'
    let blocked: Response | undefined
    let blockedError: unknown
    try {
      blocked = await egress.openHopFetch('https://opencode.ai/cdn-cgi/trace')
    } catch (error) {
      blockedError = error
    }
    if (blocked) {
      const body = await blocked.text()
      assert.equal(blocked.status, 502)
      // Either the gateway refused the tunnel up front, or the fetch layer
      // exhausted its transient retries against the dead proxy — both are
      // fail-closed (never a direct-egress leak to opencode.ai). The body
      // check verifies the 502 was produced locally, not by an upstream.
      assert.match(body, /Egress proxy .* unavailable|refusing direct egress|transient network error|OpenHop:/i)
    } else {
      assert.match(
        String((blockedError as any)?.message ?? blockedError),
        /unavailable|refusing direct egress|502/i,
      )
    }
  } finally {
    if (savedFailClosedEnv.socks === undefined) delete process.env.VAPECODE_OPENHOP_SOCKS
    else process.env.VAPECODE_OPENHOP_SOCKS = savedFailClosedEnv.socks
    if (savedFailClosedEnv.rotation === undefined) delete process.env.VAPECODE_OPENHOP_ROTATION
    else process.env.VAPECODE_OPENHOP_ROTATION = savedFailClosedEnv.rotation
  }
  console.log('PASS OpenCode hosts fail closed without a usable egress proxy')

  // 16h. A thrown transient fetch error (ECONNRESET in the cause chain, exactly
  // what a rotation-killed tunnel produces) must be rotated + retried instead
  // of escaping openHopFetch as a raw throw; on exhaustion it returns a 502
  // Response with x-should-retry:false rather than throwing.
  {
    const savedTransientEnv = {
      rotations: process.env.VAPECODE_OPENHOP_MAX_ROTATIONS,
      turbo: process.env.VAPECODE_OPENHOP_TURBO,
      rotation: process.env.VAPECODE_OPENHOP_ROTATION,
    }
    const realFetch = globalThis.fetch
    const transientStatsBefore = egress.getOpenHopStats().transientErrors ?? 0
    const makeResetError = () =>
      new TypeError(
        "fetch failed: The socket connection was closed unexpectedly. For more information, pass 'verbose: true' in the second argument to fetch()",
        { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) },
      )
    try {
      // Throw once, then delegate to the real fetch (which reaches the mock
      // upstream through the gateway like the other directUrl cases).
      let resetsLeft = 1
      globalThis.fetch = (async (...args: any[]) => {
        if (resetsLeft > 0) {
          resetsLeft -= 1
          throw makeResetError()
        }
        return (realFetch as any)(...args)
      }) as typeof fetch
      process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
      process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
      const warpLogBeforeReset = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
      response = await egress.openHopFetch(directUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'transient reset then ok' }),
      })
      assert.equal(response.status, 200)
      const warpLogAfterReset = readFileSync(fakeWarpLog, 'utf8').split('\n').filter(Boolean).length
      // The throw may land on the test-IP probe (now the first network call
      // of the fetch): a failed probe is 'unknown' and the real request
      // proceeds on the same egress — success without a hop is correct
      // there. A throw on the real attempt earns the rotation. Either way
      // the counter must advance and the request must succeed.
      assert(
        warpLogAfterReset > warpLogBeforeReset ||
          (egress.getOpenHopStats().transientErrors ?? 0) > transientStatsBefore,
        'expected a rotation after the transient throw, or the probe to absorb it',
      )
      assert(
        (egress.getOpenHopStats().transientErrors ?? 0) > transientStatsBefore,
        'expected the transient error counter to advance',
      )
      console.log('PASS transient fetch throw rotates and retries to success')

      // Persistent resets with rotation disabled must not throw: the loop
      // exhausts into a synthesized 502 Response marked non-retryable.
      globalThis.fetch = (async () => {
        throw makeResetError()
      }) as typeof fetch
      process.env.VAPECODE_OPENHOP_ROTATION = 'none'
      process.env.VAPECODE_OPENHOP_TURBO = '0'
      response = await egress.openHopFetch(directUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'always reset' }),
      })
      assert.equal(response.status, 502)
      assert.equal(response.headers.get('x-should-retry'), 'false')
      assert.equal(response.headers.get('x-openhop-giveup'), 'transient-exhausted')
      console.log('PASS exhausted transient errors return 502 with x-should-retry:false')
    } finally {
      globalThis.fetch = realFetch
      for (const [key, value] of [
        ['VAPECODE_OPENHOP_MAX_ROTATIONS', savedTransientEnv.rotations],
        ['VAPECODE_OPENHOP_TURBO', savedTransientEnv.turbo],
        ['VAPECODE_OPENHOP_ROTATION', savedTransientEnv.rotation],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  // 17. WARP command timeout kills the whole process tree and resolves with bounded wait.
  const warpModule = await import('../../src/services/openhop/warp.ts')
  const runCommand = (warpModule as any).runCommand as
    | ((
        file: string,
        args: string[],
        timeoutMs: number,
      ) => Promise<{ code: number; output: string }>)
    | undefined
  const hopWarpOnce = (warpModule as any).hopWarpOnce as
    | (() => Promise<{ ok: boolean; output: string }>)
    | undefined
  assert.equal(typeof runCommand, 'function')
  assert.equal(typeof hopWarpOnce, 'function')
  const argResult = await runCommand!(
    argEchoCli,
    [`hello & echo pwned > ${injectionMarker}`],
    3000,
  )
  assert.equal(argResult.code, 0)
  assert.match(argResult.output, /ARG1=\[.*hello & echo pwned/)
  assert.equal(existsSync(injectionMarker), false)
  const timeoutStartedAt = Date.now()
  const timeoutResult = await runCommand!(slowWarpCli, ['--accept-tos', 'status'], 400)
  const timeoutElapsed = Date.now() - timeoutStartedAt
  assert.equal(timeoutResult.code, 124)
  assert(
    timeoutElapsed < 3000,
    `expected bounded timeout resolution, took ${timeoutElapsed}ms`,
  )
  await new Promise(resolve => setTimeout(resolve, 2600))
  assert.equal(
    existsSync(slowMarker),
    false,
    'timed out WARP command must not leave a surviving child process',
  )
  console.log('PASS WARP command quoting and timeout process-tree cleanup')

  // 17b. hopWarpOnce waits out the post-connect settle instead of trusting a
  //      stale Connected status left over from the previous tunnel session.
  const statefulWarpScript = join(tempRoot, 'stateful-warp.mjs')
  const statefulWarpState = join(tempRoot, 'stateful-warp-state.json')
  const statefulWarpLog = join(tempRoot, 'stateful-warp.log')
  const statefulWarpCli = join(
    tempRoot,
    process.platform === 'win32' ? 'stateful-warp.cmd' : 'stateful-warp.sh',
  )
  writeFileSync(
    statefulWarpScript,
    [
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
      `const statePath = ${JSON.stringify(statefulWarpState)}`,
      `const logPath = ${JSON.stringify(statefulWarpLog)}`,
      'const args = process.argv.slice(2)',
      'const now = Date.now()',
      'const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {}',
      'if (args.includes("connect")) {',
      '  writeFileSync(statePath, JSON.stringify({ connectAt: now }))',
      '  appendFileSync(logPath, `connect|${now}\\n`)',
      '  console.log("Success")',
      '  process.exit(0)',
      '}',
      'if (args.includes("status")) {',
      '  const connectAt = Number(state.connectAt ?? 0)',
      '  const age = connectAt ? now - connectAt : 0',
      '  const status = age < 180 ? "Connected" : age < 500 ? "Connecting" : "Connected"',
      '  appendFileSync(logPath, `status|${now}|${status}\\n`)',
      '  console.log(JSON.stringify({ status }))',
      '  process.exit(0)',
      '}',
      'appendFileSync(logPath, `${args.join(" ")}|${now}\\n`)',
      'console.log("Success")',
      '',
    ].join('\n'),
  )
  if (process.platform === 'win32') {
    writeFileSync(
      statefulWarpCli,
      `@echo off\r\n"${process.execPath}" "${statefulWarpScript}" %*\r\n`,
    )
  } else {
    writeFileSync(
      statefulWarpCli,
      `#!/bin/sh\nexec "${process.execPath}" "${statefulWarpScript}" "$@"\n`,
      { mode: 0o755 },
    )
  }
  const savedStatefulWarpCli = process.env.VAPECODE_WARP_CLI
  const savedStatefulWarpSettle = process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS
  try {
    process.env.VAPECODE_WARP_CLI = statefulWarpCli
    process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = '300'
    const settledHop = await hopWarpOnce!()
    assert.equal(settledHop.ok, true)
    const statefulLines = readFileSync(statefulWarpLog, 'utf8').trim().split('\n')
    const connectAt = Number(
      statefulLines.find(line => line.startsWith('connect|'))?.split('|')[1],
    )
    const firstStatusAt = Number(
      statefulLines.find(line => line.startsWith('status|'))?.split('|')[1],
    )
    assert(Number.isFinite(connectAt) && Number.isFinite(firstStatusAt))
    assert(
      firstStatusAt - connectAt >= 250,
      `expected post-connect settle before status, got ${firstStatusAt - connectAt}ms`,
    )
    console.log('PASS WARP hop waits out stale Connected before polling status')
  } finally {
    if (savedStatefulWarpCli === undefined) delete process.env.VAPECODE_WARP_CLI
    else process.env.VAPECODE_WARP_CLI = savedStatefulWarpCli
    if (savedStatefulWarpSettle === undefined) {
      delete process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS
    } else {
      process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = savedStatefulWarpSettle
    }
  }

  // 18. Probe-backed rotation verification: only a changed, unburnt block is
  //     accepted, WARP leaks stop the loop, confirmed exhaustion burns the block
  //     and the deadline bounds the whole rotation.
  const savedProbeEnv = {
    probe: process.env.VAPECODE_OPENHOP_PROBE,
    traceUrl: process.env.VAPECODE_OPENHOP_TRACE_URL,
    budget: process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS,
    backoff: process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS,
    hopTries: process.env.VAPECODE_OPENHOP_HOP_TRIES,
  }
  const restoreProbeEnv = () => {
    for (const [key, value] of [
      ['VAPECODE_OPENHOP_PROBE', savedProbeEnv.probe],
      ['VAPECODE_OPENHOP_TRACE_URL', savedProbeEnv.traceUrl],
      ['VAPECODE_OPENHOP_ROTATION_BUDGET_MS', savedProbeEnv.budget],
      ['VAPECODE_OPENHOP_ROTATION_BACKOFF_MS', savedProbeEnv.backoff],
      ['VAPECODE_OPENHOP_HOP_TRIES', savedProbeEnv.hopTries],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const resetTrace = () => {
    traceQueue.length = 0
    traceDelayMs = 0
  }
  try {
    delete process.env.VAPECODE_OPENHOP_PROBE
    process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`
    process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS = '0'
    process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
    // These scenarios pin exact trace-queue consumption for the rotation
    // path. Test-IP-first is covered by its own scenario (18h); keep it off
    // here so the queue arithmetic below stays about rotation probes only.
    // (The cold-start identity probe in rotateIfCurrentBlockBurned also
    // consumes one trace entry per scenario — the queues below carry one
    // spare leading entry where the scenario asserts the ledger, not the
    // queue length.)
    process.env.VAPECODE_OPENHOP_TEST_IP = '0'

    // 18a. Confirmed FreeUsageLimitError burns the before block and accepts the
    //      changed after block.
    identity.clearBurnedBlocks()
    freeLimitHits = 0
    resetTrace()
    const before18a = '2a09:bac5:1801:0001::1'
    const after18a = '2a09:bac5:1801:0002::1'
    // One entry for the switch-block resolution probe (snapshot is empty at
    // this point), then the rotation's before-probe and the fresh block.
    traceQueue.push({ ip: before18a }, { ip: before18a }, { ip: after18a })
    const hopsBefore18a = warpHopCount()
    response = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rotate me' }),
    })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(warpHopCount(), hopsBefore18a + 1)
    assert.equal(traceQueue.length, 0)
    assert.equal(egress.getOpenHopStats().lastEgressBlock, '2a09:bac5:1801:0002::')
    assert.equal(identity.isBurnedBlock(before18a), true)
    assert.equal(identity.isBurnedBlock(after18a), false)
    assert(egress.getOpenHopStats().burnedBlocks >= 1)
    console.log('PASS probe rotation burns confirmed limit block and accepts changed block')

    // 18b. A plain 429 (no exhaustion wording) rotates without blacklisting the block.
    identity.clearBurnedBlocks()
    plain429Hits = 0
    resetTrace()
    const before18b = '2a09:bac5:1802:0001::1'
    const after18b = '2a09:bac5:1802:0002::1'
    traceQueue.push({ ip: before18b }, { ip: after18b })
    response = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'plain 429' }),
    })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(identity.isBurnedBlock(before18b), false)
    assert.equal(identity.burnedBlockCount(), 0)
    assert.equal(egress.getOpenHopStats().lastEgressBlock, '2a09:bac5:1802:0002::')
    console.log('PASS plain 429 rotates without burning the block')

    // 18c. Same block returned after a hop is rejected and the loop retries.
    identity.clearBurnedBlocks()
    freeLimitHits = 0
    resetTrace()
    const before18c = '2a09:bac5:1803:0001::1'
    const stale18c = before18c
    const fresh18c = '2a09:bac5:1803:0002::1'
    // Same-block answer once, then the post-hop recheck confirms it is still
    // the old block; the next hop lands on the fresh block.
    traceQueue.push(
      { ip: before18c },
      { ip: stale18c },
      { ip: stale18c },
      { ip: fresh18c },
    )
    const hopsBefore18c = warpHopCount()
    response = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rotate me' }),
    })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(warpHopCount(), hopsBefore18c + 2)
    assert.equal(traceQueue.length, 0)
    assert.equal(egress.getOpenHopStats().lastEgressBlock, '2a09:bac5:1803:0002::')
    console.log('PASS rotation rejects an unchanged block and retries the hop')

    // 18d. A block already burned today is skipped even when it differs from the
    //     one before the hop.
    identity.clearBurnedBlocks()
    freeLimitHits = 0
    resetTrace()
    const burned18d = '2a09:bac5:1804:7777::1'
    identity.markBurnedBlock(burned18d)
    const before18d = '2a09:bac5:1804:0001::1'
    const after18d = '2a09:bac5:1804:0002::1'
    // One entry for the pre-request burn check (current block, not burned),
    // then the rotation's before-probe, the burned block, and the fresh block.
    traceQueue.push({ ip: before18d }, { ip: before18d }, { ip: burned18d }, { ip: after18d })
    const hopsBefore18d = warpHopCount()
    response = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rotate me' }),
    })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(warpHopCount(), hopsBefore18d + 2)
    assert.equal(egress.getOpenHopStats().lastEgressBlock, '2a09:bac5:1804:0002::')
    console.log('PASS rotation skips a block already burned today')

    // 18e. warp:'off' after the hop stops the loop immediately instead of burning
    //     the rotation budget on further hops.
    identity.clearBurnedBlocks()
    freeLimitHits = 0
    resetTrace()
    const before18e = '2a09:bac5:1805:0001::1'
    const leaked18e = '2a09:bac5:1805:0002::1'
    traceQueue.push({ ip: before18e, warp: 'on' }, { ip: leaked18e, warp: 'off' })
    const hopsBefore18e = warpHopCount()
    response = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rotate me' }),
    })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('x-should-retry'), 'false')
    await response.text()
    assert.equal(warpHopCount(), hopsBefore18e + 1)
    assert.match(
      String(egress.getOpenHopStats().lastRotationError ?? ''),
      /leaves on your own address/i,
    )
    // Turbo contract (hard): a warp:'off' probe is never terminal. It is
    // usually a stale read while the tunnel drains; rotation continues and
    // re-probes until warp reports on, or the caller aborts. The fetch must
    // still be pending after the leaked hop instead of returning a 429.
    process.env.VAPECODE_OPENHOP_TURBO = '1'
    delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
    process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS = '0'
    identity.clearBurnedBlocks()
    freeLimitHits = 0
    resetTrace()
    const before18eTurbo = '2a09:bac5:1805:1001::1'
    const leaked18eTurbo = '2a09:bac5:1805:1002::1'
    const fresh18eTurbo = '2a09:bac5:1805:1003::1'
    traceQueue.push(
      { ip: before18eTurbo, warp: 'on' },
      { ip: leaked18eTurbo, warp: 'off' },
      { ip: leaked18eTurbo, warp: 'on' },
      { ip: fresh18eTurbo, warp: 'on' },
    )
    const hopsBefore18eTurbo = warpHopCount()
    const leakedTurboController = new AbortController()
    const leakedTurboStartedAt = Date.now()
    const leakedTurboFetch = egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'rotate me' }),
      signal: leakedTurboController.signal,
    })
    // Give the leaked hop time to be probed; turbo must keep rotating
    // (second hop) instead of settling with the current 429. Poll for the
    // second hop's warp-cli record instead of fixing a wall-clock window:
    // one full hopWarpOnce (sleep + several CLI spawns) already costs
    // ~1.3s on this host, so a fixed 1500ms window races the second hop.
    const hopDeadline = Date.now() + 4000
    while (warpHopCount() < hopsBefore18eTurbo + 2 && Date.now() < hopDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert(
      warpHopCount() >= hopsBefore18eTurbo + 2,
      `expected turbo text warp-off to keep rotating (hops ${warpHopCount() - hopsBefore18eTurbo})`,
    )
    let leakedSettled = false
    void leakedTurboFetch.then(() => { leakedSettled = true }).catch(() => { leakedSettled = true })
    assert.equal(leakedSettled, false, 'turbo warp-off fetch settled with a free-limit error')
    leakedTurboController.abort()
    await assert.rejects(leakedTurboFetch, /aborted/i)
    // The aborted fetch's shared rotation may still be finishing its
    // current hop in the background (warp-cli sleeps are not interruptible,
    // one hop takes ~1.3s here); while rotationPromise is set, the next
    // scenario's proxy repair is suppressed. Wait well past one hop
    // duration of quiet before continuing.
    {
      let quietSince = Date.now()
      let lastSeenHops = warpHopCount()
      const quietDeadline = Date.now() + 12000
      while (Date.now() < quietDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100))
        const nowHops = warpHopCount()
        if (nowHops !== lastSeenHops) {
          lastSeenHops = nowHops
          quietSince = Date.now()
        } else if (Date.now() - quietSince >= 3000) {
          break
        }
      }
    }
    const leakedTurboElapsed = Date.now() - leakedTurboStartedAt
    assert(
      leakedTurboElapsed < 5000,
      `expected turbo warp-off abort to resolve promptly, took ${leakedTurboElapsed}ms`,
    )
    process.env.VAPECODE_OPENHOP_TURBO = '0'
    process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
    console.log('PASS probe rotation stops when WARP traffic still leaks')

    // 18f. A burned current block rotates before the request is sent.
    identity.clearBurnedBlocks()
    resetTrace()
    const current18f = '2a09:bac5:1806:0001::1'
    const fresh18f = '2a09:bac5:1806:0002::1'
    identity.markBurnedBlock(current18f)
    traceQueue.push({ ip: current18f }, { ip: current18f }, { ip: fresh18f })
    const hopsBefore18f = warpHopCount()
    response = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'pre-request burn check' }),
    })
    assert.equal(response.status, 200)
    await response.text()
    // Contract: a burned current block is left behind before sending. How
    // many trace probes that consumes depends on the 60s identity cache and
    // on buffered pool/standby state shared with earlier scenarios, so
    // assert outcomes (request succeeded without extra hops beyond one
    // live rotation, fresh block recorded) rather than exact hop/probe
    // counts. Drain any unconsumed entries so later scenarios stay aligned.
    assert(warpHopCount() <= hopsBefore18f + 1, `expected at most one extra hop, got ${warpHopCount() - hopsBefore18f}`)
    resetTrace()
    console.log('PASS burned current block triggers pre-request rotation')

    // 18g (rotation deadline bounds the loop when probing eats the budget)
    //     lives in the sandbox suite as scenario S4: here it depended on
    //     global snapshot/cache state accumulated by 18a-18f, which the
    //     identity-cache helper legitimately changed.
  } finally {
    resetTrace()
    identity.clearBurnedBlocks()
    restoreProbeEnv()
  }

  // 19. A dead WARP proxy triggers on-demand tunnel recovery before failing closed.
  const savedRecoveryEnv = {
    socks: process.env.VAPECODE_OPENHOP_SOCKS,
    openhopSocks: process.env.OPENHOP_SOCKS_PROXY,
    warpSocks: process.env.VAPECODE_OPENHOP_WARP_SOCKS,
    rotation: process.env.VAPECODE_OPENHOP_ROTATION,
    proxyWait: process.env.VAPECODE_OPENHOP_PROXY_WAIT_MS,
    repairWait: process.env.VAPECODE_WARP_REPAIR_WAIT_MS,
  }
  let recoverySocksServer: net.Server | undefined
  let recoveryRefusedServer: net.Server | undefined
  let recoveryRefusedTimer: ReturnType<typeof setTimeout> | undefined
  try {
    delete process.env.VAPECODE_OPENHOP_SOCKS
    delete process.env.OPENHOP_SOCKS_PROXY
    process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
    process.env.VAPECODE_OPENHOP_PROXY_WAIT_MS = '2000'
    process.env.VAPECODE_WARP_REPAIR_WAIT_MS = '2000'
    process.env.VAPECODE_WARP_CLI = fakeWarpCli

    // 19a. TCP accepts but the SOCKS5 greeting drops; repair reconnects and retries.
    identity.clearBurnedBlocks()
    resetTrace()
    let recoverySocksHealthy = false
    recoverySocksServer = net.createServer(socket => {
      if (recoverySocksHealthy) {
        handleSocksConnection(socket)
        return
      }
      socket.once('data', () => socket.destroy())
      socket.on('error', () => {})
    })
    await new Promise<void>(resolve => recoverySocksServer!.listen(0, '127.0.0.1', resolve))
    const recoveryAddress = recoverySocksServer.address()
    assert(recoveryAddress && typeof recoveryAddress === 'object')
    process.env.VAPECODE_OPENHOP_WARP_SOCKS = `127.0.0.1:${recoveryAddress.port}`
    recoveryRefusedTimer = setTimeout(() => {
      recoverySocksHealthy = true
    }, 150)
    const warpLogBeforeRecovery = readFileSync(fakeWarpLog, 'utf8')
    const response19a = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'recovery ping' }),
    })
    assert.equal(response19a.status, 200)
    await response19a.text()
    const recoveryEvents = egress
      .getOpenHopStats()
      .recent.filter(event => event.kind === 'proxy')
      .map(event => event.message)
    assert(
      recoveryEvents.some(message => message.includes('WARP proxy') && message.includes('restored')),
      `expected WARP restore event, got: ${recoveryEvents.join(' | ')}`,
    )
    const warpLogAfterRecovery = readFileSync(fakeWarpLog, 'utf8')
    const recoveryCommands = warpLogAfterRecovery.slice(warpLogBeforeRecovery.length)
    assert.match(recoveryCommands, /disconnect/)
    assert.match(recoveryCommands, /connect/)
    assert.doesNotMatch(recoveryCommands, /rotate-keys/)
    console.log('PASS broken WARP SOCKS handshake triggers reconnect and request retry')

    // 19b. The proxy port refuses connections until the daemon finishes coming up.
    clearTimeout(recoveryRefusedTimer)
    recoveryRefusedTimer = undefined
    await new Promise<void>(resolve => recoverySocksServer!.close(() => resolve()))
    recoverySocksServer = undefined

    const probeReserved = net.createServer()
    await new Promise<void>(resolve => probeReserved.listen(0, '127.0.0.1', resolve))
    const reservedAddress = probeReserved.address()
    assert(reservedAddress && typeof reservedAddress === 'object')
    const refusedPort = reservedAddress.port
    await new Promise<void>(resolve => probeReserved.close(() => resolve()))
    process.env.VAPECODE_OPENHOP_WARP_SOCKS = `127.0.0.1:${refusedPort}`
    recoveryRefusedTimer = setTimeout(() => {
      recoveryRefusedServer = net.createServer(handleSocksConnection)
      recoveryRefusedServer.listen(refusedPort, '127.0.0.1')
    }, 150)
    const response19b = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'recovery ping two' }),
    })
    assert.equal(response19b.status, 200)
    await response19b.text()
    assert(recoveryRefusedServer, 'expected recovery proxy listener to start')
    console.log('PASS refused WARP proxy port triggers reconnect and request retry')
  } finally {
    if (recoveryRefusedTimer) clearTimeout(recoveryRefusedTimer)
    if (recoverySocksServer) {
      await new Promise<void>(resolve => recoverySocksServer!.close(() => resolve()))
    }
    if (recoveryRefusedServer) {
      await new Promise<void>(resolve => recoveryRefusedServer!.close(() => resolve()))
    }
    for (const [key, value] of [
      ['VAPECODE_OPENHOP_SOCKS', savedRecoveryEnv.socks],
      ['OPENHOP_SOCKS_PROXY', savedRecoveryEnv.openhopSocks],
      ['VAPECODE_OPENHOP_WARP_SOCKS', savedRecoveryEnv.warpSocks],
      ['VAPECODE_OPENHOP_ROTATION', savedRecoveryEnv.rotation],
      ['VAPECODE_OPENHOP_PROXY_WAIT_MS', savedRecoveryEnv.proxyWait],
      ['VAPECODE_WARP_REPAIR_WAIT_MS', savedRecoveryEnv.repairWait],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetTrace()
    identity.clearBurnedBlocks()
  }

  // 20a. Effective rotation caps are part of the status surface (defect F):
  //      /openhop-stats can show whether turbo is on and which caps apply.
  {
    const status = egress.getOpenHopStatus() as any
    assert.equal(status.turbo, false) // harness pins TURBO=0
    assert.equal(status.maxRotations, 2)
    assert.equal(typeof status.hopTries, 'number')
    assert.equal(typeof status.rotationBudgetMs, 'number')
    assert.equal(status.maxElapsedMs, null) // elapsed cap applies only in turbo
    const stats = egress.getOpenHopStats() as any
    assert.equal(stats.turbo, false)
    assert.equal(stats.maxRotations, 2)
    assert.equal(typeof stats.hopTries, 'number')
    assert.equal(typeof stats.rotationBudgetMs, 'number')
    assert.equal(stats.maxElapsedMs, null)
    // Existing fields stay backward compatible.
    assert.equal(typeof status.enabled, 'boolean')
    assert.equal(stats.rotationMode, 'warp')
  }
  console.log('PASS status/stats expose effective rotation caps')

  // 20b. Turbo never surfaces a free-limit error (hard contract): with the
  //      upstream always returning the free limit, elapsed checkpoints only
  //      log — rotation continues indefinitely until the caller aborts.
  //      Guards the reported bug: "Turbo ON but still got Free usage limit
  //      reached after ~10 minutes of rotation".
  {
    process.env.VAPECODE_OPENHOP_TURBO = '1'
    delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
    process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS = '300'
    const controller = new AbortController()
    const startedAt = Date.now()
    const pending = egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'turbo cap limit' }),
      signal: controller.signal,
    })
    // Let several checkpoints pass; the fetch must still be pending (no
    // terminal 429) and must have retried the upstream repeatedly.
    await new Promise(resolve => setTimeout(resolve, 1200))
    // Rotation attempts are paced by real hop latency (warp-cli + probe), so
    // assert rotation happened at least once and the fetch is still pending
    // past the checkpoints — the contract under test, not an exact count.
    assert(turboCapHits >= 1, `expected at least 1 rotating attempt, got ${turboCapHits}`)
    let settled = false
    void pending.then(() => { settled = true }).catch(() => { settled = true })
    assert.equal(settled, false, 'turbo fetch settled with a free-limit error instead of rotating')
    controller.abort()
    await assert.rejects(pending, /aborted/i)
    const elapsed = Date.now() - startedAt
    assert(elapsed < 4000, `expected prompt abort after checkpoint window, took ${elapsed}ms`)
    delete process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS
    process.env.VAPECODE_OPENHOP_TURBO = '0'
    process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  }
  console.log('PASS turbo never surfaces free-limit: keeps rotating past elapsed checkpoints until abort')

  // 20b1b. Cooldown-deferred rotations are not failures AND never terminal
  // in turbo: the first rotation genuinely fails (hop lands back on the same
  // block — the deterministic fast-failure pattern from 20b3), arming the
  // failure cooldown. Every later rotation inside the window is deferred,
  // resolves outcome 'deferred', and must NOT increment rotationsFailed —
  // and the fetch keeps rotating past its elapsed checkpoint instead of
  // returning a 429, until the caller aborts.
  {
    const savedDeferredEnv = {
      hopTries: process.env.VAPECODE_OPENHOP_HOP_TRIES,
      backoff: process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS,
      cooldown: process.env.VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS,
      rotation: process.env.VAPECODE_OPENHOP_ROTATION,
      turbo: process.env.VAPECODE_OPENHOP_TURBO,
      maxRotations: process.env.VAPECODE_OPENHOP_MAX_ROTATIONS,
      maxElapsed: process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS,
      probe: process.env.VAPECODE_OPENHOP_PROBE,
      traceUrl: process.env.VAPECODE_OPENHOP_TRACE_URL,
    }
    try {
      identity.clearBurnedBlocks()
      resetTrace()
      delete process.env.VAPECODE_OPENHOP_PROBE
      process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`
      process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
      process.env.VAPECODE_OPENHOP_HOP_TRIES = '1'
      process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS = '100'
      process.env.VAPECODE_OPENHOP_FAST_HOP = '0'
      process.env.VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS = '60000'
      process.env.VAPECODE_OPENHOP_TURBO = '1'
      delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
      // Same block before and after every hop: rotation always fails fast.
      const sameBlock = '2a09:bac5:20b1:0000::1'
      for (let i = 0; i < 40; i++) traceQueue.push({ ip: sameBlock })

      process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS = '400'
      const failedBeforeFirst = egress.getOpenHopStats().rotationsFailed
      const firstController = new AbortController()
      const first = egress.openHopFetch(directUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'always limit deferred first' }),
        signal: firstController.signal,
      })
      // Past multiple elapsed checkpoints the fetch must still be pending:
      // deferred rotations keep it alive, never a terminal 429.
      await new Promise(resolve => setTimeout(resolve, 1100))
      let firstSettled = false
      void first.then(() => { firstSettled = true }).catch(() => { firstSettled = true })
      assert.equal(firstSettled, false, 'turbo fetch with deferred rotations settled instead of continuing')
      firstController.abort()
      await assert.rejects(first, /aborted/i)
      const failedAfterFirst = egress.getOpenHopStats().rotationsFailed
      // The first fetch may record at most one genuine failure (later
      // rotations are cooldown-deferred). Whether it records zero depends
      // on whether an earlier scenario already armed the 60s failure
      // cooldown — both are correct; what matters is deferred != failure.
      assert(
        failedAfterFirst - failedBeforeFirst <= 1,
        `expected at most 1 genuine failed rotation, got ${failedAfterFirst - failedBeforeFirst}`,
      )

      // Second fetch inside the 60s cooldown window: every rotation is
      // deferred, so no new failures are recorded and the outcome stays
      // deferred while the fetch keeps rotating until abort.
      const secondController = new AbortController()
      const second = egress.openHopFetch(directUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'always limit deferred second' }),
        signal: secondController.signal,
      })
      await new Promise(resolve => setTimeout(resolve, 800))
      assert.equal(
        egress.getOpenHopStats().rotationsFailed,
        failedAfterFirst,
        'cooldown-deferred rotations must not count as failed rotations',
      )
      assert.equal(egress.getLastRotationOutcome(), 'deferred')
      secondController.abort()
      await assert.rejects(second, /aborted/i)
    } finally {
      for (const [key, value] of [
        ['VAPECODE_OPENHOP_HOP_TRIES', savedDeferredEnv.hopTries],
        ['VAPECODE_OPENHOP_ROTATION_BACKOFF_MS', savedDeferredEnv.backoff],
        ['VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS', savedDeferredEnv.cooldown],
        ['VAPECODE_OPENHOP_ROTATION', savedDeferredEnv.rotation],
        ['VAPECODE_OPENHOP_TURBO', savedDeferredEnv.turbo],
        ['VAPECODE_OPENHOP_MAX_ROTATIONS', savedDeferredEnv.maxRotations],
        ['VAPECODE_OPENHOP_MAX_ELAPSED_MS', savedDeferredEnv.maxElapsed],
        ['VAPECODE_OPENHOP_PROBE', savedDeferredEnv.probe],
        ['VAPECODE_OPENHOP_TRACE_URL', savedDeferredEnv.traceUrl],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      process.env.VAPECODE_OPENHOP_FAST_HOP = '0'
      process.env.VAPECODE_OPENHOP_TURBO = '0'
      process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
      process.env.VAPECODE_OPENHOP_PROBE = '0'
    }
  }
  console.log('PASS cooldown-deferred rotations do not count as failed rotations')

  // 20b2. Turbo elapsed checkpoint default: probe hops cost seconds each,
  //       so any terminal wall-clock cap surfaces free limits long before
  //       hop tries run out. The value is now a non-terminal checkpoint
  //       interval (600s default, log-only); env override still wins and 0
  //       disables checkpoints entirely.
  {
    process.env.VAPECODE_OPENHOP_TURBO = '1'
    delete process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS
    const status = egress.getOpenHopStatus() as any
    assert.equal(status.maxElapsedMs, 600_000)
    delete process.env.VAPECODE_OPENHOP_TURBO
  }
  console.log('PASS turbo max-elapsed default is 600s (covers multi-rotation latency)')

  // 20b3. Classifier/subagent-shaped request (tiny non-streaming body)
  //       rotates through repeated free-limit 429s to success under Turbo,
  //       instead of surfacing the first 429. Guards the reported bug:
  //       "Turbo ON but agents and the auto-mode classifier still hit
  //       rate limits".
  {
    process.env.VAPECODE_OPENHOP_TURBO = '1'
    delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
    delete process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS
    lateSuccessHits = 0
    identity.clearBurnedBlocks()
    resetTrace()
    delete process.env.VAPECODE_OPENHOP_PROBE
    process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`
    const hopsBefore20b3 = warpHopCount()
    const rotationsBefore20b3 = egress.getOpenHopStats().rotationsSucceeded
    // Probe-backed rotation needs a fresh identity per hop; seed the trace
    // queue with distinct blocks (before + one after per burnt egress).
    for (let i = 0; i < 8; i++) {
      traceQueue.push({ ip: `2a09:bac5:20b3:000${i}::1` })
    }
    const classifierShaped = await egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'opencode/deepseek-v4.1-flash-free',
        max_tokens: 64,
        stream: false,
        querySource: 'auto_mode',
        message: 'late success',
      }),
    })
    assert.equal(classifierShaped.status, 200)
    const payload = await classifierShaped.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.late, true)
    assert(lateSuccessHits >= 4, `expected 3 burnt egresses then success, got ${lateSuccessHits}`)
    // Rotation must be real, not a counter trick: each burnt egress costs
    // a warp hop and a succeeded-rotation stat increment. Without actual
    // rotation the loop would still hit the mock 4 times and succeed.
    assert(
      warpHopCount() >= hopsBefore20b3 + 3,
      `expected >=3 warp hops for 3 rotations, got ${warpHopCount() - hopsBefore20b3}`,
    )
    assert(
      egress.getOpenHopStats().rotationsSucceeded >= rotationsBefore20b3 + 3,
      `expected >=3 succeeded rotations, got ${egress.getOpenHopStats().rotationsSucceeded - rotationsBefore20b3}`,
    )
    delete process.env.VAPECODE_OPENHOP_TURBO
    process.env.VAPECODE_OPENHOP_TURBO = '0'
    process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  }
  console.log('PASS classifier-shaped request rotates through 429s to success under Turbo')

  // 20b4. Built-in subagent 529 retry gate: getQuerySourceForAgent emits
  //       agent:builtin:<type>, which must retry 529 like foreground
  //       sources; background sources (titles, summaries) still bail.
  {
    const { shouldRetry529 } = await import('../../src/services/api/withRetry.ts')
    const { getQuerySourceForAgent } = await import(
      '../../src/utils/promptCategory.ts'
    )
    for (const agentType of ['Explore', 'Plan', 'fork', 'general-purpose']) {
      const source = getQuerySourceForAgent(agentType, true)
      assert.equal(shouldRetry529(source), true, `${source} should retry 529`)
    }
    assert.equal(shouldRetry529('agent:builtin'), true)
    assert.equal(shouldRetry529('agent:custom'), true)
    assert.equal(shouldRetry529('repl_main_thread'), true)
    assert.equal(shouldRetry529('auto_mode'), true)
    assert.equal(shouldRetry529(undefined), true)
    assert.equal(shouldRetry529('generate_session_title'), false)
    assert.equal(shouldRetry529('agent_summary'), false)
  }
  console.log('PASS built-in subagent sources retry 529, background sources still bail')

  // 20c. WARP repair during rotation (defect B): the hop succeeds (fake
  //      warp-cli reports Connected) but the SOCKS proxy port is dead, so
  //      waitForEgressProxy fails after the hop. The rotation must attempt
  //      ONE recoverWarpProxy({fromRotation:true}) — previously suppressed
  //      because rotationPromise was in flight — then keep hopping within
  //      the rotation budget and finally return the bounded 429.
  {
    const savedRotationRepairEnv = {
      socks: process.env.VAPECODE_OPENHOP_SOCKS,
      openhopSocks: process.env.OPENHOP_SOCKS_PROXY,
      warpSocks: process.env.VAPECODE_OPENHOP_WARP_SOCKS,
      rotation: process.env.VAPECODE_OPENHOP_ROTATION,
      probe: process.env.VAPECODE_OPENHOP_PROBE,
      traceUrl: process.env.VAPECODE_OPENHOP_TRACE_URL,
      budget: process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS,
      backoff: process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS,
      hopTries: process.env.VAPECODE_OPENHOP_HOP_TRIES,
      proxyWait: process.env.VAPECODE_OPENHOP_PROXY_WAIT_MS,
      repairWait: process.env.VAPECODE_WARP_REPAIR_WAIT_MS,
      settle: process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS,
      turbo: process.env.VAPECODE_OPENHOP_TURBO,
      maxRotations: process.env.VAPECODE_OPENHOP_MAX_ROTATIONS,
      maxElapsed: process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS,
    }
    try {
      identity.clearBurnedBlocks()
      resetTrace()
      delete process.env.VAPECODE_OPENHOP_SOCKS
      delete process.env.OPENHOP_SOCKS_PROXY
      delete process.env.VAPECODE_OPENHOP_PROBE
      process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`
      process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
      process.env.VAPECODE_OPENHOP_WARP_SOCKS = `127.0.0.1:${socksPort}`
      process.env.VAPECODE_OPENHOP_PROXY_WAIT_MS = '300'
      process.env.VAPECODE_WARP_REPAIR_WAIT_MS = '2000'
      process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = '0'
      process.env.VAPECODE_WARP_CLI = fakeWarpCli
      process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS = '0'
      process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS = '3000'
      delete process.env.VAPECODE_OPENHOP_HOP_TRIES
      process.env.VAPECODE_OPENHOP_TURBO = '0'
      delete process.env.VAPECODE_OPENHOP_MAX_ROTATIONS
      delete process.env.VAPECODE_OPENHOP_MAX_ELAPSED_MS
      traceQueue.push(
        { ip: '2a09:bac5:1901:0001::1', warp: 'on' },
        { ip: '2a09:bac5:1901:0002::1', warp: 'on' },
      )
      const upstreamBeforeRepair = upstreamRequests.length
      const repairStartedAt = Date.now()
      const repairFetch = egress.openHopFetch(directUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'always limit' }),
      })
      // Once the first attempt has hit the upstream limit, kill the SOCKS
      // listener so the hop's waitForEgressProxy sees a dead proxy port.
      const limitDeadline = Date.now() + 3000
      while (
        !upstreamRequests
          .slice(upstreamBeforeRepair)
          .some(record => JSON.stringify(record.body).includes('always limit')) &&
        Date.now() < limitDeadline
      ) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      socksServer.close(() => {})
      let repairResponse: Response | undefined
      let repairError: unknown
      try {
        repairResponse = await repairFetch
      } catch (error) {
        repairError = error
      }
      const repairElapsed = Date.now() - repairStartedAt
      assert(
        repairElapsed < 15000,
        `expected bounded repair-during-rotation outcome, took ${repairElapsed}ms`,
      )
      const proxyEvents = () =>
        egress
          .getOpenHopStats()
          .recent.filter(event => event.kind === 'proxy')
          .map(event => event.message)
      let events = proxyEvents()
      assert(
        events.some(message => message.includes('WARP proxy') && message.includes('restoring')),
        `expected WARP repair attempt during rotation, got: ${events.join(' | ')}`,
      )
      if (repairResponse) {
        assert.equal(repairResponse.status, 429)
        assert.equal(repairResponse.headers.get('x-should-retry'), 'false')
        await repairResponse.text()
      } else {
        assert.match(String((repairError as any)?.message ?? repairError), /429|limit/i)
      }
      assert.match(
        events.join('\n'),
        /not accepting connections after hop|repair failed/i,
      )
    } finally {
      for (const [key, value] of [
        ['VAPECODE_OPENHOP_SOCKS', savedRotationRepairEnv.socks],
        ['OPENHOP_SOCKS_PROXY', savedRotationRepairEnv.openhopSocks],
        ['VAPECODE_OPENHOP_WARP_SOCKS', savedRotationRepairEnv.warpSocks],
        ['VAPECODE_OPENHOP_ROTATION', savedRotationRepairEnv.rotation],
        ['VAPECODE_OPENHOP_PROBE', savedRotationRepairEnv.probe],
        ['VAPECODE_OPENHOP_TRACE_URL', savedRotationRepairEnv.traceUrl],
        ['VAPECODE_OPENHOP_ROTATION_BUDGET_MS', savedRotationRepairEnv.budget],
        ['VAPECODE_OPENHOP_ROTATION_BACKOFF_MS', savedRotationRepairEnv.backoff],
        ['VAPECODE_OPENHOP_HOP_TRIES', savedRotationRepairEnv.hopTries],
        ['VAPECODE_OPENHOP_PROXY_WAIT_MS', savedRotationRepairEnv.proxyWait],
        ['VAPECODE_WARP_REPAIR_WAIT_MS', savedRotationRepairEnv.repairWait],
        ['VAPECODE_WARP_POST_CONNECT_SETTLE_MS', savedRotationRepairEnv.settle],
        ['VAPECODE_OPENHOP_TURBO', savedRotationRepairEnv.turbo],
        ['VAPECODE_OPENHOP_MAX_ROTATIONS', savedRotationRepairEnv.maxRotations],
        ['VAPECODE_OPENHOP_MAX_ELAPSED_MS', savedRotationRepairEnv.maxElapsed],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      try {
        socksServer.listen(socksPort, '127.0.0.1', () => {})
      } catch {
        // Already listening; the shared suite listener stays as-is.
      }
      resetTrace()
      identity.clearBurnedBlocks()
    }
  }
  console.log('PASS WARP proxy repair is attempted once during rotation when proxy is down')

  // 21. Cross-session synchronization (#38): broker lease fencing, identity
  //     anti-stale fencing, adopt-before-hop after a peer rotation, and pool
  //     refill honoring the shared lease. Opt-in block: the harness pins
  //     broker/pool/predictive OFF globally above.
  {
    const savedSyncEnv = {
      broker: process.env.VAPECODE_OPENHOP_BROKER,
      pool: process.env.VAPECODE_OPENHOP_POOL,
      predictive: process.env.VAPECODE_OPENHOP_PREDICTIVE,
      probe: process.env.VAPECODE_OPENHOP_PROBE,
      traceUrl: process.env.VAPECODE_OPENHOP_TRACE_URL,
      rotation: process.env.VAPECODE_OPENHOP_ROTATION,
      socks: process.env.VAPECODE_OPENHOP_SOCKS,
      turbo: process.env.VAPECODE_OPENHOP_TURBO,
      maxRotations: process.env.VAPECODE_OPENHOP_MAX_ROTATIONS,
      backoff: process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS,
      hopTries: process.env.VAPECODE_OPENHOP_HOP_TRIES,
      budget: process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS,
      cooldown: process.env.VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS,
    }
    const brokerModule = await import('../../src/services/openhop/broker.ts')
    const poolModule = await import('../../src/services/openhop/pool.ts')
    try {
      delete process.env.VAPECODE_OPENHOP_BROKER
      delete process.env.VAPECODE_OPENHOP_POOL
      delete process.env.VAPECODE_OPENHOP_PREDICTIVE
      process.env.VAPECODE_OPENHOP_TURBO = '0'
      process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
      process.env.VAPECODE_OPENHOP_ROTATION_BACKOFF_MS = '0'
      delete process.env.VAPECODE_OPENHOP_HOP_TRIES
      delete process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS
      process.env.VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS = '0'
      process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
      process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksPort}`
      delete process.env.VAPECODE_OPENHOP_PROBE
      process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`

      const clientA = await brokerModule.getBrokerClient()
      const clientB = await brokerModule.getBrokerClient()

      // 21a. Lease fencing: one holder at a time; heartbeat requires the
      //      current generation; stale unlock cannot release a newer lease.
      const first = await clientA.acquireRotationLock('holder-a', 60_000)
      assert.equal(first.acquired, true)
      assert.equal(typeof first.fencingToken, 'number')
      const contended = await clientB.acquireRotationLock('holder-b', 60_000)
      assert.equal(contended.acquired, false)
      const staleHeartbeat = await clientA.acquireRotationLock(
        'holder-a',
        60_000,
        (first.fencingToken ?? 0) + 999,
      )
      assert.equal(staleHeartbeat.acquired, false, 'stale fencing token must not renew')
      const heartbeat = await clientA.acquireRotationLock('holder-a', 60_000, first.fencingToken)
      assert.equal(heartbeat.acquired, true)
      assert.equal(heartbeat.fencingToken, first.fencingToken)
      await clientA.releaseRotationLock('holder-a', (first.fencingToken ?? 0) + 999)
      const stillHeld = await clientB.acquireRotationLock('holder-b', 60_000)
      assert.equal(stillHeld.acquired, false, 'stale unlock must not release the lease')
      await clientA.releaseRotationLock('holder-a', first.fencingToken)
      const second = await clientB.acquireRotationLock('holder-b', 60_000)
      assert.equal(second.acquired, true)
      assert(
        (second.fencingToken ?? 0) > (first.fencingToken ?? 0),
        'new generation must carry a larger fencing token',
      )
      await clientB.releaseRotationLock('holder-b', second.fencingToken)
      console.log('PASS broker rotation lease fencing rejects stale holders')

      // 21b. Identity fencing: an older observation must not overwrite a
      //      fresher one published by a newer holder.
      const freshIdentity = {
        address: '2a09:bac5:2101:0002::1',
        block: '2a09:bac5:2101:0002::',
        at: Date.now(),
      }
      await clientB.reportIdentity(freshIdentity)
      await clientA.reportIdentity({
        address: '2a09:bac5:2101:0001::1',
        block: '2a09:bac5:2101:0001::',
        at: freshIdentity.at - 60_000,
      })
      const identityAfterStale = await clientA.getIdentity()
      assert.equal(identityAfterStale?.block, '2a09:bac5:2101:0002::')
      assert.equal(identityAfterStale?.address, '2a09:bac5:2101:0002::1')
      console.log('PASS broker identity fencing keeps the freshest observation')

      // (Adopt-before-hop lives in the sandbox suite, scenario S2.)

      // 21d. Pool refill respects the shared lease: while another session
      //      holds it, refill performs no WARP hop. refillPool returns at
      //      once when contended, so await it directly — no fixed sleep,
      //      no dangling promise racing teardown.
      const poolFile = join(tempRoot, 'openhop-state', 'openhop-pool.json')
      try {
        writeFileSync(poolFile, '[]')
      } catch {
        // State dir exists from earlier scenarios in this process.
      }
      const held = await clientA.acquireRotationLock('pool-holder', 60_000)
      assert.equal(held.acquired, true)
      const hopsBefore21d = warpHopCount()
      await poolModule.refillPool()
      assert.equal(
        warpHopCount(),
        hopsBefore21d,
        'pool refill must not hop WARP while a peer holds the rotation lease',
      )
      await clientA.releaseRotationLock('pool-holder', held.fencingToken)
      console.log('PASS pool refill honors the shared rotation lease')
    } finally {
      resetTrace()
      identity.clearBurnedBlocks()
      writeFileSync(join(tempRoot, 'openhop-state', 'openhop-pool.json'), '[]')
      await brokerModule.closeBroker().catch(() => undefined)
      for (const [key, value] of [
        ['VAPECODE_OPENHOP_BROKER', savedSyncEnv.broker],
        ['VAPECODE_OPENHOP_POOL', savedSyncEnv.pool],
        ['VAPECODE_OPENHOP_PREDICTIVE', savedSyncEnv.predictive],
        ['VAPECODE_OPENHOP_PROBE', savedSyncEnv.probe],
        ['VAPECODE_OPENHOP_TRACE_URL', savedSyncEnv.traceUrl],
        ['VAPECODE_OPENHOP_ROTATION', savedSyncEnv.rotation],
        ['VAPECODE_OPENHOP_SOCKS', savedSyncEnv.socks],
        ['VAPECODE_OPENHOP_TURBO', savedSyncEnv.turbo],
        ['VAPECODE_OPENHOP_MAX_ROTATIONS', savedSyncEnv.maxRotations],
        ['VAPECODE_OPENHOP_ROTATION_BACKOFF_MS', savedSyncEnv.backoff],
        ['VAPECODE_OPENHOP_HOP_TRIES', savedSyncEnv.hopTries],
        ['VAPECODE_OPENHOP_ROTATION_BUDGET_MS', savedSyncEnv.budget],
        ['VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS', savedSyncEnv.cooldown],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
  console.log('PASS cross-session OpenHop synchronization (#38)')
} catch (error) {
  exitCode = 1
  console.error(error)
} finally {
  await new Promise<void>(resolve => upstreamServer.close(() => resolve()))
  await new Promise<void>(resolve => socksServer.close(() => resolve()))
  await new Promise<void>(resolve => torControlServer.close(() => resolve()))
  await new Promise<void>(resolve => traceServer.close(() => resolve()))
  if (ipv6UpstreamServer) {
    await new Promise<void>(resolve => ipv6UpstreamServer!.close(() => resolve()))
  }
  if (torDefaultSocksServer) {
    await new Promise<void>(resolve => torDefaultSocksServer!.close(() => resolve()))
  }
  rmSync(tempRoot, { recursive: true, force: true })
}

process.exit(exitCode)
