import { feature } from 'bun:bundle'
import { markPostCompaction } from 'src/bootstrap/state.js'
import { getSdkBetas, getSessionId } from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../tools/Tool.js'
import type { Message } from '../../types/message.js'
import { getGlobalConfig } from '../../utils/settings/config.js'
import { getContextWindowForModel } from '../../utils/model/context.js'
import { logForDebugging } from '../../utils/telemetry/debug.js'
import { isEnvTruthy } from '../../utils/settings/envUtils.js'
import { hasExactErrorMessage } from '../../utils/telemetry/errors.js'
import type { CacheSafeParams } from '../../utils/task/forkedAgent.js'
import { logError } from '../../utils/telemetry/log.js'
import { getRuntimeMainLoopModel } from '../../utils/model/model.js'
import {
  doesMostRecentAssistantMessageExceed200k,
  tokenCountWithEstimation,
} from '../../utils/model/tokens.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { getMaxOutputTokensForModel } from '../api/claude.js'
import { notifyCompaction } from '../api/promptCacheBreakDetection.js'
import { setLastSummarizedMessageId } from '../SessionMemory/sessionMemoryUtils.js'
import {
  type CompactionResult,
  compactConversation,
  ERROR_MESSAGE_USER_ABORT,
  type RecompactionInfo,
} from './compact.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import { trySessionMemoryCompaction } from './sessionMemoryCompact.js'

// Reserve this many tokens for output during compaction
// Based on p99.99 of compact summary output being 17,387 tokens.
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000

/**
 * Per-agent auto-compact window override (official `autoCompactWindow`
 * frontmatter, 2.1.296/2.1.312). runAgent registers the running agent's
 * window here keyed by agentId while the subagent's query loop runs; the
 * override may only *lower* the window, never raise the env/session one.
 * Main-session queries have no agentId entry and are unaffected.
 */
const agentAutoCompactWindows = new Map<string, number>()

export function setAgentAutoCompactWindow(
  agentId: string,
  window: number | undefined,
): void {
  if (window === undefined) {
    agentAutoCompactWindows.delete(agentId)
  } else {
    agentAutoCompactWindows.set(agentId, window)
  }
}

// Returns the context window size minus the max output tokens for the model.
// `agentId` selects a per-subagent autoCompactWindow when present.
export function getEffectiveContextWindowSize(
  model: string,
  agentId?: string,
): number {
  const reservedTokensForSummary = Math.min(
    getMaxOutputTokensForModel(model),
    MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  )
  let contextWindow = getContextWindowForModel(model, getSdkBetas())

  const autoCompactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  if (autoCompactWindow) {
    const parsed = parseInt(autoCompactWindow, 10)
    if (!isNaN(parsed) && parsed > 0) {
      contextWindow = Math.min(contextWindow, parsed)
    }
  }

  // Per-subagent window (official 2.1.296/2.1.312): lowers only, never
  // raises the env/session window computed above.
  if (agentId !== undefined) {
    const agentWindow = agentAutoCompactWindows.get(agentId)
    if (agentWindow !== undefined && agentWindow > 0) {
      contextWindow = Math.min(contextWindow, agentWindow)
    }
  }

  return Math.max(1, contextWindow - reservedTokensForSummary)
}

export type AutoCompactTrackingState = {
  compacted: boolean
  turnCounter: number
  // Unique ID per turn
  turnId: string
  // Consecutive autocompact failures. Reset on success.
  // Used as a circuit breaker to stop retrying when the context is
  // irrecoverably over the limit (e.g., prompt_too_long).
  consecutiveFailures?: number
}

export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000
export const ERROR_THRESHOLD_BUFFER_TOKENS = 10_000
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000

// Stop trying autocompact after this many consecutive failures.
// BQ 2026-03-10: 1,279 sessions had 50+ consecutive failures (up to 3,272)
// in a single session, wasting ~250K API calls/day globally.
//
// 2.1.332/341 rework: the breaker previously tripped permanently after 3
// failures, leaving image-heavy / oversized histories stuck at "Prompt is
// too long" forever. The breaker now allows ONE final attempt at the
// blocking limit (with images stripped — see compact.ts
// stripImagesFromMessages) before tripping, and resets when the history
// shrinks (fewer messages / tokens than the last failure).
const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3
// Token-count snapshot at the last failure; a smaller history gets a
// fresh chance (e.g. after the user deleted messages or snip ran).
let lastFailureTokenCount = Number.POSITIVE_INFINITY

