import { randomUUID } from 'node:crypto'
import type { OpenCodeProviderConfig } from './config.js'
import { resolveOpenCodeModel, type ResolvedOpenCodeModel } from './config.js'
import { OpenCodeAuthError, resolveOpenCodeCredential } from './auth.js'
import { hasOpenCodePaidAccess } from './connect.js'
import { openHopFetch } from '../openhop/egress.js'

type Json = Record<string, any>

const OPENCODE_USER_AGENT = 'opencode/vapecode/0.1.0/cli'

function createMessageId(): string {
  return `msg_${randomUUID().replace(/-/g, '')}`
}

function createToolId(): string {
  return `toolu_${randomUUID().replace(/-/g, '')}`
}

function estimateTokens(value: unknown): number {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  } catch {
    text = String(value ?? '')
  }
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

function flattenSystem(system: unknown): string {
  if (!system) return ''
  if (typeof system === 'string') return system
  if (Array.isArray(system)) {
    return system
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          return block.text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n\n')
  }
  return ''
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object') {
          if (block.type === 'text' && typeof block.text === 'string') return block.text
          if (typeof block.text === 'string') return block.text
          if (block.type === 'image') return '[image omitted]'
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content == null) return ''
  if (typeof content === 'object') {
    try {
      return JSON.stringify(content)
    } catch {
      return String(content)
    }
  }
  return String(content)
}

function normalizeOpenAIContentParts(parts: any[]): string | any[] {
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => part.text).join('')
  }
  return parts
}

function convertAnthropicMessages(body: Json): any[] {
  const out: any[] = []
  const system = flattenSystem(body.system)
  if (system) out.push({ role: 'system', content: system })

  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content

    if (role === 'user') {
      const toolMessages: any[] = []
      const parts: any[] = []
      const pushText = (text: string) => {
        parts.push({ type: 'text', text })
      }
      const pushImage = (block: any) => {
        const source = block?.source
        if (!source) return
        if (source.type === 'base64' && source.data) {
          parts.push({
            type: 'image_url',
            image_url: {
              url: `data:${source.media_type || 'image/png'};base64,${source.data}`,
            },
          })
        } else if (source.type === 'url' && source.url) {
          parts.push({ type: 'image_url', image_url: { url: source.url } })
        }
      }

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
            const toolCallId = block.tool_use_id ?? block.toolUseId ?? ''
            const text = stringifyToolResultContent(block.content)
            toolMessages.push({
              role: 'tool',
              tool_call_id: toolCallId,
              content: text,
            })
          } else if (block.type === 'text' && typeof block.text === 'string') {
            pushText(block.text)
          } else if (block.type === 'image') {
            pushImage(block)
          } else if (block.type === 'document') {
            const text = stringifyToolResultContent(block.content ?? block.source)
            if (text) pushText(text)
          }
          // thinking / redacted_thinking blocks are Anthropic-internal and ignored.
        }
      }

      for (const toolMessage of toolMessages) out.push(toolMessage)
      if (parts.length > 0) {
        out.push({ role: 'user', content: normalizeOpenAIContentParts(parts) })
      }
      continue
    }

    // assistant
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
        } else if (block.type === 'tool_use') {
          let args: string
          try {
            args = JSON.stringify(block.input ?? {})
          } catch {
            args = '{}'
          }
          toolCalls.push({
            id: block.id || createToolId(),
            type: 'function',
            function: {
              name: block.name ?? '',
              arguments: args,
            },
          })
        }
        // thinking / redacted_thinking / server_tool_use blocks are ignored.
      }
    }

    const assistantMessage: any = {
      role: 'assistant',
      content: textParts.join('') || (toolCalls.length > 0 ? null : ''),
    }
    if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls
    out.push(assistantMessage)
  }

  return out
}

function convertTools(tools: unknown): any[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const converted = tools
    .filter((tool) => tool && typeof tool === 'object')
    .map((tool) => {
      if (tool.type === 'function' && tool.function) return tool
      if (!tool.name) return undefined
      return {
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
      }
    })
    .filter(Boolean)
  return converted.length > 0 ? converted : undefined
}

