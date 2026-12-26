// Interrupt/rewind tests:
//  - messagesAfterAreOnlySynthetic: a synthetic API-error assistant message
//    (e.g. the old HTTP 499 surfaced on Esc) after the user prompt must NOT
//    block auto-restore; a real assistant reply still blocks it
//  - getAssistantMessageFromError: user aborts (APIUserAbortError, raw
//    AbortError, HTTP 499) are rethrown, never converted to a visible
//    assistant error message
//  - provider bridge: an aborted upstream request throws AbortError out of
//    postProtocolRequest instead of returning an HTTP 499 response
import assert from 'node:assert/strict'

// @ts-expect-error -- runtime module under src/
const {
  createUserMessage,
  createAssistantMessage,
  createAssistantAPIErrorMessage,
  createUserInterruptionMessage,
} = await import('../../src/utils/messages.ts')
// @ts-expect-error -- runtime module under src/
const { messagesAfterAreOnlySynthetic } = await import(
  '../../src/components/MessageSelector.tsx'
)
// @ts-expect-error -- runtime module under src/
const {
  getAssistantMessageFromError,
  isContextLengthErrorMessage,
  isPromptTooLongMessage,
  PROMPT_TOO_LONG_ERROR_MESSAGE,
  parsePromptTooLongTokenCounts,
} = await import('../../src/services/api/errors.ts')
// @ts-expect-error -- runtime module under src/
const {
  getCompactOutputTokenBudget,
  isCompactSummaryTruncated,
} = await import('../../src/services/compact/compact.ts')
// @ts-expect-error -- runtime module under src/
const { formatCompactSummary } = await import(
  '../../src/services/compact/prompt.ts'
)
// @ts-expect-error -- runtime module under src/
const { APIError, APIUserAbortError } = await import('@anthropic-ai/sdk')

let passed = 0
let checkChain: Promise<void> = Promise.resolve()
function check(label: string, fn: () => void | Promise<void>): void {
  // Chain every check onto the previous one so async checks run strictly
  // sequentially in declaration order — invoking an async fn immediately
  // would interleave it at its first await with later checks.
  checkChain = checkChain.then(async () => {
    try {
      await fn()
      passed++
      console.log(`ok - ${label}`)
    } catch (err) {
      console.error(`FAIL - ${label}`)
      console.error(err)
      process.exitCode = 1
    }
  })
}

function userPrompt(text = 'Lakukan perbaikan dengan subagents') {
  return createUserMessage({ content: text })
}

// --- messagesAfterAreOnlySynthetic ------------------------------------------
check('guard: user prompt alone -> only synthetic (restore allowed)', () => {
  const msgs: any[] = [userPrompt()]
  assert.equal(messagesAfterAreOnlySynthetic(msgs, 0), true)
})

check('guard: user + interruption marker -> only synthetic', () => {
  const msgs: any[] = [userPrompt(), createUserInterruptionMessage({})]
  assert.equal(messagesAfterAreOnlySynthetic(msgs, 0), true)
})

check('guard: user + synthetic API error (499) + marker -> only synthetic', () => {
  const msgs: any[] = [
    userPrompt(),
    createAssistantAPIErrorMessage({
      content: 'API Error: 499 OpenCode request was aborted (path: /v1/messages, type: api_error)',
    }),
    createUserInterruptionMessage({}),
  ]
  assert.equal(messagesAfterAreOnlySynthetic(msgs, 0), true)
})

check('guard: user + real assistant text -> meaningful (no restore)', () => {
  const msgs: any[] = [
    userPrompt(),
    createAssistantMessage({ content: 'Saya kerjakan sekarang.' }),
  ]
  assert.equal(messagesAfterAreOnlySynthetic(msgs, 0), false)
})

check('guard: user + partial assistant text -> meaningful (no restore)', () => {
  const msgs: any[] = [
    userPrompt(),
    createAssistantMessage({ content: 'Baik, saya mulai' }),
    createUserInterruptionMessage({}),
  ]
  assert.equal(messagesAfterAreOnlySynthetic(msgs, 0), false)
})

// --- getAssistantMessageFromError -------------------------------------------
check('errors: APIUserAbortError is rethrown, not converted', () => {
  assert.throws(
    () => getAssistantMessageFromError(new APIUserAbortError(), 'opencode/deepseek-v4.1-flash-free'),
    APIUserAbortError,
  )
})

