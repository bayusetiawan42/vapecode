// Report bundle regression: redaction rules, collection shape and formatting.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-report-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
mkdirSync(process.env.VAPECODE_OPENHOP_STATE_DIR, { recursive: true })
process.env.VAPECODE_TOR_DIR = join(tempRoot, 'tor')
process.env.VAPECODE_OPENHOP_TOR_CONTROL = '127.0.0.1:1'
process.env.VAPECODE_OPENHOP_ROTATION = 'none'
process.env.VAPECODE_OPENHOP_SHARED_BURN = '0'
process.env.VAPECODE_OPENHOP_DOCTOR_PROBE_MS = '50'
process.env.VAPECODE_OPENHOP_PACING = '0'

try {
  const bundle = await import('../../src/services/openhop/reportBundle.ts')

  // 1. Redaction: home, username, tokens, IPv4 last octet, IPv6 /64.
  const input = [
    'path=/home/alice/.vapecode/cache/openhop.log',
    'user alice hit error',
    'Authorization: Bearer abc.def.ghi',
    'api_key=sk-1234567890abcdef',
    'ip=185.220.101.77',
    'v6=2a09:bac5:d565:37f5:1111:2222:3333:4444',
  ].join('\n')
  const redacted = bundle.redactText(input, { home: '/home/alice', username: 'alice' })
  assert.match(redacted, /path=~\/\.vapecode\/cache\/openhop\.log/)
  assert.match(redacted, /<user>/)
  assert.doesNotMatch(redacted, /abc\.def\.ghi/)
  assert.doesNotMatch(redacted, /sk-1234567890abcdef/)
  assert.match(redacted, /185\.220\.101\.x/)
  assert.doesNotMatch(redacted, /\.77\b/)
  assert.match(redacted, /2a09:bac5:d565:37f5::\/64/)
  assert.doesNotMatch(redacted, /1111:2222:3333:4444/)
  console.log('PASS redaction hides home, username, tokens, IPv4 last octet and IPv6 suffix')

  // 2. Collection includes doctor, stats, state files and redacted log tail.
  writeFileSync(
    join(tempRoot, 'openhop.log'),
    `${new Date().toISOString()} ERROR token=sekret123 ip=203.0.113.9\n`,
  )
  writeFileSync(join(process.env.VAPECODE_OPENHOP_STATE_DIR, 'openhop-burned.json'), '{}')
  const report = await bundle.collectOpenHopReport()
  assert.ok(report.doctor.checks.length > 0)
  assert.equal(report.stats.rotationMode, 'none')
  assert.ok(report.sharedBurn)
  assert.ok(Array.isArray(report.vpnAdapters))
  assert.ok(report.stateFiles.some(file => file.name === 'openhop-burned.json'))
  assert.ok(report.logTail.length >= 1)
  assert.doesNotMatch(report.logTail.join('\n'), /sekret123/)
  assert.match(report.logTail.join('\n'), /203\.0\.113\.x/)
  const formatted = bundle.formatOpenHopReport(report)
  assert.match(formatted, /Vapecode OpenHop diagnostic report/)
  assert.match(formatted, /State files:/)
  assert.match(formatted, /Recent log \(redacted\):/)
  console.log('PASS report bundle collects and formats redacted diagnostics')
} finally {
  delete process.env.VAPECODE_OPENHOP_TOR_CONTROL
  delete process.env.VAPECODE_OPENHOP_DOCTOR_PROBE_MS
  delete process.env.VAPECODE_TOR_DIR
  delete process.env.VAPECODE_OPENHOP_ROTATION
  delete process.env.VAPECODE_OPENHOP_SHARED_BURN
  delete process.env.VAPECODE_OPENHOP_PACING
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL REPORT TESTS PASSED')
