// Provider failure classifier, modeled on OpenCode's
// `packages/ai/src/provider-error.ts` (classifyProviderFailure) and
// `packages/ai/src/utils/provider-codes.ts` (providerCodes).
//
// Classification records affirmative evidence only: deterministic classes
// need a positive identification (status, known code, or exact phrase),
// and anything unrecognized stays `provider-unknown`, which the retry
// layer treats as retryable because transient failures arrive in
// unpredictable shapes. The priority order is load-bearing and copied
// from the reference: media limits and byte-size payloads are checked
// BEFORE context overflow, so gateways that wrap a body cap in
// context-length wording trim media instead of compacting the
// conversation, and quota is checked before authentication so a 403
// carrying a quota code is never mislabeled as a credentials problem.
//
// This module is pure (no I/O, no globals besides the input). Burn /
// rotation decisions in the OpenHop egress layer deliberately do NOT
// consume this classifier: its internal-credit thresholds are narrower
// than the user-visible classes below.

export type ProviderFailureClass =
  | 'media-limit'
  | 'payload-too-large'
  | 'context-overflow'
  | 'invalid-reasoning'
  | 'content-filter'
  | 'quota-exceeded'
  | 'authentication'
  | 'rate-limit'
  | 'provider-internal'
  | 'invalid-request'
  | 'provider-unknown'

export interface ProviderFailureInput {
  status?: number
  /** Summary message shown to users (upstream error.message when known). */
  message: string
  /** Raw wire payload, scanned for signals the summary may not carry. */
  rawBody?: string
  /** Parsed error data supplied separately from the response text. */
  data?: unknown
  /** Response headers (at least x-should-retry / x-amzn-errortype). */
  headers?: Headers | Record<string, string | undefined>
}

