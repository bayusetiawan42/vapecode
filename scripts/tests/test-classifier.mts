import assert from 'node:assert/strict'
import {
  classifyProviderFailure,
  providerCodes,
} from '../../src/services/provider/route/classify.ts'
import {
  categorizeRetryableAPIError,
  classifyAPIError,
  classifySdkError,
  getAssistantMessageFromError,
  isMediaSizeError,
} from '../../src/services/api/errors.ts'
import { APIError } from '@anthropic-ai/sdk'

let passed = 0
function check(name: string, fn: () => void) {
  fn()
  passed++
  console.log(`PASS ${name}`)
}

function kind(input: Parameters<typeof classifyProviderFailure>[0]) {
  return classifyProviderFailure(input).kind
}

// --- Media limit: count shapes, before context overflow --------------------
check('media-limit: too many images', () => {
  assert.equal(kind({ status: 400, message: 'too many images in request' }), 'media-limit')
})
check('media-limit: mentions a request limit', () => {
  assert.equal(kind({ status: 400, message: 'a request may include 20 images' }), 'media-limit')
})
check('media-limit: pages excluded (not a count rejection)', () => {
  assert.notEqual(kind({ status: 400, message: 'too many images pages in the PDF' }), 'media-limit')
})
check('media-limit: code wins even at 400', () => {
  const r = classifyProviderFailure({
    status: 400,
    message: 'bad request',
    data: { error: { code: 'too_many_images' } },
  })
  assert.equal(r.kind, 'media-limit')
})

// --- Payload too large: byte-size before overflow --------------------------
check('payload: request body too large beats context wording', () => {
  assert.equal(
    kind({
      status: 400,
      message: 'request body too large: prompt is too long for the context window',
    }),
    'payload-too-large',
  )
})
check('payload: entity too large', () => {
  assert.equal(kind({ status: 413, message: 'request entity too large' }), 'payload-too-large')
})
check('payload: throttle is not payload (isolated at 400 with throttling code)', () => {
  const r = classifyProviderFailure({
    status: 400,
    message: 'request entity too large',
    data: { error: { code: 'ThrottlingException' } },
  })
  assert.notEqual(r.kind, 'payload-too-large')
})

// --- Context overflow -------------------------------------------------------
check('context: prompt is too long', () => {
  assert.equal(kind({ status: 400, message: 'prompt is too long' }), 'context-overflow')
})
check('context: token limit exceeded', () => {
  assert.equal(kind({ status: 400, message: 'token limit exceeded' }), 'context-overflow')
})
check('context: rate limit text excluded (isolated at 400)', () => {
  assert.notEqual(kind({ status: 400, message: 'rate limit: too many tokens' }), 'context-overflow')
})

// --- Invalid reasoning ------------------------------------------------------
check('invalid-reasoning: thinking signature', () => {
  assert.equal(
    kind({ status: 400, message: 'invalid `signature` in `thinking` block' }),
    'invalid-reasoning',
  )
})

// --- Content filter ---------------------------------------------------------
check('content-filter: code', () => {
  const r = classifyProviderFailure({
    status: 400,
    message: 'blocked',
    data: { error: { code: 'content_policy_violation' } },
  })
  assert.equal(r.kind, 'content-filter')
  assert.equal(r.isRetryable, false)
})
check('content-filter: wording', () => {
  assert.equal(
    kind({ status: 400, message: 'request blocked by content filtering policy' }),
    'content-filter',
  )
})

// --- Quota before authentication -------------------------------------------
check('quota: 402 wins', () => {
  assert.equal(kind({ status: 402, message: 'payment required' }), 'quota-exceeded')
})
check('quota: insufficient_quota code on 403 is not auth', () => {
  const r = classifyProviderFailure({
    status: 403,
    message: 'forbidden',
    data: { error: { code: 'insufficient_quota' } },
  })
  assert.equal(r.kind, 'quota-exceeded')
})
check('quota: 429 quota wording', () => {
  assert.equal(kind({ status: 429, message: 'insufficient quota, retry later' }), 'quota-exceeded')
})

// --- Authentication ---------------------------------------------------------
check('auth: permission_denied code', () => {
  const r = classifyProviderFailure({
    status: 403,
    message: 'no access',
    data: { error: { code: 'permission_denied' } },
  })
  assert.equal(r.kind, 'authentication')
})

// --- Rate limit vs provider internal ---------------------------------------
check('rate-limit: 429 plain', () => {
  assert.equal(kind({ status: 429, message: 'slow down' }), 'rate-limit')
})
check('provider-internal: 503', () => {
  assert.equal(kind({ status: 503, message: 'down' }), 'provider-internal')
})

// --- Invalid request --------------------------------------------------------
check('invalid-request: model_not_found code', () => {
  const r = classifyProviderFailure({
    status: 404,
    message: 'nope',
    data: { error: { code: 'model_not_found' } },
  })
  assert.equal(r.kind, 'invalid-request')
})

