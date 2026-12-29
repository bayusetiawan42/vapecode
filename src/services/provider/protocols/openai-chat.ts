import type { ResolvedOpenCodeModel } from '../config.js'
import {
  type Json,
  type ToolCompat,
  createMessageId,
  createToolId,
  convertAnthropicMessages,
  convertTools,
  convertToolChoice,
  ensureFreeModelSystemEnv,
  renameToolForWire,
  mapToolChoiceToWire,
  sseEvent,
  mapResponseToolName,
  mapResponseToolInput,
  normalizeToolInput,
  requestedEffortFromBody,
  thinkingBudgetEffort,
} from './shared.js'
import {
  anthropicErrorResponse,
  readNonStreamResponse,
  translateUpstreamError,
} from '../route/errors.js'
import { isAbortError, postProtocolRequest, ProtocolRequestError } from '../route/transport.js'
import { mergeUsage, type Usage } from '../route/usage.js'
import { freebuffCompletionMetadata } from '../../freebuff/api.js'

// ---------------------------------------------------------------------------
// OpenAI Chat Completions API
// ---------------------------------------------------------------------------

export function applyOpenAIChatReasoning(
  request: Json,
  body: Json,
  resolved: ResolvedOpenCodeModel,
): void {
  const effort = requestedEffortFromBody(body) ?? thinkingBudgetEffort(body)
  if (!effort) return
  const providerID = resolved.providerID
  if (providerID === 'openrouter') {
    request.reasoning = { effort }
    return
  }
  if (providerID === 'deepseek') {
    if (effort === 'none') {
      request.thinking = { type: 'disabled' }
    } else {
      request.reasoning_effort = effort
      // Explicitly disabled thinking (classifier calls) wins over effort:
      // forwarding `reasoning_effort` must not re-enable thinking.
      request.thinking =
        body.thinking?.type === 'disabled' ? { type: 'disabled' } : { type: 'enabled' }
    }
    return
  }
  request.reasoning_effort = effort
}

export function buildOpenAIRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { openaiBody: Json; toolCompat: ToolCompat } {
  const messages = convertAnthropicMessages(body)
  let tools = convertTools(body.tools)
  let toolChoice = convertToolChoice(body.tool_choice)
  const stream = Boolean(body.stream)
  let toolCompat: ToolCompat = { nameMap: new Map(), inputMap: new Map() }

  // OpenCode's free-model endpoint checks the client request shape before
  // forwarding it: the system prompt needs an <env> working directory block,
  // a lowercase `read` tool with a `path` argument must be present, and
  // Claude's `Edit` tool name/schema combination is rejected. Adapt only free
  // OpenCode requests and map wire names/arguments back for Claude Code.
  if ((resolved.providerID === 'openhop' || resolved.providerID === 'opencode') && resolved.free) {
    ensureFreeModelSystemEnv(messages)
    const compatibility = renameToolForWire(messages, tools)
    tools = compatibility.tools
    toolCompat = compatibility.toolCompat
    toolChoice = mapToolChoiceToWire(toolChoice, toolCompat.nameMap)
  }

  const request: Json = {
    model: resolved.wireModelID,
    messages,
    stream,
  }
  const maxTokensField =
    resolved.compatibility?.maxTokensField ??
    (resolved.providerID === 'openhop' ||
    resolved.providerID === 'opencode' ||
    resolved.providerID === 'openai'
      ? 'max_completion_tokens'
      : 'max_tokens')
  if (typeof body.max_tokens === 'number') {
    request[maxTokensField] = body.max_tokens
  }
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    request.stop = body.stop_sequences
  }
  if (tools) {
    request.tools = tools
    if (toolChoice !== undefined) request.tool_choice = toolChoice
    if ((body.tool_choice as any)?.disable_parallel_tool_use === true) {
      request.parallel_tool_calls = false
    }
  }
  if (stream) {
    // Only providers flagged as supporting stream_options (OpenCode gateway,
    // OpenAI) get it; generic OpenAI-compatible providers vary.
    if (resolved.supportsStreamOptions) {
      request.stream_options = { include_usage: true }
    }
  }
  applyOpenAIChatReasoning(request, body, resolved)
  if (resolved.providerID === 'freebuff') {
    const metadata = freebuffCompletionMetadata()
    if (metadata) request.codebuff_metadata = metadata
  }
  const extraBody = resolved.provider?.body
  if (extraBody && typeof extraBody === 'object') {
    return { openaiBody: { ...request, ...extraBody }, toolCompat }
  }
  return { openaiBody: request, toolCompat }
}

