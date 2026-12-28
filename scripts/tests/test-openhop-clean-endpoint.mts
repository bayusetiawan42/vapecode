// Clean WARP endpoint regression: endpoint list, fastest-endpoint pick with a
// stub probe, heal through a fake warp-cli, disable switch and keeper fallback.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-clean-endpoint-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
const saved = {
  clean: process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT,
  cli: process.env.VAPECODE_WARP_CLI,
  settle: process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS,
  keeper: process.env.VAPECODE_OPENHOP_WARP_KEEPER,
  repairWait: process.env.VAPECODE_WARP_REPAIR_WAIT_MS,
}

try {
  const logFile = join(tempRoot, 'warp.log')
  const stateFile = join(tempRoot, 'warp-state.txt')
  const scriptFile = join(tempRoot, 'fake-warp.mjs')
  writeFileSync(
    scriptFile,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const log = process.env.FAKE_WARP_LOG
const statePath = process.env.FAKE_WARP_STATE
const args = process.argv.slice(2)
appendFileSync(log, args.join(' ') + '\\n')
let st = existsSync(statePath) ? readFileSync(statePath, 'utf8').trim() : 'Disconnected'
const cmd = args.filter(a => a !== '--accept-tos')
if (cmd.includes('connect') && !cmd.includes('disconnect')) { writeFileSync(statePath, 'Connected'); st = 'Connected' }
if (cmd.includes('status')) { console.log(JSON.stringify({ status: st })) }
else if (cmd.includes('settings')) { console.log(JSON.stringify({ settings: { operation_mode: 'proxy', proxy_port: 40000 } })) }
else { console.log('Success') }
`,
  )
  const fakeWarpCli = join(tempRoot, process.platform === 'win32' ? 'fake-warp.cmd' : 'fake-warp.sh')
  if (process.platform === 'win32') {
    writeFileSync(fakeWarpCli, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`)
  } else {
    writeFileSync(fakeWarpCli, `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`, { mode: 0o755 })
  }
  process.env.VAPECODE_WARP_CLI = fakeWarpCli
  process.env.FAKE_WARP_LOG = logFile
  process.env.FAKE_WARP_STATE = stateFile
  process.env.VAPECODE_WARP_POST_CONNECT_SETTLE_MS = '50'
  process.env.VAPECODE_WARP_REPAIR_WAIT_MS = '300'
  process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT = '1'

  const config = await import('../../src/utils/settings/config.ts')
  const clean = await import('../../src/services/openhop/cleanEndpoint.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  // 1. Defaults and endpoint catalogue.
  assert.equal(config.DEFAULT_GLOBAL_CONFIG.openhopCleanEndpoint, true)
  assert.ok(config.GLOBAL_CONFIG_KEYS.includes('openhopCleanEndpoint'))
  assert.ok(clean.KNOWN_CLEAN_ENDPOINTS.includes('162.159.192.1:2408'))
  assert.ok(clean.KNOWN_CLEAN_ENDPOINTS.length >= 20)
  console.log('PASS clean endpoint defaults and catalogue')

  // 2. Fastest reachable endpoint wins; unreachable ones are skipped.
  const picked = await clean.pickFastestEndpoint(
    ['a:1', 'b:2', 'c:3', 'd:4'],
    async endpoint => (endpoint === 'a:1' ? undefined : endpoint === 'b:2' ? 80 : endpoint === 'c:3' ? 12 : 40),
  )
  assert.deepEqual(picked, { endpoint: 'c:3', latencyMs: 12 })
  console.log('PASS fastest endpoint is picked with a stub probe')

  // 3. Heal switches WARP to the fastest endpoint and waits for Connected.
  writeFileSync(stateFile, 'Disconnected')
  const healed = await clean.healWarpEndpoint({
    endpoints: ['fast:1', 'slow:2'],
    probe: async endpoint => (endpoint === 'fast:1' ? 9 : 55),
    connectWaitMs: 1500,
  })
  assert.equal(healed.ok, true, `heal failed: ${healed.message}`)
  assert.equal(healed.endpoint, 'fast:1')
  assert.equal(healed.latencyMs, 9)
  const log = readFileSync(logFile, 'utf8')
  assert.match(log, /tunnel endpoint set fast:1/)
  assert.match(log, /tunnel rotate-keys/)
  assert.match(log, /connect/)
  assert.equal(egress.getOpenHopStats().cleanEndpointEnabled, true)
  assert.equal(egress.getOpenHopStats().cleanEndpoint, 'fast:1')
  console.log('PASS heal sets the fastest endpoint and reconnects WARP')

  // 4. No reachable endpoint fails cleanly.
  const none = await clean.healWarpEndpoint({
    endpoints: ['x:1'],
    probe: async () => undefined,
    connectWaitMs: 200,
  })
  assert.equal(none.ok, false)
  assert.match(none.message, /no clean endpoint answered/)
  console.log('PASS no reachable endpoint reports a clear failure')

  // 5. Env off disables healing and stats show it.
  process.env.VAPECODE_OPENHOP_CLEAN_ENDPOINT = '0'
  assert.equal(clean.isCleanEndpointEnabled(), false)
  assert.equal(egress.getOpenHopStats().cleanEndpointEnabled, false)
  const off = await clean.healWarpEndpoint({ endpoints: ['fast:1'], probe: async () => 5 })
  assert.equal(off.ok, false)
  assert.equal(off.message, 'clean WARP endpoint is off')
  console.log('PASS clean endpoint env switch turns it off')
} finally {
  for (const [key, value] of [
    ['VAPECODE_OPENHOP_CLEAN_ENDPOINT', saved.clean],
    ['VAPECODE_WARP_CLI', saved.cli],
    ['VAPECODE_WARP_POST_CONNECT_SETTLE_MS', saved.settle],
    ['VAPECODE_OPENHOP_WARP_KEEPER', saved.keeper],
    ['VAPECODE_WARP_REPAIR_WAIT_MS', saved.repairWait],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  delete process.env.FAKE_WARP_LOG
  delete process.env.FAKE_WARP_STATE
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL CLEAN ENDPOINT TESTS PASSED')
