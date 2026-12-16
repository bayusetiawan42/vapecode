import type { Command } from '../../commands.js'

const connect = {
  type: 'local-jsx',
  name: 'connect',
  description: 'Connect your OpenCode account (Console, Zen, or Go)',
  argumentHint: '[console|zen|go]',
  load: () => import('./connect.js'),
} satisfies Command

export default connect
