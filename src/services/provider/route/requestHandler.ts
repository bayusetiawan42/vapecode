import {
  getProviderEnvCandidates,
  hasOpenCodeResolvedCredentialAccess,
  resolveOpenCodeModel,
  type ResolvedOpenCodeModel,
} from '../config.js'
import { getCachedOpenCodePlanStatusSync } from '../plan.js'
import { OpenCodeAuthError, resolveOpenCodeCredential } from '../auth.js'
import { OPENCODE_USER_AGENT } from '../constants.js'
import {
  getHeader,
  mergeCustomHeaders,
  setAuthHeader,
  setOpenCodeSessionHeaders,
} from './headers.js'
import { anthropicErrorResponse, translateUpstreamError } from './errors.js'
import { openHopFetchFor, readRequestBody } from './transport.js'
import { estimateTokens, type Json } from '../protocols/shared.js'
import { handleOpenAIChatRequest } from '../protocols/openai-chat.js'
import { handleResponsesRequest } from '../protocols/openai-responses.js'
import { handleGeminiRequest } from '../protocols/gemini.js'
import { handleInteractionsRequest } from '../protocols/google-interactions.js'
import { handleMistralRequest } from '../protocols/mistral-chat.js'

function freeModelAuthMode(): 'public' | 'oauth' {
  const raw = process.env.VAPECODE_OPENCODE_FREE_AUTH?.trim().toLowerCase()
  return raw === 'oauth' ? 'oauth' : 'public'
}

async function resolveResolvedAndToken(
  requestedModel: string,
): Promise<{
  resolved: ResolvedOpenCodeModel
  token: string | undefined
  credentialSource: string
}> {
  const resolved = resolveOpenCodeModel(requestedModel)
  const credential = await resolveOpenCodeCredential({
    providerID: resolved.providerID,
    provider: resolved.provider,
    baseURL: resolved.baseURL,
  })
  // Free OpenCode models use the anonymous `public` key by default: the
  // anonymous free quota follows the egress /64 (so OpenHop rotation resets
  // it), while an OAuth token binds the quota to the account/workspace and can
  // hit the non-rotatable FreeLimitGoActiveError refusal. Explicit env/config
  // credentials are still honored; stored/connected account tokens are not.
  if (
    resolved.providerID === 'opencode' &&
    resolved.free &&
    freeModelAuthMode() === 'public' &&
    !credential.source.startsWith('env:') &&
    credential.source !== 'config'
  ) {
    return { resolved, token: 'public', credentialSource: 'opencode:public' }
  }
  return { resolved, token: credential.token, credentialSource: credential.source }
}

export async function handleMessagesRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  body: Json,
): Promise<Response> {
  const requestedModel = typeof body.model === 'string' ? body.model : ''
  let resolved: ResolvedOpenCodeModel
  let token: string | undefined
  let credentialSource: string
  try {
    const result = await resolveResolvedAndToken(requestedModel)
    resolved = result.resolved
    token = result.token
    credentialSource = result.credentialSource
  } catch (error: any) {
    if (error instanceof OpenCodeAuthError) {
      return anthropicErrorResponse(401, error.message, 'authentication_error')
    }
    return anthropicErrorResponse(500, error?.message ?? String(error), 'api_error')
  }

  const incomingHeaders = init?.headers
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

  if (resolved.providerID === 'opencode') {
    // Free models are anonymous on the OpenHop path (`opencode:public`);
    // `/connect` is only needed for the non-free / paid catalog.
    if (!resolved.free && !hasOpenCodeResolvedCredentialAccess(credentialSource)) {
      return anthropicErrorResponse(
        401,
        `Model ${resolved.displayModel} requires an OpenCode sign-in. Run /connect to sign in to OpenCode.`,
        'authentication_error',
      )
    }
    if (!resolved.free && getCachedOpenCodePlanStatusSync() === 'free') {
      return anthropicErrorResponse(
        403,
        `Model ${resolved.displayModel} requires an OpenCode paid plan. Run /connect to sign in or upgrade your OpenCode plan.`,
        'permission_error',
      )
    }
  } else if (!resolved.free && !hasOpenCodeResolvedCredentialAccess(credentialSource)) {
    const envHint = getProviderEnvCandidates(resolved.providerID, resolved.provider)[0]
    return anthropicErrorResponse(
      401,
      `Model ${resolved.displayModel} is paid. Set ${envHint} or configure credentials for provider "${resolved.providerID}".`,
      'authentication_error',
    )
  }

  if (resolved.api === 'unsupported') {
    return anthropicErrorResponse(
      400,
      `Model ${resolved.displayModel} uses an OpenCode API (${resolved.catalog?.api ?? 'unknown'}) that is not supported yet.`,
      'invalid_request_error',
    )
  }

  if (resolved.api === 'anthropic-messages') {
    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set(
      'anthropic-version',
      getHeader(incomingHeaders, 'anthropic-version') || '2023-06-01',
    )
    const beta = getHeader(incomingHeaders, 'anthropic-beta')
    if (beta) headers.set('anthropic-beta', beta)
    mergeCustomHeaders(headers, resolved.provider)
    setAuthHeader(headers, resolved, token)
    headers.set('user-agent', OPENCODE_USER_AGENT)
    setOpenCodeSessionHeaders(headers)

    const upstreamBody = {
      ...body,
      ...(resolved.provider?.body ?? {}),
      model: resolved.wireModelID,
    }
    try {
      const upstream = await openHopFetchFor(resolved, resolved.baseURL, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal,
      })
      if (!upstream.ok) return translateUpstreamError(upstream)
      return upstream
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `OpenCode request failed: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  if (resolved.api === 'openai-responses') {
    return handleResponsesRequest(body, resolved, token, signal)
  }
  if (resolved.api === 'gemini-generate-content') {
    return handleGeminiRequest(body, resolved, token, signal)
  }
  if (resolved.api === 'google-interactions') {
    return handleInteractionsRequest(body, resolved, token, signal)
  }
  if (resolved.api === 'mistral-chat') {
    return handleMistralRequest(body, resolved, token, signal)
  }

  return handleOpenAIChatRequest(body, resolved, token, signal)
}

export function createOpenCodeFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: string
    try {
      url = input instanceof Request ? input.url : String(input)
    } catch {
      url = ''
    }

    if (url.includes('/count_tokens') || url.endsWith('/count_tokens')) {
      let body: Json = {}
      try {
        body = await readRequestBody(input, init)
      } catch {
        body = {}
      }
      const tokens = estimateTokens({
        system: body.system,
        messages: body.messages,
        tools: body.tools,
      })
      return new Response(JSON.stringify({ input_tokens: tokens }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    let body: Json
    try {
      body = await readRequestBody(input, init)
    } catch (error: any) {
      return anthropicErrorResponse(
        400,
        `Invalid request body: ${error?.message ?? String(error)}`,
        'invalid_request_error',
      )
    }

    return handleMessagesRequest(input, init, body)
  }) as typeof fetch
}
