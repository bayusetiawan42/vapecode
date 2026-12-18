import type { ProviderDefinition } from './types.js'

/** OpenAI, authenticated by bearer token (`OPENAI_API_KEY`). */
export const openai: ProviderDefinition = {
  id: 'openai',
  name: 'OpenAI',
  baseURL: 'https://api.openai.com/v1',
  auth: { env: ['OPENAI_API_KEY'], header: 'authorization' },
  apis: ['responses', 'chat-completions'],
  compatibility: { maxTokensField: 'max_completion_tokens' },
  supportsStreamOptions: true,
}
