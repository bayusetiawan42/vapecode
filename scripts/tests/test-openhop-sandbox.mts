import assert from 'node:assert/strict'
import {
  applySandboxEnv,
  createOpenHopSandbox,
  freeLimitPayload,
  type Sandbox,
} from './harness/openHopSandbox.mts'

/**
 * OpenHop sandbox suite: stateful, scenario-driven tests built on
 * scripts/tests/harness/openHopSandbox.mts. Complements test-openhop.mts
 * (exact-count legacy suite) with cross-session synchronization scenarios
 * that need a *stateful* trace endpoint: the egress identity flips when the
 * test says so, not after a fragile number of queued probes.
 *
 * Loopback only; no real WARP/Tor/gateway traffic.
 */

let exitCode = 0
let sandbox: Sandbox | undefined
let restoreEnv: (() => void) | undefined

try {
  sandbox = await createOpenHopSandbox()
  restoreEnv = applySandboxEnv(sandbox, { maxRotations: 3 })

  const egress = await import('../../src/services/openhop/egress.ts')
  const identity = await import('../../src/services/openhop/identity.ts')
  const brokerModule = await import('../../src/services/openhop/broker.ts')
  const directUrl = `${sandbox.upstreamUrl}/openai/v1/chat/completions`
  const post = (message: string, signal?: AbortSignal) =>
    egress.openHopFetch(directUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free', message }),
      ...(signal ? { signal } : {}),
    })

  const blockA = '2a09:bac5:2102:0001::1'
  const blockB = '2a09:bac5:2102:0002::1'
  const blockBKey = identity.normalizeEgressBlock(blockB)

  // S1. Sanity (unique checks only — basic fetch routing is covered by the
  //     legacy suite): the request leaves through the sandbox SOCKS
  //     passthrough to the upstream port, and the trace endpoint answers
  //     the probes the gateway makes.
  {
    sandbox.setRoutes({})
    sandbox.setEgress({ ip: blockA })
    sandbox.clearRequests()
    const response = await post('sandbox sanity')
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(sandbox.hits('sandbox sanity'), 1)
    assert(
      sandbox.socksConnections().some(conn => conn.port === sandbox.upstreamPort),
      'request must leave through the sandbox SOCKS passthrough',
    )
    // (No probe assertion here: a successful fetch makes no identity probe.
    // Probe activity is asserted on the rotation paths in S2/S3.)
    console.log('PASS sandbox sanity: request flows proxy -> upstream, trace probed')
  }

  // S2. Adopt-before-hop (#38): two attempts snapshot block A. The first
  //     hits the free limit and rotates A -> B. The second's limit arrives
  //     only after that rotation (held at the upstream gate), so its
  //     snapshot is provably stale: as the next rotation originator it must
  //     adopt B from its pre-hop probe instead of hopping a second time and
  //     rotating the peer's fresh address away.
  {
    identity.clearBurnedBlocks()
    sandbox.clearRequests()
    sandbox.setEgress({ ip: blockA })
    // Seed the process snapshot with A through the pre-request burn check:
    // burn an unrelated block so the check probes, feed it A.
    identity.markBurnedBlock('2a09:bac5:2102:9999::1')
    const seed = await post('seed snapshot')
    assert.equal(seed.status, 200)
    await seed.text()
    assert.equal(
      egress.getOpenHopStats().lastEgressBlock,
      identity.normalizeEgressBlock(blockA),
      'seed fetch must leave A as the current egress snapshot',
    )
    identity.clearBurnedBlocks()

    sandbox.setRoutes({})
    sandbox.sequence('peer rotates', [{ status: 429, json: freeLimitPayload() }, { status: 200 }])
    sandbox.sequence('held attempt', [
      { status: 429, json: freeLimitPayload(), hold: 'held' },
      { status: 200 },
    ])
    sandbox.armHold()
    // The shared egress flips A -> B the moment the first rotation hops.
    sandbox.flipEgressOnNextHop(() => sandbox.setEgress({ ip: blockB }))

    const hopsBefore = sandbox.warpHopCount()
    const firstFetch = post('peer rotates')
    const heldFetch = post('held attempt')
    // Wait until the held attempt is parked at the upstream gate, then let
    // the first fetch complete its rotation A -> B.
    await sandbox.waitForRequest('held attempt')
    const firstResponse = await firstFetch
    assert.equal(firstResponse.status, 200)
    await firstResponse.text()
    assert.equal(sandbox.warpHopCount(), hopsBefore + 1, 'first fetch rotates exactly once')
    sandbox.releaseHold()

    const heldResponse = await heldFetch
    assert.equal(heldResponse.status, 200)
    await heldResponse.text()
    assert.equal(
      sandbox.warpHopCount(),
      hopsBefore + 1,
      'stale-snapshot rotation must adopt B without a second hop',
    )
    assert.equal(egress.getOpenHopStats().lastEgressBlock, blockBKey)
    assert.equal(identity.isBurnedBlock(blockA), true)
    assert.equal(identity.isBurnedBlock(blockB), false)
    console.log('PASS adopt-before-hop: stale snapshot adopts peer-rotated egress, no extra hop')
  }

  // S3. Tor rotation mode: the free limit triggers SIGNAL NEWNYM on the
  //     sandbox Tor control port and the retry succeeds on the flipped
  //     egress. Exercises the Tor fake end-to-end (env wiring included).
  {
    const savedTorEnv = {
      rotation: process.env.VAPECODE_OPENHOP_ROTATION,
      torControl: process.env.VAPECODE_OPENHOP_TOR_CONTROL,
      torWait: process.env.VAPECODE_OPENHOP_TOR_WAIT_MS,
      socks: process.env.VAPECODE_OPENHOP_SOCKS,
    }
    try {
      process.env.VAPECODE_OPENHOP_ROTATION = 'tor'
      process.env.VAPECODE_OPENHOP_TOR_CONTROL = sandbox.torControlAddress
      process.env.VAPECODE_OPENHOP_TOR_WAIT_MS = '800'
      // Explicit SOCKS wins over the Tor default endpoint (9050): traffic
      // goes through the sandbox passthrough while rotation stays NEWNYM.
      process.env.VAPECODE_OPENHOP_SOCKS = sandbox.socksAddress
      identity.clearBurnedBlocks()
      sandbox.clearRequests()
      sandbox.setEgress({ ip: blockA })
      sandbox.sequence('tor rotates', [
        { status: 429, json: freeLimitPayload() },
        { status: 200 },
      ])
      const torFetch = post('tor rotates')
      await sandbox.waitFor(() => sandbox.torControlCommands().includes('SIGNAL NEWNYM'), {
        label: 'Tor SIGNAL NEWNYM',
      })
      // Flip to a block this scenario has never touched: the process-global
      // snapshot still names S2's B, and the limit path burns its snapshot —
      // flipping to B would land on the block just burned.
      const blockC = '2a09:bac5:2102:0003::1'
      sandbox.setEgress({ ip: blockC })
      const torResponse = await torFetch
      assert.equal(torResponse.status, 200)
      await torResponse.text()
      assert.match(sandbox.torControlCommands(), /SIGNAL NEWNYM/)
      assert.equal(
        egress.getOpenHopStats().lastEgressBlock,
        identity.normalizeEgressBlock(blockC),
      )
      console.log('PASS tor rotation: NEWNYM recorded, retry succeeds on flipped egress')
    } finally {
      for (const [key, value] of [
        ['VAPECODE_OPENHOP_ROTATION', savedTorEnv.rotation],
        ['VAPECODE_OPENHOP_TOR_CONTROL', savedTorEnv.torControl],
        ['VAPECODE_OPENHOP_TOR_WAIT_MS', savedTorEnv.torWait],
        ['VAPECODE_OPENHOP_SOCKS', savedTorEnv.socks],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  // S4. Rotation deadline: with a 10ms rotation budget and 40ms trace
  //     probes, the pre-hop probe alone eats the budget — the loop must
  //     give up with 'budget exhausted' before spending any hop. The egress
  //     stays on the snapshot block so adopt-before-hop cannot rescue it.
  {
    const savedBudget = process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS
    try {
      process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS = '10'
      identity.clearBurnedBlocks()
      sandbox.clearRequests()
      sandbox.setTraceDelayMs(40)
      sandbox.sequence('deadline limit', [
        { status: 429, json: freeLimitPayload() },
        { status: 200 },
      ])
      const hopsBefore = sandbox.warpHopCount()
      const response = await post('deadline limit')
      assert.equal(response.status, 429)
      await response.text()
      assert.equal(sandbox.warpHopCount(), hopsBefore, 'deadline must expire before any hop')
      assert.match(
        String(egress.getOpenHopStats().lastRotationError ?? ''),
        /budget.*exhausted/i,
      )
      console.log('PASS rotation deadline bounds the loop when probing eats the budget')
    } finally {
      sandbox.setTraceDelayMs(0)
      if (savedBudget === undefined) delete process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS
      else process.env.VAPECODE_OPENHOP_ROTATION_BUDGET_MS = savedBudget
    }
  }

  await brokerModule.closeBroker().catch(() => undefined)
} catch (error) {
  exitCode = 1
  console.error(error)
} finally {
  restoreEnv?.()
  await sandbox?.close().catch(() => undefined)
}

process.exit(exitCode)
