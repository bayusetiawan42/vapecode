// WireGuard via wireproxy regression: profile listing/selection, bound config
// generation, wireproxy start/port check, profile rotation and egress mode.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-wireguard-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
process.env.VAPECODE_WIREGUARD_DIR = join(tempRoot, 'wireguard')
process.env.VAPECODE_WIREGUARD_PROFILES_DIR = join(tempRoot, 'wireguard', 'profiles')
mkdirSync(process.env.VAPECODE_WIREGUARD_PROFILES_DIR, { recursive: true })
process.env.VAPECODE_OPENHOP_SHARED_BURN = '0'
process.env.VAPECODE_OPENHOP_PACING = '0'
const saved = {
  rotation: process.env.VAPECODE_OPENHOP_ROTATION,
  profile: process.env.VAPECODE_OPENHOP_WIREGUARD_PROFILE,
  bin: process.env.VAPECODE_WIREPROXY_BIN,
  port: process.env.VAPECODE_OPENHOP_WIREGUARD_PORT,
}

// Reserve a free local port for wireproxy.
const probe = net.createServer()
await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
const probeAddress = probe.address()
assert(probeAddress && typeof probeAddress === 'object')
const wgPort = probeAddress.port
await new Promise<void>(resolve => probe.close(() => resolve()))

try {
  const profilesDir = process.env.VAPECODE_WIREGUARD_PROFILES_DIR
  writeFileSync(
    join(profilesDir, 'a.conf'),
    '[Interface]\nPrivateKey = AAAA\n[Peer]\nEndpoint = one.example:51820\n',
  )
  writeFileSync(
    join(profilesDir, 'b.conf'),
    '[Interface]\nPrivateKey = BBBB\n[Peer]\nEndpoint = two.example:51820\n',
  )
  writeFileSync(join(profilesDir, 'broken.txt'), 'not a profile')

  // Fake wireproxy: reads the config, logs the Endpoint, listens on BindAddress.
  const logFile = join(tempRoot, 'wireproxy.log')
  const scriptFile = join(tempRoot, 'fake-wireproxy.mjs')
  writeFileSync(
    scriptFile,
    `import { appendFileSync, readFileSync } from 'node:fs'
import net from 'node:net'
const conf = readFileSync(process.argv[3], 'utf8')
const endpoint = /Endpoint\\s*=\\s*(\\S+)/i.exec(conf)?.[1] ?? '?'
appendFileSync(process.env.FAKE_WG_LOG, endpoint + '\\n')
const bind = /BindAddress\\s*=\\s*([^:\\s]+):(\\d+)/i.exec(conf)
const host = bind?.[1] ?? '127.0.0.1'
const port = Number(bind?.[2] ?? 0)
const server = net.createServer(socket => socket.end())
server.listen(port, host)
setTimeout(() => { server.close(); process.exit(0) }, 20000).unref()
`,
  )
  const fakeBin = join(tempRoot, process.platform === 'win32' ? 'wireproxy.cmd' : 'wireproxy.sh')
  if (process.platform === 'win32') {
    writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`)
  } else {
    writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`, { mode: 0o755 })
  }
  process.env.VAPECODE_WIREPROXY_BIN = fakeBin
  process.env.FAKE_WG_LOG = logFile
  process.env.VAPECODE_OPENHOP_WIREGUARD_PORT = String(wgPort)

  const wireguard = await import('../../src/services/openhop/wireguard.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  // 1. Profiles: only .conf files, sorted, selectable by env.
  assert.deepEqual(
    wireguard.listWireguardProfiles().map(profile => profile.name),
    ['a', 'b'],
  )
  assert.equal(wireguard.selectedWireguardProfile()?.name, 'a')
  process.env.VAPECODE_OPENHOP_WIREGUARD_PROFILE = 'b'
  assert.equal(wireguard.selectedWireguardProfile()?.name, 'b')
  delete process.env.VAPECODE_OPENHOP_WIREGUARD_PROFILE
  console.log('PASS WireGuard profiles list and select correctly')

  // 2. Start wireproxy for the selected profile and check the bound config.
  wireguard.resetWireguardState()
  const started = await wireguard.ensureWireguardProxy()
  assert.equal(started.ok, true, `start failed: ${started.output}`)
  assert.equal(started.profile, 'a')
  const activeConf = readFileSync(join(process.env.VAPECODE_WIREGUARD_DIR, 'active.conf'), 'utf8')
  assert.match(activeConf, new RegExp(`\\[Socks5\\]\\nBindAddress = 127\\.0\\.0\\.1:${wgPort}`))
  assert.equal(wireguard.getWireguardSnapshot().available, true)
  assert.equal(wireguard.getWireguardSnapshot().profile, 'a')
  assert.match(readFileSync(logFile, 'utf8'), /one\.example:51820/)
  console.log('PASS wireproxy starts with a bound active config')

  // 3. Rotation switches to the next profile and restarts wireproxy.
  const rotated = await wireguard.rotateWireguardProfile()
  assert.equal(rotated.ok, true, `rotate failed: ${rotated.output}`)
  assert.equal(rotated.profile, 'b')
  assert.equal(wireguard.getWireguardSnapshot().profile, 'b')
  const lines = readFileSync(logFile, 'utf8').trim().split('\n')
  assert.equal(lines[0], 'one.example:51820')
  assert.equal(lines[lines.length - 1], 'two.example:51820')
  console.log('PASS rotating WireGuard switches profile and restarts wireproxy')

  // 4. Egress mode resolves to the wireproxy SOCKS address.
  process.env.VAPECODE_OPENHOP_ROTATION = 'wireguard'
  assert.equal(egress.getOpenHopStats().rotationMode, 'wireguard')
  assert.deepEqual(egress.resolveEgressProxyAddresses(), [`127.0.0.1:${wgPort}`])
  assert.equal(egress.getOpenHopStats().proxyAddress, `127.0.0.1:${wgPort}`)
  console.log('PASS wireguard egress mode resolves the wireproxy SOCKS address')

  wireguard.resetWireguardState()
  assert.equal(wireguard.getWireguardSnapshot().available, false)
} finally {
  try {
    const wireguard = await import('../../src/services/openhop/wireguard.ts')
    wireguard.resetWireguardState()
  } catch {
    // ignore
  }
  for (const [key, value] of [
    ['VAPECODE_OPENHOP_ROTATION', saved.rotation],
    ['VAPECODE_OPENHOP_WIREGUARD_PROFILE', saved.profile],
    ['VAPECODE_WIREPROXY_BIN', saved.bin],
    ['VAPECODE_OPENHOP_WIREGUARD_PORT', saved.port],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  delete process.env.FAKE_WG_LOG
  delete process.env.VAPECODE_OPENHOP_SHARED_BURN
  delete process.env.VAPECODE_OPENHOP_PACING
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL WIREGUARD TESTS PASSED')
