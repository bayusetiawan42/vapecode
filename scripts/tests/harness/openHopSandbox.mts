/**
 * Reusable OpenHop sandbox for tests.
 *
 * The main OpenHop suite (scripts/tests/test-openhop.mts) pins a large number
 * of exact hop/probe counts against a queue-fed trace stub. That is precise
 * but brittle: any extra identity probe (burn checks, identity caching,
 * cross-session merges) shifts the queue and breaks unrelated scenarios.
 *
 * This sandbox takes the other approach — stateful, scenario-driven fakes:
 *
 * - Trace endpoint with a *current identity* the test flips at will
 *   (`setTraceIdentity`), plus an optional scripted queue for exact-sequence
 *   scenarios. Probes read current state, so an unexpected extra probe is
 *   harmless and the peer-rotation moment is under test control.
 * - Programmable upstream HTTP server: route handlers receive a context
 *   with a hold/release gate, per-route hit counters, and a request log the
 *   test can poll (`waitForRequest`).
 * - SOCKS5 passthrough server (loopback only) with a handshake log.
 * - Fake warp-cli whose behavior (status text, artificial delay, failure
 *   modes) is driven by control files the test rewrites between phases,
 *   plus a hop counter read from its invocation log.
 * - Fake Tor control port recording SIGNAL NEWNYM commands.
 * - Isolated OpenHop state dir + model catalog fixture, with env
 *   save/apply/restore helpers.
 *
 * Everything is loopback-only, no network, no credentials, no real WARP/Tor.
 * Nothing here touches the host egress: the sandbox's probes and hops are
 * aimed entirely at these fakes via VAPECODE_OPENHOP_TRACE_URL /
 * VAPECODE_WARP_CLI / VAPECODE_OPENHOP_SOCKS overrides.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface TraceIdentity {
  ip: string
  warp?: string
  colo?: string
}

export interface UpstreamRequestRecord {
  at: number
  url: string
  method: string
  headers: Record<string, string | string[] | undefined>
  bodyText: string
  body: any
  /** Set by the route handler before responding (diagnostics). */
  tag?: string
}

export interface RouteContext {
  request: UpstreamRequestRecord
  /** Hit number for this route, starting at 1. */
  hit: number
  /** Awaited by handlers that must hold their response until the test says go. */
  gate: Promise<void>
  releaseGate: () => void
  respondJson: (status: number, value: unknown, headers?: Record<string, string>) => void
  respondText: (status: number, text: string, headers?: Record<string, string>) => void
}

export type UpstreamHandler = (ctx: RouteContext) => void | Promise<void>

export interface Sandbox {
  dir: string
  stateDir: string
  upstreamUrl: string
  upstreamPort: number
  socksAddress: string
  socksPort: number
  traceUrl: string
  tracePort: number
  torControlAddress: string
  warpCliPath: string
  /** Replace the upstream's whole routing table. */
  setRoutes(routes: Record<string, UpstreamHandler>): void
  /** Replace a single route; use `undefined` to remove it. */
  setRoute(marker: string, handler: UpstreamHandler | undefined): void
  /** Number of times a route marker matched (substring of body text). */
  hits(marker: string): number
  requests(): UpstreamRequestRecord[]
  clearRequests(): void
  /** Poll (25ms steps) until a request with `marker` in its body text appears. */
  waitForRequest(marker: string, timeoutMs?: number): Promise<UpstreamRequestRecord>
  /** Hold/release gate shared by all routes (reset per `armHold`). */
  armHold(): void
  releaseHold(): void
  // Trace identity (egress address as Cloudflare reports it)
  setTraceIdentity(identity: TraceIdentity): void
  /** Queue one-shot identities consumed before falling back to current. */
  pushTraceIdentity(identity: TraceIdentity): void
  traceQueueLength(): number
  traceProbeCount(): number
  setTraceDelayMs(ms: number): void
  // SOCKS / warp / tor observability
  socksConnections(): Array<{ host: string; port: number }>
  warpHopCount(): number
  warpLog(): string
  /** Rewrite the fake warp-cli status line (read per invocation). */
  setWarpStatusText(text: string): void
  /** Artificial per-command delay for the fake warp-cli, in ms. */
  setWarpDelayMs(ms: number): void
  torControlCommands(): string
  /** Flip every fake at once for the next phase of a scenario. */
  setEgress(identity: TraceIdentity): void
  /**
   * Run `onHop` the first time the fake warp-cli records a hop after this
   * call. This models "the tunnel flipped when the hop landed" without
   * coupling the scenario to probe counts: the egress identity changes
   * exactly when the rotation hops, whenever that is.
   */
  flipEgressOnNextHop(onHop: () => void): void
  close(): Promise<void>
}

