// Image-paste tests (Windows Ctrl+V clipboard image):
//  - empty bracketed paste parses to isPasted with empty input (the signal
//    the terminal sends for image clipboards on every platform)
//  - default bindings: windows binds BOTH ctrl+v and alt+v to
//    chat:imagePaste; other platforms bind ctrl+v; resolveKey matches
//    ctrl+v and alt+v on windows
//  - hasImageInClipboard(): no hard false on win32/linux; false (no throw)
//    on a text-only clipboard
//  - getImageFromClipboard(): null (no throw) when the clipboard has no
//    image; stale temp file is not pasted
//  - getClipboardText(): text round-trip fallback used by the raw-Ctrl+V
//    handler (null for image-only clipboard)
//  - usePasteHandler source: empty-paste path is not macOS-gated
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// @ts-expect-error -- runtime module under src/
const { parseMultipleKeypresses, INITIAL_STATE } = await import('../../src/ink/parse-keypress.ts')
// @ts-expect-error -- runtime module under src/
const { DEFAULT_BINDINGS } = await import('../../src/keybindings/defaultBindings.ts')
// @ts-expect-error -- runtime module under src/
const { parseBindings } = await import('../../src/keybindings/parser.ts')
// @ts-expect-error -- runtime module under src/
const { resolveKey } = await import('../../src/keybindings/resolver.ts')
// @ts-expect-error -- runtime module under src/
const { hasImageInClipboard, getImageFromClipboard, getClipboardText } =
  await import('../../src/utils/ui/images/imagePaste.ts')

let passed = 0
let checkChain: Promise<void> = Promise.resolve()
function check(label: string, fn: () => void | Promise<void>): void {
  // Chain every check onto the previous one so async checks run strictly
  // sequentially in declaration order — invoking an async fn immediately
  // would interleave it at its first await with later checks.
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

function fakeKey(overrides: Record<string, unknown> = {}): any {
  return {
    ctrl: false,
    shift: false,
    meta: false,
    super: false,
    fn: false,
    escape: false,
    return: false,
    enter: false,
    tab: false,
    backspace: false,
    delete: false,
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageUp: false,
    pageDown: false,
    wheelUp: false,
    wheelDown: false,
    ...overrides,
  }
}

// --- Bracketed paste parsing -----------------------------------------------
check('parse: empty bracketed paste (ESC[200~ ESC[201~) -> isPasted, empty input', () => {
  const [keys] = parseMultipleKeypresses(INITIAL_STATE, '\x1b[200~\x1b[201~')
  assert.equal(keys.length, 1)
  assert.equal(keys[0]!.kind, 'key')
  assert.equal((keys[0] as any).isPasted, true)
  assert.equal((keys[0] as any).sequence, '')
})

check('parse: bracketed paste with text -> isPasted with content', () => {
  const [keys] = parseMultipleKeypresses(INITIAL_STATE, '\x1b[200~hello\x1b[201~')
  assert.equal(keys.length, 1)
  assert.equal((keys[0] as any).isPasted, true)
  assert.equal((keys[0] as any).sequence, 'hello')
})

// --- Default bindings -------------------------------------------------------
check('bindings: windows binds ctrl+v AND alt+v to chat:imagePaste', () => {
  const chat = DEFAULT_BINDINGS!.find((b: any) => b.context === 'Chat')
  assert.ok(chat, 'Chat block exists')
  const keysForAction = Object.entries(chat.bindings)
    .filter(([, action]: any) => action === 'chat:imagePaste')
    .map(([key]) => key)
  if (process.platform === 'win32') {
    assert.deepEqual([...keysForAction].sort(), ['alt+v', 'ctrl+v'])
  } else {
    assert.deepEqual(keysForAction, ['ctrl+v'])
  }
})

check('resolve: ctrl+v / alt+v resolve to chat:imagePaste on windows', () => {
  if (process.platform !== 'win32') return
  const bindings = parseBindings(DEFAULT_BINDINGS)
  assert.deepEqual(resolveKey('v', fakeKey({ ctrl: true }), ['Chat'], bindings), {
    type: 'match',
    action: 'chat:imagePaste',
  })
  assert.deepEqual(resolveKey('v', fakeKey({ meta: true }), ['Chat'], bindings), {
    type: 'match',
    action: 'chat:imagePaste',
  })
  // Plain 'v' typing must not trigger image paste.
  assert.deepEqual(resolveKey('v', fakeKey(), ['Chat'], bindings), { type: 'none' })
})

// --- Clipboard probes (live, read-only) -------------------------------------
if (process.platform === 'win32' || process.platform === 'linux') {
  check('clipboard: hasImageInClipboard() resolves boolean, no hard false', async () => {
    const value = await hasImageInClipboard()
    assert.equal(typeof value, 'boolean')
  })

  check('clipboard: getImageFromClipboard() text-only -> null, no throw', async () => {
    const hasImage = await hasImageInClipboard()
    if (hasImage) return // image present: real capture path needs a screenshot; skip
    const image = await getImageFromClipboard()
    assert.equal(image, null)
  })

  check('clipboard: stale temp file is not pasted as image', async () => {
    const hasImage = await hasImageInClipboard()
    if (hasImage) return
    const stalePath = join(
      process.env.TEMP || tmpdir(),
      'claude_cli_latest_screenshot.png',
    )
    writeFileSync(stalePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    try {
      const image = await getImageFromClipboard()
      assert.equal(image, null)
      // Our cleanup must not leave the stale file behind either.
      assert.equal(existsSync(stalePath), false)
    } finally {
      rmSync(stalePath, { force: true })
    }
  })

  check('clipboard: getClipboardText() returns string|null, no throw', async () => {
    const text = await getClipboardText()
    assert.ok(text === null || typeof text === 'string')
  })
}

// --- Source guards -----------------------------------------------------------
check('source: usePasteHandler empty-paste path is not macOS-gated', () => {
  const src = readFileSync(join(import.meta.dir, '../../src/hooks/usePasteHandler.ts'), 'utf8')
  assert.ok(!src.includes('isFromPaste && input.length === 0 && isMacOS'))
  assert.ok(!src.includes('isMacOS && onImagePaste && pastedText.length === 0'))
})

check('source: hasImageInClipboard has no non-darwin hard false', () => {
  const src = readFileSync(join(import.meta.dir, '../../src/utils/ui/images/imagePaste.ts'), 'utf8')
  const fn = src.slice(src.indexOf('export async function hasImageInClipboard'))
  const body = fn.slice(0, fn.indexOf('\n}\n'))
  assert.ok(
    !body.includes("if (process.platform !== 'darwin') {\n    return false\n  }"),
    'win32/linux must probe the clipboard instead of returning false',
  )
})

await checkChain
console.log(`\n${passed} checks passed`)
if (process.exitCode) process.exit(process.exitCode)
