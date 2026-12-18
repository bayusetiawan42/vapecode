// Endpoint construction for each language API (routing logic split out of
// `config.ts`, mirroring OpenCode's per-protocol routing modules).

import type { OpenCodeApiKind, ResolvedOpenCodeModel } from '../config.js'

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

export function mapCatalogApi(api: string | undefined): OpenCodeApiKind {
  switch (api) {
    case 'messages':
      return 'anthropic-messages'
    case 'chat-completions':
      return 'openai-chat'
    case 'responses':
      return 'openai-responses'
    case 'generate-content':
      return 'gemini-generate-content'
    case 'interactions':
      return 'google-interactions'
    case 'mistral-chat':
      return 'mistral-chat'
    default:
      return 'unsupported'
  }
}

export function resolveGoogleBase(base: string): string {
  const trimmed = trimTrailingSlash(base)
  if (trimmed.endsWith('/v1beta')) return trimmed
  if (!hasPath(trimmed)) return `${trimmed}/v1beta`
  return trimmed
}

export function hasPath(url: string): boolean {
  try {
    const pathname = new URL(url).pathname
    return pathname.length > 1 && pathname !== '/'
  } catch {
    return true
  }
}

// Non-streaming variant of a resolved endpoint. Gemini generate-content
// endpoints encode streaming in the path (`:streamGenerateContent`); strip
// `?alt=sse` and switch to `:generateContent`. Other protocol URLs are
// unchanged since they stream via the request payload.
export function nonStreamEndpoint(resolved: ResolvedOpenCodeModel): string {
  return resolved.baseURL.replace(/:streamGenerateContent(\?.*)?$/, ':generateContent')
}

export function buildEndpoint(
  baseURL: string,
  api: OpenCodeApiKind,
  wireModelID?: string,
): string {
  if (!baseURL) return ''
  const base = trimTrailingSlash(baseURL)
  if (api === 'gemini-generate-content') {
    const googleBase = resolveGoogleBase(base)
    const model = encodeURIComponent(wireModelID || '')
    return `${googleBase}/models/${model}:streamGenerateContent?alt=sse`
  }
  if (api === 'google-interactions') {
    if (base.endsWith('/interactions')) return base
    return `${resolveGoogleBase(base)}/interactions`
  }
  if (api === 'mistral-chat') {
    if (base.endsWith('/chat/completions')) return base
    if (base.endsWith('/v1')) return `${base}/chat/completions`
    if (hasPath(base)) return `${base}/chat/completions`
    return `${base}/v1/chat/completions`
  }
  if (api === 'openai-chat') {
    if (base.endsWith('/chat/completions')) return base
    if (base.endsWith('/v1')) return `${base}/chat/completions`
    if (hasPath(base)) return `${base}/chat/completions`
    return `${base}/v1/chat/completions`
  }
  if (api === 'anthropic-messages') {
    if (base.endsWith('/messages')) return base
    if (base.endsWith('/v1')) return `${base}/messages`
    if (hasPath(base)) return `${base}/messages`
    return `${base}/v1/messages`
  }
  if (api === 'openai-responses') {
    if (base.endsWith('/responses')) return base
    if (base.endsWith('/v1')) return `${base}/responses`
    if (hasPath(base)) return `${base}/responses`
    return `${base}/v1/responses`
  }
  return base
}
