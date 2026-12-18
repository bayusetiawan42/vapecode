// Auth-header style selection per language API (routing logic split out of
// `config.ts`).

import type { OpenCodeApiKind, OpenCodeAuthStyle } from '../config.js'

export function getAuthStyleForApi(api: OpenCodeApiKind): OpenCodeAuthStyle {
  if (api === 'anthropic-messages') return 'x-api-key'
  if (api === 'gemini-generate-content' || api === 'google-interactions') return 'x-goog-api-key'
  return 'bearer'
}
