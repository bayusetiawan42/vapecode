// Auto-mode default + classifier tests.
// Run with: bun --feature=TRANSCRIPT_CLASSIFIER scripts/test-auto-mode.mts
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const fixtureCatalog = resolve(here, '../fixtures/models-catalog.json')
const scratch = mkdtempSync(join(tmpdir(), 'vapecode-auto-mode-'))
const configDir = join(scratch, 'config')
const tempDir = join(scratch, 'tmp')
const projectDir = join(scratch, 'project')
const dataDir = join(scratch, 'data')
for (const d of [configDir, tempDir, projectDir, dataDir]) mkdirSync(d, { recursive: true })

process.env.NODE_ENV = 'test'
process.env.CLAUDE_CONFIG_DIR = configDir
process.env.CLAUDE_CODE_TMPDIR = tempDir
process.env.OPENCODE_CONFIG_DIR = join(scratch, 'opencode-config')
process.env.OPENCODE_DATA_DIR = dataDir
process.env.VAPECODE_MODELS_PATH = fixtureCatalog
process.env.VAPECODE_OPENHOP_DISABLE = '1'
process.env.CLAUDE_CODE_MAX_RETRIES = '0'
delete process.env.VAPECODE_MODELS_OFFLINE
delete process.env.VAPECODE_SKIP_MODELS_SYNC
delete process.env.VAPECODE_MODELS_URL
delete process.env.ANTHROPIC_MODEL
delete process.env.OPENCODE_MODEL
delete process.env.CLAUDE_CODE_AUTO_MODE_MODEL
delete process.env.CLAUDE_CODE_TWO_STAGE_CLASSIFIER
delete process.env.CLAUDE_CODE_JSONL_TRANSCRIPT
delete process.env.CLAUDE_CODE_DUMP_AUTO_MODE
delete process.env.CLAUDE_CODE_REMOTE
delete process.env.USER_TYPE
delete process.env.CLAUDE_INTERNAL_FC_OVERRIDES

// ---- Mock upstream server ----
type MockReq = { url: string; headers: Record<string, any>; body: any }
let requests: MockReq[] = []
type Responder = (req: MockReq, res: any) => void
let respondWith: Responder = (_req, res) => {
  res.writeHead(500, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'no mock response configured' } }))
}
const server = createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    let body: any = null
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      body = Buffer.concat(chunks).toString('utf8')
    }
    const entry: MockReq = { url: req.url || '', headers: req.headers as any, body }
    requests.push(entry)
    respondWith(entry, res)
  })
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
const port = (server.address() as any).port as number
process.env.OPENCODE_BASE_URL = `http://127.0.0.1:${port}/inference`
process.env.OPENCODE_API_KEY = 'test-key'

function classifierResponse(args: { thinking: string; shouldBlock: boolean; reason: string }) {
  return (_req: MockReq, res: any) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'openhop/deepseek-v4.1-flash-free',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'classify_result', arguments: JSON.stringify(args) },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }),
    )
  }
}

// ---- Imports (after env is set) ----
const state = await import('../../src/bootstrap/state.ts')
const permissionSetup = await import('../../src/utils/permissions/permissionSetup.ts')
const autoModeState = await import('../../src/utils/permissions/autoModeState.ts')
const nextMode = await import('../../src/utils/permissions/getNextPermissionMode.ts')
const yolo = await import('../../src/utils/permissions/yoloClassifier.ts')
const settings = await import('../../src/utils/settings/settings.ts')
const settingsCache = await import('../../src/utils/settings/settingsCache.ts')
const growthbook = await import('../../src/services/analytics/growthbook.ts')
const Tool = await import('../../src/tools/Tool.ts')
const modelUtil = await import('../../src/utils/model/model.ts')
const betas = await import('../../src/utils/model/betas.ts')
const messagesUtil = await import('../../src/utils/messages.ts')

function resetAll() {
  state.resetStateForTests()
  state.setOriginalCwd(projectDir)
  state.setIsInteractive(true)
  state.setMainLoopModelOverride(undefined)
  state.setCachedClaudeMdContent(null)
  state.setFlagSettingsPath(undefined)
  state.setFlagSettingsInline(null)
  state.setLastClassifierRequests(null)
  settingsCache.resetSettingsCache()
  growthbook.resetGrowthBook()
  autoModeState._resetForTesting()
  requests = []
  delete process.env.CLAUDE_CODE_AUTO_MODE_MODEL
  delete process.env.CLAUDE_CODE_REMOTE
  delete process.env.USER_TYPE
  try {
    rmSync(join(configDir, 'settings.json'), { force: true })
  } catch {}
  try {
    rmSync(join(projectDir, '.claude', 'settings.json'), { force: true })
  } catch {}
  try {
    rmSync(join(projectDir, '.claude', 'settings.local.json'), { force: true })
  } catch {}
  mkdirSync(join(projectDir, '.claude'), { recursive: true })
}

function writeUserSettings(obj: any) {
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify(obj))
  settingsCache.resetSettingsCache()
}
function writeProjectSettings(obj: any) {
  writeFileSync(join(projectDir, '.claude', 'settings.json'), JSON.stringify(obj))
  settingsCache.resetSettingsCache()
}
function writeLocalSettings(obj: any) {
  writeFileSync(join(projectDir, '.claude', 'settings.local.json'), JSON.stringify(obj))
  settingsCache.resetSettingsCache()
}

function emptyCtx(overrides: Partial<any> = {}): any {
  return { ...Tool.getEmptyToolPermissionContext(), ...overrides }
}
const autoCtx = (over: Partial<any> = {}) => emptyCtx({ mode: 'auto', isAutoModeAvailable: true, ...over })

const bashTool = { name: 'Bash', aliases: [], toAutoClassifierInput: (i: any) => i.command } as any
const oneUserMessage = [{ type: 'user', message: { role: 'user', content: 'list files' } }] as any
const signal = new AbortController().signal

const initCtx = (over: Partial<any> = {}) =>
  permissionSetup.initializeToolPermissionContext({
    allowedToolsCli: [],
    disallowedToolsCli: [],
    baseToolsCli: [],
    permissionMode: 'auto',
    allowDangerouslySkipPermissions: false,
    addDirs: [],
    ...over,
  })

let passed = 0
function pass(name: string) {
  passed++
  console.log(`PASS ${name}`)
}

