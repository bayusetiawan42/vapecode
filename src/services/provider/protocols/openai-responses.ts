import type { ResolvedOpenCodeModel } from '../config.js'
import {
  type Json,
  type ToolCompat,
  type ProtocolSink,
  createToolId,
  normalizeToolInput,
  mapToolUseForWire,
  mapAnthropicToolChoiceName,
  prepareWireTools,
  getSystemWithEnv,
  parseToolResultContent,
  toolResultMediaDataUrl,
  stringifyToolResultContent,
  sseEvent,
  requestedEffortFromBody,
  thinkingBudgetEffort,
  protocolSSEResponse,
  createCollectorSink,
  freeModelAdaptations,
} from './shared.js'
import {
  anthropicErrorResponse,
  readNonStreamResponse,
  translateUpstreamError,
} from '../route/errors.js'
import { isAbortError, postProtocolRequest, readSSEPayloads } from '../route/transport.js'
import { mergeUsage } from '../route/usage.js'

// ---------------------------------------------------------------------------
// OpenAI Responses API
// ---------------------------------------------------------------------------

export type ResponsesUsage = {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export function mapResponsesUsage(usage: any): ResponsesUsage {
  if (!usage || typeof usage !== 'object') return {}
  const details = usage.input_tokens_details ?? {}
  return {
    input: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
    output: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
    cacheRead: typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined,
    cacheWrite: typeof details.cache_write_tokens === 'number' ? details.cache_write_tokens : undefined,
  }
}

export function responsesStopReason(
  status: string | undefined,
  incompleteReason: string | undefined,
  hasToolCalls: boolean,
): string {
  if (incompleteReason === 'max_output_tokens') return 'max_tokens'
  if (incompleteReason === 'content_filter') return 'end_turn'
  if (incompleteReason === 'reasoning_deadline_exceeded') {
    return hasToolCalls ? 'tool_use' : 'end_turn'
  }
  if (status === 'incomplete') return hasToolCalls ? 'tool_use' : 'end_turn'
  return hasToolCalls ? 'tool_use' : 'end_turn'
}

export function buildResponsesRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const input: any[] = []
  const system = getSystemWithEnv(body, resolved)
  if (system) {
    input.push({ type: 'message', role: 'developer', content: system })
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    if (role === 'user') {
      const parts: any[] = []
      const pushText = (text: string) => parts.push({ type: 'input_text', text })
      const pushImage = (block: any) => {
        const source = block?.source
        if (!source) return
        if (source.type === 'base64' && source.data) {
          parts.push({
            type: 'input_image',
            image_url: `data:${source.media_type || 'image/png'};base64,${source.data}`,
          })
        } else if (source.type === 'url' && source.url) {
          parts.push({ type: 'input_image', image_url: source.url })
        }
      }
      const toolOutputs: any[] = []
      if (typeof content === 'string') {
        if (content.length) pushText(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'string') {
            pushText(block)
            continue
          }
          if (!block || typeof block !== 'object') continue
          if (block.type === 'tool_result') {
            const callId = block.tool_use_id ?? block.toolUseId ?? ''
            const parsed = parseToolResultContent(block.content)
            if (parsed.media.length === 0) {
              toolOutputs.push({
                type: 'function_call_output',
                call_id: callId,
                output: parsed.text,
              })
            } else {
              const output: any[] = []
              if (parsed.text) output.push({ type: 'input_text', text: parsed.text })
              for (const media of parsed.media) {
                output.push({
                  type: 'input_image',
                  image_url: toolResultMediaDataUrl(media),
                  detail: 'auto',
                })
              }
              toolOutputs.push({
                type: 'function_call_output',
                call_id: callId,
                output,
              })
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            pushText(block.text)
          } else if (block.type === 'image') {
            pushImage(block)
          } else if (block.type === 'document') {
            const text = stringifyToolResultContent(block.content ?? block.source)
            if (text) pushText(text)
          }
        }
      }
      for (const item of toolOutputs) input.push(item)
      if (parts.length > 0) {
        input.push({ type: 'message', role: 'user', content: parts })
      }
      continue
    }

    const textParts: string[] = []
    const flushTextParts = () => {
      if (textParts.length === 0) return
      input.push({
        type: 'message',
        role: 'assistant',
        content: textParts.map((text) => ({ type: 'output_text', text })),
      })
      textParts.length = 0
    }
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
        } else if (block.type === 'tool_use') {
          flushTextParts()
          const mapped = mapToolUseForWire(
            block.name ?? '',
            normalizeToolInput(block.input),
            toolCompat,
          )
          input.push({
            type: 'function_call',
            call_id: block.id || createToolId(),
            name: mapped.name,
            arguments: JSON.stringify(mapped.input ?? {}),
          })
        }
      }
    }
    flushTextParts()
  }

  const request: Json = {
    model: resolved.wireModelID,
    input,
    stream: Boolean(body.stream),
  }
  if (typeof body.max_tokens === 'number') request.max_output_tokens = body.max_tokens
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (tools && tools.length > 0) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description ?? '',
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
      strict: false,
    }))
    const choice = body.tool_choice
    // The free Responses gateway supports only tool_choice "auto"; named
    // function choices and "none"/"required" are rejected with a 400
    // (verified live). Downgrade for free models — the classifier's system
    // prompt already instructs tool use, and missing tool_use blocks fail
    // closed in the caller.
    const freeResponses = freeModelAdaptations(resolved)
    if (choice && typeof choice === 'object') {
      const type = (choice as any).type
      if (freeResponses) {
        request.tool_choice = 'auto'
      } else if (type === 'auto') request.tool_choice = 'auto'
      else if (type === 'any') request.tool_choice = 'required'
      else if (type === 'none') request.tool_choice = 'none'
      else if (type === 'tool') {
        const name = mapAnthropicToolChoiceName(choice, toolCompat)
        if (name) request.tool_choice = { type: 'function', name }
      }
    } else if (typeof choice === 'string') {
      request.tool_choice = freeResponses ? 'auto' : choice
    }
    if ((body.tool_choice as any)?.disable_parallel_tool_use === true) {
      request.parallel_tool_calls = false
    }
  }
  const responsesEffort = requestedEffortFromBody(body) ?? thinkingBudgetEffort(body)
  if (responsesEffort) {
    request.reasoning = { effort: responsesEffort, summary: 'auto' }
  }
  return { request, toolCompat }
}

