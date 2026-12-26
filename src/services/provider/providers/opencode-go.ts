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
  baseURL: 'https://opencode.ai/inference/go/openai/v1',
  auth: { env: ['OPENCODE_API_KEY'], header: 'authorization' },
  apis: ['chat-completions', 'messages', 'responses', 'interactions'],
  catalogProviderId: 'opencode-go',
}
