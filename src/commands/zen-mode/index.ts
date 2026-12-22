import type { Command } from '../../commands.js'

const zenMode = {
  type: 'local-jsx',
  name: 'zen-mode',
  description:
    'Toggle zen mode: group tool calls into summaries (default OFF); turn ON to group them, OFF to show tool calls normally',
  argumentHint: '[on|off]',
  immediate: true,
  load: () => import('./zenMode.js'),
} satisfies Command

export default zenMode
