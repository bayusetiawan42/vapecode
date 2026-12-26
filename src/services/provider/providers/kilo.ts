import type { ProviderDefinition } from './types.js'

/** Kilo Gateway (OpenAI-compatible), authenticated by bearer token. */
export const kilo: ProviderDefinition = {
  id: 'kilo',
  name: 'Kilo Gateway',
  baseURL: 'https://api.kilo.ai/api/gateway',
  auth: { env: ['KILO_API_KEY'], header: 'authorization' },
  apis: ['chat-completions'],
}
