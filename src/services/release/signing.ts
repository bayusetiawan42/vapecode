import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

/**
 * Ed25519 detached signatures for release manifests (SHA256SUMS.sig).
 *
 * The release workflow signs SHA256SUMS with RELEASE_SIGNING_KEY (PKCS8 PEM,
 * stored as a GitHub secret) and publishes SHA256SUMS.sig next to it. The
 * installer verifies the signature when public keys are configured through
 * VAPECODE_RELEASE_PUBLIC_KEY_PEM / VAPECODE_RELEASE_PUBLIC_KEY_FILE (or the
 * built-in list once a release key is provisioned). Verification is skipped
 * for older releases that ship no .sig file.
 */

function normalizeKeyMaterial(value: string): string {
  const trimmed = value.trim().replace(/\\n/g, '\n')
  if (trimmed.includes('-----BEGIN')) return trimmed
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8')
  if (decoded.includes('-----BEGIN')) return decoded
  return trimmed
}

/** Sign manifest bytes with an Ed25519 private key; returns base64 signature. */
export function signReleaseManifest(
  data: string | Buffer,
  privateKeyPem: string,
): string {
  const key = createPrivateKey(normalizeKeyMaterial(privateKeyPem))
  return sign(null, Buffer.from(data), key).toString('base64')
}

/** Verify a base64 Ed25519 signature against any of the given public keys. */
export function verifyReleaseManifestSignature(
  data: string | Buffer,
  signatureBase64: string,
  publicKeyPems: string[],
): boolean {
  const signature = Buffer.from(signatureBase64.trim(), 'base64')
  if (signature.length === 0) return false
  for (const raw of publicKeyPems) {
    try {
      const key = createPublicKey(normalizeKeyMaterial(raw))
      if (verify(null, Buffer.from(data), key, signature)) return true
    } catch {
      // Invalid key material: try the next key.
    }
  }
  return false
}

/** Public keys configured by the user/environment for release verification. */
export function configuredReleasePublicKeys(): string[] {
  const keys: string[] = []
  const pem = process.env.VAPECODE_RELEASE_PUBLIC_KEY_PEM?.trim()
  if (pem) keys.push(pem)
  const file = process.env.VAPECODE_RELEASE_PUBLIC_KEY_FILE?.trim()
  if (file && existsSync(file)) {
    try {
      keys.push(readFileSync(file, 'utf8'))
    } catch {
      // Ignore an unreadable key file.
    }
  }
  return keys
}
