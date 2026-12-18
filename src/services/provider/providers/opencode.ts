import { DEFAULT_HTTP_APIS, type ProviderDefinition } from './types.js'

/** OpenCode's inference gateway, serving each language API under its own path. */
export const opencode: ProviderDefinition = {
  id: 'opencode',
  name: 'OpenCode',
  baseURL: 'https://opencode.ai/inference',
  auth: { env: ['OPENCODE_API_KEY'], header: 'authorization' },
  apis: DEFAULT_HTTP_APIS,
  supportsStreamOptions: true,
  freeEligible: true,
  apiPaths: {
    'chat-completions': '/openai/v1',
    responses: '/openai/v1',
    'mistral-chat': '/openai/v1',
    messages: '/anthropic/v1',
    'generate-content': '/google/v1beta',
    interactions: '/google/v1beta',
  },
}
