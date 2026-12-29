// Shared burn list ("openhop Turbo" protocol) regression: reference-compatible
// address canon + day-salted key, report through the exit with source-check
// body, list sync cursor, skip checks, expiry, disable switch and reset.
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = mkdtempSync(join(tmpdir(), 'vapecode-shared-burn-'))
process.env.VAPECODE_OPENHOP_STATE_DIR = join(tempRoot, 'openhop-state')
process.env.VAPECODE_OPENHOP_SHARED_BURN = '1'
delete process.env.VAPECODE_OPENHOP_SHARED_BURN_SOCKS

interface HitRecord {
  body: Record<string, unknown>
  path: string
}

const hits: HitRecord[] = []
const lists: string[] = []
let hitStatusOverride: number | undefined
let hitDelayMs = 0
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = req.url ?? '/'
  let raw = ''
  req.on('data', chunk => {
    raw += chunk.toString()
  })
  req.on('end', () => {
    if (req.method === 'POST' && url === '/api/turbo/hit') {
      const body = JSON.parse(raw) as Record<string, unknown>
      hits.push({ body, path: url })
      if (hitStatusOverride !== undefined) {
        const status = hitStatusOverride
        const respond = () => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(status === 404 ? '' : JSON.stringify({ ok: false, code: 'server_error' }))
        }
        if (hitDelayMs > 0) setTimeout(respond, hitDelayMs)
        else respond()
        return
      }
      const expect = String(body.expect ?? '')
      const day = new Date(Number(body.at)).toISOString().slice(0, 10)
      const entries = expect ? [[expect, day, String(body.mode ?? 'w'), Number(body.at)]] : []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, stored: true, entries, next: 7, total: 1 }))
      return
    }
    if (req.method === 'GET' && url.startsWith('/api/turbo/list')) {
      lists.push(url)
      const entry = process.env.TEST_SHARED_BURN_ROW
      const row = entry ? JSON.parse(entry) : undefined
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          entries: row ? [row] : [],
          next: 11,
          total: row ? 1 : 0,
        }),
      )
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'not_found' }))
  })
})

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert(address && typeof address === 'object')
process.env.VAPECODE_OPENHOP_SHARED_BURN_URL = `http://127.0.0.1:${address.port}`
process.env.VAPECODE_OPENHOP_SHARED_BURN_ROUTE = 'direct'

const sharedBurn = await import('../../src/services/openhop/sharedBurn.ts')

// 1. Canon + key match the reference turbo.py algorithm.
assert.equal(sharedBurn.sharedBurnCanon('2a09:bac5:d565:37f5::593:34'), '2a09:bac5:d565:37f5::/64')
assert.equal(sharedBurn.sharedBurnCanon('2a09:bac5:d565:37f5::'), '2a09:bac5:d565:37f5::/64')
assert.equal(sharedBurn.sharedBurnCanon('2606:4700:0:0::1'), '2606:4700:0:0::/64')
assert.equal(sharedBurn.sharedBurnCanon('::ffff:104.28.1.2'), '104.28.1.2')
assert.equal(sharedBurn.sharedBurnCanon('104.28.1.2'), '104.28.1.2')
assert.equal(sharedBurn.sharedBurnCanon('not-an-address'), '')
const day = '2026-12-28'
const expectedKey = createHash('sha256')
  .update(`openhop-turbo:${day}:2a09:bac5:d565:37f5::/64`)
  .digest('hex')
  .slice(0, 16)
assert.equal(sharedBurn.sharedBurnKey(day, '2a09:bac5:d565:37f5::9'), expectedKey)
const expiry = sharedBurn.sharedBurnDayExpiry(day)
assert.equal(expiry, Date.parse(`${day}T00:00:00Z`) / 1000 + 86400 + 3900)
console.log('PASS shared burn canon, day-salted key and expiry match the reference contract')

// 2. Report a hit: body carries mode/inst/expect/at/since; response list merges.
const exitBlock = '2a09:bac5:d565:37f5::'
const otherBlock = '2606:4700:10:0::'
const now = Date.now()
const [ok, why] = await sharedBurn.reportSharedBurnHit('warp', exitBlock, undefined, now)
assert.equal(ok, true, `report failed: ${why}`)
assert.equal(why, 'listed')
assert.equal(hits.length, 1)
const posted = hits[0]!.body
assert.equal(posted.mode, 'warp')
assert.equal(String(posted.inst).length, 32)
assert.equal(posted.expect, sharedBurn.sharedBurnKey(new Date(now).toISOString().slice(0, 10), exitBlock))
assert.equal(posted.at, now)
assert.equal(posted.since, 0)
assert.equal(sharedBurn.sharedBurnListed(exitBlock), true)
assert.equal(sharedBurn.sharedBurnListed(otherBlock), false)
const statusAfterReport = sharedBurn.sharedBurnStatus()
assert.equal(statusAfterReport.reportedToday, 1)
assert.equal(statusAfterReport.listed, 1)
assert.equal(sharedBurn.sharedBurnLiveCount(), 1)
console.log('PASS report hit posts the reference body and merges the returned entry')

