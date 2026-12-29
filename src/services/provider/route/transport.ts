import type { ResolvedOpenCodeModel } from '../config.js'
import { openHopFetch, type OpenHopFetchInit } from '../../openhop/egress.js'
import { encodeRequestBody } from './encoding.js'
import { buildProtocolHeaders, setOpenCodeSessionHeaders } from './headers.js'
import { anthropicErrorResponse } from './errors.js'
import { NINEROUTER_PROVIDER_ID, formatNineRouterUnavailableError } from '../ninerouter.js'
import { addFreebuffDeviceHeaders, getFreebuffCatalogCache } from '../../freebuff/api.js'

type Json = Record<string, any>

export function openHopFetchFor(
  resolved: ResolvedOpenCodeModel,
  url: string,
  init: OpenHopFetchInit,
): Promise<Response> {
  if (!resolved.free || !resolved.freeEligible) return fetch(url, init)
  return openHopFetch(url, {
    ...init,
    refreshHeaders: headers => setOpenCodeSessionHeaders(headers),
  })
}

export async function postProtocolRequest(
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  payload: Json,
  signal: AbortSignal | undefined,
  endpointOverride?: string,
): Promise<Response> {
  const headers = buildProtocolHeaders(undefined, resolved, token)
  const endpoint = endpointOverride ?? resolved.baseURL
  // Zen gzip: compress before the OpenHop branch so the decision is
  // independent of free/freeEligible; the compressed Buffer stays
  // replayable across egress rotations. The encoding header is set
  // only when compression actually happened; an explicit user header
  // never survives a plain fallback.
  const encoded = await encodeRequestBody(resolved, endpoint, JSON.stringify(payload))
  if (encoded.encoding === 'gzip') headers.set('content-encoding', 'gzip')
  else headers.delete('content-encoding')
  if (resolved.providerID === 'freebuff' && token) {
    await addFreebuffDeviceHeaders(headers, token, {
      method: 'POST',
      url: endpoint,
      body: encoded.body,
      fetchId: getFreebuffCatalogCache()?.fetchId,
    })
  }
  try {
    return await openHopFetchFor(resolved, endpoint, {
      method: 'POST',
      headers,
      body: encoded.body,
      signal,
    })
  } catch (error: any) {
    if (error?.name === 'AbortError' || signal?.aborted) {
      // User abort (Esc). Must propagate as an abort, NOT as an HTTP 499
      // response: the Anthropic SDK maps a thrown AbortError to
      // APIUserAbortError, which claude.ts swallows silently. Returning a
      // 499 response instead surfaces as a visible "API Error: 499" and
      // blocks the REPL auto-restore/rewind of the interrupted prompt.
      throw abortError(signal?.reason)
    }
    const message =
      resolved.providerID === NINEROUTER_PROVIDER_ID
        ? formatNineRouterUnavailableError(endpoint, error)
        : `OpenCode request failed: ${error?.message ?? String(error)}`
    throw new ProtocolRequestError(502, message)
  }
}

/** Build an `AbortError` (preserving the signal reason when available) so
 * callers detect user aborts via `error.name === 'AbortError'`. */
export function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

/** True when an error represents a user-initiated abort. */
export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.message.toLowerCase().includes('aborted'))
  )
}

export class ProtocolRequestError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
  toResponse(): Response {
    return anthropicErrorResponse(this.status, this.message, 'api_error')
  }
}

export async function readSSEPayloads(
  upstream: Response,
  onPayload: (payload: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = upstream.body?.getReader()
  if (!reader) return
  if (signal?.aborted) {
    await reader.cancel(signal.reason).catch(() => undefined)
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
    return
  }
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines: string[] = []
  const dispatch = () => {
    if (dataLines.length === 0) return
    const data = dataLines.join('\n')
    dataLines = []
    if (data) onPayload(data)
  }
  const handleLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''))
    }
  }
  try {
    while (true) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done || signal?.aborted) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        handleLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    }
    if (!signal?.aborted) {
      buffer += decoder.decode()
      if (buffer.length > 0) {
        for (const line of buffer.split('\n')) handleLine(line)
      }
      dispatch()
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
}

export async function readRequestBody(input: RequestInfo | URL, init?: RequestInit): Promise<Json> {
  const body = init?.body
  if (typeof body === 'string') return JSON.parse(body || '{}')
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    return JSON.parse(Buffer.from(body as any).toString('utf8') || '{}')
  }
  if (body && typeof (body as any).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8') || '{}')
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    const text = await input.clone().text()
    return JSON.parse(text || '{}')
  }
  if (input instanceof URL) {
    return {}
  }
  return {}
}
