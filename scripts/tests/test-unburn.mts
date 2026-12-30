// Daily unburn behavior for the shared burned ledger and mined pool.
// Legacy numeric timestamps are fabricated around the local 01:05 UTC
// fallback so the test is deterministic at any wall-clock time. Provider
// records carry an explicit resetAt and must win over that fallback: a
// block whose provider reset is still in the future stays burned even
// after the local boundary. Pool revival uses a local SOCKS5 stub whose
// trace answer names the expired block, proving the endpoint is
// readmitted only after live verification.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-unburn-'))
const stateDir = join(tempRoot, 'state')
mkdirSync(stateDir, { recursive: true })
process.env.VAPECODE_OPENHOP_STATE_DIR = stateDir
delete process.env.VAPECODE_OPENHOP_DISABLE

const RESET_OFFSET_MS = 3900_000
const DAY_MS = 86_400_000
// A fixed instant after a reset: anything burned before this day's 01:05 UTC
// boundary is expired at `now`; anything burned at `now` is still active.
// Broker prune uses the wall clock (Date.now()), so `now` must be a time
// the broker also considers "today": anchor the fixture to today's 04:00
// UTC instead of a fixed calendar date. Dates in 2026-12 fall before the
// broker's real clock and every fixture entry would prune as expired.
const todayUtc = new Date()
const now = Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth(), todayUtc.getUTCDate(), 4, 0, 0)
const todayReset = Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth(), todayUtc.getUTCDate(), 1, 5, 0)
assert.equal(todayReset, Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth(), todayUtc.getUTCDate(), 0, 0, 0) + RESET_OFFSET_MS)
const expiredBlock = '2a09:bac5:d560:015f::'
const activeBlock = '2a09:bac5:d561:101e::'
const providerFutureBlock = '2a09:bac5:d567:1028::'
const providerFutureResetAt = now + 3_600_000
const burnedPath = join(stateDir, 'openhop-burned.json')
writeFileSync(
  burnedPath,
  JSON.stringify({
    [expiredBlock]: now - DAY_MS,
    [activeBlock]: now,
    [providerFutureBlock]: { at: now - DAY_MS, resetAt: providerFutureResetAt },
  }),
)

const identity = await import('../../src/services/openhop/identity.ts')
const pool = await import('../../src/services/openhop/pool.ts')
const broker = await import('../../src/services/openhop/broker.ts')

