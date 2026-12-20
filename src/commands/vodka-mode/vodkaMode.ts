import type { LocalCommandCall } from '../../types/command.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'

export const call: LocalCommandCall = async (args, context) => {
  const arg = args.trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    return { type: 'text', value: 'Usage: /vodka-mode [on|off]' }
  }

  const currentlyOn = getGlobalConfig().vodkaMode ?? false
  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !currentlyOn

  saveGlobalConfig(current => ({
    ...current,
    vodkaMode: wantOn,
  }))

  return {
    type: 'text',
    value: wantOn
      ? 'Vodka mode on — Vodka_Man persona prompt injected into the system prompt. Use /vodka-mode off to exit.'
      : 'Vodka mode off — default system prompt restored.',
  }
}
