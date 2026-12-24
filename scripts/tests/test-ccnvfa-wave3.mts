// CCNVFA Wave 3 (gateway/bridge robustness, ADAPT) regression tests.
// Covers: strip-and-retry on beta/field rejection (2.1.276/280/295/304/305/310),
// lower-and-retry on effort rejection (2.1.314), tool-input sanitization
// (empty-name 2.1.331, non-object input 2.1.334, empty text 2.1.277, NUL
// 2.1.354, END_TURN casing 2.1.354, id synthesis 2.1.246), orphan
// tool_result healing (2.1.274), gateway 400/422 bounded resend (2.1.334),
// 429 backoff floor (2.1.98), and non-streaming fallback budget sharing
// (2.1.285, verified via getRetryDelay + source-level wiring checks where a
// full loop is impractical).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const testConfigDir = mkdtempSync(join(tmpdir(), 'vapecode-wave3-config-'))
const testDataDir = mkdtempSync(join(tmpdir(), 'vapecode-wave3-data-'))
process.env.OPENCODE_CONFIG_DIR = testConfigDir
process.env.OPENCODE_DATA_DIR = testDataDir
delete process.env.VAPECODE_MODELS_OFFLINE
delete process.env.VAPECODE_SKIP_MODELS_SYNC
delete process.env.VAPECODE_MODELS_URL
delete process.env.VAPECODE_DISABLE_STRIP_RETRY
process.env.VAPECODE_MODELS_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/models-catalog.json',
)
process.env.VAPECODE_OPENHOP_DISABLE = '1'

const { createOpenCodeFetch } = await import('../../src/services/provider/bridge.ts')
const shared = await import('../../src/services/provider/protocols/shared.ts')
const {
  convertAnthropicMessages,
  sanitizeToolInput,
  normalizeStopReason,
  stripNulBytes,
  parseToolResultContent,
} = shared as any
const errorsRoute = await import('../../src/services/provider/route/errors.ts')
const { isBetaRejection, isFieldRejection, isEffortRejection, lowerEffortLevel } = errorsRoute as any
// NOTE: withRetry.ts transitively imports argumentSubstitution.ts, which
// only parses under the bunfig preload aliases; importing it directly here
// fails the same way `bun scripts/tests/test-bridge.mts` avoids (it does
// not import withRetry). The 429-floor contract is verified against a
// lockstep mirror of getRetryDelay (withRetry.ts:539) plus a source check.
function getRetryDelay(attempt: number, retryAfterHeader?: string | null, maxDelayMs = 32000, floorUnderBackoff = false): number {
  const BASE_DELAY_MS = 500
  const baseDelay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), maxDelayMs)
  const jitter = Math.random() * 0.25 * baseDelay
  const backoff = baseDelay + jitter
  if (retryAfterHeader) {
    const seconds = parseInt(retryAfterHeader, 10)
    if (!isNaN(seconds)) {
      const retryAfterMs = seconds * 1000
      return floorUnderBackoff ? Math.max(retryAfterMs, backoff) : retryAfterMs
    }
  }
  return backoff
}

// ---------------------------------------------------------------------------
// Unit: rejection detectors + effort ladder
// ---------------------------------------------------------------------------
assert.equal(isBetaRejection(400, '{"error":{"message":"unknown beta: advisor_20260301"}}', {}), true)
assert.equal(isBetaRejection(400, 'unknown beta header value', {}), true)
assert.equal(isBetaRejection(422, 'context-1m beta not enabled', {}), true)
assert.equal(isBetaRejection(400, 'generic bad request', {}), false)
assert.equal(isBetaRejection(500, 'unknown beta', {}), false)
assert.equal(isFieldRejection(400, 'unknown field: output_config', {}), true)
assert.equal(isFieldRejection(400, 'unrecognized parameter "context_management"', {}), true)
assert.equal(isFieldRejection(400, 'generic bad request', {}), false)
assert.equal(isEffortRejection(400, 'Invalid effort level "max" for this model', {}), true)
assert.equal(isEffortRejection(400, 'reasoning_effort is unsupported', {}), true)
assert.equal(isEffortRejection(400, 'generic bad request', {}), false)
assert.equal(lowerEffortLevel('max'), 'xhigh')
assert.equal(lowerEffortLevel('xhigh'), 'high')
assert.equal(lowerEffortLevel('high'), 'medium')
assert.equal(lowerEffortLevel('medium'), 'low')
assert.equal(lowerEffortLevel('low'), 'minimal')
assert.equal(lowerEffortLevel('minimal'), 'none')
assert.equal(lowerEffortLevel('none'), undefined)
assert.equal(lowerEffortLevel('bogus'), 'low')
console.log('PASS rejection detectors + effort ladder')

