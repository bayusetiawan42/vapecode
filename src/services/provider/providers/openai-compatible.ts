import type { ProviderDefinition } from './types.js'

/** Generic OpenAI-compatible endpoint; base URL and auth come from config/catalog. */
export const openaiCompatible: ProviderDefinition = {
  id: 'openai-compatible',
  name: 'OpenAI-compatible',
  auth: { env: [], header: 'authorization' },
  apis: ['chat-completions', 'responses'],
}