const DEFAULT_TRACE_IDENTITY: TraceIdentity = { ip: '2a09:bac5:1111:2222::1', warp: 'on', colo: 'SJC' }

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

function defaultUpstreamHandler(ctx: RouteContext): void {
  ctx.respondJson(200, { ok: true })
}

export async function createOpenHopSandbox(): Promise<Sandbox> {
  const dir = mkdtempSync(join(tmpdir(), 'vapecode-openhop-sandbox-'))
  const stateDir = join(dir, 'openhop-state')
  mkdirSync(stateDir, { recursive: true })

  // --- fake warp-cli ------------------------------------------------------
  // Behavior is re-read from control files on every invocation so a test can
  // flip status/delay between phases without restarting anything.
  const warpLogPath = join(dir, 'warp.log')
  const warpStatusPath = join(dir, 'warp-status.txt')
  const warpDelayPath = join(dir, 'warp-delay-ms.txt')
  writeFileSync(warpStatusPath, '{"status":"Connected"}')
  writeFileSync(warpDelayPath, '0')
  const warpCliPath = join(dir, process.platform === 'win32' ? 'fake-warp.cmd' : 'fake-warp.sh')
  const warpScript = [
    `const fs = require('fs')`,
    `const log = ${JSON.stringify(warpLogPath)}`,
    `const statusFile = ${JSON.stringify(warpStatusPath)}`,
    `const delayFile = ${JSON.stringify(warpDelayPath)}`,
    `const args = process.argv.slice(2).filter(a => a !== '--accept-tos')`,
    `fs.appendFileSync(log, args.join(' ') + '\\n')`,
    `const delay = parseInt(fs.existsSync(delayFile) ? fs.readFileSync(delayFile, 'utf8') : '0', 10) || 0`,
    `const emit = () => {`,
    `  if (args.includes('status') || args[0] === 'status') {`,
    `    try { console.log(fs.readFileSync(statusFile, 'utf8').trim()) } catch { console.log('{"status":"Connected"}') }`,
    `  } else if (args[0] === 'settings') {`,
    `    console.log('{}')`,
    `  } else {`,
    `    console.log('Success')`,
    `  }`,
    `  process.exit(0)`,
    `}`,
    `if (delay > 0) setTimeout(emit, delay); else emit()`,
    ``,
  ].join('\n')
  const warpScriptPath = join(dir, 'fake-warp.cjs')
  writeFileSync(warpScriptPath, warpScript)
  if (process.platform === 'win32') {
    writeFileSync(warpCliPath, `@echo off\r\n"${process.execPath}" "${warpScriptPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`)
  } else {
    writeFileSync(warpCliPath, `#!/bin/sh\nexec "${process.execPath}" "${warpScriptPath}" "$@"\n`, { mode: 0o755 })
  }

  // --- trace endpoint -------------------------------------------------------
  let traceIdentity: TraceIdentity = { ...DEFAULT_TRACE_IDENTITY }
  const traceQueue: TraceIdentity[] = []
  let traceDelayMs = 0
  let traceProbes = 0
  const traceServer = createHttpServer((_req, res) => {
    traceProbes += 1
    const reply = () => {
      const entry = traceQueue.shift() ?? traceIdentity
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`fl=1\nip=${entry.ip}\nwarp=${entry.warp ?? 'on'}\ncolo=${entry.colo ?? 'SJC'}\n`)
    }
    if (traceDelayMs > 0) setTimeout(reply, traceDelayMs)
    else reply()
  })

  // --- upstream HTTP server (programmable) ----------------------------------
  let routes: Record<string, UpstreamHandler> = {}
  const hitCounts = new Map<string, number>()
  const requestLog: UpstreamRequestRecord[] = []
  let holdGate: Promise<void> = Promise.resolve()
  let releaseCurrentHold: () => void = () => {}
  const armHold = () => {
    holdGate = new Promise<void>(resolve => {
      releaseCurrentHold = resolve
    })
  }
  const upstreamServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const bodyText = await readBody(req)
    let body: any = {}
    try {
      body = bodyText ? JSON.parse(bodyText) : {}
    } catch {
      body = {}
    }
    const record: UpstreamRequestRecord = {
      at: Date.now(),
      url: req.url ?? '',
      method: req.method ?? '',
      headers: req.headers as Record<string, string | string[] | undefined>,
      bodyText,
      body,
    }
    requestLog.push(record)
    const respond = (status: number, payload: string, headers?: Record<string, string>) => {
      if (res.writableEnded) return
      res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) })
      res.end(payload)
    }
    // First matching route (insertion order) wins; unmatched gets { ok: true }.
    let matchedMarker: string | undefined
    let handler: UpstreamHandler = defaultUpstreamHandler
    for (const [marker, routeHandler] of Object.entries(routes)) {
      if (bodyText.includes(marker)) {
        matchedMarker = marker
        handler = routeHandler
        break
      }
    }
    const hit = matchedMarker ? (hitCounts.get(matchedMarker) ?? 0) + 1 : 0
    if (matchedMarker) hitCounts.set(matchedMarker, hit)
    const ctx: RouteContext = {
      request: record,
      hit,
      gate: holdGate,
      releaseGate: () => releaseCurrentHold(),
      respondJson: (status, value, headers) => respond(status, JSON.stringify(value), headers),
      respondText: (status, text, headers) => respond(status, text, headers),
    }
    try {
      await handler(ctx)
    } catch {
      respond(500, JSON.stringify({ error: 'sandbox handler error' }))
      return
    }
    if (!res.writableEnded) respond(200, JSON.stringify({ ok: true }))
  })

  // --- SOCKS5 passthrough -----------------------------------------------------
  const socksConnectionsLog: Array<{ host: string; port: number }> = []
  const socksServer = net.createServer(socket => {
    let buffer = Buffer.alloc(0)
    let stage: 'greeting' | 'request' | 'tunnel' = 'greeting'
    const onData = (chunk: Buffer) => {
      if (stage === 'tunnel') return
      buffer = Buffer.concat([buffer, chunk])
      processBuffer()
    }
    const processBuffer = () => {
      if (stage === 'greeting') {
        if (buffer.length < 2) return
        if (buffer[0] !== 0x05) return socket.destroy()
        const methods = buffer[1]
        if (buffer.length < 2 + methods) return
        socket.write(Buffer.from([0x05, 0x00]))
        buffer = buffer.subarray(2 + methods)
        stage = 'request'
        processBuffer()
      }
      if (stage === 'request') {
        if (buffer.length < 4) return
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
          return socket.destroy()
        }
        if (buffer.length < offset + 2) return
        const port = buffer.readUInt16BE(offset)
        buffer = buffer.subarray(offset + 2)
        stage = 'tunnel'
        socket.off('data', onData)
        socksConnectionsLog.push({ host, port })
        const leftover = buffer
        buffer = Buffer.alloc(0)
        const pending: Buffer[] = []
        socket.on('data', (chunk: Buffer) => pending.push(chunk))
        socket.resume()
        const target = net.connect({ host, port }, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]))
          const buffered = Buffer.concat([leftover, ...pending.splice(0)])
          if (buffered.length) target.write(buffered)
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

  // --- fake Tor control -------------------------------------------------------
  let torCommands = ''
  const hopWatchers: Array<ReturnType<typeof setInterval>> = []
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
        torCommands += `${line}\n`
        if (line.startsWith('QUIT')) socket.end('250 closing connection\r\n')
        else socket.write('250 OK\r\n')
      }
    })
    socket.on('error', () => {})
  })

  await Promise.all([
    new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve)),
    new Promise<void>(resolve => socksServer.listen(0, '127.0.0.1', resolve)),
    new Promise<void>(resolve => traceServer.listen(0, '127.0.0.1', resolve)),
    new Promise<void>(resolve => torControlServer.listen(0, '127.0.0.1', resolve)),
  ])
  const portOf = (server: { address(): unknown }) => {
    const address = server.address() as { port: number }
    return address.port
  }
  const upstreamPort = portOf(upstreamServer)
  const socksPort = portOf(socksServer)
  const tracePort = portOf(traceServer)
  const torControlPort = portOf(torControlServer)

  const sandbox: Sandbox = {
    dir,
    stateDir,
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    upstreamPort,
    socksAddress: `127.0.0.1:${socksPort}`,
    socksPort,
    traceUrl: `http://127.0.0.1:${tracePort}/cdn-cgi/trace`,
    tracePort,
    torControlAddress: `127.0.0.1:${torControlPort}`,
    warpCliPath,
    setRoutes(next) {
      routes = { ...next }
    },
    setRoute(marker, handler) {
      if (handler === undefined) delete routes[marker]
      else routes[marker] = handler
    },
    hits(marker) {
      const registered = hitCounts.get(marker)
      if (registered !== undefined) return registered
      return requestLog.filter(entry => entry.bodyText.includes(marker)).length
    },
    requests() {
      return [...requestLog]
    },
    clearRequests() {
      requestLog.length = 0
      hitCounts.clear()
    },
    async waitForRequest(marker, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const found = requestLog.find(entry => entry.bodyText.includes(marker))
        if (found) return found
        if (Date.now() >= deadline) {
          throw new Error(`sandbox: no upstream request containing ${JSON.stringify(marker)} within ${timeoutMs}ms`)
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    },
    armHold,
    releaseHold() {
      releaseCurrentHold()
    },
    setTraceIdentity(identity) {
      traceIdentity = { ...identity }
    },
    pushTraceIdentity(identity) {
      traceQueue.push({ ...identity })
    },
    traceQueueLength() {
      return traceQueue.length
    },
    traceProbeCount() {
      return traceProbes
    },
    setTraceDelayMs(ms) {
      traceDelayMs = ms
    },
    socksConnections() {
      return [...socksConnectionsLog]
    },
    warpHopCount() {
      if (!existsSync(warpLogPath)) return 0
      return readFileSync(warpLogPath, 'utf8')
        .split('\n')
        .filter(line => line.includes('rotate-keys')).length
    },
    warpLog() {
      return existsSync(warpLogPath) ? readFileSync(warpLogPath, 'utf8') : ''
    },
    setWarpStatusText(text) {
      writeFileSync(warpStatusPath, text)
    },
    setWarpDelayMs(ms) {
      writeFileSync(warpDelayPath, String(ms))
    },
    torControlCommands() {
      return torCommands
    },
    setEgress(identity) {
      traceIdentity = { ...identity }
    },
    flipEgressOnNextHop(onHop) {
      const base = sandbox.warpHopCount()
      const timer = setInterval(() => {
        if (sandbox.warpHopCount() > base) {
          clearInterval(timer)
          onHop()
        }
      }, 5)
      const stop = timer as unknown as { unref?: () => void }
      stop.unref?.()
      hopWatchers.push(timer)
    },
    async close() {
      for (const timer of hopWatchers) clearInterval(timer)
      hopWatchers.length = 0
      await Promise.all([
        new Promise<void>(resolve => upstreamServer.close(() => resolve())),
        new Promise<void>(resolve => socksServer.close(() => resolve())),
        new Promise<void>(resolve => traceServer.close(() => resolve())),
        new Promise<void>(resolve => torControlServer.close(() => resolve())),
      ])
      rmSync(dir, { recursive: true, force: true })
    },
  }
  return sandbox
}

