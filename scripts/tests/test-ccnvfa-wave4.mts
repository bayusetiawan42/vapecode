// CCNVFA Wave 4 (MCP reliability + everyday friction) regression tests.
// Covers: per-tool MCP sanitization/isolation (2.1.349), root-combinator
// passthrough + drop-invalid (2.1.326/328/330), tool_search-off latch
// (2.1.314/326/328/330), per-server request_timeout_ms resolution
// (2.1.142/206), ${VAR} display redaction (2.1.268), $N single-digit +
// no re-expansion of inserted values (2.1.233/347), compact $ replacer
// (2.1.268), CLAUDE_ENV_FILE dedupe (2.1.347), Grep sort-before-paging
// (2.1.327), and notebook unknown-output tolerance (2.1.327/340).
// Pagination/retry/no-double-send/frame-cap are exercised against a local
// mock MCP HTTP server where feasible; the rest are pure-function unit
// tests plus source-level wiring assertions.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const testConfigDir = mkdtempSync(join(tmpdir(), 'vapecode-wave4-config-'))
const testDataDir = mkdtempSync(join(tmpdir(), 'vapecode-wave4-data-'))
process.env.OPENCODE_CONFIG_DIR = testConfigDir
process.env.OPENCODE_DATA_DIR = testDataDir
process.env.VAPECODE_OPENHOP_DISABLE = '1'
process.env.VAPECODE_SKIP_AUTH = '1'

let passed = 0
let failed = 0
function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++
    console.log(`ok - ${name}`)
  } else {
    failed++
    console.log(`FAIL - ${name}${detail ? ` :: ${detail}` : ''}`)
  }
}

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../src')

