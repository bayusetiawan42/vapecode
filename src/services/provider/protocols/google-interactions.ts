import type { ResolvedOpenCodeModel } from '../config.js'
import {
  createCollectorSink,
  createToolId,
  getSystemWithEnv,
  mapAnthropicToolChoiceName,
  mapToolUseForWire,
  normalizeToolInput,
  prepareWireTools,
  protocolSSEResponse,
  requestedEffortFromBody,
  parseToolResultContent,
  stringifyToolResultContent,
  thinkingBudgetEffort,
  wireNameForOriginal,
  type Json,
  type ProtocolSink,
  type ToolCompat,
} from './shared.js'
import {
  anthropicErrorResponse,
  anthropicMessageResponse,
  translateUpstreamError,
} from '../route/errors.js'
import {
  isAbortError,
  ProtocolRequestError,
  postProtocolRequest,
  readSSEPayloads,
} from '../route/transport.js'
import { mergeUsage } from '../route/usage.js'

function dataUrlFromSource(source: any): { mimeType: string; data: string } | undefined {
  if (source?.type === 'base64' && source.data) {
    return { mimeType: source.media_type || 'image/png', data: source.data }
  }
  return undefined
}

export function buildInteractionsRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const system = getSystemWithEnv(body, resolved)
  const steps: any[] = []
  const messages = Array.isArray(body.messages) ? body.messages : []

  const toolNamesById = new Map<string, string>()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block.id) toolNamesById.set(block.id, block.name ?? '')
    }
  }

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    const messageStart = steps.length
    const appendContentStep = (type: 'user_input' | 'model_output', content: any) => {
      const last = steps[steps.length - 1]
      if (steps.length > messageStart && last?.type === type) {
        last.content.push(content)
      } else {
        steps.push({ type, content: [content] })
      }
    }

    if (role === 'user') {
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
      for (const block of blocks) {
        if (typeof block === 'string') {
          if (block.length) appendContentStep('user_input', { type: 'text', text: block })
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          if (block.text.length) appendContentStep('user_input', { type: 'text', text: block.text })
        } else if (block.type === 'image') {
          const inline = dataUrlFromSource(block.source)
          if (inline) {
            appendContentStep('user_input', {
              type: 'image',
              data: inline.data,
              mime_type: inline.mimeType,
            })
          } else if (block.source?.type === 'url' && block.source.url) {
            appendContentStep('user_input', {
              type: 'image',
              uri: block.source.url,
              mime_type: block.source.media_type || 'image/png',
            })
          }
        } else if (block.type === 'document') {
          const text = stringifyToolResultContent(block.content ?? block.source)
          if (text) appendContentStep('user_input', { type: 'text', text })
        } else if (block.type === 'tool_result') {
          const callId = block.tool_use_id ?? block.toolUseId ?? ''
          const originalName = toolNamesById.get(callId) ?? 'tool'
          const wireName = wireNameForOriginal(originalName, toolCompat)
          const parsed = parseToolResultContent(block.content)
          let result: any = parsed.text
          if (parsed.media.length > 0) {
            const items: any[] = []
            if (parsed.text) items.push({ type: 'text', text: parsed.text })
            for (const media of parsed.media) {
              if (media.data) {
                items.push({ type: 'image', data: media.data, mime_type: media.mediaType })
              } else if (media.url) {
                items.push({ type: 'image', uri: media.url, mime_type: media.mediaType })
              }
            }
            result = items
          }
          steps.push({
            type: 'function_result',
            call_id: callId,
            name: wireName,
            result,
            ...(block.is_error ? { is_error: true } : {}),
          })
        }
      }
      continue
    }

    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
    let hasSignedStep = false
    for (const block of blocks) {
      if (typeof block === 'string') {
        if (block.length) appendContentStep('model_output', { type: 'text', text: block })
        continue
      }
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.length) appendContentStep('model_output', { type: 'text', text: block.text })
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        const thoughtSignature =
          typeof block.signature === 'string' && block.signature ? block.signature : undefined
        steps.push({
          type: 'thought',
          ...(thoughtSignature !== undefined ? { signature: thoughtSignature } : {}),
          summary: block.thinking ? [{ type: 'text', text: block.thinking }] : undefined,
        })
        if (thoughtSignature !== undefined) hasSignedStep = true
      } else if (block.type === 'tool_use') {
        const mapped = mapToolUseForWire(block.name ?? '', normalizeToolInput(block.input), toolCompat)
        const toolSignature =
          typeof block.signature === 'string' && block.signature ? block.signature : undefined
        steps.push({
          type: 'function_call',
          id: block.id || createToolId(),
          name: mapped.name,
          arguments: mapped.input ?? {},
          signature: toolSignature ?? (!hasSignedStep ? 'skip_thought_signature_validator' : undefined),
        })
        if (toolSignature !== undefined) hasSignedStep = true
      }
    }
  }

  const request: Json = {
    model: resolved.wireModelID,
    input: steps,
    stream: true,
    store: false,
  }
  if (system) request.system_instruction = system
  if (tools && tools.length > 0) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description ?? '',
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
    }))
  }
  const generationConfig: Json = {}
  if (typeof body.max_tokens === 'number') generationConfig.max_output_tokens = body.max_tokens
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature
  if (typeof body.top_p === 'number') generationConfig.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    generationConfig.stop_sequences = body.stop_sequences
  }
  if (tools && tools.length > 0 && body.tool_choice && typeof body.tool_choice === 'object') {
    const type = (body.tool_choice as any).type
    if (type === 'auto') generationConfig.tool_choice = 'auto'
    else if (type === 'any') generationConfig.tool_choice = 'any'
    else if (type === 'none') generationConfig.tool_choice = 'none'
    else if (type === 'tool') {
      const name = mapAnthropicToolChoiceName(body.tool_choice, toolCompat)
      if (name) generationConfig.tool_choice = { allowed_tools: { mode: 'any', tools: [name] } }
    }
  }
  const interactionsEffort = requestedEffortFromBody(body)
  if (interactionsEffort) {
    generationConfig.thinking_level = interactionsThinkingLevel(interactionsEffort)
    generationConfig.thinking_summaries = 'auto'
  } else if (body.thinking?.type === 'enabled') {
    const budgetEffort = thinkingBudgetEffort(body)
    generationConfig.thinking_level = budgetEffort ?? 'high'
    generationConfig.thinking_summaries = 'auto'
  }
  if (Object.keys(generationConfig).length > 0) request.generation_config = generationConfig
  return { request, toolCompat }
}

