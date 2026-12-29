import {
  isContextLengthErrorMessage,
  PROMPT_TOO_LONG_ERROR_MESSAGE,
} from '../../api/errors.js'
import { classifyProviderFailure } from './classify.js'
import { setDiscoveredOpenCodeUserAgent } from '../constants.js'

type Json = Record<string, any>

export function mapErrorType(status: number, upstreamType?: unknown): string {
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

export function anthropicErrorResponse(
  status: number,
  message: string,
  type?: string,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', 'application/json')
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
      headers,
    },
  )
}

export function isUpstreamModelNotFound(status: number, parsed: any, error: any, message: string): boolean {
  if (status !== 400 && status !== 404) return false
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  if (code === 'model_not_found') return true
  const haystack = `${typeof message === 'string' ? message : ''} ${
    typeof parsed?.message === 'string' ? parsed.message : ''
  }`.toLowerCase()
  return /model_not_found|model not found|does not exist|unknown model|invalid model/.test(
    haystack,
  )
}

function isUpstreamFreeUsageLimit(
  status: number,
  rawText: string,
  parsed: any,
  error: any,
  message: string,
): boolean {
  if (status !== 429) return false
  const haystack = [
    rawText,
    typeof error?.type === 'string' ? error.type : '',
    typeof error?.code === 'string' ? error.code : '',
    typeof parsed?.type === 'string' ? parsed.type : '',
    typeof parsed?.error === 'string' ? parsed.error : '',
    typeof message === 'string' ? message : '',
  ].join(' ')
  return /free[\s_-]*(usage[\s_-]*)?limit/i.test(haystack)
}

/**
 * Detection helpers for gateway/beta rejections (CCNVFA Wave 3, ADAPT):
 * official strip-and-retry / lower-and-retry mechanisms assumed the
 * Anthropic Messages API; on the OpenCode bridge they are reimplemented by
 * matching rejection substrings here and resending a stripped/lowered body
 * from the route layer (bounded, once each). Patterns cover the shapes
 * gateways/OpenCode endpoints return for unsupported betas or fields.
Detection patterns (2.1.276/280/295/304/305/310 advisor/beta/field rejection;
2.1.314 effort rejection; 2.1.334 gateway 400/422 rewrite).
 */
const BETA_REJECTION_PATTERNS: RegExp[] = [
  /unknown beta/i,
  /unsupported beta/i,
  /invalid beta/i,
  /beta header/i,
  /anthropic-beta/i,
  /unrecognized.*beta|beta.*not (?:supported|recognized|enabled)/i,
  /advisor_20\d+/i,
  /context-1m/i,
  /context_management/i,
  /prompt-caching-scope/i,
  /effort-20\d+/i,
  /tool[-_]search.*(?:beta|not supported|unknown|unsupported|unavailable)/i,
  /tool_reference/i,
  /diagnostics.*(?:beta|not supported|unknown)/i,
  /structured[-_ ]?outputs?.*(?:beta|not supported)/i,
  /interleaved[-_]thinking/i,
  /anthropic-version/i,
]

