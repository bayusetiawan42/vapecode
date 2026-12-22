type Json = Record<string, any>

export function mapErrorType(status: number, upstreamType?: unknown): string {
  const normalized = typeof upstreamType === 'string' ? upstreamType.toLowerCase() : ''
  if (normalized.includes('rate') || normalized.includes('usage')) return 'rate_limit_error'
  if (normalized.includes('overload')) return 'overloaded_error'
  if (normalized.includes('auth')) return 'authentication_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'api_error'
  if (status === 400) return 'invalid_request_error'
  return 'api_error'
}

export function anthropicErrorResponse(
  status: number,
  message: string,
  type?: string,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', 'application/json')
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: type ?? mapErrorType(status),
        message,
      },
    }),
    {
      status,
      headers,
    },
  )
}

export function isUpstreamModelNotFound(status: number, parsed: any, error: any, message: string): boolean {
  if (status !== 400 && status !== 404) return false
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  if (code === 'model_not_found') return true
  const haystack = `${typeof message === 'string' ? message : ''} ${
    typeof parsed?.message === 'string' ? parsed.message : ''
  }`.toLowerCase()
  return /model_not_found|model not found|does not exist|unknown model|invalid model/.test(
    haystack,
  )
}

function isUpstreamFreeUsageLimit(
  status: number,
  rawText: string,
  parsed: any,
  error: any,
  message: string,
): boolean {
  if (status !== 429) return false
  const haystack = [
    rawText,
    typeof error?.type === 'string' ? error.type : '',
    typeof error?.code === 'string' ? error.code : '',
    typeof parsed?.type === 'string' ? parsed.type : '',
    typeof parsed?.error === 'string' ? parsed.error : '',
    typeof message === 'string' ? message : '',
  ].join(' ')
  return /free[\s_-]*(usage[\s_-]*)?limit/i.test(haystack)
}

function isGoActiveRefusalError(text: string, parsed: any, error: any): boolean {
  return (
    /freelimitgoactiveerror|go_active/i.test(
      [
        text,
        typeof error?.type === 'string' ? error.type : '',
        typeof parsed?.error?.type === 'string' ? parsed.error.type : '',
        typeof parsed?.metadata?.reason === 'string' ? parsed.metadata.reason : '',
      ].join(' '),
    )
  )
}

export async function translateUpstreamError(response: Response): Promise<Response> {
  const text = await response.text().catch(() => '')
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const error = parsed?.error ?? parsed
  let message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof parsed?.message === 'string' && parsed.message) ||
    (text && text.trim().slice(0, 2000)) ||
    `Upstream request failed with HTTP ${response.status}`
  if (isUpstreamModelNotFound(response.status, parsed, error, message)) {
    message += ' Run `vapecode models refresh` if this model was recently removed or renamed.'
  }
  const goActive = isGoActiveRefusalError(text, parsed, error)
  if (goActive) {
    if (!message.includes('OpenCode Go model')) {
      message +=
        ' This workspace has OpenCode Go; switch to an OpenCode Go model (or run /connect with a paid plan).'
    }
  } else if (
    isUpstreamFreeUsageLimit(response.status, text, parsed, error, message) &&
    !message.includes('01:05 UTC')
  ) {
    message +=
      ' The free-model quota is per network egress and resets daily around 01:05 UTC; wait and retry, switch models, or run /connect with a paid OpenCode plan for higher limits.'
  }
  const type = mapErrorType(response.status, error?.type)
  const preserved = new Headers()
  for (const name of ['x-should-retry', 'retry-after']) {
    const value = response.headers.get(name)
    if (value) preserved.set(name, value)
  }
  if (goActive && !preserved.has('x-should-retry')) {
    preserved.set('x-should-retry', 'false')
  }
  return anthropicErrorResponse(response.status, message, type, preserved)
}

export function anthropicMessageResponse(message: Json): Response {
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

export async function readNonStreamResponse<T>(
  upstream: Response,
  parse: (json: Json) => Json,
): Promise<Response> {
  if (!upstream.ok) return translateUpstreamError(upstream)
  try {
    const json = await upstream.json()
    return anthropicMessageResponse(parse(json))
  } catch (error: any) {
    return anthropicErrorResponse(
      502,
      `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
}
