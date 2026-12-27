// Runtime discovery for the local 9Router AI routing proxy.
// 9Router serves an OpenAI-compatible `/v1/models` endpoint (default
// `http://localhost:20128/v1`) and requires no `/connect` sign-in.

import type { OpenCodeCatalogModel } from './catalogSync.js'
import type { OpenCodeProviderConfig } from './config.js'
import {
  NINEROUTER_DEFAULT_BASE_URL,
  NINEROUTER_PROVIDER_ID,
} from './providers/ninerouter.js'
import { hasPath } from './route/endpoint.js'

export { NINEROUTER_DEFAULT_BASE_URL, NINEROUTER_PROVIDER_ID }

const DEFAULT_TIMEOUT_MS = 2_000
const CACHE_TTL_MS = 10_000
const DEFAULT_CONTEXT_LIMIT = 128_000
const DEFAULT_OUTPUT_LIMIT = 16_384

export type NineRouterStatus =
  | 'unknown'
  | 'checking'
  | 'running'
  | 'offline'
  | 'auth-error'
  | 'error'

export interface NineRouterDiscoveryState {
  status: NineRouterStatus
  baseURL: string
  models: Record<string, OpenCodeCatalogModel>
  modelOwners: Record<string, string>
  checkedAt: number
  error?: string
}

let state: NineRouterDiscoveryState = {
  status: 'unknown',
  baseURL: NINEROUTER_DEFAULT_BASE_URL,
  models: {},
  modelOwners: {},
  checkedAt: 0,
}
let inflight: Promise<NineRouterDiscoveryState> | undefined
let inflightBaseURL: string | undefined

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function configuredBaseURL(provider: OpenCodeProviderConfig | undefined): string | undefined {
  if (!provider || provider.untrustedEndpoint === true) return undefined
  const settings = {
    ...(provider.options ?? {}),
    ...(provider.settings ?? {}),
  } as Record<string, any>
  const top = provider as unknown as Record<string, any>
  const candidate =
    top.baseURL ?? top.baseUrl ?? settings.baseURL ?? settings.baseUrl ?? settings.endpoint
  if (typeof candidate === 'string' && candidate.trim()) {
    return trimTrailingSlash(candidate.trim())
  }
  return undefined
}

export function getNineRouterBaseURL(provider?: OpenCodeProviderConfig): string {
  const envUrl = process.env.NINEROUTER_BASE_URL?.trim()
  if (envUrl) return trimTrailingSlash(envUrl)
  const configured = configuredBaseURL(provider)
  if (configured) return configured
  return NINEROUTER_DEFAULT_BASE_URL
}

export function getNineRouterModelsURL(baseURL: string): string {
  const trimmed = trimTrailingSlash(baseURL)
  if (trimmed.endsWith('/models')) return trimmed
  if (trimmed.endsWith('/v1')) return `${trimmed}/models`
  if (hasPath(trimmed)) return `${trimmed}/models`
  return `${trimmed}/v1/models`
}

/**
 * Chat-completions URL derived from the models URL. Used for the lightweight
 * auth probe: 9Router checks `requireApiKey` before validating the body, so an
 * empty `{}` body returns 401 when a key is required and 400 "Missing model"
 * when auth is open — no inference ever runs.
 */
export function getNineRouterChatURL(modelsURL: string): string {
  const trimmed = trimTrailingSlash(modelsURL)
  const root = trimmed.endsWith('/models') ? trimmed.slice(0, -'/models'.length) : trimmed
  return `${root}/chat/completions`
}

