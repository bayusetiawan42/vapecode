/**
 * Subagent spawning limits (official post-2.1.88 behavior):
 *
 * - Concurrency cap (2.1.217, retuned 2.1.349): at most N subagents run at
 *   once per session — default 64, or 32 with 4 GB or less of memory.
 *   Override with CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS (positive integer).
 *   Excess spawns wait for a free slot instead of being refused; when a
 *   running agent finishes, the next waiter starts (2.1.354).
 * - Spawn-depth cap (2.1.217 off → 2.1.219 on): subagents may nest up to
 *   3 layers below the main conversation by default. Override with
 *   CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH (`1` turns nesting off). At the
 *   limit the Agent tool is withheld from the subagent's tool pool.
 *
 * Depth is measured with the existing queryTracking.depth chain: the main
 * thread is depth 0, its subagents are depth 1, and so on (see
 * createSubagentContext in utils/forkedAgent.ts).
 *
 * There is deliberately NO per-session spawn cap here: official added one
 * in 2.1.212 (200) and removed it in 2.1.224.
 */

import { totalmem } from 'os'

const FOUR_GIB = 4 * 1024 * 1024 * 1024

function parsePositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined) return undefined
  const parsed = parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** Default concurrency: 64 above 4 GB of RAM, 32 at or below (2.1.349). */
export function getDefaultMaxConcurrentSubagents(): number {
  try {
    return totalmem() > FOUR_GIB ? 64 : 32
  } catch {
    return 64
  }
}

export function getMaxConcurrentSubagents(): number {
  return (
    parsePositiveIntEnv('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS') ??
    getDefaultMaxConcurrentSubagents()
  )
}

/** Default nesting depth: 3 layers below the main conversation (2.1.219). */
export function getMaxSubagentSpawnDepth(): number {
  return parsePositiveIntEnv('CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH') ?? 3
}

/**
 * Depth of the subagent a tool call is about to spawn, given the caller's
 * queryTracking depth. Main thread (depth 0 or undefined) spawns depth 1.
 */
export function getSpawnDepthForCaller(
  callerQueryTrackingDepth: number | undefined,
): number {
  return (callerQueryTrackingDepth ?? 0) + 1
}

/**
 * Whether a caller at the given query depth may spawn another subagent
 * layer. Forks are exempt at the limit upstream (the tool errors instead
 * of being withheld) — callers handle the fork path separately.
 */
export function canSpawnAtDepth(callerQueryTrackingDepth: number | undefined): boolean {
  return getSpawnDepthForCaller(callerQueryTrackingDepth) <= getMaxSubagentSpawnDepth()
}

// --- Concurrency semaphore (defer, don't refuse) ---------------------------

let runningCount = 0
const waiters: Array<() => void> = []

export function getRunningSubagentCount(): number {
  return runningCount
}

/**
 * Acquire a concurrency slot. Resolves immediately when under the cap;
 * otherwise waits (FIFO) until a running agent finishes. The returned
 * release function must be called exactly once when the agent ends;
 * calling it more than once is a no-op.
 */
export function acquireSubagentSlot(signal?: AbortSignal): Promise<() => void> {
  return new Promise<() => void>(resolve => {
    let released = false
    const release = () => {
      if (released) return
      released = true
      runningCount = Math.max(0, runningCount - 1)
      const next = waiters.shift()
      if (next) {
        runningCount++
        next()
      }
    }

    if (signal?.aborted) {
      resolve(release)
      return
    }

    if (runningCount < getMaxConcurrentSubagents() && waiters.length === 0) {
      runningCount++
      resolve(release)
      return
    }

    const granted = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve(release)
    }
    const onAbort = () => {
      const idx = waiters.indexOf(granted)
      if (idx >= 0) waiters.splice(idx, 1)
      // Aborted while waiting: resolve with a release that does NOT touch
      // the counter (this waiter never held a slot), so the caller fails
      // fast on its cancelled run instead of hanging behind the queue —
      // and must not decrement a slot owed to a real holder.
      released = true
      resolve(release)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    waiters.push(granted)
  })
}

/** Test hook: reset module state between test cases. */
export function resetSpawnLimitsForTests(): void {
  runningCount = 0
  waiters.length = 0
}
