import type { ProviderDefinition } from './types.js'

/** OpenRouter, authenticated by bearer token (`OPENROUTER_API_KEY`). */
export const openrouter: ProviderDefinition = {
  id: 'openrouter',
  name: 'OpenRouter',
  baseURL: 'https://openrouter.ai/api/v1',
  auth: { env: ['OPENROUTER_API_KEY'], header: 'authorization' },
  apis: ['chat-completions', 'responses'],
}
