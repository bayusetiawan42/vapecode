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
  wireNameForOriginal,
  mapAnthropicToolChoiceName,
  requestedEffortFromBody,
  geminiThinkingEffort,
  protocolSSEResponse,
  createCollectorSink,
} from './shared.js'
import {
  anthropicErrorResponse,
  anthropicMessageResponse,
  translateUpstreamError,
} from '../route/errors.js'
import {
  postProtocolRequest,
  ProtocolRequestError,
  readSSEPayloads,
} from '../route/transport.js'
import { nonStreamEndpoint } from '../route/endpoint.js'
import { mergeUsage } from '../route/usage.js'

// ---------------------------------------------------------------------------
// Gemini generate-content API
// ---------------------------------------------------------------------------

export function geminiOmitsCallIds(modelID: string): boolean {
  const match = /^gemini(?:-live)?-(\d+)/i.exec(modelID)
  return match !== null && Number(match[1]) < 3
}

export function dataUrlFromSource(source: any): { mimeType: string; data: string } | undefined {
  if (source?.type === 'base64' && source.data) {
    return { mimeType: source.media_type || 'image/png', data: source.data }
  }
  return undefined
}

export function buildGeminiRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const omitIds = geminiOmitsCallIds(resolved.wireModelID || resolved.modelID)
  const system = getSystemWithEnv(body, resolved)
  const contents: any[] = []
  let pendingToolMedia: any[] | undefined
  const flushToolMedia = () => {
    if (!pendingToolMedia || pendingToolMedia.length === 0) {
      pendingToolMedia = undefined
      return
    }
    contents.push({
      role: 'user',
      parts: [{ text: 'Attached media from tool result:' }, ...pendingToolMedia],
    })
    pendingToolMedia = undefined
  }

  // Resolve tool_use ids to their original names for tool results.
  const toolNamesById = new Map<string, string>()
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block.id) {
        toolNamesById.set(block.id, block.name ?? '')
      }
    }
  }

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'model' : 'user'
    const isToolMessage =
      role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((block: any) => block?.type === 'tool_result')
    if (!isToolMessage) flushToolMedia()
    const content = message.content

    if (role === 'user') {
      const parts: any[] = []
      if (typeof content === 'string') {
        if (content.length) parts.push({ text: content })
      } else if (Array.isArray(content)) {
        const functionParts: any[] = []
        for (const block of content) {
          if (typeof block === 'string') {
            parts.push({ text: block })
            continue
          }
          if (!block || typeof block !== 'object') continue
          if (block.type === 'text' && typeof block.text === 'string') {
            parts.push({ text: block.text })
          } else if (block.type === 'image') {
            const inline = dataUrlFromSource(block.source)
            if (inline) parts.push({ inlineData: { mimeType: inline.mimeType, data: inline.data } })
            else if (block.source?.type === 'url' && block.source.url) {
              parts.push({ fileData: { mimeType: block.source.media_type || 'image/png', fileUri: block.source.url } })
            }
          } else if (block.type === 'document') {
            const text = stringifyToolResultContent(block.content ?? block.source)
            if (text) parts.push({ text })
          } else if (block.type === 'tool_result') {
            const callId = block.tool_use_id ?? block.toolUseId ?? ''
            const originalName = toolNamesById.get(callId) ?? 'tool'
            const wireName = wireNameForOriginal(originalName, toolCompat)
            const parsed = parseToolResultContent(block.content)
            const inlineParts: any[] = []
            for (const media of parsed.media) {
              if (media.data) {
                inlineParts.push({
                  inlineData: { mimeType: media.mediaType, data: media.data },
                })
              } else if (media.url) {
                ;(pendingToolMedia ??= []).push({
                  fileData: { mimeType: media.mediaType, fileUri: media.url },
                })
              }
            }
            functionParts.push({
              functionResponse: {
                ...(omitIds || !callId ? {} : { id: callId }),
                name: wireName,
                response: { name: wireName, content: parsed.text },
                ...(inlineParts.length > 0 ? { parts: inlineParts } : {}),
              },
            })
          }
        }
        if (functionParts.length > 0) {
          const previous = contents[contents.length - 1]
          const previousHasResponse =
            previous?.role === 'user' &&
            Array.isArray(previous.parts) &&
            previous.parts.some((part: any) => part.functionResponse)
          if (previousHasResponse) previous.parts.push(...functionParts)
          else contents.push({ role: 'user', parts: [...parts, ...functionParts] })
          continue
        }
      }
      if (parts.length > 0) contents.push({ role: 'user', parts })
      continue
    }

    const parts: any[] = []
    let hasSignedToolCall = false
    if (typeof content === 'string') {
      if (content.length) parts.push({ text: content })
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          parts.push({ text: block })
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          parts.push({ text: block.thinking, thought: true })
        } else if (block.type === 'tool_use') {
          const mapped = mapToolUseForWire(block.name ?? '', normalizeToolInput(block.input), toolCompat)
          parts.push({
            functionCall: {
              ...(omitIds ? {} : { id: block.id || createToolId() }),
              name: mapped.name,
              args: mapped.input ?? {},
            },
            thoughtSignature: !hasSignedToolCall ? 'skip_thought_signature_validator' : undefined,
          })
          hasSignedToolCall = true
        }
      }
    }
    if (parts.length > 0) contents.push({ role: 'model', parts })
  }
  flushToolMedia()

  const request: Json = {
    contents,
  }
  if (system) request.systemInstruction = { parts: [{ text: system }] }
  if (tools && tools.length > 0) {
    request.tools = [
      {
        functionDeclarations: tools.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description ?? '',
          parametersJsonSchema: tool.function.parameters ?? { type: 'object', properties: {} },
        })),
      },
    ]
    const choice = body.tool_choice
    if (choice && typeof choice === 'object') {
      const type = (choice as any).type
      if (type === 'auto') request.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
      else if (type === 'any') request.toolConfig = { functionCallingConfig: { mode: 'ANY' } }
      else if (type === 'none') request.toolConfig = { functionCallingConfig: { mode: 'NONE' } }
      else if (type === 'tool') {
        const name = mapAnthropicToolChoiceName(choice, toolCompat)
        if (name) {
          request.toolConfig = {
            functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] },
          }
        }
      }
    }
  }
  const generationConfig: Json = {}
  if (typeof body.max_tokens === 'number') generationConfig.maxOutputTokens = body.max_tokens
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature
  if (typeof body.top_p === 'number') generationConfig.topP = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    generationConfig.stopSequences = body.stop_sequences
  }
  const geminiEffort = requestedEffortFromBody(body)
  if (geminiEffort) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingLevel: geminiThinkingEffort(geminiEffort),
    }
    if (geminiEffort === 'none') {
      generationConfig.thinkingConfig.thinkingBudget = 0
    }
  } else if (body.thinking?.type === 'enabled') {
    generationConfig.thinkingConfig = { includeThoughts: true }
    if (typeof body.thinking.budget_tokens === 'number') {
      generationConfig.thinkingConfig.thinkingBudget = body.thinking.budget_tokens
    }
  }
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig
  return { request, toolCompat }
}

