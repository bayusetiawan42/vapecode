export const OPENCODE_CONSOLE_SERVER = 'https://opencode.ai/console'
export const OPENCODE_CLIENT_ID = 'opencode-cli'
// The free-model gateway checks the OpenCode User-Agent version and rejects
// older/unknown clients with HTTP 426 UpgradeRequired. Resolution order:
// explicit env override -> minimum version discovered from upstream feeds
// (set via setDiscoveredOpenCodeUserAgent during catalog refresh) ->
// shipped fallback below. The fallback tracks the newest OpenCode release
// the catalog knows about; bumping it is a one-line change here.
const FALLBACK_OPENCODE_USER_AGENT_VERSION = '2.5.1'
let discoveredOpenCodeUserAgentVersion: string | undefined

export function setDiscoveredOpenCodeUserAgent(version: string | undefined): void {
  const trimmed = version?.trim()
  if (trimmed && /^\d+\.\d+\.\d+/.test(trimmed)) {
    discoveredOpenCodeUserAgentVersion = trimmed
  }
}

export function resolveOpenCodeUserAgent(): string {
  const override = process.env.VAPECODE_OPENCODE_USER_AGENT?.trim()
  if (override) return override
  if (discoveredOpenCodeUserAgentVersion) {
    return `opencode/latest/${discoveredOpenCodeUserAgentVersion}/cli`
  }
  return `opencode/latest/${FALLBACK_OPENCODE_USER_AGENT_VERSION}/cli`
}

export const OPENCODE_USER_AGENT = resolveOpenCodeUserAgent()
export const OPENCODE_CONNECT_FILE = 'vapecode-auth.json'
