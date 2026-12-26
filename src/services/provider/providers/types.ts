// Shared declarative provider types. Kept in their own module so individual
// provider definitions can import them without creating a cycle with
// `registry.ts` (which aggregates the provider modules).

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

/**
 * Per-API route override, mirroring OpenCode's `api.with()` HostSettings
 * surface that Vapecode actually consumes today. `path` is joined to the
 * provider root (or replaces it when absolute). `auth` overrides the
 * provider header for this API only. `metadataKey` is declared for parity
 * and future consumers; route query/headers are additive declarations
 * with no transport consumer yet.
 */
export interface ProviderApiRoute {
  path?: string
  auth?: { header: ProviderAuthHeader }
  metadataKey?: string
  query?: Record<string, string>
  headers?: Record<string, string>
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
  /** Per-API route overrides (`api.with()`): path, auth header, metadata. */
  apiRoutes?: Partial<Record<ProviderLanguageApi, ProviderApiRoute>>
}

export const DEFAULT_HTTP_APIS: ProviderLanguageApi[] = [
  'chat-completions',
  'messages',
  'responses',
  'generate-content',
  'interactions',
  'mistral-chat',
]
