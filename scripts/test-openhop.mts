import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
let freeLimitHits = 0
let torFreeLimitHits = 0
let torControlCommands = ''

function readBody(req: any): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

const upstreamRequests: Array<{ url: string; authorization?: string; body: any }> = []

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
    body,
  })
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
const socksServer = net.createServer(socket => {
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
      socket.pause()
      socksConnections.push({ host, port })
      const leftover = buffer
      buffer = Buffer.alloc(0)
      const target = net.connect({ host, port }, () => {
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]))
        if (leftover.length) target.write(leftover)
        target.pipe(socket)
        socket.pipe(target)
        socket.resume()
      })
      target.on('error', () => socket.destroy())
      socket.on('error', () => target.destroy())
    }
  }

  socket.on('data', onData)
  socket.on('error', () => {})
})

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
  const upstreamAddress = upstreamServer.address()
  const socksAddress = socksServer.address()
  const torControlAddress = torControlServer.address()
  assert(upstreamAddress && typeof upstreamAddress === 'object')
  assert(socksAddress && typeof socksAddress === 'object')
  assert(torControlAddress && typeof torControlAddress === 'object')
  const upstreamPort = upstreamAddress.port
  const socksPort = socksAddress.port
  const torControlPort = torControlAddress.port

  process.env.OPENCODE_DATA_DIR = join(tempRoot, 'data')
  process.env.OPENCODE_CONFIG_DIR = join(tempRoot, 'config')
  process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${upstreamPort}/inference`
  process.env.OPENCODE_MODEL = 'opencode/deepseek-v4.1-flash-free'
  process.env.VAPECODE_OPENHOP_SOCKS = `127.0.0.1:${socksPort}`
  process.env.VAPECODE_WARP_CLI = fakeWarpCli
  process.env.FAKE_WARP_LOG = fakeWarpLog
  process.env.VAPECODE_OPENHOP_MAX_ROTATIONS = '2'
  delete process.env.OPENCODE_API_KEY
  delete process.env.VAPECODE_OPENHOP_DISABLE
  delete process.env.XDG_DATA_HOME
  delete process.env.XDG_CONFIG_HOME

  const { createOpenCodeFetch } = await import('../src/services/opencode/bridge.ts')
  const connect = await import('../src/services/opencode/connect.ts')
  const catalog = await import('../src/services/opencode/catalog.ts')
  const egress = await import('../src/services/openhop/egress.ts')

  const bridgeFetch = createOpenCodeFetch()
  const callBridge = (body: any) =>
    bridgeFetch('http://opencode.local/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  // 1. Free model before /connect: reaches upstream through the embedded OpenHop gateway + SOCKS5.
  let response = await callBridge({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'free before connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(upstreamRequests.length, 1)
  assert.equal(upstreamRequests[0].authorization, 'Bearer public')
  assert.equal(socksConnections.length, 1)
  assert.equal(socksConnections[0].port, upstreamPort)
  console.log('PASS free model routes through embedded OpenHop SOCKS5 gateway (before /connect)')

  // 2. Paid model before /connect: rejected with clear /connect guidance, no upstream request.
  response = await callBridge({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'paid before connect' }],
    stream: false,
  })
  assert.equal(response.status, 401)
  const blocked = await response.json()
  assert.match(blocked.error.message, /\/connect/)
  assert.equal(upstreamRequests.length, 1)
  assert.equal(socksConnections.length, 1)
  console.log('PASS paid model blocked before /connect')

  // 3. After /connect: paid model goes directly to OpenCode, bypassing the gateway.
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

  response = await callBridge({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'paid after connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  const paidMessage = await response.json()
  assert.equal(paidMessage.content[0].text, 'paid ok')
  assert.equal(upstreamRequests.length, 2)
  assert.equal(upstreamRequests[1].url, '/inference/anthropic/v1/messages')
  assert.equal(upstreamRequests[1].authorization, undefined)
  assert.equal(socksConnections.length, 1)
  console.log('PASS paid Anthropic route stays direct after /connect')

  const paidChatModel = Object.values(catalog.OPENCODE_MODELS).find(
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
  assert.equal(upstreamRequests.length, 3)
  assert.equal(upstreamRequests[2].authorization, 'Bearer connected-access-token')
  assert.equal(socksConnections.length, 1)
  console.log('PASS paid chat-completions route stays direct after /connect')

  // 4. Free model still uses the gateway after /connect.
  response = await callBridge({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'free after connect' }],
    stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(upstreamRequests.length, 4)
  assert.equal(socksConnections.length, 2)
  assert.equal(socksConnections[1].port, upstreamPort)
  console.log('PASS free model keeps using OpenHop gateway after /connect')

  // 5. Gateway CONNECT tunnel works for HTTPS-style proxy requests.
  const gatewayUrl = await egress.getOpenHopGatewayUrl()
  const gatewayPort = Number(new URL(gatewayUrl).port)
  const tunnelStatus = await new Promise<number>((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port: gatewayPort,
      method: 'CONNECT',
      path: `127.0.0.1:${upstreamPort}`,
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
  assert.equal(socksConnections.length, 3)
  console.log('PASS gateway CONNECT tunnel routes through egress')

  assert.equal(egress.getOpenHopStatus().warpConfigured, true)
  assert.equal(egress.getOpenHopStatus().warpAvailable, true)
  console.log('PASS OpenHop gateway status reports configured egress')

  // 6. Free usage limit 429 rotates the WARP /64 and retries the same request.
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  const socksBeforeLimit = socksConnections.length
  response = await callBridge({
    model: 'opencode/deepseek-v4.1-flash-free',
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

  // 7. In Tor rotation mode the 429 triggers SIGNAL NEWNYM and then retries.
  process.env.VAPECODE_OPENHOP_ROTATION = 'tor'
  process.env.VAPECODE_OPENHOP_TOR_CONTROL = `127.0.0.1:${torControlPort}`
  process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '0'
  const socksBeforeTorLimit = socksConnections.length
  response = await callBridge({
    model: 'opencode/deepseek-v4.1-flash-free',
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
  console.log('PASS free limit 429 rotates Tor circuit and retries the request')
} catch (error) {
  exitCode = 1
  console.error(error)
} finally {
  await new Promise<void>(resolve => upstreamServer.close(() => resolve()))
  await new Promise<void>(resolve => socksServer.close(() => resolve()))
  await new Promise<void>(resolve => torControlServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

process.exit(exitCode)
