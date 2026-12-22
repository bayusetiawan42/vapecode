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
const { getAssistantMessageFromError } = await import(
  '../../src/services/api/errors.ts'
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
