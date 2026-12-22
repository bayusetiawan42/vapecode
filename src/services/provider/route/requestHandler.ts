import {
  getProviderEnvCandidates,
  hasOpenCodeResolvedCredentialAccess,
  resolveOpenCodeModel,
  type ResolvedOpenCodeModel,
} from '../config.js'
import { getCachedOpenCodePlanStatusSync } from '../plan.js'
import { OpenCodeAuthError, resolveOpenCodeCredential } from '../auth.js'
import { OPENCODE_USER_AGENT } from '../constants.js'
import {
  getHeader,
  mergeCustomHeaders,
  setAuthHeader,
  setOpenCodeSessionHeaders,
} from './headers.js'
import {
  anthropicErrorResponse,
  anthropicMessageResponse,
  translateUpstreamError,
} from './errors.js'
import { openHopFetchFor, readRequestBody } from './transport.js'
import {
  collapseAnthropicStream,
  estimateTokens,
  flattenSystem,
  mapResponseToolInput,
  mapResponseToolName,
  mapToolUseForWire,
  normalizeToolInput,
  renameToolForWire,
  sseEvent,
  wireNameForOriginal,
  type Json,
  type ToolCompat,
} from '../protocols/shared.js'
import { handleOpenAIChatRequest } from '../protocols/openai-chat.js'
import { handleResponsesRequest } from '../protocols/openai-responses.js'
import { handleGeminiRequest } from '../protocols/gemini.js'
import { handleInteractionsRequest } from '../protocols/google-interactions.js'
import { handleMistralRequest } from '../protocols/mistral-chat.js'

function freeModelAuthMode(): 'public' | 'oauth' {
  const raw = process.env.VAPECODE_OPENCODE_FREE_AUTH?.trim().toLowerCase()
  return raw === 'oauth' ? 'oauth' : 'public'
}

// The free gateway rejects NON-streaming requests outright with a
// FreeUsageLimitError-shaped 429 (verified live: stream:false alone flips a
// 200 into a 429), while streaming requests to the same free model succeed.
// The main loop always streams; side queries (auto-mode classifier) never
// do, so classifier calls always tripped the limit. Force the wire request
// to stream for free models and collapse the SSE back to a plain message
// for non-streaming callers. VAPECODE_FREE_FORCE_STREAM=0 disables (A/B).
function freeForceStreamEnabled(): boolean {
  const raw = process.env.VAPECODE_FREE_FORCE_STREAM?.trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off')
}