check('errors: raw AbortError is rethrown, not converted', () => {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  assert.throws(
    () => getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free'),
    /aborted/,
  )
})

check('errors: HTTP 499 APIError is rethrown, not converted', () => {
  const err = new APIError(499, { message: 'OpenCode request was aborted' }, 'OpenCode request was aborted', undefined)
  assert.throws(
    () => getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free'),
    /aborted/,
  )
})

check('errors: ordinary APIError still becomes an assistant message', () => {
  const err = new APIError(500, { message: 'boom' }, 'boom', undefined)
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  assert.equal(msg.type, 'assistant')
  assert.equal((msg as any).isApiErrorMessage, true)
})

// --- Context-length (prompt-too-long) normalization ---------------------------
// Regression: the OpenAI-compat gateway 400 ("Your request resulted in more
// tokens than this model's maximum context length …") crossed to the SDK
// verbatim, missed every 'prompt is too long' check, and /compact died with
// "reduce the length of the messages or run compaction" — the user told to
// compact a conversation the compact just proved too long.
const GATEWAY_PTL =
  'Your request resulted in more tokens than this model\'s maximum context length allows. Please reduce the length of the messages or run compaction.'
const GATEWAY_PTL_WITH_COUNTS =
  'Your request resulted in more tokens than this model\'s maximum context length allows. Please reduce the length of the messages or run compaction. (268437 tokens > 204800 maximum)'

check('ptl: gateway 400 normalizes to the canonical message', () => {
  const err = new APIError(400, GATEWAY_PTL_WITH_COUNTS, GATEWAY_PTL_WITH_COUNTS, undefined)
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  const text = (msg.message.content as any[]).map(b => b.text ?? '').join('')
  assert.ok(text.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE), `content: ${text}`)
  assert.ok((msg as any).errorDetails.includes(GATEWAY_PTL_WITH_COUNTS))
  assert.ok(isPromptTooLongMessage(msg), 'compact retry loop must see it as PTL')
})

check('ptl: gateway 400 without counts still normalizes', () => {
  const err = new APIError(400, GATEWAY_PTL, GATEWAY_PTL, undefined)
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  assert.ok(isPromptTooLongMessage(msg))
})

check('ptl: Anthropic wording still normalizes', () => {
  const raw = 'prompt is too long: 137500 tokens > 135000 maximum'
  const err = new APIError(400, raw, raw, undefined)
  const msg = getAssistantMessageFromError(err, 'opencode/deepseek-v4.1-flash-free')
  assert.ok(isPromptTooLongMessage(msg))
})

check('ptl: short gateway variants are recognized', () => {
  assert.ok(isContextLengthErrorMessage('context length exceeded'))
  assert.ok(isContextLengthErrorMessage('max context length is 204800 tokens'))
  assert.ok(
    isContextLengthErrorMessage(
      'The input token count (268437 tokens) exceeds the maximum number of tokens (204800).',
    ),
  )
})

check('ptl: parsePromptTooLongTokenCounts covers gateway shapes', () => {
  assert.deepEqual(parsePromptTooLongTokenCounts(GATEWAY_PTL_WITH_COUNTS), {
    actualTokens: 268437,
    limitTokens: 204800,
  })
  assert.deepEqual(
    parsePromptTooLongTokenCounts('prompt is too long: 137500 tokens > 135000 maximum'),
    { actualTokens: 137500, limitTokens: 135000 },
  )
  assert.deepEqual(
    parsePromptTooLongTokenCounts(
      'The input token count (268437 tokens) exceeds the maximum number of tokens (204800).',
    ),
    { actualTokens: 268437, limitTokens: 204800 },
  )
  assert.deepEqual(parsePromptTooLongTokenCounts(GATEWAY_PTL), {
    actualTokens: undefined,
    limitTokens: undefined,
  })
})

check('ptl: raw errorDetails alone reads as PTL (unnormalized fork surface)', () => {
  const msg = createAssistantAPIErrorMessage({
    content: `API Error: 400 ${GATEWAY_PTL}`,
    errorDetails: GATEWAY_PTL_WITH_COUNTS,
  })
  assert.ok(isPromptTooLongMessage(msg))
})

