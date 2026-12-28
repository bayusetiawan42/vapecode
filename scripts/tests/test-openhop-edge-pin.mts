// IPv6 edge pin regression: opt-in default, edge/local address resolution,
// host filtering and a pinned connection to a local IPv6 mock upstream.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-edge-pin-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
process.env.VAPECODE_TOR_DIR = join(tempRoot, 'tor')
process.env.VAPECODE_OPENHOP_SHARED_BURN = '0'
process.env.VAPECODE_OPENHOP_PACING = '0'
const saved = {
  pin: process.env.VAPECODE_OPENHOP_EDGE_PIN,
  ips: process.env.VAPECODE_OPENHOP_EDGE_IPS,
  local: process.env.VAPECODE_OPENHOP_PIN_LOCAL,
  hosts: process.env.VAPECODE_OPENHOP_EDGE_HOSTS,
  allowPrivate: process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE,
  rotation: process.env.VAPECODE_OPENHOP_ROTATION,
  turbo: process.env.VAPECODE_OPENHOP_TURBO,
  keeper: process.env.VAPECODE_OPENHOP_WARP_KEEPER,
  clean: process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT,
}

try {
  const config = await import('../../src/utils/settings/config.ts')
  const edgePin = await import('../../src/services/openhop/edgePin.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  assert.equal(config.DEFAULT_GLOBAL_CONFIG.openhopEdgePin, false)
  assert.ok(config.GLOBAL_CONFIG_KEYS.includes('openhopEdgePin'))
  console.log('PASS IPv6 edge pin config default is off')

  // 1. Target resolution from the env edge pool and local address override.
  process.env.VAPECODE_OPENHOP_EDGE_PIN = '1'
  process.env.VAPECODE_OPENHOP_EDGE_IPS = '2001:db8::1, 2001:db8::2, 10.0.0.1'
  process.env.VAPECODE_OPENHOP_PIN_LOCAL = '2001:db8::10'
  edgePin.resetEdgePinCache()
  const target = await edgePin.resolveEdgePinTarget('opencode.ai')
  assert.ok(target, 'expected a pinned target')
  assert.ok(['2001:db8::1', '2001:db8::2'].includes(target.address), `unexpected edge ${target.address}`)
  assert.equal(target.localAddress, '2001:db8::10')
  assert.equal(await edgePin.resolveEdgePinTarget('example.com'), undefined)
  const snapshot = egress.getOpenHopStats()
  assert.equal(snapshot.edgePin, true)
  assert.equal(snapshot.edgePinLocalAddress, '2001:db8::10')
  process.env.VAPECODE_OPENHOP_EDGE_PIN = '0'
  assert.equal(await edgePin.resolveEdgePinTarget('opencode.ai'), undefined)
  assert.equal(egress.getOpenHopStats().edgePin, false)
  console.log('PASS edge pin resolves pinned IPv6 and local source address')

  // 2. End-to-end pinned connection to a local IPv6 mock upstream.
  const server = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, host: req.headers.host, path: req.url }))
  })
  let ipv6Available = true
  await new Promise<void>(resolve => {
    server.once('error', () => {
      ipv6Available = false
      resolve()
    })
    server.listen(0, '::1', () => resolve())
  })
  if (!ipv6Available) {
    console.log('SKIP IPv6 loopback not available on this host')
  } else {
    const address = server.address()
    assert(address && typeof address === 'object')
    process.env.VAPECODE_OPENHOP_EDGE_PIN = '1'
    process.env.VAPECODE_OPENHOP_EDGE_IPS = '::1'
    process.env.VAPECODE_OPENHOP_PIN_LOCAL = '::1'
    process.env.VAPECODE_OPENHOP_EDGE_HOSTS = 'opencode.test'
    process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE = '1'
    process.env.VAPECODE_OPENHOP_ROTATION = 'none'
    process.env.VAPECODE_OPENHOP_TURBO = '0'
    process.env.VAPECODE_OPENHOP_WARP_KEEPER = '0'
    process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT = '0'
    const response = await egress.openHopFetch(`http://opencode.test:${address.port}/pinned`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'pinned' }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.path, '/pinned')
    assert.ok(egress.getOpenHopStats().edgePinnedConnections >= 1)
    assert.equal(egress.getOpenHopStats().edgePinnedEdge, '::1')
    console.log('PASS pinned IPv6 connection reaches the mock upstream')
  }
  server.close()
} finally {
  for (const [key, value] of [
    ['VAPECODE_OPENHOP_EDGE_PIN', saved.pin],
    ['VAPECODE_OPENHOP_EDGE_IPS', saved.ips],
    ['VAPECODE_OPENHOP_PIN_LOCAL', saved.local],
    ['VAPECODE_OPENHOP_EDGE_HOSTS', saved.hosts],
    ['VAPECODE_OPENHOP_ALLOW_PRIVATE', saved.allowPrivate],
    ['VAPECODE_OPENHOP_ROTATION', saved.rotation],
    ['VAPECODE_OPENHOP_TURBO', saved.turbo],
    ['VAPECODE_OPENHOP_WARP_KEEPER', saved.keeper],
    ['VAPECODE_OPENHOP_CLEAN_ENDPOINT', saved.clean],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  delete process.env.VAPECODE_OPENHOP_SHARED_BURN
  delete process.env.VAPECODE_OPENHOP_PACING
  delete process.env.VAPECODE_TOR_DIR
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL EDGE PIN TESTS PASSED')
