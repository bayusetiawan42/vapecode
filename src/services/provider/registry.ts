// Declarative provider registry, modeled on OpenCode's
// `packages/ai/src/providers/*.ts` modules: each provider declares its id,
// base URL, authentication, the language APIs it serves and API compatibility
// defaults. Resolution in config.ts and routing in bridge.ts read from here
// instead of branching on provider ids.

export type ProviderLanguageApi =
  | 'chat-completions'
  | 'messages'
  | 'responses'
  | 'generate-content'
  | 'interactions'
  | 'mistral-chat'

export type ProviderAuthHeader = 'authorization' | 'x-api-key' | 'x-goog-api-key'

export interface ProviderAuthDefinition {
  env: string[]
  header: ProviderAuthHeader
}

export interface ProviderCompatibility {
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  reasoningField?: string
  strictTools?: boolean
}

export interface ProviderDefinition {
  id: string
  name: string
  /** Default host root. Undefined means the host must come from config/catalog. */
  baseURL?: string
  auth: ProviderAuthDefinition
  /** Language APIs the provider serves; first is the default. */
  apis: ProviderLanguageApi[]
  compatibility?: ProviderCompatibility
  /** Whether Chat Completions accepts `stream_options: { include_usage: true }`. */
  supportsStreamOptions?: boolean
  /**
   * Whether the provider's free models may be routed through the embedded
   * OpenHop egress gateway (OpenCode gateway entitlement behaviour).
   */
  freeEligible?: boolean
  /** models.dev provider key when it differs from the provider id. */
  catalogProviderId?: string
  /** Per-API path prefix, joined to `baseURL` (OpenCode serves each API under its own path). */
  apiPaths?: Partial<Record<ProviderLanguageApi, string>>
}

export const DEFAULT_HTTP_APIS: ProviderLanguageApi[] = [
  'chat-completions',
  'messages',
  'responses',
  'generate-content',
  'interactions',
  'mistral-chat',
]

const PROVIDERS: Record<string, ProviderDefinition> = {
  opencode: {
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
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    auth: { env: ['ANTHROPIC_API_KEY'], header: 'x-api-key' },
    apis: ['messages'],
    compatibility: { maxTokensField: 'max_tokens' },
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    auth: { env: ['OPENAI_API_KEY'], header: 'authorization' },
    apis: ['responses', 'chat-completions'],
    compatibility: { maxTokensField: 'max_completion_tokens' },
    supportsStreamOptions: true,
  },
  google: {
    id: 'google',
    name: 'Google',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    auth: {
      env: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      header: 'x-goog-api-key',
    },
    apis: ['generate-content', 'interactions'],
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    auth: { env: ['OPENROUTER_API_KEY'], header: 'authorization' },
    apis: ['chat-completions', 'responses'],
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    auth: { env: ['DEEPSEEK_API_KEY'], header: 'authorization' },
    apis: ['chat-completions'],
    compatibility: { maxTokensField: 'max_tokens', reasoningField: 'reasoning_content' },
  },
  'openai-compatible': {
    id: 'openai-compatible',
    name: 'OpenAI-compatible',
    auth: { env: [], header: 'authorization' },
    apis: ['chat-completions', 'responses'],
  },
  'anthropic-compatible': {
    id: 'anthropic-compatible',
    name: 'Anthropic-compatible',
    auth: { env: [], header: 'x-api-key' },
    apis: ['messages'],
    compatibility: { maxTokensField: 'max_tokens' },
  },
}

export const PROVIDER_REGISTRY: Readonly<Record<string, ProviderDefinition>> = PROVIDERS

/**
 * Well-known providers that a bare model id may resolve to, in priority order
 * (OpenCode first keeps existing bare-id behaviour).
 */
export const PREFERRED_PROVIDER_ORDER: string[] = [
  'opencode',
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'openrouter',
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
