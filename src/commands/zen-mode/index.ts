import type { Command } from '../../commands.js'

const zenMode = {
  type: 'local',
  name: 'zen-mode',
  description:
    'Toggle zen mode: group tool calls into summaries (default ON); turn OFF to show tool calls normally',
  argumentHint: '[on|off]',
  supportsNonInteractive: false,
  load: () => import('./zenMode.js'),
} satisfies Command

export default zenMode
