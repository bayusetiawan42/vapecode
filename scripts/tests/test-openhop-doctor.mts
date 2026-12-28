// Doctor regression: report shape, healthy/unhealthy results, JSON-able
// checks, and formatting.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-doctor-'))
const stateDir = join(tempRoot, 'openhop-state')
mkdirSync(stateDir, { recursive: true })
process.env.VAPECODE_OPENHOP_STATE_DIR = stateDir
process.env.VAPECODE_TOR_DIR = join(tempRoot, 'tor')
process.env.VAPECODE_OPENHOP_TOR_CONTROL = '127.0.0.1:1'
process.env.VAPECODE_OPENHOP_DOCTOR_PROBE_MS = '150'
const saved = {
  rotation: process.env.VAPECODE_OPENHOP_ROTATION,
  socks: process.env.VAPECODE_OPENHOP_SOCKS,
  shared: process.env.VAPECODE_OPENHOP_SHARED_BURN,
}

try {
  const doctor = await import('../../src/services/openhop/doctor.ts')

  // 1. Rotation off: healthy report with informative checks.
  process.env.VAPECODE_OPENHOP_ROTATION = 'none'
  process.env.VAPECODE_OPENHOP_SHARED_BURN = '0'
  assert.equal(doctor.formatOpenHopDoctorReport({ ok: true, checks: [] }).includes('OpenHop looks healthy'), true)
  const report = await doctor.runOpenHopDoctor()
  const names = report.checks.map(check => check.name)
  for (const expected of ['OpenHop', 'Rotation mode', 'Egress proxy', 'WARP', 'Tor', 'Shared burn list', 'Pacing', 'Keeper', 'State directory', 'IP leak check']) {
    assert.ok(names.includes(expected), `missing check ${expected}`)
  }
  const rotation = report.checks.find(check => check.name === 'Rotation mode')
  assert.equal(rotation?.status, 'warn')
  assert.equal(report.checks.find(check => check.name === 'IP leak check')?.status, 'info')
  assert.equal(report.ok, true)
  console.log('PASS doctor report includes every check and stays healthy when rotation is off')

  // 2. Unreachable proxy in warp mode is a failed check.
  process.env.VAPECODE_OPENHOP_ROTATION = 'warp'
  process.env.VAPECODE_OPENHOP_SOCKS = '127.0.0.1:1'
  const bad = await doctor.runOpenHopDoctor()
  const proxy = bad.checks.find(check => check.name === 'Egress proxy')
  assert.equal(proxy?.status, 'fail')
  assert.equal(bad.ok, false)
  const formatted = doctor.formatOpenHopDoctorReport(bad)
  assert.match(formatted, /\[fail\] Egress proxy/)
  assert.match(formatted, /at least one check failed/)
  console.log('PASS unreachable egress proxy fails the doctor report')
} finally {
  for (const [key, value] of [
    ['VAPECODE_OPENHOP_ROTATION', saved.rotation],
    ['VAPECODE_OPENHOP_SOCKS', saved.socks],
    ['VAPECODE_OPENHOP_SHARED_BURN', saved.shared],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  delete process.env.VAPECODE_OPENHOP_TOR_CONTROL
  delete process.env.VAPECODE_OPENHOP_DOCTOR_PROBE_MS
  delete process.env.VAPECODE_TOR_DIR
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL DOCTOR TESTS PASSED')
