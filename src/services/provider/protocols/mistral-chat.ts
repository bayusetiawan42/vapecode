import type { ResolvedOpenCodeModel } from '../config.js'
import {
  type Json,
  type ToolCompat,
  type ProtocolSink,
  createToolId,
  normalizeToolInput,
  mapToolUseForWire,
  prepareWireTools,
  getSystemWithEnv,
  parseToolResultContent,
  stringifyToolResultContent,
  toolResultMediaDataUrl,
  wireNameForOriginal,
  mapAnthropicToolChoiceName,
  requestedEffortFromBody,
  thinkingBudgetEffort,
  protocolSSEResponse,
  createCollectorSink,
  sseEvent,
} from './shared.js'
import {
  anthropicErrorResponse,
  readNonStreamResponse,
  translateUpstreamError,
} from '../route/errors.js'
import {
  isAbortError,
  postProtocolRequest,
  ProtocolRequestError,
  readSSEPayloads,
} from '../route/transport.js'
import { mergeUsage } from '../route/usage.js'

// ---------------------------------------------------------------------------
// Mistral chat API
// ---------------------------------------------------------------------------

export const MISTRAL_TOOL_ID_VALID = /^[A-Za-z0-9]{9}$/

export function hashMistralToolId(value: string): string {
  const hash = (seed: number) => {
    let result = seed
    for (const char of value) result = Math.imul(result ^ char.charCodeAt(0), 16777619)
    return (result >>> 0).toString(36)
  }
  return `${hash(2166136261).padStart(7, '0')}${hash(2246822519).padStart(7, '0')}`.slice(-9)
}

export function createMistralToolIdNormalizer(ids: string[]): (id: string) => string {
  const used = new Set(ids.filter((id) => MISTRAL_TOOL_ID_VALID.test(id)))
  const normalized = new Map<string, string>()
  let emptyCounter = 0
  return (id: string) => {
    const key = id || `__empty_${emptyCounter++}`
    if (id && MISTRAL_TOOL_ID_VALID.test(id)) return id
    const previous = normalized.get(key)
    if (previous) return previous
    let attempt = 0
    let candidate = hashMistralToolId(key)
    while (used.has(candidate)) candidate = hashMistralToolId(`${key}:${++attempt}`)
    used.add(candidate)
    normalized.set(key, candidate)
    return candidate
  }
}

export function blockToDataUrl(block: any): string | undefined {
  const source = block?.source
  if (source?.type === 'base64' && source.data) {
    return `data:${source.media_type || 'image/png'};base64,${source.data}`
  }
  if (source?.type === 'url' && source.url) return source.url
  return undefined
}