// --- Unknown and retryable header rules ------------------------------------
check('unknown: unrecognized 4xx without signals is invalid-request by status', () => {
  // A bare 4xx with no positive signal lands in the reference's
  // invalid-request bucket; a statusless unknown keeps provider-unknown.
  assert.equal(kind({ status: 418, message: 'teapot mystery' }), 'invalid-request')
  assert.equal(kind({ message: 'something broke somewhere' }), 'provider-unknown')
})
check('retryable: x-should-retry false wins for status >= 400', () => {
  const r = classifyProviderFailure({
    status: 429,
    message: 'slow down',
    headers: { 'x-should-retry': 'false' },
  })
  assert.equal(r.isRetryable, false)
})
check('retryable: FreeLimitGoActiveError always forces false', () => {
  const r = classifyProviderFailure({
    status: 403,
    message: 'refused',
    rawBody: '{"error":{"type":"FreeLimitGoActiveError"}}',
    headers: { 'x-should-retry': 'true' },
  })
  assert.equal(r.isRetryable, false)
})

// --- providerCodes shapes ---------------------------------------------------
check('codes: google details reason', () => {
  const codes = providerCodes({
    error: { details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] },
  })
  assert.ok(codes.includes('RATE_LIMIT_EXCEEDED'))
})
check('codes: vertex wrapped array', () => {
  const codes = providerCodes([{ error: { code: 'context_length_exceeded' } }])
  assert.ok(codes.includes('context_length_exceeded'))
})

// --- SDK consultation -------------------------------------------------------
// Real SDK errors carry the parsed body OBJECT on error.error (the client
// safe-decodes the response), not a raw JSON string. Tests below use that
// shape; a string-body construction is kept separately as a legacy check.
check('sdk: classifySdkError maps codes from object body', () => {
  const err = new APIError(400, { error: { code: 'content_policy_violation' } }, 'content_policy_violation', undefined)
  assert.equal(classifySdkError(err).kind, 'content-filter')
})
check('sdk: classifySdkError maps codes from string body (legacy shape)', () => {
  const err = new APIError(400, '{"error":{"code":"content_policy_violation"}}', 'content_policy_violation', undefined)
  assert.equal(classifySdkError(err).kind, 'content-filter')
})
check('sdk: classifyAPIError content_filter tag', () => {
  const err = new APIError(400, 'blocked by content filtering policy', 'blocked', undefined)
  assert.equal(classifyAPIError(err), 'content_filter')
})
check('sdk: classifyAPIError quota tag beats auth status (object body)', () => {
  const body = { type: 'error', error: { type: 'insufficient_quota', message: 'quota exhausted' } }
  const err = new APIError(403, body, 'quota exhausted', undefined)
  assert.equal(classifyAPIError(err), 'quota_exceeded')
  assert.equal(classifySdkError(err).kind, 'quota-exceeded')
})
check('sdk: categorize quota is billing_error, not auth (object body)', () => {
  const body = { type: 'error', error: { type: 'insufficient_quota', message: 'quota exhausted' } }
  const err = new APIError(403, body, 'quota exhausted', undefined)
  assert.equal(categorizeRetryableAPIError(err), 'billing_error')
})
check('sdk: categorize content filter is invalid_request, not server_error', () => {
  const err = new APIError(400, 'blocked by content filtering policy', 'blocked', undefined)
  assert.equal(categorizeRetryableAPIError(err), 'invalid_request')
})
check('sdk: categorize exhausted 429 stays rate_limit (not invalid_request)', () => {
  const headers = new Headers({ 'x-should-retry': 'false' })
  const err = new APIError(429, 'Rate limit exceeded', 'Rate limit exceeded', headers)
  assert.equal(categorizeRetryableAPIError(err), 'rate_limit')
})
check('sdk: bridge-guided free-limit 429 keeps bridge text (not credit-balance shorthand)', () => {
  const body = {
    error: {
      type: 'rate_limit_error',
      message:
        'Free usage limit reached. The free-model quota is per network egress and resets daily around 01:05 UTC; wait and retry, switch models, or run /connect with a paid OpenCode plan for higher limits.',
    },
  }
  const err = new APIError(429, body, body.error.message, new Headers())
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  const text = (msg.message.content as any[])[0].text
  assert.doesNotMatch(text, /Credit balance is too low/)
  assert.match(text, /01:05 UTC/)
})
check('sdk: assistant message for content filter is invalid_request', () => {
  const err = new APIError(400, 'blocked by content filtering policy', 'blocked', undefined)
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  assert.equal((msg as any).error, 'invalid_request')
  assert.match((msg.message.content as any[])[0].text, /content policy/)
})
check('sdk: media-limit assistant message carries errorDetails for stripping', () => {
  const err = new APIError(400, 'too many images in request', 'too many images in request', undefined)
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  assert.equal((msg as any).error, 'invalid_request')
  assert.ok((msg as any).errorDetails?.includes('too many images'))
})
check('sdk: media count text satisfies isMediaSizeError superset', () => {
  assert.ok(isMediaSizeError('too many images in request'))
  assert.ok(isMediaSizeError('image exceeds 5 MB maximum: 5316852 bytes'))
})

console.log(`\nclassifier: ${passed} checks passed`)
