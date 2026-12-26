import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createOpenCodeFetch } from '../../src/services/provider/bridge.ts'
import { applyOpenAIChatReasoning } from '../../src/services/provider/protocols/openai-chat.ts'

// Test fixtures: isolate config/data dirs and use the local catalog fixture.
const testConfigDir = mkdtempSync(join(tmpdir(), 'vapecode-bridge-config-'))
const testDataDir = mkdtempSync(join(tmpdir(), 'vapecode-bridge-data-'))
process.env.OPENCODE_CONFIG_DIR = testConfigDir
process.env.OPENCODE_DATA_DIR = testDataDir
delete process.env.VAPECODE_MODELS_OFFLINE
delete process.env.VAPECODE_SKIP_MODELS_SYNC
delete process.env.VAPECODE_MODELS_URL
process.env.VAPECODE_MODELS_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/models-catalog.json',
)
process.env.VAPECODE_OPENHOP_DISABLE = '1'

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
process.env.OPENCODE_MODEL = 'opencode/deepseek-v4.1-flash-free'
process.env.VAPECODE_OPENHOP_DISABLE = '1'

const bridgeFetch = createOpenCodeFetch()

async function call(anthropicBody: any): Promise<Response> {
  return bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-beta': 'test-beta' },
    body: JSON.stringify(anthropicBody),
  })
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} did not settle within ${ms}ms`))
    }, ms)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function rejectionOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('Expected promise to reject')
}

function parseSSE(text: string): any[] {
  const events: any[] = []
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (data) events.push(JSON.parse(data))
  }
  return events
}

try {
  // 1. Non-streaming chat completions conversion with tool call.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash-free',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: 'Let me check.',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'read', arguments: '{"path":"README.md"}' },
                },
                {
                  id: 'call_2',
                  type: 'function',
                  function: {
                    name: 'EditFile',
                    arguments:
                      '{"file_path":"a.txt","old_string":"old","new_string":"new"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    )
  }
  let res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 1000,
    system: [
      { type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } },
    ],
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
        cache_control: { type: 'ephemeral' },
      },
      {
        name: 'Edit',
        description: 'Edit a file',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
          },
          required: ['file_path', 'old_string', 'new_string'],
        },
      },
    ],
    tool_choice: { type: 'auto' },
    messages: [
      { role: 'user', content: 'Check README' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking' },
          { type: 'tool_use', id: 'toolu_prev', name: 'Read', input: { file_path: 'x' } },
          {
            type: 'tool_use',
            id: 'toolu_edit',
            name: 'Edit',
            input: { file_path: 'a.txt', old_string: 'old', new_string: 'new' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_prev', content: [{ type: 'text', text: 'file contents' }] },
          { type: 'tool_result', tool_use_id: 'toolu_edit', content: [{ type: 'text', text: 'updated' }] },
          { type: 'text', text: 'Now summarize' },
        ],
      },
    ],
    stream: false,
  })
  assert.equal(res.status, 200)
  const msg = await res.json()
  assert.equal(msg.type, 'message')
  assert.equal(msg.stop_reason, 'tool_use')
  assert.equal(msg.content[0].text, 'Let me check.')
  assert.deepEqual(msg.content[1], {
    type: 'tool_use',
    id: 'call_1',
    name: 'Read',
    input: { file_path: 'README.md' },
  })
  assert.deepEqual(msg.content[2], {
    type: 'tool_use',
    id: 'call_2',
    name: 'Edit',
    input: { file_path: 'a.txt', old_string: 'old', new_string: 'new' },
  })
  assert.equal(msg.usage.input_tokens, 10)
  assert.equal(msg.usage.output_tokens, 5)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/inference/openai/v1/chat/completions')
  assert.equal(requests[0].headers.authorization, 'Bearer test-key')
  assert.equal(requests[0].headers['user-agent'], 'opencode/latest/2.5.1/cli')
  const firstSessionId = String(requests[0].headers['x-opencode-session-id'])
  assert.match(firstSessionId, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  // OpenCode session IDs use a descending Identifier timestamp; the gateway
  // rejects ascending IDs with the same free-limit response as a bad request.
  const sessionValue =
    ~BigInt(`0x${firstSessionId.slice(4, 16)}`) & ((1n << 48n) - 1n)
  const sessionTimestamp = Number(sessionValue >> 12n)
  const nowTimestamp = Number(BigInt(Date.now()) & ((1n << 36n) - 1n))
  assert(
    Math.abs(sessionTimestamp - nowTimestamp) < 60_000,
    'session ID timestamp should be close to the current time',
  )
  assert.equal(requests[0].headers['x-session-affinity'], firstSessionId)
  assert.equal(requests[0].headers['x-session-id'], firstSessionId)
  assert.equal(requests[0].headers['x-opencode-session'], firstSessionId)
  assert.equal(requests[0].body.model, 'deepseek-v4.1-flash-free')
  assert.equal(requests[0].body.messages[0].role, 'system')
  assert.match(requests[0].body.messages[0].content, /^System prompt/)
  assert.match(requests[0].body.messages[0].content, /<env>[\s\S]*Working directory:/)
  assert.equal(requests[0].body.messages[2].role, 'assistant')
  assert.equal(requests[0].body.messages[2].tool_calls[0].function.name, 'read')
  assert.deepEqual(
    JSON.parse(requests[0].body.messages[2].tool_calls[0].function.arguments),
    { path: 'x' },
  )
  assert.equal(requests[0].body.messages[2].tool_calls[1].function.name, 'EditFile')
  assert.deepEqual(
    JSON.parse(requests[0].body.messages[2].tool_calls[1].function.arguments),
    { file_path: 'a.txt', old_string: 'old', new_string: 'new' },
  )
  assert.equal(requests[0].body.messages[3].role, 'tool')
  assert.equal(requests[0].body.messages[3].content, 'file contents')
  assert.equal(requests[0].body.messages[4].role, 'tool')
  assert.equal(requests[0].body.messages[4].content, 'updated')
  assert.equal(requests[0].body.messages[5].role, 'user')
  assert.equal(requests[0].body.messages[5].content, 'Now summarize')
  const wireTools = requests[0].body.tools
  assert.equal(wireTools[0].function.name, 'read')
  assert.deepEqual(Object.keys(wireTools[0].function.parameters.properties), ['path'])
  assert.deepEqual(wireTools[0].function.parameters.required, ['path'])
  assert.equal(wireTools[1].function.name, 'EditFile')
  assert.deepEqual(Object.keys(wireTools[1].function.parameters.properties), [
    'file_path',
    'old_string',
    'new_string',
  ])
  assert.equal(requests[0].body.tool_choice, 'auto')
  assert.equal(requests[0].body.max_completion_tokens, 1000)
  assert.equal(requests[0].body.max_tokens, undefined)
  console.log('PASS non-streaming chat completions + tool call conversion')

  // 2. Streaming SSE conversion: text + streamed tool call arguments.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunks = [
      { id: 'chatcmpl-2', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' } }] },
      { id: 'chatcmpl-2', choices: [{ index: 0, delta: { content: 'world' } }] },
      {
        id: 'chatcmpl-2',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_2', type: 'function', function: { name: 'Bash', arguments: '{"comm' } },
              ],
            },
          },
        ],
      },
      {
        id: 'chatcmpl-2',
        choices: [
          { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] } },
        ],
      },
      { id: 'chatcmpl-2', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { id: 'chatcmpl-2', choices: [], usage: { prompt_tokens: 21, completion_tokens: 9 } },
    ]
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 1000,
    messages: [{ role: 'user', content: 'stream test' }],
    tools: [
      {
        name: 'Bash',
        description: 'Run a command',
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ],
    stream: true,
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
  assert.equal(requests[1].headers['x-opencode-session-id'], firstSessionId)
  assert.equal(requests[1].headers['x-session-affinity'], firstSessionId)
  assert.match(requests[1].body.messages[0].content, /<env>[\s\S]*Working directory:/)
  const syntheticRead = requests[1].body.tools.find((tool: any) => tool.function.name === 'read')
  assert(syntheticRead)
  assert.deepEqual(Object.keys(syntheticRead.function.parameters.properties), [
    'path',
    'offset',
    'limit',
  ])
  assert.deepEqual(syntheticRead.function.parameters.required, ['path'])
  assert(requests[1].body.tools.some((tool: any) => tool.function.name === 'Bash'))
  assert.equal(requests[1].body.max_completion_tokens, 1000)
  assert.equal(requests[1].body.max_tokens, undefined)
  const events = parseSSE(await res.text())
  const types = events.map((event) => event.type)
  assert.equal(types[0], 'message_start')
  assert.equal(types.at(-1), 'message_stop')
  const text = events
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(text, 'Hello world')
  const toolBlock = events.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(toolBlock.content_block.name, 'Bash')
  const toolJson = events
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta')
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(toolJson), { command: 'ls' })
  const messageDelta = events.find((event) => event.type === 'message_delta')
  assert.equal(messageDelta.delta.stop_reason, 'tool_use')
  assert.equal(messageDelta.usage.input_tokens, 21)
  assert.equal(messageDelta.usage.output_tokens, 9)
  const lastIndex = events.findLast((event) => event.type === 'content_block_stop')?.index
  assert.equal(lastIndex, 1)
  console.log('PASS streaming SSE text + tool call conversion')

  // 2b. Streaming wire tool args are remapped back to Claude Code's schema.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunks = [
      {
        id: 'chatcmpl-read',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_read',
                  type: 'function',
                  function: { name: 'read', arguments: '{"pa' },
                },
              ],
            },
          },
        ],
      },
      {
        id: 'chatcmpl-read',
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }] },
          },
        ],
      },
      { id: 'chatcmpl-read', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ]
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 1000,
    messages: [{ role: 'user', content: 'read README' }],
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    stream: true,
  })
  assert.equal(res.status, 200)
  const readEvents = parseSSE(await res.text())
  const readBlock = readEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(readBlock.content_block.name, 'Read')
  const readJson = readEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta')
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(readJson), { file_path: 'README.md' })
  console.log('PASS streaming mapped tool name + arguments')

  // 3. Direct Anthropic Messages route for OpenCode messages-group models.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_direct',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'direct ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      }),
    )
  }
  res = await call({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  })
  assert.equal(res.status, 200)
  const direct = await res.json()
  assert.equal(direct.content[0].text, 'direct ok')
  const directReq = requests[requests.length - 1]
  assert.equal(directReq.url, '/inference/anthropic/v1/messages')
  assert.equal(directReq.headers['x-api-key'], 'test-key')
  assert.equal(directReq.headers['anthropic-beta'], 'test-beta')
  assert.equal(directReq.body.model, 'claude-haiku-4-5')
  // Paid passthrough is verbatim: no free-model <env> adaptation or dummy read.
  assert.equal(directReq.body.system, undefined)
  assert.equal(directReq.body.tools, undefined)
  console.log('PASS direct Anthropic Messages provider route')

  // 4. count_tokens is handled locally and does not hit upstream.
  const before = requests.length
  res = await bridgeFetch('http://opencode.local/v1/messages/count_tokens?beta=true', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'opencode/deepseek-v4.1-flash-free',
      messages: [{ role: 'user', content: 'hello world' }],
    }),
  })
  assert.equal(res.status, 200)
  const count = await res.json()
  assert.equal(typeof count.input_tokens, 'number')
  assert(count.input_tokens > 0)
  assert.equal(requests.length, before)
  console.log('PASS local count_tokens')

  // 5. Free usage limit error is translated to Anthropic error shape.
  respondWith = (_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached.' },
      }),
    )
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  })
  assert.equal(res.status, 429)
  const error = await res.json()
  assert.equal(error.type, 'error')
  assert.equal(error.error.type, 'rate_limit_error')
  assert.match(error.error.message, /Free usage limit reached/)
  assert.doesNotMatch(error.error.message, /Run \/connect to sign in/)
  assert.match(error.error.message, /01:05 UTC/)
  console.log('PASS upstream error translation')

  // 5b. Upstream x-should-retry and retry-after headers survive translation.
  respondWith = (_req, res) => {
    res.writeHead(429, {
      'content-type': 'application/json',
      'x-should-retry': 'false',
      'retry-after': '12',
    })
    res.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached.' },
      }),
    )
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('x-should-retry'), 'false')
  assert.equal(res.headers.get('retry-after'), '12')
  console.log('PASS upstream retry headers preserved on translated error')

  // 5c. Context-length 400 from an OpenAI-compat gateway is normalized to
  // Anthropic's prompt-too-long wording (counts preserved) so compact's
  // retry-truncate loop and the SDK classifier recognize it — previously the
  // verbatim gateway text dead-ended /compact.
  respondWith = (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message:
            "Your request resulted in more tokens than this model's maximum context length allows. Please reduce the length of the messages or run compaction. (268437 tokens > 204800 maximum)",
        },
      }),
    )
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  })
  assert.equal(res.status, 400)
  const ptlError = await res.json()
  assert.equal(ptlError.error.type, 'invalid_request_error')
  assert.match(ptlError.error.message, /^Prompt is too long: 268437 tokens > 204800 maximum$/)
  assert.doesNotMatch(ptlError.error.message, /maximum context length allows/)
  console.log('PASS context-length error normalized to prompt-too-long')

  // 5d. Count-less gateway wording keeps the raw detail after the canonical prefix.
  respondWith = (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          message:
            "Your request resulted in more tokens than this model's maximum context length allows. Please reduce the length of the messages or run compaction.",
        },
      }),
    )
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  })
  assert.equal(res.status, 400)
  const ptlErrorNoCounts = await res.json()
  assert.match(ptlErrorNoCounts.error.message, /^Prompt is too long: /)
  assert.match(ptlErrorNoCounts.error.message, /maximum context length allows/)
  console.log('PASS count-less context-length error normalized')

  // 6. Inference root env URLs strip API variant suffixes before appending.
  const originalBaseUrl = `http://127.0.0.1:${port}/inference`
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-root',
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash-free',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'root ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
  }
  for (const variant of ['/openai/v1', '/google/v1beta', '/xai/v1']) {
    process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${port}/inference${variant}`
    res = await call({
      model: 'opencode/deepseek-v4.1-flash-free',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'root' }],
      stream: false,
    })
    assert.equal(res.status, 200)
    assert.equal(requests.at(-1)?.url, '/inference/openai/v1/chat/completions')
  }
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_root',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'direct root ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    )
  }
  process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${port}/inference/anthropic/v1`
  res = await call({
    model: 'opencode/claude-haiku-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'root' }],
    stream: false,
  })
  assert.equal(res.status, 200)
  assert.equal(requests.at(-1)?.url, '/inference/anthropic/v1/messages')
  process.env.OPENCODE_BASE_URL = originalBaseUrl
  console.log('PASS inference root env URL suffix normalization')

  // 7. A truncated stream with started content emits an Anthropic error event
  // and does not finalize a partial message.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-trunc',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' } }],
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'truncated' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const truncatedEvents = parseSSE(await res.text())
  assert(truncatedEvents.some((event) => event.type === 'message_start'))
  const truncatedError = truncatedEvents.find((event) => event.type === 'error')
  assert(truncatedError, 'truncated stream should emit an Anthropic error event')
  assert.match(truncatedError.error.message, /before completion|truncat|incomplete/i)
  assert.equal(truncatedEvents.some((event) => event.type === 'message_stop'), false)
  assert.equal(truncatedEvents.some((event) => event.type === 'message_delta'), false)
  console.log('PASS truncated stream emits error event without finalizing')

  // 8. A truncated stream before any content errors the response stream instead
  // of fabricating an empty assistant message.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end()
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'empty' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const preStartError = await rejectionOf(res.text())
  assert.match(String(preStartError?.message ?? ''), /before completion|truncat|incomplete/i)
  console.log('PASS truncated stream before start errors the response stream')

  // 9. A finish_reason is a clean completion signal even without [DONE].
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-nodone',
        choices: [{ index: 0, delta: { content: 'done without marker' }, finish_reason: 'stop' }],
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'no done marker' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const noDoneEvents = parseSSE(await res.text())
  assert.equal(noDoneEvents.some((event) => event.type === 'error'), false)
  assert.equal(noDoneEvents.at(-1)?.type, 'message_stop')
  assert.equal(
    noDoneEvents.find((event) => event.type === 'message_delta')?.delta?.stop_reason,
    'end_turn',
  )
  console.log('PASS stream with finish_reason completes without [DONE]')

  // 10. An upstream transport failure mid-stream emits an error event instead of
  // finalizing and then erroring the already-started stream.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-reset',
        choices: [{ index: 0, delta: { content: 'before reset' } }],
      })}\n\n`,
    )
    setTimeout(() => res.destroy(), 20)
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'reset' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const resetEvents = parseSSE(await res.text())
  assert(resetEvents.some((event) => event.type === 'message_start'))
  assert(resetEvents.some((event) => event.type === 'error'))
  assert.equal(resetEvents.some((event) => event.type === 'message_stop'), false)
  assert.equal(resetEvents.some((event) => event.type === 'message_delta'), false)
  console.log('PASS upstream stream failure emits error event without finalizing')

  // 11. Cancelling the downstream response cancels the upstream body reader.
  let resolveUpstreamClosed: (() => void) | undefined
  const upstreamClosed = new Promise<void>((resolve) => {
    resolveUpstreamClosed = resolve
  })
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-cancel',
        choices: [{ index: 0, delta: { content: 'hold open' } }],
      })}\n\n`,
    )
    res.on('close', () => resolveUpstreamClosed?.())
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'cancel' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const cancelReader = res.body!.getReader()
  const firstChunk = await withDeadline(cancelReader.read(), 2000, 'first stream chunk')
  assert.equal(firstChunk.done, false)
  await cancelReader.cancel('client cancelled')
  await withDeadline(upstreamClosed, 2000, 'upstream cancel propagation')
  console.log('PASS downstream cancellation cancels upstream reader')

  // 12. Free OpenCode Responses API model (crouton-alpha-free): streaming
  // request lowering + SSE translation back to Anthropic events.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events = [
      { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_item_1', role: 'assistant', content: [] },
      },
      { type: 'response.output_text.delta', item_id: 'msg_item_1', delta: 'Hello ' },
      { type: 'response.output_text.delta', item_id: 'msg_item_1', delta: 'from responses' },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { type: 'function_call', id: 'fc_item_1', call_id: 'call_resp_1', name: 'read', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_item_1', delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_item_1', delta: '"README.md"}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_item_1', arguments: '{"path":"README.md"}' },
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: {
          type: 'function_call',
          id: 'fc_item_1',
          call_id: 'call_resp_1',
          name: 'read',
          arguments: '{"path":"README.md"}',
        },
      },
      {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          status: 'completed',
          usage: {
            input_tokens: 30,
            output_tokens: 7,
            input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
          },
        },
      },
    ]
    for (const event of events) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.end()
  }
  res = await call({
    model: 'opencode/crouton-alpha-free',
    max_tokens: 500,
    system: [{ type: 'text', text: 'Responses system' }],
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    messages: [
      { role: 'user', content: 'Read the README' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Sure' },
          { type: 'tool_use', id: 'call_prev', name: 'Read', input: { file_path: 'a.txt' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_prev', content: 'a contents' }],
      },
    ],
    stream: true,
  })
  assert.equal(res.status, 200)
  const responsesReq = requests.at(-1)!
  assert.equal(responsesReq.url, '/inference/openai/v1/responses')
  assert.equal(responsesReq.headers.authorization, 'Bearer test-key')
  assert.equal(responsesReq.body.model, 'crouton-alpha-free')
  assert.equal(responsesReq.body.stream, true)
  assert.equal(responsesReq.body.max_output_tokens, 500)
  // developer system message carries the free-model <env> block
  const developerEntry = responsesReq.body.input[0]
  assert.equal(developerEntry.role, 'developer')
  assert.match(developerEntry.content, /Responses system/)
  assert.match(developerEntry.content, /<env>[\s\S]*Working directory:/)
  // function_call history is renamed and rewired for the free gateway
  const historyCall = responsesReq.body.input.find((item: any) => item.type === 'function_call')
  assert.equal(historyCall.name, 'read')
  assert.deepEqual(JSON.parse(historyCall.arguments), { path: 'a.txt' })
  const historyOutput = responsesReq.body.input.find((item: any) => item.type === 'function_call_output')
  assert.equal(historyOutput.call_id, 'call_prev')
  assert.equal(historyOutput.output, 'a contents')
  // wire tools
  const responseTools = responsesReq.body.tools
  const readWireTool = responseTools.find((tool: any) => tool.name === 'read')
  assert(readWireTool)
  assert.deepEqual(Object.keys(readWireTool.parameters.properties), ['path'])
  assert.equal(readWireTool.strict, false)
  const responseEvents = parseSSE(await res.text())
  const responseText = responseEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(responseText, 'Hello from responses')
  const responseToolBlock = responseEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(responseToolBlock.content_block.name, 'Read')
  assert.equal(responseToolBlock.content_block.id, 'call_resp_1')
  const responseToolJson = responseEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta')
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(responseToolJson), { file_path: 'README.md' })
  const responseDelta = responseEvents.find((event) => event.type === 'message_delta')
  assert.equal(responseDelta.delta.stop_reason, 'tool_use')
  assert.equal(responseDelta.usage.input_tokens, 30)
  assert.equal(responseDelta.usage.output_tokens, 7)
  assert.equal(responseDelta.usage.cache_read_input_tokens, 4)
  assert.equal(responseDelta.usage.cache_creation_input_tokens, 2)
  assert.equal(responseEvents.at(-1)?.type, 'message_stop')
  console.log('PASS free Responses API streaming translation')

  // 13. Free model on Anthropic Messages API: the passthrough applies the
  // free-model request-shape adaptations (system <env> block + lowercase
  // `read` tool with `path`) and maps wire tool_use responses back to
  // Claude Code's original names/args. Paid passthrough (section 3) stays
  // verbatim.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_free',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5-free',
        content: [{ type: 'text', text: 'free messages ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
    )
  }
  res = await call({
    model: 'opencode/minimax-m2.1-free',
    max_tokens: 16,
    system: [{ type: 'text', text: 'Free messages system' }],
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  })
  assert.equal(res.status, 200)
  const freeMsg = await res.json()
  assert.equal(freeMsg.content[0].text, 'free messages ok')
  const freeMsgReq = requests.at(-1)!
  assert.equal(freeMsgReq.url, '/inference/anthropic/v1/messages')
  assert.equal(freeMsgReq.headers['x-api-key'], 'test-key')
  assert.match(freeMsgReq.body.system, /<env>[\s\S]*Working directory:/)
  const freeRead = freeMsgReq.body.tools.find((tool: any) => tool.name === 'read')
  assert(freeRead, 'free messages request must carry a lowercase read tool')
  assert(freeRead.input_schema.properties.path, 'read tool must expose a path property')
  assert.equal(freeRead.input_schema.properties.file_path, undefined)

  // 13b. Free messages tool_use round-trip: wire `read`/`path` come back as
  // Claude Code's `Read`/`file_path`.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_free_tool',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5-free',
        content: [
          { type: 'tool_use', id: 'toolu_free_1', name: 'read', input: { path: 'README.md' } },
          { type: 'tool_use', id: 'toolu_free_2', name: 'EditFile', input: { file_path: 'a.txt', old_string: 'x', new_string: 'y' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
    )
  }
  res = await call({
    model: 'opencode/minimax-m2.1-free',
    max_tokens: 64,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
      {
        name: 'Edit',
        description: 'Edit a file',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
          },
          required: ['file_path', 'old_string', 'new_string'],
        },
      },
    ],
    messages: [{ role: 'user', content: 'read it' }],
    stream: false,
  })
  assert.equal(res.status, 200)
  const freeToolMsg = await res.json()
  assert.equal(freeToolMsg.content[0].name, 'Read')
  assert.deepEqual(freeToolMsg.content[0].input, { file_path: 'README.md' })
  assert.equal(freeToolMsg.content[1].name, 'Edit')
  assert.deepEqual(freeToolMsg.content[1].input, { file_path: 'a.txt', old_string: 'x', new_string: 'y' })
  const freeToolReq = requests.at(-1)!
  assert.equal(freeToolReq.body.tools[0].name, 'read')
  assert.deepEqual(Object.keys(freeToolReq.body.tools[0].input_schema.properties), ['path'])
  assert.equal(freeToolReq.body.tools[1].name, 'EditFile')
  console.log('PASS free model via messages API passthrough + tool_use round-trip')

  // 13c. Free messages streaming: Anthropic SSE passes through with tool_use
  // names/inputs rewritten back to Claude Code's originals (wire `read`
  // blocks buffer their input_json_delta fragments and re-emit mapped).
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events = [
      {
        type: 'message_start',
        message: { id: 'msg_free_stream', type: 'message', role: 'assistant', model: 'minimax-m2.1-free', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 0 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking the file.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_stream_1', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"README.md"}' } },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 12 },
      },
      { type: 'message_stop' },
    ]
    for (const event of events) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.end()
  }
  res = await call({
    model: 'opencode/minimax-m2.1-free',
    max_tokens: 64,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    messages: [{ role: 'user', content: 'read it' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const freeStreamReq = requests.at(-1)!
  assert.equal(freeStreamReq.url, '/inference/anthropic/v1/messages')
  assert.equal(freeStreamReq.body.stream, true)
  const freeStreamEvents = parseSSE(await res.text())
  const freeStreamText = freeStreamEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(freeStreamText, 'Checking the file.')
  const freeStreamToolBlock = freeStreamEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(freeStreamToolBlock.content_block.name, 'Read')
  const freeStreamToolJson = freeStreamEvents
    .filter(
      (event) =>
        event.type === 'content_block_delta' &&
        event.delta.type === 'input_json_delta' &&
        event.index === 1,
    )
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(freeStreamToolJson), { file_path: 'README.md' })
  assert.equal(freeStreamEvents.at(-1)?.type, 'message_stop')
  console.log('PASS free model via messages API passthrough streaming translation')

  // Custom mock providers for gemini-generate-content, google-interactions, and
  // mistral-chat are configured through a temporary opencode.json.
  const customBase = `http://127.0.0.1:${port}/custom`
  writeFileSync(
    join(testConfigDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        gemmock: {
          api: 'generate-content',
          baseURL: `${customBase}/gemini`,
          options: { apiKey: 'gem-key' },
          models: { 'gemini-2.0-flash': {} },
        },
        intmock: {
          api: 'interactions',
          baseURL: `${customBase}/google`,
          options: { apiKey: 'int-key' },
          models: { 'gemini-3-flash': {} },
        },
        mistmock: {
          api: 'mistral-chat',
          baseURL: `${customBase}/mistral`,
          options: { apiKey: 'mist-key' },
          models: { 'mistral-small-latest': {} },
        },
      },
    }),
  )

  // 14. Gemini generate-content streaming, including thinking parts,
  // function calls and continuationToken re-POST.
  let geminiHops = 0
  respondWith = (_req, res) => {
    geminiHops += 1
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (geminiHops === 1) {
      const chunk = {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'pondering', thought: true },
                { text: 'Gemini says hi' },
                {
                  functionCall: { id: 'gem_call_1', name: 'Read', args: { file_path: 'README.md' } },
                },
              ],
            },
            continuationToken: 'cont-token-1',
            finishReason: 'CONTINUATION',
          },
        ],
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 2,
          cachedContentTokenCount: 3,
        },
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      res.end()
    } else {
      const chunk = {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: ' — continued' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 9,
          thoughtsTokenCount: 2,
          cachedContentTokenCount: 3,
        },
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      res.end()
    }
  }
  res = await call({
    model: 'gemmock/gemini-2.0-flash',
    max_tokens: 400,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    messages: [{ role: 'user', content: 'Explain' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const gemEvents = parseSSE(await res.text())
  const gemReq = requests.at(-2)!
  assert.equal(gemReq.url, '/custom/gemini/models/gemini-2.0-flash:streamGenerateContent?alt=sse')
  assert.equal(gemReq.headers['x-goog-api-key'], 'gem-key')
  assert.equal(gemReq.headers.authorization, undefined)
  assert.equal(gemReq.body.contents[0].role, 'user')
  assert.deepEqual(gemReq.body.contents[0].parts, [{ text: 'Explain' }])
  assert.equal(gemReq.body.tools[0].functionDeclarations[0].name, 'Read')
  assert.equal(gemReq.body.generationConfig.maxOutputTokens, 400)
  // continuation token re-POST
  assert.equal(requests.at(-1)!.body.continuationToken, 'cont-token-1')
  const gemThinking = gemEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'thinking_delta')
    .map((event) => event.delta.thinking)
    .join('')
  assert.equal(gemThinking, 'pondering')
  const gemText = gemEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(gemText, 'Gemini says hi — continued')
  const gemTool = gemEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(gemTool.content_block.name, 'Read')
  assert.equal(gemTool.content_block.id, 'gem_call_1')
  const gemToolJson = gemEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta')
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(gemToolJson), { file_path: 'README.md' })
  const gemDelta = gemEvents.find((event) => event.type === 'message_delta')
  assert.equal(gemDelta.delta.stop_reason, 'tool_use')
  assert.equal(gemDelta.usage.input_tokens, 11)
  assert.equal(gemDelta.usage.output_tokens, 11)
  assert.equal(gemDelta.usage.cache_read_input_tokens, 3)
  assert.equal(gemEvents.at(-1)?.type, 'message_stop')
  console.log('PASS gemini generate-content streaming + continuation')

  // 15. Google Interactions streaming with thought/function_call steps and
  // requires_continuation + continuation_token experience.
  let intHops = 0
  respondWith = (_req, res) => {
    intHops += 1
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events: any[] = []
    if (intHops === 1) {
      events.push(
        {
          event_type: 'step.start',
          index: 0,
          step: { type: 'thought', summary: [{ type: 'text', text: 'hmm' }] },
        },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'step.start',
          index: 1,
          step: { type: 'model_output', content: [{ type: 'text', text: '' }] },
        },
        { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Interactions ' } },
        { event_type: 'step.stop', index: 1 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'int_1',
            status: 'requires_continuation',
            continuation_token: 'int-cont-1',
            usage: { total_input_tokens: 8, total_output_tokens: 2, total_thought_tokens: 1 },
          },
        },
      )
    } else {
      events.push(
        {
          event_type: 'step.start',
          index: 0,
          step: {
            type: 'function_call',
            id: 'int_call_1',
            name: 'Read',
            arguments: { file_path: 'README.md' },
            signature: 'sig-1',
          },
        },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'int_2',
            status: 'completed',
            usage: { total_input_tokens: 8, total_output_tokens: 5, total_thought_tokens: 1 },
          },
        },
      )
    }
    for (const event of events) {
      res.write(`event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.end()
  }
  res = await call({
    model: 'intmock/gemini-3-flash',
    max_tokens: 300,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    messages: [{ role: 'user', content: 'Run interactions' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const intEvents = parseSSE(await res.text())
  const intReq1 = requests.at(-2)!
  const intReq2 = requests.at(-1)!
  assert.equal(intReq1.url, '/custom/google/interactions')
  assert.equal(intReq1.headers['x-goog-api-key'], 'int-key')
  assert.equal(intReq1.body.system_instruction, undefined)
  assert.equal(intReq1.body.input[0].type, 'user_input')
  assert.equal(intReq1.body.input[0].content[0].text, 'Run interactions')
  assert.equal(intReq1.body.tools[0].type, 'function')
  assert.equal(intReq1.body.tools[0].name, 'Read')
  assert.equal(intReq1.body.generation_config.max_output_tokens, 300)
  assert.equal(intReq2.body.continuation_token, 'int-cont-1')
  const intThinking = intEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'thinking_delta')
    .map((event) => event.delta.thinking)
    .join('')
  assert.equal(intThinking, 'hmm')
  const intText = intEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(intText, 'Interactions ')
  const intTool = intEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(intTool.content_block.name, 'Read')
  assert.equal(intTool.content_block.id, 'int_call_1')
  const intToolJson = intEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta')
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(intToolJson), { file_path: 'README.md' })
  const intDelta = intEvents.find((event) => event.type === 'message_delta')
  assert.equal(intDelta.delta.stop_reason, 'tool_use')
  assert.equal(intDelta.usage.input_tokens, 8)
  assert.equal(intDelta.usage.output_tokens, 9)
  assert.equal(intEvents.at(-1)?.type, 'message_stop')
  console.log('PASS google interactions streaming + continuation')

  // 16. Mistral chat streaming: structured thinking, tool id normalization,
  // tool call deltas, and [DONE] termination.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunks: any[] = [
      {
        choices: [
          {
            index: 0,
            delta: {
              content: [
                { type: 'thinking', thinking: [{ type: 'text', text: 'mistral thinking' }] },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: { content: 'Mistral ' } }] },
      { choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'answer' }] } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'abcdefghi', // already valid 9-char id
                  function: { name: 'Read', arguments: '{"file_path":' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'not-a-valid-id!', function: { arguments: '"README.md"}' } },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 6,
          num_cached_tokens: 2,
        },
      },
    ]
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'mistmock/mistral-small-latest',
    max_tokens: 200,
    system: 'Mistral system',
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    messages: [
      { role: 'user', content: 'Mistral question' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Earlier' },
          { type: 'tool_use', id: 'toolu_very_long_id_1234567890', name: 'Read', input: { file_path: 'x' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_very_long_id_1234567890', content: 'x contents' },
        ],
      },
      { role: 'assistant', content: 'Prefill' },
    ],
    stream: true,
  })
  assert.equal(res.status, 200)
  const mistEvents = parseSSE(await res.text())
  const mistReq = requests.at(-1)!
  assert.equal(mistReq.url, '/custom/mistral/chat/completions')
  assert.equal(mistReq.headers.authorization, 'Bearer mist-key')
  assert.equal(mistReq.body.model, 'mistral-small-latest')
  assert.equal(mistReq.body.messages[0].role, 'system')
  // 9-char normalized id in history tool call and tool result
  const mistAssistant = mistReq.body.messages[2]
  assert.equal(mistAssistant.role, 'assistant')
  const mistCallId = mistAssistant.tool_calls[0].id
  assert.match(mistCallId, /^[A-Za-z0-9]{9}$/)
  assert.equal(mistAssistant.tool_calls[0].function.name, 'Read')
  const mistToolMessage = mistReq.body.messages[3]
  assert.equal(mistToolMessage.role, 'tool')
  assert.equal(mistToolMessage.tool_call_id, mistCallId)
  // trailing assistant prefix flag on the last assistant message
  assert.equal(mistAssistant.prefix, undefined)
  assert.equal(mistReq.body.messages[4].prefix, true)
  const mistTools = mistReq.body.tools
  assert.equal(mistTools[0].function.name, 'Read')
  assert.equal(mistTools[0].function.strict, false)
  const mistThinking = mistEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'thinking_delta')
    .map((event) => event.delta.thinking)
    .join('')
  assert.equal(mistThinking, 'mistral thinking')
  const mistText = mistEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(mistText, 'Mistral answer')
  const mistToolBlock = mistEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  // Streamed tool id was replaced: 'not-a-valid-id!' became a hashed 9-char id.
  assert.match(mistToolBlock.content_block.id, /^[A-Za-z0-9]{9}$/)
  assert.equal(mistToolBlock.content_block.name, 'Read')
  const mistToolJson = mistEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta')
    .map((event) => event.delta.partial_json)
    .join('')
  assert.deepEqual(JSON.parse(mistToolJson), { file_path: 'README.md' })
  const mistDelta = mistEvents.find((event) => event.type === 'message_delta')
  assert.equal(mistDelta.delta.stop_reason, 'tool_use')
  assert.equal(mistDelta.usage.input_tokens, 12)
  assert.equal(mistDelta.usage.output_tokens, 6)
  assert.equal(mistDelta.usage.cache_read_input_tokens, 2)
  assert.equal(mistEvents.at(-1)?.type, 'message_stop')
  console.log('PASS mistral chat streaming + tool id normalization')

  // 17. Gemini non-stream requests must hit :generateContent (not the
  // streaming :streamGenerateContent endpoint) and parse JSON directly.
  respondWith = (req, res) => {
    assert.equal(req.url, '/custom/gemini/models/gemini-2.0-flash:generateContent')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'Nonstream gemini' },
                { functionCall: { id: 'gem_ns_1', name: 'Read', args: { file_path: 'README.md' } } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
      }),
    )
  }
  res = await call({
    model: 'gemmock/gemini-2.0-flash',
    max_tokens: 100,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
    messages: [{ role: 'user', content: 'Explain nonstream' }],
    stream: false,
  })
  assert.equal(res.status, 200)
  const gemJson = await res.json()
  const gemJsonText = gemJson.content.find((b: any) => b.type === 'text')?.text
  assert.equal(gemJsonText, 'Nonstream gemini')
  const gemJsonTool = gemJson.content.find((b: any) => b.type === 'tool_use')
  assert.equal(gemJsonTool.name, 'Read')
  assert.deepEqual(gemJsonTool.input, { file_path: 'README.md' })
  assert.equal(gemJson.stop_reason, 'tool_use')
  assert.equal(gemJson.usage.input_tokens, 5)
  assert.equal(gemJson.usage.output_tokens, 3)
  console.log('PASS gemini non-stream uses :generateContent + JSON parse')

  // 18. SSE error payloads mid-stream surface as an Anthropic error event
  // instead of being silently dropped.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-errmid',
        choices: [{ index: 0, delta: { content: 'partial' } }],
      })}\n\n`,
    )
    res.write(
      `data: ${JSON.stringify({ error: { message: 'upstream exploded', type: 'server_error' } })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'error mid stream' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const errMidEvents = parseSSE(await res.text())
  const errMid = errMidEvents.find((event) => event.type === 'error')
  assert(errMid)
  assert.match(errMid.error.message, /upstream exploded/)
  assert.equal(errMidEvents.some((event) => event.type === 'message_stop'), false)
  console.log('PASS SSE mid-stream error payload emits error event')

  // 19. Partial usage merge must not erase counts reported by earlier chunks.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-usage',
        choices: [{ index: 0, delta: { content: 'a' } }],
        usage: { prompt_tokens: 10 },
      })}\n\n`,
    )
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-usage',
        choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }],
        usage: { completion_tokens: 5 },
      })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'usage merge' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const usageEvents = parseSSE(await res.text())
  const usageDelta = usageEvents.find((event) => event.type === 'message_delta')
  assert.equal(usageDelta.usage.input_tokens, 10)
  assert.equal(usageDelta.usage.output_tokens, 5)
  console.log('PASS partial streaming usage merge preserves earlier counts')

  // 20. Mistral reasoning_content/thinking/reasoning fields route to thinking
  // blocks only, never leaking into visible text.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { reasoning_content: 'secret reasoning' } }],
      })}\n\n`,
    )
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'visible answer' }, finish_reason: 'stop' }],
      })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'mistmock/mistral-small-latest',
    max_tokens: 50,
    messages: [{ role: 'user', content: 'Reason quietly' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const mistReasonEvents = parseSSE(await res.text())
  const mistReasonThinking = mistReasonEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'thinking_delta')
    .map((event) => event.delta.thinking)
    .join('')
  assert.equal(mistReasonThinking, 'secret reasoning')
  const mistReasonText = mistReasonEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(mistReasonText, 'visible answer')
  console.log('PASS mistral reasoning_content maps to thinking only')

  // 21. Responses non-stream output ordering is deterministic regardless of
  // upstream array order: thinking -> text -> tool_use.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'resp_order',
        status: 'completed',
        output: [
          {
            type: 'function_call',
            id: 'fc_order_1',
            call_id: 'call_order_1',
            name: 'Read',
            arguments: '{"path":"README.md"}',
          },
          {
            type: 'message',
            id: 'msg_order_1',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Ordered answer' }],
          },
          {
            type: 'reasoning',
            id: 'rs_order_1',
            summary: [{ type: 'summary_text', text: 'Ordered thought' }],
          },
        ],
        usage: { input_tokens: 9, output_tokens: 4 },
      }),
    )
  }
  res = await call({
    model: 'opencode/crouton-alpha-free',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'Order the output' }],
    stream: false,
  })
  assert.equal(res.status, 200)
  const ordered = await res.json()
  assert.deepEqual(
    ordered.content.map((block: any) => block.type),
    ['thinking', 'text', 'tool_use'],
  )
  assert.equal(ordered.content[0].thinking, 'Ordered thought')
  assert.equal(ordered.content[1].text, 'Ordered answer')
  assert.equal(ordered.content[2].name, 'Read')
  console.log('PASS responses output ordering thinking -> text -> tool_use')

  // 22. Client abort signal propagates to the upstream streaming request.
  let signalUpstreamClosed = false
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        type: 'response.output_text.delta',
        item_id: 'msg_sig',
        delta: 'hold',
      })}\n\n`,
    )
    res.on('close', () => {
      signalUpstreamClosed = true
    })
  }
  const clientAbort = new AbortController()
  const signalRes = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: clientAbort.signal,
    body: JSON.stringify({
      model: 'opencode/crouton-alpha-free',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'Abort me' }],
      stream: true,
    }),
  })
  assert.equal(signalRes.status, 200)
  const signalReader = signalRes.body!.getReader()
  const signalFirst = await withDeadline(signalReader.read(), 2000, 'signal first chunk')
  assert.equal(signalFirst.done, false)
  clientAbort.abort('client abort')
  let signalDone = false
  for (let i = 0; i < 20 && !signalDone; i += 1) {
    const next = await withDeadline(signalReader.read(), 2000, 'signal drain')
    if (next.done) signalDone = true
  }
  assert.equal(signalDone, true)
  const waitClosed = await withDeadline(
    new Promise<boolean>((resolve) => {
      if (signalUpstreamClosed) {
        resolve(true)
        return
      }
      const timer = setInterval(() => {
        if (signalUpstreamClosed) {
          clearInterval(timer)
          resolve(true)
        }
      }, 20)
      setTimeout(() => {
        clearInterval(timer)
        resolve(signalUpstreamClosed)
      }, 2000)
    }),
    3000,
    'signal upstream close',
  )
  assert.equal(waitClosed, true)
  console.log('PASS client abort signal propagates to upstream stream')

  // 23. Vision input: image blocks nested inside tool_result content must reach
  // every non-Anthropic protocol instead of being flattened to text.
  const IMAGE_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const visionMessages = [
    { role: 'user', content: 'Read the screenshot' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_img', name: 'Read', input: { file_path: 'shot.png' } },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_img',
          content: [
            { type: 'text', text: 'screenshot contents' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: IMAGE_B64 },
            },
          ],
        },
      ],
    },
  ]

  // 23a. OpenAI Chat: media becomes an image_url user message after the tool message.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-img',
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash-free',
        choices: [{ index: 0, message: { role: 'assistant', content: 'seen' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 16,
    messages: visionMessages,
    stream: false,
  })
  assert.equal(res.status, 200)
  const chatImgReq = requests.at(-1)!
  const chatImgTool = chatImgReq.body.messages.find((m: any) => m.role === 'tool')
  assert.equal(chatImgTool.content, 'screenshot contents')
  const chatImgUser = chatImgReq.body.messages.find(
    (m: any) => m.role === 'user' && Array.isArray(m.content),
  )
  const chatImgPart = chatImgUser.content.find((p: any) => p.type === 'image_url')
  assert.equal(chatImgPart.image_url.url, `data:image/png;base64,${IMAGE_B64}`)
  console.log('PASS vision tool_result media on OpenAI chat')

  // 23b. OpenAI Responses: function_call_output carries input_image with detail auto.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'resp_img',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'seen' }] }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    )
  }
  res = await call({
    model: 'opencode/crouton-alpha-free',
    max_tokens: 16,
    messages: visionMessages,
    stream: false,
  })
  assert.equal(res.status, 200)
  const respImgReq = requests.at(-1)!
  const respImgOutput = respImgReq.body.input.find((i: any) => i.type === 'function_call_output')
  assert.equal(respImgOutput.call_id, 'toolu_img')
  assert(Array.isArray(respImgOutput.output))
  assert.equal(respImgOutput.output[0].type, 'input_text')
  assert.equal(respImgOutput.output[0].text, 'screenshot contents')
  assert.equal(respImgOutput.output[1].type, 'input_image')
  assert.equal(respImgOutput.output[1].image_url, `data:image/png;base64,${IMAGE_B64}`)
  assert.equal(respImgOutput.output[1].detail, 'auto')
  console.log('PASS vision tool_result media on OpenAI responses')

  // 23c. Gemini generate-content: inline image rides in functionResponse.parts.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'seen' }] }, finishReason: 'STOP' }],
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'gemmock/gemini-2.0-flash',
    max_tokens: 16,
    messages: visionMessages,
    stream: true,
  })
  assert.equal(res.status, 200)
  await res.text()
  const gemImgReq = requests.at(-1)!
  const gemImgParts = gemImgReq.body.contents.flatMap((c: any) => c.parts)
  const gemImgResponse = gemImgParts.find((p: any) => p.functionResponse)
  assert.equal(gemImgResponse.functionResponse.response.content, 'screenshot contents')
  assert.equal(gemImgResponse.functionResponse.parts[0].inlineData.mimeType, 'image/png')
  assert.equal(gemImgResponse.functionResponse.parts[0].inlineData.data, IMAGE_B64)
  console.log('PASS vision tool_result media on Gemini generate-content')

  // 23d. Google Interactions: function_result.result holds text + image items.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        event_type: 'interaction.completed',
        interaction: {
          id: 'int_img',
          status: 'completed',
          usage: { total_input_tokens: 1, total_output_tokens: 1 },
        },
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'intmock/gemini-3-flash',
    max_tokens: 16,
    messages: visionMessages,
    stream: true,
  })
  assert.equal(res.status, 200)
  await res.text()
  const intImgReq = requests.at(-1)!
  const intImgResult = intImgReq.body.input.find((s: any) => s.type === 'function_result')
  assert.equal(intImgResult.call_id, 'toolu_img')
  assert.equal(intImgResult.result[0].type, 'text')
  assert.equal(intImgResult.result[0].text, 'screenshot contents')
  assert.equal(intImgResult.result[1].type, 'image')
  assert.equal(intImgResult.result[1].data, IMAGE_B64)
  assert.equal(intImgResult.result[1].mime_type, 'image/png')
  console.log('PASS vision tool_result media on Google Interactions')

  // 23e. Mistral chat: tool content becomes a text + image_url array.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'mist-img',
        choices: [{ index: 0, message: { role: 'assistant', content: 'seen' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    )
  }
  res = await call({
    model: 'mistmock/mistral-small-latest',
    max_tokens: 16,
    messages: visionMessages,
    stream: false,
  })
  assert.equal(res.status, 200)
  const mistImgReq = requests.at(-1)!
  const mistImgTool = mistImgReq.body.messages.find((m: any) => m.role === 'tool')
  assert(Array.isArray(mistImgTool.content))
  assert.deepEqual(mistImgTool.content[0], { type: 'text', text: 'screenshot contents' })
  assert.deepEqual(mistImgTool.content[1], {
    type: 'image_url',
    image_url: `data:image/png;base64,${IMAGE_B64}`,
  })
  console.log('PASS vision tool_result media on Mistral chat')

  // 24a. Chat: parallel tool deltas that omit `index` stay distinct when they
  // carry ids, and cache usage survives into message_delta.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunks: any[] = [
      { choices: [{ index: 0, delta: { content: 'checking' } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { id: 'call_a', type: 'function', function: { name: 'Bash', arguments: '{"command":' } },
                { id: 'call_b', type: 'function', function: { name: 'Grep', arguments: '{"pattern":' } },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: { tool_calls: [{ id: 'call_a', function: { arguments: '"ls"}' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ id: 'call_b', function: { arguments: '"foo"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      {
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } },
      },
    ]
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 100,
    tools: [
      { name: 'Bash', description: 'Run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
      { name: 'Grep', description: 'Search', input_schema: { type: 'object', properties: { pattern: { type: 'string' } } } },
    ],
    messages: [{ role: 'user', content: 'parallel tools' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const parallelEvents = parseSSE(await res.text())
  const parallelStarts = parallelEvents.filter(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(parallelStarts.length, 2)
  assert.deepEqual(
    parallelStarts.map((event) => event.content_block.id),
    ['call_a', 'call_b'],
  )
  assert.deepEqual(
    parallelStarts.map((event) => event.content_block.name),
    ['Bash', 'Grep'],
  )
  const parallelArgs = parallelStarts.map((start) =>
    parallelEvents
      .filter((event) => event.type === 'content_block_delta' && event.index === start.index)
      .map((event) => event.delta.partial_json)
      .join(''),
  )
  assert.deepEqual(
    parallelArgs.map((json) => JSON.parse(json)),
    [{ command: 'ls' }, { pattern: 'foo' }],
  )
  const parallelDelta = parallelEvents.find((event) => event.type === 'message_delta')
  assert.equal(parallelDelta.delta.stop_reason, 'tool_use')
  assert.equal(parallelDelta.usage.input_tokens, 20)
  assert.equal(parallelDelta.usage.output_tokens, 7)
  assert.equal(parallelDelta.usage.cache_read_input_tokens, 3)
  console.log('PASS chat parallel tool deltas without index + cache usage')

  // 24b. Chat: a `length` finish must not confirm truncated mapped tool args.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_len', function: { name: 'read', arguments: '{"path":"READ' } },
              ],
            },
          },
        ],
      })}\n\n`,
    )
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'opencode/deepseek-v4.1-flash-free',
    max_tokens: 20,
    tools: [
      { name: 'Read', description: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
    ],
    messages: [{ role: 'user', content: 'truncate' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const truncEvents = parseSSE(await res.text())
  const truncStart = truncEvents.find(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert(truncStart)
  assert.equal(truncStart.content_block.id, 'call_len')
  assert.equal(
    truncEvents.some(
      (event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta',
    ),
    false,
  )
  const truncDelta = truncEvents.find((event) => event.type === 'message_delta')
  assert.equal(truncDelta.delta.stop_reason, 'max_tokens')
  console.log('PASS chat length finish does not confirm truncated tool args')

  // 24c. Responses: reasoning deltas do not suppress terminal output recovery.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events = [
      { type: 'response.created', response: { id: 'resp_reason', status: 'in_progress' } },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'pondering' },
      {
        type: 'response.completed',
        response: {
          id: 'resp_reason',
          status: 'completed',
          output: [
            { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pondering' }] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'final answer' }] },
          ],
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      },
    ]
    for (const event of events) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.end()
  }
  res = await call({
    model: 'opencode/crouton-alpha-free',
    max_tokens: 50,
    messages: [{ role: 'user', content: 'reason then answer' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const reasonEvents = parseSSE(await res.text())
  const reasonThinking = reasonEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'thinking_delta')
    .map((event) => event.delta.thinking)
    .join('')
  assert.equal(reasonThinking, 'pondering')
  const reasonText = reasonEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(reasonText, 'final answer')
  console.log('PASS responses reasoning delta keeps terminal output recovery')

  // 24d. Responses: assistant text is replayed before the tool call it precedes.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'resp_order_history',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
    )
  }
  res = await call({
    model: 'opencode/crouton-alpha-free',
    max_tokens: 20,
    messages: [
      { role: 'user', content: 'inspect' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me look' },
          { type: 'tool_use', id: 'call_order_hist', name: 'Read', input: { file_path: 'a.txt' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_order_hist', content: 'a contents' }],
      },
    ],
    stream: false,
  })
  assert.equal(res.status, 200)
  const orderReq = requests.at(-1)!
  const orderInput = orderReq.body.input
  const orderTextIndex = orderInput.findIndex(
    (item: any) =>
      item.type === 'message' && item.role === 'assistant' && item.content?.[0]?.text === 'Let me look',
  )
  const orderCallIndex = orderInput.findIndex((item: any) => item.type === 'function_call')
  assert(orderTextIndex >= 0)
  assert(orderCallIndex > orderTextIndex)
  console.log('PASS responses replays assistant text before tool call')

  // 24e. Gemini 2.5 routes tool-result media to a separate user turn, and a
  // CONTINUATION finish without a token is a hard error.
  writeFileSync(
    join(testConfigDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        gemmock: {
          api: 'generate-content',
          baseURL: `${customBase}/gemini`,
          options: { apiKey: 'gem-key' },
          models: { 'gemini-2.0-flash': {}, 'gemini-2.5-pro': {} },
        },
        intmock: {
          api: 'interactions',
          baseURL: `${customBase}/google`,
          options: { apiKey: 'int-key' },
          models: { 'gemini-3-flash': {} },
        },
        mistmock: {
          api: 'mistral-chat',
          baseURL: `${customBase}/mistral`,
          options: { apiKey: 'mist-key' },
          models: { 'mistral-small-latest': {} },
        },
      },
    }),
  )
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'legacy seen' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 },
      }),
    )
  }
  res = await call({
    model: 'gemmock/gemini-2.5-pro',
    max_tokens: 16,
    messages: visionMessages,
    stream: false,
  })
  assert.equal(res.status, 200)
  const legacyReq = requests.at(-1)!
  assert.equal(legacyReq.url, '/custom/gemini/models/gemini-2.5-pro:generateContent')
  const legacyResponsePart = legacyReq.body.contents[2].parts[0]
  assert(legacyResponsePart.functionResponse)
  assert.equal(legacyResponsePart.functionResponse.id, undefined)
  assert.equal(legacyResponsePart.functionResponse.parts, undefined)
  const legacyMediaTurn = legacyReq.body.contents[3]
  assert.equal(legacyMediaTurn.role, 'user')
  assert.equal(legacyMediaTurn.parts[0].text, 'Attached media from tool result:')
  assert.equal(legacyMediaTurn.parts[1].inlineData.data, IMAGE_B64)

  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        candidates: [
          { content: { role: 'model', parts: [{ text: 'partial' }] }, finishReason: 'CONTINUATION' },
        ],
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'gemmock/gemini-2.0-flash',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'continue without token' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const noTokenEvents = parseSSE(await res.text())
  const noTokenError = noTokenEvents.find((event) => event.type === 'error')
  assert(noTokenError)
  assert.match(noTokenError.error.message, /continued the response without a token/)
  assert.equal(noTokenEvents.some((event) => event.type === 'message_stop'), false)
  console.log('PASS gemini 2.5 legacy tool media + continuation without token error')

  // 24f. Interactions: per-hop step keys keep both hops' tool calls, and a
  // stream that ends without a terminal status is an error.
  let hopToolHops = 0
  respondWith = (_req, res) => {
    hopToolHops += 1
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events: any[] =
      hopToolHops === 1
        ? [
            {
              event_type: 'step.start',
              index: 0,
              step: {
                type: 'function_call',
                id: 'int_hop_1',
                name: 'Read',
                arguments: { file_path: 'a.txt' },
              },
            },
            { event_type: 'step.stop', index: 0 },
            {
              event_type: 'interaction.completed',
              interaction: {
                id: 'int_h1',
                status: 'requires_continuation',
                continuation_token: 'int-hop-token',
                usage: { total_input_tokens: 3, total_output_tokens: 1 },
              },
            },
          ]
        : [
            {
              event_type: 'step.start',
              index: 0,
              step: {
                type: 'function_call',
                id: 'int_hop_2',
                name: 'Read',
                arguments: { file_path: 'b.txt' },
              },
            },
            { event_type: 'step.stop', index: 0 },
            {
              event_type: 'interaction.completed',
              interaction: {
                id: 'int_h2',
                status: 'completed',
                usage: { total_input_tokens: 3, total_output_tokens: 2 },
              },
            },
          ]
    for (const event of events) {
      res.write(`event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.end()
  }
  res = await call({
    model: 'intmock/gemini-3-flash',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'two hops' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const hopEvents = parseSSE(await res.text())
  const hopStarts = hopEvents.filter(
    (event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use',
  )
  assert.equal(hopStarts.length, 2)
  assert.deepEqual(
    hopStarts.map((event) => event.content_block.id),
    ['int_hop_1', 'int_hop_2'],
  )
  const hopArgs = hopStarts.map((start) =>
    hopEvents
      .filter((event) => event.type === 'content_block_delta' && event.index === start.index)
      .map((event) => event.delta.partial_json)
      .join(''),
  )
  assert.deepEqual(
    hopArgs.map((json) => JSON.parse(json)),
    [{ file_path: 'a.txt' }, { file_path: 'b.txt' }],
  )

  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `event: step.start\ndata: ${JSON.stringify({
        event_type: 'step.start',
        index: 0,
        step: { type: 'model_output', content: [{ type: 'text', text: 'partial' }] },
      })}\n\n`,
    )
    res.write(
      `event: interaction.status_update\ndata: ${JSON.stringify({
        event_type: 'interaction.status_update',
        status: 'in_progress',
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'intmock/gemini-3-flash',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'unterminated' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const eofEvents = parseSSE(await res.text())
  const eofError = eofEvents.find((event) => event.type === 'error')
  assert(eofError)
  assert.match(eofError.error.message, /ended before completion/)
  console.log('PASS interactions per-hop tool keys + non-terminal EOF error')

  // 24g. Mistral: assistant thinking is not replayed as text, and a
  // finish_reason error fails the stream.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: 'seen' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }),
    )
  }
  res = await call({
    model: 'mistmock/mistral-small-latest',
    max_tokens: 16,
    messages: [
      { role: 'user', content: 'first' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret reasoning' },
          { type: 'text', text: 'visible answer' },
        ],
      },
      { role: 'user', content: 'second' },
    ],
    stream: false,
  })
  assert.equal(res.status, 200)
  const mistHistoryReq = requests.at(-1)!
  const mistHistoryAssistant = mistHistoryReq.body.messages.find((m: any) => m.role === 'assistant')
  assert.equal(mistHistoryAssistant.content, 'visible answer')
  assert.doesNotMatch(JSON.stringify(mistHistoryReq.body.messages), /secret reasoning/)

  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' } }] })}\n\n`)
    res.write(
      `data: ${JSON.stringify({
        choices: [
          { index: 0, delta: {}, finish_reason: 'error', error: { message: 'mistral exploded' } },
        ],
      })}\n\n`,
    )
    res.end()
  }
  res = await call({
    model: 'mistmock/mistral-small-latest',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'fail' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const mistErrorEvents = parseSSE(await res.text())
  const mistError = mistErrorEvents.find((event) => event.type === 'error')
  assert(mistError)
  assert.match(mistError.error.message, /mistral exploded/)
  assert.equal(mistErrorEvents.some((event) => event.type === 'message_stop'), false)
  console.log('PASS mistral drops assistant thinking + finish_reason error')

  // 24h. SSE parser joins multi-line data fields and ignores comment lines.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': keepalive\n\n')
    res.write('data: {"choices":[{"index":0,\ndata: "delta":{"content":"joined"},"finish_reason":"stop"}]}\n\n')
    res.end('data: [DONE]\n\n')
  }
  res = await call({
    model: 'mistmock/mistral-small-latest',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'multiline' }],
    stream: true,
  })
  assert.equal(res.status, 200)
  const multiEvents = parseSSE(await res.text())
  const multiText = multiEvents
    .filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta')
    .map((event) => event.delta.text)
    .join('')
  assert.equal(multiText, 'joined')
  assert.equal(multiEvents.at(-1)?.type, 'message_stop')
  console.log('PASS SSE parser joins multi-line data')

  // 25. Classifier-shaped requests on free OpenCode models must still get the
  // free-model wire-shape adaptations on every translated protocol: the
  // classifier XML path sends NO tools and a system prompt with no <env>
  // block, and the legacy tool_use path forces `classify_result`. The free
  // gateway fingerprints both shapes (429 FreeUsageLimitError) unless the
  // system carries an <env> Working directory block and a lowercase `read`
  // tool with a `path` property is present. Paid/non-free bodies stay
  // byte-identical (section 3).
  const classifierXmlBody = (model: string) => ({
    model,
    stream: false,
    temperature: 0,
    max_tokens: 64,
    stop_sequences: ['</block>'],
    system: 'classifier prompt (no env)',
    messages: [{ role: 'user', content: 'classify this action' }],
  })
  const classifierForcedBody = (model: string) => ({
    ...classifierXmlBody(model),
    tools: [
      {
        name: 'classify_result',
        description: 'Report the classification',
        input_schema: {
          type: 'object',
          properties: {
            shouldBlock: { type: 'boolean' },
            reason: { type: 'string' },
          },
          required: ['shouldBlock'],
        },
      },
    ],
    tool_choice: { type: 'tool', name: 'classify_result' },
  })
  const assertFreeEnv = (label: string, text: unknown) =>
    assert.match(String(text ?? ''), /<env>[\s\S]*Working directory:/, `${label} system must carry <env>`)
  const readParamsPaths = [
    (tool: any) => tool?.function?.parameters?.properties,
    (tool: any) => tool?.parameters?.properties,
    (tool: any) => tool?.parametersJsonSchema?.properties,
  ]
  const assertFreeRead = (label: string, tools: any[] | undefined, nameOf: (tool: any) => string) => {
    assert(Array.isArray(tools) && tools.length > 0, `${label} must carry wire tools`)
    const read = (tools as any[]).find((tool) => nameOf(tool) === 'read')
    assert(read, `${label} must carry a lowercase read tool`)
    assert(
      readParamsPaths.some((pick) => pick(read)?.path),
      `${label} read tool must expose a path property`,
    )
  }

  // 25a. No-tools classifier XML shape: chat completions (deepseek free).
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-classifier',
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash-free',
        choices: [{ index: 0, message: { role: 'assistant', content: '<block>no</block>' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
  }
  res = await call(classifierXmlBody('opencode/deepseek-v4.1-flash-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assert.equal(req.url, '/inference/openai/v1/chat/completions')
    assertFreeEnv('chat no-tools', req.body.messages.find((m: any) => m.role === 'system')?.content)
    assertFreeRead('chat no-tools', req.body.tools, (t) => t.function.name)
    assert.equal(req.body.tool_choice, undefined)
    assert.deepEqual(req.body.stop, ['</block>'])
  }

  // 25a2. Forced-tool_choice classifier shape: chat completions.
  res = await call(classifierForcedBody('opencode/deepseek-v4.1-flash-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assertFreeEnv('chat forced', req.body.messages.find((m: any) => m.role === 'system')?.content)
    assertFreeRead('chat forced', req.body.tools, (t) => t.function.name)
    assert(
      req.body.tools.some((t: any) => t.function.name === 'classify_result'),
      'chat forced must keep classify_result',
    )
    assert.deepEqual(req.body.tool_choice, {
      type: 'function',
      function: { name: 'classify_result' },
    })
  }

  // 25b. No-tools classifier XML shape: OpenAI Responses (crouton free).
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'resp-classifier',
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<block>no</block>' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    )
  }
  res = await call(classifierXmlBody('opencode/crouton-alpha-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assert.equal(req.url, '/inference/openai/v1/responses')
    assertFreeEnv(
      'responses no-tools',
      req.body.input.find((i: any) => i.role === 'developer')?.content,
    )
    assertFreeRead('responses no-tools', req.body.tools, (t) => t.name)
    assert.equal(req.body.tool_choice, undefined)
  }

  // 25b2. Forced-tool_choice classifier shape: Responses. `reasoning.summary`
  // must not weaken or break the forced choice. NOTE: the live free gateway
  // supports only tool_choice "auto" on Responses (named choices 400), so the
  // wire choice is downgraded to "auto" for free models.
  res = await call({
    ...classifierForcedBody('opencode/crouton-alpha-free'),
    output_config: { effort: 'low' },
  })
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assertFreeEnv(
      'responses forced',
      req.body.input.find((i: any) => i.role === 'developer')?.content,
    )
    assertFreeRead('responses forced', req.body.tools, (t) => t.name)
    assert(
      req.body.tools.some((t: any) => t.name === 'classify_result'),
      'responses forced must keep classify_result',
    )
    assert.equal(req.body.tool_choice, 'auto')
    assert.deepEqual(req.body.reasoning, { effort: 'low', summary: 'auto' })
  }

  // Free gemini/interactions/mistral models are configured as zero-cost
  // opencode models (the fixture catalog has no opencode free model on those
  // APIs); `providerID === 'opencode' && free` gates the adaptations.
  writeFileSync(
    join(testConfigDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        opencode: {
          models: {
            'gemini-free-x-free': {
              cost: { input: 0, output: 0 },
              api: 'generate-content',
            },
            'gemini-int-free': {
              cost: { input: 0, output: 0 },
              api: 'interactions',
            },
            'mistral-free-x-free': {
              cost: { input: 0, output: 0 },
              api: 'mistral-chat',
            },
          },
        },
      },
    }),
  )

  // 25c. No-tools classifier XML shape: Gemini generate-content.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        candidates: [
          { content: { role: 'model', parts: [{ text: '<block>no</block>' }] }, finishReason: 'STOP' },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      }),
    )
  }
  res = await call(classifierXmlBody('opencode/gemini-free-x-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    // Free models are forced onto the stream endpoint (the free gateway
    // rejects non-streaming requests); the JSON mock reply is accepted via
    // the handler's non-SSE fallback and collapsed back to a message.
    assert.equal(
      req.url,
      '/inference/google/v1beta/models/gemini-free-x-free:streamGenerateContent?alt=sse',
    )
    assertFreeEnv('gemini no-tools', req.body.systemInstruction?.parts?.[0]?.text)
    assertFreeRead(
      'gemini no-tools',
      req.body.tools?.[0]?.functionDeclarations,
      (t) => t.name,
    )
    assert.equal(req.body.toolConfig, undefined)
  }

  // 25c2. Forced-tool_choice classifier shape: Gemini (ANY + allowed names).
  res = await call(classifierForcedBody('opencode/gemini-free-x-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assertFreeEnv('gemini forced', req.body.systemInstruction?.parts?.[0]?.text)
    const decls = req.body.tools?.[0]?.functionDeclarations
    assertFreeRead('gemini forced', decls, (t) => t.name)
    assert(
      decls.some((t: any) => t.name === 'classify_result'),
      'gemini forced must keep classify_result',
    )
    assert.deepEqual(req.body.toolConfig, {
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['classify_result'] },
    })
  }

  // 25d. No-tools classifier XML shape: Google Interactions (the handler
  // always streams upstream; the bridge collects a non-stream reply).
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        event_type: 'step.start',
        index: 0,
        step: { type: 'model_output', content: [{ type: 'text', text: '<block>no</block>' }] },
      })}\n\n`,
    )
    res.write(
      `data: ${JSON.stringify({
        event_type: 'interaction.completed',
        interaction: { status: 'completed', usage: { total_input_tokens: 1, total_output_tokens: 1 } },
      })}\n\n`,
    )
    res.end()
  }
  res = await call(classifierXmlBody('opencode/gemini-int-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assert.equal(req.url, '/inference/google/v1beta/interactions')
    assertFreeEnv('interactions no-tools', req.body.system_instruction)
    assertFreeRead('interactions no-tools', req.body.tools, (t) => t.name)
    assert.equal(req.body.generation_config?.tool_choice, undefined)
  }

  // 25d2. Forced-tool_choice classifier shape: Interactions (allowed_tools).
  res = await call(classifierForcedBody('opencode/gemini-int-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assertFreeEnv('interactions forced', req.body.system_instruction)
    assertFreeRead('interactions forced', req.body.tools, (t) => t.name)
    assert(
      req.body.tools.some((t: any) => t.name === 'classify_result'),
      'interactions forced must keep classify_result',
    )
    assert.deepEqual(req.body.generation_config?.tool_choice, {
      allowed_tools: { mode: 'any', tools: ['classify_result'] },
    })
  }

  // 25e. No-tools classifier XML shape: Mistral chat.
  respondWith = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'mist-classifier',
        choices: [{ index: 0, message: { role: 'assistant', content: '<block>no</block>' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    )
  }
  res = await call(classifierXmlBody('opencode/mistral-free-x-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assert.equal(req.url, '/inference/openai/v1/chat/completions')
    assertFreeEnv('mistral no-tools', req.body.messages.find((m: any) => m.role === 'system')?.content)
    assertFreeRead('mistral no-tools', req.body.tools, (t) => t.function.name)
    assert.equal(req.body.tool_choice, undefined)
    assert.deepEqual(req.body.stop, ['</block>'])
  }

  // 25e2. Forced-tool_choice classifier shape: Mistral chat.
  res = await call(classifierForcedBody('opencode/mistral-free-x-free'))
  assert.equal(res.status, 200)
  await res.json()
  {
    const req = requests.at(-1)!
    assertFreeEnv('mistral forced', req.body.messages.find((m: any) => m.role === 'system')?.content)
    assertFreeRead('mistral forced', req.body.tools, (t) => t.function.name)
    assert(
      req.body.tools.some((t: any) => t.function.name === 'classify_result'),
      'mistral forced must keep classify_result',
    )
    assert.deepEqual(req.body.tool_choice, {
      type: 'function',
      function: { name: 'classify_result' },
    })
  }
  console.log('PASS classifier-shaped free requests (no-tools + forced) on all translated protocols')

  // 25f. DeepSeek reasoning: classifier calls send thinking disabled AND
  // output_config.effort='low'. Disabled thinking must win — the bridge must
  // not re-enable thinking — while the effort field is still forwarded.
  // (No deepseek free fixture model exists, so exercise the exported helper
  // directly in bridge style.)
  {
    const deepseekResolved: any = { providerID: 'deepseek' }
    const disabledReq: any = {}
    applyOpenAIChatReasoning(
      disabledReq,
      { thinking: { type: 'disabled' }, output_config: { effort: 'low' } },
      deepseekResolved,
    )
    assert.deepEqual(disabledReq.thinking, { type: 'disabled' })
    assert.equal(disabledReq.reasoning_effort, 'low')

    // Effort alone still enables thinking (existing behavior).
    const effortReq: any = {}
    applyOpenAIChatReasoning(effortReq, { output_config: { effort: 'low' } }, deepseekResolved)
    assert.deepEqual(effortReq.thinking, { type: 'enabled' })
    assert.equal(effortReq.reasoning_effort, 'low')

    // Budget-enabled thinking still maps to effort + enabled.
    const budgetReq: any = {}
    applyOpenAIChatReasoning(
      budgetReq,
      { thinking: { type: 'enabled', budget_tokens: 1024 } },
      deepseekResolved,
    )
    assert.deepEqual(budgetReq.thinking, { type: 'enabled' })
    assert.equal(budgetReq.reasoning_effort, 'low')
  }
  console.log('PASS deepseek disabled thinking wins over classifier effort')

  // 26. Free-model wire forcing: the live free gateway rejects non-streaming
  // requests with a FreeUsageLimitError-shaped 429 (verified directly against
  // the gateway: stream:false alone flips 200 -> 429). Free requests must go
  // out streaming and be collapsed back to a plain message for non-streaming
  // callers; VAPECODE_FREE_FORCE_STREAM=0 restores legacy non-stream.
  const savedForceStream = process.env.VAPECODE_FREE_FORCE_STREAM
  try {
    const responsesSse = [
      { type: 'response.created', response: { id: 'resp_fs', model: 'crouton-alpha-free', usage: { input_tokens: 7, output_tokens: 0 } } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fs', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_fs', output_index: 0, content_index: 0, delta: '<block>no</block>' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fs', role: 'assistant', content: [{ type: 'output_text', text: '<block>no</block>' }] } },
      { type: 'response.completed', response: { id: 'resp_fs', status: 'completed', usage: { input_tokens: 7, output_tokens: 3 } } },
    ]
    respondWith = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of responsesSse) res.write(`data: ${JSON.stringify(event)}\n\n`)
      res.end()
    }
    delete process.env.VAPECODE_FREE_FORCE_STREAM
    res = await call({
      ...classifierXmlBody('opencode/crouton-alpha-free'),
      stream: false,
    })
    assert.equal(res.status, 200)
    const collapsed = await res.json()
    assert.equal(collapsed.content[0].text, '<block>no</block>')
    assert.equal(requests.at(-1)!.body.stream, true, 'free wire request must be streaming')

    // Kill-switch restores legacy non-streaming wire behavior.
    process.env.VAPECODE_FREE_FORCE_STREAM = '0'
    respondWith = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'resp_fs_json',
          status: 'completed',
          output: [
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<block>no</block>' }] },
          ],
          usage: { input_tokens: 7, output_tokens: 3 },
        }),
      )
    }
    res = await call({
      ...classifierXmlBody('opencode/crouton-alpha-free'),
      stream: false,
    })
    assert.equal(res.status, 200)
    await res.json()
    assert.equal(
      requests.at(-1)!.body.stream,
      false,
      'kill-switch must restore non-streaming wire',
    )
  } finally {
    if (savedForceStream === undefined) delete process.env.VAPECODE_FREE_FORCE_STREAM
    else process.env.VAPECODE_FREE_FORCE_STREAM = savedForceStream
  }
  console.log('PASS free models force streaming wire (non-stream rejected by gateway), kill-switch restores legacy')
} finally {
  const closed = new Promise<void>(resolve => server.close(() => resolve()))
  server.closeAllConnections?.()
  await closed
  rmSync(testConfigDir, { recursive: true, force: true })
  rmSync(testDataDir, { recursive: true, force: true })
}
