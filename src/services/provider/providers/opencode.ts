import { DEFAULT_HTTP_APIS, type ProviderDefinition } from './types.js'

/**
 * OpenCode's authenticated inference gateway (requires `/connect` or an
 * explicit `OPENCODE_API_KEY`). Serves free, `$0`, and paid models according
 * to the connected account's plan and calls OpenCode directly without OpenHop
 * egress rotation. Use the `openhop` provider for anonymous `*-free` models.
 */
export const opencode: ProviderDefinition = {
  id: 'opencode',
  name: 'OpenCode',
  baseURL: 'https://opencode.ai/inference',
  auth: { env: ['OPENCODE_API_KEY'], header: 'authorization' },
  apis: DEFAULT_HTTP_APIS,
  supportsStreamOptions: true,
  freeEligible: false,
  // Zen per-API routes, mirroring the reference `api.with()` declarations:
  // Messages and Google APIs carry their own path + auth header, Responses
  // and Mistral only a metadata key (provider root + OpenAI path fallback),
  // chat-completions needs no override.
  apiRoutes: {
    messages: {
      path: '/anthropic/v1',
      auth: { header: 'x-api-key' },
      metadataKey: 'anthropic',
    },
    'generate-content': {
      path: '/google/v1beta',
      auth: { header: 'x-goog-api-key' },
      metadataKey: 'google',
    },
    interactions: {
      path: '/google/v1beta',
      auth: { header: 'x-goog-api-key' },
      metadataKey: 'google',
    },
    responses: { metadataKey: 'openai' },
    'mistral-chat': { metadataKey: 'mistral' },
  },
}
