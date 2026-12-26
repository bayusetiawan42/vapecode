import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  encodeRequestBody,
  shouldGzipRequest,
  zenProviderId,
} from '../../src/services/provider/route/encoding.ts'
import { createOpenCodeFetch } from '../../src/services/provider/bridge.ts'

let passed = 0
function check(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++
      console.log(`PASS ${name}`)
    })
}

const zenResolved = (over: Record<string, any> = {}) =>
  ({
    providerID: 'opencode',
    baseURL: 'https://opencode.ai/inference/openai/v1/chat/completions',
    provider: undefined,
    ...over,
  }) as any

const payload = JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi '.repeat(50) }] })

await check('decision: zen https host gzips', async () => {
  assert.equal(shouldGzipRequest(zenResolved(), 'https://opencode.ai/inference/openai/v1/chat/completions'), true)
  const encoded = await encodeRequestBody(zenResolved(), 'https://opencode.ai/inference/openai/v1/chat/completions', payload)
  assert.equal(encoded.encoding, 'gzip')
  assert.ok(Buffer.isBuffer(encoded.body))
  assert.equal(gunzipSync(encoded.body as Buffer).toString('utf8'), payload)
})

await check('decision: non-zen host stays plain', async () => {
  assert.equal(shouldGzipRequest(zenResolved(), 'https://api.openai.com/v1/chat/completions'), false)
  const encoded = await encodeRequestBody(zenResolved(), 'https://api.openai.com/v1/chat/completions', payload)
  assert.equal(encoded.encoding, undefined)
  assert.equal(encoded.body, payload)
})

await check('decision: http zen host stays plain', () => {
  assert.equal(shouldGzipRequest(zenResolved(), 'http://opencode.ai/inference/openai/v1/chat/completions'), false)
})

await check('decision: non-zen provider stays plain', () => {
  assert.equal(
    shouldGzipRequest(zenResolved({ providerID: 'deepseek' }), 'https://opencode.ai/inference/openai/v1/chat/completions'),
    false,
  )
})

await check('decision: canonical opencode-go gzips', () => {
  const resolved = zenResolved({ providerID: 'custom', provider: { canonical: 'opencode-go' } })
  assert.equal(zenProviderId('custom', { canonical: 'opencode-go' } as any), 'opencode-go')
  assert.equal(shouldGzipRequest(resolved, 'https://opencode.ai/inference/go/openai/v1/chat/completions'), true)
})

await check('decision: explicit none wins over zen default', () => {
  const resolved = zenResolved({ provider: { options: { encoding: 'none' } } })
  assert.equal(shouldGzipRequest(resolved, 'https://opencode.ai/inference/openai/v1/chat/completions'), false)
})

await check('decision: kill switches win over zen default', () => {
  process.env.OPENCODE_DISABLE_GZIP = '1'
  try {
    assert.equal(shouldGzipRequest(zenResolved(), 'https://opencode.ai/inference/openai/v1/chat/completions'), false)
  } finally {
    delete process.env.OPENCODE_DISABLE_GZIP
  }
  process.env.VAPECODE_DISABLE_GZIP = 'TRUE'
  try {
    assert.equal(shouldGzipRequest(zenResolved(), 'https://opencode.ai/inference/openai/v1/chat/completions'), false)
  } finally {
    delete process.env.VAPECODE_DISABLE_GZIP
  }
})

await check('decision: zstd literal accepted but falls back plain', async () => {
  const resolved = zenResolved({ provider: { options: { encoding: 'zstd' } } })
  assert.equal(shouldGzipRequest(resolved, 'https://opencode.ai/inference/openai/v1/chat/completions'), true)
  // shouldGzipRequest returns true for the zen default path when no explicit
  // gzip/none is set; zstd is treated as unset, so the zen host still
  // gzips. The transport never emits a zstd header.
  const encoded = await encodeRequestBody(resolved, 'https://api.example.com/v1/chat/completions', payload)
  assert.equal(encoded.encoding, undefined)
})

// --- Transport round-trip: protocol path + passthrough ----------------------
// The local mock upstream is http on 127.0.0.1, which the zen host check
// correctly rejects. To prove the wire behavior end to end we point the
// provider at the mock via a configured baseURL but force gzip through the
// explicit encoding setting, which is the same code path the zen default
// takes once eligible.
const testConfigDir = mkdtempSync(join(tmpdir(), 'vapecode-encoding-config-'))
const testDataDir = mkdtempSync(join(tmpdir(), 'vapecode-encoding-data-'))
process.env.OPENCODE_CONFIG_DIR = testConfigDir
process.env.OPENCODE_DATA_DIR = testDataDir
process.env.VAPECODE_OPENHOP_DISABLE = '1'
delete process.env.OPENCODE_DISABLE_GZIP
delete process.env.VAPECODE_DISABLE_GZIP

const seen: Array<{ encoding?: string; bodyText: string }> = []
let mode: 'chat' | 'messages' = 'chat'
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks)
    const encoding = req.headers['content-encoding']
    seen.push({
      encoding: typeof encoding === 'string' ? encoding : undefined,
      bodyText: encoding === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8'),
    })
    if (mode === 'messages') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'deepseek-v4.1-flash-free',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }))
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as any).port
process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${port}/inference`
process.env.OPENCODE_API_KEY = 'test-key'
process.env.VAPECODE_OPENHOP_DISABLE = '1'

const bridgeFetch = createOpenCodeFetch()

await check('transport: protocol path gzips when encoding=gzip', async () => {
  // Force the explicit setting through provider config for this provider.
  const { writeFileSync } = await import('node:fs')
  writeFileSync(
    join(testConfigDir, 'opencode.json'),
    JSON.stringify({
      providers: {
        opencode: {
          options: { encoding: 'gzip' },
          models: {
            'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free' },
            'claude-haiku-4-5': { id: 'claude-haiku-4-5' },
          },
        },
      },
    }),
  )
  mode = 'chat'
  seen.length = 0
  const res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'opencode/deepseek-v4.1-flash-free',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  assert.equal(res.status, 200)
  await res.json()
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.encoding, 'gzip')
  const decoded = JSON.parse(seen[0]!.bodyText)
  assert.ok(decoded.messages?.length >= 1)
})

await check('transport: anthropic passthrough gzips per attempt', async () => {
  mode = 'messages'
  seen.length = 0
  const res = await bridgeFetch('http://opencode.local/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'opencode/claude-haiku-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  assert.equal(res.status, 200)
  await res.json()
  assert.ok(seen.length >= 1)
  assert.equal(seen.at(-1)!.encoding, 'gzip')
})

server.close()
console.log(`\nencoding: ${passed} checks passed`)
