import type { ProviderDefinition } from './types.js'

/** TokenRouter (OpenAI-compatible), authenticated by bearer token. */
export const tokenrouter: ProviderDefinition = {
  id: 'tokenrouter',
  name: 'TokenRouter',
  baseURL: 'https://api.tokenrouter.com/v1',
  auth: { env: ['TOKENROUTER_API_KEY'], header: 'authorization' },
  apis: ['chat-completions', 'messages'],
}
