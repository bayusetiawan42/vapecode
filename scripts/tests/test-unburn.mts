// Daily unburn behavior for the shared burned ledger and mined pool.
// The ledger timestamps are fabricated around the code's 00:05 UTC reset so
// the test is deterministic at any wall-clock time. Pool revival uses a
// local SOCKS5 stub whose trace answer names the expired block, proving the
// endpoint is readmitted only after live verification.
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

const RESET_OFFSET_MS = 5 * 60_000
const DAY_MS = 86_400_000
// A fixed instant after a reset: anything burned before this day's 00:05 UTC
// boundary is expired at `now`; anything burned at `now` is still active.
const now = Date.UTC(2026, 11, 27, 4, 0, 0)
const todayReset = Date.UTC(2026, 11, 27, 0, 5, 0)
assert.equal(todayReset, Date.UTC(2026, 11, 27, 0, 0, 0) + RESET_OFFSET_MS)
const expiredBlock = '2a09:bac5:d560:015f::'
const activeBlock = '2a09:bac5:d561:101e::'
const burnedPath = join(stateDir, 'openhop-burned.json')
writeFileSync(
  burnedPath,
  JSON.stringify({
    [expiredBlock]: now - DAY_MS,
    [activeBlock]: now,
  }),
)

const identity = await import('../../src/services/openhop/identity.ts')
const pool = await import('../../src/services/openhop/pool.ts')
const broker = await import('../../src/services/openhop/broker.ts')

try {
  // The time predicate already treats yesterday's burn as fresh quota.
  assert.equal(identity.isBurnedBlock(expiredBlock, now), false)
  assert.equal(identity.isBurnedBlock(activeBlock, now), true)
  assert.equal(identity.burnedBlockCount(now), 1)

  // The sweep is the durable half: expired entries leave the shared file,
  // active entries remain, and no rewrite resurrects the expired block.
  const swept = identity.sweepExpiredBurnedBlocks(now)
  assert.deepEqual(swept, [expiredBlock])
  const persisted = JSON.parse(readFileSync(burnedPath, 'utf8'))
  assert.equal(persisted[expiredBlock], undefined)
  assert.equal(persisted[activeBlock], now)
  assert.deepEqual(identity.sweepExpiredBurnedBlocks(now), [])

  // A peer-style merge of the old snapshot must not sneak the expired block
  // back as an active burn; the broker ledger response filters it as well.
  identity.mergeBurnedBlocks({ [expiredBlock]: now - DAY_MS })
  assert.equal(identity.isBurnedBlock(expiredBlock, now), false)
  const client = await broker.getBrokerClient()
  const brokerLedger = await client.getLedger()
  assert.equal(brokerLedger[expiredBlock], undefined)
  assert.equal(brokerLedger[activeBlock], now)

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
    await pool.savePool([
      {
        endpoint,
        block: expiredBlock,
        address: '2a09:bac5:d560:015f::1',
        verifiedAt: now - DAY_MS,
        burnedAt: now - DAY_MS,
        healthy: true,
        failCount: 2,
      },
      {
        endpoint: '127.0.0.1:9',
        block: activeBlock,
        address: '2a09:bac5:d561:101e::1',
        verifiedAt: now - DAY_MS,
        burnedAt: now,
        healthy: true,
        failCount: 0,
      },
    ])
    // Before revival, the expired entry is already not counted burned by
    // time, but its stored marker remains until maintenance runs.
    assert.equal(pool.poolSummary().burned, 1)
    const revival = await pool.reviveExpiredPoolBurns(now)
    assert.deepEqual(revival.revived, [expiredBlock])
    assert.deepEqual(revival.cleared, [expiredBlock])
    assert.equal(revival.probed, 1)
    const entries = await pool.loadPool()
    const revived = entries.find(entry => entry.block === expiredBlock)
    assert(revived)
    assert.equal(revived.burnedAt, undefined)
    assert.equal(revived.healthy, true)
    assert.equal(revived.failCount, 0)
    assert.equal(revived.address, '2a09:bac5:d560:015f::593:34')
    const stillBurned = entries.find(entry => entry.block === activeBlock)
    assert(stillBurned)
    assert.equal(stillBurned.burnedAt, now)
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