function responsesItemRank(item: any): number {
  if (!item || typeof item !== 'object') return 3
  if (item.type === 'reasoning') return 0
  if (item.type === 'message') return 1
  if (item.type === 'function_call') return 2
  return 3
}

// Emit completed output deterministically regardless of upstream array order:
// reasoning first, then messages, then function calls, preserving within-group
// order.
function orderedResponsesOutput(output: any[]): any[] {
  if (!Array.isArray(output)) return []
  return output
    .map((item, index) => ({ item, index, rank: responsesItemRank(item) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.item)
}

export function processResponsesOutput(sink: ProtocolSink, output: any[]): void {
  if (!Array.isArray(output)) return
  for (const item of orderedResponsesOutput(output)) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'message') {
      const content = Array.isArray(item.content) ? item.content : []
      for (const part of content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') sink.text(part.text)
        else if (part?.type === 'refusal' && typeof part.refusal === 'string') sink.text(part.refusal)
      }
    } else if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary : []
      for (const part of summary) {
        if (typeof part?.text === 'string') sink.thinking(part.text)
      }
      const content = Array.isArray(item.content) ? item.content : []
      for (const part of content) {
        if (typeof part?.text === 'string') sink.thinking(part.text)
      }
    } else if (item.type === 'function_call') {
      const id = item.call_id || item.id || createToolId()
      const key = item.id || id
      sink.toolStart(key, id, item.name ?? '')
      sink.toolDone(key, typeof item.arguments === 'string' ? item.arguments : '{}')
    }
  }
}

