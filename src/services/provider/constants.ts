export const OPENCODE_CONSOLE_SERVER = 'https://opencode.ai/console'
export const OPENCODE_CLIENT_ID = 'opencode-cli'
// The free-model gateway checks the OpenCode User-Agent version and rejects
// older/unknown clients with HTTP 426 UpgradeRequired.
export const OPENCODE_USER_AGENT =
  process.env.VAPECODE_OPENCODE_USER_AGENT?.trim() || 'opencode/latest/2.5.1/cli'
export const OPENCODE_CONNECT_FILE = 'vapecode-auth.json'
