import type { ProviderDefinition } from './types.js'

/** Anthropic, authenticated by `x-api-key` (`ANTHROPIC_API_KEY`). */
export const anthropic: ProviderDefinition = {
  id: 'anthropic',
  name: 'Anthropic',
  baseURL: 'https://api.anthropic.com/v1',
  auth: { env: ['ANTHROPIC_API_KEY'], header: 'x-api-key' },
  apis: ['messages'],
  compatibility: { maxTokensField: 'max_tokens' },
}
