import type { ProviderDefinition } from './types.js'

/**
 * Freebuff (www.codebuff.com): temp.tf email sign-in via
 * `vapecode freebuff login` stores a Codebuff CLI bearer token, which the
 * `/api/v1` endpoints accept. Chat uses the OpenAI-compatible
 * `/api/v1/chat/completions` route; session admission is handled by the
 * Freebuff request preflight.
 */
export const freebuff: ProviderDefinition = {
  id: 'freebuff',
  name: 'Freebuff (experimental)',
  baseURL: 'https://www.codebuff.com/api/v1',
  auth: { env: ['FREEBUFF_API_KEY', 'FREEBUFF_AUTH_TOKEN'], header: 'authorization' },
  apis: ['chat-completions'],
  supportsStreamOptions: false,
  freeEligible: false,
}