export interface InteractionsParserState {
  hop: number
  hasToolCalls: boolean
  steps: Map<number, { type: string; id: string; name: string; hasArgs: boolean }>
  hopUsage?: any
  hopUsageList: any[]
  status?: string
  continuationToken?: string
  terminal: boolean
  failed: boolean
  failureMessage?: string
}

function interactionsThinkingLevel(effort: string): string {
  if (effort === 'xhigh' || effort === 'max') return 'high'
  if (effort === 'none') return 'minimal'
  if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') return effort
  return 'medium'
}

function interactionsStepKey(state: InteractionsParserState, index: number): string {
  return `interactions-${state.hop}-${index}`
}

export function mapInteractionsUsage(usages: any[]): { input?: number; output?: number; cacheRead?: number } {
  const list = usages.filter((u) => u && typeof u === 'object')
  if (list.length === 0) return {}
  const first = list[0]
  const sum = (field: string) => {
    let total = 0
    let seen = false
    for (const u of list) {
      if (typeof u[field] === 'number') {
        total += u[field]
        seen = true
      }
    }
    return seen ? total : undefined
  }
  const input = first.total_input_tokens ?? undefined
  const cached = first.total_cached_tokens ?? undefined
  const thought = sum('total_thought_tokens') ?? 0
  const text = sum('total_output_tokens')
  const output = text !== undefined ? text + thought : thought > 0 ? thought : undefined
  return { input, output, cacheRead: cached }
}

// Merge interactions usage objects from events within a hop without letting
// absent fields erase values seen earlier.
function mergeHopUsage(existing: any, incoming: any): any {
  const base = existing && typeof existing === 'object' ? existing : {}
  const merge = incoming && typeof incoming === 'object' ? incoming : {}
  const toStandard = (usage: any) => ({
    input: typeof usage.total_input_tokens === 'number' ? usage.total_input_tokens : undefined,
    output: typeof usage.total_output_tokens === 'number' ? usage.total_output_tokens : undefined,
    cacheRead: typeof usage.total_cached_tokens === 'number' ? usage.total_cached_tokens : undefined,
  })
  const mergedStandard = mergeUsage(toStandard(base), toStandard(merge))
  const result: Json = { ...base }
  for (const [key, value] of Object.entries(merge)) {
    if (value !== undefined) result[key] = value
  }
  if (typeof mergedStandard.input === 'number') result.total_input_tokens = mergedStandard.input
  if (typeof mergedStandard.output === 'number') result.total_output_tokens = mergedStandard.output
  if (typeof mergedStandard.cacheRead === 'number') {
    result.total_cached_tokens = mergedStandard.cacheRead
  }
  return result
}

