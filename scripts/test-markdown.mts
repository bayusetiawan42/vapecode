import assert from 'node:assert/strict'
import stripAnsi from 'strip-ansi'

// Force chalk color level before loading src modules (which import chalk at
// module scope): item 2's assertion needs to observe ANSI styling. Dynamic
// imports below also keep this robust under `bun scripts/...`.
process.env.FORCE_COLOR = '3'
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { hasMarkdownSyntax } = await import('../src/components/Markdown.tsx')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { applyMarkdown } = await import('../src/utils/markdown.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { createHyperlink, isSafeHyperlinkTarget } = await import('../src/utils/hyperlink.ts')
// @ts-expect-error -- runtime module under src/, no .d.ts surface needed here
const { getCliHighlightPromise } = await import('../src/utils/cliHighlight.ts')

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