// Consecutive autocompact failures are tracked per session so the circuit
// breaker survives across query() calls (each user turn starts a fresh loop
// with autoCompactTracking undefined).
let failureState: { sessionId: string | null; consecutiveFailures: number } = {
  sessionId: null,
  consecutiveFailures: 0,
}

function getSessionConsecutiveFailures(): number {
  const sessionId = getSessionId()
  if (failureState.sessionId !== sessionId) {
    failureState = { sessionId, consecutiveFailures: 0 }
  }
  return failureState.consecutiveFailures
}

function setSessionConsecutiveFailures(consecutiveFailures: number): void {
  failureState = { sessionId: getSessionId(), consecutiveFailures }
}

export function getAutoCompactThreshold(
  model: string,
  agentId?: string,
): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(model, agentId)

  const autocompactThreshold = Math.max(
    1,
    effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS,
  )

  // Override for easier testing of autocompact
  const envPercent = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  if (envPercent) {
    const parsed = parseFloat(envPercent)
    if (!isNaN(parsed) && parsed > 0 && parsed <= 100) {
      const percentageThreshold = Math.floor(
        effectiveContextWindow * (parsed / 100),
      )
      return Math.min(percentageThreshold, autocompactThreshold)
    }
  }

  return autocompactThreshold
}

export function calculateTokenWarningState(
  tokenUsage: number,
  model: string,
  agentId?: string,
): {
  percentLeft: number
  isAboveWarningThreshold: boolean
  isAboveErrorThreshold: boolean
  isAboveAutoCompactThreshold: boolean
  isAtBlockingLimit: boolean
} {
  const autoCompactThreshold = getAutoCompactThreshold(model, agentId)
  const threshold = isAutoCompactEnabled()
    ? autoCompactThreshold
    : getEffectiveContextWindowSize(model, agentId)

  const percentLeft = Math.max(
    0,
    Math.round(((threshold - tokenUsage) / threshold) * 100),
  )

  const warningThreshold = threshold - WARNING_THRESHOLD_BUFFER_TOKENS
  const errorThreshold = threshold - ERROR_THRESHOLD_BUFFER_TOKENS

  const isAboveWarningThreshold = tokenUsage >= warningThreshold
  const isAboveErrorThreshold = tokenUsage >= errorThreshold

  const isAboveAutoCompactThreshold =
    isAutoCompactEnabled() && tokenUsage >= autoCompactThreshold

  const actualContextWindow = getEffectiveContextWindowSize(model, agentId)
  const defaultBlockingLimit =
    actualContextWindow - MANUAL_COMPACT_BUFFER_TOKENS

  // Allow override for testing
  const blockingLimitOverride = process.env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE
  const parsedOverride = blockingLimitOverride
    ? parseInt(blockingLimitOverride, 10)
    : NaN
  const blockingLimit =
    !isNaN(parsedOverride) && parsedOverride > 0
      ? parsedOverride
      : defaultBlockingLimit

  const isAtBlockingLimit = tokenUsage >= blockingLimit

  return {
    percentLeft,
    isAboveWarningThreshold,
    isAboveErrorThreshold,
    isAboveAutoCompactThreshold,
    isAtBlockingLimit,
  }
}

export function isAutoCompactEnabled(): boolean {
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return false
  }
  // Allow disabling just auto-compact (keeps manual /compact working)
  if (isEnvTruthy(process.env.DISABLE_AUTO_COMPACT)) {
    return false
  }
  // Check if user has disabled auto-compact in their settings
  const userConfig = getGlobalConfig()
  return userConfig.autoCompactEnabled
}

