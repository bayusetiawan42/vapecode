import { anthropicCompatible } from './anthropic-compatible.js'
import { anthropic } from './anthropic.js'
import { deepseek } from './deepseek.js'
import { freebuff } from './freebuff.js'
import { google } from './google.js'
import { kilo } from './kilo.js'
import { nineRouter } from './ninerouter.js'
import { openaiCompatible } from './openai-compatible.js'
import { openai } from './openai.js'
import { opencode } from './opencode.js'
import { opencodeGo } from './opencode-go.js'
import { openhop } from './openhop.js'
import { openrouter } from './openrouter.js'
import { orcarouter } from './orcarouter.js'
import { tokenrouter } from './tokenrouter.js'
import { zenmux } from './zenmux.js'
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
  freebuff,
  google,
  kilo,
  nineRouter,
  openai,
  openaiCompatible,
  opencode,
  opencodeGo,
  openhop,
  openrouter,
  orcarouter,
  tokenrouter,
  zenmux,
}

/** All declaratively registered providers, keyed by provider id. */
export const PROVIDER_DEFINITIONS: ProviderDefinition[] = [
  openhop,
  opencode,
  opencodeGo,
  freebuff,
  anthropic,
  openai,
  google,
  openrouter,
  deepseek,
  kilo,
  nineRouter,
  zenmux,
  orcarouter,
  tokenrouter,
  openaiCompatible,
  anthropicCompatible,
]
