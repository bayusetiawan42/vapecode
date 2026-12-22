import type { Command } from '../../commands.js'

const openhopTurbo = {
  type: 'local',
  name: 'openhop-turbo',
  description:
    'Toggle OpenHop Turbo Mode: unlimited egress rotation so free-limit errors never surface, including subagents (default ON)',
  argumentHint: '[on|off]',
  supportsNonInteractive: false,
  load: () => import('./openhopTurbo.js'),
} satisfies Command

export default openhopTurbo