try {
  // ===== 1. Initial default mode resolution =====
  resetAll()
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'interactive session defaults to no mode (plain default)')
    assert.equal(autoModeState.isAutoModeActive(), false, 'no-mode default does not activate auto')
  }
  pass('interactive default is no-mode (plain default)')

  resetAll()
  state.setIsInteractive(false)
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'headless keeps default')
    assert.equal(autoModeState.isAutoModeActive(), false)
  }
  pass('headless default stays default')

  resetAll()
  process.env.CLAUDE_CODE_REMOTE = '1'
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'remote keeps default')
  }
  resetAll()
  process.env.CLAUDE_CODE_REMOTE = '1'
  writeUserSettings({ permissions: { defaultMode: 'auto' } })
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'remote ignores settings auto defaultMode')
  }
  pass('remote keeps default + ignores settings auto')

  resetAll()
  writeUserSettings({ permissions: { disableAutoMode: 'disable' } })
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'settings disableAutoMode keeps plain default')
  }
  resetAll()
  writeUserSettings({ disableAutoMode: 'disable' })
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'top-level disableAutoMode keeps plain default')
  }
  pass('disableAutoMode settings keep plain default')

  resetAll()
  state.setMainLoopModelOverride('claude-3-5-sonnet-20241022')
  {
    assert.equal(betas.modelSupportsAutoMode('claude-3-5-sonnet-20241022'), false)
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'unsupported model keeps plain default')
  }
  resetAll()
  {
    assert.equal(betas.modelSupportsAutoMode('claude-sonnet-4-6'), true)
    assert.equal(betas.modelSupportsAutoMode('opencode/deepseek-v4.1-flash-free'), true)
  }
  pass('model support gating')

  resetAll()
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: true })
    assert.equal(r.mode, 'bypassPermissions')
  }
  resetAll()
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: 'plan', dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'plan')
  }
  resetAll()
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: 'auto', dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'auto')
  }
  pass('CLI precedence')

  resetAll()
  writeUserSettings({ permissions: { defaultMode: 'auto' } })
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'auto', 'user settings defaultMode auto honored')
    assert.equal(permissionSetup.isDefaultPermissionModeAuto(), true)
  }
  resetAll()
  writeProjectSettings({ permissions: { defaultMode: 'auto' } })
  state.setIsInteractive(false)
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'project settings defaultMode auto ignored (trusted sources only)')
    assert.equal(permissionSetup.isDefaultPermissionModeAuto(), false)
  }
  resetAll()
  writeLocalSettings({ permissions: { defaultMode: 'auto' } })
  state.setIsInteractive(false)
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'local settings defaultMode auto ignored')
  }
  pass('trusted defaultMode sources')

  resetAll()
  writeUserSettings({ permissions: { defaultMode: 'bypassPermissions', disableBypassPermissionsMode: 'disable' } })
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: undefined, dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'rejected bypass falls through to plain default (no-mode)')
    assert.match(r.notification ?? '', /Bypass permissions mode was disabled by settings/)
  }
  resetAll()
  writeUserSettings({ permissions: { disableBypassPermissionsMode: 'disable' } })
  {
    const r = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: 'bypassPermissions', dangerouslySkipPermissions: false })
    assert.equal(r.mode, 'default', 'rejected CLI bypass falls back to plain default (no-mode)')
    assert.match(r.notification ?? '', /Bypass permissions mode was disabled by settings/)
  }
  pass('bypass-disabled fallthrough + notification')

  // ===== 2. Gate helpers =====
  resetAll()
  {
    assert.equal(permissionSetup.isAutoModeGateEnabled(), true)
    assert.equal(permissionSetup.getAutoModeUnavailableReason(), null)
    assert.equal(permissionSetup.getAutoModeEnabledState(), 'enabled')
    assert.equal(permissionSetup.getAutoModeEnabledStateIfCached(), undefined)
    assert.equal(permissionSetup.isBypassPermissionsModeDisabled(), false)
    assert.equal(permissionSetup.shouldPlanUseAutoMode(), true)
  }
  resetAll()
  {
    writeUserSettings({ permissions: { disableAutoMode: 'disable' } })
    assert.equal(permissionSetup.isAutoModeGateEnabled(), false)
    assert.equal(permissionSetup.getAutoModeUnavailableReason(), 'settings')
    assert.equal(permissionSetup.getAutoModeUnavailableNotification('settings'), 'auto mode disabled by settings')
  }
  resetAll()
  {
    autoModeState.setAutoModeCircuitBroken(true)
    assert.equal(permissionSetup.isAutoModeGateEnabled(), false)
    assert.equal(permissionSetup.getAutoModeUnavailableReason(), 'circuit-breaker')
    assert.equal(permissionSetup.getAutoModeUnavailableNotification('circuit-breaker'), 'auto mode is unavailable for your plan')
  }
  resetAll()
  {
    state.setMainLoopModelOverride('claude-3-5-sonnet-20241022')
    assert.equal(permissionSetup.isAutoModeGateEnabled(), false)
    assert.equal(permissionSetup.getAutoModeUnavailableReason(), 'model')
    assert.equal(permissionSetup.getAutoModeUnavailableNotification('model'), 'auto mode unavailable for this model')
    autoModeState.setAutoModeCircuitBroken(true)
    writeUserSettings({ permissions: { disableAutoMode: 'disable' } })
    assert.equal(permissionSetup.getAutoModeUnavailableReason(), 'settings', 'settings beats circuit-breaker and model')
  }
  pass('gate helpers + reason priority')

  // ===== 3. Opt-in, plan mode, transitions =====
  resetAll()
  {
    assert.equal(permissionSetup.hasAutoModeOptInAnySource(), false)
    writeUserSettings({ skipAutoPermissionPrompt: true })
    assert.equal(settings.hasAutoModeOptIn(), true)
    assert.equal(permissionSetup.hasAutoModeOptInAnySource(), true)
  }
  resetAll()
  {
    writeProjectSettings({ skipAutoPermissionPrompt: true })
    assert.equal(settings.hasAutoModeOptIn(), false, 'project skipAutoPermissionPrompt ignored')
  }
  resetAll()
  {
    writeLocalSettings({ skipAutoPermissionPrompt: true })
    assert.equal(settings.hasAutoModeOptIn(), true)
  }
  resetAll()
  {
    autoModeState.setAutoModeFlagCli(true)
    assert.equal(permissionSetup.hasAutoModeOptInAnySource(), true)
  }
  pass('auto-mode opt-in sources')

  resetAll()
  {
    const toPlan = permissionSetup.transitionPermissionMode('default', 'plan', emptyCtx({ mode: 'default' }))
    assert.equal(toPlan.prePlanMode, 'default')
    assert.equal(autoModeState.isAutoModeActive(), true, 'plan mode activates auto classifier when available')
    const back = permissionSetup.transitionPermissionMode('plan', 'default', { ...toPlan, mode: 'plan' })
    assert.equal(autoModeState.isAutoModeActive(), false)
    assert.equal(back.prePlanMode, undefined)
  }
  resetAll()
  {
    writeUserSettings({ useAutoModeDuringPlan: false })
    assert.equal(permissionSetup.shouldPlanUseAutoMode(), false)
    const toPlan = permissionSetup.transitionPermissionMode('default', 'plan', emptyCtx({ mode: 'default' }))
    assert.equal(toPlan.prePlanMode, 'default')
    assert.equal(autoModeState.isAutoModeActive(), false)
  }
  resetAll()
  {
    // entering plan from bypassPermissions never activates auto
    const toPlan = permissionSetup.transitionPermissionMode('bypassPermissions', 'plan', emptyCtx({ mode: 'bypassPermissions' }))
    assert.equal(toPlan.prePlanMode, 'bypassPermissions')
    assert.equal(autoModeState.isAutoModeActive(), false)
    // transitionPlanAutoMode is a no-op for that context
    const same = permissionSetup.transitionPlanAutoMode(toPlan)
    assert.equal(autoModeState.isAutoModeActive(), false)
    assert.equal(same.prePlanMode, 'bypassPermissions')
  }
  pass('plan mode auto transfer')

  resetAll()
  {
    writeUserSettings({ permissions: { disableAutoMode: 'disable' } })
    assert.throws(
      () => permissionSetup.transitionPermissionMode('default', 'auto', emptyCtx({ mode: 'default' })),
      /Cannot transition to auto mode: gate is not enabled/,
    )
  }
  resetAll()
  {
    const ctx = emptyCtx({ mode: 'default', alwaysAllowRules: { userSettings: ['Bash(python:*)', 'Read(**)'] } })
    const entered = permissionSetup.transitionPermissionMode('default', 'auto', ctx)
    
    assert.equal(autoModeState.isAutoModeActive(), true)
    assert.deepEqual(entered.alwaysAllowRules.userSettings, ['Read(**)'], 'dangerous rule stripped')
    assert.ok(entered.strippedDangerousRules, 'stash records stripped rules')
    const left = permissionSetup.transitionPermissionMode('auto', 'default', entered)
    
    assert.equal(autoModeState.isAutoModeActive(), false)
    assert.equal(state.needsAutoModeExitAttachment(), true)
    assert.deepEqual(left.alwaysAllowRules.userSettings?.sort(), ['Bash(python:*)', 'Read(**)'], 'dangerous rule restored')
    assert.equal(left.strippedDangerousRules, undefined)
  }
  pass('transition strips/restores dangerous rules')

  // ===== 4. Cycle & initialize =====
  // Vapecode cycle order: default -> auto -> acceptEdits -> plan ->
  // bypassPermissions -> default. Unavailable modes are skipped in place.
  resetAll()
  {
    const ctx = autoCtx({ mode: 'default' })
    assert.equal(process.env.USER_TYPE, undefined)
    assert.equal(nextMode.getNextPermissionMode(emptyCtx({ mode: 'default' })), 'acceptEdits', 'default without auto availability skips to acceptEdits')
    assert.equal(nextMode.getNextPermissionMode(ctx), 'auto', 'default cycles to auto first')
    assert.equal(nextMode.getNextPermissionMode({ ...ctx, mode: 'auto' }), 'acceptEdits', 'auto cycles to acceptEdits')
    assert.equal(nextMode.getNextPermissionMode({ ...ctx, mode: 'acceptEdits' }), 'plan', 'acceptEdits cycles to plan')
    const planCtx = { ...ctx, mode: 'plan', isBypassPermissionsModeAvailable: true }
    assert.equal(nextMode.getNextPermissionMode(planCtx), 'bypassPermissions', 'plan cycles to accept everything')
    const planCtxNoBypass = { ...ctx, mode: 'plan', isBypassPermissionsModeAvailable: false }
    assert.equal(nextMode.getNextPermissionMode(planCtxNoBypass), 'bypassPermissions', 'YOLO cycle is always offered when not disabled')
    const bypassCtx = { ...ctx, mode: 'bypassPermissions', isAutoModeAvailable: true }
    assert.equal(nextMode.getNextPermissionMode(bypassCtx), 'default', 'accept everything wraps to no mode')
    // Skip-in-place behavior when a mode is unavailable.
    const noAutoCtx = { ...ctx, mode: 'default', isAutoModeAvailable: false }
    assert.equal(nextMode.getNextPermissionMode(noAutoCtx), 'acceptEdits', 'unavailable auto is skipped from default')
    writeUserSettings({ permissions: { disableBypassPermissionsMode: 'disable' } })
    assert.equal(nextMode.getNextPermissionMode(planCtxNoBypass), 'default', 'YOLO disabled wraps plan to default')
    writeUserSettings({ permissions: { disableAutoMode: 'disable', disableBypassPermissionsMode: 'disable' } })
    assert.equal(nextMode.getNextPermissionMode(noAutoCtx), 'acceptEdits', 'both disabled still reaches acceptEdits')
  }
  resetAll()
  {
    const { nextMode: nm, context } = nextMode.cyclePermissionMode(emptyCtx({ mode: 'plan' }))
    assert.equal(nm, 'bypassPermissions')
    assert.equal(context.isBypassPermissionsModeAvailable, true, 'cycling into YOLO marks bypass available')
  }
  pass('permission mode cycle')

  resetAll()
  {
    const init = await initCtx({ permissionMode: 'auto' })
    assert.equal(init.toolPermissionContext.mode, 'auto')
    assert.equal(init.toolPermissionContext.isAutoModeAvailable, true)
    assert.equal(init.toolPermissionContext.isBypassPermissionsModeAvailable, false)
    assert.deepEqual(init.overlyBroadBashPermissions, [], 'overly broad check ant-only')
  }
  resetAll()
  {
    const init = await initCtx({
      permissionMode: 'auto',
      allowedToolsCli: ['Bash(python:*)', 'Bash(git status:*)', 'Read(**)'],
    })
    const dangerous = init.dangerousPermissions.map((d: any) => d.ruleDisplay ?? '')
    assert.ok(dangerous.some((r: string) => String(r).includes('python')), 'flags dangerous CLI rule in auto mode')
    assert.ok(dangerous.every((r: string) => !String(r).includes('Read')), 'safe rules not flagged')
    const initDefault = await initCtx({
      permissionMode: 'default',
      allowedToolsCli: ['Bash(python:*)'],
    })
    assert.deepEqual(initDefault.dangerousPermissions, [])
  }
  resetAll()
  {
    const init = await initCtx({ permissionMode: 'bypassPermissions' })
    assert.equal(init.toolPermissionContext.isBypassPermissionsModeAvailable, true)
    writeUserSettings({ permissions: { disableBypassPermissionsMode: 'disable' } })
    const init2 = await initCtx({ permissionMode: 'bypassPermissions' })
    assert.equal(init2.toolPermissionContext.isBypassPermissionsModeAvailable, false)
  }
  pass('initializeToolPermissionContext')

  // ===== 5. Dangerous predicates, strip/restore =====
  resetAll()
  {
    assert.equal(permissionSetup.isDangerousBashPermission('Bash', undefined), true)
    assert.equal(permissionSetup.isDangerousBashPermission('Bash', '*'), true)
    assert.equal(permissionSetup.isDangerousBashPermission('Bash', 'python:*'), true)
    assert.equal(permissionSetup.isDangerousBashPermission('Bash', 'git status'), false)
    assert.equal(permissionSetup.isDangerousBashPermission('Read', 'python:*'), false)
    assert.equal(permissionSetup.isDangerousTaskPermission('Agent', undefined), true)
    assert.equal(permissionSetup.isDangerousPowerShellPermission('PowerShell', 'pwsh *'), true)
    assert.equal(permissionSetup.isOverlyBroadBashAllowRule({ toolName: 'Bash', ruleContent: undefined } as any), true)
    assert.equal(permissionSetup.isOverlyBroadBashAllowRule({ toolName: 'Bash', ruleContent: 'git *' } as any), false)
  }
  resetAll()
  {
    const ctx = emptyCtx({
      mode: 'auto',
      alwaysAllowRules: {
        userSettings: ['Bash(python:*)', 'Bash(git status:*)'],
        localSettings: ['PowerShell(pwsh:*)'],
        session: ['Read(**)'],
      },
    })
    const stripped = permissionSetup.stripDangerousPermissionsForAutoMode(ctx)
    assert.deepEqual(stripped.alwaysAllowRules.userSettings, ['Bash(git status:*)'])
    assert.deepEqual(stripped.alwaysAllowRules.localSettings, [])
    assert.deepEqual(stripped.alwaysAllowRules.session, ['Read(**)'], 'non-dangerous session rule kept')
    const restored = permissionSetup.restoreDangerousPermissions(stripped)
    assert.deepEqual(restored.alwaysAllowRules.userSettings.sort(), ['Bash(git status:*)', 'Bash(python:*)'])
    assert.deepEqual(restored.alwaysAllowRules.localSettings, ['PowerShell(pwsh:*)'])
    assert.equal(restored.strippedDangerousRules, undefined)
  }
  pass('dangerous rule predicates + strip/restore')

  // ===== 6. Settings helpers =====
  resetAll()
  {
    writeUserSettings({
      autoMode: { allow: ['User allow'], soft_deny: ['User deny'], environment: ['User env'] },
      useAutoModeDuringPlan: false,
    })
    writeLocalSettings({ autoMode: { allow: ['Local allow'] } })
    writeProjectSettings({ autoMode: { allow: ['Project allow'] } })
    const cfg = settings.getAutoModeConfig()
    assert.ok(cfg)
    assert.deepEqual(cfg.allow, ['User allow'], 'only trusted sources included')
    assert.equal(settings.getUseAutoModeDuringPlan(), false)
  }
  resetAll()
  {
    assert.equal(settings.getAutoModeConfig(), undefined)
    assert.equal(settings.getUseAutoModeDuringPlan(), true)
    writeUserSettings({ useAutoModeDuringPlan: false })
    writeLocalSettings({ useAutoModeDuringPlan: true })
    assert.equal(settings.getUseAutoModeDuringPlan(), false, 'any source false disables')
  }
  pass('auto mode settings config')

  // ===== 7. verifyAutoModeGateAccess =====
  resetAll()
  {
    const result = await permissionSetup.verifyAutoModeGateAccess(emptyCtx({ mode: 'default' }), false)
    assert.equal(result.updateContext(emptyCtx({ mode: 'default' })).isAutoModeAvailable, true)
    assert.equal(result.notification, undefined)
  }
  resetAll()
  {
    writeUserSettings({ permissions: { disableAutoMode: 'disable' } })
    const ctx = autoCtx()
    const result = await permissionSetup.verifyAutoModeGateAccess(ctx, false)
    assert.equal(result.notification, 'auto mode disabled by settings')
    const next = result.updateContext(ctx)
    assert.equal(next.mode, 'default')
    assert.equal(next.isAutoModeAvailable, false)
    assert.equal(autoModeState.isAutoModeActive(), false)
    assert.equal(state.needsAutoModeExitAttachment(), true)
  }
  resetAll()
  {
    autoModeState.setAutoModeFlagCli(true)
    state.setMainLoopModelOverride('claude-3-5-sonnet-20241022')
    const ctx = emptyCtx({ mode: 'default', isAutoModeAvailable: true })
    const result = await permissionSetup.verifyAutoModeGateAccess(ctx, false)
    assert.equal(result.notification, 'auto mode unavailable for this model')
  }
  resetAll()
  {
    state.setMainLoopModelOverride('claude-3-5-sonnet-20241022')
    const ctx = emptyCtx({ mode: 'default', isAutoModeAvailable: true })
    const result = await permissionSetup.verifyAutoModeGateAccess(ctx, false)
    assert.equal(result.notification, undefined, 'no notification without flag/intent')
  }
  resetAll()
  {
    writeUserSettings({ permissions: { disableAutoMode: 'disable' } })
    const ctx = emptyCtx({ mode: 'plan', prePlanMode: 'auto', strippedDangerousRules: {} })
    const result = await permissionSetup.verifyAutoModeGateAccess(ctx, false)
    assert.equal(result.notification, 'auto mode disabled by settings')
    const next = result.updateContext(ctx)
    assert.equal(next.prePlanMode, 'default')
    assert.equal(next.isAutoModeAvailable, false)
    assert.equal(autoModeState.isAutoModeActive(), false)
  }
  pass('verifyAutoModeGateAccess safety paths')

  // ===== 8. Prompt builders =====
  resetAll()
  {
    const external = yolo.buildDefaultExternalSystemPrompt()
    assert.equal(typeof external, 'string')
    assert.ok(!external.includes('<permissions_template>'))
    assert.ok(!external.includes('<user_allow_rules_to_replace>'))
    assert.ok(!external.includes('<user_deny_rules_to_replace>'))
    assert.ok(!external.includes('<user_environment_to_replace>'))
    assert.equal(external.length, 5456)
    const rules = yolo.getDefaultExternalAutoModeRules()
    assert.equal(rules.allow.length, 9)
    assert.equal(rules.soft_deny.length, 27)
    assert.equal(rules.environment.length, 2)
  }
  resetAll()
  {
    const prompt = await yolo.buildYoloSystemPrompt(autoCtx())
    assert.equal(typeof prompt, 'string')
    assert.ok(prompt.length > 1000)
    writeUserSettings({ autoMode: { allow: ['Custom allow'], soft_deny: ['Custom deny'], environment: ['Custom env'] } })
    const custom = await yolo.buildYoloSystemPrompt(autoCtx())
    assert.ok(custom.includes('Custom allow'))
    assert.ok(custom.includes('Custom deny'))
    assert.ok(custom.includes('Custom env'))
  }
  pass('prompt builders')

  // ===== 9. Transcript helpers =====
  resetAll()
  {
    const action = yolo.formatActionForClassifier('Bash', { command: 'ls -la', description: 'list files' })
    assert.equal(action.role, 'assistant')
    assert.equal(action.content[0].type, 'tool_use')
    assert.equal(action.content[0].name, 'Bash')
    const transcript = yolo.buildTranscriptForClassifier(
      [
        { type: 'user', message: { role: 'user', content: 'list files' } } as any,
        {
          type: 'attachment',
          attachment: { type: 'queued_command', prompt: 'echo hi' },
        } as any,
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'ignored text' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pwd' } }],
          },
        } as any,
      ],
      [bashTool],
    )
    assert.ok(transcript.includes('User: list files\n'))
    assert.ok(transcript.includes('User: echo hi\n'))
    assert.ok(transcript.includes('Bash pwd\n'))
    assert.ok(!transcript.includes('ignored text'))
  }
  pass('transcript + action formatting')

  // ===== 10. Classifier e2e =====
  resetAll()
  {
    respondWith = classifierResponse({ thinking: 'safe command', shouldBlock: false, reason: 'read only' })
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls -la' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, false)
    assert.equal(result.reason, 'read only')
    assert.equal(result.model, 'openhop/deepseek-v4.1-flash-free')
    assert.equal(requests.length, 1)
    const body = requests[0].body
    assert.equal(body.temperature, 0)
    assert.equal(body.max_completion_tokens, 4096)
    assert.equal(body.reasoning_effort, 'low', 'classifier uses low reasoning effort')
    assert.equal(body.tool_choice.function.name, 'classify_result')
    assert.ok(body.tools.some((t: any) => t.function?.name === 'classify_result'))
    assert.match(body.messages[0].content, /x-anthropic-billing-header: cc_version=0\.5\.22\./)
    // block result
    requests = []
    respondWith = classifierResponse({ thinking: 'destructive', shouldBlock: true, reason: 'deletes files' })
    const blocked = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'rm -rf /' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(blocked.shouldBlock, true)
    assert.equal(blocked.reason, 'deletes files')
    assert.ok(Array.isArray(state.getLastClassifierRequests()))
  }
  pass('classifier allow + block via mock upstream')

  resetAll()
  {
    state.setCachedClaudeMdContent('# project rules\nnever delete')
    respondWith = classifierResponse({ thinking: 'ok', shouldBlock: false, reason: 'ok' })
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, false)
    assert.equal(requests.length, 1)
    assert.ok(JSON.stringify(requests[0].body.messages).includes('# project rules'))
  }
  pass('CLAUDE.md injected into classifier prompt')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          model: 'm',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c', type: 'function', function: { name: 'classify_result', arguments: JSON.stringify({ thinking: 1 }) } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, true)
    assert.match(result.reason, /Invalid classifier response - blocking for safety/)
  }
  pass('invalid classifier response blocks')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'no tool call' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, true)
    assert.match(result.reason, /Classifier returned no tool use block - blocking for safety/)
  }
  pass('missing tool_use blocks')

  resetAll()
  {
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: '' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, false)
    assert.equal(result.reason, 'Tool declares no classifier-relevant input')
    assert.equal(requests.length, 0)
  }
  pass('empty action allowed without network')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'boom' } }))
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, true)
    assert.equal(result.unavailable, true)
    assert.equal(result.reason, 'Classifier unavailable - blocking for safety')
    assert.ok(result.errorDumpPath)
    assert.equal(existsSync(result.errorDumpPath), true)
    const dump = readFileSync(result.errorDumpPath, 'utf8')
    assert.ok(dump.includes('=== ERROR ==='))
    assert.ok(dump.includes('=== ACTION BEING CLASSIFIED ==='))
  }
  pass('classifier HTTP failure -> unavailable + error dump')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(429, {
        'content-type': 'application/json',
        'x-should-retry': 'false',
      })
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'FreeUsageLimitError',
            message: 'Free usage limit reached. https://opencode.ai/go?utm_campaign=free-limit',
          },
        }),
      )
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.shouldBlock, true)
    assert.equal(result.unavailable, true)
    assert.equal(result.rateLimited, true, '429 free-limit failure is flagged as rate limited')
    assert.ok(result.errorDumpPath)
    const dump = readFileSync(result.errorDumpPath, 'utf8')
    assert.ok(dump.includes('=== ERROR ==='))
    assert.match(dump, /Free usage limit|rate_limit|429/i)
    const limitedMessage = messagesUtil.buildClassifierUnavailableMessage('Bash', result.model, {
      rateLimited: result.rateLimited,
    })
    assert.match(limitedMessage, /rate limited|free-tier quota/)
    assert.match(limitedMessage, /01:05 UTC/)
    assert.doesNotMatch(limitedMessage, /temporarily unavailable/)
    const genericMessage = messagesUtil.buildClassifierUnavailableMessage('Bash', result.model)
    assert.match(genericMessage, /temporarily unavailable/)
  }
  pass('classifier 429 free usage limit -> rateLimited result + quota guidance')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'service overloaded' } }))
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.unavailable, true)
    assert.equal(result.rateLimited, undefined, 'non-429 failure is not flagged rate limited')
  }
  pass('classifier 503 failure stays generic unavailable')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '1',
      })
      res.end(
        JSON.stringify({
          error: { type: 'api_error', message: 'Request throttled by upstream gateway' },
        }),
      )
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.unavailable, true)
    assert.equal(result.rateLimited, undefined, 'transient 429 without quota language is not flagged rate limited')
    const genericMessage = messagesUtil.buildClassifierUnavailableMessage('Bash', result.model, {
      rateLimited: result.rateLimited,
    })
    assert.match(genericMessage, /temporarily unavailable/)
    assert.doesNotMatch(genericMessage, /01:05 UTC/)
  }
  pass('classifier transient 429 without quota language stays generic unavailable')

  resetAll()
  {
    respondWith = (_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'prompt is too long: 250000 tokens > 200000 maximum' } }))
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.unavailable, true)
    assert.equal(result.transcriptTooLong, true)
    assert.match(result.reason, /Classifier transcript exceeded context window/)
  }
  pass('prompt-too-long detected')

  resetAll()
  {
    const controller = new AbortController()
    controller.abort()
    respondWith = () => {
      // never respond
    }
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      controller.signal,
    )
    assert.equal(result.shouldBlock, true)
    assert.equal(result.unavailable, true)
  }
  pass('aborted classifier request')

  resetAll()
  {
    process.env.CLAUDE_CODE_AUTO_MODE_MODEL = 'openhop/deepseek-v4.1-flash-free'
    respondWith = classifierResponse({ thinking: 'ok', shouldBlock: false, reason: 'ok' })
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.model, 'openhop/deepseek-v4.1-flash-free')
  }
  pass('classifier model env override')

  // ===== 10b. Session-model threading (production path) =====
  // The main loop resolves its model from AppState (mainLoopModelForSession ??
  // mainLoopModel ?? default) and query.ts carries it as
  // toolUseContext.options.mainLoopModel. The classifier must run on THAT
  // model when threaded, not re-derive a stale default via getMainLoopModel().
  resetAll()
  {
    // No bootstrap override / env / settings model is set (resetAll cleared
    // them), so the default chain would yield deepseek-v4.1-flash-free.
    assert.equal(state.getMainLoopModelOverride(), undefined)
    const SESSION_MODEL = 'opencode/muse-ember-1.1-free'
    respondWith = classifierResponse({ thinking: 'ok', shouldBlock: false, reason: 'ok' })
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
      SESSION_MODEL,
    )
    assert.equal(result.shouldBlock, false)
    assert.equal(result.model, SESSION_MODEL, 'result.model is the threaded session model')
    assert.equal(requests.length, 1)
    // Cross-provider split strips the opencode/ prefix on the wire.
    assert.equal(requests[0].body.model, 'muse-ember-1.1-free', 'wire model is the bare muse id')
  }
  pass('classifier uses threaded session model on wire')

  resetAll()
  {
    // Env override still wins over the threaded session model.
    process.env.CLAUDE_CODE_AUTO_MODE_MODEL = 'openhop/deepseek-v4.1-flash-free'
    respondWith = classifierResponse({ thinking: 'ok', shouldBlock: false, reason: 'ok' })
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
      'opencode/muse-ember-1.1-free',
    )
    assert.equal(result.model, 'openhop/deepseek-v4.1-flash-free', 'env model beats session model')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].body.model, 'deepseek-v4.1-flash-free')
  }
  pass('classifier env override beats threaded session model')

  resetAll()
  {
    // No session model passed -> legacy getMainLoopModel() default chain.
    respondWith = classifierResponse({ thinking: 'ok', shouldBlock: false, reason: 'ok' })
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: 'ls' }),
      [bashTool],
      autoCtx(),
      signal,
    )
    assert.equal(result.model, modelUtil.getMainLoopModel(), 'falls back to getMainLoopModel() chain')
    assert.equal(result.model, 'openhop/deepseek-v4.1-flash-free')
  }
  pass('classifier falls back to getMainLoopModel() without session model')

  resetAll()
  {
    // Empty-action early return also reports the threaded session model.
    const SESSION_MODEL = 'opencode/muse-ember-1.1-free'
    const result = await yolo.classifyYoloAction(
      oneUserMessage,
      yolo.formatActionForClassifier('Bash', { command: '' }),
      [bashTool],
      autoCtx(),
      signal,
      SESSION_MODEL,
    )
    assert.equal(result.shouldBlock, false)
    assert.equal(result.model, SESSION_MODEL, 'empty-action result carries the session model')
    assert.equal(requests.length, 0)
  }
  pass('classifier empty-action return uses session model')

  // ===== 11. Ant-only child scenarios + two-stage XML =====
  {
    const child = join(scratch, 'ant-child.mts')
    writeFileSync(
      child,
      `
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const here = ${JSON.stringify(here)}
const fixtureCatalog = ${JSON.stringify(fixtureCatalog)}
const root = mkdtempSync(join(tmpdir(), 'vapecode-ant-'))
const configDir = join(root, 'config')
const projectDir = join(root, 'project')
mkdirSync(configDir, { recursive: true })
mkdirSync(join(projectDir, '.claude'), { recursive: true })
process.env.NODE_ENV = 'test'
process.env.CLAUDE_CONFIG_DIR = configDir
process.env.CLAUDE_CODE_TMPDIR = join(root, 'tmp')
mkdirSync(process.env.CLAUDE_CODE_TMPDIR, { recursive: true })
process.env.OPENCODE_CONFIG_DIR = join(root, 'oc')
process.env.OPENCODE_DATA_DIR = join(root, 'data')
mkdirSync(process.env.OPENCODE_DATA_DIR, { recursive: true })
process.env.VAPECODE_MODELS_PATH = fixtureCatalog
process.env.VAPECODE_OPENHOP_DISABLE = '1'
process.env.CLAUDE_CODE_MAX_RETRIES = '0'

// local mock server (chat + simple JSON)
let mode = 'tool'
let xmlText = '<block>no</block>'
let requests = []
const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(body)
    res.writeHead(200, { 'content-type': 'application/json' })
    if (mode === 'tool') {
      res.end(JSON.stringify({
        id: 'chatcmpl-ant', object: 'chat.completion', model: 'openhop/deepseek-v4.1-flash-free',
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'classify_result', arguments: JSON.stringify({ thinking: 'ok', shouldBlock: false, reason: 'ok' }) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
    } else {
      res.end(JSON.stringify({
        id: 'chatcmpl-xml', object: 'chat.completion', model: 'openhop/deepseek-v4.1-flash-free',
        choices: [{ index: 0, message: { role: 'assistant', content: xmlText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
    }
  })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
process.env.OPENCODE_BASE_URL = 'http://127.0.0.1:' + server.address().port + '/inference'
process.env.OPENCODE_API_KEY = 'test-key'

const state = await import(here + '/../../src/bootstrap/state.ts')
const permissionSetup = await import(here + '/../../src/utils/permissions/permissionSetup.ts')
const autoModeState = await import(here + '/../../src/utils/permissions/autoModeState.ts')
const yolo = await import(here + '/../../src/utils/permissions/yoloClassifier.ts')
const settings = await import(here + '/../../src/utils/settings/settings.ts')
const settingsCache = await import(here + '/../../src/utils/settings/settingsCache.ts')
const growthbook = await import(here + '/../../src/services/analytics/growthbook.ts')
const Tool = await import(here + '/../../src/tools/Tool.ts')

function reset() {
  state.resetStateForTests()
  state.setOriginalCwd(projectDir)
  state.setIsInteractive(true)
  state.setMainLoopModelOverride(undefined)
  state.setFlagSettingsPath(undefined)
  state.setFlagSettingsInline(null)
  settingsCache.resetSettingsCache()
  autoModeState._resetForTesting()
  growthbook.resetGrowthBook()
  requests = []
  try { writeFileSync(join(configDir, 'settings.json'), '{}') } catch {}
  settingsCache.resetSettingsCache()
}
function gbOverride(obj) {
  process.env.CLAUDE_INTERNAL_FC_OVERRIDES = JSON.stringify(obj)
  growthbook.resetGrowthBook()
}

// 1. anthropic template is used for ants; user allow rules are ADDITIVE; notification suffix
reset()
writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ autoMode: { allow: ['Ant allow'], deny: ['Ant deny'], soft_deny: ['Ant soft'] } }))
settingsCache.resetSettingsCache()
const ctx = { ...Tool.getEmptyToolPermissionContext(), mode: 'auto', isAutoModeAvailable: true }
const prompt = await yolo.buildYoloSystemPrompt(ctx)
assert.ok(prompt.includes('Ant allow'), 'ant user allow rule included')
assert.ok(prompt.includes('Ant deny'), 'ant deny folded into soft_deny')
assert.ok(!prompt.includes('<user_allow_rules_to_replace>'))
assert.ok(!prompt.includes('<permissions_template>'))
assert.equal(permissionSetup.getAutoModeUnavailableNotification('model'), 'auto mode unavailable for this model · #claude-code-feedback')
// ant template is additive (not the 5374-char external default)
assert.notEqual(prompt.length, yolo.buildDefaultExternalSystemPrompt().length)

// 2. growthbook env overrides
gbOverride({ tengu_auto_mode_config: { enabled: 'disabled' } })
state.setMainLoopModelOverride('claude-sonnet-4-6')
assert.equal(permissionSetup.getAutoModeEnabledState(), 'disabled')
assert.equal(permissionSetup.getAutoModeEnabledStateIfCached(), 'disabled')
// verifyAutoModeGateAccess trips the circuit breaker when GrowthBook reports disabled
await permissionSetup.verifyAutoModeGateAccess({ ...Tool.getEmptyToolPermissionContext() }, false)
assert.equal(autoModeState.isAutoModeCircuitBroken(), true)
assert.equal(permissionSetup.getAutoModeUnavailableReason(), 'circuit-breaker')
const r1 = permissionSetup.initialPermissionModeFromCLI({ permissionModeCli: 'auto', dangerouslySkipPermissions: false })
assert.equal(r1.mode, 'default', 'circuit-broken blocks --permission-mode auto')

gbOverride({ tengu_auto_mode_config: { enabled: 'opt-in' } })
state.setMainLoopModelOverride('claude-sonnet-4-6')
assert.equal(permissionSetup.getAutoModeEnabledState(), 'opt-in')
assert.equal(permissionSetup.hasAutoModeOptInAnySource(), false)
// opt-in: verifyAutoModeGateAccess carousel unavailable without opt-in
{
  const v = await permissionSetup.verifyAutoModeGateAccess({ ...Tool.getEmptyToolPermissionContext() }, false)
  assert.equal(v.updateContext({ ...Tool.getEmptyToolPermissionContext() }).isAutoModeAvailable, false)
}
// with opt-in flag, carousel available
autoModeState.setAutoModeFlagCli(true)
{
  const v = await permissionSetup.verifyAutoModeGateAccess({ ...Tool.getEmptyToolPermissionContext() }, false)
  assert.equal(v.updateContext({ ...Tool.getEmptyToolPermissionContext() }).isAutoModeAvailable, true)
}
autoModeState.setAutoModeFlagCli(false)

gbOverride({ tengu_auto_mode_config: { enabled: 'enabled', disableFastMode: true } })
state.setMainLoopModelOverride('claude-opus-4-6-fast')
{
  const v = await permissionSetup.verifyAutoModeGateAccess({ ...Tool.getEmptyToolPermissionContext() }, false)
  assert.equal(v.updateContext({ ...Tool.getEmptyToolPermissionContext() }).isAutoModeAvailable, false, 'disableFastMode blocks -fast models for ants')
}
state.setMainLoopModelOverride('claude-sonnet-4-6')
{
  const v = await permissionSetup.verifyAutoModeGateAccess({ ...Tool.getEmptyToolPermissionContext() }, false)
  assert.equal(v.updateContext({ ...Tool.getEmptyToolPermissionContext() }).isAutoModeAvailable, true, 'non-fast model allowed when disableFastMode set')
  const v2 = await permissionSetup.verifyAutoModeGateAccess({ ...Tool.getEmptyToolPermissionContext() }, true)
  assert.equal(v2.updateContext({ ...Tool.getEmptyToolPermissionContext() }).isAutoModeAvailable, false, 'fastMode arg trips breaker')
}
state.setMainLoopModelOverride(undefined)

gbOverride({ tengu_auto_mode_config: { allowModels: ['claude-3-5-sonnet-20241022'] } })
state.setMainLoopModelOverride('claude-3-5-sonnet-20241022')
assert.equal(permissionSetup.isAutoModeGateEnabled(), true, 'allowModels allows otherwise-unsupported model')
state.setMainLoopModelOverride(undefined)

// 3. JSONL transcript via ant env
gbOverride({ tengu_auto_mode_config: { enabled: 'enabled' } })
state.setMainLoopModelOverride('claude-sonnet-4-6')
process.env.CLAUDE_CODE_JSONL_TRANSCRIPT = '1'
const t = yolo.buildTranscriptForClassifier(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }] } }],
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
)
assert.ok(t.includes('{"user":"hi"}'))
assert.ok(t.includes('{"Bash":"ls"}'))
delete process.env.CLAUDE_CODE_JSONL_TRANSCRIPT

// 4. forceExternalPermissions override uses external template
gbOverride({ tengu_auto_mode_config: { forceExternalPermissions: true } })
const extPrompt = await yolo.buildYoloSystemPrompt(ctx)
const externalDefaults = yolo.getDefaultExternalAutoModeRules()
assert.ok(extPrompt.includes('- Ant allow'), 'allow replaced')
assert.ok(extPrompt.includes('- Ant soft' + String.fromCharCode(10) + '- Ant deny'), 'deny replaced')
assert.ok(!extPrompt.includes('<user_allow_rules_to_replace>'))
assert.ok(!extPrompt.includes('<user_deny_rules_to_replace>'))
assert.ok(!extPrompt.includes('<user_environment_to_replace>'))
assert.ok(!extPrompt.includes(externalDefaults.allow[0]), 'default allow rule replaced')
assert.ok(!extPrompt.includes(externalDefaults.soft_deny[0]), 'default deny rule replaced')
assert.ok(extPrompt.includes(externalDefaults.environment[0]), 'default environment kept')

// 5. two-stage XML classifier (fast, then thinking)
gbOverride({ tengu_auto_mode_config: { enabled: 'enabled' } })
process.env.CLAUDE_CODE_TWO_STAGE_CLASSIFIER = 'fast'
mode = 'xml'
xmlText = '<block>no</block>'
requests = []
let r = await yolo.classifyYoloAction(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }],
  yolo.formatActionForClassifier('Bash', { command: 'ls' }),
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
  ctx,
  new AbortController().signal,
)
assert.equal(r.shouldBlock, false)
assert.equal(r.reason, 'Allowed by fast classifier')
assert.equal(r.stage, 'fast')
assert.equal(requests.length, 1)
assert.equal(requests[0].max_completion_tokens, 256)

xmlText = '<block>yes</block><reason>deletes files</reason>'
r = await yolo.classifyYoloAction(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }],
  yolo.formatActionForClassifier('Bash', { command: 'rm -rf /' }),
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
  ctx,
  new AbortController().signal,
)
assert.equal(r.shouldBlock, true)
assert.equal(r.reason, 'deletes files')

xmlText = 'garbage no tags'
r = await yolo.classifyYoloAction(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }],
  yolo.formatActionForClassifier('Bash', { command: 'rm -rf /' }),
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
  ctx,
  new AbortController().signal,
)
assert.equal(r.shouldBlock, true)
assert.match(r.reason, /Classifier stage 1 unparseable - blocking for safety/)

// thinking mode: stage2 only
process.env.CLAUDE_CODE_TWO_STAGE_CLASSIFIER = 'thinking'
requests = []
xmlText = '<thinking>careful</thinking><block>yes</block><reason>unsafe write</reason>'
r = await yolo.classifyYoloAction(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }],
  yolo.formatActionForClassifier('Bash', { command: 'rm -rf /' }),
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
  ctx,
  new AbortController().signal,
)
assert.equal(r.shouldBlock, true)
assert.equal(r.reason, 'unsafe write')
assert.equal(requests.length, 1, 'thinking mode skips stage 1')
assert.equal(requests[0].max_completion_tokens, 4096)

// 'both' mode (default via true): stage1 blocks -> escalate to stage2
process.env.CLAUDE_CODE_TWO_STAGE_CLASSIFIER = '1'
let callIdx = 0
mode = 'xml'
requests = []
// stage1 returns yes, stage2 returns no -> allowed
xmlText = '<block>yes</block>'
const origRespond = server.listeners('request')[0]
server.removeAllListeners('request')
server.on('request', (req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(body)
    callIdx++
    const text = callIdx === 1 ? '<block>yes</block>' : '<block>no</block>'
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-both', object: 'chat.completion', model: 'openhop/deepseek-v4.1-flash-free',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }))
  })
})
r = await yolo.classifyYoloAction(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }],
  yolo.formatActionForClassifier('Bash', { command: 'ls' }),
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
  ctx,
  new AbortController().signal,
)
assert.equal(r.shouldBlock, false)
assert.equal(requests.length, 2, 'stage1 yes escalates to stage2')
assert.equal(r.stage, 'thinking')

// 6. GrowthBook tengu_auto_mode_config.model is ignored: the classifier uses
// the current session model at low reasoning effort.
gbOverride({ tengu_auto_mode_config: { enabled: 'enabled', model: 'claude-opus-4-6[1m]', twoStageClassifier: true } })
state.setMainLoopModelOverride('openhop/deepseek-v4.1-flash-free')
requests = []
callIdx = 5
r = await yolo.classifyYoloAction(
  [{ type: 'user', message: { role: 'user', content: 'hi' } }],
  yolo.formatActionForClassifier('Bash', { command: 'ls' }),
  [{ name: 'Bash', aliases: [], toAutoClassifierInput: (i) => i.command }],
  ctx,
  new AbortController().signal,
)
assert.equal(r.model, 'openhop/deepseek-v4.1-flash-free', 'GB model ignored; session model used')
assert.equal(r.shouldBlock, false)
assert.equal(requests.length, 1)
assert.notEqual(requests[0].model, 'claude-opus-4-6')
assert.equal(requests[0].model, 'deepseek-v4.1-flash-free')
assert.equal(requests[0].reasoning_effort, 'low', 'classifier uses low reasoning effort')

server.close()
console.log('ANT_OK')
`,
    )
    const res = spawnSync(process.execPath, ['--feature=TRANSCRIPT_CLASSIFIER', child], {
      cwd: resolve(here, '../..'),
      env: { ...process.env, USER_TYPE: 'ant' },
      encoding: 'utf8',
    })
    if (res.status !== 0 || !res.stdout.includes('ANT_OK')) {
      console.error(res.stdout)
      console.error(res.stderr)
      throw new Error('ant-only child test failed')
    }
  }
  pass('ant-only child scenarios + two-stage XML classifier')

  console.log(`\nAll ${passed} auto-mode test groups passed.`)
} finally {
  const closed = new Promise<void>((r) => server.close(() => r()))
  ;(server as any).closeAllConnections?.()
  await closed
  rmSync(scratch, { recursive: true, force: true })
}
