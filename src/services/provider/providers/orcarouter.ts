import type { ProviderDefinition } from './types.js'

/** OrcaRouter (OpenAI-compatible), authenticated by bearer token. */
export const orcarouter: ProviderDefinition = {
  id: 'orcarouter',
  name: 'OrcaRouter',
  baseURL: 'https://api.orcarouter.ai/v1',
  auth: { env: ['ORCAROUTER_API_KEY'], header: 'authorization' },
  apis: ['chat-completions'],
}