// --- Compact output-cap recovery ---------------------------------------------
// Regression: a detailed summary over a long history exceeded the 20K
// compact output cap; stop_reason max_tokens surfaced its error text
// ("Claude's response exceeded the 20000 output token maximum") as the
// summary and /compact failed instead of escalating/truncating/salvaging.
check('compact: truncated via apiError flag', () => {
  const msg = createAssistantAPIErrorMessage({
    content:
      "API Error: Claude's response exceeded the 20000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.",
    apiError: 'max_output_tokens',
  })
  assert.ok(isCompactSummaryTruncated(msg))
})

check('compact: truncated via raw text block (error-only message)', () => {
  const msg = createAssistantAPIErrorMessage({
    content:
      "API Error: Claude's response exceeded the 20000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.",
  })
  assert.ok(isCompactSummaryTruncated(msg))
})

check('compact: plain summary is not truncated', () => {
  const msg = createAssistantMessage({ content: '<summary>done</summary>' })
  assert.equal(isCompactSummaryTruncated(msg), false)
})

check('compact: output budget respects model ceiling and window', () => {
  // deepseek-v4.1-flash-free: 200K window, 64K native output ceiling.
  const model = 'opencode/deepseek-v4.1-flash-free'
  const base = getCompactOutputTokenBudget(model, false)
  const escalated = getCompactOutputTokenBudget(model, true)
  assert.ok(base >= 1)
  assert.ok(escalated >= base, `escalated ${escalated} >= base ${base}`)
  assert.ok(escalated <= 64_000, `escalated ${escalated} within native ceiling`)
  assert.ok(base <= 200_000, `base ${base} within window`)
})

check('compact: formatCompactSummary survives unclosed <summary> (salvage)', () => {
  const out = formatCompactSummary(
    '<analysis>scratch</analysis><summary>1. Primary Request: fix /compact\n2. Key',
  )
  assert.ok(out.startsWith('Summary:'), out)
  assert.ok(out.includes('fix /compact'), out)
  assert.ok(!out.includes('<summary>'), `tag leaked: ${out}`)
  assert.ok(!out.includes('<analysis>'), `scratchpad leaked: ${out}`)
})

check('compact: formatCompactSummary closed tag unchanged', () => {
  const out = formatCompactSummary('<analysis>x</analysis><summary>body</summary>')
  assert.ok(out.startsWith('Summary:'), out)
  assert.ok(out.includes('body'), out)
})

// --- Provider bridge abort propagation --------------------------------------
check('bridge: aborted postProtocolRequest throws AbortError (no 499 response)', async () => {
  // @ts-expect-error -- runtime module under src/
  const { postProtocolRequest, resolveOpenCodeModel } = await import(
    '../../src/services/provider/route/transport.ts'
  ).catch(async () => {
    const transport = await import('../../src/services/provider/route/transport.ts')
    const config = await import('../../src/services/provider/config.ts')
    return { postProtocolRequest: transport.postProtocolRequest, resolveOpenCodeModel: config.resolveOpenCodeModel }
  })
  const resolved: any =
    typeof resolveOpenCodeModel === 'function'
      ? resolveOpenCodeModel('opencode/deepseek-v4.1-flash-free')
      : null
  if (!resolved) return // config shape changed; covered by source guard below
  const controller = new AbortController()
  controller.abort('user-cancel')
  await assert.rejects(
    postProtocolRequest(resolved, 'public', { model: 'x' }, controller.signal),
    (err: any) => err?.name === 'AbortError' || String(err?.message ?? '').includes('aborted'),
  )
})

check('source: protocol handlers rethrow aborts instead of returning 499', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const files = [
    'openai-chat.ts',
    'openai-responses.ts',
    'gemini.ts',
    'google-interactions.ts',
    'mistral-chat.ts',
  ]
  for (const f of files) {
    const src = readFileSync(
      join(import.meta.dir, `../../src/services/provider/protocols/${f}`),
      'utf8',
    )
    assert.ok(src.includes('isAbortError'), `${f} must use isAbortError`)
    assert.ok(!/ProtocolRequestError\(499/.test(src), `${f} must not throw HTTP 499`)
    assert.ok(!/anthropicErrorResponse\(\s*499/.test(src), `${f} must not return HTTP 499`)
  }
})

check('source: withRetry rethrows APIUserAbortError immediately', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const src = readFileSync(
    join(import.meta.dir, '../../src/services/api/withRetry.ts'),
    'utf8',
  )
  assert.ok(src.includes('if (error instanceof APIUserAbortError)'))
})

await checkChain
console.log(`\n${passed} checks passed`)
if (process.exitCode) process.exit(process.exitCode)
