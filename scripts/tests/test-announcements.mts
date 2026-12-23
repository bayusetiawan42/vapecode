// Global announcement system tests:
//  - parseAnnouncements: blocks, directives, comments, malformed input
//  - selectAnnouncements: date window, min/max version (incl. 0.5.x),
//    priority order, seen counts, @once
//  - styled-line parsing in the fetches file format
//  - live fetches/announce.fetches parses and its example block is future-gated
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// @ts-expect-error -- runtime module under src/
const { parseAnnouncements, selectAnnouncements } = await import(
  '../../src/services/release/announcements.ts'
)

let passed = 0
let checkChain: Promise<void> = Promise.resolve()
function check(label: string, fn: () => void | Promise<void>): void {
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

const SAMPLE = `# comment
@announce welcome-0.5.5
  @from 2026-12-22
  @min-version 0.5.5
  @priority 10
  @color claude
  @max-shows 5
  title: Vapecode [dim]announcement[/]
  Fixed Ctrl+V image paste. Run [success]vapecode update[/] now.

@announce old-news
  @until 2026-01-01
  Old body line.

body without header is ignored
`

check('parse: two blocks, directives applied, headerless lines ignored', () => {
  const all = parseAnnouncements(SAMPLE)
  assert.equal(all.length, 2)
  const a = all[0]!
  assert.equal(a.id, 'welcome-0.5.5')
  assert.equal(a.from, '2026-12-22')
  assert.equal(a.minVersion, '0.5.5')
  assert.equal(a.priority, 10)
  assert.equal(a.color, 'claude')
  assert.equal(a.maxShows, 5)
  assert.equal(a.once, false)
  assert.equal(a.title, 'Vapecode [dim]announcement[/]')
  assert.deepEqual(a.body, [
    'Fixed Ctrl+V image paste. Run [success]vapecode update[/] now.',
  ])
  assert.equal(all[1]!.id, 'old-news')
  assert.equal(all[1]!.until, '2026-01-01')
})

check('parse: empty and garbage input -> []', () => {
  assert.deepEqual(parseAnnouncements(''), [])
  assert.deepEqual(parseAnnouncements('no announcements here\njust text'), [])
})

check('parse: @max-version 0.5.x expands to a < 0.6.0 bound', () => {
  const all = parseAnnouncements(
    '@announce x\n  @max-version 0.5.x\n  body\n',
  )
  assert.equal(all[0]!.maxVersion, '0.6.0-0')
})

check('select: date window gates by today', () => {
  const all = parseAnnouncements(SAMPLE)
  const onDay = selectAnnouncements(all, { version: '0.5.5', today: '2026-12-22', seen: {} })
  assert.deepEqual(onDay.map(a => a.id), ['welcome-0.5.5'])
  const before = selectAnnouncements(all, { version: '0.5.5', today: '2026-12-21', seen: {} })
  assert.deepEqual(before.map(a => a.id), [])
  const afterOld = selectAnnouncements(all, { version: '0.5.5', today: '2026-06-01', seen: {} })
  assert.deepEqual(afterOld.map(a => a.id), [])
})

check('select: min-version gates older clients', () => {
  const all = parseAnnouncements(SAMPLE)
  const old = selectAnnouncements(all, { version: '0.5.4', today: '2026-12-22', seen: {} })
  assert.deepEqual(old.map(a => a.id), [])
})

check('select: priority order and max-shows/once seen gating', () => {
  const all = parseAnnouncements(
    [
      '@announce low\n  @priority 1\n  Low body.\n',
      '@announce high\n  @priority 9\n  @max-shows 2\n  High body.\n',
      '@announce once-only\n  @once\n  @priority 5\n  Once body.\n',
      '',
    ].join('\n'),
  )
  const fresh = selectAnnouncements(all, { version: '0.5.5', today: '2026-12-22', seen: {} })
  assert.deepEqual(fresh.map(a => a.id), ['high', 'once-only', 'low'])
  const seen = {
    high: { count: 2 },
    'once-only': { count: 1 },
    low: { count: 0 },
  }
  const after = selectAnnouncements(all, { version: '0.5.5', today: '2026-12-22', seen })
  assert.deepEqual(after.map(a => a.id), ['low'])
})

check('styled: title tags parse, nesting stacks, unknown tags stay literal', async () => {
  const { parseStyledLine } = await import(
    '../../src/components/LogoV2/Announcements.tsx'
  )
  assert.deepEqual(parseStyledLine('Vapecode [dim]announcement[/]'), [
    { text: 'Vapecode ' },
    { dim: true, text: 'announcement' },
  ])
  assert.deepEqual(parseStyledLine('Run [success]vapecode update[/] now'), [
    { text: 'Run ' },
    { color: 'success', text: 'vapecode update' },
    { text: ' now' },
  ])
  // Unknown [word] is literal text, and the following [/] must not eat a
  // segment boundary mid-text.
  assert.deepEqual(parseStyledLine('keep [unknown]tag[/] literal'), [
    { text: 'keep [unknown]tag' },
    { text: ' literal' },
  ])
  // Nested: [dim] inside [bold] keeps bold; [/] pops back one level.
  assert.deepEqual(parseStyledLine('[bold]a [dim]b[/] c[/] d'), [
    { bold: true, text: 'a ' },
    { bold: true, dim: true, text: 'b' },
    { bold: true, text: ' c' },
    { text: ' d' },
  ])
  assert.deepEqual(parseStyledLine('plain text'), [{ text: 'plain text' }])
})

check('repo file: fetches/announce.fetches parses; example stays future-gated', () => {
  const content = readFileSync(join(import.meta.dir, '../../fetches/announce.fetches'), 'utf8')
  const all = parseAnnouncements(content)
  assert.ok(all.length >= 2, `expected >=2 announcements, got ${all.length}`)
  assert.ok(all.some(a => a.id === 'welcome-0.5.7'))
  const example = all.find(a => a.id === 'maintenance-window')
  assert.ok(example, 'example block present')
  assert.equal(example.from, '2099-01-01')
  const shown = selectAnnouncements(all, { version: '0.5.5', today: '2026-12-22', seen: {} })
  assert.ok(!shown.some(a => a.id === 'maintenance-window'))
})

check('hide: announcements hide once a human turn exists', async () => {
  // Predicate shared with the Messages header gate.
  const { hasHumanMessage } = await import(
    '../../src/utils/messages/messagePredicates.ts'
  )
  const userText = (text: string) => ({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  })
  assert.equal(hasHumanMessage([]), false)
  assert.equal(hasHumanMessage([userText('hello')]), true)
  assert.equal(
    hasHumanMessage([
      { type: 'assistant', message: { role: 'assistant', content: [] } },
    ]),
    false,
  )
  assert.equal(hasHumanMessage([{ ...userText('tick'), isMeta: true }]), false)
  assert.equal(hasHumanMessage([{ ...userText(''), toolUseResult: {} }]), false)
})

await checkChain
console.log(`\n${passed} checks passed`)
if (process.exitCode) process.exit(process.exitCode)
