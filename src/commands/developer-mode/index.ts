import type { Command } from '../../commands.js'

const developerMode = {
  type: 'local',
  name: 'developer-mode',
  description:
    'Toggle developer mode: expand tool output and results instead of grouping tool calls',
  argumentHint: '[on|off]',
  supportsNonInteractive: false,
  load: () => import('./developerMode.js'),
} satisfies Command

export default developerMode