export function processInteractionsPayload(
  payload: string,
  sink: ProtocolSink,
  state: InteractionsParserState,
): void {
  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return
  }
  if (!event || typeof event !== 'object') return
  switch (event.event_type) {
    case 'step.start': {
      const step = event.step ?? {}
      const index = typeof event.index === 'number' ? event.index : 0
      state.steps.set(index, {
        type: step.type,
        id: step.id ?? '',
        name: step.name ?? '',
        hasArgs: false,
      })
      if (step.type === 'thought') {
        for (const part of Array.isArray(step.summary) ? step.summary : []) {
          if (typeof part?.text === 'string') sink.thinking(part.text)
        }
      } else if (step.type === 'model_output') {
        for (const part of Array.isArray(step.content) ? step.content : []) {
          if (typeof part?.text === 'string') sink.text(part.text)
        }
      } else if (step.type === 'function_call') {
        state.hasToolCalls = true
        const key = interactionsStepKey(state, index)
        sink.toolStart(key, step.id || createToolId(), step.name ?? '')
        if (step.arguments && typeof step.arguments === 'object' && Object.keys(step.arguments).length > 0) {
          sink.toolArgs(key, JSON.stringify(step.arguments))
          const entry = state.steps.get(index)
          if (entry) entry.hasArgs = true
        }
      }
      break
    }
    case 'step.delta': {
      const delta = event.delta ?? {}
      const index = typeof event.index === 'number' ? event.index : 0
      const step = state.steps.get(index)
      if (!step) break
      if (delta.type === 'text' && step.type === 'model_output' && typeof delta.text === 'string') {
        sink.text(delta.text)
      } else if (delta.type === 'thought_summary' && step.type === 'thought') {
        const text = delta.content?.text
        if (typeof text === 'string') sink.thinking(text)
      } else if (delta.type === 'arguments_delta' && step.type === 'function_call') {
        if (typeof delta.arguments === 'string') {
          sink.toolArgs(interactionsStepKey(state, index), delta.arguments)
          step.hasArgs = true
        }
      }
      break
    }
    case 'step.stop': {
      const index = typeof event.index === 'number' ? event.index : 0
      const step = state.steps.get(index)
      if (step?.type === 'function_call') {
        sink.toolDone(interactionsStepKey(state, index))
      }
      break
    }
    case 'interaction.status_update': {
      if (event.usage && typeof event.usage === 'object') {
        state.hopUsage = mergeHopUsage(state.hopUsage, event.usage)
      }
      if (typeof event.status === 'string') state.status = event.status
      if (typeof event.continuation_token === 'string' && event.continuation_token) {
        state.continuationToken = event.continuation_token
      }
      break
    }
    case 'interaction.created':
    case 'unknown':
      break
    case 'interaction.completed': {
      const interaction = event.interaction ?? {}
      if (interaction.usage && typeof interaction.usage === 'object') {
        state.hopUsage = mergeHopUsage(state.hopUsage, interaction.usage)
      }
      if (typeof interaction.continuation_token === 'string' && interaction.continuation_token) {
        state.continuationToken = interaction.continuation_token
      }
      state.status = interaction.status
      if (interaction.status === 'requires_continuation') {
        state.terminal = false
      } else if (interaction.status === 'failed' || interaction.status === 'cancelled') {
        const errors = Array.isArray(interaction.errors) ? interaction.errors : []
        const messages = errors
          .map((error: any) => (typeof error?.message === 'string' ? error.message.trim() : ''))
          .filter(Boolean)
        state.failed = true
        sink.fail(messages.length > 0 ? messages.join('\n') : `Google Interactions ${interaction.status}`)
      } else if (interaction.status === 'completed' || interaction.status === 'requires_action' || interaction.status === 'incomplete') {
        state.terminal = true
      } else {
        state.failed = true
        sink.fail(`Unexpected terminal Interactions status: ${interaction.status}`)
      }
      break
    }
    case 'error': {
      const err = event.error ?? {}
      const message =
        (typeof err?.message === 'string' && err.message.trim()) ||
        (typeof err?.code === 'string' && err.code) ||
        'Google Interactions stream error'
      state.failed = true
      sink.fail(message)
      break
    }
    default:
      break
  }
}