export function mapGeminiUsage(usage: any): {
  input?: number
  output?: number
  cacheRead?: number
} {
  if (!usage || typeof usage !== 'object') return {}
  const prompt =
    (typeof usage.promptTokenCount === 'number' ? usage.promptTokenCount : 0) +
    (typeof usage.toolUsePromptTokenCount === 'number' ? usage.toolUsePromptTokenCount : 0)
  const visible = typeof usage.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : undefined
  const thoughts = typeof usage.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : 0
  const output = visible !== undefined ? visible + thoughts : undefined
  return {
    input: prompt,
    output,
    cacheRead: typeof usage.cachedContentTokenCount === 'number' ? usage.cachedContentTokenCount : undefined,
  }
}

export const GEMINI_CONTENT_FILTER_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
])

export function geminiStopReason(finishReason: string | undefined, hasToolCalls: boolean, blocked: boolean): string {
  if (blocked) return 'end_turn'
  if (!finishReason) return hasToolCalls ? 'tool_use' : 'end_turn'
  if (finishReason === 'STOP') return hasToolCalls ? 'tool_use' : 'end_turn'
  if (finishReason === 'MAX_TOKENS') return 'max_tokens'
  if (GEMINI_CONTENT_FILTER_REASONS.has(finishReason)) return 'end_turn'
  if (finishReason === 'MALFORMED_FUNCTION_CALL' || finishReason === 'UNEXPECTED_TOOL_CALL') {
    return hasToolCalls ? 'tool_use' : 'end_turn'
  }
  return hasToolCalls ? 'tool_use' : 'end_turn'
}

export interface GeminiParserState {
  hasToolCalls: boolean
  blocked: boolean
  failed?: boolean
  finishReason?: string
  continuationToken?: string
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  toolCounter: number
}

export function processGeminiPayload(payload: string, sink: ProtocolSink, state: GeminiParserState): void {
  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return
  }
  if (!event || typeof event !== 'object') return
  if (event.error) {
    state.failed = true
    sink.fail(event.error.message || event.error.status || 'Gemini provider error')
    return
  }
  if (event.promptFeedback?.blockReason) state.blocked = true
  if (event.usageMetadata) {
    const mapped = mapGeminiUsage(event.usageMetadata)
    state.usage = mergeUsage(state.usage, mapped)
  }
  const candidate = event.candidates?.[0]
  if (!candidate) return
  const rawFinish = candidate.finishReason
  if (typeof candidate.continuationToken === 'string' && candidate.continuationToken) {
    state.continuationToken = candidate.continuationToken
  }
  if (typeof rawFinish === 'string' && rawFinish && rawFinish !== 'FINISH_REASON_UNSPECIFIED') {
    state.finishReason = rawFinish
  }
  const parts = candidate.content?.parts
  if (!Array.isArray(parts)) return
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (typeof part.text === 'string' && part.text.length > 0) {
      if (part.thought === true) sink.thinking(part.text)
      else sink.text(part.text)
      continue
    }
    if (part.functionCall && typeof part.functionCall.name === 'string') {
      state.hasToolCalls = true
      const id = part.functionCall.id || createToolId()
      const key = `gemini-tool-${state.toolCounter++}`
      const args =
        part.functionCall.args === undefined ? {} : part.functionCall.args
      sink.toolCall(key, id, part.functionCall.name, JSON.stringify(args))
    }
  }
  if (state.finishReason === 'CONTINUATION' && state.continuationToken) {
    state.finishReason = undefined
  }
}

