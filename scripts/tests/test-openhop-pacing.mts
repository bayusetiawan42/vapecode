// Pacing default-on regression: config default, env overrides, token-bucket
// wait behavior and stats exposure.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-pacing-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
const savedEnv = {
  NODE_ENV: process.env.NODE_ENV,
  pacing: process.env.VAPECODE_OPENHOP_PACING,
  capacity: process.env.VAPECODE_OPENHOP_PACE_CAPACITY,
  rpm: process.env.VAPECODE_OPENHOP_PACE_RPM,
}

try {
  process.env.NODE_ENV = 'test'
  delete process.env.VAPECODE_OPENHOP_PACING
  delete process.env.VAPECODE_OPENHOP_PACE_CAPACITY
  delete process.env.VAPECODE_OPENHOP_PACE_RPM
  const config = await import('../../src/utils/settings/config.ts')
  const telemetry = await import('../../src/services/openhop/telemetry.ts')
  const egress = await import('../../src/services/openhop/egress.ts')

  // 1. Global config default is on (the app ships pacing enabled).
  assert.equal(config.DEFAULT_GLOBAL_CONFIG.openhopPacing, true)
  assert.ok(config.GLOBAL_CONFIG_KEYS.includes('openhopPacing'))
  console.log('PASS pacing default global config is on')

  // 2. Tests/unreadable config stay off unless opted in.
  assert.equal(telemetry.pacingEnabled(), false)
  assert.equal(egress.getOpenHopStats().pacing, false)
  process.env.VAPECODE_OPENHOP_PACING = '1'
  assert.equal(telemetry.pacingEnabled(), true)
  assert.equal(egress.getOpenHopStats().pacing, true)
  process.env.VAPECODE_OPENHOP_PACING = 'off'
  assert.equal(telemetry.pacingEnabled(), false)
  process.env.VAPECODE_OPENHOP_PACING = 'on'
  assert.equal(telemetry.pacingEnabled(), true)
  console.log('PASS pacing env overrides win over defaults')

  // 3. Token bucket: first call spends the token, second call waits.
  process.env.VAPECODE_OPENHOP_PACE_CAPACITY = '1'
  process.env.VAPECODE_OPENHOP_PACE_RPM = '600' // 100 ms per token
  const block = '2a09:bac5:d565:37f5::'
  const first = await telemetry.paceForBlock(block)
  assert.equal(first.waitedMs, 0)
  const started = Date.now()
  const second = await telemetry.paceForBlock(block)
  assert.ok(second.waitedMs > 0, `expected a wait, got ${second.waitedMs}`)
  assert.ok(Date.now() - started >= 50)
  console.log('PASS token bucket waits only after the bucket is empty')

  // 4. Disabled pacing never waits.
  process.env.VAPECODE_OPENHOP_PACING = '0'
  const disabled = await telemetry.paceForBlock(block)
  assert.equal(disabled.waitedMs, 0)
  console.log('PASS pacing off never waits')
} finally {
  for (const [key, value] of [
    ['NODE_ENV', savedEnv.NODE_ENV],
    ['VAPECODE_OPENHOP_PACING', savedEnv.pacing],
    ['VAPECODE_OPENHOP_PACE_CAPACITY', savedEnv.capacity],
    ['VAPECODE_OPENHOP_PACE_RPM', savedEnv.rpm],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL PACING TESTS PASSED')
