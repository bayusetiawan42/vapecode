import {
  getProviderEnvCandidates,
  hasOpenCodeResolvedCredentialAccess,
  resolveOpenCodeModel,
  type ResolvedOpenCodeModel,
} from '../config.js'
import { getCachedOpenCodePlanStatusSync, getCachedOpenCodePlanStatusForCredential } from '../plan.js'
import {
  getBucketById,
  getBucketHealth,
  getBucketMaxRotations,
  getActiveBucketId,
  getExplicitActiveBucket,
  hasExplicitProviderBuckets,
  syncOpenCodeOAuthBucketsFromConnect,
  isBucketAutoRotateEnabled,
  logBucketRotation,
  recordBucketFailure,
  recordBucketSuccess,
  resetErrorStreakForRequest,
  selectBucketForRequest,
  shouldRotateBucket,
  type ProviderBucketEntry,
} from '../buckets.js'
import { classifyProviderFailure } from './classify.js'
import { OpenCodeAuthError, resolveOpenCodeCredential } from '../auth.js'
import { resolveOpenCodeUserAgent } from '../constants.js'
import {
  getHeader,
  mergeCustomHeaders,
  setAuthHeader,
  setOpenCodeSessionHeaders,
} from './headers.js'
import {
  anthropicErrorResponse,
  anthropicMessageResponse,
  betaTokenFromRejection,
  isBetaRejection,
  isEffortRejection,
  isFieldRejection,
  lowerEffortLevel,
  readUpstreamError,
  translateUpstreamError,
} from './errors.js'
import { encodeRequestBody } from './encoding.js'
import { openHopFetchFor, readRequestBody } from './transport.js'
import { NINEROUTER_PROVIDER_ID, formatNineRouterUnavailableError } from '../ninerouter.js'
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
import { ensureFreebuffRun, ensureFreebuffSession, FreebuffApiError } from '../../freebuff/api.js'
import { ensureFreebuffToken } from '../../freebuff/login.js'
import { handleResponsesRequest } from '../protocols/openai-responses.js'
import { handleGeminiRequest } from '../protocols/gemini.js'
import { handleInteractionsRequest } from '../protocols/google-interactions.js'
import { handleMistralRequest } from '../protocols/mistral-chat.js'

function freeModelAuthMode(): 'public' | 'oauth' {
  const raw = process.env.VAPECODE_OPENCODE_FREE_AUTH?.trim().toLowerCase()
  if (raw === 'oauth' || raw === 'public') return raw
  return 'public'
}

/**
 * Effective free-model auth mode for a resolved credential: explicit env
 * wins; otherwise a `/connect` account credential promotes to `oauth` so
 * the free quota follows the account (the durable lane if upstream moves
 * off per-IP accounting) instead of being silently replaced by `public`.
 * Anonymous `public` remains the default only when there is no account
 * credential at all.
 */
export function effectiveFreeModelAuthMode(credentialSource: string): 'public' | 'oauth' {
  const raw = process.env.VAPECODE_OPENCODE_FREE_AUTH?.trim().toLowerCase()
  if (raw === 'oauth' || raw === 'public') return raw
  return credentialSource === 'vapecode:connect' ? 'oauth' : freeModelAuthMode()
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

// Strip-and-retry / lower-and-retry / gateway-rewrite resend (CCNVFA Wave 3,
// ADAPT of 2.1.276/280/295/304/305/310 strip-and-retry, 2.1.314
// lower-and-retry, 2.1.334 bounded gateway 400/422 resend). The official
// mechanisms assumed the Anthropic Messages API; on the OpenCode bridge the
// route layer resends a stripped/lowered body — bounded so a rewriting
// gateway can never brick the session with an infinite resend loop.
// Kill-switch: VAPECODE_DISABLE_STRIP_RETRY=1.

const MAX_STRIP_RETRIES = 2
const MAX_EFFORT_RETRIES = 2
const MAX_GATEWAY_RESENDS = 2

/** Extract the current effort level from a request body (output_config-first). */
function bodyEffort(body: Json): string | undefined {
  const fromOutputConfig = body?.output_config?.effort
  if (typeof fromOutputConfig === 'string' && fromOutputConfig.trim()) {
    return fromOutputConfig.trim().toLowerCase()
  }
  const fromThinking = thinkingLevelFromBudget(body)
  return fromThinking
}

function thinkingLevelFromBudget(body: Json): string | undefined {
  if (body?.thinking?.type !== 'enabled') return undefined
  const budget = typeof body.thinking.budget_tokens === 'number' ? body.thinking.budget_tokens : 0
  return budget <= 2048 ? 'low' : budget >= 16000 ? 'high' : 'medium'
}

/**
 * Strip the offending beta token(s) from a comma-separated anthropic-beta
 * header value. Falls back to removing advisor/context-1m tokens when the
 * rejection did not name a specific token.
 */
function stripBetaHeader(headerValue: string | undefined, offending?: string): string | undefined {
  if (!headerValue) return undefined
  const tokens = headerValue
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean)
  if (tokens.length === 0) return undefined
  const lowerOffending = offending?.toLowerCase()
  const kept = tokens.filter((token) => {
    const lower = token.toLowerCase()
    if (lowerOffending && lower === lowerOffending) return false
    if (!lowerOffending && (lower.includes('advisor') || lower.includes('context-1m'))) return false
    return true
  })
  return kept.length > 0 ? kept.join(',') : undefined
}