export function mapStopReason(finishReason: unknown, hasToolCalls: boolean): string {
  switch (finishReason) {
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'stop':
      return 'end_turn'
    case 'content_filter':
      return 'end_turn'
    default:
      return hasToolCalls ? 'tool_use' : 'end_turn'
  }
}

export function mapOpenAIChatUsage(usage: any): Usage {
  if (!usage || typeof usage !== 'object') return {}
  const details = usage.prompt_tokens_details ?? {}
  return {
    input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined,
    output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined,
    cacheRead: typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined,
    cacheWrite:
      typeof details.cache_write_tokens === 'number' ? details.cache_write_tokens : undefined,
  }
}

function openAIErrorMessage(error: any, fallback: string): string {
  if (typeof error === 'string' && error) return error
  if (typeof error?.message === 'string' && error.message) return error.message
  if (typeof error?.type === 'string' && error.type) return error.type
  return fallback
}

export function convertOpenAIMessageToAnthropic(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat?: ToolCompat,
): Json {
  if (data && typeof data === 'object' && (data as any).error) {
    throw new Error(openAIErrorMessage((data as any).error, 'OpenCode request failed'))
  }

  const choice = data?.choices?.[0] ?? {}
  const message = choice?.message ?? {}
  const content: any[] = []

  let text = message.content
  if (Array.isArray(text)) {
    text = text
      .map((part: any) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('')
  }
  if (typeof text === 'string' && text.length > 0) {
    content.push({ type: 'text', text })
  }

  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls
    : message.function_call
      ? [{ id: createToolId(), function: message.function_call }]
      : []
  for (const call of toolCalls) {
    const rawName = call?.function?.name ?? call?.name ?? ''
    if (!rawName) continue
    const name = mapResponseToolName(rawName, toolCompat)
    const input = mapResponseToolInput(
      rawName,
      normalizeToolInput(call?.function?.arguments ?? call?.arguments),
      toolCompat,
    )
    content.push({
      type: 'tool_use',
      id: call?.id || createToolId(),
      name,
      input,
    })
  }

  if (content.length === 0) content.push({ type: 'text', text: '' })

  const usage = mapOpenAIChatUsage(data?.usage)
  return {
    id: typeof data?.id === 'string' && data.id.startsWith('msg_') ? data.id : createMessageId(),
    type: 'message',
    role: 'assistant',
    model: requestedModel || resolved.displayModel,
    content,
    stop_reason: mapStopReason(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: usage.input ?? 0,
      output_tokens: usage.output ?? 0,
      cache_creation_input_tokens: usage.cacheWrite ?? 0,
      cache_read_input_tokens: usage.cacheRead ?? 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
    },
  }
}

export function jsonToSSE(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat?: ToolCompat,
): Response {
  const message = convertOpenAIMessageToAnthropic(data, resolved, requestedModel, toolCompat)
  let out = sseEvent({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } },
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

export function streamOpenAIToAnthropicSSE(
  upstream: Response,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat?: ToolCompat,
  signal?: AbortSignal,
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
        controller.enqueue(encoder.encode(sseEvent(event)))
      }
      let started = false
      let finished = false
      let stopReason: string | undefined
      let finishReason: unknown
      let messageId = createMessageId()
      let nextBlockIndex = 0
      let textBlockIndex: number | undefined
      let thinkingBlockIndex: number | undefined
      let hasToolCalls = false
      let usage: Usage = {}
      const toolBlocks = new Map<
        number | string,
        {
          id: string
          wireName: string
          name: string
          blockIndex?: number
          pendingArguments: string
        }
      >()
      let lastToolKey: number | string | undefined

      const hasMappedInput = (wireName: string) =>
        Boolean(toolCompat?.inputMap.get(wireName)?.size)

      const startMessage = () => {
        if (started) return
        started = true
        emit({
          type: 'message_start',
          message: {
            id: messageId,
            type: 'message',
            role: 'assistant',
            model: requestedModel || resolved.displayModel,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        })
      }

      const startToolBlock = (state: {
        id: string
        wireName: string
        name: string
        blockIndex?: number
        pendingArguments: string
      }) => {
        if (state.blockIndex !== undefined || !state.name) return
        startMessage()
        state.blockIndex = nextBlockIndex++
        emit({
          type: 'content_block_start',
          index: state.blockIndex,
          content_block: {
            type: 'tool_use',
            id: state.id || createToolId(),
            name: state.name,
            input: {},
          },
        })
        if (state.pendingArguments && !hasMappedInput(state.wireName)) {
          emit({
            type: 'content_block_delta',
            index: state.blockIndex,
            delta: { type: 'input_json_delta', partial_json: state.pendingArguments },
          })
          state.pendingArguments = ''
        }
      }

      const handleChunk = (chunk: Json) => {
        if (!chunk || typeof chunk !== 'object') return
        if (chunk.error !== undefined && chunk.error !== null) {
          fail(new Error(openAIErrorMessage(chunk.error, 'OpenCode stream error')))
          return
        }
        if (typeof chunk?.id === 'string' && chunk.id && !started) {
          messageId = chunk.id.startsWith('msg_') ? chunk.id : `msg_${chunk.id}`
        }
        if (chunk?.usage && typeof chunk.usage === 'object') {
          usage = mergeUsage(usage, mapOpenAIChatUsage(chunk.usage))
        }
        const choice = chunk?.choices?.[0]
        if (!choice) return
        const delta = choice.delta ?? choice.message ?? {}
        if (choice.finish_reason) finishReason = choice.finish_reason
        if (finishReason === 'error' || finishReason === 'network_error') {
          fail(new Error(String(choice.error?.message ?? `OpenCode stream ended with ${finishReason}`)))
          return
        }

        const reasoningField = resolved.compatibility?.reasoningField ?? 'reasoning_content'
        const reasoningDetailsText = Array.isArray(delta.reasoning_details)
          ? delta.reasoning_details
              .map((detail: any) =>
                typeof detail?.text === 'string'
                  ? detail.text
                  : typeof detail?.summary === 'string'
                    ? detail.summary
                    : '',
              )
              .join('')
          : ''
        const reasoningText =
          typeof delta[reasoningField] === 'string' && delta[reasoningField].length > 0
            ? delta[reasoningField]
            : reasoningField !== 'reasoning' && typeof delta.reasoning === 'string' && delta.reasoning.length > 0
              ? delta.reasoning
              : typeof delta.reasoning_text === 'string' && delta.reasoning_text.length > 0
                ? delta.reasoning_text
                : typeof delta.thinking === 'string' && delta.thinking.length > 0
                  ? delta.thinking
                  : reasoningDetailsText || undefined
        if (reasoningText) {
          startMessage()
          if (thinkingBlockIndex === undefined) {
            thinkingBlockIndex = nextBlockIndex++
            emit({
              type: 'content_block_start',
              index: thinkingBlockIndex,
              content_block: { type: 'thinking', thinking: '' },
            })
          }
          emit({
            type: 'content_block_delta',
            index: thinkingBlockIndex,
            delta: { type: 'thinking_delta', thinking: reasoningText },
          })
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          startMessage()
          if (thinkingBlockIndex !== undefined) {
            emit({ type: 'content_block_stop', index: thinkingBlockIndex })
            thinkingBlockIndex = undefined
          }
          if (textBlockIndex === undefined) {
            textBlockIndex = nextBlockIndex++
            emit({
              type: 'content_block_start',
              index: textBlockIndex,
              content_block: { type: 'text', text: '' },
            })
          }
          emit({
            type: 'content_block_delta',
            index: textBlockIndex,
            delta: { type: 'text_delta', text: delta.content },
          })
        }

        const toolCallDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
        for (let position = 0; position < toolCallDeltas.length; position += 1) {
          const toolDelta = toolCallDeltas[position]
          if (!toolDelta || typeof toolDelta !== 'object') continue
          let openaiIndex: number | string | undefined
          const rawIndex = toolDelta.index
          if (typeof rawIndex === 'number' && Number.isFinite(rawIndex)) openaiIndex = rawIndex
          else if (typeof rawIndex === 'string' && rawIndex.trim() && Number.isFinite(Number(rawIndex))) {
            openaiIndex = Number(rawIndex)
          } else {
            const providedId = typeof toolDelta.id === 'string' ? toolDelta.id : ''
            if (providedId) {
              for (const [key, candidate] of toolBlocks) {
                if (candidate.id === providedId) {
                  openaiIndex = key
                  break
                }
              }
            }
            if (openaiIndex === undefined && toolCallDeltas.length === 1 && lastToolKey !== undefined) {
              openaiIndex = lastToolKey
            }
            if (openaiIndex === undefined) openaiIndex = `pos:${position}`
          }
          let state = toolBlocks.get(openaiIndex)
          const rawName = toolDelta?.function?.name || toolDelta?.name || ''
          if (!state) {
            state = {
              id: toolDelta?.id || '',
              wireName: rawName,
              name: mapResponseToolName(rawName, toolCompat),
              pendingArguments: '',
            }
            toolBlocks.set(openaiIndex, state)
          } else {
            if (!state.id && toolDelta?.id) state.id = toolDelta.id
            if (!state.wireName && rawName) state.wireName = rawName
            if (!state.name && state.wireName) {
              state.name = mapResponseToolName(state.wireName, toolCompat)
            }
          }
          lastToolKey = openaiIndex
          const rawArguments = toolDelta?.function?.arguments ?? toolDelta?.arguments
          if (typeof rawArguments === 'string') {
            state.pendingArguments += rawArguments
          } else if (rawArguments && typeof rawArguments === 'object') {
            state.pendingArguments += JSON.stringify(rawArguments)
          }
          if (state.name) hasToolCalls = true
          if (state.blockIndex === undefined && state.name) {
            startToolBlock(state)
          } else if (
            state.blockIndex !== undefined &&
            state.pendingArguments &&
            !hasMappedInput(state.wireName)
          ) {
            emit({
              type: 'content_block_delta',
              index: state.blockIndex,
              delta: { type: 'input_json_delta', partial_json: state.pendingArguments },
            })
            state.pendingArguments = ''
          }
        }
      }

      let completed = false
      const handleData = (payload: string) => {
        const trimmed = payload.trim()
        if (!trimmed) return
        if (trimmed === '[DONE]') {
          completed = true
          return
        }
        try {
          const chunk = JSON.parse(trimmed)
          handleChunk(chunk)
        } catch {
          // Ignore malformed keep-alive or provider-specific lines.
        }
      }

      const processLine = (rawLine: string) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line) return
        if (line.startsWith('data:')) {
          handleData(line.slice(5).trimStart())
        }
      }

      const finalize = () => {
        if (finished) return
        finished = true
        startMessage()
        if (thinkingBlockIndex !== undefined) {
          emit({ type: 'content_block_stop', index: thinkingBlockIndex })
          thinkingBlockIndex = undefined
        }
        if (textBlockIndex !== undefined) {
          emit({ type: 'content_block_stop', index: textBlockIndex })
        }
        const incomplete = finishReason === 'length' || finishReason === 'content_filter'
        for (const state of toolBlocks.values()) {
          if (state.blockIndex === undefined) {
            if (!state.name || incomplete) continue
            startToolBlock(state)
          }
          if (state.blockIndex === undefined) continue
          if (!incomplete && hasMappedInput(state.wireName)) {
            const input = mapResponseToolInput(
              state.wireName,
              normalizeToolInput(state.pendingArguments),
              toolCompat,
            )
            state.pendingArguments = ''
            emit({
              type: 'content_block_delta',
              index: state.blockIndex,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
            })
          }
          emit({ type: 'content_block_stop', index: state.blockIndex })
        }
        const inputTokens = typeof usage.input === 'number' ? usage.input : 0
        const outputTokens = typeof usage.output === 'number' ? usage.output : 0
        const cacheReadTokens = typeof usage.cacheRead === 'number' ? usage.cacheRead : 0
        const cacheWriteTokens = typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0
        stopReason = mapStopReason(finishReason, hasToolCalls)
        emit({
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: cacheReadTokens,
            cache_creation_input_tokens: cacheWriteTokens,
          },
        })
        emit({ type: 'message_stop' })
        controller.close()
      }

      const fail = (error: any) => {
        if (finished) return
        finished = true
        const normalized =
          error instanceof Error ? error : new Error(error?.message ?? String(error))
        if (started) {
          try {
            emit({
              type: 'error',
              error: {
                type: 'api_error',
                message: normalized.message || 'OpenCode stream failed.',
              },
            })
          } catch {
            // Stream may already be closed by the downstream consumer.
          }
          try {
            if (!cancelled) controller.close()
          } catch {
            // ignore
          }
        } else {
          try {
            controller.error(normalized)
          } catch {
            // ignore
          }
        }
      }

      let buffer = ''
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
            if (completed || cancelled || finished) break
          }
          if (completed || cancelled || finished) break
        }
        if (cancelled) return
        if (finished) return
        if (buffer.length > 0 && !completed) processLine(buffer)
        if (cancelled) return
        if (finished) return
        if (completed || finishReason !== undefined) {
          finalize()
        } else {
          fail(new Error('OpenCode stream ended before completion.'))
        }
      } catch (error: any) {
        try {
          await reader.cancel(error).catch(() => undefined)
        } catch {
          // ignore cancel failures
        }
        if (cancelled) return
        fail(error)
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

export async function handleOpenAIChatRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { openaiBody, toolCompat } = buildOpenAIRequest(body, resolved)
  let upstream: Response
  try {
    upstream = await postProtocolRequest(resolved, token, openaiBody, signal)
  } catch (error: any) {
    // User abort: rethrow so the SDK sees AbortError (not a 499 response).
    if (isAbortError(error) || signal?.aborted) throw error
    if (error instanceof ProtocolRequestError) return error.toResponse()
    return anthropicErrorResponse(
      502,
      `OpenCode request failed: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
  if (!upstream.ok) return translateUpstreamError(upstream, resolved.providerID)

  if (body.stream) {
    const contentType = upstream.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) {
      try {
        const json = await upstream.json()
        return jsonToSSE(json, resolved, resolved.displayModel, toolCompat)
      } catch (error: any) {
        return anthropicErrorResponse(
          error?.status ?? 502,
          `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
          'api_error',
        )
      }
    }
    if (!upstream.body) {
      return anthropicErrorResponse(502, 'OpenCode returned an empty response body.', 'api_error')
    }
    return streamOpenAIToAnthropicSSE(
      upstream,
      resolved,
      resolved.displayModel,
      toolCompat,
      signal,
    )
  }

  return readNonStreamResponse(upstream, (json) =>
    convertOpenAIMessageToAnthropic(json, resolved, resolved.displayModel, toolCompat),
  )
}