export function convertResponsesJsonToAnthropic(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
): Json {
  if (data && typeof data === 'object' && (data as any).error) {
    const err = (data as any).error
    throw new Error(
      (typeof err?.message === 'string' && err.message) ||
        (typeof err === 'string' && err) ||
        'Responses request failed',
    )
  }
  if (data?.status === 'failed') {
    const err = data?.error
    throw new Error(
      (typeof err?.message === 'string' && err.message) ||
        (typeof err === 'string' && err) ||
        'Responses request failed',
    )
  }
  const collector = createCollectorSink(resolved, requestedModel, toolCompat)
  processResponsesOutput(collector, data?.output ?? [])
  const hasToolCalls = Array.isArray(data?.output)
    ? data.output.some((item: any) => item?.type === 'function_call')
    : false
  const incomplete = data?.incomplete_details?.reason
  const stopReason = responsesStopReason(data?.status, incomplete, hasToolCalls)
  const usage = mapResponsesUsage(data?.usage)
  const message = collector.build(stopReason, usage)
  return {
    ...message,
    id: typeof data?.id === 'string' && data.id ? (data.id.startsWith('msg_') ? data.id : `msg_${data.id}`) : message.id,
  }
}

export function parseResponsesPayload(
  payload: string,
  sink: ProtocolSink,
  state: {
    messageId?: string
    hasToolCalls: boolean
    sawContent: boolean
    sawReasoning?: boolean
    completed: boolean
    failed: boolean
    stopReason: string
    usage: ResponsesUsage
  },
): void {
  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return
  }
  if (!event || typeof event !== 'object') return
  const type = typeof event.type === 'string' ? event.type : ''
  const itemKey =
    (event.item_id as string | undefined) ??
    (event.item?.id as string | undefined) ??
    (typeof event.output_index === 'number' ? `idx:${event.output_index}` : undefined)

  switch (type) {
    case 'response.output_item.added': {
      const item = event.item
      if (item?.type === 'function_call') {
        const key = item.id || item.call_id || `idx:${event.output_index ?? 0}`
        sink.toolStart(key, item.call_id || item.id || createToolId(), item.name ?? '')
        state.hasToolCalls = true
        state.sawContent = true
        if (typeof item.arguments === 'string' && item.arguments) sink.toolArgs(key, item.arguments)
      } else if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string' && part.text) {
            sink.text(part.text)
            state.sawContent = true
          }
        }
      }
      break
    }
    case 'response.output_text.delta': {
      if (typeof event.delta === 'string' && event.delta) {
        sink.text(event.delta)
        state.sawContent = true
      }
      break
    }
    case 'response.refusal.delta': {
      if (typeof event.delta === 'string' && event.delta) {
        sink.text(event.delta)
        state.sawContent = true
      }
      break
    }
    case 'response.output_text.done': {
      if (!state.sawContent && typeof event.text === 'string' && event.text) {
        sink.text(event.text)
        state.sawContent = true
      }
      break
    }
    case 'response.refusal.done': {
      const refusal =
        typeof event.refusal === 'string' && event.refusal
          ? event.refusal
          : typeof event.text === 'string' && event.text
            ? event.text
            : undefined
      if (!state.sawContent && refusal) {
        sink.text(refusal)
        state.sawContent = true
      }
      break
    }
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.reasoning.delta': {
      if (typeof event.delta === 'string' && event.delta) {
        sink.thinking(event.delta)
        state.sawReasoning = true
      }
      break
    }
    case 'response.function_call_arguments.delta': {
      if (itemKey && typeof event.delta === 'string' && event.delta) {
        sink.toolArgs(itemKey, event.delta)
      }
      break
    }
    case 'response.function_call_arguments.done': {
      if (itemKey) {
        if (typeof event.arguments === 'string') sink.toolDone(itemKey, event.arguments)
        else sink.toolDone(itemKey)
      }
      break
    }
    case 'response.output_item.done': {
      const item = event.item
      if (item?.type === 'function_call') {
        const key = item.id || item.call_id || `idx:${event.output_index ?? 0}`
        state.hasToolCalls = true
        sink.toolStart(key, item.call_id || item.id || createToolId(), item.name ?? '')
        sink.toolDone(key, typeof item.arguments === 'string' ? item.arguments : '{}')
        state.sawContent = true
      } else if (item?.type === 'message' && !state.sawContent) {
        processResponsesOutput(sink, [item])
        state.sawContent = true
      } else if (item?.type === 'reasoning' && !state.sawReasoning) {
        // Thinking may precede visible output, so this never counts as content.
        processResponsesOutput(sink, [item])
        state.sawReasoning = true
      }
      break
    }
    case 'response.completed':
    case 'response.incomplete': {
      const response = event.response ?? {}
      state.usage = mergeUsage(state.usage, mapResponsesUsage(response.usage))
      state.stopReason = responsesStopReason(
        response.status ?? (type === 'response.incomplete' ? 'incomplete' : 'completed'),
        response.incomplete_details?.reason,
        state.hasToolCalls,
      )
      if (!state.sawContent && Array.isArray(response.output) && response.output.length > 0) {
        const output = state.sawReasoning
          ? response.output.filter((item: any) => item?.type !== 'reasoning')
          : response.output
        processResponsesOutput(sink, output)
        state.sawContent = output.some(
          (item: any) => item?.type === 'message' || item?.type === 'function_call',
        )
        state.hasToolCalls =
          state.hasToolCalls ||
          response.output.some((item: any) => item?.type === 'function_call')
        state.stopReason = responsesStopReason(
          response.status ?? (type === 'response.incomplete' ? 'incomplete' : 'completed'),
          response.incomplete_details?.reason,
          state.hasToolCalls,
        )
      }
      state.completed = true
      break
    }
    case 'response.failed': {
      const response = event.response ?? {}
      const err = response.error ?? event.error ?? {}
      const message =
        (typeof err?.message === 'string' && err.message) ||
        (typeof err === 'string' && err) ||
        'Responses request failed'
      state.failed = true
      sink.fail(message)
      break
    }
    case 'error': {
      const err = event.error ?? event
      const message =
        (typeof err?.message === 'string' && err.message) ||
        (typeof event.message === 'string' && event.message) ||
        'Responses stream error'
      state.failed = true
      sink.fail(message)
      break
    }
    default:
      break
  }
}

