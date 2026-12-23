// Auto-mode classifier denied-reason prompt tests:
//  - shouldPromptOnClassifierDeny: interactive prompts, headless/dontAsk/
//    denyInsteadOfPrompting/env-opt-out don't
//  - buildYoloRejectionMessage / buildClassifierUnavailableMessage still
//    carry the classifier reason (headless deny path)
//  - source guards: blocked and unavailable-fail-closed interactive paths
//    return an 'ask' decision carrying the reason; headless deny retained
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// @ts-expect-error -- runtime module under src/
const { shouldPromptOnClassifierDeny } = await import(
  '../../src/utils/permissions/permissions.ts'
)
// @ts-expect-error -- runtime module under src/
const { buildYoloRejectionMessage, buildClassifierUnavailableMessage } =
  await import('../../src/utils/messages.ts')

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

const ENV_KEY = 'VAPECODE_AUTO_MODE_DENY_PROMPT'
const savedEnv = process.env[ENV_KEY]

check('gate: interactive auto context prompts', () => {
  delete process.env[ENV_KEY]
  assert.equal(shouldPromptOnClassifierDeny({ mode: 'auto' }), true)
  assert.equal(shouldPromptOnClassifierDeny({}), true)
})

check('gate: headless / dontAsk / denyInsteadOfPrompting do not prompt', () => {
  delete process.env[ENV_KEY]
  assert.equal(
    shouldPromptOnClassifierDeny({ shouldAvoidPermissionPrompts: true }),
    false,
  )
  assert.equal(shouldPromptOnClassifierDeny({ mode: 'dontAsk' }), false)
  assert.equal(
    shouldPromptOnClassifierDeny({ denyInsteadOfPrompting: true }),
    false,
  )
})

check('gate: VAPECODE_AUTO_MODE_DENY_PROMPT=0 opts out', () => {
  process.env[ENV_KEY] = '0'
  assert.equal(shouldPromptOnClassifierDeny({ mode: 'auto' }), false)
  process.env[ENV_KEY] = 'off'
  assert.equal(shouldPromptOnClassifierDeny({ mode: 'auto' }), false)
  delete process.env[ENV_KEY]
  assert.equal(shouldPromptOnClassifierDeny({ mode: 'auto' }), true)
})

check('messages: yolo rejection carries classifier reason', () => {
  const msg = buildYoloRejectionMessage('Irreversible Local Destruction: rm -rf /')
  assert.ok(msg.startsWith('Permission for this action has been denied. Reason: '))
  assert.ok(msg.includes('Irreversible Local Destruction'))
})

check('messages: classifier-unavailable guidance mentions quota/model', () => {
  const limited = buildClassifierUnavailableMessage('Bash', 'opencode/deepseek-v4.1-flash-free', {
    rateLimited: true,
  })
  assert.ok(limited.includes('rate limited'))
  assert.ok(limited.includes('01:05 UTC'))
  const plain = buildClassifierUnavailableMessage('Bash', 'some-model')
  assert.ok(plain.includes('some-model is temporarily unavailable'))
  assert.ok(plain.includes('Bash'))
})

check('source: blocked interactive path prompts with reason, headless denies', () => {
  const src = readFileSync(
    join(import.meta.dir, '../../src/utils/permissions/permissions.ts'),
    'utf8',
  )
  assert.ok(src.includes('buildClassifierDenyPromptDecision'))
  assert.ok(src.includes('shouldPromptOnClassifierDeny'))
  // Headless deny retained for the opt-out/headless case.
  assert.ok(src.includes("behavior: 'deny'"))
  assert.ok(src.includes('buildYoloRejectionMessage(classifierResult.reason)'))
  assert.ok(src.includes('VAPECODE_AUTO_MODE_DENY_PROMPT'))
})

check('approvals: user-override marks Allowed by user; classifier shows Allowed by auto mode classifier', () => {
  // Synchronous read of the store — needs the TRANSCRIPT_CLASSIFIER feature.
  const src = readFileSync(
    join(import.meta.dir, '../../src/components/messages/UserToolResultMessage/UserToolSuccessMessage.tsx'),
    'utf8',
  )
  assert.ok(src.includes('Allowed by user'), 'success line shows Allowed by user')
  assert.ok(src.includes('Allowed by auto mode classifier'), 'success line shows Allowed by auto mode classifier')
  assert.ok(src.includes('getUserOverrideApproval'), 'renderer reads override marker')
  assert.ok(src.includes('getYoloClassifierApproval'), 'renderer reads classifier marker')
  const ctxSrc = readFileSync(
    join(import.meta.dir, '../../src/hooks/toolPermission/PermissionContext.ts'),
    'utf8',
  )
  assert.ok(ctxSrc.includes('setUserOverrideApproval'), 'handleUserAllow marks override')
})

check('source: unavailable fail-closed prompts interactively before deny', () => {
  const src = readFileSync(
    join(import.meta.dir, '../../src/utils/permissions/permissions.ts'),
    'utf8',
  )
  const failClosedIdx = src.indexOf('denying with retry guidance (fail closed)')
  const promptIdx = src.indexOf('shouldPromptOnClassifierDeny(appState.toolPermissionContext)', failClosedIdx)
  assert.ok(failClosedIdx > 0 && promptIdx > failClosedIdx, 'prompt gate inside fail-closed branch')
})

await checkChain
if (savedEnv === undefined) delete process.env[ENV_KEY]
else process.env[ENV_KEY] = savedEnv
console.log(`\n${passed} checks passed`)
if (process.exitCode) process.exit(process.exitCode)
