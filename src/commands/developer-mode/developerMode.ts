import type { LocalCommandCall } from '../../types/command.js'
import { saveGlobalConfig } from '../../utils/config.js'

export const call: LocalCommandCall = async (args, context) => {
  const arg = args.trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    return { type: 'text', value: 'Usage: /developer-mode [on|off]' }
  }

  const currentlyOn = context.getAppState().developerMode
  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !currentlyOn

  context.setAppState(prev => ({
    ...prev,
    developerMode: wantOn,
  }))
  saveGlobalConfig(current => ({
    ...current,
    developerMode: wantOn,
  }))

  return {
    type: 'text',
    value: wantOn
      ? 'Developer mode on — tool output and results are expanded instead of grouped. Use /developer-mode off or toggle it in /config to restore grouping.'
      : 'Developer mode off — tool calls are grouped into summaries. Use /developer-mode on or toggle it in /config to expand them.',
  }
}
