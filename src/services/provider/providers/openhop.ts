import { DEFAULT_HTTP_APIS, type ProviderDefinition } from './types.js'

export const OPENHOP_PROVIDER_ID = 'openhop'

/**
 * OpenHop — anonymous free-model lane for OpenCode's inference gateway.
 * Serves only `*-free` models using the `public` key (no `/connect` needed)
 * and routes through the embedded OpenHop egress gateway so rate-limit
 * rotation stays isolated from authenticated `opencode` account traffic.
 */
export const openhop: ProviderDefinition = {
  id: OPENHOP_PROVIDER_ID,
  name: 'OpenHop',
  baseURL: 'https://opencode.ai/inference',
  auth: { env: [], header: 'authorization' },
  apis: DEFAULT_HTTP_APIS,
  supportsStreamOptions: true,
  freeEligible: true,
  catalogProviderId: 'opencode',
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