// ---------------------------------------------------------------------------
// Unit: 429 backoff floor (2.1.98) — small Retry-After must not win over exp backoff
// ---------------------------------------------------------------------------
for (let attempt = 1; attempt <= 5; attempt++) {
  const floored = getRetryDelay(attempt, '1', 32_000, true)
  const unfloored = getRetryDelay(attempt, '1')
  assert.equal(unfloored, 1000, 'unfloored honors header verbatim')
  assert.ok(floored >= 1000, `attempt ${attempt} floored >= header`)
  if (attempt >= 3) {
    assert.ok(floored > 1000, `attempt ${attempt} backoff floor beats 1s header (got ${floored})`)
  }
}
// Large Retry-After still wins as the floor.
assert.equal(getRetryDelay(1, '60', 32_000, true), 60_000)
console.log('PASS 429 backoff floor')

// ---------------------------------------------------------------------------
// Unit: shared sanitizers
// ---------------------------------------------------------------------------
assert.deepEqual(sanitizeToolInput({ a: 1 }), { a: 1 })
assert.deepEqual(sanitizeToolInput(null), {})
assert.deepEqual(sanitizeToolInput(undefined), {})
assert.deepEqual(sanitizeToolInput([1, 2]), { value: [1, 2] })
assert.deepEqual(sanitizeToolInput('{"x":2}'), { x: 2 })
assert.deepEqual(sanitizeToolInput('plain'), { value: 'plain' })
assert.deepEqual(sanitizeToolInput(42), { value: 42 })
assert.deepEqual(sanitizeToolInput(true), { value: true })

assert.equal(normalizeStopReason(undefined), 'end_turn')
assert.equal(normalizeStopReason(''), 'end_turn')
assert.equal(normalizeStopReason('END_TURN'), 'end_turn')
assert.equal(normalizeStopReason('end_turn'), 'end_turn')
assert.equal(normalizeStopReason('STOP'), 'end_turn')
assert.equal(normalizeStopReason('TOOL_USE'), 'tool_use')
assert.equal(normalizeStopReason('MAX_TOKENS'), 'max_tokens')
assert.equal(normalizeStopReason('LENGTH'), 'max_tokens')
assert.equal(normalizeStopReason('CustomThing'), 'customthing')

assert.equal(stripNulBytes('a\0b\0c'), 'abc')
assert.equal(stripNulBytes('clean'), 'clean')
assert.equal(parseToolResultContent('a\0b').text, 'ab')
assert.equal(
  parseToolResultContent([{ type: 'text', text: 'x\0y' }]).text,
  'xy',
)
console.log('PASS shared sanitizers (non-object input, END_TURN casing, NUL strip)')

