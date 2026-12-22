import type { LocalCommandCall } from '../../types/command.js'
import { isEnvTruthy } from '../../utils/settings/envUtils.js'
import {
  isBypassPermissionsModeDisabled,
  transitionPermissionMode,
} from '../../utils/permissions/permissionSetup.js'

function isRootOutsideSandbox(): boolean {
  return (
    process.platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0 &&
    process.env.IS_SANDBOX !== '1' &&
    !isEnvTruthy(process.env.CLAUDE_CODE_BUBBLEWRAP)
  )
}

export const call: LocalCommandCall = async (args, context) => {
  const arg = args.trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    return { type: 'text', value: 'Usage: /dangerously-bypass-permission [on|off]' }
  }

  const current = context.getAppState().toolPermissionContext
  const currentlyOn = current.mode === 'bypassPermissions'
  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !currentlyOn

  if (wantOn) {
    if (isBypassPermissionsModeDisabled()) {
      return {
        type: 'text',
        value:
          'Accept everything mode is disabled by settings or organization policy (permissions.disableBypassPermissionsMode).',
      }
    }
    if (isRootOutsideSandbox()) {
      return {
        type: 'text',
        value:
          'Accept everything mode cannot be enabled as root/sudo outside a sandbox container.',
      }
    }
    context.setAppState(prev => {
      const ctx = prev.toolPermissionContext
      const prepared = transitionPermissionMode(
        ctx.mode,
        'bypassPermissions',
        ctx,
      )
      return {
        ...prev,
        toolPermissionContext: {
          ...prepared,
          mode: 'bypassPermissions',
          isBypassPermissionsModeAvailable: true,
        },
      }
    })
    return {
      type: 'text',
      value:
        'Accept everything on — all permission prompts are auto-approved. Explicit ask rules and protected paths (.git, .claude, shell configs) still prompt. Use /dangerously-bypass-permission off or Shift+Tab to exit.',
    }
  }

  context.setAppState(prev => {
    const ctx = prev.toolPermissionContext
    const prepared = transitionPermissionMode(ctx.mode, 'default', ctx)
    return {
      ...prev,
      toolPermissionContext: {
        ...prepared,
        mode: 'default',
        isBypassPermissionsModeAvailable: false,
      },
    }
  })
  return { type: 'text', value: 'Accept everything off — back to default permissions.' }
}
