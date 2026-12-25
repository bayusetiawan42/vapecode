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

  // S1. Sanity: a free-model request succeeds through the sandbox gateway,
  //     and the trace endpoint is the egress probes actually measure.
  {
    sandbox.setRoutes({})
    sandbox.setEgress({ ip: blockA })
    sandbox.clearRequests()
    const probesBefore = sandbox.traceProbeCount()
    const response = await post('sandbox sanity')
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(sandbox.hits('sandbox sanity'), 1)
    assert(
      sandbox.socksConnections().some(conn => conn.port === sandbox.upstreamPort),
      'request must leave through the sandbox SOCKS passthrough',
    )
    assert(sandbox.traceProbeCount() >= probesBefore, 'trace endpoint reachable')
    console.log('PASS sandbox sanity: request flows proxy -> upstream, trace measurable')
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

    let firstLimitUsed = false
    sandbox.setRoutes({
      'peer rotates': async ctx => {
        if (!firstLimitUsed) {
          firstLimitUsed = true
          ctx.respondJson(429, freeLimitPayload())
          return
        }
        ctx.respondJson(200, { ok: true })
      },
      'held attempt': async ctx => {
        if (ctx.hit === 1) {
          await ctx.gate
          ctx.respondJson(429, freeLimitPayload())
          return
        }
        ctx.respondJson(200, { ok: true })
      },
    })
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

  await brokerModule.closeBroker().catch(() => undefined)
} catch (error) {
  exitCode = 1
  console.error(error)
} finally {
  restoreEnv?.()
  await sandbox?.close().catch(() => undefined)
}

process.exit(exitCode)
