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
 *   (`setEgress`), driven failure modes (`setTraceMode`), and an optional
 *   scripted queue for exact-sequence scenarios. Probes read current state,
 *   so an unexpected extra probe is harmless and the peer-rotation moment
 *   is under test control.
 * - Programmable upstream HTTP server: route handlers receive a context
 *   with named hold gates, per-route hit counters, sequential response
 *   scripts (`sequence`), streaming writes, and a request log the test can
 *   query (`requestsWith`, `lastRequest`, `waitForRequest`).
 * - SOCKS5 passthrough server (loopback only) with failure modes
 *   (ok/refuse/destroy/delay) and per-connection close records.
 * - Fake warp-cli whose behavior (status text, delay, per-command failures,
 *   hang) is driven by control files the test rewrites between phases,
 *   plus a hop counter read from its invocation log.
 * - Fake Tor control port recording SIGNAL NEWNYM commands (wired into env
 *   by applySandboxEnv when rotation mode is tor).
 * - Generic `waitFor` polling primitive; `waitForRequest`,
 *   `waitForWarpHops`, and `flipEgressOnNextHop` are built on it.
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
}

export interface RouteContext {
  request: UpstreamRequestRecord
  /** Hit number for the matched route marker, starting at 1. */
  hit: number
  /** Default hold gate (armHold/releaseHold). */
  gate: Promise<void>
  /** Named hold gate: await only this route's gate. */
  gateFor: (name: string) => Promise<void>
  releaseGate: (name?: string) => void
  respondJson: (status: number, value: unknown, headers?: Record<string, string>) => void
  respondText: (status: number, text: string, headers?: Record<string, string>) => void
  /** Chunked streaming response: write() each chunk, then end(). */
  stream: (
    status: number,
    headers?: Record<string, string>,
  ) => { write: (chunk: string) => void; end: () => void }
}

export type UpstreamHandler = (ctx: RouteContext) => void | Promise<void>

export interface SequenceStep {
  status?: number
  json?: unknown
  text?: string
  delayMs?: number
  /** Named gate to await before responding. */
  hold?: string
}

export type SocksMode = 'ok' | 'refuse' | 'destroy' | 'delay'
export type TraceMode = 'ok' | 'error' | 'hang'

export interface SocksConnectionRecord {
  host: string
  port: number
  closed: boolean
}

export interface WarpFailureControl {
  /** Substrings of the joined warp-cli args that should fail. */
  failCommands?: string[]
  exitCode?: number
  hangMs?: number
}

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
  /**
   * Register a sequential response script for `marker`: hit N gets step N
   * (the last step repeats). Replaces hand-rolled hit-count state machines.
   */
  sequence(marker: string, steps: SequenceStep[]): void
  /** Number of logged requests whose body text contains `marker`. */
  hits(marker: string): number
  requests(): UpstreamRequestRecord[]
  requestsWith(marker: string): UpstreamRequestRecord[]
  lastRequest(marker: string): UpstreamRequestRecord | undefined
  clearRequests(): void
  /** Resolve once a request containing `marker` is logged. */
  waitForRequest(marker: string, timeoutMs?: number): Promise<UpstreamRequestRecord>
  /** Poll until `predicate` holds (generic primitive for scenario waits). */
  waitFor(predicate: () => boolean, opts?: { timeoutMs?: number; label?: string }): Promise<void>
  /** Default hold/release gate (reset per `armHold`). */
  armHold(): void
  releaseHold(): void
  /** Named hold gate promise (created on first use). */
  gate(name: string): Promise<void>
  releaseGate(name: string): void
  // Trace identity (egress address as Cloudflare reports it)
  /** Set the egress identity every probe currently observes. */
  setEgress(identity: TraceIdentity): void
  /** Queue one-shot identities consumed before falling back to current. */
  pushTraceIdentity(identity: TraceIdentity): void
  traceQueueLength(): number
  traceProbeCount(): number
  setTraceDelayMs(ms: number): void
  setTraceMode(mode: TraceMode): void
  // SOCKS / warp / tor observability + failure modes
  socksConnections(): SocksConnectionRecord[]
  setSocksMode(mode: SocksMode): void
  setSocksDelayMs(ms: number): void
  warpHopCount(): number
  warpLog(): string
  /** Rewrite the fake warp-cli status line (read per invocation). */
  setWarpStatusText(text: string): void
  /** Artificial per-command delay for the fake warp-cli, in ms. */
  setWarpDelayMs(ms: number): void
  /** Per-command warp-cli failures: matching args exit non-zero / hang. */
  setWarpFailure(control: WarpFailureControl): void
  torControlCommands(): string
  /**
   * Run `onHop` the first time the fake warp-cli records a hop after this
   * call. Models "the tunnel flipped when the hop landed" without coupling
   * the scenario to probe counts.
   */
  flipEgressOnNextHop(onHop: () => void): void
  /** Resolve once `warpHopCount()` reaches `n`. */
  waitForWarpHops(n: number, timeoutMs?: number): Promise<void>
  /**
   * Plain env object for spawning a child vapecode session pointed at this
   * sandbox (multi-process scenarios). Inherits process.env, then applies
   * the sandbox overrides.
   */
  childEnv(extra?: Record<string, string>): Record<string, string>
  close(): Promise<void>
}

