// Two-step model picker + connect panel navigation wiring. There is no
// Ink render harness in this repo, so this suite covers the pure logic
// (connect landing step) and asserts the source patterns that wire Esc /
// left-arrow back, the dimmed provider rows, and the connect hand-off.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (relative: string) => readFileSync(join(root, relative), 'utf8')

// @ts-expect-error -- runtime module under src/
const { resolveInitialConnectStep } = await import(
  '../../src/components/connect/ConnectPanel.tsx'
)

const panelSource = read('src/components/connect/ConnectPanel.tsx')
const helpMenuSource = read('src/components/PromptInput/PromptInputHelpMenu.tsx')
const bindingsSource = read('src/keybindings/defaultBindings.ts')
const pickerSource = read('src/components/ModelPicker.tsx')
const modelCommandSource = read('src/commands/model/model.tsx')
const connectCommandSource = read('src/commands/connect/connect.tsx')
const selectSource = read('src/components/CustomSelect/select.tsx')
const optionMapSource = read('src/components/CustomSelect/option-map.ts')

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

check('resolveInitialConnectStep lands each provider state', () => {
  assert.equal(resolveInitialConnectStep('opencode', true), 'manage')
  assert.equal(resolveInitialConnectStep('opencode', false), 'method')
  assert.equal(resolveInitialConnectStep('anthropic', false), 'key')
  assert.equal(resolveInitialConnectStep('anthropic', true), 'manage')
  assert.equal(resolveInitialConnectStep('opencode-go', false), 'key')
})

check('panel Esc dismiss is gated to the root list step', () => {
  assert.match(
    panelSource,
    /useKeybinding\('confirm:no', cancel, \{[\s\S]*?isActive: step === 'list' && !keyOrRenameActive/,
  )
})

check('left arrow goes back in method and manage sub-steps', () => {
  assert.match(panelSource, /key\.leftArrow/)
  assert.match(panelSource, /\{ isActive: step === 'method' \|\| step === 'manage' \}/)
  assert.match(panelSource, /event\.stopImmediatePropagation\(\);\s*goBack\(\);/)
})

check('OAuth back aborts the attempt and returns to method', () => {
  assert.match(panelSource, /key\.escape \|\| key\.leftArrow/)
  assert.match(panelSource, /cancel\(\);\s*onBack\(\);/)
  assert.match(panelSource, /<OAuthStep[\s\S]{0,600}onBack=\{goBack\}/)
  assert.doesNotMatch(panelSource, /onCancel=\{cancel\}\s*\n\s*\/>\s*\)\}/)
})

check('manage and key Esc handlers stop propagation', () => {
  const manageEsc = panelSource.match(
    /if \(key\.escape\) \{[\s\S]*?event\.stopImmediatePropagation\(\);\s*onBack\(\);/,
  )
  assert(manageEsc, 'ManageStep Esc stops propagation before onBack')
  const keyEsc = panelSource.match(
    /if \(key\.escape\) \{\s*event\.stopImmediatePropagation\(\);\s*onBack\(\);/,
  )
  assert(keyEsc, 'KeyPromptStep Esc stops propagation before onBack')
})

check('list step renders inside the Pane and forwards text ownership', () => {
  assert.match(panelSource, /<Pane color="permission">\{content\}<\/Pane>/)
  assert.match(
    panelSource,
    /\{step === 'list' && \([\s\S]*?onTextActiveChange=\{setTextActive\}[\s\S]*?exitPending=\{exitState\.pending\}/,
  )
  assert.doesNotMatch(panelSource, /if \(step === 'list' && !hideBorder\)/)
})

check('panel seeds the deep-linked provider', () => {
  assert.match(panelSource, /providerID: seedProviderID/)
  assert.match(panelSource, /resolveInitialConnectStep\(seedProviderID, row\.status === 'connected'\)/)
})

check('discoverProviders includes config-only providers', () => {
  assert.match(panelSource, /for \(const id of Object\.keys\(config\.providers\)\)/)
})

check('/connect accepts a provider id argument', () => {
  assert.match(connectCommandSource, /PREFERRED_PROVIDER_ORDER\.includes\(providerID\)/)
  assert.match(connectCommandSource, /providerID=\{providerID\}/)
  assert.match(connectCommandSource, /Usage: \/connect \[console\|zen\|go\|<provider>\]/)
})

check('picker is two-step with a connect hand-off', () => {
  assert.match(pickerSource, /onConnectRequest\?: \(providerID: string\) => void/)
  assert.match(pickerSource, /initialProviderID\?: string/)
  assert.match(pickerSource, /getModelProviderOptions/)
  assert.match(pickerSource, /dimmed: !row\.connected/)
  assert.match(
    pickerSource,
    /onConnectRequest\?\.\(providerID\)|if \(onConnectRequest\) \{\s*onConnectRequest\(providerID\)/,
  )
})

check('picker Esc and left arrow return from the model step', () => {
  assert.match(pickerSource, /onCancel=\{goBackToProviders\}/)
  assert.match(pickerSource, /const modelStepWantsBack = onModelStep && !focusedSupportsEffort/)
  assert.match(pickerSource, /key\.leftArrow/)
})

check('model command swaps to ConnectPanel and lands back', () => {
  assert.match(modelCommandSource, /<ConnectPanel[\s\S]*?providerID=\{connectProviderID\}/)
  assert.match(modelCommandSource, /initialProviderID=\{landedProviderID\}/)
  assert.match(modelCommandSource, /onConnectRequest=\{providerID => setConnectProviderID\(providerID\)\}/)
})

check('dimmed options stay navigable in Select', () => {
  assert.match(selectSource, /dimmed\?: boolean/)
  assert.match(optionMapSource, /dimmed: option\.dimmed === true/)
  // The navigation chain still skips only `disabled` rows.
  assert.match(optionMapSource, /if \(!item\.disabled\) \{/)
  assert.match(selectSource, /option_1\.dimmed === true && !isFocused/)
  assert.match(selectSource, /option_3\.dimmed === true && !isFocused_1/)
  assert.match(selectSource, /option_4\.dimmed === true && !isFocused_3/)
})

check('? palette lists redraw and zen-mode shortcuts with live bindings', () => {
  // Bindings exist and are Global (defaultBindings), help menu resolves
  // them via useShortcutDisplay so user rebinding is reflected.
  assert.match(bindingsSource, /'ctrl\+l': 'app:redraw'/)
  assert.match(bindingsSource, /'ctrl\+shift\+z': 'app:toggleZenMode'/)
  assert.match(helpMenuSource, /useShortcutDisplay\("app:redraw", "Global", "ctrl\+l"\)/)
  assert.match(helpMenuSource, /useShortcutDisplay\("app:toggleZenMode", "Global", "ctrl\+shift\+z"\)/)
  assert.match(helpMenuSource, /to redraw screen/)
  assert.match(helpMenuSource, /to toggle zen mode/)
})

await checkChain
console.log(`picker-nav: ${passed} checks passed`)
if (process.exitCode) process.exit(process.exitCode)