export function buildMistralRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const messages: any[] = []
  const system = getSystemWithEnv(body, resolved)
  if (system) messages.push({ role: 'system', content: system })

  const sourceMessages = Array.isArray(body.messages) ? body.messages : []
  const allIds: string[] = []
  const toolNamesById = new Map<string, string>()
  for (const message of sourceMessages) {
    if (!message || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if ((block?.type === 'tool_use' || block?.type === 'tool_result') && block.id) allIds.push(block.id)
      if (block?.type === 'tool_result' && block.tool_use_id) allIds.push(block.tool_use_id)
      if (block?.type === 'tool_use' && block.id) toolNamesById.set(block.id, block.name ?? '')
    }
  }
  const normalizeId = createMistralToolIdNormalizer(allIds)

  for (const message of sourceMessages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    if (role === 'user') {
      const contentParts: any[] = []
      const toolMessages: any[] = []
      const pushText = (text: string) => contentParts.push({ type: 'text', text })
      if (typeof content === 'string') {
        if (content.length) pushText(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'string') {
            pushText(block)
            continue
          }
          if (!block || typeof block !== 'object') continue
          if (block.type === 'text' && typeof block.text === 'string') {
            pushText(block.text)
          } else if (block.type === 'image') {
            const url = blockToDataUrl(block)
            if (url) contentParts.push({ type: 'image_url', image_url: url })
          } else if (block.type === 'document') {
            const url = blockToDataUrl(block)
            if (url) contentParts.push({ type: 'document_url', document_url: url })
            else {
              const text = stringifyToolResultContent(block.content ?? block.source)
              if (text) pushText(text)
            }
          } else if (block.type === 'tool_result') {
            const callId = block.tool_use_id ?? block.toolUseId ?? ''
            const originalName = toolNamesById.get(callId) ?? 'tool'
            const wireName = wireNameForOriginal(originalName, toolCompat)
            const parsed = parseToolResultContent(block.content)
            let contentValue: any = parsed.text
            if (parsed.media.length > 0) {
              const items: any[] = []
              if (parsed.text) items.push({ type: 'text', text: parsed.text })
              for (const media of parsed.media) {
                const url = toolResultMediaDataUrl(media)
                const mediaType = media.mediaType.toLowerCase()
                if (mediaType.startsWith('image/')) {
                  items.push({ type: 'image_url', image_url: url })
                } else if (mediaType === 'application/pdf') {
                  items.push({ type: 'document_url', document_url: url })
                }
              }
              contentValue = items.length > 0 ? items : parsed.text
            }
            toolMessages.push({
              role: 'tool',
              tool_call_id: normalizeId(callId),
              name: wireName,
              content: contentValue,
            })
          }
        }
      }
      for (const toolMessage of toolMessages) messages.push(toolMessage)
      if (contentParts.length > 0) {
        const allText = contentParts.every((part) => part.type === 'text')
        messages.push({
          role: 'user',
          content: allText ? contentParts.map((part) => part.text).join('') : contentParts,
        })
      }
      continue
    }

    const textParts: string[] = []
    const toolCalls: any[] = []
    if (typeof content === 'string') {
      if (content.length) textParts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          textParts.push(block)
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          // Assistant reasoning is provider-internal and must not replay as text.
        } else if (block.type === 'tool_use') {
          const mapped = mapToolUseForWire(
            block.name ?? '',
            normalizeToolInput(block.input),
            toolCompat,
          )
          toolCalls.push({
            id: normalizeId(block.id || createToolId()),
            type: 'function',
            function: {
              name: mapped.name,
              arguments: JSON.stringify(mapped.input ?? {}),
            },
          })
        }
      }
    }
    if (textParts.length === 0 && toolCalls.length === 0) continue
    const assistantMessage: any = {
      role: 'assistant',
      content: textParts.join(''),
    }
    if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls
    messages.push(assistantMessage)
  }

  const trailing = messages[messages.length - 1]
  if (trailing?.role === 'assistant' && !trailing.tool_calls) {
    trailing.prefix = true
  }

  const request: Json = {
    model: resolved.wireModelID,
    messages,
    stream: Boolean(body.stream),
  }
  if (typeof body.max_tokens === 'number') request.max_tokens = body.max_tokens
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    request.stop = body.stop_sequences
  }
  if (tools && tools.length > 0) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.function.name,
        description: tool.function.description ?? '',
        parameters: tool.function.parameters ?? { type: 'object', properties: {} },
        strict: false,
      },
    }))
    const choice = body.tool_choice
    if (choice && typeof choice === 'object') {
      const type = (choice as any).type
      if (type === 'auto') request.tool_choice = 'auto'
      else if (type === 'any') request.tool_choice = 'any'
      else if (type === 'none') request.tool_choice = 'none'
      else if (type === 'tool') {
        const name = mapAnthropicToolChoiceName(choice, toolCompat)
        if (name) request.tool_choice = { type: 'function', function: { name } }
      }
    } else if (typeof choice === 'string') {
      request.tool_choice = choice === 'required' ? 'any' : choice
    }
    if ((body.tool_choice as any)?.disable_parallel_tool_use === true) {
      request.parallel_tool_calls = false
    }
  }
  const mistralEffort = requestedEffortFromBody(body) ?? thinkingBudgetEffort(body)
  if (mistralEffort) {
    request.reasoning_effort = mistralEffort
  }
  const extraBody = resolved.provider?.body
  if (extraBody && typeof extraBody === 'object') {
    return { request: { ...request, ...extraBody }, toolCompat }
  }
  return { request, toolCompat }
}

