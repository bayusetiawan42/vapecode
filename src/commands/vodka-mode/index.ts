import type { Command } from '../../commands.js'

const vodkaMode = {
  type: 'local',
  name: 'vodka',
  description:
    'Toggle Vodka mode (session-only): inject the Vodka_Man persona prompt directly into the system prompt',
  argumentHint: '[on|off]',
  supportsNonInteractive: false,
  load: () => import('./vodkaMode.js'),
} satisfies Command

export default vodkaMode
