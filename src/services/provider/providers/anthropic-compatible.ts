import type { ProviderDefinition } from './types.js'

/** Generic Anthropic-compatible endpoint; base URL and auth come from config/catalog. */
export const anthropicCompatible: ProviderDefinition = {
  id: 'anthropic-compatible',
  name: 'Anthropic-compatible',
  auth: { env: [], header: 'x-api-key' },
  apis: ['messages'],
  compatibility: { maxTokensField: 'max_tokens' },
}