/**
 * Strip beta-gated / gateway-rejected fields from a cloned request body:
 * output_config/context_management (when named in the rejection),
 * advisor server_tool_use blocks, redacted_thinking blocks, and
 * tool_reference blocks in tool results. Mutates the clone in place.
 */
function stripRejectedFields(body: Json, rejectionText: string): void {
  const text = rejectionText.toLowerCase()
  const mentions = (needle: string) => text.includes(needle)

  if (mentions('output_config') || mentions('effort')) {
    delete body.output_config
  }
  if (mentions('context_management') || mentions('context-1m')) {
    delete body.context_management
  }
  if (mentions('thinking') && mentions('unsupported')) {
    delete body.thinking
  }
  if (
    mentions('advisor') ||
    mentions('redacted_thinking') ||
    mentions('tool_reference') ||
    mentions('toolsearch') ||
    mentions('tool-search') ||
    mentions('tool search')
  ) {
    if (!Array.isArray(body.messages)) return
    for (const message of body.messages) {
      if (!message || typeof message !== 'object' || !Array.isArray(message.content)) continue
      message.content = message.content.filter((block: any) => {
        if (!block || typeof block !== 'object') return true
        if (block.type === 'server_tool_use' && block.name === 'advisor') return false
        if (block.type === 'redacted_thinking') return false
        if (block.type === 'tool_result' && Array.isArray(block.content)) {
          block.content = block.content.filter(
            (inner: any) => !(inner && typeof inner === 'object' && inner.type === 'tool_reference'),
          )
        }
        return true
      })
    }
  }
}

/**
 * Lower the reasoning effort in a cloned request body by one rung. Covers
 * output_config.effort (Anthropic passthrough), thinking budget (stepped
 * down sequentially), and the translated-protocol effort fields. Returns
 * false when there is nothing left to lower.
 */
function lowerBodyEffort(body: Json): boolean {
  const outputConfig = body?.output_config
  if (outputConfig && typeof outputConfig === 'object' && typeof outputConfig.effort === 'string') {
    const lowered = lowerEffortLevel(outputConfig.effort)
    if (lowered === undefined) {
      delete outputConfig.effort
      if (Object.keys(outputConfig).length === 0) delete body.output_config
    } else {
      outputConfig.effort = lowered
    }
    return true
  }
  if (typeof body.reasoning_effort === 'string') {
    const lowered = lowerEffortLevel(body.reasoning_effort)
    if (lowered === undefined) delete body.reasoning_effort
    else body.reasoning_effort = lowered
    return true
  }
  if (body.reasoning && typeof body.reasoning === 'object' && typeof body.reasoning.effort === 'string') {
    const lowered = lowerEffortLevel(body.reasoning.effort)
    if (lowered === undefined) delete body.reasoning.effort
    else body.reasoning.effort = lowered
    return true
  }
  if (body.reasoning && typeof body.reasoning === 'object' && typeof body.reasoning.thinking_level === 'string') {
    const lowered = lowerEffortLevel(body.reasoning.thinking_level)
    if (lowered === undefined) delete body.reasoning.thinking_level
    else body.reasoning.thinking_level = lowered
    return true
  }
  if (body.thinkingConfig && typeof body.thinkingConfig === 'object' && typeof body.thinkingConfig.thinkingLevel === 'string') {
    const lowered = lowerEffortLevel(body.thinkingConfig.thinkingLevel)
    if (lowered === undefined) delete body.thinkingConfig.thinkingLevel
    else body.thinkingConfig.thinkingLevel = lowered
    return true
  }
  if (body.thinking && typeof body.thinking === 'object' && body.thinking.type === 'enabled') {
    const budget = typeof body.thinking.budget_tokens === 'number' ? body.thinking.budget_tokens : 0
    const steps: Array<[number, number]> = [
      [16000, 8192],
      [8192, 4096],
      [4096, 2048],
      [2048, 1024],
    ]
    for (const [threshold, next] of steps) {
      if (budget >= threshold) {
        body.thinking.budget_tokens = next
        return true
      }
    }
    delete body.thinking
    return true
  }
  return false
}

