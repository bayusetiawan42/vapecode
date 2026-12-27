import type { Command } from '../../commands.js'

const command = {
  name: 'tui',
  description:
    'Switch the terminal renderer: classic (default) or fullscreen (flicker-free alt-screen with virtual scroll)',
  argumentHint: '[fullscreen|classic]',
  supportsNonInteractive: false,
  type: 'local',
  load: () => import('./tui.js'),
} satisfies Command

export default command