const DEFAULT_TRACE_IDENTITY: TraceIdentity = { ip: '2a09:bac5:1111:2222::1', warp: 'on', colo: 'SJC' }
const DEFAULT_WAIT_TIMEOUT_MS = 10_000

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function createOpenHopSandbox(): Promise<Sandbox> {
  const dir = mkdtempSync(join(tmpdir(), 'vapecode-openhop-sandbox-'))
  const stateDir = join(dir, 'openhop-state')
  mkdirSync(stateDir, { recursive: true })

  // --- fake warp-cli ------------------------------------------------------
  // Behavior is re-read from control files on every invocation so a test can
  // flip status/delay/failures between phases without restarting anything.
  const warpLogPath = join(dir, 'warp.log')
  const warpStatusPath = join(dir, 'warp-status.txt')
  const warpDelayPath = join(dir, 'warp-delay-ms.txt')
  const warpFailPath = join(dir, 'warp-fail.json')
  writeFileSync(warpStatusPath, '{"status":"Connected"}')
  writeFileSync(warpDelayPath, '0')
  writeFileSync(warpFailPath, '{}')
  const warpScript = [
    `const fs = require('fs')`,
    `const log = ${JSON.stringify(warpLogPath)}`,
    `const statusFile = ${JSON.stringify(warpStatusPath)}`,
    `const delayFile = ${JSON.stringify(warpDelayPath)}`,
    `const failFile = ${JSON.stringify(warpFailPath)}`,
    `const args = process.argv.slice(2).filter(a => a !== '--accept-tos')`,
    `fs.appendFileSync(log, args.join(' ') + '\\n')`,
    `let fail = {}`,
    `try { fail = JSON.parse(fs.readFileSync(failFile, 'utf8')) } catch {}`,
    `const joined = args.join(' ')`,
    `const isFail = (fail.failCommands || []).some(c => joined.includes(c))`,
    `const delay = parseInt(fs.existsSync(delayFile) ? fs.readFileSync(delayFile, 'utf8') : '0', 10) || 0`,
    `const emit = () => {`,
    `  if (isFail) { console.error('simulated warp failure: ' + joined); process.exit(fail.exitCode ?? 1) }`,
    `  if (args.includes('status') || args[0] === 'status') {`,
    `    try { console.log(fs.readFileSync(statusFile, 'utf8').trim()) } catch { console.log('{"status":"Connected"}') }`,
    `  } else if (args[0] === 'settings') {`,
    `    console.log('{}')`,
    `  } else {`,
    `    console.log('Success')`,
    `  }`,
    `  process.exit(0)`,
    `}`,
    `const wait = isFail ? (fail.hangMs ?? 0) : delay`,
    `if (wait > 0) setTimeout(emit, wait); else emit()`,
    ``,
  ].join('\n')
  const warpScriptPath = join(dir, 'fake-warp.cjs')
  writeFileSync(warpScriptPath, warpScript)
  const warpCliPath = join(dir, process.platform === 'win32' ? 'fake-warp.cmd' : 'fake-warp.sh')
  if (process.platform === 'win32') {
    writeFileSync(warpCliPath, `@echo off\r\n"${process.execPath}" "${warpScriptPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`)
  } else {
    writeFileSync(warpCliPath, `#!/bin/sh\nexec "${process.execPath}" "${warpScriptPath}" "$@"\n`, { mode: 0o755 })
  }

  // --- trace endpoint -------------------------------------------------------
  let traceIdentity: TraceIdentity = { ...DEFAULT_TRACE_IDENTITY }
  const traceQueue: TraceIdentity[] = []
  let traceDelayMs = 0
  let traceMode: TraceMode = 'ok'
  let traceProbes = 0
  const traceServer = createHttpServer((_req, res) => {
    traceProbes += 1
    if (traceMode === 'error') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('trace unavailable')
      return
    }
    if (traceMode === 'hang') return // never answered; close() destroys it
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
  const requestLog: UpstreamRequestRecord[] = []
  let holdGate: Promise<void> = Promise.resolve()
  let releaseCurrentHold: () => void = () => {}
  const namedGates = new Map<string, { promise: Promise<void>; release: () => void }>()
  const gateFor = (name: string): Promise<void> => {
    let entry = namedGates.get(name)
    if (!entry) {
      let release: () => void = () => {}
      const promise = new Promise<void>(resolve => {
        release = resolve
      })
      entry = { promise, release }
      namedGates.set(name, entry)
    }
    return entry.promise
  }
  const releaseNamedGate = (name: string) => {
    namedGates.get(name)?.release()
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
    const respond = (status: number, payload: string, contentType: string, headers?: Record<string, string>) => {
      if (res.writableEnded) return
      res.writeHead(status, { 'content-type': contentType, ...(headers ?? {}) })
      res.end(payload)
    }
    // First matching route (insertion order) wins; unmatched gets { ok: true }.
    let matchedMarker: string | undefined
    let handler: UpstreamHandler | undefined
    for (const [marker, routeHandler] of Object.entries(routes)) {
      if (bodyText.includes(marker)) {
        matchedMarker = marker
        handler = routeHandler
        break
      }
    }
    const hit = matchedMarker
      ? requestLog.filter(entry => entry.bodyText.includes(matchedMarker as string)).length
      : 0
    const ctx: RouteContext = {
      request: record,
      hit,
      gate: holdGate,
      gateFor,
      releaseGate: (name?: string) => (name ? releaseNamedGate(name) : releaseCurrentHold()),
      respondJson: (status, value, headers) =>
        respond(status, JSON.stringify(value), 'application/json', headers),
      respondText: (status, text, headers) => respond(status, text, 'text/plain', headers),
      stream: (status, headers) => {
        if (!res.headersSent) {
          res.writeHead(status, { 'content-type': 'text/plain', ...(headers ?? {}) })
        }
        return {
          write: (chunk: string) => {
            if (!res.writableEnded) res.write(chunk)
          },
          end: () => {
            if (!res.writableEnded) res.end()
          },
        }
      },
    }
    try {
      if (handler) await handler(ctx)
      else ctx.respondJson(200, { ok: true })
    } catch {
      respond(500, JSON.stringify({ error: 'sandbox handler error' }), 'application/json')
      return
    }
    if (!res.writableEnded) respond(200, JSON.stringify({ ok: true }), 'application/json')
  })

  // --- SOCKS5 passthrough -----------------------------------------------------
  let socksMode: SocksMode = 'ok'
  let socksDelayMs = 0
  const socksConnectionsLog: SocksConnectionRecord[] = []
  const socksClientSockets = new Set<net.Socket>()
  const socksServer = net.createServer(socket => {
    socksClientSockets.add(socket)
    socket.once('close', () => socksClientSockets.delete(socket))
    if (socksMode === 'destroy') {
      socket.destroy()
      return
    }
    let buffer = Buffer.alloc(0)
    let stage: 'greeting' | 'request' | 'tunnel' = 'greeting'
    const record: SocksConnectionRecord = { host: '', port: 0, closed: false }
    socket.once('close', () => {
      record.closed = true
    })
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
        const offered = Array.from(buffer.subarray(2, 2 + methods))
        if (!offered.includes(0x00)) return socket.destroy()
        if (socksMode === 'refuse') return socket.destroy()
        const replyGreeting = () => socket.write(Buffer.from([0x05, 0x00]))
        if (socksMode === 'delay' && socksDelayMs > 0) setTimeout(replyGreeting, socksDelayMs)
        else replyGreeting()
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
        record.host = host
        record.port = port
        socksConnectionsLog.push(record)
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
  const torControlServer = net.createServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      while (buffer.includes('\n')) {
        const newlineAt = buffer.indexOf('\n')
        const line = buffer.slice(0, newlineAt).replace(/\r$/, '')
        buffer = buffer.slice(newlineAt + 1)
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
  const portOf = (server: { address(): unknown }) => (server.address() as { port: number }).port
  const upstreamPort = portOf(upstreamServer)
  const socksPort = portOf(socksServer)
  const tracePort = portOf(traceServer)
  const torControlPort = portOf(torControlServer)

  const waitFor = async (
    predicate: () => boolean,
    opts?: { timeoutMs?: number; label?: string },
  ): Promise<void> => {
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (predicate()) return
      if (Date.now() >= deadline) {
        throw new Error(`sandbox: timed out after ${timeoutMs}ms waiting for ${opts?.label ?? 'condition'}`)
      }
      await sleepMs(10)
    }
  }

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
    sequence(marker, steps) {
      routes[marker] = async ctx => {
        const step = steps[Math.min(Math.max(ctx.hit - 1, 0), steps.length - 1)] ?? {}
        if (step.hold) await ctx.gateFor(step.hold)
        if (step.delayMs) await sleepMs(step.delayMs)
        if (step.text !== undefined) ctx.respondText(step.status ?? 200, step.text)
        else ctx.respondJson(step.status ?? 200, step.json ?? { ok: true })
      }
    },
    hits(marker) {
      return requestLog.filter(entry => entry.bodyText.includes(marker)).length
    },
    requests() {
      return [...requestLog]
    },
    requestsWith(marker) {
      return requestLog.filter(entry => entry.bodyText.includes(marker))
    },
    lastRequest(marker) {
      const matches = requestLog.filter(entry => entry.bodyText.includes(marker))
      return matches[matches.length - 1]
    },
    clearRequests() {
      requestLog.length = 0
      socksConnectionsLog.length = 0
      torCommands = ''
    },
    async waitForRequest(marker, timeoutMs) {
      await waitFor(() => requestLog.some(entry => entry.bodyText.includes(marker)), {
        timeoutMs,
        label: `upstream request containing ${JSON.stringify(marker)}`,
      })
      return requestLog.find(entry => entry.bodyText.includes(marker)) as UpstreamRequestRecord
    },
    waitFor,
    armHold() {
      holdGate = new Promise<void>(resolve => {
        releaseCurrentHold = resolve
      })
    },
    releaseHold() {
      // Release-all semantics: the default gate and every named gate.
      releaseCurrentHold()
      for (const name of namedGates.keys()) releaseNamedGate(name)
    },
    gate: gateFor,
    releaseGate: releaseNamedGate,
    setEgress(identity) {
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
    setTraceMode(mode) {
      traceMode = mode
    },
    socksConnections() {
      return socksConnectionsLog.map(entry => ({ ...entry }))
    },
    setSocksMode(mode) {
      socksMode = mode
    },
    setSocksDelayMs(ms) {
      socksDelayMs = ms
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
    setWarpFailure(control) {
      writeFileSync(warpFailPath, JSON.stringify(control))
    },
    torControlCommands() {
      return torCommands
    },
    flipEgressOnNextHop(onHop) {
      const base = sandbox.warpHopCount()
      void sandbox
        .waitForWarpHops(base + 1)
        .then(onHop)
        .catch(() => undefined)
    },
    async waitForWarpHops(n, timeoutMs) {
      await waitFor(() => sandbox.warpHopCount() >= n, {
        timeoutMs,
        label: `warp hop count >= ${n}`,
      })
    },
    childEnv(extra) {
      return {
        ...process.env,
        OPENCODE_DATA_DIR: join(dir, 'data'),
        OPENCODE_CONFIG_DIR: join(dir, 'config'),
        OPENCODE_BASE_URL: `http://127.0.0.1:${upstreamPort}/inference`,
        OPENCODE_MODEL: 'opencode/deepseek-v4.1-flash-free',
        VAPECODE_MODELS_PATH: resolve(dirname(fileURLToPath(import.meta.url)), '../../fixtures/models-catalog.json'),
        VAPECODE_OPENHOP_STATE_DIR: stateDir,
        VAPECODE_OPENHOP_SOCKS: `127.0.0.1:${socksPort}`,
        VAPECODE_OPENHOP_TRACE_URL: `http://127.0.0.1:${tracePort}/cdn-cgi/trace`,
        VAPECODE_WARP_CLI: warpCliPath,
        VAPECODE_OPENHOP_ALLOW_PRIVATE: '1',
        ...(extra ?? {}),
      }
    },
    async close() {
      for (const socket of socksClientSockets) socket.destroy()
      socksClientSockets.clear()
      const destroyAll = (server: { closeAllConnections?: () => void }) => {
        try {
          server.closeAllConnections?.()
        } catch {
          // Older runtime without closeAllConnections: server.close settles
          // once idle sockets drain.
        }
      }
      destroyAll(upstreamServer)
      destroyAll(traceServer)
      destroyAll(socksServer)
      destroyAll(torControlServer)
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

/** Snapshot the given env keys; the returned function restores them. */
export function saveEnv(keys: string[]): () => void {
  const saved = new Map<string, string | undefined>()
  for (const key of keys) saved.set(key, process.env[key])
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export interface SandboxEnvOptions {
  /** Broker on (default off, mirroring the legacy suite's determinism). */
  broker?: boolean
  pool?: boolean
  predictive?: boolean
  /** Turbo mode (default off; tests pin it explicitly). */
  turbo?: boolean
  maxRotations?: number
  rotation?: 'warp' | 'tor' | 'none'
  probe?: boolean
  /** Point VAPECODE_OPENHOP_TOR_CONTROL at the sandbox Tor fake. */
  torControl?: boolean
  /** Escape hatch applied last: arbitrary env overrides (undefined deletes). */
  env?: Record<string, string | undefined>
}

const SANDBOX_ENV_KEYS = [
  'OPENCODE_DATA_DIR',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_BASE_URL',
  'OPENCODE_MODEL',
  'VAPECODE_MODELS_PATH',
  'VAPECODE_OPENHOP_STATE_DIR',
  'VAPECODE_OPENHOP_SOCKS',
  'VAPECODE_OPENHOP_WARP_SOCKS',
  'VAPECODE_OPENHOP_PORT',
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
  'VAPECODE_OPENHOP_PROXY_WAIT_MS',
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

/**
 * Point the process env at this sandbox and return a restore function.
 * Broker/pool/predictive default OFF (opt-in per scenario), mirroring the
 * legacy suite: background refill/predictive rotation would otherwise make
 * hop-count assertions nondeterministic.
 */
export function applySandboxEnv(sandbox: Sandbox, opts: SandboxEnvOptions = {}): () => void {
  const restore = saveEnv(SANDBOX_ENV_KEYS)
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
  set('VAPECODE_OPENHOP_BROKER', opts.broker ? undefined : '0')
  set('VAPECODE_OPENHOP_POOL', opts.pool ? undefined : '0')
  set('VAPECODE_OPENHOP_PREDICTIVE', opts.predictive ? undefined : '0')
  set('VAPECODE_OPENHOP_PACING', '0')
  set('VAPECODE_OPENHOP_TURBO', opts.turbo ? '1' : '0')
  set('VAPECODE_OPENHOP_MAX_ROTATIONS', String(opts.maxRotations ?? 3))
  set('VAPECODE_OPENHOP_ROTATION', opts.rotation ?? 'warp')
  set('VAPECODE_OPENHOP_PROBE', opts.probe === false ? '0' : undefined)
  set('VAPECODE_OPENHOP_TOR_WAIT_MS', '0')
  if (opts.torControl || opts.rotation === 'tor') {
    set('VAPECODE_OPENHOP_TOR_CONTROL', sandbox.torControlAddress)
  } else {
    delete process.env.VAPECODE_OPENHOP_TOR_CONTROL
  }
  delete process.env.OPENCODE_API_KEY
  delete process.env.VAPECODE_OPENCODE_FREE_AUTH
  delete process.env.VAPECODE_OPENHOP_DISABLE
  for (const key of ['http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY']) {
    delete process.env[key]
  }
  if (opts.env) {
    for (const [key, value] of Object.entries(opts.env)) set(key, value)
  }
  return restore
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