export interface ProviderFailureClassification {
  kind: ProviderFailureClass
  /** Lowercased provider codes found in the payload, in discovery order. */
  codes: string[]
  /**
   * Whether sending again may work, per the reference semantics: a
   * `x-should-retry` header of exactly "true"/"false" wins, except a
   * body containing FreeLimitGoActiveError always forces false.
   */
  isRetryable: boolean
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** AWS restJson1 error shape names: keep only the shape name (ns#Name:uri). */
export function awsErrorType(value: unknown): string[] {
  return typeof value === 'string' ? [value.replace(/:.*/s, '').replace(/^[^#]*#/, '')] : []
}

/**
 * Error codes a provider error body carries, in original case. Mirrors
 * `providerCodes` in the reference: root/error/innererror/metadata/
 * response/exception fields plus Google ErrorInfo detail reasons, and
 * the one-element `[{error}]` wrapping used by Vertex streaming.
 */
export function providerCodes(value: unknown): string[] {
  let decoded: unknown = value
  if (typeof value === 'string') {
    try {
      decoded = JSON.parse(value)
    } catch {
      return []
    }
  }
  let root: Record<string, any> | undefined
  if (isRecord(decoded)) {
    root = decoded
  } else if (
    Array.isArray(decoded) &&
    decoded.length === 1 &&
    isRecord(decoded[0]) &&
    isRecord(decoded[0].error)
  ) {
    root = decoded[0] as Record<string, any>
  }
  if (!root) return []
  const error = isRecord(root.error) ? root.error : undefined
  const inner = error && isRecord(error.innererror) ? error.innererror : undefined
  const metadata = error && isRecord(error.metadata) ? error.metadata : undefined
  const response = isRecord(root.response) ? root.response : undefined
  const responseError = response && isRecord(response.error) ? response.error : undefined
  const exception = isRecord(root.exception) ? root.exception : undefined
  return [
    root.code,
    ...awsErrorType(root.__type),
    ...awsErrorType(root.code),
    root.error_type,
    error?.code,
    error?.type,
    error?.status,
    error?.error_type,
    ...(Array.isArray(error?.details)
      ? error.details.map(detail => (isRecord(detail) ? detail.reason : undefined))
      : []),
    inner?.code,
    metadata?.error_type,
    responseError?.code,
    response?.error_type,
    exception?.type,
  ].filter((entry): entry is string => typeof entry === 'string')
}

const CONTEXT_OVERFLOW_PATTERNS: RegExp[] = [
  /prompt is too long/i,
  /input is too long for (?:the )?(?:requested|selected) model/i,
  /too large for the model'?s configured input limit/i,
  /(?:input tokens(?:\s*\([\d,]+\))?|which) exceeds? the model'?s? context limit/i,
  /\bmodel context limit(?:\s+[\d,]+\s+tokens?)?\s+exceeded\b/i,
  /exceeded this model context window limit/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i,
  /number of input tokens exceeds maximum length/i,
  /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /requested input length \d+ exceeds maximum input length/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input(?: \(\d+ tokens\))? is longer than the model'?s context length/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /`inputs` tokens \+ `max_new_tokens` must be <= \d+/i,
  /context window exceeds limit/i,
  /context window exceeded/i,
  /exceeded model token limit/i,
  /context[_ ]length[_ ]exceeded/i,
  /context length is only \d+ tokens/i,
  /input length.*exceeds.*context length/i,
  /prompt (?:too long|exceeds max length|超长)/i,
  /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i,
  /range of input length should be/i,
  /too many tokens/i,
  /token limit exceeded/i,
]

const PAYLOAD_PATTERNS: RegExp[] = [
  /request entity too large/i,
  /payload too large/i,
  /request too large/i,
  /\bdecoded body exceeds \d+ bytes\b/i,
  /\brequest bodies must be at most \d+(?:\.\d+)?\s*(?:b|bytes|kb|kib|mb|mib|gb|gib)\b/i,
  /\bmessage size \(\d+ bytes\) exceeds [\d.]+\s*mb limit\b/i,
  /\brequest body(?: is)? too large\b/i,
  /\brequest size exceeds the limit of\b/i,
  /\bexceeds the body size limit\b/i,
  /\brequest exceeds the maximum (?:size|number of bytes)\b/i,
  /\buse a smaller request size\b/i,
]

const MEDIA_LIMIT_CODES = new Set(['too_many_images', 'too_many_videos', 'too_many_pdfs', 'too_many_audios'])

const MEDIA_LIMIT_PATTERNS: RegExp[] = [
  /\btoo many (?:images?|pdfs?|videos?|audios?|media files?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?))/i,
  /\btoo much media\b/i,
  /\b(?:image|pdf|video|audio) count exceeds (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\brequest contains \d+ (?:images?|pdfs?|videos?|audios?),?\s*exceeding (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\b(?:total )?number of (?:the )?(?:input )?(?:images?|pdfs?|videos?|audios?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?)).{0,20}\bexceeds?\b.{0,25}\b(?:max(?:imum)?|limit)\b/i,
  /\bexceed(?:s|ed|ing) (?:the )?max(?:imum)? (?:allowed )?(?:number|count) of (?:images?|pdfs?|videos?|audios?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?))/i,
  /\bat most \d+ (?:new )?(?:image|pdf|video|audio)(?:s|\(s\))?\b(?!\s*(?:pixels?|px|mb|mib|kb|kib|gb|gib|bytes?|pages?|tokens?))/i,
  /\b(?:images?|pdfs?|videos?|audios?) exceed(?:s|ed)? the api limit\b/i,
  /\ba request may include (?:one|\d+) (?:images?|pdfs?|videos?|audios?)\b/i,
]

const CONTEXT_OVERFLOW_EXCLUSIONS: RegExp[] = [
  /^(throttling error|service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
  /\brequest size exceeds the limit of\b/i,
  /\brequest bodies must be at most\b/i,
  /max[_ ]tokens must be less than/i,
  /too many tokens(?: per day)?, please wait/i,
]

export const isContextOverflowMessage = (message: string): boolean =>
  !CONTEXT_OVERFLOW_EXCLUSIONS.some(pattern => pattern.test(message)) &&
  CONTEXT_OVERFLOW_PATTERNS.some(pattern => pattern.test(message))

const isPayloadTooLargeText = (message: string): boolean =>
  PAYLOAD_PATTERNS.some(pattern => pattern.test(message))

const isMediaLimitText = (message: string): boolean =>
  MEDIA_LIMIT_PATTERNS.some(pattern => pattern.test(message))

const QUOTA_CODES = new Set([
  'insufficient_quota',
  'usage_not_included',
  'billing_error',
  'gousagelimiterror',
  'budgetlimiterror',
  'freeusagelimiterror',
  'freelimitgoactiveerror',
  'creditlimitexceeded',
])

const AUTH_CODES = new Set(['authentication_error', 'permission_error', 'permission_denied', 'api_key_invalid', 'invalid_api_key'])

const SERVER_CODES = new Set([
  'api_error',
  'internal_error',
  'internalserverexception',
  'modelstreamerrorexception',
  'overloaded_error',
  'server_error',
  'server_is_overloaded',
  'slow_down',
  'serviceunavailableexception',
])

const INVALID_REQUEST_CODES = new Set([
  'model_not_found',
  'invalid_prompt',
  'invalid_request',
  'invalid_request_error',
  'validationexception',
])

const CONTENT_POLICY_CODES = new Set([
  'content_filter',
  'content_moderation',
  'responsibleaipolicyviolation',
  'content_policy_violation',
  'image_content_policy_violation',
  'cyber_policy',
  'refusal',
  'datainspectionfailed',
  'moderation_blocked',
  'imagine:content-moderated',
  'safety',
  'prohibited_content',
  'blocklist',
  'image_safety',
  'content_blocked',
  'sensitive_words_detected',
])

const GATEWAY_CODE_LABEL = /^[^:\n]+: \[([A-Za-z0-9_.-]+)\]/
const AUTH_TEXT = /incorrect api key provided/i
const RATE_LIMIT_TEXT = /rate increased too quickly|rate[-_\s]?limit|too[_\s]?many[_\s]?requests/i
const QUOTA_TEXT =
  /insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota[-_\s]?exceeded|budget exceeded|usage limit|(?<!rate[-_\s]?)limit exhausted|package has expired|plan does not yet include/i
const CONTENT_POLICY_TEXT =
  /violating our usage policy|blocked by content filtering policy|content[-_\s]?policy|rejected (?:as a result of our|by the) safety system|detected potentially unsafe or sensitive content|rejected in accordance with our terms of use|contains sensitive content/i
const THINKING_SIGNATURE_TEXT = /invalid \W?signature\W? in \W?thinking\W? block/i
const SERVER_ERROR_TEXT =
  /\b(?:try again|(?:please |you can )?retry (?:the |this |your )?request|try (?:the |this |your )?request again|(?:currently |temporarily )?at capacity|overloaded|temporarily unavailable|service[-_\s]?unavailable|(?:server|internal)[-_\s]?error|server (?:is )?busy|provider returned (?:an )?error|resource[-_\s]?exhausted|upstream (?:connect|connection|request)|request buffer limit while retrying upstream)\b/i

function headerValue(
  headers: ProviderFailureInput['headers'],
  name: string,
): string | undefined {
  if (!headers) return undefined
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  return headers[name]
}

/** Default retryability per class, before any header hint is consulted. */
const CLASS_RETRYABLE_DEFAULT: Record<ProviderFailureClass, boolean> = {
  'media-limit': false,
  'payload-too-large': false,
  'context-overflow': false,
  'invalid-reasoning': false,
  'content-filter': false,
  'quota-exceeded': false,
  'authentication': false,
  'rate-limit': true,
  'provider-internal': true,
  'invalid-request': false,
  'provider-unknown': true,
}

/**
 * Classify a provider failure. The returned `isRetryable` follows the
 * reference: an `x-should-retry` header of exactly "true" or "false" on
 * a failed (status >= 400) response wins over the class default, except
 * a body mentioning FreeLimitGoActiveError always forces false (it is a
 * model-selection refusal that resending cannot fix).
 */
export function classifyProviderFailure(
  input: ProviderFailureInput,
): ProviderFailureClassification {
  const body = input.rawBody ?? ''
  const status = input.status
  const codes = [
    ...providerCodes(input.data),
    ...providerCodes(body),
    ...providerCodes(input.message),
    ...(GATEWAY_CODE_LABEL.exec(input.message)?.slice(1) ?? []),
    ...awsErrorType(headerValue(input.headers, 'x-amzn-errortype')),
  ].map(code => code.toLowerCase())
  const text = [input.message, body].filter(value => value.length > 0).join('\n')
  const clientScoped = status === undefined || (status >= 400 && status < 500)

  let kind: ProviderFailureClass
  const mediaStatus =
    status === undefined || status === 400 || status === 413 || status === 422
  if (
    mediaStatus &&
    !codes.includes('throttlingexception') &&
    (codes.some(code => MEDIA_LIMIT_CODES.has(code)) || isMediaLimitText(text))
  ) {
    kind = 'media-limit'
  } else if (
    status !== 429 &&
    !codes.includes('throttlingexception') &&
    (codes.includes('request_too_large') ||
      codes.includes('user_request_timeout') ||
      isPayloadTooLargeText(text))
  ) {
    kind = 'payload-too-large'
  } else if (
    clientScoped &&
    (codes.includes('context_length_exceeded') ||
      codes.includes('model_context_window_exceeded') ||
      (status !== 429 &&
        !codes.includes('throttlingexception') &&
        isContextOverflowMessage(text)))
  ) {
    kind = 'context-overflow'
  } else if (status === 413) {
    kind = 'payload-too-large'
  } else if (
    clientScoped &&
    status !== 429 &&
    THINKING_SIGNATURE_TEXT.test(text)
  ) {
    kind = 'invalid-reasoning'
  } else if (
    codes.some(code => CONTENT_POLICY_CODES.has(code)) ||
    (clientScoped && CONTENT_POLICY_TEXT.test(text))
  ) {
    kind = 'content-filter'
  } else if (
    status === 402 ||
    codes.some(code => QUOTA_CODES.has(code)) ||
    (status === 429 && QUOTA_TEXT.test(text))
  ) {
    kind = 'quota-exceeded'
  } else if (
    status === 401 ||
    status === 403 ||
    codes.some(code => AUTH_CODES.has(code)) ||
    (status === 400 && AUTH_TEXT.test(text))
  ) {
    kind = 'authentication'
  } else if (
    status === 429 ||
    codes.some(
      code => code.includes('rate_limit') || code === 'too_many_requests' || code === 'throttlingexception',
    ) ||
    RATE_LIMIT_TEXT.test(text)
  ) {
    kind = 'rate-limit'
  } else if (
    status === 408 ||
    status === 409 ||
    (status !== undefined && status >= 500) ||
    ((status === undefined || status < 400) &&
      ((!codes.some(code => INVALID_REQUEST_CODES.has(code)) && SERVER_ERROR_TEXT.test(text)) ||
        codes.some(
          code => SERVER_CODES.has(code) || code.includes('exhausted') || code.includes('unavailable'),
        )))
  ) {
    kind = 'provider-internal'
  } else if (codes.some(code => INVALID_REQUEST_CODES.has(code))) {
    kind = 'invalid-request'
  } else if (status !== undefined && status >= 400 && status < 500) {
    kind = 'invalid-request'
  } else {
    kind = 'provider-unknown'
  }

  const finish = (finalKind: ProviderFailureClass): ProviderFailureClassification => {
    let isRetryable = CLASS_RETRYABLE_DEFAULT[finalKind]
    const hint = headerValue(input.headers, 'x-should-retry')
    if (status !== undefined && status >= 400 && (hint === 'true' || hint === 'false')) {
      isRetryable = hint === 'true'
    }
    if (
      body.includes('FreeLimitGoActiveError') ||
      input.message.includes('FreeLimitGoActiveError') ||
      codes.includes('freelimitgoactiveerror')
    ) {
      isRetryable = false
    }
    return { kind: finalKind, codes, isRetryable }
  }

  return finish(kind)
}
