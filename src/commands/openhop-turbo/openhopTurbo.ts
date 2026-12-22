import type { LocalCommandCall } from '../../types/command.js'
import { saveGlobalConfig } from '../../utils/settings/config.js'

export const call: LocalCommandCall = async (args, context) => {
  const arg = args.trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    return { type: 'text', value: 'Usage: /openhop-turbo [on|off]' }
  }

  const currentlyOn = context.getAppState().openhopTurboMode
  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !currentlyOn

  context.setAppState(prev => ({
    ...prev,
    openhopTurboMode: wantOn,
  }))
  saveGlobalConfig(current => ({
    ...current,
    openhopTurboMode: wantOn,
  }))

  return {
    type: 'text',
    value: wantOn
      ? 'OpenHop Turbo Mode on — free-limit errors rotate egress with no limits (including subagents and the auto-mode classifier) so long tasks can keep going 24/7. Use /openhop-turbo off or toggle it in /config to restore the rotation cap.'
      : 'OpenHop Turbo Mode off — free-limit errors use the normal rotation cap. Use /openhop-turbo on or toggle it in /config to restore unlimited rotation.',
  }
}