function resolveOptionalApiKey(
  provider: OpenCodeProviderConfig | undefined,
  explicitApiKey?: string,
): string | undefined {
  if (explicitApiKey && explicitApiKey.trim()) return explicitApiKey.trim()
  if (provider?.untrusted === true && provider?.untrustedEndpoint === true) return undefined
  const envKey = process.env.NINEROUTER_API_KEY?.trim()
  if (envKey) return envKey
  const settings = {
    ...(provider?.options ?? {}),
    ...(provider?.settings ?? {}),
  } as Record<string, any>
  for (const candidate of [settings.apiKey, settings.api_key, provider?.options?.apiKey]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

function readNumber(entry: Record<string, any>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = entry[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringList(value: unknown): string[] | undefined {
  const items = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : []
  const levels = items
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  return levels.length > 0 ? levels : undefined
}

function readThinkingLevels(raw: Record<string, any>, capabilities: Record<string, any>) {
  return (
    readStringList(raw.thinking_levels) ??
    readStringList(capabilities.thinking_levels ?? capabilities.thinkingLevels)
  )
}

function capabilityFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (isRecord(value) && typeof value.supported === 'boolean') return value.supported
  return undefined
}

/**
 * 9Router's /v1/models entries carry limits both at the top level
 * (`context_length`, `max_completion_tokens`, OpenAI/OpenRouter style) and
 * nested under `capabilities` (`contextWindow`, `maxOutput`, camelCase).
 * Read both shapes so metadata stays correct across 9Router versions.
 * `max_context_length` is intentionally ignored: 9Router treats it as the
 * trained maximum, which overstates the actual loaded window.
 */
function parseNineRouterModel(id: string, raw: Record<string, any>): OpenCodeCatalogModel {
  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {}
  const modalities = isRecord(raw.modalities) ? raw.modalities : {}
  const inputModalities = Array.isArray(modalities.input) ? modalities.input : []
  const context =
    readNumber(raw, ['context_length', 'context_window']) ??
    readNumber(capabilities, [
      'contextWindow',
      'context_window',
      'contextLength',
      'context_length',
    ]) ??
    DEFAULT_CONTEXT_LIMIT
  const output =
    readNumber(raw, ['max_completion_tokens', 'max_output_tokens', 'max_tokens']) ??
    readNumber(capabilities, [
      'maxOutput',
      'max_output_tokens',
      'max_completion_tokens',
      'max_tokens',
    ]) ??
    DEFAULT_OUTPUT_LIMIT
  const input =
    readNumber(raw, ['max_input_tokens']) ?? readNumber(capabilities, ['maxInput']) ?? context
  const thinkingLevels = readThinkingLevels(raw, capabilities)
  const reasoning =
    raw.reasoning === true ||
    capabilities.reasoning === true ||
    (isRecord(capabilities.reasoning) && capabilities.reasoning.supported === true) ||
    Boolean(thinkingLevels && thinkingLevels.length > 0)
  const vision =
    raw.vision === true ||
    capabilities.vision === true ||
    (isRecord(capabilities.vision) && capabilities.vision.supported === true) ||
    inputModalities.some((m: unknown) => typeof m === 'string' && m.startsWith('image'))
  const tools =
    capabilityFlag(raw.tools) === false || capabilityFlag(capabilities.tools) === false
      ? false
      : true
  const temperature =
    capabilityFlag(raw.temperature) === false || capabilityFlag(capabilities.temperature) === false
      ? false
      : true
  const model: OpenCodeCatalogModel = {
    id,
    api: 'chat-completions',
    context,
    input,
    output,
    inputPrice: 0,
    outputPrice: 0,
    cacheReadPrice: 0,
    cacheWritePrice: 0,
    zeroCost: false,
    free: false,
    reasoning,
    ...(thinkingLevels ? { reasoningEfforts: thinkingLevels } : {}),
    ...(thinkingLevels?.includes('none') ? { reasoningToggle: true } : {}),
    tools,
    temperature,
    vision,
    reasoningField: 'reasoning_content',
  }
  return model
}

export function parseNineRouterModelsResponse(parsed: unknown): {
  models: Record<string, OpenCodeCatalogModel>
  modelOwners: Record<string, string>
} {
  const entries: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : []

  const models: Record<string, OpenCodeCatalogModel> = {}
  const modelOwners: Record<string, string> = {}

  for (const raw of entries) {
    if (typeof raw === 'string') {
      const id = raw.trim()
      if (!id) continue
      models[id] = parseNineRouterModel(id, {})
      continue
    }
    if (!isRecord(raw)) continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!id) continue
    models[id] = parseNineRouterModel(id, raw)
    const owner =
      typeof raw.owned_by === 'string' && raw.owned_by.trim()
        ? raw.owned_by.trim()
        : undefined
    if (owner) modelOwners[id] = owner
  }

  return { models, modelOwners }
}

export function getNineRouterState(): NineRouterDiscoveryState {
  return state
}

export function getNineRouterModels(): Record<string, OpenCodeCatalogModel> {
  return state.models
}

export function getNineRouterModel(modelID: string): OpenCodeCatalogModel | undefined {
  return state.models[modelID]
}

export function getNineRouterModelOwner(modelID: string): string | undefined {
  return state.modelOwners[modelID]
}

export function resetNineRouterState(): void {
  state = {
    status: 'unknown',
    baseURL: NINEROUTER_DEFAULT_BASE_URL,
    models: {},
    modelOwners: {},
    checkedAt: 0,
  }
  inflight = undefined
  inflightBaseURL = undefined
}

export interface ProbeNineRouterOptions {
  force?: boolean
  timeoutMs?: number
  baseURL?: string
  apiKey?: string
  provider?: OpenCodeProviderConfig
}

export function formatNineRouterUnavailableError(
  baseURL: string,
  error: unknown,
): string {
  const message = error instanceof Error ? error.message : String(error)
  return `9Router is not reachable at ${baseURL}. Make sure 9router is running (${message}).`
}

export async function probeNineRouterModels(
  options: ProbeNineRouterOptions = {},
): Promise<NineRouterDiscoveryState> {
  const baseURL = trimTrailingSlash(
    options.baseURL?.trim() || getNineRouterBaseURL(options.provider),
  )
  const force = options.force === true
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const now = Date.now()

  if (
    !force &&
    state.baseURL === baseURL &&
    state.checkedAt > 0 &&
    now - state.checkedAt < CACHE_TTL_MS &&
    state.status !== 'unknown'
  ) {
    return state
  }

  if (inflight && inflightBaseURL === baseURL && !force) {
    return inflight
  }

  const modelsURL = getNineRouterModelsURL(baseURL)
  const apiKey = resolveOptionalApiKey(options.provider, options.apiKey)
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'vapecode-cli',
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`

  state = {
    ...state,
    status: 'checking',
    baseURL,
    error: undefined,
  }

  const promise = (async (): Promise<NineRouterDiscoveryState> => {
    try {
      const response = await fetch(modelsURL, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.status === 401 || response.status === 403) {
        const next: NineRouterDiscoveryState = {
          status: 'auth-error',
          baseURL,
          models: {},
          modelOwners: {},
          checkedAt: Date.now(),
          error: 'Set NINEROUTER_API_KEY or providers.9router.options.apiKey',
        }
        state = next
        return next
      }
      if (!response.ok) {
        const next: NineRouterDiscoveryState = {
          status: 'error',
          baseURL,
          models: {},
          modelOwners: {},
          checkedAt: Date.now(),
          error: `HTTP ${response.status} from ${modelsURL}`,
        }
        state = next
        return next
      }
      const parsed = await response.json()
      const { models, modelOwners } = parseNineRouterModelsResponse(parsed)
      // `/v1/models` answers without a key even when `requireApiKey` is on, so
      // check the inference endpoint with an invalid body instead of guessing
      // from the model list. 401/403 means the key is required or rejected;
      // any other status (400 "Missing model") means the endpoint is open.
      let authError: string | undefined
      try {
        const probe = await fetch(getNineRouterChatURL(modelsURL), {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (probe.status === 401 || probe.status === 403) {
          authError = apiKey
            ? '9Router rejected the API key. Run /connect 9router or update NINEROUTER_API_KEY.'
            : '9Router requires an API key. Run /connect 9router or set NINEROUTER_API_KEY.'
        }
      } catch {
        // A failed probe does not hide an otherwise reachable router.
      }
      if (authError) {
        const next: NineRouterDiscoveryState = {
          status: 'auth-error',
          baseURL,
          models,
          modelOwners,
          checkedAt: Date.now(),
          error: authError,
        }
        state = next
        return next
      }
      const next: NineRouterDiscoveryState = {
        status: 'running',
        baseURL,
        models,
        modelOwners,
        checkedAt: Date.now(),
      }
      state = next
      return next
    } catch (error: any) {
      const next: NineRouterDiscoveryState = {
        status: 'offline',
        baseURL,
        models: {},
        modelOwners: {},
        checkedAt: Date.now(),
        error: error?.message ?? String(error),
      }
      state = next
      return next
    } finally {
      if (inflight === promise) {
        inflight = undefined
        inflightBaseURL = undefined
      }
    }
  })()

  inflight = promise
  inflightBaseURL = baseURL
  return promise
}