/** Remove thinking/replayed-thinking fields for the gateway-rewrite final resend (2.1.334). */
function stripThinkingFields(body: Json): boolean {
  let changed = false
  if (body.thinking !== undefined) {
    delete body.thinking
    changed = true
  }
  if (body.output_config?.effort !== undefined && body.output_config) {
    delete body.output_config.effort
    if (Object.keys(body.output_config).length === 0) delete body.output_config
    changed = true
  }
  if (body.reasoning_effort !== undefined) {
    delete body.reasoning_effort
    changed = true
  }
  if (body.reasoning !== undefined) {
    delete body.reasoning
    changed = true
  }
  if (body.thinkingConfig !== undefined) {
    delete body.thinkingConfig
    changed = true
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message || typeof message !== 'object' || !Array.isArray(message.content)) continue
      const before = message.content.length
      message.content = message.content.filter(
        (block: any) =>
          !(block && typeof block === 'object' && (block.type === 'thinking' || block.type === 'redacted_thinking')),
      )
      if (message.content.length !== before) changed = true
    }
  }
  return changed
}

function stripRetryDisabled(): boolean {
  const raw = process.env.VAPECODE_DISABLE_STRIP_RETRY?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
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
  bucketID?: string
}> {
  const resolved = resolveOpenCodeModel(requestedModel)
  // OpenHop is strictly the anonymous `public` lane (egress rotation resets
  // per-/64 quota): short-circuit before reading any credential source so
  // /connect tokens or OPENCODE_API_KEY can never touch OpenHop.
  if (resolved.providerID === 'openhop') {
    return { resolved, token: 'public', credentialSource: 'opencode:public' }
  }
  // Heal once per request: accounts signed in after explicit buckets
  // already existed (before the post-sign-in sync landed) join the
  // rotation set instead of staying stranded in the connect store.
  if (resolved.providerID === 'opencode') {
    try {
      syncOpenCodeOAuthBucketsFromConnect()
    } catch {
      // Best-effort; the explicit list still resolves below.
    }
  }
  // Explicit buckets take precedence over the legacy single config key:
  // once a provider has bucket entries, the sticky active bucket is the
  // first credential (env still wins inside resolveOpenCodeCredential).
  // A cooling-down or auth-error active is skipped at resolve time so
  // a fresh request never re-hits a bucket whose quota is known spent
  // when a ready sibling exists.
  let explicitBucket = hasExplicitProviderBuckets(resolved.providerID)
    ? getExplicitActiveBucket(resolved.providerID)
    : undefined
  if (explicitBucket && isBucketAutoRotateEnabled()) {
    const health = getBucketHealth(explicitBucket.id)
    const cooling =
      health.status === 'auth-error' ||
      (health.status === 'cooldown' && health.cooldownUntil !== undefined && health.cooldownUntil > Date.now())
    if (cooling) {
      const readyPick = selectBucketForRequest(resolved.providerID, {
        filter: (bucket) =>
          !(
            resolved.providerID === 'opencode' &&
            !resolved.free &&
            bucket.kind === 'oauth' &&
            getCachedOpenCodePlanStatusForCredential(bucket.id) === 'free'
          ),
      })
      if (readyPick && !readyPick.exhausted) explicitBucket = readyPick.bucket
    }
  }
  const credential = await resolveOpenCodeCredential({
    providerID: resolved.providerID,
    provider: resolved.provider,
    baseURL: resolved.baseURL,
    ...(explicitBucket ? { bucketID: explicitBucket.id } : {}),
  })
  // Seed the sticky bucket id for virtual buckets too (migrated
  // /connect accounts, implicit config key) so rotation works before
  // any explicit bucket file exists. Env credentials stay bucket-less.
  let bucketID = credential.bucketID
  if (
    !bucketID &&
    !credential.source.startsWith('env:') &&
    credential.source !== 'local'
  ) {
    bucketID = getActiveBucketId(resolved.providerID)
  }
  return {
    resolved,
    token: credential.token,
    credentialSource: credential.source,
    ...(bucketID ? { bucketID } : {}),
  }
}