function convertToolChoice(choice: unknown): unknown {
  if (!choice) return undefined
  if (typeof choice === 'string') return choice
  if (typeof choice !== 'object') return undefined
  const type = (choice as any).type
  if (type === 'auto') return 'auto'
  if (type === 'any') return 'required'
  if (type === 'none') return 'none'
  if (type === 'tool' && (choice as any).name) {
    return { type: 'function', function: { name: (choice as any).name } }
  }
  return undefined
}

function buildOpenAIRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): Json {
  const messages = convertAnthropicMessages(body)
  const tools = convertTools(body.tools)
  const toolChoice = convertToolChoice(body.tool_choice)
  const stream = Boolean(body.stream)

  const request: Json = {
    model: resolved.wireModelID,
    messages,
    stream,
  }
  if (typeof body.max_tokens === 'number') request.max_tokens = body.max_tokens
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    request.stop = body.stop_sequences
  }
  if (tools) {
    request.tools = tools
    if (toolChoice !== undefined) request.tool_choice = toolChoice
  }
  if (stream) {
    // Only the OpenCode gateway is known to accept stream_options; generic
    // OpenAI-compatible providers vary.
    if (resolved.providerID === 'opencode') {
      request.stream_options = { include_usage: true }
    }
  }
  const extraBody = resolved.provider?.body
  if (extraBody && typeof extraBody === 'object') {
    return { ...request, ...extraBody }
  }
  return request
}

function mapStopReason(finishReason: unknown, hasToolCalls: boolean): string {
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

function normalizeToolInput(rawArguments: unknown): Json {
  if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return rawArguments as Json
  }
  if (typeof rawArguments !== 'string' || !rawArguments.trim()) return {}
  try {
    const parsed = JSON.parse(rawArguments)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    return { value: parsed }
  } catch {
    return {}
  }
}

function convertOpenAIMessageToAnthropic(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
): Json {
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
    const name = call?.function?.name ?? call?.name ?? ''
    if (!name) continue
    content.push({
      type: 'tool_use',
      id: call?.id || createToolId(),
      name,
      input: normalizeToolInput(call?.function?.arguments ?? call?.arguments),
    })
  }

  if (content.length === 0) content.push({ type: 'text', text: '' })

  const usage = data?.usage ?? {}
  return {
    id: typeof data?.id === 'string' && data.id.startsWith('msg_') ? data.id : createMessageId(),
    type: 'message',
    role: 'assistant',
    model: requestedModel || resolved.displayModel,
    content,
    stop_reason: mapStopReason(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
      output_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
    },
  }
}

