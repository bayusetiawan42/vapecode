import type { Command } from '../../commands.js'

const disconnect = {
  type: 'local',
  name: 'disconnect',
  description: 'Disconnect your OpenCode account from vapecode',
  supportsNonInteractive: true,
  load: () => import('./disconnect.js'),
} satisfies Command

export default disconnect