try {
  // Provider reset extraction mirrors the OpenCode shapes: free-limit
  // responses carry Retry-After; budget responses carry metadata.resetsAt
  // (also inside Google ErrorInfo details).
  // A short, real Retry-After is honoured as the burn expiry…
  assert.equal(
    identity.providerResetAtFromResponse({
      burnedAt: now,
      headers: { 'retry-after': '900' },
      body: { error: { type: 'FreeUsageLimitError' } },
    }),
    now + 900_000,
  )
  // …but upstream's fabricated 60–75 min wait is not trusted (the
  // reference discards it too): provider extraction falls back to the
  // daily boundary instead of un-burning the block after ~an hour.
  assert.equal(
    identity.providerResetAtFromResponse({
      burnedAt: now,
      headers: { 'retry-after': '3600' },
      body: { error: { type: 'FreeUsageLimitError' } },
    }),
    undefined,
  )
  assert.equal(
    identity.providerResetAtFromResponse({
      burnedAt: now,
      body: {
        error: { type: 'BudgetLimitError' },
        metadata: { coverage: 'all', resetsAt: '2026-11-01T00:00:00.000Z' },
      },
    }),
    Date.parse('2026-11-01T00:00:00.000Z'),
  )
  assert.equal(
    identity.providerResetAtFromResponse({
      burnedAt: now,
      body: {
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'BudgetLimitError',
              metadata: { coverage: 'all', resetsAt: '2026-11-01T00:00:00.000Z' },
            },
          ],
        },
      },
    }),
    Date.parse('2026-11-01T00:00:00.000Z'),
  )
  assert.equal(
    identity.providerResetAtFromResponse({
      burnedAt: now,
      headers: new Headers({ 'retry-after': new Date(now + 7_200_000).toUTCString() }),
    }),
    now + 7_200_000,
  )

  // The time predicate already treats yesterday's legacy burn as fresh, but
  // the provider-reset entry stays burned until its own reset instant.
  assert.equal(identity.isBurnedBlock(expiredBlock, now), false)
  assert.equal(identity.isBurnedBlock(activeBlock, now), true)
  assert.equal(identity.isBurnedBlock(providerFutureBlock, now), true)
  assert.equal(identity.burnedBlockCount(now), 2)

  // The sweep is the durable half: expired entries leave the shared file,
  // active and provider-future entries remain with their reset intact.
  const swept = identity.sweepExpiredBurnedBlocks(now)
  assert.deepEqual(swept, [expiredBlock])
  const persisted = JSON.parse(readFileSync(burnedPath, 'utf8'))
  assert.equal(persisted[expiredBlock], undefined)
  assert.equal(persisted[activeBlock], now)
  assert.deepEqual(persisted[providerFutureBlock], {
    at: now - DAY_MS,
    resetAt: providerFutureResetAt,
  })
  assert.deepEqual(identity.sweepExpiredBurnedBlocks(now), [])

  // Once the provider instant passes, that same entry unburns and sweeps.
  // (The active block's own daily expiry is the NEXT 01:05 boundary, still
  // ahead of providerFutureResetAt = now+1h, so it stays put.)
  assert.equal(identity.isBurnedBlock(providerFutureBlock, providerFutureResetAt), false)
  assert.deepEqual(identity.sweepExpiredBurnedBlocks(providerFutureResetAt), [
    providerFutureBlock,
  ])
  assert.equal(JSON.parse(readFileSync(burnedPath, 'utf8'))[providerFutureBlock], undefined)
  assert.equal(JSON.parse(readFileSync(burnedPath, 'utf8'))[activeBlock], now)

  // A peer-style merge of the old snapshot must not sneak the expired block
  // back as an active burn; the broker ledger response filters it as well.
  identity.mergeBurnedBlocks({ [expiredBlock]: now - DAY_MS })
  assert.equal(identity.isBurnedBlock(expiredBlock, now), false)
  const client = await broker.getBrokerClient()
  const brokerLedger = await client.getLedger()
  assert.equal(brokerLedger[expiredBlock], undefined)
  assert.equal(brokerLedger[activeBlock], now)
  assert.equal(brokerLedger[providerFutureBlock], undefined)

  // Pool revival: an expired burnedAt is cleared, but the endpoint is only
  // marked healthy after a live trace proves it is still on that block.
  const traceBody =
    'fl=1\nip=2a09:bac5:d560:015f::593:34\nwarp=on\ncolo=SJC\n'
  const traceServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    res.end(traceBody)
  })
  await new Promise<void>((resolve, reject) => {
    traceServer.once('error', reject)
    traceServer.listen(0, '127.0.0.1', resolve)
  })
  const traceAddress = traceServer.address()
  assert(traceAddress && typeof traceAddress === 'object')
  const tracePort = traceAddress.port
  const targetAddress = Buffer.from([127, 0, 0, 1])
  const targetPort = Buffer.from([(tracePort >> 8) & 0xff, tracePort & 0xff])
  process.env.VAPECODE_OPENHOP_TRACE_URL = `http://127.0.0.1:${tracePort}/cdn-cgi/trace`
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
        const leftover = buffer.subarray(offset + 2)
        buffer = Buffer.alloc(0)
        stage = 'tunnel'
        socket.removeAllListeners('data')
        upstream = createConnection(tracePort, '127.0.0.1', () => {
          socket.write(Buffer.concat([
            Buffer.from([0x05, 0x00, 0x00, 0x01]),
            targetAddress,
            targetPort,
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
  const address = socksServer.address()
  assert(address && typeof address === 'object')
  const endpoint = `127.0.0.1:${address.port}`
  try {
    // Pool revival probes with real deadlines, so its timestamps use the
    // real clock: burned yesterday, reset already in the past. The ledger
    // above uses the fabricated instant; mixing the two would put the
    // revival deadline in the past before the first probe.
    const realNow = Date.now()
    const realResetAt = realNow - 60_000
    await pool.savePool([
      {
        endpoint,
        block: expiredBlock,
        address: '2a09:bac5:d560:015f::1',
        verifiedAt: realNow - DAY_MS,
        burnedAt: realNow - DAY_MS,
        burnedResetAt: realResetAt,
        healthy: true,
        failCount: 2,
      },
      {
        endpoint: '127.0.0.1:9',
        block: activeBlock,
        address: '2a09:bac5:d561:101e::1',
        verifiedAt: realNow - DAY_MS,
        burnedAt: realNow,
        healthy: true,
        failCount: 0,
      },
    ])
    // Before revival, the expired entry is already not counted burned by
    // time, but its stored marker remains until maintenance runs.
    assert.equal(pool.poolSummary().burned, 1)
    const revival = await pool.reviveExpiredPoolBurns(realNow)
    assert.deepEqual(revival.revived, [expiredBlock])
    assert.deepEqual(revival.cleared, [expiredBlock])
    assert.equal(revival.probed, 1)
    const entries = await pool.loadPool()
    const revived = entries.find(entry => entry.block === expiredBlock)
    assert(revived)
    assert.equal(revived.burnedAt, undefined)
    assert.equal(revived.burnedResetAt, undefined)
    assert.equal(revived.healthy, true)
    assert.equal(revived.failCount, 0)
    assert.equal(revived.address, '2a09:bac5:d560:015f::593:34')
    const stillBurned = entries.find(entry => entry.block === activeBlock)
    assert(stillBurned)
    assert.equal(stillBurned.burnedAt, realNow)
    assert.equal(pool.poolSummary().burned, 1)
  } finally {
    traceServer.close()
    socksServer.close()
    delete process.env.VAPECODE_OPENHOP_TRACE_URL
  }

  assert(existsSync(burnedPath))
  console.log('PASS daily unburn sweep, broker filtering, and verified pool revival')
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