export async function handleInteractionsRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const built = buildInteractionsRequest(body, resolved)
  const toolCompat = built.toolCompat
  const extraBody = resolved.provider?.body
  const request: Json =
    extraBody && typeof extraBody === 'object' ? { ...built.request, ...extraBody } : built.request
  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel

  const fetchHop = async (
    continuationToken?: string,
    requestSignal?: AbortSignal,
  ): Promise<Response> => {
    const payload: Json = continuationToken
      ? { ...request, continuation_token: continuationToken }
      : request
    try {
      return await postProtocolRequest(resolved, token, payload, requestSignal ?? signal)
    } catch (error: any) {
      // User abort: rethrow so the SDK sees AbortError (not a 499 response).
      if (isAbortError(error) || (requestSignal ?? signal)?.aborted) throw error
      if (error instanceof ProtocolRequestError) return error.toResponse()
      return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
    }
  }

  const interactionsFinish = (state: InteractionsParserState): string => {
    if (state.status === 'requires_action' || (state.status === 'completed' && state.hasToolCalls)) {
      return 'tool_use'
    }
    if (state.status === 'incomplete') return 'max_tokens'
    return 'end_turn'
  }

  // Runs one stream of Interactions events across continuation hops, feeding the
  // same sink and accumulating usage from every hop.
  const runInteractions = async (
    sink: ProtocolSink,
    requestSignal?: AbortSignal,
  ): Promise<InteractionsParserState> => {
    const usageList: any[] = []
    let hasToolCalls = false
    let status: string | undefined
    let failureMessage: string | undefined
    const trackedSink: ProtocolSink = {
      text: (text) => sink.text(text),
      thinking: (text) => sink.thinking(text),
      toolStart: (key, id, wireName) => sink.toolStart(key, id, wireName),
      toolArgs: (key, delta) => sink.toolArgs(key, delta),
      toolDone: (key, fullArgs) => sink.toolDone(key, fullArgs),
      toolCall: (key, id, wireName, argsJson) => sink.toolCall(key, id, wireName, argsJson),
      finish: (stopReason, usage) => sink.finish(stopReason, usage),
      fail: (message) => {
        failureMessage = message
        sink.fail(message)
      },
    }
    let current = await fetchHop(undefined, requestSignal)
    if (!current.ok) {
      const translated = await translateUpstreamError(current)
      const text = await translated.text().catch(() => '')
      let message = `Upstream request failed with HTTP ${current.status}`
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed?.error?.message === 'string' && parsed.error.message) message = parsed.error.message
      } catch {
        if (text) message = text
      }
      trackedSink.fail(message)
      return {
        hop: 0,
        hasToolCalls: false,
        steps: new Map(),
        hopUsageList: usageList,
        status: undefined,
        terminal: false,
        failed: true,
      }
    }
    let state: InteractionsParserState = {
      hop: 0,
      hasToolCalls: false,
      steps: new Map(),
      hopUsageList: usageList,
      terminal: false,
      failed: false,
    }
    for (let hop = 0; hop < 16; hop += 1) {
      if (!current.body) {
        trackedSink.fail('OpenCode returned an empty response body.')
        state.failed = true
        return state
      }
      state = {
        hop,
        hasToolCalls,
        steps: new Map(),
        hopUsageList: usageList,
        status,
        continuationToken: undefined,
        terminal: false,
        failed: false,
      }
      await readSSEPayloads(
        current,
        (payload) => processInteractionsPayload(payload, trackedSink, state),
        requestSignal,
      )
      if (requestSignal?.aborted) {
        state.failed = true
        state.failureMessage = failureMessage
        return state
      }
      if (state.failed) {
        state.failureMessage = failureMessage
        return state
      }
      hasToolCalls = state.hasToolCalls
      status = state.status
      if (state.hopUsage) {
        usageList.push(state.hopUsage)
        state.hopUsage = undefined
      }
      if (state.terminal) {
        state.hasToolCalls = hasToolCalls
        state.status = status
        return state
      }
      if (state.status !== 'requires_continuation') {
        trackedSink.fail('Google Interactions stream ended before completion.')
        state.failed = true
        state.failureMessage = failureMessage
        return state
      }
      const tokenValue = state.continuationToken
      if (!tokenValue) {
        trackedSink.fail('Google Interactions continued without a token.')
        state.failed = true
        state.failureMessage = failureMessage
        return state
      }
      const next = await fetchHop(tokenValue, requestSignal)
      if (!next.ok) {
        trackedSink.fail(`Upstream continuation failed with HTTP ${next.status}`)
        state.failed = true
        state.failureMessage = failureMessage
        return state
      }
      current = next
    }
    trackedSink.fail('Google Interactions exceeded the continuation limit.')
    state.failed = true
    state.failureMessage = failureMessage
    return state
  }

  if (!body.stream) {
    try {
      const collector = createCollectorSink(resolved, requestedModel, toolCompat)
      const state = await runInteractions(collector, signal)
      if (state.failed) {
        return anthropicErrorResponse(
          502,
          state.failureMessage ?? 'Google Interactions stream failed.',
          'api_error',
        )
      }
      const message = collector.build(
        interactionsFinish(state),
        mapInteractionsUsage(state.hopUsageList),
      )
      return anthropicMessageResponse(message)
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
      const state = await runInteractions(sink, streamSignal)
      if (state.failed) return
      sink.finish(interactionsFinish(state), mapInteractionsUsage(state.hopUsageList))
    },
    resolved,
    requestedModel,
    toolCompat,
    signal,
  )
}
