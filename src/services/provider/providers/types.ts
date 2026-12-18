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
