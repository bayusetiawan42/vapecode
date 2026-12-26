import type { ProviderDefinition } from './types.js'

/**
 * OpenCode Go — paid-plan lane on the same inference gateway. Auth reuses the
 * OpenCode account credential (OPENCODE_API_KEY, same as the `opencode`
 * provider); the Go plan itself is verified by plan.ts. Unlike the free
 * provider, Go models are NOT free-eligible, so they never enter OpenHop
 * rotation (transport plain fetch).
 */
export const opencodeGo: ProviderDefinition = {
  id: 'opencode-go',
  name: 'OpenCode Go',
  // Root only, like `opencode`: per-API routes append their own path.
  // Declaring the chat path here made Messages/Interactions resolve to
  // `.../go/openai/v1/messages` whenever no catalog base URL was present
  // (offline snapshot, user-configured base), which 404s.
  baseURL: 'https://opencode.ai/inference/go',
  auth: { env: ['OPENCODE_API_KEY'], header: 'authorization' },
  apis: ['chat-completions', 'messages', 'responses', 'interactions'],
  catalogProviderId: 'opencode-go',
  apiRoutes: {
    'chat-completions': { path: '/openai/v1' },
    messages: {
      path: '/anthropic/v1',
      auth: { header: 'x-api-key' },
      metadataKey: 'anthropic',
    },
    interactions: {
      path: '/google/v1beta',
      auth: { header: 'x-goog-api-key' },
      metadataKey: 'google',
    },
    'generate-content': {
      path: '/google/v1beta',
      auth: { header: 'x-goog-api-key' },
      metadataKey: 'google',
    },
    responses: { metadataKey: 'openai' },
  },
}
