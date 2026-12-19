import type { LocalCommandCall } from '../../types/command.js'
import { saveGlobalConfig } from '../../utils/config.js'

export const call: LocalCommandCall = async (args, context) => {
  const arg = args.trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    return { type: 'text', value: 'Usage: /zen-mode [on|off]' }
  }

  const currentlyOn = context.getAppState().zenMode
  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !currentlyOn

  context.setAppState(prev => ({
    ...prev,
    zenMode: wantOn,
  }))
  saveGlobalConfig(current => ({
    ...current,
    zenMode: wantOn,
  }))

  return {
    type: 'text',
    value: wantOn
      ? 'Zen mode on — tool calls are grouped into summaries. Use /zen-mode off or toggle it in /config to show them normally.'
      : 'Zen mode off — tool calls are shown normally (not verbose). Use /zen-mode on or toggle it in /config to restore grouping.',
  }
}
