// Gzip request-body encoding for Zen hosts, mirroring OpenCode's
// model-resolver decision (packages/core/src/model-resolver.ts):
// the selected provider canonicalizes to `opencode`/`opencode-go` and the
// final endpoint is https on `opencode.ai` or a subdomain. An explicit
// provider `encoding` setting wins first; OPENCODE_DISABLE_GZIP=1|true
// (and the VAPECODE alias) kill the default. Compression is async zlib
// at level 1 for large bodies and never fails the request: any error or
// empty result falls back to the plain JSON string.
//
// The result is an atomic {body, encoding} pair so callers always align
// the content-encoding header per attempt. Compressed bodies are Buffers
// on purpose: the OpenHop egress replays Buffer/Uint8Array bodies across
// rotations, while a ReadableStream would be single-use.

import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { OpenCodeProviderConfig, ResolvedOpenCodeModel } from '../config.js'

const gzipAsync = promisify(gzip)

export type RequestEncoding = 'gzip' | 'none'

export interface EncodedRequestBody {
  body: Buffer | string
  encoding?: 'gzip'
}

const GZIP_LARGE_BODY_BYTES = 2 * 1024 * 1024

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

/**
 * Provider id that decides Zen eligibility: the provider's canonical id
 * when configured, else the resolved provider id (mirrors the reference
 * `canonical ?? providerID`).
 */
export function zenProviderId(
  providerID: string,
  provider: OpenCodeProviderConfig | undefined,
): string {
  const canonical = (provider as { canonical?: unknown } | undefined)?.canonical
  return typeof canonical === 'string' && canonical.trim()
    ? canonical.trim().toLowerCase()
    : providerID.toLowerCase()
}

function isZenHost(urlString: string): boolean {
  try {
    const url = new URL(urlString)
    if (url.protocol !== 'https:') return false
    return url.hostname === 'opencode.ai' || url.hostname.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

function configuredEncoding(
  provider: OpenCodeProviderConfig | undefined,
): RequestEncoding | undefined {
  if (!provider) return undefined
  const settings = {
    ...(provider.options ?? {}),
    ...(provider.settings ?? {}),
    ...((provider as unknown) as Record<string, any>),
  } as Record<string, any>
  const raw = settings.encoding
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'gzip') return 'gzip'
  if (normalized === 'none') return 'none'
  // 'zstd' is a declared-but-unimplemented value: the user explicitly
  // asked for an encoding we do not send, so honor the intent as plain
  // (never silently gzip a host the user configured for something else).
  if (normalized === 'zstd') return 'none'
  return undefined
}

/**
 * Whether this request should be gzipped. Settings win first; then the
 * kill switches; then the Zen provider+host default.
 */
export function shouldGzipRequest(
  resolved: ResolvedOpenCodeModel,
  endpoint: string,
): boolean {
  const explicit = configuredEncoding(resolved.provider)
  if (explicit === 'gzip') return true
  if (explicit === 'none') return false
  if (
    isTruthyEnv(process.env.OPENCODE_DISABLE_GZIP) ||
    isTruthyEnv(process.env.VAPECODE_DISABLE_GZIP)
  ) {
    return false
  }
  const providerID = zenProviderId(resolved.providerID, resolved.provider)
  if (providerID !== 'opencode' && providerID !== 'openhop' && providerID !== 'opencode-go') return false
  return isZenHost(endpoint)
}

/**
 * Compress a JSON body string when eligible. Returns the plain string
 * unchanged whenever compression is disabled, unavailable, or fails, so
 * callers can always ship `encoded.body` with the matching header.
 */
export async function encodeRequestBody(
  resolved: ResolvedOpenCodeModel,
  endpoint: string,
  json: string,
): Promise<EncodedRequestBody> {
  if (!shouldGzipRequest(resolved, endpoint)) {
    return { body: json }
  }
  try {
    const level = Buffer.byteLength(json, 'utf8') > GZIP_LARGE_BODY_BYTES ? 1 : 6
    const compressed: Buffer = await gzipAsync(Buffer.from(json, 'utf8'), { level })
    if (!compressed || compressed.length === 0) return { body: json }
    return { body: compressed, encoding: 'gzip' }
  } catch {
    return { body: json }
  }
}

