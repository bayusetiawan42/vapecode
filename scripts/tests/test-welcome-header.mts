// Welcome header hardening tests (CCNVFA 2026-12-24-welcome-message, ADAPT):
//  - sanitizeHeaderText: control chars / ANSI / newlines stripped, CJK kept
//  - getViewedAgentModelSetting: header names the VIEWED agent's model
//    (upstream 2.1.314/2.1.326), leader fallback otherwise
//  - announcements overflow: render cap + "N more notices hidden" line
//    (upstream 2.1.179/2.1.277-lite), hidden never counted as shown
import assert from 'node:assert/strict'

// @ts-expect-error -- runtime module under src/
const { sanitizeHeaderText, truncatePath, getProviderLabelForModel } =
  await import('../../src/utils/ui/logoV2Utils.ts')
// @ts-expect-error -- runtime module under src/
const { getViewedAgentModelSetting } = await import(
  '../../src/state/selectors.ts'
)
// @ts-expect-error -- runtime module under src/
const {
  selectAnnouncements,
  hiddenAnnouncementsCount,
  announcementsOverflowLine,
  MAX_ANNOUNCEMENTS_RENDERED,
} = await import('../../src/services/release/announcements.ts')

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

// --- sanitizeHeaderText -----------------------------------------------------

check('sanitize: ESC sequences and control chars stripped', () => {
  assert.equal(sanitizeHeaderText('a\u001b[31mred\u001b[0m'), 'ared')
  assert.equal(sanitizeHeaderText('x\u0007y\u0085z'), 'xyz')
})

check('sanitize: newlines never split the header line', () => {
  assert.equal(sanitizeHeaderText('foo\nbar\rbaz'), 'foobarbaz')
  assert.equal(sanitizeHeaderText('/tmp/\n evil'), '/tmp/ evil')
})

check('sanitize: tab becomes space, runs collapse, trimmed', () => {
  assert.equal(sanitizeHeaderText('  a\t\tb  '), 'a b')
})

check('sanitize: CJK and unicode kept intact', () => {
  assert.equal(sanitizeHeaderText('日本語/パス'), '日本語/パス')
  assert.equal(sanitizeHeaderText('café ☕'), 'café ☕')
})

check('sanitize: all-control string becomes empty', () => {
  assert.equal(sanitizeHeaderText('\u001b[2J\u0000\u001f'), '')
})

check('truncatePath on sanitized CJK stays within width budget', () => {
  const out = truncatePath(sanitizeHeaderText('日本語の長いフォルダ名/サブフォルダ'), 12)
  assert.ok(!/[\u0000-\u001F\u007F-\u009F]/.test(out), 'no control chars survive')
  assert.ok(out.length < 30, 'truncated')
})

// --- provider label (welcome header suffix) ----------------------------------

check('provider label follows the active model provider', () => {
  assert.equal(getProviderLabelForModel('openhop/deepseek-v4.1-flash-free'), 'OpenHop')
  assert.equal(getProviderLabelForModel('opencode/deepseek-v4.1-flash-free'), 'OpenCode')
  assert.equal(getProviderLabelForModel('anthropic/claude-sonnet-4-5'), 'Anthropic')
  assert.equal(getProviderLabelForModel('openai/gpt-5'), 'OpenAI')
  assert.equal(getProviderLabelForModel('google/gemini-2.5-pro'), 'Google')
  assert.equal(getProviderLabelForModel('deepseek/deepseek-chat'), 'DeepSeek')
})

check('provider label: bare free id resolves to OpenHop, empty falls back', () => {
  assert.equal(getProviderLabelForModel('deepseek-v4.1-flash-free'), 'OpenHop')
  assert.equal(getProviderLabelForModel(''), 'OpenHop')
  assert.equal(getProviderLabelForModel(undefined), 'OpenHop')
  assert.equal(getProviderLabelForModel('   '), 'OpenHop')
})

