import type { ProviderDefinition } from './types.js'

/** ZenMux (OpenAI-compatible), authenticated by bearer token. */
export const zenmux: ProviderDefinition = {
  id: 'zenmux',
  name: 'ZenMux',
  baseURL: 'https://zenmux.ai/api/v1',
  auth: { env: ['ZENMUX_API_KEY'], header: 'authorization' },
  apis: ['chat-completions', 'messages', 'responses'],
}
