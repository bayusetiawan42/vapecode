/**
 * Pure utility functions for MCP name normalization.
 * This file has no dependencies to avoid circular imports.
 */

// Claude.ai server names are prefixed with this string
const CLAUDEAI_SERVER_PREFIX = 'claude.ai '

/**
 * Normalize server names to be compatible with the API pattern ^[a-zA-Z0-9_-]{1,64}$
 * Replaces any invalid characters (including dots and spaces) with underscores.
 *
 * For claude.ai servers (names starting with "claude.ai "), also collapses
 * consecutive underscores and strips leading/trailing underscores to prevent
 * interference with the __ delimiter used in MCP tool names.
 */
/**
 * Per-server request timeout resolution (CCNVFA Wave 4, upstream 2.1.142/206).
 *
 * Precedence:
 *   1. Per-server `request_timeout_ms` from the server config — honored only
 *      when >= 1000ms; sub-second values are treated as config mistakes and
 *      ignored (this also avoids a 0/negative setTimeout firing instantly).
 *   2. Global MCP_TOOL_TIMEOUT env var (via getMcpToolTimeoutMs).
 *   3. The 60s MCP_REQUEST_TIMEOUT_MS transport default.
 *
 * Note the layering this feeds: the fetch-level timeout (wrapFetchWithTimeout)
 * bounds each HTTP request, while callMCPTool's own Promise.race watchdog uses
 * getMcpToolTimeoutMs() (per-server value when >= 1000ms, else the global).
 * Both now resolve through here so MCP_TOOL_TIMEOUT actually raises the
 * per-request fetch cap instead of leaving it pinned at 60s.
 */
export function getMcpRequestTimeoutMs(
  serverConfig: { request_timeout_ms?: number } | undefined | null,
  fallbackMs: number,
): number {
  const perServer = serverConfig?.request_timeout_ms
  if (
    typeof perServer === 'number' &&
    Number.isFinite(perServer) &&
    perServer >= 1000
  ) {
    return perServer
  }
  return fallbackMs
}

/** Max tool name length accepted from an MCP server (upstream 2.1.302/307). */
export const MAX_MCP_TOOL_NAME_LENGTH = 128

/**
 * Validate and sanitize one raw MCP tool entry from a `tools/list` response.
 *
 * Returns the tool (with `inputSchema` sanitized) when usable, or `null` when
 * the entry is malformed and must be dropped — one bad tool must not lose the
 * whole list (upstream 2.1.349; the wholesale ListToolsResultSchema parse
 * rejects the entire page on any single bad entry).
 *
 * Root-combinator schemas (`inputSchema` with `anyOf`/`oneOf`/`allOf` and no
 * `properties`) are passed through untouched: gateways that reject them are
 * handled by the session-scoped drop in sanitizeMcpToolListForApi (below),
 * not by discarding the tool here (upstream 2.1.326/328/330 "keep them").
 */
export function sanitizeMcpToolEntry(raw: unknown): {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
} | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const tool = raw as Record<string, unknown>
  const name = tool.name
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_MCP_TOOL_NAME_LENGTH
  ) {
    return null
  }
  const schema = sanitizeMcpInputSchema(tool.inputSchema)
  if (schema === null) {
    return null
  }
  const result: ReturnType<typeof sanitizeMcpToolEntry> = {
    name,
    inputSchema: schema,
  }
  if (typeof tool.description === 'string') {
    result.description = tool.description
  }
  if (
    tool.annotations != null &&
    typeof tool.annotations === 'object' &&
    !Array.isArray(tool.annotations)
  ) {
    result.annotations = tool.annotations as Record<string, unknown>
  }
  if (
    tool._meta != null &&
    typeof tool._meta === 'object' &&
    !Array.isArray(tool._meta)
  ) {
    result._meta = tool._meta as Record<string, unknown>
  }
  return result
}

/**
 * Sanitize one tool's `inputSchema` for forwarding to model APIs.
 *
 * - Missing/non-object schema → minimal `{type:'object',properties:{}}`.
 * - Root combinator (`anyOf`/`oneOf`/`allOf` present, no usable `properties`)
 *   → returned as-is (pass-through; see sanitizeMcpToolEntry).
 * - Otherwise coerced to an object schema: non-object `type` is reset to
 *   `'object'`, non-object `properties` dropped, non-array `required` dropped.
 *
 * Returns `null` only when the schema is present but fundamentally unusable
 * (non-object, non-null), so the caller drops just that tool.
 */
