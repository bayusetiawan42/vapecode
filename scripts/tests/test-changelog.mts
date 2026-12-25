// CHANGELOG.md tests (Anthropic-style markdown migration):
//  - parseChangelog parses the repo CHANGELOG.md (## headings, # title)
//  - legacy plain-text `version <x.y.z> <date>` format still parses
//    (stale on-disk caches after the migration)
//  - extract-release-notes.mjs finds a known version's notes
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// @ts-expect-error -- runtime module under src/
const { parseChangelog, getAllReleaseNotes } = await import(
  '../../src/services/release/releaseNotes.ts'
)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

let passed = 0
let checkChain: Promise<void> = Promise.resolve()
function check(label: string, fn: () => void): void {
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

check('repo CHANGELOG.md parses: ## headings, no notes lost', () => {
  const content = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const parsed = parseChangelog(content)
  const versions = Object.keys(parsed)
  assert.ok(versions.length >= 30, `expected >=30 versions, got ${versions.length}`)
  assert.ok(parsed['0.5.14']?.length >= 1, '0.5.14 section has notes')
  assert.ok(parsed['0.5.13']?.length >= 1, '0.5.13 section has notes')
  assert.ok(parsed['0.5.12']?.length >= 1, '0.5.12 section has notes')
  const all = Object.values(parsed).flat()
  assert.ok(all.length >= 100, `expected >=100 bullets, got ${all.length}`)
  assert.ok(
    all.some(n => n.includes('welcome header')),
    '0.5.13 welcome-header entry present',
  )
  assert.ok(
    !all.some(n => n.startsWith('#')),
    'no heading/comment leaked into notes',
  )
})

check('getAllReleaseNotes sorts oldest first, newest last; ## Unreleased ignored', () => {
  const content = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const all = getAllReleaseNotes(content)
  assert.equal(all[0]![0], '0.1.0')
  // Newest released version in the file (the ## Unreleased section on top
  // is intentionally not a semver and must never surface here). Derive it
  // from the first `## <semver>` heading instead of hardcoding a version
  // that goes stale at every bump.
  const firstHeading = content
    .split(/\r?\n/)
    .map(l => l.trim().match(/^##\s+v?(\d+\.\d+\.\d+)/)?.[1])
    .find(Boolean)
  assert.ok(firstHeading, 'CHANGELOG.md has a ## <semver> heading')
  assert.equal(all[all.length - 1]![0], firstHeading)
  assert.ok(
    !all.some(([v]) => v.toLowerCase() === 'unreleased'),
    'Unreleased section not treated as a version',
  )
})

check('legacy plain-text version headers still parse', () => {
  const legacy = `# old comment\nversion 0.5.12 2026-12-24\n- legacy entry one\n- legacy entry two\n`
  const parsed = parseChangelog(legacy)
  assert.deepEqual(parsed['0.5.12'], ['legacy entry one', 'legacy entry two'])
})

check('new markdown format parses with title + comment block', () => {
  const md = [
    '# Changelog',
    '',
    '<!--',
    'comment block',
    '-->',
    '',
    '## 0.5.13',
    '',
    '- md entry',
    '',
    '## 0.1.0',
    '',
    '- first entry',
    '',
  ].join('\n')
  const parsed = parseChangelog(md)
  assert.deepEqual(parsed['0.5.13'], ['md entry'])
  assert.deepEqual(parsed['0.1.0'], ['first entry'])
  assert.equal(parsed['Changelog'], undefined, 'title not treated as version')
})

check('extract-release-notes.mjs extracts 0.5.13 notes from CHANGELOG.md', () => {
  const out = execFileSync(
    process.execPath,
    [join(root, 'scripts/release/extract-release-notes.mjs')],
    {
      encoding: 'utf8',
      cwd: root,
      env: { ...process.env, VERSION: '0.5.13' },
    },
  )
  assert.ok(out.includes('## Changelog'), 'has heading')
  assert.ok(out.includes('welcome header'), 'has 0.5.13 entry')
  rmSync(join(root, 'release-notes.md'), { force: true })
})

await checkChain
console.log(`\n${passed} checks passed`)
if (process.exitCode) process.exit(1)