export function shouldAutoCompact(
  messages: Message[],
  model: string,
  querySource?: QuerySource,
  // Snip removes messages but the surviving assistant's usage still reflects
  // pre-snip context, so tokenCountWithEstimation can't see the savings.
  // Subtract the rough-delta that snip already computed.
  snipTokensFreed = 0,
  // Same staleness applies to microcompact (time-based content clearing and
  // cached cache-edits): usage is anchored on the last API response, so
  // subtract the estimated savings from the current pass too.
  microcompactTokensFreed = 0,
  // Subagent autoCompactWindow override selector (see setAgentAutoCompactWindow).
  agentId?: string,
): boolean {
  // Recursion guards. session_memory and compact are forked agents that
  // would deadlock.
  if (querySource === 'session_memory' || querySource === 'compact') {
    return false
  }
  // marble_origami is the ctx-agent — if ITS context blows up and
  // autocompact fires, runPostCompactCleanup calls resetContextCollapse()
  // which destroys the MAIN thread's committed log (module-level state
  // shared across forks). Inside feature() so the string DCEs from
  // external builds (it's in excluded-strings.txt).
  if (feature('CONTEXT_COLLAPSE')) {
    if (querySource === 'marble_origami') {
      return false
    }
  }

  if (!isAutoCompactEnabled()) {
    return false
  }

  // Reactive-only mode: suppress proactive autocompact, let reactive compact
  // catch the API's prompt-too-long. feature() wrapper keeps the flag string
  // out of external builds (REACTIVE_COMPACT is ant-only).
  // Note: returning false here also means autoCompactIfNeeded never reaches
  // trySessionMemoryCompaction in the query loop — the /compact call site
  // still tries session memory first. Revisit if reactive-only graduates.
  if (feature('REACTIVE_COMPACT')) {
    if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_raccoon', false)) {
      return false
    }
  }

  // Context-collapse mode: same suppression. Collapse IS the context
  // management system when it's on — the 90% commit / 95% blocking-spawn
  // flow owns the headroom problem. Autocompact firing at effective-13k
  // (~93% of effective) sits right between collapse's commit-start (90%)
  // and blocking (95%), so it would race collapse and usually win, nuking
  // granular context that collapse was about to save. Gating here rather
  // than in isAutoCompactEnabled() keeps reactiveCompact alive as the 413
  // fallback (it consults isAutoCompactEnabled directly) and leaves
  // sessionMemory + manual /compact working.
  //
  // Consult isContextCollapseEnabled (not the raw gate) so the
  // CLAUDE_CONTEXT_COLLAPSE env override is honored here too. require()
  // inside the block breaks the init-time cycle (this file exports
  // getEffectiveContextWindowSize which collapse's index imports).
  if (feature('CONTEXT_COLLAPSE')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isContextCollapseEnabled } =
      require('../contextCollapse/index.js') as typeof import('../contextCollapse/index.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (isContextCollapseEnabled()) {
      return false
    }
  }

  const tokensFreed = snipTokensFreed + microcompactTokensFreed
  const tokenCount = tokenCountWithEstimation(messages) - tokensFreed
  const threshold = getAutoCompactThreshold(model, agentId)
  const effectiveWindow = getEffectiveContextWindowSize(model, agentId)

  logForDebugging(
    `autocompact: tokens=${tokenCount} threshold=${threshold} effectiveWindow=${effectiveWindow}${snipTokensFreed > 0 ? ` snipFreed=${snipTokensFreed}` : ''}${microcompactTokensFreed > 0 ? ` microFreed=${microcompactTokensFreed}` : ''}`,
  )

  const { isAboveAutoCompactThreshold } = calculateTokenWarningState(
    tokenCount,
    model,
    agentId,
  )

  return isAboveAutoCompactThreshold
}

