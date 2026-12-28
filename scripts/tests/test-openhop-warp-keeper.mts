// WARP keeper regression: healthy WARP is left alone, a disconnected WARP is
// repaired while the keeper runs, throttle holds, and stats expose the state.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-warp-keeper-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
const saved = {
  keeper: process.env.VAPECODE_OPENHOP_WARP_KEEPER,
  interval: process.env.VAPECODE_OPENHOP_WARP_KEEPER_INTERVAL_MS,
  cli: process.env.VAPECODE_WARP_CLI,
  settle: process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS,
  repairWait: process.env.VAPECODE_WARP_REPAIR_WAIT_MS,
}

const proxyServer = createServer(socket => socket.end())
await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
const proxyAddress = proxyServer.address()
assert(proxyAddress && typeof proxyAddress === 'object')
const proxyPort = proxyAddress.port

try {
  // Stateful fake warp-cli: `connect` flips the state file to Connected.
  const logFile = join(tempRoot, 'warp.log')
  const stateFile = join(tempRoot, 'warp-state.txt')
  const scriptFile = join(tempRoot, 'fake-warp-state.mjs')
  writeFileSync(
    scriptFile,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const log = process.env.FAKE_WARP_LOG
const statePath = process.env.FAKE_WARP_STATE
const args = process.argv.slice(2)
appendFileSync(log, args.join(' ') + '\\n')
let st = existsSync(statePath) ? readFileSync(statePath, 'utf8').trim() : 'Disconnected'
const cmd = args.filter(a => a !== '--accept-tos')
if (cmd.includes('connect')) { writeFileSync(statePath, 'Connected'); st = 'Connected' }
if (cmd.includes('status')) { console.log(JSON.stringify({ status: st })) }
else if (cmd.includes('settings')) { console.log(JSON.stringify({ settings: { operation_mode: 'proxy', proxy_port: ${proxyPort} } })) }
else { console.log('Success') }
`,
  )
  const fakeWarpCli = join(
    tempRoot,
    process.platform === 'win32' ? 'fake-warp.cmd' : 'fake-warp.sh',
  )
  if (process.platform === 'win32') {
    writeFileSync(fakeWarpCli, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`)
  } else {
    writeFileSync(
      fakeWarpCli,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`,
      { mode: 0o755 },
    )
  }
  process.env.VAPECODE_WARP_CLI = fakeWarpCli
  process.env.FAKE_WARP_LOG = logFile
  process.env.FAKE_WARP_STATE = stateFile
  process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = '100'
  process.env.VAPECODE_WARP_REPAIR_WAIT_MS = '4000'
  process.env.VAPECODE_OPENHOP_WARP_KEEPER = '1'

  const config = await import('../../src/utils/settings/config.ts')
  const keeper = await import('../../src/services/openhop/warpKeeper.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  assert.equal(config.DEFAULT_GLOBAL_CONFIG.openhopWarpKeeper, true)
  assert.ok(config.GLOBAL_CONFIG_KEYS.includes('openhopWarpKeeper'))
  console.log('PASS WARP keeper default global config is on')

  // 1. Healthy WARP (connected + proxy reachable): no repair, no commands that change it.
  writeFileSync(stateFile, 'Connected')
  keeper.resetWarpKeeperState()
  const healthy = await keeper.runWarpKeeperCheck(`127.0.0.1:${proxyPort}`, { force: true })
  assert.equal(healthy.checked, true)
  assert.equal(healthy.action, 'none')
  assert.equal(healthy.ok, true)
  const log1 = readFileSync(logFile, 'utf8')
  assert.match(log1, /status/)
  assert.doesNotMatch(log1, /\bconnect\b/)
  console.log('PASS healthy WARP is left untouched')

  // 2. Disconnected WARP: keeper repairs and proxy stays reachable.
  writeFileSync(stateFile, 'Disconnected')
  keeper.resetWarpKeeperState()
  const repaired = await keeper.runWarpKeeperCheck(`127.0.0.1:${proxyPort}`, { force: true })
  assert.equal(repaired.checked, true)
  assert.equal(repaired.action, 'repaired', `expected repaired, got ${JSON.stringify(repaired)}`)
  assert.equal(repaired.ok, true)
  assert.equal(readFileSync(stateFile, 'utf8').trim(), 'Connected')
  assert.match(readFileSync(logFile, 'utf8'), /connect/)
  console.log('PASS disconnected WARP is repaired by the keeper')

  // 3. Throttle: an immediate second call is skipped unless forced.
  const throttled = await keeper.runWarpKeeperCheck(`127.0.0.1:${proxyPort}`)
  assert.equal(throttled.checked, false)
  assert.equal(throttled.action, 'none')

  // 4. Stats expose keeper state.
  const stats = egress.getOpenHopStats()
  assert.equal(stats.warpKeeperEnabled, true)
  assert.equal(stats.warpKeeperConnected, true)
  assert.ok(stats.warpKeeperLastCheckAt && stats.warpKeeperLastCheckAt > 0)
  console.log('PASS keeper state is visible through OpenHop stats')

  // 5. Env off disables the keeper completely.
  process.env.VAPECODE_OPENHOP_WARP_KEEPER = '0'
  assert.equal(keeper.isWarpKeeperEnabled(), false)
  assert.equal(egress.getOpenHopStats().warpKeeperEnabled, false)
  const disabled = await keeper.runWarpKeeperCheck(`127.0.0.1:${proxyPort}`, { force: true })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.checked, false)
  console.log('PASS WARP keeper env switch turns it off')
} finally {
  for (const [key, value] of [
    ['VAPECODE_OPENHOP_WARP_KEEPER', saved.keeper],
    ['VAPECODE_OPENHOP_WARP_KEEPER_INTERVAL_MS', saved.interval],
    ['VAPECODE_WARP_CLI', saved.cli],
    ['VAPECODE_WARP_POST_CONNECT_SETTLE_MS', saved.settle],
    ['VAPECODE_WARP_REPAIR_WAIT_MS', saved.repairWait],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  delete process.env.FAKE_WARP_LOG
  delete process.env.FAKE_WARP_STATE
  proxyServer.close()
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL WARP KEEPER TESTS PASSED')