export async function handleGeminiRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { request, toolCompat } = buildGeminiRequest(body, resolved)
  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel
  const omitIds = geminiOmitsCallIds(resolved.wireModelID || resolved.modelID)

  // Gemini splits long responses across requests connected by continuationToken.
  const fetchHop = async (
    continuationToken: string | undefined,
    stream: boolean,
    hopSignal: AbortSignal | undefined,
  ): Promise<Response> => {
    const payload = continuationToken ? { ...request, continuationToken } : request
    try {
      const url = stream ? undefined : nonStreamEndpoint(resolved)
      return await postProtocolRequest(resolved, token, payload, hopSignal, url)
    } catch (error: any) {
      if (error instanceof ProtocolRequestError) return error.toResponse()
      return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
    }
  }

  if (!body.stream) {
    try {
      const collector = createCollectorSink(resolved, requestedModel, toolCompat)
      const state: GeminiParserState = {
        hasToolCalls: false,
        blocked: false,
        usage: {},
        toolCounter: 0,
      }
      let current = await fetchHop(undefined, false, signal)
      if (!current.ok) return translateUpstreamError(current)
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const parsed = await current.json()
        if (parsed?.error) {
          return anthropicErrorResponse(
            400,
            parsed.error.message || parsed.error.status || 'Gemini provider error',
            'invalid_request_error',
          )
        }
        if (parsed?.usageMetadata) state.usage = mergeUsage(state.usage, mapGeminiUsage(parsed.usageMetadata))
        if (parsed?.promptFeedback?.blockReason) state.blocked = true
        const candidate = parsed?.candidates?.[0]
        const finish = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined
        if (finish && finish !== 'FINISH_REASON_UNSPECIFIED' && finish !== 'CONTINUATION') {
          state.finishReason = finish
        }
        const parts = candidate?.content?.parts
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (!part || typeof part !== 'object') continue
            if (typeof part.text === 'string' && part.text.length > 0) {
              if (part.thought === true) collector.thinking(part.text)
              else collector.text(part.text)
              continue
            }
            if (part.functionCall && typeof part.functionCall.name === 'string') {
              state.hasToolCalls = true
              const id = omitIds ? createToolId() : part.functionCall.id || createToolId()
              const key = `gemini-tool-${state.toolCounter++}`
              const args = part.functionCall.args === undefined ? {} : part.functionCall.args
              collector.toolCall(key, id, part.functionCall.name, JSON.stringify(args))
            }
          }
        }
        const tokenValue = typeof candidate?.continuationToken === 'string' ? candidate.continuationToken : undefined
        if (tokenValue && (finish === undefined || finish === 'CONTINUATION')) {
          current = await fetchHop(tokenValue, false, signal)
          if (!current.ok) return translateUpstreamError(current)
          state.finishReason = undefined
          continue
        }
        break
      }
      return anthropicMessageResponse(
        collector.build(geminiStopReason(state.finishReason, state.hasToolCalls, state.blocked), state.usage),
      )
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  return protocolSSEResponse(
    async (sink, streamSignal) => {
      const state: GeminiParserState = {
        hasToolCalls: false,
        blocked: false,
        usage: {},
        toolCounter: 0,
      }
      let current = await fetchHop(undefined, true, streamSignal)
      if (!current.ok) {
        sink.fail(`Upstream request failed with HTTP ${current.status}`)
        return
      }
      for (let hop = 0; hop < 16; hop += 1) {
        if (!current.body) {
          sink.fail('OpenCode returned an empty response body.')
          return
        }
        await readSSEPayloads(current, (payload) => processGeminiPayload(payload, sink, state), streamSignal)
        if (state.failed) return
        const needsContinuation =
          state.continuationToken !== undefined &&
          (state.finishReason === undefined || state.finishReason === 'CONTINUATION' ||
            state.finishReason === 'FINISH_REASON_UNSPECIFIED')
        if (!needsContinuation) break
        const continuationToken = state.continuationToken
        state.continuationToken = undefined
        state.finishReason = undefined
        current = await fetchHop(continuationToken, true, streamSignal)
        if (!current.ok) {
          sink.fail(`Upstream continuation failed with HTTP ${current.status}`)
          return
        }
      }
      sink.finish(geminiStopReason(state.finishReason, state.hasToolCalls, state.blocked), state.usage)
    },
    resolved,
    requestedModel,
    toolCompat,
    signal,
  )
}