function sseEvent(event: Json): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function jsonToSSE(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
): Response {
  const message = convertOpenAIMessageToAnthropic(data, resolved, requestedModel)
  let out = sseEvent({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } },
  })
  let index = 0
  for (const block of message.content) {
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

function streamOpenAIToAnthropicSSE(
  upstream: Response,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
): Response {
  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: Json) => controller.enqueue(encoder.encode(sseEvent(event)))
      let started = false
      let finished = false
      let stopReason: string | undefined
      let finishReason: unknown
      let messageId = createMessageId()
      let nextBlockIndex = 0
      let textBlockIndex: number | undefined
      let hasToolCalls = false
      let usage: Json = {}
      const toolBlocks = new Map<
        number,
        {
          id: string
          name: string
          blockIndex?: number
          pendingArguments: string
        }
      >()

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
        if (state.pendingArguments) {
          emit({
            type: 'content_block_delta',
            index: state.blockIndex,
            delta: { type: 'input_json_delta', partial_json: state.pendingArguments },
          })
          state.pendingArguments = ''
        }
      }

      const handleChunk = (chunk: Json) => {
        if (typeof chunk?.id === 'string' && chunk.id && !started) {
          messageId = chunk.id.startsWith('msg_') ? chunk.id : `msg_${chunk.id}`
        }
        if (chunk?.usage && typeof chunk.usage === 'object') {
          usage = chunk.usage
        }
        const choice = chunk?.choices?.[0]
        if (!choice) return
        const delta = choice.delta ?? choice.message ?? {}
        if (choice.finish_reason) finishReason = choice.finish_reason

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          startMessage()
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
        for (const toolDelta of toolCallDeltas) {
          const openaiIndex = typeof toolDelta?.index === 'number' ? toolDelta.index : 0
          let state = toolBlocks.get(openaiIndex)
          if (!state) {
            state = {
              id: toolDelta?.id || '',
              name: toolDelta?.function?.name || toolDelta?.name || '',
              pendingArguments: '',
            }
            toolBlocks.set(openaiIndex, state)
          } else {
            if (!state.id && toolDelta?.id) state.id = toolDelta.id
            if (!state.name && (toolDelta?.function?.name || toolDelta?.name)) {
              state.name = toolDelta.function?.name || toolDelta.name
            }
          }
          if (toolDelta?.function?.arguments) {
            state.pendingArguments += toolDelta.function.arguments
          } else if (typeof toolDelta?.arguments === 'string') {
            state.pendingArguments += toolDelta.arguments
          }
          hasToolCalls = true
          if (state.blockIndex === undefined && state.name) {
            startToolBlock(state)
          } else if (state.blockIndex !== undefined && state.pendingArguments) {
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
        if (textBlockIndex !== undefined) {
          emit({ type: 'content_block_stop', index: textBlockIndex })
        }
        for (const state of toolBlocks.values()) {
          if (state.blockIndex === undefined && state.name) startToolBlock(state)
          if (state.blockIndex !== undefined) {
            emit({ type: 'content_block_stop', index: state.blockIndex })
          }
        }
        const inputTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
        const outputTokens =
          typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
        stopReason = mapStopReason(finishReason, hasToolCalls)
        emit({
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
          },
        })
        emit({ type: 'message_stop' })
        controller.close()
      }

      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let newline = buffer.indexOf('\n')
          while (newline !== -1) {
            processLine(buffer.slice(0, newline))
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf('\n')
            if (completed) break
          }
          if (completed) break
        }
        if (buffer.length > 0) processLine(buffer)
        if (!completed && !finished) finalize()
        else finalize()
      } catch (error: any) {
        try {
          finalize()
        } catch {
          // stream may already be closed
        }
        try {
          controller.error(error)
        } catch {
          // ignore
        }
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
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

function mapErrorType(status: number, upstreamType?: unknown): string {
  const normalized = typeof upstreamType === 'string' ? upstreamType.toLowerCase() : ''
  if (normalized.includes('rate') || normalized.includes('usage')) return 'rate_limit_error'
  if (normalized.includes('overload')) return 'overloaded_error'
  if (normalized.includes('auth')) return 'authentication_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'api_error'
  if (status === 400) return 'invalid_request_error'
  return 'api_error'
}

function anthropicErrorResponse(status: number, message: string, type?: string): Response {
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: type ?? mapErrorType(status),
        message,
      },
    }),
    {
      status,
      headers: { 'content-type': 'application/json' },
    },
  )
}

async function translateUpstreamError(response: Response): Promise<Response> {
  const text = await response.text().catch(() => '')
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const error = parsed?.error ?? parsed
  const message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof parsed?.message === 'string' && parsed.message) ||
    (text && text.trim().slice(0, 2000)) ||
    `Upstream request failed with HTTP ${response.status}`
  const type = mapErrorType(response.status, error?.type)
  return anthropicErrorResponse(response.status, message, type)
}

function getHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined
  try {
    return new Headers(headers).get(name) ?? undefined
  } catch {
    return undefined
  }
}