// ---------------------------------------------------------------------------
// Env helpers
// ---------------------------------------------------------------------------

export interface SandboxEnvOptions {
  /** Broker/pool/predictive on (default) or off. */
  broker?: boolean
  pool?: boolean
  predictive?: boolean
  /** Turbo mode (default off; tests pin it explicitly). */
  turbo?: boolean
  maxRotations?: number
  rotation?: 'warp' | 'tor' | 'none'
  probe?: boolean
}

/**
 * Point the process env at this sandbox and return a restore function.
 * Mirrors the env pinning in test-openhop.mts so scenarios behave the same
 * way in both suites.
 */
export function applySandboxEnv(sandbox: Sandbox, opts: SandboxEnvOptions = {}): () => void {
  const saved = new Map<string, string | undefined>()
  const keys = [
    'OPENCODE_DATA_DIR',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_BASE_URL',
    'OPENCODE_MODEL',
    'VAPECODE_MODELS_PATH',
    'VAPECODE_OPENHOP_STATE_DIR',
    'VAPECODE_OPENHOP_SOCKS',
    'VAPECODE_OPENHOP_ROTATION',
    'VAPECODE_OPENHOP_TOR_CONTROL',
    'VAPECODE_OPENHOP_TOR_WAIT_MS',
    'VAPECODE_OPENHOP_TRACE_URL',
    'VAPECODE_OPENHOP_PROBE',
    'VAPECODE_WARP_CLI',
    'VAPECODE_WARP_POST_CONNECT_SETTLE_MS',
    'VAPECODE_OPENHOP_FAST_HOP',
    'VAPECODE_OPENHOP_BROKER',
    'VAPECODE_OPENHOP_POOL',
    'VAPECODE_OPENHOP_PREDICTIVE',
    'VAPECODE_OPENHOP_PACING',
    'VAPECODE_OPENHOP_TURBO',
    'VAPECODE_OPENHOP_MAX_ROTATIONS',
    'VAPECODE_OPENHOP_MAX_ELAPSED_MS',
    'VAPECODE_OPENHOP_ROTATION_BACKOFF_MS',
    'VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS',
    'VAPECODE_OPENHOP_ROTATION_BUDGET_MS',
    'VAPECODE_OPENHOP_HOP_TRIES',
    'VAPECODE_OPENHOP_ALLOW_PRIVATE',
    'OPENCODE_API_KEY',
    'VAPECODE_OPENCODE_FREE_AUTH',
    'VAPECODE_OPENHOP_DISABLE',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
  ]
  for (const key of keys) saved.set(key, process.env[key])
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const fixture = resolve(dirname(fileURLToPath(import.meta.url)), '../../fixtures/models-catalog.json')
  set('VAPECODE_MODELS_PATH', fixture)
  set('OPENCODE_DATA_DIR', join(sandbox.dir, 'data'))
  set('OPENCODE_CONFIG_DIR', join(sandbox.dir, 'config'))
  set('OPENCODE_BASE_URL', `${sandbox.upstreamUrl}/inference`)
  set('OPENCODE_MODEL', 'opencode/deepseek-v4.1-flash-free')
  set('VAPECODE_OPENHOP_STATE_DIR', sandbox.stateDir)
  set('VAPECODE_OPENHOP_SOCKS', sandbox.socksAddress)
  set('VAPECODE_OPENHOP_TRACE_URL', sandbox.traceUrl)
  set('VAPECODE_WARP_CLI', sandbox.warpCliPath)
  set('VAPECODE_WARP_POST_CONNECT_SETTLE_MS', '0')
  set('VAPECODE_OPENHOP_FAST_HOP', '0')
  set('VAPECODE_OPENHOP_ALLOW_PRIVATE', '1')
  set('VAPECODE_OPENHOP_ROTATION_BACKOFF_MS', '0')
  set('VAPECODE_OPENHOP_ROTATION_FAILURE_COOLDOWN_MS', '0')
  set('VAPECODE_OPENHOP_BROKER', opts.broker === false ? '0' : undefined)
  set('VAPECODE_OPENHOP_POOL', opts.pool === false ? '0' : undefined)
  set('VAPECODE_OPENHOP_PREDICTIVE', opts.predictive === false ? '0' : undefined)
  set('VAPECODE_OPENHOP_PACING', '0')
  set('VAPECODE_OPENHOP_TURBO', opts.turbo ? '1' : '0')
  set('VAPECODE_OPENHOP_MAX_ROTATIONS', String(opts.maxRotations ?? 3))
  set('VAPECODE_OPENHOP_ROTATION', opts.rotation ?? 'warp')
  set('VAPECODE_OPENHOP_PROBE', opts.probe === false ? '0' : undefined)
  set('VAPECODE_OPENHOP_TOR_WAIT_MS', '0')
  delete process.env.VAPECODE_OPENHOP_TOR_CONTROL
  delete process.env.OPENCODE_API_KEY
  delete process.env.VAPECODE_OPENCODE_FREE_AUTH
  delete process.env.VAPECODE_OPENHOP_DISABLE
  for (const key of ['http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY']) {
    delete process.env[key]
  }
  return () => {
    for (const [key, value] of saved) set(key, value)
  }
}

/** Standard free-limit exhaustion payload (matches the real upstream shape). */
export function freeLimitPayload(): Record<string, unknown> {
  return {
    error: {
      type: 'FreeUsageLimitError',
      message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
    },
  }
}
