import type { ProviderDefinition } from './types.js'

/** DeepSeek, authenticated by bearer token (`DEEPSEEK_API_KEY`). */
export const deepseek: ProviderDefinition = {
  id: 'deepseek',
  name: 'DeepSeek',
  baseURL: 'https://api.deepseek.com/v1',
  auth: { env: ['DEEPSEEK_API_KEY'], header: 'authorization' },
  apis: ['chat-completions'],
  compatibility: { maxTokensField: 'max_tokens', reasoningField: 'reasoning_content' },
}
