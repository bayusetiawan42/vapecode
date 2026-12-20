import type { LocalCommandCall } from '../../types/command.js'
import { isVodkaModeEnabled, setVodkaModeEnabled } from './fewshot.js'

export const call: LocalCommandCall = async args => {
  const arg = args.trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    return { type: 'text', value: 'Usage: /vodka [on|off]' }
  }

  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !isVodkaModeEnabled()
  setVodkaModeEnabled(wantOn)

  return {
    type: 'text',
    value: wantOn
      ? 'Vodka mode on — Vodka_Man persona prompt injected into the system prompt. Session-only: resets to off when you exit. Use /vodka off to exit early.'
      : 'Vodka mode off — default system prompt restored.',
  }
}