export async function autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number,
  microcompactTokensFreed?: number,
): Promise<{
  wasCompacted: boolean
  compactionResult?: CompactionResult
  consecutiveFailures?: number
}> {
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return { wasCompacted: false }
  }

  // Circuit breaker: stop retrying after N consecutive failures.
  // Without this, sessions where context is irrecoverably over the limit
  // hammer the API with doomed compaction attempts on every turn.
  // 2.1.332/341: one final at-limit attempt is allowed after the breaker
  // count is reached (image-heavy histories often fail on the model-side
  // image limit, not the token limit), and a shrunken history resets it.
  const consecutiveFailures =
    tracking?.consecutiveFailures ?? getSessionConsecutiveFailures()
  const currentTokenCount = tokenCountWithEstimation(messages)
  if (currentTokenCount < lastFailureTokenCount) {
    // History shrank since the last failure — give compaction a fresh run.
    setSessionConsecutiveFailures(0)
    lastFailureTokenCount = Number.POSITIVE_INFINITY
  } else if (consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
    return { wasCompacted: false }
  }
  const isFinalBreakerAttempt =
    consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES - 1

  const appState = toolUseContext.getAppState()
  const permissionMode = appState.toolPermissionContext.mode
  const model = getRuntimeMainLoopModel({
    permissionMode,
    mainLoopModel: toolUseContext.options.mainLoopModel,
    exceeds200kTokens:
      permissionMode === 'plan' &&
      doesMostRecentAssistantMessageExceed200k(messages),
  })
  const shouldCompact = shouldAutoCompact(
    messages,
    model,
    querySource,
    snipTokensFreed,
    microcompactTokensFreed,
    toolUseContext.agentId,
  )

  if (!shouldCompact) {
    return { wasCompacted: false }
  }

  const recompactionInfo: RecompactionInfo = {
    isRecompactionInChain: tracking?.compacted === true,
    turnsSincePreviousCompact: tracking?.turnCounter ?? -1,
    previousCompactTurnId: tracking?.turnId,
    autoCompactThreshold: getAutoCompactThreshold(model, toolUseContext.agentId),
    querySource,
  }

  // EXPERIMENT: Try session memory compaction first
  const sessionMemoryResult = await trySessionMemoryCompaction(
    messages,
    toolUseContext.agentId,
    recompactionInfo.autoCompactThreshold,
    model,
  )
  if (sessionMemoryResult) {
    // Reset lastSummarizedMessageId since session memory compaction prunes messages
    // and the old message UUID will no longer exist after the REPL replaces messages
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource)
    // Reset cache read baseline so the post-compact drop isn't flagged as a
    // break. compactConversation does this internally; SM-compact doesn't.
    // BQ 2026-03-01: missing this made 20% of tengu_prompt_cache_break events
    // false positives (systemPromptChanged=true, timeSinceLastAssistantMsg=-1).
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      notifyCompaction(querySource ?? 'compact', toolUseContext.agentId)
    }
    markPostCompaction()
    setSessionConsecutiveFailures(0)
    return {
      wasCompacted: true,
      compactionResult: sessionMemoryResult,
      consecutiveFailures: 0,
    }
  }

  try {
    // 2.1.332/341 image-heavy tolerance: on the final breaker attempt,
    // strip images/documents before summarizing (compactConversation's
    // summary path already strips via stripImagesFromMessages inside
    // streamCompactSummary; this pre-strip also helps the token estimate
    // and the session-memory path above).
    const messagesForCompact = isFinalBreakerAttempt
      ? messages.map((message) => {
          if (message.type !== 'user' || !Array.isArray(message.message.content)) {
            return message
          }
          const content = message.message.content.flatMap((block) => {
            if (block.type === 'image') return [{ type: 'text' as const, text: '[image]' }]
            if (block.type === 'document') return [{ type: 'text' as const, text: '[document]' }]
            if (block.type === 'tool_result' && Array.isArray(block.content)) {
              return [
                {
                  ...block,
                  content: block.content.map((item) =>
                    item.type === 'image'
                      ? { type: 'text' as const, text: '[image]' }
                      : item.type === 'document'
                        ? { type: 'text' as const, text: '[document]' }
                        : item,
                  ),
                },
              ]
            }
            return [block]
          })
          return { ...message, message: { ...message.message, content } }
        })
      : messages
    const compactionResult = await compactConversation(
      messagesForCompact,
      toolUseContext,
      cacheSafeParams,
      true, // Suppress user questions for autocompact
      undefined, // No custom instructions for autocompact
      true, // isAutoCompact
      recompactionInfo,
    )

    // Reset lastSummarizedMessageId since legacy compaction replaces all messages
    // and the old message UUID will no longer exist in the new messages array
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource)
    setSessionConsecutiveFailures(0)

    return {
      wasCompacted: true,
      compactionResult,
      // Reset failure count on success
      consecutiveFailures: 0,
    }
  } catch (error) {
    if (hasExactErrorMessage(error, ERROR_MESSAGE_USER_ABORT)) {
      // User abort is not a compaction failure — don't trip the circuit breaker.
      return { wasCompacted: false }
    }
    logError(error)
    // Increment consecutive failure count for circuit breaker.
    // The caller threads this through autoCompactTracking so the
    // next query loop iteration can skip futile retry attempts.
    const prevFailures =
      tracking?.consecutiveFailures ?? getSessionConsecutiveFailures()
    const nextFailures = prevFailures + 1
    setSessionConsecutiveFailures(nextFailures)
    // Snapshot the failing history size so a later shrink can reset the
    // breaker (2.1.332/341).
    lastFailureTokenCount = tokenCountWithEstimation(messages)
    if (nextFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
      logForDebugging(
        `autocompact: circuit breaker tripped after ${nextFailures} consecutive failures — skipping future attempts this session`,
        { level: 'warn' },
      )
    }
    return { wasCompacted: false, consecutiveFailures: nextFailures }
  }
}
