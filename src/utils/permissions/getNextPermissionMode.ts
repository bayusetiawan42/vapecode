import { feature } from 'bun:bundle'
import type { ToolPermissionContext } from '../../tools/Tool.js'
import { logForDebugging } from '../telemetry/debug.js'
import type { PermissionMode } from './PermissionMode.js'
import {
  getAutoModeUnavailableReason,
  isAutoModeGateEnabled,
  isBypassPermissionsModeDisabled,
  transitionPermissionMode,
} from './permissionSetup.js'

// Vapecode: YOLO (bypassPermissions) is offered in the Shift+Tab cycle even
// when the session was not launched with --dangerously-skip-permissions.
// The organization/settings killswitch still wins.
function canCycleToYolo(_ctx: ToolPermissionContext): boolean {
  return !isBypassPermissionsModeDisabled()
}

// Checks both the cached isAutoModeAvailable (set at startup by
// verifyAutoModeGateAccess) and the live isAutoModeGateEnabled() — these can
// diverge if the circuit breaker or settings change mid-session. The
// live check prevents transitionPermissionMode from throwing
// (permissionSetup.ts:~559), which would silently crash the shift+tab handler
// and leave the user stuck at the current mode.
function canCycleToAuto(ctx: ToolPermissionContext): boolean {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const gateEnabled = isAutoModeGateEnabled()
    const can = !!ctx.isAutoModeAvailable && gateEnabled
    if (!can) {
      logForDebugging(
        `[auto-mode] canCycleToAuto=false: ctx.isAutoModeAvailable=${ctx.isAutoModeAvailable} isAutoModeGateEnabled=${gateEnabled} reason=${getAutoModeUnavailableReason()}`,
      )
    }
    return can
  }
  return false
}

/**
 * Determines the next permission mode when cycling through modes with Shift+Tab.
 *
 * Vapecode cycle order: no mode (default) -> auto -> acceptEdits -> plan
 * -> accept everything (bypassPermissions) -> back to default. Unavailable
 * modes are skipped in place (the cycle continues to the next entry).
 */
export function getNextPermissionMode(
  toolPermissionContext: ToolPermissionContext,
  _teamContext?: { leadAgentId: string },
): PermissionMode {
  // Full cycle in order. Each entry names the mode that follows it.
  const CYCLE: Array<PermissionMode> = [
    'default',
    'auto',
    'acceptEdits',
    'plan',
    'bypassPermissions',
  ]

  const canVisit = (mode: PermissionMode): boolean => {
    switch (mode) {
      case 'auto':
        return canCycleToAuto(toolPermissionContext)
      case 'bypassPermissions':
        return canCycleToYolo(toolPermissionContext)
      default:
        return true
    }
  }

  const current =
    toolPermissionContext.mode && CYCLE.includes(toolPermissionContext.mode)
      ? toolPermissionContext.mode
      : 'default'
  const startIndex = CYCLE.indexOf(current)
  // Walk the cycle forward from the current mode, skipping unavailable
  // entries, and wrap back to default when nothing ahead is reachable.
  for (let offset = 1; offset <= CYCLE.length; offset++) {
    const candidate = CYCLE[(startIndex + offset) % CYCLE.length]!
    if (candidate === 'default') return 'default'
    if (canVisit(candidate)) return candidate
  }
  return 'default'
}

/**
 * Computes the next permission mode and prepares the context for it.
 * Handles any context cleanup needed for the target mode (e.g., stripping
 * dangerous permissions when entering auto mode).
 *
 * @returns The next mode and the context to use (with dangerous permissions stripped if needed)
 */
export function cyclePermissionMode(
  toolPermissionContext: ToolPermissionContext,
  teamContext?: { leadAgentId: string },
): { nextMode: PermissionMode; context: ToolPermissionContext } {
  const nextMode = getNextPermissionMode(toolPermissionContext, teamContext)
  let context = transitionPermissionMode(
    toolPermissionContext.mode,
    nextMode,
    toolPermissionContext,
  )
  // Vapecode: cycling into YOLO must mark bypass as available so the
  // killswitch / settings checks and the plan-mode bypass path behave the
  // same as when launched with --dangerously-skip-permissions.
  if (
    nextMode === 'bypassPermissions' &&
    !context.isBypassPermissionsModeAvailable
  ) {
    context = { ...context, isBypassPermissionsModeAvailable: true }
  }
  return { nextMode, context }
}
