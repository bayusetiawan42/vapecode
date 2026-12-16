import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-connect-'))
const dataDir = join(tempRoot, 'data')
const configDir = join(tempRoot, 'config')

process.env.OPENCODE_DATA_DIR = dataDir
process.env.OPENCODE_CONFIG_DIR = configDir
delete process.env.OPENCODE_API_KEY
delete process.env.OPENCODE_CONSOLE_URL
delete process.env.XDG_DATA_HOME
delete process.env.XDG_CONFIG_HOME

let pollCount = 0
let refreshCount = 0
let revokeCount = 0
let lastRefreshBody = ''
let lastRevokeBody = ''

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const raw = await readBody(req)
  const contentType = String(req.headers['content-type'] ?? '')
  const url = req.url ?? ''

  if (req.method === 'POST' && url === '/auth/device/code') {
    const body = JSON.parse(raw || '{}')
    assert.equal(body.client_id, 'opencode-cli')
    assert.equal(body.supports_org_scope, true)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        device_code: 'device-123',
        user_code: 'ABCD-1234',
        verification_uri_complete: '/console/device?code=ABCD-1234',
        expires_in: 30,
        interval: 0.01,
      }),
    )
    return
  }

  if (req.method === 'POST' && url === '/auth/device/token') {
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(raw)
      if (params.get('grant_type') === 'refresh_token') {
        refreshCount += 1
        lastRefreshBody = raw
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: `access-refreshed-${refreshCount}`,
            refresh_token: `refresh-rotated-${refreshCount}`,
            expires_in: 3600,
            org_id: 'org-2',
          }),
        )
        return
      }
    }
    const body = JSON.parse(raw || '{}')
    assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code')
    assert.equal(body.device_code, 'device-123')
    pollCount += 1
    if (pollCount === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'authorization_pending' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        access_token: 'access-initial',
        refresh_token: 'refresh-initial',
        expires_in: 3600,
        org_id: 'org-2',
      }),
    )
    return
  }

  if (req.method === 'POST' && url === '/auth/oauth/revoke') {
    revokeCount += 1
    lastRevokeBody = raw
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
    return
  }

  if (req.method === 'GET' && url === '/api/user') {
    assert.equal(req.headers.authorization, 'Bearer access-initial')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'user-1', email: 'dev@example.com' }))
    return
  }

  if (req.method === 'GET' && url === '/api/orgs') {
    assert.equal(req.headers.authorization, 'Bearer access-initial')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify([
        { id: 'org-1', name: 'Alpha' },
        { id: 'org-2', name: 'Beta' },
      ]),
    )
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not_found' }))
})

