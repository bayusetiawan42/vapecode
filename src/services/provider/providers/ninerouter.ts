import type { ProviderDefinition } from './types.js'

export const NINEROUTER_PROVIDER_ID = '9router'
export const NINEROUTER_DEFAULT_BASE_URL = 'http://localhost:20128/v1'

/**
 * 9Router local multi-provider AI routing proxy (OpenAI-compatible).
 * Requires a running 9router service (default `http://localhost:20128/v1`,
 * override with `NINEROUTER_BASE_URL` or `providers.9router.options.baseURL`).
 * No `/connect` sign-in is required; `NINEROUTER_API_KEY` or config `apiKey`
 * is forwarded as a Bearer token when dashboard authentication is enabled.
 */
export const nineRouter: ProviderDefinition = {
  id: NINEROUTER_PROVIDER_ID,
  name: '9Router',
  baseURL: NINEROUTER_DEFAULT_BASE_URL,
  auth: { env: ['NINEROUTER_API_KEY'], header: 'authorization' },
  apis: ['chat-completions', 'messages'],
}