export interface MistralParserState {
  finishReason?: string
  hasToolCalls: boolean
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  tools: Map<number | string, { id: string; name: string; args: string; started: boolean }>
  latestToolKey?: number | string
  normalizeId: (id: string) => string
  done: boolean
  failed: boolean
}

export function mistralUsage(usage: any): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } {
  if (!usage || typeof usage !== 'object') return {}
  const input = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined
  const reported =
    typeof usage.num_cached_tokens === 'number'
      ? usage.num_cached_tokens
      : typeof usage.prompt_tokens_details?.cached_tokens === 'number'
        ? usage.prompt_tokens_details.cached_tokens
        : typeof usage.prompt_token_details?.cached_tokens === 'number'
          ? usage.prompt_token_details.cached_tokens
          : undefined
  const output = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined
  return {
    input,
    output,
    cacheRead:
      reported !== undefined && input !== undefined
        ? Math.max(0, Math.min(input, reported))
        : undefined,
  }
}

export function mistralFinishReason(reason: string | undefined, hasToolCalls: boolean): string {
  switch (reason) {
    case 'length':
    case 'model_length':
      return 'max_tokens'
    case 'tool_calls':
      return 'tool_use'
    case 'stop':
      return hasToolCalls ? 'tool_use' : 'end_turn'
    case 'content_filter':
      return 'end_turn'
    default:
      return hasToolCalls ? 'tool_use' : 'end_turn'
  }
}

// Feed Mistral reasoning/thinking payloads (strings, arrays of text parts, or
// single objects) exclusively into thinking blocks, never visible text.
function pushMistralThinking(sink: ProtocolSink, value: unknown): void {
  if (typeof value === 'string') {
    if (value) sink.thinking(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        if (item) sink.thinking(item)
        continue
      }
      if (!item || typeof item !== 'object') continue
      if (typeof item.text === 'string') {
        if (item.text) sink.thinking(item.text)
      } else if (typeof item.thinking === 'string') {
        if (item.thinking) sink.thinking(item.thinking)
      }
    }
    return
  }
  if (value && typeof value === 'object') {
    const obj = value as any
    if (typeof obj.text === 'string') {
      if (obj.text) sink.thinking(obj.text)
    } else if (typeof obj.thinking === 'string') {
      if (obj.thinking) sink.thinking(obj.thinking)
    }
  }
}

export function processMistralContent(
  sink: ProtocolSink,
  content: unknown,
): void {
  if (typeof content === 'string') {
    if (content) sink.text(content)
    return
  }
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text) sink.text(part.text)
    } else if (part.type === 'thinking') {
      pushMistralThinking(sink, part.thinking)
      if (typeof part.thinking !== 'string' && !Array.isArray(part.thinking)) {
        // Some providers expose thinking as `.text`/`.reasoning` on the part.
        if (typeof part.text === 'string' && part.text) sink.thinking(part.text)
        else if (typeof part.reasoning === 'string' && part.reasoning) sink.thinking(part.reasoning)
      }
    } else if (part.type === 'reasoning' || part.type === 'thought') {
      if (typeof part.text === 'string') {
        if (part.text) sink.thinking(part.text)
      } else if (typeof part.reasoning === 'string') {
        if (part.reasoning) sink.thinking(part.reasoning)
      } else if (typeof part.thinking === 'string') {
        if (part.thinking) sink.thinking(part.thinking)
      } else if (part.reasoning != null) {
        pushMistralThinking(sink, part.reasoning)
      } else if (part.thinking != null) {
        pushMistralThinking(sink, part.thinking)
      }
    }
  }
}