try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`
  process.env.OPENCODE_CONSOLE_URL = baseUrl

  const connect = await import('../src/services/opencode/connect.ts')
  const auth = await import('../src/services/opencode/auth.ts')
  const modelOptions = await import('../src/utils/model/modelOptions.ts')
  const catalog = await import('../src/services/opencode/catalog.ts')
  const config = await import('../src/services/opencode/config.ts')

  assert.equal(connect.getOpenCodeConnectStatus().connected, false)
  assert.equal(connect.hasOpenCodePaidAccess(), false)

  process.env.OPENCODE_MODEL = 'opencode/claude-haiku-4-5'
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'deepseek-v4.1-flash-free')
  console.log('PASS paid configured default falls back to a free model before /connect')

  const freeCount = Object.values(catalog.OPENCODE_MODELS).filter(model => model.free).length
  const beforeOptions = modelOptions.getModelOptions()
  const beforeOpenCodeOptions = beforeOptions.filter(option =>
    typeof option.value === 'string' && option.value.startsWith('opencode/'),
  )
  assert.equal(beforeOpenCodeOptions.length, freeCount)
  assert(
    beforeOpenCodeOptions.every(option => {
      const modelID = String(option.value).slice('opencode/'.length)
      return catalog.OPENCODE_MODELS[modelID]?.free === true
    }),
  )
  assert.match(beforeOptions[0].label, /free/i)
  console.log('PASS model picker hides paid models until /connect')

  const session = await connect.startOpenCodeDeviceAuth('console')
  assert.equal(session.userCode, 'ABCD-1234')
  assert.equal(session.verificationUrl, `${baseUrl}/console/device?code=ABCD-1234`)
  assert.equal(session.deviceCode, 'device-123')
  assert.equal(session.intervalMs, 10)
  console.log('PASS device authorization request')

  const credential = await connect.pollOpenCodeDeviceAuth(session)
  assert.equal(pollCount, 2)
  assert.equal(credential.access, 'access-initial')
  assert.equal(credential.refresh, 'refresh-initial')
  assert.equal(credential.email, 'dev@example.com')
  assert.equal(credential.orgID, 'org-2')
  assert.equal(credential.orgName, 'Beta')
  assert.equal(credential.target, 'console')
  assert(existsSync(connect.getOpenCodeConnectPath()))
  assert.equal(connect.getOpenCodeConnectStatus().connected, true)
  assert.equal(connect.hasOpenCodePaidAccess(), true)
  assert.equal(config.getDefaultOpenCodeSelection().modelID, 'claude-haiku-4-5')
  console.log('PASS device polling, account lookup, and credential persistence')

  const afterOptions = modelOptions.getModelOptions()
  const paidOption = afterOptions.find(option => {
    if (typeof option.value !== 'string' || !option.value.startsWith('opencode/')) return false
    const modelID = option.value.slice('opencode/'.length)
    return catalog.OPENCODE_MODELS[modelID]?.free === false
  })
  assert(paidOption, 'paid models should appear after /connect')
  console.log('PASS model picker unlocks paid models after /connect')

  connect.writeOpenCodeConnectCredential({
    ...credential,
    access: 'access-expired',
    refresh: 'refresh-initial',
    expires: Date.now() - 1000,
  })
  const resolved = await auth.resolveOpenCodeCredential({ providerID: 'opencode' })
  assert.equal(resolved.source, 'vapecode:connect')
  assert.equal(resolved.token, 'access-refreshed-1')
  assert.equal(refreshCount, 1)
  assert(lastRefreshBody.includes('refresh_token=refresh-initial'))
  assert(lastRefreshBody.includes('client_id=opencode-cli'))
  const refreshed = connect.readOpenCodeConnectCredential()
  assert.equal(refreshed?.access, 'access-refreshed-1')
  assert.equal(refreshed?.refresh, 'refresh-rotated-1')
  assert.equal(refreshed?.orgID, 'org-2')
  assert(refreshed?.expires && refreshed.expires > Date.now())
  console.log('PASS expired /connect credential refreshes automatically')

  connect.writeOpenCodeConnectCredential({
    ...refreshed!,
    expires: Date.now() - 1000,
  })
  const [first, second] = await Promise.all([
    auth.resolveOpenCodeCredential({ providerID: 'opencode' }),
    auth.resolveOpenCodeCredential({ providerID: 'opencode' }),
  ])
  assert.equal(first.token, 'access-refreshed-2')
  assert.equal(second.token, 'access-refreshed-2')
  assert.equal(refreshCount, 2)
  console.log('PASS concurrent refreshes are deduplicated')

  await connect.revokeOpenCodeConnectCredential()
  assert.equal(revokeCount, 1)
  assert(lastRevokeBody.includes('token_type_hint=refresh_token'))
  assert(lastRevokeBody.includes('refresh-rotated-2'))
  assert.equal(existsSync(connect.getOpenCodeConnectPath()), false)
  assert.equal(connect.getOpenCodeConnectStatus().connected, false)
  assert.equal(connect.hasOpenCodePaidAccess(), false)
  console.log('PASS disconnect revokes and clears credentials')
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}