async function readRequestBody(input: RequestInfo | URL, init?: RequestInit): Promise<Json> {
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

async function resolveResolvedAndToken(
  requestedModel: string,
): Promise<{ resolved: ResolvedOpenCodeModel; token: string | undefined }> {
  const resolved = resolveOpenCodeModel(requestedModel)
  const credential = await resolveOpenCodeCredential({
    providerID: resolved.providerID,
    provider: resolved.provider,
    baseURL: resolved.baseURL,
  })
  return { resolved, token: credential.token }
}

function mergeCustomHeaders(
  headers: Headers,
  provider: OpenCodeProviderConfig | undefined,
): void {
  const custom = {
    ...(provider?.headers ?? {}),
    ...(((provider?.settings as any)?.headers ?? {}) as Record<string, string>),
  }
  for (const [name, value] of Object.entries(custom)) {
    if (typeof value === 'string') headers.set(name, value)
  }
}

async function handleMessagesRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  body: Json,
): Promise<Response> {
  const requestedModel = typeof body.model === 'string' ? body.model : ''
  let resolved: ResolvedOpenCodeModel
  let token: string | undefined
  try {
    const result = await resolveResolvedAndToken(requestedModel)
    resolved = result.resolved
    token = result.token
  } catch (error: any) {
    if (error instanceof OpenCodeAuthError) {
      return anthropicErrorResponse(401, error.message, 'authentication_error')
    }
    return anthropicErrorResponse(500, error?.message ?? String(error), 'api_error')
  }

  const incomingHeaders = init?.headers
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

  if (!resolved.free && !hasOpenCodePaidAccess()) {
    return anthropicErrorResponse(
      401,
      `Model ${resolved.displayModel} is paid. Run /connect to sign in to OpenCode.`,
      'authentication_error',
    )
  }

  if (resolved.api === 'unsupported' || resolved.api === 'openai-responses') {
    const message =
      resolved.api === 'openai-responses'
        ? `Model ${resolved.displayModel} uses OpenCode's Responses API, which is not supported yet. Choose a chat-completions or messages model.`
        : `Model ${resolved.displayModel} uses an OpenCode API (${resolved.catalog?.api ?? 'unknown'}) that is not supported yet.`
    return anthropicErrorResponse(400, message, 'invalid_request_error')
  }

  if (resolved.api === 'anthropic-messages') {
    const fetchImpl = resolved.free ? openHopFetch : fetch
    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set(
      'anthropic-version',
      getHeader(incomingHeaders, 'anthropic-version') || '2023-06-01',
    )
    const beta = getHeader(incomingHeaders, 'anthropic-beta')
    if (beta) headers.set('anthropic-beta', beta)
    if (token) headers.set('x-api-key', token)
    headers.set('user-agent', OPENCODE_USER_AGENT)
    headers.set('x-opencode-client', 'cli')
    headers.set('x-opencode-session-id', `ses_${randomUUID().replace(/-/g, '')}`)
    mergeCustomHeaders(headers, resolved.provider)

    const upstreamBody = {
      ...body,
      ...(resolved.provider?.body ?? {}),
      model: resolved.wireModelID,
    }
    try {
      const upstream = await fetchImpl(resolved.baseURL, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal,
      })
      if (!upstream.ok) return translateUpstreamError(upstream)
      return upstream
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `OpenCode request failed: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  // OpenAI Chat Completions bridge.
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  if (token) headers.set('authorization', `Bearer ${token}`)
  headers.set('user-agent', OPENCODE_USER_AGENT)
  headers.set('x-opencode-client', 'cli')
  headers.set('x-opencode-session-id', `ses_${randomUUID().replace(/-/g, '')}`)
  mergeCustomHeaders(headers, resolved.provider)

  const openaiBody = buildOpenAIRequest(body, resolved)
  let upstream: Response
  try {
    const fetchImpl = resolved.free ? openHopFetch : fetch
    upstream = await fetchImpl(resolved.baseURL, {
      method: 'POST',
      headers,
      body: JSON.stringify(openaiBody),
      signal,
    })
  } catch (error: any) {
    return anthropicErrorResponse(
      502,
      `OpenCode request failed: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
  if (!upstream.ok) return translateUpstreamError(upstream)

  if (body.stream) {
    const contentType = upstream.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) {
      try {
        const json = await upstream.json()
        return jsonToSSE(json, resolved, resolved.displayModel)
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
    return streamOpenAIToAnthropicSSE(upstream, resolved, resolved.displayModel)
  }

  try {
    const json = await upstream.json()
    const message = convertOpenAIMessageToAnthropic(json, resolved, resolved.displayModel)
    return new Response(JSON.stringify(message), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  } catch (error: any) {
    return anthropicErrorResponse(
      502,
      `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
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