export function sanitizeMcpInputSchema(
  schema: unknown,
): Record<string, unknown> | null {
  if (schema == null) {
    return { type: 'object', properties: {} }
  }
  if (typeof schema !== 'object' || Array.isArray(schema)) {
    return null
  }
  const s = schema as Record<string, unknown>
  const hasCombinator =
    Array.isArray(s.anyOf) || Array.isArray(s.oneOf) || Array.isArray(s.allOf)
  const hasProperties =
    s.properties != null &&
    typeof s.properties === 'object' &&
    !Array.isArray(s.properties)
  if (hasCombinator && !hasProperties) {
    return s
  }
  const out: Record<string, unknown> = { ...s }
  if (out.type != null && out.type !== 'object') {
    // Declared non-object type: drop this tool (strict gateways reject
    // it; forwarding a coerced schema would also mislead the model).
    return null
  }
  if (out.type == null) {
    out.type = 'object'
  }
  if (out.properties == null || typeof out.properties !== 'object') {
    out.properties = {}
  }
  if (out.required != null && !Array.isArray(out.required)) {
    delete out.required
  }
  return out
}

/**
 * Filter a raw `tools/list` page: keep entries that sanitize cleanly, drop
 * (and count) the rest. Used by the client as the primary parse path so one
 * malformed tool never fails the whole list (upstream 2.1.349).
 */
export function extractValidMcpTools(rawTools: unknown): {
  tools: NonNullable<ReturnType<typeof sanitizeMcpToolEntry>>[]
  dropped: number
} {
  const tools: NonNullable<ReturnType<typeof sanitizeMcpToolEntry>>[] = []
  let dropped = 0
  if (!Array.isArray(rawTools)) {
    return { tools, dropped: 0 }
  }
  for (const raw of rawTools) {
    const tool = sanitizeMcpToolEntry(raw)
    if (tool) {
      tools.push(tool)
    } else {
      dropped++
    }
  }
  return { tools, dropped }
}

/**
 * Session-scoped latch: set when a gateway refuses `tool_reference`
 * (tool_search) requests. While latched, MCP tools are sent inline instead of
 * as deferred references, so a gateway that rejects tool search doesn't fail
 * every turn (upstream 2.1.314/326/328/330). Reset on process restart.
 *
 * The actual tool_search disable lives in the API layer (messages/toolToAPISchema,
 * outside Wave 4 ownership); this latch is the shared signal it polls, and
 * isMcpToolSearchDisabled() is exported for that layer to consume. The client
 * sets the latch when a tools/list or tool call error indicates a
 * tool_reference/tool_search refusal.
 */
let mcpToolSearchDisabled = false

export function disableMcpToolSearch(): void {
  mcpToolSearchDisabled = true
}

export function isMcpToolSearchDisabled(): boolean {
  return mcpToolSearchDisabled
}

export function resetMcpToolSearchDisabledForTests(): void {
  mcpToolSearchDisabled = false
}

const TOOL_SEARCH_REFUSAL_PATTERNS = [
  /tool_reference/i,
  /tool[_ -]?search/i,
  /deferred tool/i,
]

/** Heuristic: does this error text look like a gateway tool_search refusal? */
export function looksLikeToolSearchRefusal(message: string): boolean {
  return TOOL_SEARCH_REFUSAL_PATTERNS.some(p => p.test(message))
}

/**
 * Drop tools whose input schema a strict gateway would reject("JSON schema is
 * invalid" — upstream 2.1.330): schemas that still aren't plain objects after
 * sanitization (e.g. root combinators with non-array branches) are removed
 * from the API payload for this session and reported via `droppedNames` so
 * the caller can surface a note. Root-combinator schemas that are structurally
 * present pass through (see sanitizeMcpInputSchema).
 *
 * NOTE: the bridge/API layer (Wave 3 ownership) is responsible for calling
 * this on the outbound tool list; Wave 4 provides the pure function + tests.
 */
export function sanitizeMcpToolListForApi<T extends { inputJSONSchema?: unknown }>(
  tools: T[],
): { tools: T[]; droppedNames: string[] } {
  const kept: T[] = []
  const droppedNames: string[] = []
  for (const tool of tools) {
    const schema = (tool as { inputJSONSchema?: unknown }).inputJSONSchema
    if (schema == null) {
      kept.push(tool)
      continue
    }
    const sanitized = sanitizeMcpInputSchema(schema)
    if (sanitized === null) {
      droppedNames.push((tool as { name?: string }).name ?? '<unknown>')
      continue
    }
    ;(tool as { inputJSONSchema?: unknown }).inputJSONSchema = sanitized
    kept.push(tool)
  }
  return { tools: kept, droppedNames }
}

export function normalizeNameForMCP(name: string): string {
  let normalized = name.replace(/[^a-zA-Z0-9_-]/g, '_')
  if (name.startsWith(CLAUDEAI_SERVER_PREFIX)) {
    normalized = normalized.replace(/_+/g, '_').replace(/^_|_$/g, '')
  }
  return normalized
}