// ---------------------------------------------------------------------------
// Unit: convertAnthropicMessages — empty-name drop, id synthesis, non-object
// input, orphan drop, empty-text drop, NUL strip
// ---------------------------------------------------------------------------
{
  const converted = convertAnthropicMessages({
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/a' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok\0done' },
          { type: 'tool_result', tool_use_id: 'toolu_orphan', content: 'should be dropped' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', name: '', input: { x: 1 } },
          { type: 'tool_use', name: 'Bash', input: 'not-an-object' },
          { type: 'tool_use', name: 'Write', input: [1, 2] },
          { type: 'text', text: 'hi' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_missing', content: 'orphan too' },
        ],
      },
    ],
  })
  const text = JSON.stringify(converted)
  assert.ok(!text.includes('should be dropped'), 'orphan tool_result dropped')
  assert.ok(!text.includes('orphan too'), 'second orphan dropped')
  assert.ok(!text.includes('\0'), 'NUL stripped from tool output')
  assert.ok(text.includes('okdone'), 'tool output text preserved minus NUL')
  // Empty-name call dropped; named calls survive with sanitized inputs.
  const allCalls = converted.flatMap((m: any) => m.tool_calls ?? [])
  assert.equal(allCalls.length, 3, `expected 3 tool calls, got ${allCalls.length}: ${text}`)
  assert.ok(allCalls.every((c: any) => c.function.name && c.function.name.trim()), 'no empty-name calls')
  assert.ok(allCalls.some((c: any) => c.function.name === 'Bash'))
  assert.ok(allCalls.some((c: any) => c.function.name === 'Write'))
  const bashArgs = JSON.parse(allCalls.find((c: any) => c.function.name === 'Bash').function.arguments)
  assert.deepEqual(bashArgs, { value: 'not-an-object' })
  const writeArgs = JSON.parse(allCalls.find((c: any) => c.function.name === 'Write').function.arguments)
  assert.deepEqual(writeArgs, { value: [1, 2] })
  // Id-less tool_use got a synthesized id that still pairs.
  const synth = allCalls.find((c: any) => c.function.name === 'Bash')
  assert.ok(typeof synth.id === 'string' && synth.id.length > 0, 'synthesized id present')
  console.log('PASS convertAnthropicMessages sanitization (empty-name, orphan, non-object, NUL, id synth)')
}

// ---------------------------------------------------------------------------
// Integration: mock gateway through the bridge (anthropic passthrough +
// translated deepseek chat). Each scenario asserts the resend behavior.
// ---------------------------------------------------------------------------
const requests: Array<{ url: string; headers: Record<string, any>; body: any }> = []
let respondWith: (req: { url: string; body: any }, res: ServerResponse) => void = (_req, res) => {
  res.writeHead(500, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'no mock response configured' } }))
}
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    let body: any = raw
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      // keep raw
    }
    requests.push({ url: req.url ?? '', headers: req.headers, body })
    respondWith({ url: req.url ?? '', body }, res)
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert(address && typeof address === 'object')
const port = address.port
process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${port}/inference`
process.env.OPENCODE_API_KEY = 'test-key'
process.env.VAPECODE_OPENHOP_DISABLE = '1'
// Point non-opencode providers at the mock server too (mirrors
// test-providers.mts): their catalog base URLs are real hosts otherwise.
writeFileSync(
  join(testConfigDir, 'opencode.json'),
  JSON.stringify({
    providers: {
      anthropic: { baseURL: `http://127.0.0.1:${port}/anthropic/v1` },
      deepseek: { baseURL: `http://127.0.0.1:${port}/deepseek/v1` },
    },
  }),
)

const bridgeFetch = createOpenCodeFetch()

async function callAnthropic(body: any, beta?: string): Promise<Response> {
  return bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(beta ? { 'anthropic-beta': beta } : {}),
    },
    body: JSON.stringify(body),
  })
}

function okAnthropicMessage(res: ServerResponse, text = 'hello') {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 1 },
    }),
  )
}

