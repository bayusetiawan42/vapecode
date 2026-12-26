export const OPENCODE_CONSOLE_SERVER = 'https://opencode.ai/console'
export const OPENCODE_CLIENT_ID = 'opencode-cli'
// The free-model gateway checks the OpenCode User-Agent version and rejects
// older/unknown clients with HTTP 426 UpgradeRequired. Resolution order:
// explicit env override -> minimum version learned from a gateway 426
// (setDiscoveredOpenCodeUserAgent, monotonic: a later lower claim cannot
// downgrade it) -> shipped fallback below. Callers must use
// resolveOpenCodeUserAgent() at request time; a module-level const would
// freeze the import-time version and ignore everything learned later.
const FALLBACK_OPENCODE_USER_AGENT_VERSION = '2.5.1'
let discoveredOpenCodeUserAgentVersion: string | undefined

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function setDiscoveredOpenCodeUserAgent(version: string | undefined): void {
  const trimmed = version?.trim()
  if (!trimmed || !/^\d+\.\d+\.\d+$/.test(trimmed)) return
  // Monotonic: never learn a version below the shipped fallback, and
  // never downgrade below an already-learned floor.
  if (compareSemver(trimmed, FALLBACK_OPENCODE_USER_AGENT_VERSION) < 0) return
  if (
    discoveredOpenCodeUserAgentVersion &&
    compareSemver(trimmed, discoveredOpenCodeUserAgentVersion) < 0
  ) {
    return
  }
  discoveredOpenCodeUserAgentVersion = trimmed
}

export function resolveOpenCodeUserAgent(): string {
  const override = process.env.VAPECODE_OPENCODE_USER_AGENT?.trim()
  if (override) return override
  if (discoveredOpenCodeUserAgentVersion) {
    return `opencode/latest/${discoveredOpenCodeUserAgentVersion}/cli`
  }
  return `opencode/latest/${FALLBACK_OPENCODE_USER_AGENT_VERSION}/cli`
}
export const OPENCODE_CONNECT_FILE = 'vapecode-auth.json'
