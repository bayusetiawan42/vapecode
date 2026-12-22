import assert from 'node:assert/strict'
import { marked } from 'marked'
import stripAnsi from 'strip-ansi'

// Force chalk color level before loading src modules (which import chalk at
// module scope): item 2's assertion needs to observe ANSI styling. Dynamic
// imports below also keep this robust under `bun scripts/...`.
process.env.FORCE_COLOR = '3'
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { hasMarkdownSyntax } = await import('../../src/components/Markdown.tsx')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { applyMarkdown } = await import('../../src/utils/ui/markdown.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { createHyperlink, isSafeHyperlinkTarget } = await import('../../src/utils/ui/hyperlink.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { getCliHighlightPromise } = await import('../../src/utils/ui/cliHighlight.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { shouldUseVerticalFormat } = await import('../../src/components/MarkdownTable.tsx')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { supportsHyperlinks } = await import('../../src/ink/supports-hyperlinks.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { isScreenReaderEnabled } = await import('../../src/utils/ui/screenReader.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { formatScreenReaderTable } = await import('../../src/utils/ui/markdown.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { SettingsSchema } = await import('../../src/utils/settings/types.ts')

let passed = 0
function check(label: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`ok - ${label}`)
  } catch (err) {
    console.error(`FAIL - ${label}`)
    console.error(err)
    process.exitCode = 1
  }
}

const plain = (md: string, theme = 'dark' as const): string =>
  stripAnsi(applyMarkdown(md, theme))

// --- Item 1: markdown gate ---------------------------------------------
check('gate: markdown after long plain preamble is detected', () => {
  const long = 'plain prose '.repeat(80) // > 500 chars, no markdown
  assert.ok(long.length > 500)
  assert.equal(hasMarkdownSyntax(long), false)
  assert.equal(hasMarkdownSyntax(long + '\n\n```ts\nconst x = 1\n```'), true)
  assert.equal(hasMarkdownSyntax(long + '\n- a bullet'), true)
  assert.equal(hasMarkdownSyntax(long + '\n+ a plus bullet'), true)
  assert.equal(hasMarkdownSyntax(long + '\n1) paren item'), true)
  assert.equal(hasMarkdownSyntax(long + '\nHeading\n==='), true)
  assert.equal(hasMarkdownSyntax('short plain sentence, no markdown here.'), false)
})

// --- Item 2: language-less code blocks ---------------------------------
check('language-less code block is colored like inline code', () => {
  const rendered = applyMarkdown('```\nls -la\n```', 'dark')
  // permission color present (inline-code color), not plain plaintext
  assert.ok(rendered.includes('ls -la'))
  assert.ok(/\x1b\[/.test(rendered), 'expected ANSI styling on language-less block')
  const withLang = applyMarkdown('```ts\nconst x: number = 1\n```', 'dark')
  assert.ok(withLang.includes('const'))
})

check('language-less code block renders even without highlighter', () => {
  const out = plain('```\nplain command\n```')
  assert.ok(out.includes('plain command'))
})

// --- Item 3: GFM task lists ---------------------------------------------
check('task list checkboxes render as ☐/☑', () => {
  const out = plain('- [ ] todo item\n- [x] done item\n- [X] upper done\n- normal item\n')
  assert.ok(out.includes('☐ todo item'), out)
  assert.ok(out.includes('☑ done item'), out)
  assert.ok(out.includes('☑ upper done'), out)
  assert.ok(out.includes('- normal item'), out)
  assert.ok(!out.includes('[ ]'), 'raw checkbox syntax must not leak')
  assert.ok(!out.includes('[x]'), 'raw checkbox syntax must not leak')
})

check('loose lists (blank-line separated) keep markers and checkboxes', () => {
  const out = plain(
    '- **Honeycrisp** — crisp apple text\n\n' +
      '- **Cosmic Crisp** — second item\n\n' +
      '1. **Granny Smith** — tart\n\n' +
      '2. **Pink Lady** — aromatic\n\n' +
      '- [ ] **Envy** — pending task\n\n' +
      '- [x] **Jazz** — done task\n\n' +
      '- outer\n\n  - **Early Fuji** — nested\n',
  )
  assert.ok(out.includes('- Honeycrisp'), out)
  assert.ok(out.includes('- Cosmic Crisp'), out)
  assert.ok(out.includes('1. Granny Smith'), out)
  assert.ok(out.includes('2. Pink Lady'), out)
  assert.ok(out.includes('☐ Envy'), out)
  assert.ok(out.includes('☑ Jazz'), out)
  assert.ok(/^\s+- Early Fuji/m.test(out), out)
})

check('terminal-width pre-wrap aligns continuation under item text', () => {
  const md =
    '- **Honeycrisp** — exceptionally crisp and juicy, with a balanced sweet-tart flavor and a firm bite.\n\n' +
    '1. **Granny Smith** — a classic tart apple with bright green skin and very firm flesh for baking.\n'
  const out = stripAnsi(applyMarkdown(md, 'dark', null, 40))
  const lines = out.split('\n')
  const honeyCont = lines.find(l => l.includes('juicy'))!
  assert.ok(honeyCont.startsWith('  '), `expected 2-space hanging indent, got ${JSON.stringify(honeyCont)}`)
  assert.ok(!honeyCont.startsWith('   '), honeyCont)
  const grannyCont = lines.find(l => l.includes('bright green'))!
  assert.ok(grannyCont.startsWith('   '), `expected 3-space indent after "1. ", got ${JSON.stringify(grannyCont)}`)
  // no line exceeds the wrap width (+ marker/indent already accounted)
  for (const l of lines) assert.ok(l.length <= 40, `line too wide (${l.length}): ${l}`)
})

check('task item starting with heading/quote/list still gets checkbox (2.1.334)', () => {
  const out = plain('- [ ] # Heading first\n- [x] > quoted first\n- [ ] - nested first\n')
  assert.ok(out.includes('☐ # Heading first') || out.includes('☐'), out)
  assert.ok(out.includes('☑'), out)
})

// --- Item 7: hanging indent ---------------------------------------------
check('wrapped list item continuation aligns under item text', () => {
  const out = plain('- first line here\n  continuation line here\n')
  const lines = out.split('\n').filter(Boolean)
  const first = lines.find(l => l.includes('first line'))!
  const cont = lines.find(l => l.includes('continuation line'))!
  assert.ok(first)
  assert.ok(cont)
  // continuation starts at the same column as the item text (after "- ")
  assert.equal(cont.indexOf('continuation'), first.indexOf('first'), out)
})

check('nested list hanging indent aligns under nested text', () => {
  const out = plain('- outer\n  - nested first\n    nested continuation\n')
  const lines = out.split('\n').filter(Boolean)
  const nested = lines.find(l => l.includes('nested first'))!
  const cont = lines.find(l => l.includes('nested continuation'))!
  assert.ok(nested && cont, out)
  assert.equal(cont.indexOf('nested continuation'), nested.indexOf('nested first'), out)
})

check('ordered list wrapped item keeps number alignment', () => {
  const out = plain('1. first line\n   continuation here\n2. second\n')
  assert.ok(out.includes('1. first line'), out)
  assert.ok(out.includes('2. second'), out)
  const cont = out.split('\n').find(l => l.includes('continuation here'))!
  assert.ok(cont.startsWith('   '), out)
})

// --- Item 8: &nbsp; ------------------------------------------------------
check('&nbsp; renders as space, not literal entity', () => {
  const out = plain('alpha&nbsp;&nbsp;beta and &#160;gamma')
  assert.ok(!out.includes('&nbsp;'), out)
  assert.ok(out.includes('alpha  beta'), out)
  assert.ok(out.includes('gamma'), out)
})

check('&nbsp; inside code block stays literal', () => {
  const out = plain('```html\n<div>&nbsp;</div>\n```')
  assert.ok(out.includes('&nbsp;'), out)
})

// --- Item 5: link label fallback ----------------------------------------
check('non-OSC8 fallback shows label (url)', () => {
  assert.equal(
    createHyperlink('https://example.com/page', 'the docs', { supportsHyperlinks: false }),
    'the docs (https://example.com/page)',
  )
  assert.equal(
    createHyperlink('https://example.com/page', undefined, { supportsHyperlinks: false }),
    'https://example.com/page',
  )
  assert.equal(
    createHyperlink('https://example.com/page', 'https://example.com/page', {
      supportsHyperlinks: false,
    }),
    'https://example.com/page',
  )
})

check('OSC8 terminals still get clickable links', () => {
  const out = createHyperlink('https://example.com', 'label', { supportsHyperlinks: true })
  assert.ok(out.startsWith('\x1b]8;;https://example.com\x07'), out)
  assert.ok(out.includes('label'))
})

// --- Item 6: unsafe link targets ----------------------------------------
check('unsafe targets are not linkified', () => {
  assert.equal(isSafeHyperlinkTarget('https://example.com'), true)
  assert.equal(isSafeHyperlinkTarget('//evil.example/path'), false)
  assert.equal(isSafeHyperlinkTarget('\\\\evil\\share'), false)
  assert.equal(isSafeHyperlinkTarget('https://exa\x07mple.com'), false)
  assert.equal(isSafeHyperlinkTarget('​https://example.com'), false)
  assert.equal(isSafeHyperlinkTarget('\u202ehttps://example.com'), false)
  const rendered = createHyperlink('//evil.example/path', 'click me', {
    supportsHyperlinks: true,
  })
  assert.ok(!rendered.includes('\x1b]8'), rendered)
  assert.equal(rendered, 'click me')
})

// --- Item 4: table cap (plain-text path) ---------------------------------
check('table over 200 rows is capped with a notice (applyMarkdown path)', () => {
  const rows = Array.from({ length: 250 }, (_, i) => `| r${i} | v${i} |`).join('\n')
  const md = `| A | B |\n|---|---|\n${rows}\n`
  const out = plain(md)
  assert.ok(out.includes('… 50 more rows'), out.slice(0, 400))
  assert.ok(out.includes('r0'))
  assert.ok(out.includes('r199'))
  assert.ok(!out.includes('r200 |'))
})

check('table at exactly 200 rows is not capped', () => {
  const rows = Array.from({ length: 200 }, (_, i) => `| r${i} | v${i} |`).join('\n')
  const out = plain(`| A | B |\n|---|---|\n${rows}\n`)
  assert.ok(!out.includes('more rows'))
  assert.ok(out.includes('r199'))
})

// --- Item 10: user prompts route through markdown -----------------------
// Component wiring (HighlightedThinkingText → Markdown when
// hasMarkdownSyntax) is verified by module load + e2e boot; the routing
// predicate itself is covered by the item-1 gate checks above.
check('user prompt markdown triggers are detected by the gate', () => {
  assert.equal(hasMarkdownSyntax('run this:\n\n```sh\nls\n```'), true)
  assert.equal(hasMarkdownSyntax('explain `foo()` please'), true)
  assert.equal(hasMarkdownSyntax('- first\n- second'), true)
  assert.equal(hasMarkdownSyntax('just a plain question?'), false)
})

// --- Item 11: theme-adapted link color ----------------------------------
check('link color adapts to theme (bright blue dark, blue light)', () => {
  const dark = createHyperlink('https://example.com', 'x', {
    supportsHyperlinks: true,
    theme: 'dark',
  })
  assert.ok(dark.includes('\x1b[94m'), `dark theme should use bright blue, got ${JSON.stringify(dark)}`)
  const light = createHyperlink('https://example.com', 'x', {
    supportsHyperlinks: true,
    theme: 'light',
  })
  assert.ok(light.includes('\x1b[34m'), `light theme should use blue, got ${JSON.stringify(light)}`)
  const noTheme = createHyperlink('https://example.com', 'x', { supportsHyperlinks: true })
  assert.ok(noTheme.includes('\x1b[34m'), 'default stays basic blue')
})

// --- Item 12: FORCE_HYPERLINK -------------------------------------------
check('FORCE_HYPERLINK forces on/off over detection', () => {
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: 'false' } }), false)
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: 'no' } }), false)
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: 'off' } }), false)
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: '0' } }), false)
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: '1' } }), true)
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: 'true' } }), true)
  assert.equal(supportsHyperlinks({ env: { FORCE_HYPERLINK: 'yes' } }), true)
})