function responsesJsonToSSE(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
): Response {
  const message = convertResponsesJsonToAnthropic(data, resolved, requestedModel, toolCompat)
  let out = sseEvent({
    type: 'message_start',
    message: {
      ...message,
      content: [],
      stop_reason: null,
      usage: { ...message.usage, output_tokens: 0 },
    },
  })
  let index = 0
  for (const block of message.content) {
    if (block.type === 'thinking') {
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
    } else if (block.type === 'text') {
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
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: {
      input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens,
      cache_read_input_tokens: message.usage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: message.usage.cache_creation_input_tokens ?? 0,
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

export async function handleResponsesRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const built = buildResponsesRequest(body, resolved)
  const toolCompat = built.toolCompat
  const extraBody = resolved.provider?.body
  const request: Json =
    extraBody && typeof extraBody === 'object' ? { ...built.request, ...extraBody } : built.request
  let upstream: Response
  try {
    upstream = await postProtocolRequest(resolved, token, request, signal)
  } catch (error: any) {
    // User abort: rethrow so the SDK sees AbortError (not a 499 response).
    if (isAbortError(error) || signal?.aborted) throw error
    return anthropicErrorResponse(error?.status ?? 502, error?.message ?? String(error), 'api_error')
  }
  if (!upstream.ok) return translateUpstreamError(upstream)

  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel
  const parseJson = (data: Json) => convertResponsesJsonToAnthropic(data, resolved, requestedModel, toolCompat)

  if (!body.stream) return readNonStreamResponse(upstream, parseJson)

  const contentType = upstream.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    try {
      const json = await upstream.json()
      return responsesJsonToSSE(json, resolved, requestedModel, toolCompat)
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
      const state: {
        hasToolCalls: boolean
        sawContent: boolean
        completed: boolean
        failed: boolean
        stopReason: string
        usage: ResponsesUsage
      } = {
        hasToolCalls: false,
        sawContent: false,
        completed: false,
        failed: false,
        stopReason: 'end_turn',
        usage: {},
      }
      await readSSEPayloads(
        upstream,
        (payload) => parseResponsesPayload(payload, sink, state),
        streamSignal,
      )
      if (streamSignal.aborted) return
      if (state.failed) return
      if (!state.completed) {
        sink.fail('OpenCode stream ended before completion.')
        return
      }
      sink.finish(state.stopReason, state.usage)
    },
    resolved,
    requestedModel,
    toolCompat,
    signal,
  )
}
