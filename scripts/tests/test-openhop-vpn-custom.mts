// VPN / custom egress mode regression: adapter parsers, bind-address
// resolution, mode resolution, and a VPN-mode fetch bound to a local address.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-vpn-custom-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
process.env.VAPECODE_TOR_DIR = join(tempRoot, 'tor')
process.env.VAPECODE_OPENHOP_SHARED_BURN = '0'
process.env.VAPECODE_OPENHOP_PACING = '0'
const saved = {
  rotation: process.env.VAPECODE_OPENHOP_ROTATION,
  customProxy: process.env.VAPECODE_OPENHOP_CUSTOM_PROXY,
  vpnAddress: process.env.VAPECODE_OPENHOP_VPN_ADDRESS,
  egressMode: process.env.VAPECODE_OPENHOP_EGRESS_MODE,
  allowPrivate: process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE,
  proactive: process.env.VAPECODE_OPENHOP_PROACTIVE_MS,
  turbo: process.env.VAPECODE_OPENHOP_TURBO,
  keeper: process.env.VAPECODE_OPENHOP_WARP_KEEPER,
  clean: process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT,
}

const upstream = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, path: req.url }))
})
await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
const upstreamAddress = upstream.address()
assert(upstreamAddress && typeof upstreamAddress === 'object')

try {
  const config = await import('../../src/utils/settings/config.ts')
  const vpn = await import('../../src/services/openhop/vpn.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  // 1. Config defaults and keys.
  assert.equal(config.DEFAULT_GLOBAL_CONFIG.openhopEgressMode, 'auto')
  for (const key of ['openhopEgressMode', 'openhopCustomProxy', 'openhopVpnAddress']) {
    assert.ok(config.GLOBAL_CONFIG_KEYS.includes(key as any), `missing config key ${key}`)
  }
  console.log('PASS egress mode config defaults and keys')

  // 2. Platform adapter parsers only keep VPN-like interfaces.
  const win = vpn.parseVpnAdaptersWindows(
    JSON.stringify([
      { InterfaceAlias: 'Proton VPN', IPAddress: '10.2.0.7' },
      { InterfaceAlias: 'Ethernet', IPAddress: '192.168.1.10' },
      { InterfaceAlias: 'WireGuard Tunnel', IPAddress: '10.9.0.2' },
      { InterfaceAlias: 'Loopback', IPAddress: '127.0.0.1' },
    ]),
  )
  assert.deepEqual(win, [
    { name: 'Proton VPN', address: '10.2.0.7' },
    { name: 'WireGuard Tunnel', address: '10.9.0.2' },
  ])
  const linux = vpn.parseVpnAdaptersLinux(
    '2: wg0    inet 10.8.0.2/32 scope global wg0\n3: eth0    inet 192.168.1.5/24 scope global eth0\n',
  )
  assert.deepEqual(linux, [{ name: 'wg0', address: '10.8.0.2' }])
  const mac = vpn.parseVpnAdaptersMac(
    'utun3: flags=8051<UP>\n\tinet 10.7.0.2 netmask 0xffffff00\nen0: flags=8863<UP>\n\tinet 192.168.1.5 netmask 0xffffff00\n',
  )
  assert.deepEqual(mac, [{ name: 'utun3', address: '10.7.0.2' }])
  console.log('PASS VPN adapter parsers keep only VPN-like interfaces')

  // 3. Bind address override validation.
  vpn.resetVpnCache()
  process.env.VAPECODE_OPENHOP_VPN_ADDRESS = '10.9.9.9'
  assert.equal(await vpn.resolveVpnBindAddress(), '10.9.9.9')
  process.env.VAPECODE_OPENHOP_VPN_ADDRESS = 'not-an-ip'
  assert.equal(await vpn.resolveVpnBindAddress(), undefined)
  process.env.VAPECODE_OPENHOP_VPN_ADDRESS = '127.0.0.1'
  console.log('PASS VPN bind address override is validated')

  // 4. Custom proxy mode resolves the configured proxy list.
  process.env.VAPECODE_OPENHOP_ROTATION = 'custom'
  process.env.VAPECODE_OPENHOP_CUSTOM_PROXY = '127.0.0.1:1080, 127.0.0.1:1082'
  assert.equal(egress.getOpenHopStats().rotationMode, 'custom')
  assert.deepEqual(egress.resolveEgressProxyAddresses(), ['127.0.0.1:1080', '127.0.0.1:1082'])
  assert.equal(egress.getOpenHopStats().proxyAddress, '127.0.0.1:1080')
  console.log('PASS custom proxy mode lists and selects configured proxies')

  // 5. VPN mode resolves and binds the outbound socket to the VPN address.
  process.env.VAPECODE_OPENHOP_ROTATION = 'vpn'
  delete process.env.VAPECODE_OPENHOP_CUSTOM_PROXY
  process.env.VAPECODE_OPENHOP_ALLOW_PRIVATE = '1'
  process.env.VAPECODE_OPENHOP_TURBO = '0'
  process.env.VAPECODE_OPENHOP_WARP_KEEPER = '0'
  process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT = '0'
  delete process.env.VAPECODE_OPENHOP_PROACTIVE_MS
  assert.equal(egress.getOpenHopStats().rotationMode, 'vpn')
  assert.equal(egress.getOpenHopStats().proxyAddress, 'vpn://127.0.0.1')
  const response = await egress.openHopFetch(`http://127.0.0.1:${upstreamAddress.port}/vpn-test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'vpn mode' }),
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.path, '/vpn-test')
  console.log('PASS VPN mode fetches through a socket bound to the VPN address')
} finally {
  for (const [key, value] of [
    ['VAPECODE_OPENHOP_ROTATION', saved.rotation],
    ['VAPECODE_OPENHOP_CUSTOM_PROXY', saved.customProxy],
    ['VAPECODE_OPENHOP_VPN_ADDRESS', saved.vpnAddress],
    ['VAPECODE_OPENHOP_EGRESS_MODE', saved.egressMode],
    ['VAPECODE_OPENHOP_ALLOW_PRIVATE', saved.allowPrivate],
    ['VAPECODE_OPENHOP_PROACTIVE_MS', saved.proactive],
    ['VAPECODE_OPENHOP_TURBO', saved.turbo],
    ['VAPECODE_OPENHOP_WARP_KEEPER', saved.keeper],
    ['VAPECODE_OPENHOP_CLEAN_ENDPOINT', saved.clean],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  delete process.env.VAPECODE_OPENHOP_SHARED_BURN
  delete process.env.VAPECODE_OPENHOP_PACING
  upstream.close()
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL VPN/CUSTOM TESTS PASSED')