// --- Item 13: streaming table format stability ---------------------------
check('vertical table format holds grid while streaming', () => {
  assert.equal(shouldUseVerticalFormat(5, true), false)
  assert.equal(shouldUseVerticalFormat(5, false), true)
  assert.equal(shouldUseVerticalFormat(5, undefined), true)
  assert.equal(shouldUseVerticalFormat(4, false), false)
  assert.equal(shouldUseVerticalFormat(1, true), false)
})

// --- Item 14: maxProseWidth setting --------------------------------------
check('settings schema accepts maxProseWidth and axScreenReader', () => {
  const parsed = SettingsSchema().parse({ maxProseWidth: 100, axScreenReader: true })
  assert.equal(parsed.maxProseWidth, 100)
  assert.equal(parsed.axScreenReader, true)
  const bad = SettingsSchema().safeParse({ maxProseWidth: -5 })
  assert.equal(bad.success, false)
  const badType = SettingsSchema().safeParse({ maxProseWidth: 'wide' })
  assert.equal(badType.success, false)
})

// --- Item 15: screen-reader mode -----------------------------------------
check('screen-reader activation: setting, env, argv', () => {
  assert.equal(isScreenReaderEnabled({ axScreenReader: true }), true)
  assert.equal(isScreenReaderEnabled({ axScreenReader: false }), false)
  assert.equal(isScreenReaderEnabled(undefined), false)
  const prevEnv = process.env.CLAUDE_AX_SCREEN_READER
  const prevArgv = [...process.argv]
  try {
    process.env.CLAUDE_AX_SCREEN_READER = '1'
    assert.equal(isScreenReaderEnabled(undefined), true)
    delete process.env.CLAUDE_AX_SCREEN_READER
    process.argv.push('--ax-screen-reader')
    assert.equal(isScreenReaderEnabled(undefined), true)
  } finally {
    if (prevEnv === undefined) delete process.env.CLAUDE_AX_SCREEN_READER
    else process.env.CLAUDE_AX_SCREEN_READER = prevEnv
    process.argv.splice(0, process.argv.length, ...prevArgv)
  }
})

