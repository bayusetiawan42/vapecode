import type { Command } from '../../commands.js'

const openhop = {
  type: 'local-jsx',
  name: 'openhop',
  description: 'Open OpenHop panel (egress stats, config, and logs)',
  immediate: true,
  argumentHint: '[--json]',
  load: () => import('./openhop.js'),
} satisfies Command

export default openhop