/**
 * Provider-bucket rotation wrapper (outer loop). Both the Anthropic
 * passthrough and the translated-protocol handlers replay a fully
 * materialized Json body per attempt, so switching credentials between
 * attempts is safe. Rotation only happens BEFORE response bytes reach
 * the caller: a non-ok response, or a thrown pre-response error.
 * Payload-shaped failures (400 invalid-request, context-overflow,
 * content-filter, media-limit, payload-too-large, invalid-reasoning)
 * and FreeLimitGoActiveError never rotate — another key cannot fix the
 * request. Mid-stream failures are never spliced: this wrapper only
 * sees whole responses (or thrown errors before headers).
 *
 * Error-streak contract: reset to 0 at request start; each rotatable
 * failure increments it; at most maxRotations (10) rotations per
 * request; any 2xx resets it to 0 and promotes the winner to sticky
 * active. When all buckets are on cooldown the loop stops immediately
 * with a translated exhaustion error — no spinning, no waiting.
 */
interface BucketRotationContext {
  resolved: ResolvedOpenCodeModel
  /** Current credential source (updated as buckets rotate). */
  credentialSource: string
  /** Current bucket id, when the live credential came from a bucket. */
  bucketID?: string
  signal?: AbortSignal
}

async function bucketTokenFor(
  ctx: BucketRotationContext,
  bucket: ProviderBucketEntry,
): Promise<{ token: string | undefined; source: string }> {
  const credential = await resolveOpenCodeCredential({
    providerID: ctx.resolved.providerID,
    provider: ctx.resolved.provider,
    baseURL: ctx.resolved.baseURL,
    bucketID: bucket.id,
  })
  return { token: credential.token, source: credential.source }
}

