/**
 * CCNVFA Wave 2 — data-loss & crash/hang guards regression tests.
 *
 * Covers (upstream versions in comments):
 *  1. Rewind two-phase restore: deletions aborted when a restore fails (2.1.331/333)
 *  2. EnterWorktree HEAD base (2.1.128); ExitWorktree live-session guard (2.1.330);
 *     removal confirm for detached/unpushed (2.1.301/304); nested-worktree refuse (2.1.346/354)
 *  3. Edit/Write refuse non-UTF-8/UTF-16 (2.1.296/299, odd-byte UTF-16LE 2.1.333);
 *     mixed CRLF/LF preservation (2.1.339); atomic-write fail-closed (2.1.354)
 *  4. Read caps: >128MB image refused (2.1.302); long-single-line clean error (2.1.208);
 *     UTF-16-without-BOM heuristic (2.1.348)
 *  5. Settings: 64-level depth cap (2.1.326); one bad hook event must not nuke file (2.1.122)
 *  6. Malformed ~/.claude.json theme/array guards (2.1.277)
 *  7. Resume: invalid-timestamp tolerance, same-UUID dedupe (2.1.326/327/330)
 *  8. Hook grandchild stdout drain grace (2.1.285); Stop-hook 8-block cap (2.1.143)
 *  9. git status ~30s bound (2.1.333–345)
 * 10. Narrow-terminal clamp >= 0 (2.1.229)
 *
 * Run: bun scripts/tests/test-ccnvfa-wave2.mts
 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = process.cwd()
let passed = 0
let failed = 0

function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed++
    console.log(`ok - ${name}`)
  } else {
    failed++
    console.log(`FAIL - ${name}${detail ? ` :: ${detail}` : ''}`)
  }
}

function src(rel: string): string {
  return readFileSync(join(root, rel), 'utf8')
}

// ---------- 1. Rewind two-phase restore (source-level) ----------
{
  const fh = src('src/utils/session/fileHistory.ts')
  const applyIdx = fh.indexOf('async function applySnapshot')
  const body = fh.slice(applyIdx, fh.indexOf('export async function checkOriginFileChanged', applyIdx))
  check('rewind: two-phase pendingDeletions present', body.includes('pendingDeletions'))
  check('rewind: restoreFailed aborts deletions', body.includes('restoreFailed') && body.includes('aborted deletions'))
  // deletions must not run inline before all restores: unlink only in phase 2
  const phase2 = body.indexOf('Phase 2: delete')
  const firstUnlink = body.indexOf('unlink(filePath)')
  check('rewind: unlink deferred to phase 2', phase2 > 0 && firstUnlink > phase2, `phase2=${phase2} unlink=${firstUnlink}`)
}

// ---------- 2. Worktree guards ----------
{
  const wt = src('src/utils/git/worktree.ts')
  check('worktree: bases on HEAD (2.1.128)', wt.includes("baseBranch = 'HEAD'") && !wt.includes('origin/${defaultBranch}'))
  check('worktree: nested refusal helper', wt.includes('findNestedWorktrees') && wt.includes('Refusing to remove'))
  check('worktree: live-session refusal in cleanup', wt.includes('getLiveSessionsInWorktree(worktreePath)'))

  const exit = src('src/tools/ExitWorktreeTool/ExitWorktreeTool.ts')
  check('exit: live-session guard (2.1.330)', exit.includes('another live session is working there'))
  check('exit: detached HEAD confirm (2.1.301/304)', exit.includes('detached HEAD state'))
  check('exit: no-upstream confirm (2.1.301/304)', exit.includes('no upstream tracking branch'))
}

// ---------- 3. Encoding / line endings / atomic write ----------
{
  const fr = src('src/utils/filePersistence/fileRead.ts')
  check('encoding: refuseNonUtf8EditTarget exported', fr.includes('export function refuseNonUtf8EditTarget'))
  check('encoding: odd-byte UTF-16LE refused', fr.includes('odd byte count'))
  check('encoding: sniffUtf16WithoutBom present', fr.includes('export function sniffUtf16WithoutBom'))

  const edit = src('src/tools/FileEditTool/FileEditTool.ts')
  check('edit: refuses non-UTF8 in validateInput', edit.includes('refuseNonUtf8EditTarget(fileBuffer, encoding)'))
  check('edit: refuses non-UTF8 in call path', edit.includes('refuseNonUtf8EditTarget(meta.rawBuffer, meta.encoding)'))

  const write = src('src/tools/FileWriteTool/FileWriteTool.ts')
  check('write: refuses non-UTF8 in validateInput', write.includes('refuseNonUtf8EditTarget(meta.rawBuffer, meta.encoding)'))

  const file = src('src/utils/filePersistence/file.ts')
  check('endings: preserveMixedLineEndings exported', file.includes('export function preserveMixedLineEndings'))
  check('atomic: no non-atomic fallback overwrite', !file.includes('Falling back to non-atomic write'))
  check('atomic: fail-closed throw', file.includes('Refusing non-atomic fallback write'))

  // functional: mixed endings preserved
  const { preserveMixedLineEndings } = await import(
    join(root, 'src/utils/filePersistence/file.ts')
  ).catch(() => ({ preserveMixedLineEndings: null as any }))
  if (preserveMixedLineEndings) {
    const raw = 'a\r\nb\nc\r\nd\n'
    const updated = 'a\nB\nc\nd\n' // LF-normalized + line 2 changed
    const out = preserveMixedLineEndings(raw, updated)
    check('endings: untouched CRLF lines keep CRLF', out === 'a\r\nB\nc\r\nd\n', JSON.stringify(out))
    const uniformOut = preserveMixedLineEndings('a\r\nb\r\n', 'a\nB\n')
    check('endings: uniform CRLF stays CRLF', uniformOut === 'a\r\nB\r\n', JSON.stringify(uniformOut))
  } else {
    console.log('skip - preserveMixedLineEndings import (module graph)')
  }
}

// ---------- 4. Read caps ----------
{
  const read = src('src/tools/FileReadTool/FileReadTool.ts')
  check('read: 128MB image refusal (2.1.302)', read.includes('128 * 1024 * 1024') && read.includes('non-regular file') === false || read.includes('is not a regular file'))
  check('read: non-regular image source refused', read.includes('!imageStats.isFile()'))

  const range = src('src/utils/filePersistence/readFileInRange.ts')
  check('read: SingleLineTooLargeError (2.1.208)', range.includes('SingleLineTooLargeError') && range.includes('MAX_SINGLE_LINE_BYTES'))

  const mod = await import(join(root, 'src/utils/filePersistence/readFileInRange.ts')).catch(() => null)
  if (mod?.readFileInRange) {
    const dir = mkdtempSync(join(tmpdir(), 'vape-wave2-'))
    const p = join(dir, 'bigline.txt')
    writeFileSync(p, 'x'.repeat(11 * 1024 * 1024))
    let threw = false
    let msg = ''
    try {
      // No maxBytes: legacy mode, where the single-line guard applies.
      // (With maxBytes set, FileTooLargeError fires first — also clean.)
      await mod.readFileInRange(p, 0, undefined, undefined)
    } catch (e: any) {
      threw = true
      msg = String(e?.message ?? e)
    }
    check('read: 11MB single line clean error', threw && msg.includes('single line'), msg.slice(0, 120))
  } else {
    console.log('skip - readFileInRange import (module graph)')
  }
}

// ---------- 5/6. Settings ----------
{
  const val = src('src/utils/settings/validation.ts')
  check('settings: MAX_SETTINGS_DEPTH = 64', val.includes('MAX_SETTINGS_DEPTH = 64'))
  check('settings: capSettingsDepth exported', val.includes('export function capSettingsDepth'))
  check('settings: filterInvalidHookEvents exported', val.includes('export function filterInvalidHookEvents'))

  const settings = src('src/utils/settings/settings.ts')
  check('settings: salvages wired into parse path', settings.includes('capSettingsDepth(data, path)') && settings.includes('filterInvalidHookEvents(data, path)'))

  const theme = src('src/utils/ui/systemTheme.ts')
  check('config: resolveThemeSetting validates (2.1.277)', theme.includes('THEME_SETTINGS') && theme.includes('getSystemThemeName()'))

  const config = src('src/utils/settings/config.ts')
  check('config: sanitizeMalformedConfigFields (2.1.277)', config.includes('sanitizeMalformedConfigFields'))
  check('config: backup verified before pruning (2.1.330)', config.includes('backup size mismatch') || config.includes('Discarding incomplete config backup'))
  check('config: no unlocked fallback save (2.1.330)', !config.includes('saveConfig(getGlobalClaudeFile(), written, DEFAULT_GLOBAL_CONFIG)\n    writeThroughGlobalConfigCache(written)\n  }\n}\n\n// Cache for global config') && config.includes('refusing unlocked fallback'))
}

// ---------- 7. Session durability ----------
{
  const ss = src('src/utils/session/sessionStorage.ts')
  check('resume: NaN timestamp tolerated', ss.includes('Number.isNaN(t)') && ss.includes('latestInvalid'))
  check('resume: same-UUID dedupe first-wins', ss.includes('if (messages.has(entry.uuid))'))
}

// ---------- 8. Hooks ----------
{
  const hooks = src('src/utils/hooks.ts')
  check('hooks: grandchild drain grace (2.1.285)', hooks.includes('grandchild holding stdout') && hooks.includes('300'))
  const query = src('src/query/query.ts')
  check('hooks: Stop 8-block cap (2.1.143)', query.includes('MAX_CONSECUTIVE_STOP_HOOK_BLOCKS = 8') && query.includes('stopHookBlockCount'))
}

// ---------- 9. git status bound ----------
{
  const git = src('src/utils/git/git.ts')
  check('git: GIT_STATUS_TIMEOUT_MS = 30s', git.includes('GIT_STATUS_TIMEOUT_MS = 30_000'))
  check('git: getIsClean fail-closed on error', git.includes('if (code !== 0) return false'))
  const ctx = src('src/context.ts')
  check('context: status timeout wired', ctx.includes('timeout: GIT_STATUS_TIMEOUT_MS'))
  check('context: failure not reported clean', ctx.includes('timed out or failed'))
}

// ---------- 10. Narrow terminal ----------
{
  const pb = src('src/components/design-system/ProgressBar.tsx')
  check('progress: width clamped >= 0 (2.1.229)', pb.includes('Math.max(0, Math.floor(t0.width)'))
  const table = src('src/components/MarkdownTable.tsx')
  check('table: separatorWidth clamped >= 0 (2.1.229)', table.includes('Math.max(0, Math.min(terminalWidth - 1, 40))'))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