check('provider label: unknown provider id is shown as-is, no control chars', () => {
  const label = getProviderLabelForModel('my-custom-llm/some-model')
  assert.equal(label, 'my-custom-llm')
  assert.ok(!/[\u0000-\u001F\u007F-\u009F]/.test(label))
})

// --- getViewedAgentModelSetting ----------------------------------------------

const leader = {
  viewingAgentTaskId: undefined as string | undefined,
  tasks: {} as Record<string, unknown>,
  mainLoopModel: 'claude-sonnet-4-5',
  mainLoopModelForSession: null as string | null,
}

check('viewed model: leader view returns session model', () => {
  assert.equal(getViewedAgentModelSetting(leader), 'claude-sonnet-4-5')
  assert.equal(
    getViewedAgentModelSetting({ ...leader, mainLoopModelForSession: 'sess-model' }),
    'sess-model',
  )
})

check('viewed model: viewed teammate override wins over session model', () => {
  const state = {
    ...leader,
    viewingAgentTaskId: 't1',
    tasks: {
      t1: { type: 'in_process_teammate', model: 'opencode/deepseek-v4.1-flash-free' },
    },
  }
  assert.equal(getViewedAgentModelSetting(state), 'opencode/deepseek-v4.1-flash-free')
})

check('viewed model: teammate without override falls back to leader model', () => {
  const state = {
    ...leader,
    viewingAgentTaskId: 't1',
    tasks: { t1: { type: 'in_process_teammate' } },
  }
  assert.equal(getViewedAgentModelSetting(state), 'claude-sonnet-4-5')
})

check('viewed model: named (local) agent resolved model wins', () => {
  const state = {
    ...leader,
    viewingAgentTaskId: 'a1',
    tasks: { a1: { type: 'local_agent', model: 'openai/gpt-5' } },
  }
  assert.equal(getViewedAgentModelSetting(state), 'openai/gpt-5')
})

check('viewed model: stale task id falls back to leader, never throws', () => {
  const state = { ...leader, viewingAgentTaskId: 'gone', tasks: {} }
  assert.equal(getViewedAgentModelSetting(state), 'claude-sonnet-4-5')
  const empty = {
    viewingAgentTaskId: undefined,
    tasks: {},
    mainLoopModel: null,
    mainLoopModelForSession: null,
  }
  assert.equal(getViewedAgentModelSetting(empty), undefined)
})

// --- announcements overflow ---------------------------------------------------

function ann(id: string, priority = 0) {
  return { id, priority, maxShows: 99, once: false, body: [`body ${id}`] }
}

check('overflow: render cap is 1, hidden count scales', () => {
  assert.equal(MAX_ANNOUNCEMENTS_RENDERED, 1)
  assert.equal(hiddenAnnouncementsCount([]), 0)
  assert.equal(hiddenAnnouncementsCount([ann('a')]), 0)
  assert.equal(hiddenAnnouncementsCount([ann('a'), ann('b')]), 1)
  assert.equal(hiddenAnnouncementsCount([ann('a'), ann('b'), ann('c')]), 2)
})

check('overflow: line wording matches upstream 2.1.277', () => {
  assert.equal(announcementsOverflowLine(0), '')
  assert.equal(announcementsOverflowLine(1), '1 more notice hidden')
  assert.equal(announcementsOverflowLine(3), '3 more notices hidden')
})

check('select: still caps selection at 3 (render cap applies on top)', () => {
  const all = [ann('a', 1), ann('b', 2), ann('c', 3), ann('d', 4), ann('e', 5)]
  const selected = selectAnnouncements(all, {
    version: '0.5.12',
    today: '2026-12-24',
    seen: {},
  })
  assert.equal(selected.length, 3)
  assert.equal(selected[0]!.id, 'e', 'highest priority first')
  assert.equal(hiddenAnnouncementsCount(selected), 2)
})

await checkChain
console.log(`\n${passed} checks passed`)
if (process.exitCode) process.exit(1)
