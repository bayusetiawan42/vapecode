import type { ProviderDefinition } from './types.js'

/** Google Generative AI (Gemini), authenticated by `x-goog-api-key`. */
export const google: ProviderDefinition = {
  id: 'google',
  name: 'Google',
  baseURL: 'https://generativelanguage.googleapis.com/v1beta',
  auth: {
    env: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    header: 'x-goog-api-key',
  },
  apis: ['generate-content', 'interactions'],
}
