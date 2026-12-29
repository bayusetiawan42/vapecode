// Declarative provider registry, modeled on OpenCode's
// `packages/ai/src/providers/*.ts` modules: each provider declares its id,
// base URL, authentication, the language APIs it serves and API compatibility
// defaults. Resolution in config.ts and routing in bridge.ts read from here
// instead of branching on provider ids.

import { PROVIDER_DEFINITIONS } from './providers/index.js'
import {
  DEFAULT_HTTP_APIS,
  type ProviderApiRoute,
  type ProviderAuthDefinition,
  type ProviderAuthHeader,
  type ProviderCompatibility,
  type ProviderDefinition,
  type ProviderLanguageApi,
} from './providers/types.js'

export {
  DEFAULT_HTTP_APIS,
  type ProviderApiRoute,
  type ProviderAuthDefinition,
  type ProviderAuthHeader,
  type ProviderCompatibility,
  type ProviderDefinition,
  type ProviderLanguageApi,
}

const PROVIDERS: Record<string, ProviderDefinition> = Object.fromEntries(
  PROVIDER_DEFINITIONS.map((definition) => [definition.id, definition]),
)

export const PROVIDER_REGISTRY: Readonly<Record<string, ProviderDefinition>> = PROVIDERS

/**
 * Well-known providers that a bare model id may resolve to, in priority order
 * (OpenCode first keeps existing bare-id behaviour).
 */
export const PREFERRED_PROVIDER_ORDER: string[] = [
  'openhop',
  'opencode',
  'opencode-go',
  'freebuff',
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'openrouter',
  'kilo',
  'zenmux',
  'orcarouter',
  'tokenrouter',
  '9router',
]

export function authStyleForHeader(header: ProviderAuthHeader): 'x-api-key' | 'bearer' | 'x-goog-api-key' {
  return header === 'authorization' ? 'bearer' : header
}

export function getRegisteredProvider(id: string): ProviderDefinition | undefined {
  return PROVIDERS[id]
}

/**
 * Resolve a provider definition for any provider id. Unknown providers get a
 * synthesized generic definition (bearer auth, `<ID>_API_KEY`, all APIs) so
 * custom/private providers keep working from config and catalog data.
 */
export function resolveProviderDefinition(id: string): ProviderDefinition {
  const registered = PROVIDERS[id]
  if (registered) return registered
  return {
    id,
    name: id,
    auth: {
      env: [`${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`],
      header: 'authorization',
    },
    apis: DEFAULT_HTTP_APIS,
  }
}

export function isRegisteredProvider(id: string): boolean {
  return id in PROVIDERS
}

export function listRegisteredProviders(): ProviderDefinition[] {
  return Object.values(PROVIDERS)
}

export function mapCatalogApiToWire(api: string | undefined): ProviderLanguageApi | undefined {
  switch (api) {
    case 'chat-completions':
    case 'messages':
    case 'responses':
    case 'generate-content':
    case 'interactions':
    case 'mistral-chat':
      return api
    default:
      return undefined
  }
}

/** models.dev provider key used to look up catalog data for a provider id. */
export function catalogProviderIdFor(providerID: string): string {
  return PROVIDERS[providerID]?.catalogProviderId ?? providerID
}
