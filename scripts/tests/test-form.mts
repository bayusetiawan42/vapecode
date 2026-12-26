// Form engine tests: validation and coercion semantics mirroring
// OpenCode's util/form.ts (formValidateValue), plus the module surface
// the connect panel will consume. Rendering itself is exercised by the
// connect suite and the e2e harness; there is no Ink render harness in
// this repo, so this file covers the pure logic.
import assert from 'node:assert/strict'

// @ts-expect-error -- runtime module under src/
const { validateFormField, coerceFormValue, askForm } = await import(
  '../../src/components/design-system/Form.tsx'
)
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const formSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../src/components/design-system/Form.tsx'),
  'utf8',
)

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

check('required string rejects empty, optional accepts', () => {
  const required = { key: 'k', label: 'Key', type: 'string' as const, required: true }
  const optional = { key: 'k', label: 'Key', type: 'string' as const }
  assert.match(validateFormField(required, '') ?? '', /required/)
  assert.equal(validateFormField(optional, ''), undefined)
  assert.equal(validateFormField(required, 'sk-ant-123'), undefined)
})

check('number bounds and integer checks', () => {
  const port = { key: 'port', label: 'Port', type: 'integer' as const, minimum: 1, maximum: 65535 }
  assert.equal(validateFormField(port, 8080), undefined)
  assert.match(validateFormField(port, 0) ?? '', /at least 1/)
  assert.match(validateFormField(port, 70000) ?? '', /at most 65535/)
  assert.match(validateFormField(port, 3.5) ?? '', /whole number/)
  const ratio = { key: 'ratio', label: 'Ratio', type: 'number' as const }
  assert.match(validateFormField(ratio, 'abc') ?? '', /must be a number/)
})

check('custom validate runs after built-in checks', () => {
  const field = {
    key: 'email',
    label: 'Email',
    type: 'string' as const,
    validate: (value: unknown) =>
      typeof value === 'string' && value.includes('@') ? undefined : 'Email must contain @.',
  }
  assert.match(validateFormField(field, 'nope') ?? '', /Email must contain @/)
  assert.equal(validateFormField(field, 'a@b.co'), undefined)
})

check('empty optional skips custom validate', () => {
  const field = {
    key: 'note',
    label: 'Note',
    type: 'string' as const,
    validate: () => 'always bad',
  }
  assert.equal(validateFormField(field, ''), undefined)
  assert.match(validateFormField(field, 'x') ?? '', /always bad/)
})

check('multiselect required needs at least one value', () => {
  const field = { key: 'tags', label: 'Tags', type: 'multiselect' as const, required: true }
  assert.match(validateFormField(field, []) ?? '', /required/)
  assert.equal(validateFormField(field, ['a']), undefined)
})

check('askForm settles a replaced request as cancel instead of hanging it', async () => {
  const fields = [{ key: 'a', label: 'A', type: 'string' as const }]
  const first = askForm(fields)
  const second = askForm(fields)
  assert.equal(await first, null, 'the replaced request must resolve null')
  // The second request owns the slot now; cancel it by replacing again so
  // no pending promise leaks past this test.
  const third = askForm(fields)
  assert.equal(await second, null)
  const fourth = askForm(fields)
  assert.equal(await third, null)
  void fourth
})

check('session start index uses seeded answers, field input is keyed per field', () => {
  assert.match(
    formSource,
    /nextActiveIndex\(request\.fields, answers, 0\)/,
    'index must be computed from seeded answers (hidden defaults visible to when gates)',
  )
  assert.match(
    formSource,
    /<FormFieldInput\s+key=\{field\.key\}/,
    'each field input must remount so text state re-seeds per field',
  )
})

check('coerce trims, maps empty to undefined, parses numbers', () => {
  const str = { key: 's', label: 'S', type: 'string' as const }
  const num = { key: 'n', label: 'N', type: 'number' as const }
  const int = { key: 'i', label: 'I', type: 'integer' as const }
  assert.equal(coerceFormValue(str, '  hello  '), 'hello')
  assert.equal(coerceFormValue(str, '   '), undefined)
  assert.equal(coerceFormValue(num, ' 42 '), 42)
  assert.equal(coerceFormValue(int, '7'), 7)
  assert.equal(coerceFormValue(num, 'not-a-number'), 'not-a-number')
})

await checkChain
console.log(`\n${passed} form checks passed`)
if (process.exitCode) process.exit(process.exitCode)
