/**
 * Per-agent prompt-cache TTL registry (official `experimental.cacheTtl`
 * frontmatter, 2.1.248, and the `promptCacheTtl` / `subagentPromptCacheTtl`
 * settings, 2.1.243).
 *
 * runAgent registers the running agent's TTL keyed by agentId for the
 * duration of its query loop; `getCacheControl` in services/api/claude.ts
 * consults it when building Anthropic `cache_control` blocks. OpenAI/
 * Gemini/etc. protocols have no cache-TTL concept and ignore this — the
 * field is still parsed so frontmatter written for official Claude Code
 * behaves identically in vapecode's Anthropic-compatible path.
 *
 * Precedence (highest first): per-agent `experimental.cacheTtl` >
 * `subagentPromptCacheTtl` setting > `promptCacheTtl` setting. A subagent
 * without its own TTL falls back to the subagent setting, then the session
 * setting.
 */

export type CacheTtl = '5m' | '1h'

const agentCacheTtls = new Map<string, CacheTtl>()

type CacheTtlSettings = {
  promptCacheTtl?: CacheTtl
  subagentPromptCacheTtl?: CacheTtl
}

function readCacheTtlSettings(): CacheTtlSettings {
  try {
    // Lazy require: settings/types pulls in a large graph; this module is
    // imported by services/api/claude.ts on the hot path.
    const { getInitialSettings } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/settings/settings.js') as typeof import('../../utils/settings/settings.js')
    const settings = getInitialSettings() as CacheTtlSettings
    return {
      promptCacheTtl:
        settings.promptCacheTtl === '5m' || settings.promptCacheTtl === '1h'
          ? settings.promptCacheTtl
          : undefined,
      subagentPromptCacheTtl:
        settings.subagentPromptCacheTtl === '5m' ||
        settings.subagentPromptCacheTtl === '1h'
          ? settings.subagentPromptCacheTtl
          : undefined,
    }
  } catch {
    return {}
  }
}

export function setAgentCacheTtl(
  agentId: string,
  ttl: CacheTtl | undefined,
): void {
  if (ttl === undefined) {
    agentCacheTtls.delete(agentId)
  } else {
    agentCacheTtls.set(agentId, ttl)
  }
}

/**
 * Effective TTL for a running agent: its own frontmatter TTL, else the
 * subagentPromptCacheTtl setting, else promptCacheTtl. Returns undefined
 * when nothing is configured (caller falls back to its default policy).
 */
export function getAgentCacheTtl(agentId: string): CacheTtl | undefined {
  const own = agentCacheTtls.get(agentId)
  if (own !== undefined) return own
  const settings = readCacheTtlSettings()
  return settings.subagentPromptCacheTtl ?? settings.promptCacheTtl
}

/** Effective TTL for the main session (no agent). Settings only. */
export function getSessionCacheTtl(): CacheTtl | undefined {
  return readCacheTtlSettings().promptCacheTtl
}
