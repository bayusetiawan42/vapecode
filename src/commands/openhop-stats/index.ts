import type { Command } from '../../commands.js'

const openhopStats = {
  type: 'local-jsx',
  name: 'openhop-stats',
  description: 'Show live OpenHop egress gateway stats (requests, rotations, traffic)',
  immediate: true,
  load: () => import('./openhop-stats.js'),
} satisfies Command

export default openhopStats
