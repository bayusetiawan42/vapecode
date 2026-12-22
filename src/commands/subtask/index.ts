import type { Command } from '../../commands.js'

/**
 * /subtask — start a fork subagent in the background (official 2.1.212:
 * `/fork` copies the session into a new background session; `/subtask`
 * launches the in-session fork inheriting the current conversation).
 * Available whether or not fork mode is on.
 */
const subtask = {
  type: 'local',
  name: 'subtask',
  description:
    'Fork the current conversation into a background subagent working on a directive',
  argumentHint: '<directive>',
  supportsNonInteractive: true,
  load: () => import('./subtask.js'),
} satisfies Command

export default subtask
