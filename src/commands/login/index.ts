import type { Command } from '../../commands.js'
import { hasAnthropicApiKeyAuth } from '../../utils/settings/auth.js'
import { isEnvTruthy } from '../../utils/settings/envUtils.js'

export default () =>
  ({
    type: 'local-jsx',
    name: 'login',
    description: hasAnthropicApiKeyAuth()
      ? 'Switch Anthropic accounts'
      : 'Sign in with your Anthropic account',
    isEnabled: () => !isEnvTruthy(process.env.DISABLE_LOGIN_COMMAND),
    load: () => import('./login.js'),
  }) satisfies Command