const FIELD_REJECTION_PATTERNS: RegExp[] = [
  /unknown (?:field|parameter|argument)/i,
  /unsupported (?:field|parameter)/i,
  /unrecognized (?:field|parameter)/i,
  /additional properties are not allowed.*(?:output_config|context_management|thinking|tool_choice)/i,
  /'output_config'[\s\S]{0,60}(?:unknown|unsupported|unrecognized)/i,
  /"output_config"[\s\S]{0,60}(?:unknown|unsupported|unrecognized)/i,
  /extras: ?\[.*(?:output_config|context_management)/i,
  /\boutput_config\b.*(?:not supported|unknown|unrecognized|unsupported|invalid)/i,
  /\bcontext_management\b.*(?:not supported|unknown|unrecognized)/i,
  /\bthinking\b.*(?:not supported|unknown|unrecognized).*(?:field|parameter)/i,
  /\badvisor\b.*(?:not supported|unknown|unrecognized|unavailable)/i,
]

const EFFORT_REJECTION_PATTERNS: RegExp[] = [
  /invalid effort/i,
  /effort.*(?:too high|exceeds|not supported|unsupported|invalid)/i,
  /unsupported effort/i,
  /reasoning_effort.*(?:invalid|unsupported|not supported)/i,
  /reasoning.*effort.*(?:invalid|unsupported)/i,
  /thinking.*effort/i,
]

function rejectionHaystack(text: string, parsed: any, error: any, message?: string): string {
  return [
    text,
    typeof error?.message === 'string' ? error.message : '',
    typeof error?.code === 'string' ? error.code : '',
    typeof error?.type === 'string' ? error.type : '',
    typeof parsed?.message === 'string' ? parsed.message : '',
    typeof message === 'string' ? message : '',
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * True when an upstream 400/422 names an unsupported beta header value or a
 * known beta-gated field, so the route layer can strip it and resend once.
 */
export function isBetaRejection(status: number, text: string, parsed: any, error?: any, message?: string): boolean {
  if (status !== 400 && status !== 422) return false
  const haystack = rejectionHaystack(text, parsed, error ?? parsed?.error ?? parsed, message)
  return BETA_REJECTION_PATTERNS.some((pattern) => pattern.test(haystack))
}

/** True when an upstream 400/422 names an unsupported request field. */
export function isFieldRejection(status: number, text: string, parsed: any, error?: any, message?: string): boolean {
  if (status !== 400 && status !== 422) return false
  const haystack = rejectionHaystack(text, parsed, error ?? parsed?.error ?? parsed, message)
  return FIELD_REJECTION_PATTERNS.some((pattern) => pattern.test(haystack))
}

/** True when the upstream rejection is about the reasoning effort level. */
export function isEffortRejection(status: number, text: string, parsed: any, error?: any, message?: string): boolean {
  if (status !== 400 && status !== 422) return false
  const haystack = rejectionHaystack(text, parsed, error ?? parsed?.error ?? parsed, message)
  return EFFORT_REJECTION_PATTERNS.some((pattern) => pattern.test(haystack))
}

/** Effort ladder for lower-and-retry (2.1.314): each retry steps down one rung. */
const EFFORT_LADDER = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'] as const

/**
 * Next-lower effort for a rejected level, or undefined when already at the
 * floor (nothing left to lower). Unknown levels map to 'low'.
 */
export function lowerEffortLevel(effort: string | undefined): string | undefined {
  if (!effort) return undefined
  const normalized = effort.trim().toLowerCase()
  const index = EFFORT_LADDER.indexOf(normalized as (typeof EFFORT_LADDER)[number])
  if (index === -1) return 'low'
  return EFFORT_LADDER[index + 1]
}

/**
 * Extract the offending beta token named by a rejection message, when one is
 * present (e.g. "unknown beta: advisor_20260301"). Used to strip exactly
 * that beta instead of the whole header.
 */
export function betaTokenFromRejection(text: string): string | undefined {
  const match =
    text.match(/(?:beta[:\s"']+)([a-z0-9][a-z0-9_-]*)/i) ??
    text.match(/([\w-]+_20\d{6}[\w-]*)/)
  return match?.[1]?.trim().toLowerCase() || undefined
}

/**
 * Upstream free-tier gate refusals (Zen v2): `403 FreeTierError` when the
 * request does not look like the official OpenCode client, and `426` when
 * the client version is below the gateway minimum. Both are honest,
 * actionable signals — surface them with remediation instead of forwarding
 * the terse gateway wording.
 */
export function isFreeTierGateError(status: number, text: string, parsed: any, error: any): boolean {
  const haystack = [
    text,
    typeof error?.type === 'string' ? error.type : '',
    typeof error?.code === 'string' ? error.code : '',
    typeof parsed?.error?.type === 'string' ? parsed.error.type : '',
  ].join(' ')
  if (status === 403 && /freetiererror|free tier can only be used from within opencode/i.test(haystack)) {
    return true
  }
  if (status === 426 && /upgrade.?required|newer is required|version.*too old|update.*required/i.test(haystack)) {
    return true
  }
  return false
}

/**
 * Freebuff upstream free-mode gate: the server refuses direct API chat
 * completions with `403 free_mode_cli_required`, limiting free mode to its
 * official CLI. Vapecode surfaces this as a terminal, explained refusal
 * instead of forwarding the terse upstream wording (or retrying it).
 */
export function isFreebuffCliGateError(
  status: number,
  text: string,
  parsed: any,
  error: any,
): boolean {
  if (status !== 403) return false
  const haystack = [
    text,
    typeof parsed?.error === 'string' ? parsed.error : '',
    typeof error?.code === 'string' ? error.code : '',
    typeof error?.type === 'string' ? error.type : '',
    typeof parsed?.error?.code === 'string' ? parsed.error.code : '',
    typeof parsed?.error?.type === 'string' ? parsed.error.type : '',
  ].join(' ')
  return /free_mode_cli_required|free mode is only available through the freebuff cli/i.test(
    haystack,
  )
}

function isGoActiveRefusalError(text: string, parsed: any, error: any): boolean {
  return (
    /freelimitgoactiveerror|go_active/i.test(
      [
        text,
        typeof error?.type === 'string' ? error.type : '',
        typeof parsed?.error?.type === 'string' ? parsed.error.type : '',
        typeof parsed?.metadata?.reason === 'string' ? parsed.metadata.reason : '',
      ].join(' '),
    )
  )
}

/**
 * Read an error response body once, returning both the parsed JSON and the
 * raw text (for rejection-pattern matching). The route layer uses this to
 * decide strip/lower retries before translating the error for the caller.
 */
export async function readUpstreamError(
  response: Response,
): Promise<{ text: string; parsed: any; error: any; message: string }> {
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
  return { text, parsed, error, message }
}

export async function translateUpstreamError(
  response: Response,
  providerID?: string,
): Promise<Response> {
  const { text, parsed, error } = await readUpstreamError(response)
  let message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof parsed?.message === 'string' && parsed.message) ||
    (text && text.trim().slice(0, 2000)) ||
    `Upstream request failed with HTTP ${response.status}`
  // A 503 from the gateway almost always means the provider behind it is
  // momentarily unavailable (model endpoint down, restarting, or under
  // maintenance) — not a Vapecode problem. Say so in plain words instead of
  // forwarding the upstream's terse "Endpoint is unavailable" verbatim, so
  // users don't read it as a Vapecode failure and give up on the tool.
  if (response.status === 503) {
    const upstreamDetail =
      (typeof error?.message === 'string' && error.message) ||
      (typeof parsed?.message === 'string' && parsed.message) ||
      ''
    message =
      'The model provider is temporarily unavailable — its servers may be restarting or under maintenance right now. This is on the provider side, not a Vapecode problem: wait a moment and retry, or switch to another model.' +
      (upstreamDetail ? ` (Upstream said: ${upstreamDetail})` : '')
  }
  if (isUpstreamModelNotFound(response.status, parsed, error, message)) {
    message += ' Run `vapecode models refresh` if this model was recently removed or renamed.'
  }
  // Context-length rejections from OpenAI-compat gateways ("Your request
  // resulted in more tokens than this model's maximum context length …")
  // are normalized to Anthropic's prompt-too-long wording so the SDK-side
  // classifier (getAssistantMessageFromError) and compact's retry-truncate
  // loop recognize them identically — previously the verbatim gateway 400
  // text missed every 'prompt is too long' substring check and /compact
  // dead-ended telling the user to compact a conversation that had just
  // proved too long. The count-bearing raw variants keep their numbers so
  // getPromptTooLongTokenGap still parses the gap for the truncation drop.
  // The canonical prefix goes first so the content text always starts with
  // PROMPT_TOO_LONG_ERROR_MESSAGE regardless of the upstream sentence.
  // Classify BEFORE the prompt-too-long rewrite below, on the original
  // upstream wording. The priority order is load-bearing and copied from
  // the reference: media limits and byte-size payloads are checked BEFORE
  // context overflow, so a gateway that wraps a body cap in
  // context-length wording ("request body too large: prompt is too long")
  // trims instead of compacting the conversation; quota is checked
  // before authentication so a 403 carrying a quota code is never
  // mislabeled as a credentials problem.
  const failure = classifyProviderFailure({
    status: response.status,
    message,
    rawBody: text,
    data: parsed,
    headers: response.headers,
  })
  const contextLengthError =
    response.status === 400 &&
    (failure.kind === 'context-overflow' || isContextLengthErrorMessage(message)) &&
    !failure.codes.includes('request_too_large')
  if (contextLengthError) {
    const counts = message.match(
      /\((\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)\s*maximum\)/i,
    ) ?? message.match(/(\d[\d,]*)\s*tokens?\s*>/)
    message = counts
      ? `${PROMPT_TOO_LONG_ERROR_MESSAGE}: ${counts[1]} tokens > ${counts[2]} maximum`
      : `${PROMPT_TOO_LONG_ERROR_MESSAGE}: ${message}`
  }
  const rotationIneffective = response.headers.get('x-openhop-giveup') === 'rotation-ineffective'
  const freeTierGate = isFreeTierGateError(response.status, text, parsed, error)
  const freebuffGate = isFreebuffCliGateError(response.status, text, parsed, error)
  const goActive = isGoActiveRefusalError(text, parsed, error)
  if (freebuffGate) {
    message +=
      ' Freebuff upstream is refusing this direct API request: free mode is limited to the official Freebuff CLI, so vapecode cannot complete chat through the freebuff provider right now. Use the official Freebuff CLI for freebuff models, or switch to an OpenCode/OpenHop model. (WARP/Playwright only affect sign-in and egress; they do not lift this upstream gate.)'
  } else if (rotationIneffective) {
    message +=
      ' Vapecode rotated egress several times and the free limit persisted on every network address, so the free quota now appears to follow your account instead of your IP: run /connect for free models via your account, wait for the daily reset, or configure your own API key for a provider.'
  } else if (freeTierGate) {
    if (response.status === 426) {
      // Learn the gateway's minimum client version from its own wording
      // ("OpenCode 1.18.0 or newer is required...", ">= 1.18.0",
      // "minimum version 1.18.0") so the next request already satisfies
      // it instead of failing the same way forever. Patterns are tried
      // in order and each is anchored to a requirement phrase, so the
      // client's own version mentioned elsewhere in the sentence is
      // never mistaken for the floor.
      const minimum =
        message.match(/>=\s*v?(\d+\.\d+\.\d+)/i)?.[1] ??
        message.match(/(\d+\.\d+\.\d+)\s*(?:or\s+(?:newer|higher|later)|\+)/i)?.[1] ??
        message.match(/minimum[^0-9]*(\d+\.\d+\.\d+)/i)?.[1] ??
        message.match(/upgrade\s+to\s+v?(\d+\.\d+\.\d+)/i)?.[1]
      if (minimum) setDiscoveredOpenCodeUserAgent(minimum)
    }
    message +=
      response.status === 426
        ? ' The OpenCode gateway requires a newer client version for the free tier: update Vapecode, or run /connect to use free models via your account.'
        : ' The OpenCode gateway only serves free models to requests from the official OpenCode client: run /connect to use free models via your account, or configure your own API key for a provider.'
  } else if (goActive) {
    if (!message.includes('OpenCode Go model')) {
      message +=
        ' This workspace has OpenCode Go; switch to an OpenCode Go model (or run /connect with a paid plan).'
    }
  } else if (
    isUpstreamFreeUsageLimit(response.status, text, parsed, error, message) &&
    !message.includes('01:05 UTC')
  ) {
    message +=
      ' The free-model quota is per network egress and resets daily around 01:05 UTC; wait and retry, switch models, or run /connect with a paid OpenCode plan for higher limits.'
  } else if (
    failure.kind === 'quota-exceeded' &&
    !message.includes('top up or check the billing settings')
  ) {
    message +=
      ' The provider reported the account quota or balance is exhausted: top up or check the billing settings for this provider, or switch to another model or provider.'
  } else if (
    failure.kind === 'authentication' &&
    /permission_denied|invalid_api_key|api_key_invalid/.test(failure.codes.join(' '))
  ) {
    message +=
      providerID === '9router'
        ? ' 9Router requires its API key: copy it from the 9Router dashboard (Settings → API Keys), then run /connect 9router or set NINEROUTER_API_KEY.'
        : ' The provider rejected the configured credentials. Check the API key for this provider, or run /connect again.'
  }
  const type = contextLengthError
    ? 'invalid_request_error'
    : failure.kind === 'content-filter'
      ? 'invalid_request_error'
      : mapErrorType(response.status, error?.type)
  const preserved = new Headers()
  for (const name of ['x-should-retry', 'retry-after']) {
    const value = response.headers.get(name)
    if (value) preserved.set(name, value)
  }
  if (goActive && !preserved.has('x-should-retry')) {
    preserved.set('x-should-retry', 'false')
  }
  if (freebuffGate && !preserved.has('x-should-retry')) {
    preserved.set('x-should-retry', 'false')
  }
  // An OpenHop give-up 502 (transient-exhausted) is self-inflicted terminal:
  // the header must survive translation or the outer retry loop burns its
  // full attempt budget re-asking a dead egress path.
  const giveup = response.headers.get('x-openhop-giveup')
  if (giveup === 'transient-exhausted' && !preserved.has('x-should-retry')) {
    preserved.set('x-should-retry', 'false')
  }
  return anthropicErrorResponse(response.status, message, type, preserved)
}

export function anthropicMessageResponse(message: Json): Response {
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

export async function readNonStreamResponse<T>(
  upstream: Response,
  parse: (json: Json) => Json,
): Promise<Response> {
  if (!upstream.ok) return translateUpstreamError(upstream)
  try {
    const json = await upstream.json()
    return anthropicMessageResponse(parse(json))
  } catch (error: any) {
    return anthropicErrorResponse(
      502,
      `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
}