export function processMistralChunk(chunk: any, sink: ProtocolSink, state: MistralParserState): void {
  if (!chunk || typeof chunk !== 'object') return
  if (chunk.error) {
    const message =
      (typeof chunk.error?.message === 'string' && chunk.error.message) ||
      (typeof chunk.error === 'string' && chunk.error) ||
      'Mistral provider error'
    state.failed = true
    sink.fail(message)
    return
  }
  if (chunk.usage && typeof chunk.usage === 'object') {
    state.usage = mergeUsage(state.usage, mistralUsage(chunk.usage))
  }
  const choice = chunk.choices?.[0]
  if (!choice) return
  const delta = choice.delta ?? choice.message ?? {}

  // Reasoning can arrive under several Mistral/OpenRouter-style field names.
  for (const field of ['reasoning_content', 'reasoning', 'thinking', 'thoughts'] as const) {
    if (delta[field] != null) {
      pushMistralThinking(sink, delta[field])
      break
    }
  }

  if (delta.content != null) processMistralContent(sink, delta.content)
  const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
  if (toolDeltas.length > 0) {
    for (let position = 0; position < toolDeltas.length; position += 1) {
      const toolDelta = toolDeltas[position]
      if (!toolDelta || typeof toolDelta !== 'object') continue
      const rawId =
        typeof toolDelta.id === 'string' && toolDelta.id.trim() && toolDelta.id.trim() !== 'null'
          ? toolDelta.id.trim()
          : undefined
      let index: number | string
      if (typeof toolDelta.index === 'number' && Number.isFinite(toolDelta.index)) {
        index = toolDelta.index
      } else if (rawId !== undefined) {
        index = `id:${rawId}`
      } else if (toolDeltas.length === 1 && state.latestToolKey !== undefined) {
        index = state.latestToolKey
      } else {
        index = `pos:${position}`
      }
      let entry = state.tools.get(index)
      if (!entry) {
        entry = {
          id: state.normalizeId(rawId ?? `generated:${String(index)}`),
          name: '',
          args: '',
          started: false,
        }
        state.tools.set(index, entry)
      } else if (rawId !== undefined) {
        entry.id = state.normalizeId(rawId)
      }
      state.latestToolKey = index
      if (typeof toolDelta.function?.name === 'string' && toolDelta.function.name) {
        entry.name = toolDelta.function.name
      }
      const rawArgs = toolDelta.function?.arguments ?? toolDelta.arguments
      if (typeof rawArgs === 'string') entry.args += rawArgs
      else if (rawArgs && typeof rawArgs === 'object') entry.args += JSON.stringify(rawArgs)
      if (entry.name && !entry.started) {
        entry.started = true
        state.hasToolCalls = true
        sink.toolStart(`mistral-tool-${String(index)}`, entry.id, entry.name)
      }
      if (entry.started && entry.args) {
        sink.toolArgs(`mistral-tool-${String(index)}`, entry.args)
        entry.args = ''
      }
    }
  }
  if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
    state.finishReason = choice.finish_reason
    if (choice.finish_reason === 'error' || choice.finish_reason === 'network_error') {
      state.failed = true
      sink.fail(
        (typeof choice.error?.message === 'string' && choice.error.message) ||
          `Mistral stream ended with ${choice.finish_reason}`,
      )
    }
  }
}

export function finalizeMistralState(sink: ProtocolSink, state: MistralParserState): void {
  if (state.failed) return
  for (const [index, entry] of state.tools) {
    if (!entry.name) continue
    if (!entry.started) {
      entry.started = true
      state.hasToolCalls = true
      sink.toolStart(`mistral-tool-${String(index)}`, entry.id, entry.name)
      if (entry.args) sink.toolArgs(`mistral-tool-${String(index)}`, entry.args)
      entry.args = ''
    }
    sink.toolDone(`mistral-tool-${String(index)}`)
  }
  state.tools.clear()
  sink.finish(
    mistralFinishReason(state.finishReason, state.hasToolCalls),
    state.usage,
  )
}