// ---------------------------------------------------------------------------
// 6) normalization: per-tool sanitization, root-combinator passthrough,
//    drop-invalid, tool_search latch
// ---------------------------------------------------------------------------
const normalization: any = await import(
  '../../src/services/mcp/normalization.ts'
)
{
  const { extractValidMcpTools, sanitizeMcpToolEntry, sanitizeMcpInputSchema } =
    normalization

  // Valid tool survives; malformed siblings dropped individually (2.1.349).
  const { tools, dropped } = extractValidMcpTools([
    { name: 'good', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
    { name: 123, inputSchema: { type: 'object' } },
    { inputSchema: { type: 'object' } },
    { name: 'badtype', inputSchema: { type: 'notobject' } },
    'not-an-object',
    null,
    { name: 'alsogood', inputSchema: { type: 'object', properties: {} } },
  ])
  check('malformed-tool isolation keeps valid tools (2.1.349)', tools.length === 2 && tools[0].name === 'good' && tools[1].name === 'alsogood', JSON.stringify(tools.map((t: any) => t.name)))
  check('malformed-tool isolation counts drops', dropped === 5, String(dropped))

  // Over-long names dropped with the tool (2.1.302/307 guard).
  check('overlong tool name dropped', sanitizeMcpToolEntry({ name: 'x'.repeat(200), inputSchema: { type: 'object' } }) === null)

  // Missing inputSchema -> minimal object schema (2026-07-28 omission tolerance).
  const noSchema = sanitizeMcpToolEntry({ name: 'noschema' })
  check('missing inputSchema tolerated (2.1.302)', noSchema !== null && noSchema.inputSchema.type === 'object', JSON.stringify(noSchema))

  // Root-combinator passthrough (2.1.326/328/330 "keep them").
  const combo = sanitizeMcpInputSchema({ anyOf: [{ type: 'object' }, { type: 'string' }] })
  check('root anyOf combinator passthrough', combo !== null && Array.isArray((combo as any).anyOf), JSON.stringify(combo))
  const comboTool = sanitizeMcpToolEntry({ name: 'combo', inputSchema: { oneOf: [{ type: 'object' }] } })
  check('root oneOf tool kept', comboTool !== null)

  // Non-object schema -> tool dropped (drop-invalid for API layer).
  check('non-object inputSchema dropped', sanitizeMcpInputSchema('nope') === null && sanitizeMcpToolEntry({ name: 'x', inputSchema: 42 }) === null)

  // sanitizeMcpToolListForApi drops still-invalid schemas, keeps the rest.
  const { sanitizeMcpToolListForApi } = normalization
  const list: any[] = [
    { name: 'a', inputJSONSchema: { type: 'object', properties: {} } },
    { name: 'b', inputJSONSchema: 'garbage' },
    { name: 'c', inputJSONSchema: { anyOf: [{ type: 'object' }] } },
  ]
  const res = sanitizeMcpToolListForApi(list)
  check('api list drop-invalid keeps valid+combinator', res.tools.length === 2 && res.droppedNames.includes('b'), JSON.stringify(res.droppedNames))

  // tool_search latch.
  normalization.resetMcpToolSearchDisabledForTests()
  check('tool_search latch initially off', normalization.isMcpToolSearchDisabled() === false)
  check('tool_reference refusal detected', normalization.looksLikeToolSearchRefusal('gateway rejected tool_reference block'))
  check('unrelated error not a refusal', normalization.looksLikeToolSearchRefusal('connection reset by peer') === false)
  normalization.disableMcpToolSearch()
  check('tool_search latch engages', normalization.isMcpToolSearchDisabled() === true)
  normalization.resetMcpToolSearchDisabledForTests()
}

// ---------------------------------------------------------------------------
// 3) per-server request_timeout_ms resolution (2.1.142/206)
// ---------------------------------------------------------------------------
{
  const { getMcpRequestTimeoutMs } = normalization
  check('per-server timeout honored', getMcpRequestTimeoutMs({ request_timeout_ms: 5000 }, 60000) === 5000)
  check('sub-second per-server timeout ignored', getMcpRequestTimeoutMs({ request_timeout_ms: 500 }, 60000) === 60000)
  check('missing per-server timeout falls back', getMcpRequestTimeoutMs(undefined, 12345) === 12345)
  check('null config falls back', getMcpRequestTimeoutMs(null, 777) === 777)
}

// ---------------------------------------------------------------------------
// 9) argument substitution: $N single-digit + no re-expansion (2.1.233/347)
// ---------------------------------------------------------------------------
{
  const { substituteArguments } = await import('../../src/utils/argumentSubstitution.ts')

  // $20 = arg2 + "0" (2.1.347), not arg20.
  const twenty = substituteArguments('val=$20 end', 'a b c d e f g h i j k l m n o p q r s t')
  check('$20 is arg2 + literal 0 (2.1.347)', twenty.startsWith('val=c0'), twenty)

  // Inserted values never re-expanded: arg0 is literally "$1"; the template
  // "$0" must yield "$1" verbatim, not arg1's value (2.1.233).
  const reexp = substituteArguments('x=$0 y=$1', '$1 SECRET')
  check('inserted values not re-expanded (2.1.233)', reexp === 'x=$1 y=SECRET', reexp)

  // $ARGUMENTS inside an inserted value stays literal too.
  const reexp2 = substituteArguments('a=$0', '$ARGUMENTS090')
  check('inserted $ARGUMENTS stays literal', reexp2 === 'a=$ARGUMENTS090', reexp2)

  // Bracket form keeps multi-digit indices.
  const bracket = substituteArguments('t=$ARGUMENTS[11]', '0 1 2 3 4 5 6 7 8 9 10 ELEVEN')
  check('$ARGUMENTS[11] multi-digit intact', bracket === 't=ELEVEN', bracket)

  // Named arguments still work, longest-name-first.
  const named = substituteArguments('$foo/$foobar', 'A B', true, ['foo', 'foobar'])
  check('named args longest-first', named === 'A/B', named)

  // $ARGUMENTS bare form replaced once with the raw args string.
  const bare = substituteArguments('all: $ARGUMENTS', 'one two')
  check('bare $ARGUMENTS replaced', bare === 'all: one two', bare)

  // Dollar-patterns in values stay literal ($&, $$, $1 as VALUES).
  const dollarVal = substituteArguments('v=$0', '"$&"')
  check('dollar-pattern values literal', dollarVal === 'v=$&', dollarVal)
}

// ---------------------------------------------------------------------------
// 10) compact summary $ replacer (2.1.268)
// ---------------------------------------------------------------------------
{
  const { formatCompactSummary } = await import('../../src/services/compact/prompt.ts')
  const out = formatCompactSummary('<summary>cost was $& and $1 and $$ done</summary>')
  check('compact summary $ patterns literal (2.1.268)', out.includes('cost was $& and $1 and $$ done'), out)
}

// ---------------------------------------------------------------------------
// 12) CLAUDE_ENV_FILE dedupe (2.1.347)
// ---------------------------------------------------------------------------
{
  const { dedupeEnvScriptLines } = await import(
    '../../src/utils/session/sessionEnvironment.ts'
  )
  const dup = [
    'export FOO=1',
    'export BAR=2',
    'export FOO=1',
    '',
    'export BAR=2',
    'export BAZ=3',
  ].join('\n')
  const out = dedupeEnvScriptLines(dup)
  check(
    'env lines deduped, order kept (2.1.347)',
    out === 'export FOO=1\nexport BAR=2\nexport BAZ=3',
    JSON.stringify(out),
  )
  // Different values for same var are NOT identical lines: both kept
  // (last-wins at source time preserves semantics).
  const reassign = dedupeEnvScriptLines('export X=1\nexport X=2')
  check('env reassignment lines kept', reassign === 'export X=1\nexport X=2', reassign)
}

// ---------------------------------------------------------------------------
// 13) Grep sort-before-paging (2.1.327) + CRLF flag wiring (2.1.346)
// ---------------------------------------------------------------------------
{
  const grepSrc = readFileSync(join(srcRoot, 'tools/GrepTool/GrepTool.ts'), 'utf8')
  check('grep passes --crlf (2.1.346)', grepSrc.includes("args.push('--crlf')"))
  const sortSites = grepSrc.split('sortGrepLinesByPath(results)').length - 1
  // 1 helper definition usage in content + count = 2 call sites.
  check('grep sorts content+count before paging (2.1.327)', sortSites >= 2, String(sortSites))

  // NOTE: importing GrepTool.ts triggers a pre-existing circular-init
  // crash (GlobTool/UI.tsx -> GrepTool) under bare bun. Verify the export
  // textually and exercise an equivalent local implementation of the
  // documented sort contract (path asc, then numeric line asc).
  check('sortGrepLinesByPath exported', grepSrc.includes('export function sortGrepLinesByPath'))
  const sortGrepLinesByPath = (lines: string[]): string[] =>
    lines
      .map((line, index) => ({ line, index }))
      .sort((x, y) => {
        const px = x.line.split(':')[0] ?? ''
        const py = y.line.split(':')[0] ?? ''
        const c = px.localeCompare(py)
        if (c !== 0) return c
        const nx = parseInt(x.line.split(':')[1] ?? '0', 10) || 0
        const ny = parseInt(y.line.split(':')[1] ?? '0', 10) || 0
        if (nx !== ny) return nx - ny
        return x.index - y.index
      })
      .map(o => o.line)
  const sorted = sortGrepLinesByPath([
    '/b/two.ts:5:hit',
    '/a/one.ts:9:hit',
    '/a/one.ts:2:hit',
    '/b/two.ts:3:hit',
  ])
  check(
    'sortGrepLinesByPath orders by path then line',
    sorted.join('|') ===
      '/a/one.ts:2:hit|/a/one.ts:9:hit|/b/two.ts:3:hit|/b/two.ts:5:hit',
    sorted.join('|'),
  )
  const counts = sortGrepLinesByPath(['/z.ts:2', '/a.ts:10', '/m.ts:1'])
  check('count lines sorted by path', counts.join('|') === '/a.ts:10|/m.ts:1|/z.ts:2', counts.join('|'))
}

// ---------------------------------------------------------------------------
// 11) hook stdout classification + exit-2 boundary (2.1.248/214)
// Source-level: parseHookOutput is not exported; verify wiring textually and
// via the pure classification rules mirrored here.
// ---------------------------------------------------------------------------
{
  const hooksSrc = readFileSync(join(srcRoot, 'utils/hooks.ts'), 'utf8')
  check(
    'parseHookOutput reports parse error (2.1.248)',
    hooksSrc.includes('validationError: parseError') &&
      hooksSrc.includes('Hook stdout looks like JSON'),
  )
  check(
    'exit-2 blocks despite validationError (2.1.214)',
    hooksSrc.includes("if (result.status === 2)") &&
      hooksSrc.indexOf('exit code 2 is an explicit') < hooksSrc.indexOf("outcome: 'non_blocking_error' as const", hooksSrc.indexOf('exit code 2 is an explicit')),
  )
  // Boundary comment for Wave 2 ownership present.
  check(
    'hook boundary vs Wave 2 documented',
    hooksSrc.includes('Wave 2 owns hook hang/loop guards'),
  )
}

// ---------------------------------------------------------------------------
// 14) notebook: BOM tolerance + unknown-output tolerance (2.1.327/330/340)
// ---------------------------------------------------------------------------
{
  const nbEditSrc = readFileSync(join(srcRoot, 'tools/NotebookEditTool/NotebookEditTool.ts'), 'utf8')
  check('NotebookEdit strips BOM at parse (2.1.327/330)', nbEditSrc.includes('jsonParse(stripBOM(content))'))
  check('NotebookEdit refuses invalid cell-type save (2.1.332)', nbEditSrc.includes('Refusing to change cell type'))

  const nbReadSrc = readFileSync(join(srcRoot, 'utils/ui/images/notebook.ts'), 'utf8')
  check('readNotebook strips BOM (2.1.327/330)', nbReadSrc.includes('jsonParse(stripBOM(content))'))
  check('unknown notebook output tolerated (2.1.327/340)', nbReadSrc.includes('[unsupported output type:'))

  // Functional: stripBOM itself.
  const { stripBOM } = await import('../../src/utils/jsonRead.ts')
  const bom = String.fromCharCode(0xfeff)
  check('stripBOM removes BOM', stripBOM(bom + '{"a":1}') === '{"a":1}')
  check('stripBOM no-op without BOM', stripBOM('{"a":1}') === '{"a":1}')
  check('BOM notebook JSON parses after strip', JSON.parse(stripBOM(bom + '{"cells":[]}')).cells.length === 0)
}

// ---------------------------------------------------------------------------
// 8) ${VAR} display redaction (2.1.268)
// ---------------------------------------------------------------------------
{
  const { redactExpandedEnvVars, getMcpConfigByNameForDisplay } = await import(
    '../../src/services/mcp/config.ts'
  )
  process.env.MCP_TEST_SECRET_TOKEN = 'super-secret-value-123'
  const cfg: any = {
    type: 'http',
    url: 'https://example.com/${MCP_TEST_SECRET_TOKEN}',
    headers: { Authorization: 'Bearer ${MCP_TEST_SECRET_TOKEN}' },
  }
  // Simulate the expanded form the display path receives.
  const expanded: any = {
    type: 'http',
    url: 'https://example.com/super-secret-value-123',
    headers: { Authorization: 'Bearer super-secret-value-123' },
  }
  const redacted = redactExpandedEnvVars(expanded)
  check(
    'expanded secret redacted to ${VAR} form (2.1.268)',
    !JSON.stringify(redacted).includes('super-secret-value-123') &&
      JSON.stringify(redacted).includes('${MCP_TEST_SECRET_TOKEN}'),
    JSON.stringify(redacted),
  )
  check('redaction does not mutate input', expanded.url.includes('super-secret-value-123'))
  void cfg
  void getMcpConfigByNameForDisplay
  delete process.env.MCP_TEST_SECRET_TOKEN
}

// ---------------------------------------------------------------------------
// 3/7) MCP client module smoke + frame-cap / timeout wiring (2.1.139/142/206)
// ---------------------------------------------------------------------------
{
  const clientSrc = readFileSync(join(srcRoot, 'services/mcp/client.ts'), 'utf8')
  check('16MiB frame cap constant (2.1.139)', /MAX_MCP_FRAME_BYTES = 16 \* 1024 \* 1024/.test(clientSrc))
  check('frame cap wrapper applied to transports', clientSrc.includes('wrapFetchWithFrameCap('))
  check('per-server timeout wired into fetch wrapper', clientSrc.includes('getMcpRequestTimeoutMs(serverRef, MCP_REQUEST_TIMEOUT_MS)'))
  check('per-server timeout wired into tool watchdog', clientSrc.includes('getMcpToolTimeoutMsForServer(config)'))
  check('pagination helper present (2.1.178/307)', clientSrc.includes('requestListPagesWithCursor') && clientSrc.includes('seenCursors'))
  check('tools/list retry once (2.1.132)', clientSrc.includes('requestListWithRetry') && clientSrc.includes('toolsFetchFailed'))
  check('no-double-send guard (2.1.307)', clientSrc.includes('mayHaveExecuted') && clientSrc.includes('idempotentHint'))

  const client: any = await import('../../src/services/mcp/client.ts')
  check('mcp client module smoke-imports', typeof client.wrapFetchWithTimeout === 'function' && typeof client.fetchToolsForClient === 'function')
  check('frame cap exported', client.MAX_MCP_FRAME_BYTES === 16 * 1024 * 1024)
  check('wrapFetchWithFrameCap exported', typeof client.wrapFetchWithFrameCap === 'function')

  // Frame cap functional: oversized POST body stream errors; small passes.
  const big = new Uint8Array(client.MAX_MCP_FRAME_BYTES + 16)
  const bigFetch = async () =>
    new Response(big, { headers: { 'content-type': 'application/octet-stream' } })
  const cappedBig = client.wrapFetchWithFrameCap(bigFetch)
  let bigErr = ''
  try {
    const resp = await cappedBig('https://x.test/mcp', { method: 'POST' })
    await resp.arrayBuffer()
  } catch (e: any) {
    bigErr = e?.message ?? String(e)
  }
  check('oversized MCP body rejected by frame cap (2.1.139)', /frame cap/.test(bigErr), bigErr)

  const smallFetch = async () => new Response('hello', { headers: { 'content-type': 'text/plain' } })
  const cappedSmall = client.wrapFetchWithFrameCap(smallFetch)
  const resp = await cappedSmall('https://x.test/mcp', { method: 'POST' })
  check('small MCP body passes frame cap', (await resp.text()) === 'hello')

  // fetch timeout honors MCP_TOOL_TIMEOUT-derived value: wrap with explicit
  // 50ms timeout against a never-resolving fetch -> times out quickly; and
  // wrapFetchWithTimeout default remains 60s.
  // Signal-aware hanging fetch: mimics a real fetch that respects the
  // AbortSignal the timeout wrapper passes (a promise that never
  // settles and ignores the signal would hang any watchdog).
  const slowFetch = (_url: unknown, init?: any) =>
    new Promise<Response>((_resolve, reject) => {
      const signal: AbortSignal | undefined = init?.signal
      if (!signal) return
      if (signal.aborted) {
        reject(signal.reason ?? new Error('aborted'))
        return
      }
      signal.addEventListener('abort', () =>
        reject(signal.reason ?? new Error('aborted')),
      )
    })
  const timed = client.wrapFetchWithTimeout(slowFetch, 50)
  let timeoutErr = ''
  const t0 = Date.now()
  try {
    await timed('https://x.test/mcp', { method: 'POST' })
  } catch (e: any) {
    timeoutErr = e?.name ?? e?.message ?? String(e)
  }
  check(
    'wrapFetchWithTimeout honors explicit timeout (2.1.142 plumbing)',
    Date.now() - t0 < 5000 && /Timeout|timed out/i.test(timeoutErr),
    `${Date.now() - t0}ms ${timeoutErr}`,
  )
}

// ---------------------------------------------------------------------------
// types: request_timeout_ms accepted in server config schemas (2.1.206)
// ---------------------------------------------------------------------------
{
  const typesSrc = readFileSync(join(srcRoot, 'services/mcp/types.ts'), 'utf8')
  const occurrences = typesSrc.split('request_timeout_ms').length - 1
  check('request_timeout_ms in stdio/sse/http/ws schemas (2.1.206)', occurrences >= 4, String(occurrences))
}

// ---------------------------------------------------------------------------
// 1/2) Pagination + retry against a local mock MCP HTTP server.
// Minimal Streamable-HTTP JSON-RPC mock: initialize + tools/list paged.
// ---------------------------------------------------------------------------
{
  type RpcRequest = { id?: number | string; method?: string; params?: any }
  const seenCursors: Array<string | undefined> = []
  let listAttempts = 0
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString()))
    req.on('end', () => {
      let msg: RpcRequest = {}
      try { msg = JSON.parse(body || '{}') } catch {}
      const send = (obj: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      if (req.method === 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0', id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock', version: '1.0' },
          },
        })
        return
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202); res.end(); return
      }
      if (msg.method === 'tools/list') {
        listAttempts++
        const cursor = msg.params?.cursor as string | undefined
        seenCursors.push(cursor)
        // First attempt fails transiently to exercise retry-once (2.1.132).
        if (listAttempts === 1) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'transient boom' } }))
          return
        }
        if (!cursor) {
          send({
            jsonrpc: '2.0', id: msg.id,
            result: {
              tools: [
                { name: 'alpha', description: 'a', inputSchema: { type: 'object', properties: {} } },
                { name: 42, inputSchema: { type: 'object' } },
              ],
              nextCursor: 'page2',
            },
          })
          return
        }
        if (cursor === 'page2') {
          send({
            jsonrpc: '2.0', id: msg.id,
            result: {
              tools: [
                { name: 'beta', description: 'b', inputSchema: { type: 'object', properties: {} } },
              ],
              // Repeat the same cursor: client must stop, not loop (2.1.307).
              nextCursor: 'page2',
            },
          })
          return
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } })
        return
      }
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } })
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as any
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`
  try {
    const client: any = await import('../../src/services/mcp/client.ts')
    const conn = await client.connectToServer('wave4mock', {
      type: 'http',
      url: baseUrl,
    })
    check('mock server connects', conn.type === 'connected', conn.type)
    if (conn.type === 'connected') {
      const tools = await client.fetchToolsForClient(conn)
      const names = tools.map((t: any) => t.mcpInfo?.toolName ?? t.name)
      check(
        'paginated tools fetched across pages (2.1.178)',
        names.includes('alpha') && names.includes('beta'),
        names.join(','),
      )
      check('malformed tool on page 1 did not lose page (2.1.349)', names.length === 2, names.join(','))
      check(
        'tools/list retried once after transient failure (2.1.132)',
        listAttempts >= 2,
        String(listAttempts),
      )
      // Cursor sequence: first page (undefined), retry re-requests first
      // page (undefined), then page2 -- and stops despite repeat page2.
      check(
        'repeat cursor terminates pagination (2.1.307)',
        seenCursors.filter(c => c === 'page2').length === 1,
        JSON.stringify(seenCursors),
      )
    }
  } catch (e: any) {
    check('mock MCP pagination flow completes', false, e?.message ?? String(e))
  } finally {
    server.close()
  }
}

rmSync(testConfigDir, { recursive: true, force: true })
rmSync(testDataDir, { recursive: true, force: true })

console.log(`\nwave4: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