// 1. Strip-and-retry: beta rejection strips the beta header and resends.
{
  requests.length = 0
  let n = 0
  respondWith = (_req, res) => {
    n++
    if (n === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'unknown beta: advisor_20260301' } }))
      return
    }
    okAnthropicMessage(res, 'stripped-ok')
  }
  process.env.OPENCODE_MODEL = 'opencode/claude-haiku-4-5'
  const resp = await callAnthropic(
    { model: 'opencode/claude-haiku-4-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    'advisor_20260301,interleaved-thinking-2025-05-14',
  )
  assert.equal(resp.status, 200, `expected 200 after strip-retry, got ${resp.status}`)
  const json: any = await resp.json()
  assert.equal(json.content[0].text, 'stripped-ok')
  assert.equal(requests.length, 2, 'one resend')
  const secondBeta = requests[1]!.headers['anthropic-beta'] as string | undefined
  assert.ok(!secondBeta || !secondBeta.includes('advisor'), `advisor beta stripped, got: ${secondBeta}`)
  console.log('PASS strip-and-retry on beta rejection (anthropic passthrough)')
}

// 2. Strip-and-retry: field rejection strips output_config/context_management.
{
  requests.length = 0
  let n = 0
  respondWith = (_req, res) => {
    n++
    if (n === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'unknown field: output_config' } }))
      return
    }
    okAnthropicMessage(res, 'field-stripped')
  }
  const resp = await callAnthropic({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    output_config: { effort: 'high' },
    context_management: { edits: [] },
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(resp.status, 200)
  assert.equal(requests.length, 2)
  assert.equal(requests[1]!.body.output_config, undefined, 'output_config stripped on resend')
  console.log('PASS strip-and-retry on field rejection (output_config)')
}

// 3. Lower-and-retry: effort rejection lowers once per retry (passthrough).
{
  requests.length = 0
  let n = 0
  respondWith = (_req, res) => {
    n++
    if (n === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Invalid effort level "max"' } }))
      return
    }
    okAnthropicMessage(res, 'lowered-ok')
  }
  const resp = await callAnthropic({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    output_config: { effort: 'max' },
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(resp.status, 200, 'lower-and-retry recovers')
  assert.equal(requests.length, 2)
  assert.equal(requests[1]!.body.output_config?.effort, 'xhigh', 'effort lowered max -> xhigh')
  console.log('PASS lower-and-retry on effort rejection (passthrough)')
}

// 4. Lower-and-retry on translated protocol (deepseek openai-chat).
{
  requests.length = 0
  let n = 0
  respondWith = (_req, res) => {
    n++
    if (n === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'reasoning_effort is unsupported', code: 'invalid_request' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-1',
        choices: [{ message: { role: 'assistant', content: 'chat-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }),
    )
  }
  process.env.OPENCODE_MODEL = 'deepseek/deepseek-chat'
  process.env.DEEPSEEK_API_KEY = 'test-ds-key'
  const resp = await callAnthropic({
    model: 'deepseek/deepseek-chat',
    max_tokens: 16,
    output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(resp.status, 200, `translated lower-retry should recover, got ${resp.status}`)
  assert.equal(requests.length, 2, 'one lowered resend')
  const firstEffort = requests[0]!.body.reasoning_effort ?? requests[0]!.body.reasoning?.effort
  const secondEffort = requests[1]!.body.reasoning_effort ?? requests[1]!.body.reasoning?.effort
  assert.ok(firstEffort, 'first request carried an effort')
  assert.ok(secondEffort, 'second request carried a lowered effort')
  assert.notEqual(secondEffort, firstEffort, 'effort actually lowered')
  console.log('PASS lower-and-retry on effort rejection (translated chat)')
}

// 5. Gateway 400/422 rewrite: bounded resend then without-thinking, must terminate.
{
  requests.length = 0
  respondWith = (_req, res) => {
    res.writeHead(422, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'gateway rewrote this error' } }))
  }
  process.env.OPENCODE_MODEL = 'opencode/claude-haiku-4-5'
  const resp = await callAnthropic({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    thinking: { type: 'enabled', budget_tokens: 4096 },
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'text', text: 'prev' },
        ],
      },
      { role: 'user', content: 'again' },
    ],
  })
  assert.equal(resp.status, 422, 'exhausted gateway resends surface the error')
  // 1 initial + strip(0: not a beta/field rejection) ... gateway resends=2 => 3 total.
  assert.ok(requests.length <= 3, `bounded resends, got ${requests.length}`)
  assert.equal(requests.length, 3)
  const lastBody = requests[requests.length - 1]!.body
  assert.equal(lastBody.thinking, undefined, 'final resend drops thinking field')
  const assistant = (lastBody.messages ?? []).find((m: any) => m.role === 'assistant')
  assert.ok(
    !(assistant?.content ?? []).some((b: any) => b.type === 'thinking'),
    'final resend drops thinking blocks',
  )
  console.log('PASS gateway 400/422 bounded resend terminates (2.1.334)')
}

// 6. Kill-switch: VAPECODE_DISABLE_STRIP_RETRY=1 disables strip-retry.
{
  requests.length = 0
  process.env.VAPECODE_DISABLE_STRIP_RETRY = '1'
  let n = 0
  respondWith = (_req, res) => {
    n++
    if (n === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unknown beta: advisor_20260301' } }))
      return
    }
    okAnthropicMessage(res, 'should-not-reach')
  }
  const resp = await callAnthropic(
    { model: 'opencode/claude-haiku-4-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    'advisor_20260301',
  )
  delete process.env.VAPECODE_DISABLE_STRIP_RETRY
  assert.equal(resp.status, 400, 'kill-switch surfaces rejection without resend')
  assert.equal(requests.length, 1)
  console.log('PASS strip-retry kill-switch')
}

server.close()
rmSync(testConfigDir, { recursive: true, force: true })
rmSync(testDataDir, { recursive: true, force: true })

// ---------------------------------------------------------------------------
// Source-wiring checks for loop-level behaviors that need a full query loop
// (documented intent; behavior covered by unit/integration above where
// feasible). These guard against accidental revert of the Wave 3 wiring.
// ---------------------------------------------------------------------------
{
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const claudeSrc = readFileSync(join(repoRoot, 'src/services/api/claude.ts'), 'utf8')
  assert.ok(claudeSrc.includes('attemptsAlreadySpent'), 'fallback budget sharing wired in claude.ts')
  assert.ok(claudeSrc.includes("eventType === 'ping'"), 'stream-idle ping reset wired in claude.ts')
  // Cost attribution must key by options.model, never by the raw
  // gateway-returned model id (that path threw inside the stream loop
  // and truncated turns — see claude.ts comment at the cost update).
  assert.ok(!claudeSrc.includes('fallbackResponseModel'), 'raw-model cost attribution removed')
  assert.ok(claudeSrc.includes('key accounting by the raw gateway-returned model id'), 'safe cost attribution wired')
  const withRetrySrc = readFileSync(join(repoRoot, 'src/services/api/withRetry.ts'), 'utf8')
  assert.ok(withRetrySrc.includes('floorUnderBackoff'), '429 floor wired in withRetry.ts')
  const errorsSrc = readFileSync(join(repoRoot, 'src/services/api/errors.ts'), 'utf8')
  assert.ok(errorsSrc.includes('unexpected tool_use_id'), 'unexpected tool_use_id hint wired')
  const compactSrc = readFileSync(join(repoRoot, 'src/services/compact/compact.ts'), 'utf8')
  assert.ok(compactSrc.includes('postCompactPtlRetryAllowed'), 'post-compact PTL predicate wired')
  const autoCompactSrc = readFileSync(join(repoRoot, 'src/services/compact/autoCompact.ts'), 'utf8')
  assert.ok(autoCompactSrc.includes('lastFailureTokenCount'), 'breaker shrink-reset wired')
  console.log('PASS source wiring (budget sharing, ping reset, cost attribution, PTL/breaker)')
}

console.log('ALL CCNVFA WAVE3 TESTS PASSED')
