// Tor shared-burn pre-filter regression: relay parsing from GETINFO ns/all,
// filtering relay IPs against the shared burn list, and foreign-Tor safety.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-tor-prefilter-'))
const stateDir = join(tempRoot, 'openhop-state')
mkdirSync(stateDir, { recursive: true })
process.env.VAPECODE_OPENHOP_STATE_DIR = stateDir
process.env.VAPECODE_TOR_DIR = join(tempRoot, 'tor')
process.env.VAPECODE_OPENHOP_SHARED_BURN = '1'

const sample = [
  '250+ns/all=',
  'r relayA AAAA 2026-12-28 12:00:00 185.220.101.1 9001 0',
  'r relayB BBBB 2026-12-28 12:00:00 51.15.2.3 443 0',
  'r relayA AAAA 2026-12-28 12:00:00 185.220.101.1 9001 0',
  'r broken CCCC 2026-12-28 12:00:00 not-an-ip 9001 0',
  's Fast Guard Running Stable V2Dir Valid',
  '.',
  '250 OK',
].join('\r\n')

const controlServer = createServer(socket => {
  socket.on('data', () => {
    socket.write(`250 OK\r\n${sample}\r\n250 OK\r\n`)
    socket.end()
  })
})
await new Promise<void>(resolve => controlServer.listen(0, '127.0.0.1', resolve))
const controlAddress = controlServer.address()
assert(controlAddress && typeof controlAddress === 'object')

try {
  const tor = await import('../../src/services/openhop/tor.ts')
  const torManager = await import('../../src/services/openhop/torManager.ts')
  const sharedBurn = await import('../../src/services/openhop/sharedBurn.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  // 1. Parsing relay IPv4s from GETINFO ns/all (duplicates and junk dropped).
  assert.deepEqual(tor.parseTorRelayAddresses(sample), ['185.220.101.1', '51.15.2.3'])
  assert.deepEqual(tor.parseTorRelayAddresses(''), [])
  console.log('PASS Tor relay parser reads IPv4 relay lines')

  // 2. Query through a mock Tor control port.
  tor.resetTorRelayCache()
  const addrs = await tor.getTorRelayAddresses(`127.0.0.1:${controlAddress.port}`, 0)
  assert.deepEqual(addrs, ['185.220.101.1', '51.15.2.3'])
  console.log('PASS GETINFO ns/all relay query returns sorted relay IPs')

  // 3. Filtering: only relay IPs on the shared list are excluded.
  const day = sharedBurn.sharedBurnUtcDay()
  const listedIp = '185.220.101.1'
  const key = sharedBurn.sharedBurnKey(day, listedIp)
  writeFileSync(
    join(stateDir, 'openhop-shared-burn.json'),
    JSON.stringify({ inst: 'a'.repeat(32), entries: { [key]: [day, 'w', Date.now()] } }),
  )
  const listed = torManager.filterSharedListedRelays(['185.220.101.1', '51.15.2.3', '10.0.0.1'])
  assert.deepEqual(listed, [listedIp])
  console.log('PASS only shared-listed Tor relays are selected for exclusion')

  // 4. Foreign or absent managed Tor is never reconfigured.
  torManager.resetTorExcludeState()
  const applied = await torManager.applySharedBurnTorExclusions()
  assert.equal(applied.ok, false)
  assert.equal(applied.excluded.length, 0)
  assert.match(String(applied.reason), /managed Tor/)
  const stats = egress.getOpenHopStats()
  assert.equal(stats.torRelaysChecked, 0)
  assert.equal(stats.torSharedExcluded, 0)
  console.log('PASS foreign Tor is left alone and stats expose the filter')
} finally {
  delete process.env.VAPECODE_OPENHOP_SHARED_BURN
  controlServer.close()
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL TOR PREFILTER TESTS PASSED')