function mistralJsonToSSE(
  json: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
  normalizeId: (id: string) => string,
): Response {
  const collector = createCollectorSink(resolved, requestedModel, toolCompat)
  const state: MistralParserState = {
    hasToolCalls: false,
    usage: {},
    tools: new Map(),
    normalizeId,
    done: false,
    failed: false,
  }
  const choice = json?.choices?.[0]
  const message = choice?.message ?? {}
  const nonStream: Json = {
    choices: [{ delta: message, finish_reason: choice?.finish_reason }],
    usage: json?.usage,
  }
  processMistralChunk(nonStream, collector, state)
  if (state.failed) {
    throw new Error(json?.error?.message || 'Mistral request failed')
  }
  const message2 = collector.build(
    mistralFinishReason(state.finishReason, state.hasToolCalls),
    state.usage,
  )
  let out = sseEvent({
    type: 'message_start',
    message: {
      ...message2,
      content: [],
      stop_reason: null,
      usage: { ...message2.usage, output_tokens: 0 },
    },
  })
  let index = 0
  for (const block of message2.content) {
    if (block.type === 'text') {
      out += sseEvent({
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      })
      if (block.text) {
        out += sseEvent({
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: block.text },
        })
      }
    } else if (block.type === 'thinking') {
      out += sseEvent({
        type: 'content_block_start',
        index,
        content_block: { type: 'thinking', thinking: '' },
      })
      if (block.thinking) {
        out += sseEvent({
          type: 'content_block_delta',
          index,
          delta: { type: 'thinking_delta', thinking: block.thinking },
        })
      }
    } else if (block.type === 'tool_use') {
      out += sseEvent({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      })
      out += sseEvent({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
      })
    } else {
      continue
    }
    out += sseEvent({ type: 'content_block_stop', index })
    index += 1
  }
  out += sseEvent({
    type: 'message_delta',
    delta: { stop_reason: message2.stop_reason, stop_sequence: null },
    usage: {
      input_tokens: message2.usage.input_tokens,
      output_tokens: message2.usage.output_tokens,
      cache_read_input_tokens: message2.usage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: message2.usage.cache_creation_input_tokens ?? 0,
    },
  })
  out += sseEvent({ type: 'message_stop' })
  return new Response(out, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}

export async function handleMistralRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { request, toolCompat } = buildMistralRequest(body, resolved)
  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel
  let upstream: Response
  try {
    upstream = await postProtocolRequest(resolved, token, request, signal)
  } catch (error: any) {
    // User abort: rethrow so the SDK sees AbortError (not a 499 response).
    if (isAbortError(error) || signal?.aborted) throw error
    if (error instanceof ProtocolRequestError) return error.toResponse()
    return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
  }
  if (!upstream.ok) return translateUpstreamError(upstream)

  const ids: string[] = []
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block.id) ids.push(block.id)
    }
  }
  const normalizeId = createMistralToolIdNormalizer(ids)

  if (!body.stream) {
    return readNonStreamResponse(upstream, (json) => {
      const collector = createCollectorSink(resolved, requestedModel, toolCompat)
      const state: MistralParserState = {
        hasToolCalls: false,
        usage: {},
        tools: new Map(),
        normalizeId,
        done: false,
        failed: false,
      }
      // Non-streaming response has choices[0].message instead of choices[0].delta.
      const choice = json?.choices?.[0]
      const message = choice?.message ?? {}
      const nonStream: Json = {
        choices: [{ delta: message, finish_reason: choice?.finish_reason }],
        usage: json?.usage,
      }
      processMistralChunk(nonStream, collector, state)
      finalizeMistralState(collector, state)
      return collector.build(
        mistralFinishReason(state.finishReason, state.hasToolCalls),
        state.usage,
      )
    })
  }

  const contentType = upstream.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    try {
      const json = await upstream.json()
      return mistralJsonToSSE(json, resolved, requestedModel, toolCompat, normalizeId)
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }
  if (!upstream.body) {
    return anthropicErrorResponse(502, 'OpenCode returned an empty response body.', 'api_error')
  }

  return protocolSSEResponse(
    async (sink, streamSignal) => {
      const state: MistralParserState = {
        hasToolCalls: false,
        usage: {},
        tools: new Map(),
        normalizeId,
        done: false,
        failed: false,
      }
      let sawDone = false
      await readSSEPayloads(
        upstream,
        (payload) => {
          if (sawDone) return
          if (payload.trim() === '[DONE]') {
            sawDone = true
            return
          }
          try {
            const chunk = JSON.parse(payload)
            processMistralChunk(chunk, sink, state)
          } catch {
            // ignore malformed keep-alive lines
          }
        },
        streamSignal,
      )
      if (streamSignal.aborted) return
      if (state.failed) return
      if (state.finishReason === undefined) {
        sink.fail('OpenCode stream ended before completion.')
        return
      }
      finalizeMistralState(sink, state)
    },
    resolved,
    requestedModel,
    toolCompat,
    signal,
  )
}
