import type { Command } from '../../commands.js'

const yolo = {
  type: 'local',
  name: 'dangerously-bypass-permission',
  aliases: ['yolo'],
  description:
    'Toggle accept-everything mode: auto-approve every permission prompt (edits, commands, tools)',
  argumentHint: '[on|off]',
  supportsNonInteractive: false,
  load: () => import('./yolo.js'),
} satisfies Command

export default yolo