check('screen-reader table reads as "Header: value." lines, no borders', () => {
  const tok = marked
    .lexer('| Name | Age |\n|---|---|\n| Ada | 36 |\n| Bob | 41 |\n')
    .find(t => t.type === 'table')!
  const out = formatScreenReaderTable(tok as never, 'dark')
  assert.ok(out.includes('Name: Ada. Age: 36.'), out)
  assert.ok(out.includes('Name: Bob. Age: 41.'), out)
  assert.ok(!out.includes('│'), out)
  assert.ok(!out.includes('─'), out)
  assert.ok(!/\x1b\[/.test(out), 'no ANSI in screen-reader output')
})

// --- Item 9: highlight freeze guard -------------------------------------
await checkAsync()
async function checkAsync(): Promise<void> {
  const highlight = await getCliHighlightPromise()
  assert.ok(highlight, 'cli-highlight should load')
  // A >4000-char single line in a typed-language block must fall back to
  // plaintext quickly instead of running the superlinear highlighter path.
  const longLine = 'const ' + 'a'.repeat(20_000) + ' = 1;'
  const t0 = performance.now()
  const out = applyMarkdown('```typescript\n' + longLine + '\n```', 'dark', highlight)
  const elapsed = performance.now() - t0
  assert.ok(out.includes('aaaa'))
  assert.ok(elapsed < 5000, `highlight took ${Math.round(elapsed)}ms — guard not applied?`)

  // Normal code still highlights.
  const normal = applyMarkdown('```typescript\nconst x: number = 1\n```', 'dark', highlight)
  assert.ok(normal.includes('const'))
  console.log(`ok - freeze guard (${Math.round(elapsed)}ms for 20k-char line)`)
  passed++
  console.log(`\n${passed} checks passed`)
}
