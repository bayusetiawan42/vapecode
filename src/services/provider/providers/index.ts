import { anthropicCompatible } from './anthropic-compatible.js'
import { anthropic } from './anthropic.js'
import { deepseek } from './deepseek.js'
import { google } from './google.js'
import { openaiCompatible } from './openai-compatible.js'
import { openai } from './openai.js'
import { opencode } from './opencode.js'
import { openrouter } from './openrouter.js'
import type { ProviderDefinition } from './types.js'

export type {
  ProviderAuthDefinition,
  ProviderAuthHeader,
  ProviderCompatibility,
  ProviderDefinition,
  ProviderLanguageApi,
} from './types.js'
export { DEFAULT_HTTP_APIS } from './types.js'
export {
  anthropic,
  anthropicCompatible,
  deepseek,
  google,
  openai,
  openaiCompatible,
  opencode,
  openrouter,
}

/** All declaratively registered providers, keyed by provider id. */
export const PROVIDER_DEFINITIONS: ProviderDefinition[] = [
  opencode,
  anthropic,
  openai,
  google,
  openrouter,
  deepseek,
  openaiCompatible,
  anthropicCompatible,
]