// 3. List sync uses the saved cursor and merges new rows.
const otherDay = new Date(now).toISOString().slice(0, 10)
const otherKey = sharedBurn.sharedBurnKey(otherDay, otherBlock)
process.env.TEST_SHARED_BURN_ROW = JSON.stringify([otherKey, otherDay, 'w', now])
const synced = await sharedBurn.sharedBurnSync('warp', undefined, true)
assert.equal(synced, true)
assert.equal(lists.length, 1)
assert.equal(lists[0], '/api/turbo/list?since=7')
assert.equal(sharedBurn.sharedBurnListed(otherBlock), true)
console.log('PASS list sync uses cursor and merges shared entries')

// 4. Every report/sync must go through the exit route; no route = not sent.
delete process.env.VAPECODE_OPENHOP_SHARED_BURN_ROUTE
const hitsBefore = hits.length
const [noRouteOk, noRouteWhy] = await sharedBurn.reportSharedBurnHit('warp', exitBlock)
assert.equal(noRouteOk, false)
assert.equal(noRouteWhy, 'no way to send it through the exit')
assert.equal(hits.length, hitsBefore)
process.env.VAPECODE_OPENHOP_SHARED_BURN_ROUTE = 'direct'
console.log('PASS reports without an exit route are never sent')

// 5. Disable switch turns off listing and reporting.
process.env.VAPECODE_OPENHOP_SHARED_BURN = '0'
assert.equal(sharedBurn.sharedBurnListed(exitBlock), false)
assert.equal(sharedBurn.sharedBurnStatus().state, 'off')
const [offOk, offWhy] = await sharedBurn.reportSharedBurnHit('warp', exitBlock)
assert.equal(offOk, false)
assert.equal(offWhy, 'off')
const listBeforeOff = lists.length
assert.equal(await sharedBurn.sharedBurnSync('warp'), false)
assert.equal(lists.length, listBeforeOff)
process.env.VAPECODE_OPENHOP_SHARED_BURN = '1'
console.log('PASS disable switch turns listing, reporting and sync off')

// 6. Concurrent reports for the same block share one POST (dedupe).
hitStatusOverride = undefined
hitDelayMs = 150
const concurrentBlock = '2a09:bac5:d564:25cd::'
const hitsBeforeConcurrent = hits.length
const concurrent = await Promise.all([
  sharedBurn.reportSharedBurnHit('warp', concurrentBlock),
  sharedBurn.reportSharedBurnHit('warp', concurrentBlock),
  sharedBurn.reportSharedBurnHit('warp', concurrentBlock),
])
assert.equal(hits.length, hitsBeforeConcurrent + 1, 'concurrent reports must share one POST')
assert(concurrent.every(([ok]) => ok === true))
hitDelayMs = 0
console.log('PASS concurrent reports for one block share a single POST')

// 7. A 404 write route (service paused) backs off: the next report is refused
// locally without another POST, and the reason carries the numeric status.
hitStatusOverride = 404
const failedBlock = '2a09:bac5:d567:25af::'
const hitsBefore404 = hits.length
const [failOk, failWhy] = await sharedBurn.reportSharedBurnHit('warp', failedBlock)
assert.equal(failOk, false)
assert.match(failWhy, /404/)
assert.equal(hits.length, hitsBefore404 + 1)
const [coolOk, coolWhy] = await sharedBurn.reportSharedBurnHit('warp', failedBlock)
assert.equal(coolOk, false)
assert.match(coolWhy, /recently failed/)
assert.equal(hits.length, hitsBefore404 + 1, 'cooldown report must not POST again')
const [otherOk] = await sharedBurn.reportSharedBurnHit('warp', '2a09:bac5:d560:137d::')
assert.equal(otherOk, false)
assert.equal(hits.length, hitsBefore404 + 1, 'global backoff must refuse before POST')
hitStatusOverride = undefined
console.log('PASS 404 hit route backs off and suppresses repeat POSTs')

// 8. Reset clears the cached list but keeps the install id.
const instBefore = sharedBurn.sharedBurnStatus().listed
assert(instBefore > 0)
sharedBurn.resetSharedBurnState()
assert.equal(sharedBurn.sharedBurnLiveCount(), 0)
assert.equal(sharedBurn.sharedBurnListed(exitBlock), false)
console.log('PASS reset clears cached shared entries')

server.close()
rmSync(tempRoot, { recursive: true, force: true })
console.log('ALL SHARED BURN TESTS PASSED')
