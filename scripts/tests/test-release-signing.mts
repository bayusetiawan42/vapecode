// Ed25519 release manifest signature regression: sign/verify, tamper
// rejection, wrong key rejection, and the sign-release CLI script.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const otherKeys = generateKeyPairSync('ed25519')
const otherPublicPem = otherKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()

const signing = await import('../../src/services/release/signing.ts')
const data = 'abc123  vapecode.mjs.gz\n'
const signature = signing.signReleaseManifest(data, privatePem)
assert.ok(signature.length > 0)
assert.equal(signing.verifyReleaseManifestSignature(data, signature, [publicPem]), true)
assert.equal(signing.verifyReleaseManifestSignature(`${data}x`, signature, [publicPem]), false)
assert.equal(signing.verifyReleaseManifestSignature(data, signature, [otherPublicPem]), false)
console.log('PASS Ed25519 manifest sign/verify and tamper rejection')

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-signing-'))
try {
  writeFileSync(join(tempRoot, 'SHA256SUMS'), data)
  const script = join(process.cwd(), 'scripts', 'release', 'sign-release.mjs')
  const signRun = spawnSync(process.execPath, [script, 'sign', tempRoot], {
    env: { ...process.env, RELEASE_SIGNING_KEY: privatePem },
    encoding: 'utf8',
  })
  assert.equal(signRun.status, 0, `sign failed: ${signRun.stderr}`)
  const sig = readFileSync(join(tempRoot, 'SHA256SUMS.sig'), 'utf8').trim()
  assert.equal(signing.verifyReleaseManifestSignature(data, sig, [publicPem]), true)
  const verifyRun = spawnSync(process.execPath, [script, 'verify', tempRoot], {
    env: { ...process.env, VAPECODE_RELEASE_PUBLIC_KEY_PEM: publicPem },
    encoding: 'utf8',
  })
  assert.equal(verifyRun.status, 0, `verify failed: ${verifyRun.stderr}`)
  // Tampered manifest fails the CLI verify.
  writeFileSync(join(tempRoot, 'SHA256SUMS'), `${data}tampered\n`)
  const tampered = spawnSync(process.execPath, [script, 'verify', tempRoot], {
    env: { ...process.env, VAPECODE_RELEASE_PUBLIC_KEY_PEM: publicPem },
    encoding: 'utf8',
  })
  assert.notEqual(tampered.status, 0)
  console.log('PASS sign-release script signs and verifies SHA256SUMS')
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('ALL SIGNING TESTS PASSED')