async function executeWithBucketRotation(
  ctx: BucketRotationContext,
  initialToken: string | undefined,
  attempt: (token: string | undefined) => Promise<Response>,
): Promise<Response> {
  const providerID = ctx.resolved.providerID
  // openhop: strictly anonymous, never bucketed. env credentials: a
  // single fixed credential by explicit user choice — never rotated.
  // Toggle off: stick to the active bucket and surface errors.
  const rotationEnabled =
    providerID !== 'openhop' &&
    !ctx.credentialSource.startsWith('env:') &&
    isBucketAutoRotateEnabled()

  if (!rotationEnabled) {
    // Even without rotation, a bucket success must reset the streak
    // and stick (single-bucket providers included).
    resetErrorStreakForRequest(providerID)
    const response = await attempt(initialToken)
    if (response.ok && ctx.bucketID) {
      recordBucketSuccess(providerID, ctx.bucketID)
    }
    return response
  }

  resetErrorStreakForRequest(providerID)
  const maxRotations = getBucketMaxRotations()
  const requirePaidPlan = providerID === 'opencode' && !ctx.resolved.free
  const planFilter = (bucket: ProviderBucketEntry): boolean => {
    if (!requirePaidPlan) return true
    if (bucket.kind !== 'oauth') return true
    // Skip buckets cached as free-plan so paid models are never
    // hammered with a free account's token. 'unknown' passes through
    // (the upstream 403 then classifies and rotates on).
    return getCachedOpenCodePlanStatusForCredential(bucket.id) !== 'free'
  }

  let token = initialToken
  let currentBucketID = ctx.bucketID
  let bucketsTried = 0
  const triedLabels: string[] = []

  for (;;) {
    let response: Response
    try {
      response = await attempt(token)
    } catch (error: any) {
      // Pre-response throw (token refresh invalid_grant, network error
      // before headers, or a protocol-construction failure).
      if (ctx.signal?.aborted || error?.name === 'AbortError') throw error
      const bucket = currentBucketID ? getBucketById(providerID, currentBucketID) : undefined
      if (!bucket) throw error
      const classification = classifyProviderFailure({
        status: undefined,
        message: error?.message ?? String(error),
      })
      if (!shouldRotateBucket(classification, { isOpenHop: providerID === 'openhop', signal: ctx.signal, isNetworkError: true })) {
        throw error
      }
      bucketsTried += 1
      triedLabels.push(bucket.label)
      const recorded = recordBucketFailure(providerID, bucket.id, {
        kind: classification.kind,
        message: error?.message ?? String(error),
      })
      logBucketRotation(
        `${providerID}: bucket "${bucket.label}" failed before response (${classification.kind}, streak ${recorded.errorStreak}/${maxRotations})`,
      )
      const next = recorded.canRotate
        ? selectBucketForRequest(providerID, { filter: planFilter })
        : undefined
      if (!next || next.exhausted) {
        return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
      }
      try {
        const nextCredential = await bucketTokenFor(ctx, next.bucket)
        token = nextCredential.token
        ctx.credentialSource = nextCredential.source
        currentBucketID = next.bucket.id
        ctx.bucketID = next.bucket.id
      } catch (tokenError: any) {
        // Refresh failure on the next bucket (e.g. invalid_grant):
        // mark it auth-error and keep rotating within the budget.
        const nextRecorded = recordBucketFailure(providerID, next.bucket.id, {
          kind: 'authentication',
          message: tokenError?.message ?? String(tokenError),
        })
        logBucketRotation(
          `${providerID}: bucket "${next.bucket.label}" credential refresh failed (authentication, streak ${nextRecorded.errorStreak}/${maxRotations})`,
        )
        bucketsTried += 1
        triedLabels.push(next.bucket.label)
        if (!nextRecorded.canRotate) {
          return anthropicErrorResponse(502, tokenError?.message ?? String(tokenError), 'api_error')
        }
        const retry = selectBucketForRequest(providerID, { filter: planFilter })
        if (!retry || retry.exhausted) {
          return anthropicErrorResponse(502, tokenError?.message ?? String(tokenError), 'api_error')
        }
        // Loop continues on the retry bucket via the catch path below
        // by rethrowing into the failure handling is complex; instead
        // resolve it here and retry the attempt on the next iteration.
        try {
          const retryCredential = await bucketTokenFor(ctx, retry.bucket)
          token = retryCredential.token
          ctx.credentialSource = retryCredential.source
          currentBucketID = retry.bucket.id
          ctx.bucketID = retry.bucket.id
        } catch {
          return anthropicErrorResponse(502, tokenError?.message ?? String(tokenError), 'api_error')
        }
        continue
      }
      continue
    }

    if (response.ok) {
      if (currentBucketID) {
        recordBucketSuccess(providerID, currentBucketID)
        const bucket = getBucketById(providerID, currentBucketID)
        if (bucket && bucketsTried > 0) {
          logBucketRotation(
            `${providerID}: succeeded on "${bucket.label}"; error streak reset (0/${maxRotations})`,
          )
        }
      }
      return response
    }

    // Non-ok response: classify on a clone so the body stays readable
    // for the final translated error when rotation gives up.
    const peek = await readUpstreamError(response.clone())
    const classification = classifyProviderFailure({
      status: response.status,
      message: peek.message,
      rawBody: peek.text,
      data: peek.parsed,
      headers: response.headers,
    })
    const bucket = currentBucketID ? getBucketById(providerID, currentBucketID) : undefined
    if (!bucket || !shouldRotateBucket(classification, { isOpenHop: providerID === 'openhop', signal: ctx.signal })) {
      return translateUpstreamError(response)
    }

    bucketsTried += 1
    triedLabels.push(bucket.label)
    const recorded = recordBucketFailure(providerID, bucket.id, {
      kind: classification.kind,
      message: peek.message,
      body: peek.parsed,
      headers: response.headers,
    })
    logBucketRotation(
      `${providerID}: rotated "${bucket.label}" -> next (${classification.kind}, streak ${recorded.errorStreak}/${maxRotations})`,
    )

    if (!recorded.canRotate) {
      return response
    }

    const next = selectBucketForRequest(providerID, { filter: planFilter })
    if (!next || next.exhausted) {
      // All remaining buckets are on cooldown/auth-error/disabled:
      // stop immediately (no spinning) and surface the plain translated
      // upstream error, without bucket-rotation details.
      return response
    }

    try {
      const nextCredential = await bucketTokenFor(ctx, next.bucket)
      token = nextCredential.token
      ctx.credentialSource = nextCredential.source
      currentBucketID = next.bucket.id
      ctx.bucketID = next.bucket.id
    } catch (tokenError: any) {
      const nextRecorded = recordBucketFailure(providerID, next.bucket.id, {
        kind: 'authentication',
        message: tokenError?.message ?? String(tokenError),
      })
      logBucketRotation(
        `${providerID}: bucket "${next.bucket.label}" credential refresh failed (authentication, streak ${nextRecorded.errorStreak}/${maxRotations})`,
      )
      bucketsTried += 1
      triedLabels.push(next.bucket.label)
      if (!nextRecorded.canRotate) {
        return response
      }
      const retry = selectBucketForRequest(providerID, { filter: planFilter })
      if (!retry || retry.exhausted) {
        return response
      }
      try {
        const retryCredential = await bucketTokenFor(ctx, retry.bucket)
        token = retryCredential.token
        ctx.credentialSource = retryCredential.source
        currentBucketID = retry.bucket.id
        ctx.bucketID = retry.bucket.id
      } catch {
        return response
      }
    }
  }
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
  let bucketID: string | undefined
  try {
    const result = await resolveResolvedAndToken(requestedModel)
    resolved = result.resolved
    token = result.token
    credentialSource = result.credentialSource
    bucketID = result.bucketID
  } catch (error: any) {
    if (error instanceof OpenCodeAuthError) {
      return anthropicErrorResponse(401, error.message, 'authentication_error')
    }
    return anthropicErrorResponse(500, error?.message ?? String(error), 'api_error')
  }

  const incomingHeaders = init?.headers
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

  if (resolved.providerID === 'openhop') {
    if (!resolved.free) {
      return anthropicErrorResponse(
        403,
        `Model ${resolved.displayModel} is not a free model. OpenHop only serves *-free models. Use opencode/${resolved.modelID} after /connect instead.`,
        'permission_error',
      )
    }
  } else if (resolved.providerID === 'opencode') {
    // OpenCode always requires /connect (or an explicit OPENCODE_API_KEY) —
    // even for *-free models. Anonymous free models live under `openhop`.
    if (!hasOpenCodeResolvedCredentialAccess(credentialSource)) {
      return anthropicErrorResponse(
        401,
        `OpenCode requires /connect to use ${resolved.displayModel}. Run /connect to sign in, or use openhop/${resolved.modelID} for free models without signing in.`,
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
    (resolved.providerID === 'openhop' || resolved.providerID === 'opencode') &&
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
    mergeCustomHeaders(headers, resolved.provider, resolved.providerID === 'openhop')
    // setAuthHeader runs per attempt inside rotateCtx below; when
    // rotation is disabled it still runs once via `attempt`.
    headers.set('user-agent', resolveOpenCodeUserAgent())
    setOpenCodeSessionHeaders(headers)

    // Free OpenCode models on the Messages API need the same request-shape
    // adaptations every other protocol applies; paid passthrough is verbatim.
    const freeAdapt =
      (resolved.providerID === 'openhop' || resolved.providerID === 'opencode') && resolved.free
        ? adaptFreeAnthropicBody(wireBody)
        : undefined
    const requestSource = freeAdapt ? freeAdapt.adaptedBody : wireBody
    const buildUpstreamBody = (source: Json): Json => ({
      ...source,
      ...(resolved.provider?.body ?? {}),
      model: resolved.wireModelID,
    })
    // Zen gzip per attempt: each retry rebuilds the body, so compression
    // and the content-encoding header are recomputed together and never
    // carried stale into a plain fallback (or vice versa).
    const postUpstream = async (source: Json): Promise<Response> => {
      const encoded = await encodeRequestBody(
        resolved,
        resolved.baseURL,
        JSON.stringify(buildUpstreamBody(source)),
      )
      if (encoded.encoding === 'gzip') headers.set('content-encoding', 'gzip')
      else headers.delete('content-encoding')
      return openHopFetchFor(resolved, resolved.baseURL, {
        method: 'POST',
        headers,
        body: encoded.body,
        signal,
      })
    }
    const rotateCtx: BucketRotationContext = {
      resolved,
      credentialSource,
      ...(bucketID ? { bucketID } : {}),
      ...(signal ? { signal } : {}),
    }
    const anthropicAttempt = async (attemptToken: string | undefined): Promise<Response> => {
      setAuthHeader(headers, resolved, attemptToken)
      try {
        let upstream = await postUpstream(requestSource)
      // Strip-and-retry / lower-and-retry / gateway-rewrite resend (2.1.276/
      // 280/295/304/305/310 + 2.1.314 + 2.1.334): gateways reject betas or
      // fields the Anthropic API accepts and fail every request. Resend a
      // stripped/lowered body a bounded number of times instead. Each
      // mechanism fires at most its budget; exhausted budgets surface the
      // translated upstream error (cause preserved via the original text).
      let stripRetries = 0
      let effortRetries = 0
      let gatewayResends = 0
      let currentSource: Json = requestSource
      while (!upstream.ok && !signal?.aborted && !stripRetryDisabled()) {
        const peek = await readUpstreamError(upstream.clone())
        const status = upstream.status
        const text = peek.text
        const message = peek.message

        if (
          stripRetries < MAX_STRIP_RETRIES &&
          (isBetaRejection(status, text, peek.parsed, peek.error, message) ||
            isFieldRejection(status, text, peek.parsed, peek.error, message))
        ) {
          stripRetries += 1
          const nextSource: Json = JSON.parse(JSON.stringify(currentSource))
          stripRejectedFields(nextSource, `${text} ${message}`)
          currentSource = nextSource
          const offending = betaTokenFromRejection(text)
          const strippedBeta = stripBetaHeader(getHeader(incomingHeaders, 'anthropic-beta'), offending)
          if (strippedBeta) headers.set('anthropic-beta', strippedBeta)
          else headers.delete('anthropic-beta')
          upstream = await postUpstream(currentSource)
          continue
        }

        if (
          effortRetries < MAX_EFFORT_RETRIES &&
          isEffortRejection(status, text, peek.parsed, peek.error, message)
        ) {
          effortRetries += 1
          const nextSource: Json = JSON.parse(JSON.stringify(currentSource))
          if (lowerBodyEffort(nextSource)) {
            currentSource = nextSource
            upstream = await postUpstream(currentSource)
            continue
          }
          break
        }

        if ((status === 400 || status === 422) && gatewayResends < MAX_GATEWAY_RESENDS) {
          gatewayResends += 1
          const nextSource: Json = JSON.parse(JSON.stringify(currentSource))
          if (gatewayResends === 2) stripThinkingFields(nextSource)
          currentSource = nextSource
          upstream = await postUpstream(currentSource)
          continue
        }

        break
      }
      if (!upstream.ok) return translateUpstreamError(upstream, resolved.providerID)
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
        const message =
          resolved.providerID === NINEROUTER_PROVIDER_ID
            ? formatNineRouterUnavailableError(resolved.baseURL, error)
            : `OpenCode request failed: ${error?.message ?? String(error)}`
        return anthropicErrorResponse(502, message, 'api_error')
      }
    }
    return executeWithBucketRotation(rotateCtx, token, anthropicAttempt)
  }

  // Translated protocols (OpenAI/Gemini/etc.): effort rejection gets a
  // lower-and-retry here (2.1.314) — vapecode clamps locally in effort.ts but
  // never retries when the upstream rejects the level. Bounded to
  // MAX_EFFORT_RETRIES lowered resends; exhausted budgets surface the
  // translated error. Beta/field stripping is Anthropic-passthrough only
  // (these paths translate effort and drop advisor/thinking blocks).
  type ProtocolHandler = (
    body: Json,
    resolvedArg: ResolvedOpenCodeModel,
    tokenArg: string | undefined,
    signalArg: AbortSignal | undefined,
  ) => Promise<Response>
  // api -> handler map, mirroring OpenCode's protocol dispatch: adding a
  // wire API is one entry here plus one handler in protocols/. Unknown
  // apis fall through to openai-chat, which is also the resolution default.
  const handlerByApi: Partial<Record<string, ProtocolHandler>> = {
    'openai-responses': handleResponsesRequest,
    'gemini-generate-content': handleGeminiRequest,
    'google-interactions': handleInteractionsRequest,
    'mistral-chat': handleMistralRequest,
    'openai-chat': handleOpenAIChatRequest,
  }

  const handler: ProtocolHandler = handlerByApi[resolved.api] ?? handleOpenAIChatRequest
  const translatedAttempt = async (attemptToken: string | undefined): Promise<Response> => {
    // Freebuff auto-login: when admission rejects the token (401/403),
    // renew it once via the temp.tf sign-in and retry admission+run
    // instead of surfacing "run vapecode freebuff login" mid-request.
    // `ensureFreebuffToken({ force: true })` is single-flight, so
    // concurrent attempts share one browser login, and its failure
    // cooldown stops a broken login from looping inside one request.
    let effectiveToken = attemptToken
    if (resolved.providerID === 'freebuff') {
      const admit = async (): Promise<void> => {
        const freebuffToken = effectiveToken ?? token ?? ''
        await ensureFreebuffSession(freebuffToken, resolved.wireModelID, { signal })
        await ensureFreebuffRun(freebuffToken, resolved.wireModelID, { signal })
      }
      try {
        await admit()
      } catch (error: any) {
        const status = error instanceof FreebuffApiError ? error.status : undefined
        const isAuthRejection = status === 401 || status === 403
        if (!isAuthRejection || signal?.aborted) {
          if (error instanceof FreebuffApiError) {
            const kind =
              error.status === 401
                ? 'authentication_error'
                : error.status === 403
                  ? 'permission_error'
                  : 'api_error'
            return anthropicErrorResponse(error.status || 502, error.message, kind)
          }
          return anthropicErrorResponse(
            502,
            `Freebuff session admission failed: ${error?.message ?? String(error)}`,
            'api_error',
          )
        }
        try {
          effectiveToken = await ensureFreebuffToken({ ...(signal ? { signal } : {}), force: true })
        } catch (loginError: any) {
          return anthropicErrorResponse(
            502,
            `Freebuff auto-login failed: ${loginError?.message ?? String(loginError)}`,
            'api_error',
          )
        }
        if (effectiveToken === (attemptToken ?? token)) {
          // Renewal returned the same token (another attempt already
          // refreshed the store): retry admission once with it.
        }
        try {
          await admit()
        } catch (retryError: any) {
          if (retryError instanceof FreebuffApiError) {
            const kind =
              retryError.status === 401
                ? 'authentication_error'
                : retryError.status === 403
                  ? 'permission_error'
                  : 'api_error'
            return anthropicErrorResponse(retryError.status || 502, retryError.message, kind)
          }
          return anthropicErrorResponse(
            502,
            `Freebuff session admission failed: ${retryError?.message ?? String(retryError)}`,
            'api_error',
          )
        }
      }
    }
    const wireToken = effectiveToken ?? attemptToken
    let response = await handler(wireBody, resolved, wireToken, signal)
    let loweredRetries = 0
    let currentWireBody: Json = wireBody
    while (
      !response.ok &&
      !signal?.aborted &&
      !stripRetryDisabled() &&
      loweredRetries < MAX_EFFORT_RETRIES &&
      (response.status === 400 || response.status === 422)
    ) {
      const peek = await readUpstreamError(response.clone())
      if (!isEffortRejection(response.status, peek.text, peek.parsed, peek.error, peek.message)) break
      const nextBody: Json = JSON.parse(JSON.stringify(currentWireBody))
      if (!lowerBodyEffort(nextBody)) break
      loweredRetries += 1
      currentWireBody = nextBody
      response = await handler(currentWireBody, resolved, wireToken, signal)
    }
    return collapseIfStreamed(response, callerWantedStream, signal)
  }
  const translatedCtx: BucketRotationContext = {
    resolved,
    credentialSource,
    ...(bucketID ? { bucketID } : {}),
    ...(signal ? { signal } : {}),
  }
  return executeWithBucketRotation(translatedCtx, token, translatedAttempt)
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