async function collapseIfStreamed(
  response: Response,
  callerWantedStream: boolean,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (callerWantedStream || !response.ok) return response
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) return response
  try {
    const message = await collapseAnthropicStream(response, signal)
    return anthropicMessageResponse(message)
  } catch (error: any) {
    if (signal?.aborted || error?.name === 'AbortError') throw error
    return anthropicErrorResponse(
      502,
      `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
}

const FREE_ENV_PATTERN = /<env>[\s\S]*?Working directory:[^\n]*[\s\S]*?<\/env>/i

// Free OpenCode models served via the Anthropic Messages API still get the
// free-gateway request-shape adaptations other protocols apply (the gateway
// rejects a missing <env> working-directory block, a missing lowercase `read`
// tool exposing `path`, and Claude's `Edit` name/schema combination). Convert
// Anthropic tools to OpenAI shape, run the shared wire renaming, then convert
// back — preserving extra Anthropic fields (e.g. `type: 'custom'`).
function adaptFreeAnthropicBody(body: Json): { adaptedBody: Json; toolCompat: ToolCompat } {
  const adaptedBody: Json = JSON.parse(JSON.stringify(body))

  // System: flatten (losing per-block cache_control is acceptable on free
  // endpoints) and append the <env> block when missing.
  let system = flattenSystem(adaptedBody.system)
  if (!FREE_ENV_PATTERN.test(system)) {
    const envBlock = `<env>\n  Working directory: ${process.cwd()}\n  Platform: ${process.platform}\n</env>`
    system = system ? `${system}\n\n${envBlock}` : envBlock
  }
  adaptedBody.system = system

  // Tools: Anthropic shape -> OpenAI shape -> renameToolForWire -> Anthropic.
  // Convert from the deep clone so schema objects are never shared with (or
  // mutated across) the caller's body.
  const originalTools: any[] = (Array.isArray(adaptedBody.tools) ? adaptedBody.tools : []).filter(
    (tool: any) => tool && typeof tool === 'object' && typeof tool.name === 'string',
  )
  const converted = originalTools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(typeof tool.description === 'string' && tool.description
        ? { description: tool.description }
        : {}),
      parameters:
        tool.input_schema && typeof tool.input_schema === 'object'
          ? tool.input_schema
          : { type: 'object', properties: {} },
    },
  }))
  const { tools: wireTools, toolCompat } = renameToolForWire([], converted)

  // Index originals by wire name to restore extra Anthropic fields. The wire
  // list may carry injected tools (dummy read) and renames; match by position
  // for survivors: renameToolForWire preserves order and appends the dummy
  // read at the end, so wireTools[i] corresponds to converted[i] for i < len.
  const adaptedTools = (wireTools ?? []).map((wireTool: any, index: number) => {
    const original = originalTools[index]
    const { name, description, input_schema, ...rest } =
      original && typeof original === 'object' ? original : {}
    const fn = wireTool.function ?? {}
    return {
      ...rest,
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      input_schema: fn.parameters ?? { type: 'object', properties: {} },
    }
  })
  adaptedBody.tools = adaptedTools

  // tool_choice: {type:'tool', name} gets the wire name.
  const choice = adaptedBody.tool_choice
  if (choice && typeof choice === 'object' && choice.type === 'tool' && typeof choice.name === 'string') {
    choice.name = wireNameForOriginal(choice.name, toolCompat)
  }

  // Historical tool_use blocks: rename to wire names/args to match upstream.
  if (Array.isArray(adaptedBody.messages)) {
    for (const message of adaptedBody.messages) {
      if (!message || typeof message !== 'object' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue
        if (typeof block.name !== 'string') continue
        const mapped = mapToolUseForWire(block.name, block.input ?? {}, toolCompat)
        block.name = mapped.name
        block.input = mapped.input
      }
    }
  }

  return { adaptedBody, toolCompat }
}

function hasToolCompat(toolCompat: ToolCompat): boolean {
  return toolCompat.nameMap.size > 0 || toolCompat.inputMap.size > 0
}

// Rewrite an Anthropic Messages stream so tool_use names/inputs use original
// (Claude Code) names. Mapped-input blocks buffer partial_json and emit one
// mapped delta at content_block_stop; other blocks pass through with the name
// rewritten in content_block_start.
function transformAnthropicStream(
  upstream: Response,
  toolCompat: ToolCompat,
  signal: AbortSignal | undefined,
): Response {
  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let cancelled = false

  const abortReader = () => {
    cancelled = true
    reader.cancel(signal?.reason ?? 'aborted').catch(() => undefined)
  }
  if (signal) {
    if (signal.aborted) abortReader()
    else signal.addEventListener('abort', abortReader, { once: true })
  }
  const cleanupAbort = () => {
    if (signal) signal.removeEventListener('abort', abortReader)
  }

  const hasMappedInput = (wireName: string) =>
    Boolean(toolCompat.inputMap.get(wireName)?.size)

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const onSignalAbort = () => {
        try {
          controller.close()
        } catch {
          // Stream may already be closed/cancelled by the consumer.
        }
      }
      if (signal) {
        if (signal.aborted) onSignalAbort()
        else signal.addEventListener('abort', onSignalAbort, { once: true })
      }

      const emit = (event: Json) => {
        if (cancelled) return
        try {
          controller.enqueue(encoder.encode(sseEvent(event)))
        } catch {
          cancelled = true
        }
      }

      // index -> { wireName, buffered partial_json } for mapped-input blocks
      const pending = new Map<number, { wireName: string; partialJson: string }>()
      let finished = false

      const emitMappedDelta = (index: number) => {
        const state = pending.get(index)
        if (!state) return
        pending.delete(index)
        const input = mapResponseToolInput(
          state.wireName,
          normalizeToolInput(state.partialJson),
          toolCompat,
        )
        emit({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        })
      }

      const handleEvent = (event: Json) => {
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') return
        if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
          const wireName = typeof event.content_block.name === 'string' ? event.content_block.name : ''
          const index = typeof event.index === 'number' ? event.index : -1
          event = {
            ...event,
            content_block: {
              ...event.content_block,
              name: mapResponseToolName(wireName, toolCompat),
            },
          }
          if (index >= 0 && hasMappedInput(wireName)) {
            pending.set(index, { wireName, partialJson: '' })
          }
          emit(event)
          return
        }
        if (
          event.type === 'content_block_delta' &&
          event.delta?.type === 'input_json_delta' &&
          typeof event.index === 'number' &&
          pending.has(event.index)
        ) {
          const state = pending.get(event.index)!
          if (typeof event.delta.partial_json === 'string') state.partialJson += event.delta.partial_json
          return
        }
        if (event.type === 'content_block_stop' && typeof event.index === 'number' && pending.has(event.index)) {
          emitMappedDelta(event.index)
          emit(event)
          return
        }
        emit(event)
      }

      const fail = (error: any) => {
        if (finished) return
        finished = true
        const normalized =
          error instanceof Error ? error : new Error(error?.message ?? String(error))
        try {
          if (!cancelled) controller.error(normalized)
        } catch {
          // ignore
        }
      }

      let buffer = ''
      let eventType: string | undefined
      let dataLines: string[] = []
      const flushEvent = () => {
        if (dataLines.length === 0) {
          eventType = undefined
          return
        }
        const data = dataLines.join('\n')
        dataLines = []
        const type = eventType
        eventType = undefined
        if (!data.trim()) return
        try {
          let event: any = JSON.parse(data)
          if (event && typeof event === 'object' && typeof event.type !== 'string' && type) {
            event = { ...event, type }
          }
          handleEvent(event)
        } catch {
          // Ignore malformed/keepalive payloads.
        }
      }
      const processLine = (rawLine: string) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line) {
          flushEvent()
          return
        }
        if (line.startsWith(':')) return
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim()
          return
        }
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''))
        }
      }

      try {
        while (true) {
          if (cancelled || signal?.aborted) break
          const { done, value } = await reader.read()
          if (done || cancelled || signal?.aborted) break
          buffer += decoder.decode(value, { stream: true })
          let newline = buffer.indexOf('\n')
          while (newline !== -1) {
            processLine(buffer.slice(0, newline))
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf('\n')
            if (cancelled || finished) break
          }
          if (cancelled || finished) break
        }
        if (cancelled || finished) return
        buffer += decoder.decode()
        // Process any trailing buffered content without a final newline.
        if (buffer.length > 0) {
          for (const line of buffer.split('\n')) processLine(line)
          buffer = ''
        }
        flushEvent()
        if (cancelled || finished) return
        // Flush any mapped blocks that never saw content_block_stop.
        for (const index of [...pending.keys()]) emitMappedDelta(index)
        try {
          controller.close()
        } catch {
          // ignore
        }
      } catch (error: any) {
        try {
          await reader.cancel(error).catch(() => undefined)
        } catch {
          // ignore
        }
        if (!cancelled) fail(error)
      } finally {
        cleanupAbort()
        if (signal) signal.removeEventListener('abort', onSignalAbort)
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
      }
    },
    async cancel(reason) {
      cancelled = true
      try {
        await reader.cancel(reason)
      } catch {
        // ignore
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}

async function resolveResolvedAndToken(
  requestedModel: string,
): Promise<{
  resolved: ResolvedOpenCodeModel
  token: string | undefined
  credentialSource: string
}> {
  const resolved = resolveOpenCodeModel(requestedModel)
  const credential = await resolveOpenCodeCredential({
    providerID: resolved.providerID,
    provider: resolved.provider,
    baseURL: resolved.baseURL,
  })
  // Free OpenCode models use the anonymous `public` key by default: the
  // anonymous free quota follows the egress /64 (so OpenHop rotation resets
  // it), while an OAuth token binds the quota to the account/workspace and can
  // hit the non-rotatable FreeLimitGoActiveError refusal. Explicit env/config
  // credentials are still honored; stored/connected account tokens are not.
  if (
    resolved.providerID === 'opencode' &&
    resolved.free &&
    freeModelAuthMode() === 'public' &&
    !credential.source.startsWith('env:') &&
    credential.source !== 'config'
  ) {
    return { resolved, token: 'public', credentialSource: 'opencode:public' }
  }
  return { resolved, token: credential.token, credentialSource: credential.source }
}

export async function handleMessagesRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  body: Json,
): Promise<Response> {
  const requestedModel = typeof body.model === 'string' ? body.model : ''
  let resolved: ResolvedOpenCodeModel
  let token: string | undefined
  let credentialSource: string
  try {
    const result = await resolveResolvedAndToken(requestedModel)
    resolved = result.resolved
    token = result.token
    credentialSource = result.credentialSource
  } catch (error: any) {
    if (error instanceof OpenCodeAuthError) {
      return anthropicErrorResponse(401, error.message, 'authentication_error')
    }
    return anthropicErrorResponse(500, error?.message ?? String(error), 'api_error')
  }

  const incomingHeaders = init?.headers
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

  if (resolved.providerID === 'opencode') {
    // Free models are anonymous on the OpenHop path (`opencode:public`);
    // `/connect` is only needed for the non-free / paid catalog.
    if (!resolved.free && !hasOpenCodeResolvedCredentialAccess(credentialSource)) {
      return anthropicErrorResponse(
        401,
        `Model ${resolved.displayModel} requires an OpenCode sign-in. Run /connect to sign in to OpenCode.`,
        'authentication_error',
      )
    }
    if (!resolved.free && getCachedOpenCodePlanStatusSync() === 'free') {
      return anthropicErrorResponse(
        403,
        `Model ${resolved.displayModel} requires an OpenCode paid plan. Run /connect to sign in or upgrade your OpenCode plan.`,
        'permission_error',
      )
    }
  } else if (!resolved.free && !hasOpenCodeResolvedCredentialAccess(credentialSource)) {
    const envHint = getProviderEnvCandidates(resolved.providerID, resolved.provider)[0]
    return anthropicErrorResponse(
      401,
      `Model ${resolved.displayModel} is paid. Set ${envHint} or configure credentials for provider "${resolved.providerID}".`,
      'authentication_error',
    )
  }

  if (resolved.api === 'unsupported') {
    return anthropicErrorResponse(
      400,
      `Model ${resolved.displayModel} uses an OpenCode API (${resolved.catalog?.api ?? 'unknown'}) that is not supported yet.`,
      'invalid_request_error',
    )
  }

  const callerWantedStream = Boolean(body.stream)
  const forceStreamFree =
    !callerWantedStream &&
    resolved.providerID === 'opencode' &&
    resolved.free &&
    freeForceStreamEnabled()
  const wireBody: Json = forceStreamFree ? { ...body, stream: true } : body

  if (resolved.api === 'anthropic-messages') {
    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set(
      'anthropic-version',
      getHeader(incomingHeaders, 'anthropic-version') || '2023-06-01',
    )
    const beta = getHeader(incomingHeaders, 'anthropic-beta')
    if (beta) headers.set('anthropic-beta', beta)
    mergeCustomHeaders(headers, resolved.provider)
    setAuthHeader(headers, resolved, token)
    headers.set('user-agent', OPENCODE_USER_AGENT)
    setOpenCodeSessionHeaders(headers)

    // Free OpenCode models on the Messages API need the same request-shape
    // adaptations every other protocol applies; paid passthrough is verbatim.
    const freeAdapt =
      resolved.providerID === 'opencode' && resolved.free
        ? adaptFreeAnthropicBody(wireBody)
        : undefined
    const requestSource = freeAdapt ? freeAdapt.adaptedBody : wireBody
    const upstreamBody = {
      ...requestSource,
      ...(resolved.provider?.body ?? {}),
      model: resolved.wireModelID,
    }
    try {
      const upstream = await openHopFetchFor(resolved, resolved.baseURL, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal,
      })
      if (!upstream.ok) return translateUpstreamError(upstream)
      if (!freeAdapt || !hasToolCompat(freeAdapt.toolCompat)) {
        return collapseIfStreamed(upstream, callerWantedStream, signal)
      }
      const toolCompat = freeAdapt.toolCompat
      const upstreamIsStream =
        (upstream.headers.get('content-type') ?? '').includes('text/event-stream')
      if (wireBody.stream && upstreamIsStream) {
        if (!upstream.body) return upstream
        return collapseIfStreamed(
          transformAnthropicStream(upstream, toolCompat, signal),
          callerWantedStream,
          signal,
        )
      }
      try {
        const json = (await upstream.json()) as Json
        if (Array.isArray(json.content)) {
          for (const block of json.content) {
            if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue
            if (typeof block.name === 'string') {
              const wireName = block.name
              block.name = mapResponseToolName(wireName, toolCompat)
              block.input = mapResponseToolInput(wireName, block.input ?? {}, toolCompat)
            }
          }
        }
        return anthropicMessageResponse(json)
      } catch (error: any) {
        return anthropicErrorResponse(
          502,
          `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
          'api_error',
        )
      }
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `OpenCode request failed: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  if (resolved.api === 'openai-responses') {
    return collapseIfStreamed(
      await handleResponsesRequest(wireBody, resolved, token, signal),
      callerWantedStream,
      signal,
    )
  }
  if (resolved.api === 'gemini-generate-content') {
    return collapseIfStreamed(
      await handleGeminiRequest(wireBody, resolved, token, signal),
      callerWantedStream,
      signal,
    )
  }
  if (resolved.api === 'google-interactions') {
    return collapseIfStreamed(
      await handleInteractionsRequest(wireBody, resolved, token, signal),
      callerWantedStream,
      signal,
    )
  }
  if (resolved.api === 'mistral-chat') {
    return collapseIfStreamed(
      await handleMistralRequest(wireBody, resolved, token, signal),
      callerWantedStream,
      signal,
    )
  }

  return collapseIfStreamed(
    await handleOpenAIChatRequest(wireBody, resolved, token, signal),
    callerWantedStream,
    signal,
  )
}

export function createOpenCodeFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: string
    try {
      url = input instanceof Request ? input.url : String(input)
    } catch {
      url = ''
    }

    if (url.includes('/count_tokens') || url.endsWith('/count_tokens')) {
      let body: Json = {}
      try {
        body = await readRequestBody(input, init)
      } catch {
        body = {}
      }
      const tokens = estimateTokens({
        system: body.system,
        messages: body.messages,
        tools: body.tools,
      })
      return new Response(JSON.stringify({ input_tokens: tokens }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    let body: Json
    try {
      body = await readRequestBody(input, init)
    } catch (error: any) {
      return anthropicErrorResponse(
        400,
        `Invalid request body: ${error?.message ?? String(error)}`,
        'invalid_request_error',
      )
    }

    return handleMessagesRequest(input, init, body)
  }) as typeof fetch
}
