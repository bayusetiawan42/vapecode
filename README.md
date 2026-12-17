<div align="center">

# 🚀 Vapecode

### Claude Code, re-plugged into OpenCode — free models, local tools, zero Anthropic account.

[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#-requirements)
[![Backend](https://img.shields.io/badge/backend-OpenCode-6E56CF)](#-welcome-to-vapecode)
[![License](https://img.shields.io/badge/status-experimental-orange)](#-status)

</div>

---

**Vapecode** is an experimental local build of Claude Code whose model backend is
**OpenCode** instead of Anthropic. The agent loop, TUI, skills, tools, prompts,
and query flow are kept intact — only the provider, credentials, and model
catalog are replaced.

> ⚡ **Free models work out of the box. No Anthropic API key. No sign-in. No
> separate OpenCode or OpenHop install.**

```text
╭──────────────────────────────────────────────────────────╮
│  > refactor the auth module and add tests                │
│                                                          │
│  ● Bash(npm test)                                        │
│  ● Edit(src/auth.ts)                                     │
│  ● WebSearch("openid connect best practices")            │
│                                                          │
│  ⏵⏵ YOLO mode · opencode/deepseek-v4.1-flash-free        │
╰──────────────────────────────────────────────────────────╯
```

## ✨ Why Vapecode?

| | |
|---|---|
| 🆓 **Free models by default** | Start chatting immediately with `opencode/deepseek-v4.1-flash-free` — no key, no OAuth, no setup. |
| 🔌 **Bring any provider** | OpenCode catalog, or your own `openrouter/*`, `ollama/*`, `lmstudio/*`, or custom OpenAI-compatible endpoints. |
| 🧠 **Local WebSearch** | Keyless web search built in — the agent can search the web on any model. |
| 🛡️ **YOLO mode** | `/yolo` or cycle with `Shift+Tab` to auto-approve every edit, command, and tool call. |
| 🌐 **Embedded OpenHop** | Free-model traffic routes through a built-in loopback gateway with optional WARP/Tor SOCKS5 egress rotation. |
| 🔄 **Zero-install backend** | Anthropic ↔ OpenAI Chat Completions bridge included (SSE streaming + tool calls). Works on macOS, Linux, and Windows. |

## 📦 Requirements

- **Node.js 22.5+** (credential reader uses `node:sqlite`; developed on Node 26)
- **npm**
- No separate OpenCode or OpenHop installation required — optional API keys from
  environment variables or OpenCode config files still work.
- macOS, Linux, and Windows are supported.

## 🚀 Install (standalone, no clone needed)

Vapecode ships as a single self-contained binary named **`vapecode`** — no
OpenCode install, no OpenHop install, no Claude Code conflict.

**macOS / Linux (and Windows in Git Bash):**

```sh
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

The installer downloads the native `vapecode` executable for your OS/arch
(macOS arm64/x64, Linux x64/arm64, Windows x64) into `~/.vapecode` and links
`vapecode` on your `PATH`. If no native build is available it falls back to the
portable `vapecode.mjs` bundle automatically (requires Node.js 22.5+).

```sh
vapecode          # interactive TUI
vapecode --version
vapecode -p "list the files in this directory" --model opencode/deepseek-v4.1-flash-free
```

### Build from source

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
npm install --legacy-peer-deps
npm run dev
```

`npm start` is the same entry point. Standalone artifacts can be built locally:

```sh
npm run build:standalone   # dist/vapecode.mjs single-file bundle (any Node 22.5+)
npm run build:exe          # dist/vapecode[.exe] native executable (Node 26+)
```

The CLI supports the usual Claude Code options (`--help`), with `--model` taking
a `provider/model` reference. The interactive TUI needs a real terminal.

## 🔑 Connecting an OpenCode account

Free models work immediately without signing in. Run `/connect` in the TUI to
unlock paid OpenCode models:

```text
/connect                  # OpenCode Console sign-in (default)
/connect zen              # OpenCode Zen label
/connect go               # OpenCode Go label
/connect --no-browser     # print the URL/code without opening a browser
```

`/connect [console|zen|go]` starts OpenCode's OAuth device flow, prints the
verification URL and user code, opens the browser when available, and polls
until authorization completes. Credentials are saved to
`$OPENCODE_DATA_DIR/vapecode-auth.json` (owner-only permissions on Unix) and
refreshed automatically before expiry. `/disconnect` revokes the refresh token
and removes the stored credential.

Model visibility changes with connection state:

| State | Model picker | Paid requests |
|---|---|---|
| Before `/connect` | Free models only (`free: true` in catalog) + default | Rejected with a `/connect` hint |
| After `/connect` | Paid models alongside free models | Allowed via normal OpenCode API |

Free models **always** use the embedded OpenHop gateway, before and after
`/connect`; all non-free models use the normal OpenCode API. `/disconnect`
returns to free-only mode and keeps free models working.

## 🎛️ Model selection

Resolution order, highest priority first:

1. `--model provider/model` on the command line.
2. `OPENCODE_MODEL` or `VAPECODE_MODEL` (a bare catalog ID gets the `opencode/`
   prefix; unknown bare IDs stay on the `opencode` provider).
3. The `model` field in OpenCode config, e.g. `"model": "opencode/beam-free"` or
   `"model": "opencode/claude-sonnet-4-5#high"`.
4. `opencode/deepseek-v4.1-flash-free`.

Model references accept an optional `#variant` suffix. Free models are sorted
first in the model picker and labelled `(free)`. A third-party model may be
selected with any configured provider ID, for example `openrouter/...` or
`ollama/...`.

The small/fast model defaults to the selected OpenCode model. Override it with
`OPENCODE_SMALL_FAST_MODEL` or `VAPECODE_SMALL_FAST_MODEL`; the legacy
`ANTHROPIC_SMALL_FAST_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL` variables are
also honoured.

## 🧩 OpenCode configuration discovery

Config files are read from:

- `$OPENCODE_CONFIG_DIR/opencode.json` and `opencode.jsonc`; if the variable is
  unset, `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`.
- For every directory from the filesystem root down to the working directory:
  `<dir>/.opencode/opencode.json[c]` and `<dir>/opencode.json[c]`.

Files closer to the working directory win. Both the modern `providers` map and
the older singular `provider` map are understood. Provider `options` and
`settings` are merged; the latter wins.

Custom providers can declare an endpoint and models:

```jsonc
{
  "model": "my-provider/my-model",
  "providers": {
    "my-provider": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://example.test/v1",
        "apiKey": "..." // prefer an env var in real use
      },
      "models": {
        "my-model": { "modelID": "upstream-model-name" }
      }
    }
  }
}
```

The OpenCode inference root defaults to `https://opencode.ai/inference` and can
be overridden with `OPENCODE_INFERENCE_URL` or `OPENCODE_BASE_URL`, or with a
provider `baseURL`. Built-in base URLs exist for `openai`, `anthropic`,
`openrouter`, `groq`, `deepseek`, `xai`, `mistral`, `together`, `ollama`, and
`lmstudio`.

## 🔁 Wire protocol routing

The wire API is chosen from the OpenCode model catalog or provider hints:

| Wire API | Endpoint | Auth |
|---|---|---|
| `messages` | `<root>/anthropic/v1/messages` | `x-api-key` |
| `chat-completions` | `<root>/openai/v1/chat/completions` | Bearer token |
| `responses` | Recognized, rejected with a clear error for now | — |

For `chat-completions`, the Anthropic client is kept internally and
requests/responses (including SSE streaming and tool calls) are translated by
`src/services/opencode/bridge.ts`. Custom providers use their configured base
URL; provider/package/model hints and the URL decide between Messages and Chat
Completions. Anthropic server-side web search is disabled for models that use
the Chat Completions bridge.

## 🌐 Local WebSearch

Vapecode ships a keyless local web search fallback so **every** model — not just
Anthropic's hosted search — can search the web:

- Uses the hosted TinyFish MCP search endpoint (`agent.tinyfish.ai/mcp`) in
  keyless mode, with progress events, timeout, and domain allow/block filters.
- Returns titles, URLs, and excerpts, formatted into `Links:` + `Excerpts:`
  blocks for the model.
- Disable it with `VAPECODE_DISABLE_WEB_SEARCH=1`.

## 🛡️ YOLO mode

Tired of approving every tool call? Turn on YOLO mode:

```text
/yolo          # toggle on
/yolo on       # auto-approve edits, commands, and tools
/yolo off      # back to default permissions
```

Or press **`Shift+Tab`** to cycle permission modes — the cycle now includes
**YOLO** (`bypassPermissions`). Explicit deny rules, safety checks, and
user-interaction prompts still apply.

## 🔐 Credential resolution

Claude Code's Anthropic API-key, OAuth, organization, and billing paths are not
used. For each request the OpenCode provider credential is resolved in this
order:

1. Environment variables listed in the provider's `env` array, then known
   provider variables (`OPENCODE_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
   and so on), then `<PROVIDER_ID>_API_KEY`.
2. `apiKey`/`api_key` under the provider's `options` or `settings`.
3. The credential saved by `/connect` in `vapecode-auth.json`, refreshed
   automatically when it is close to expiry.
4. The active credential in OpenCode's `opencode.db` (keys and OAuth tokens).
   Expiring OpenCode OAuth tokens are refreshed and written back when possible.
5. Legacy `auth.json` in the OpenCode data directory.
6. For the built-in `opencode` provider only, the public fallback token.
7. For local URLs, no credential is required.

The OpenCode data directory is `$OPENCODE_DATA_DIR`, or
`$XDG_DATA_HOME/opencode`, or `~/.local/share/opencode`.

> ⚠️ Credentials are never printed by the test scripts. Do not paste real keys
> into chat or commit them.

## 🚦 Embedded OpenHop gateway

Free OpenCode models always route through a built-in Node.js gateway
(`src/services/openhop/egress.ts`), so no Python OpenHop installation is needed.
For each free-model request the CLI starts a loopback HTTP/CONNECT proxy,
connects through a minimal built-in SOCKS5 client when an egress proxy is
available, and otherwise falls back to a direct connection.

| Variable | Default | Purpose |
|---|---|---|
| `VAPECODE_OPENHOP_SOCKS` / `OPENHOP_SOCKS_PROXY` | `127.0.0.1:40000` (WARP) | SOCKS5 egress proxy |
| `VAPECODE_OPENHOP_PORT` | ephemeral loopback | Pin local gateway port |
| `VAPECODE_OPENHOP_DISABLE=1` | off | Bypass the gateway |

If the SOCKS5 proxy is unavailable or fails, the gateway falls back to direct
egress so the CLI stays usable. OpenHop itself is not an inference relay: its
"unlimited" behavior rotates the internet egress IP around OpenCode's per-IP
free limit using Cloudflare WARP. Vapecode provides the compatible local
gateway and WARP SOCKS5 path, but rotating egress still requires a WARP SOCKS5
proxy to be available. Paid models never use this gateway.

## 🧪 Tests

```sh
npm run test:bridge   # Anthropic <-> Chat Completions conversion, SSE, tools, errors
npm run test:connect  # /connect device OAuth, refresh, revoke, model filtering
npm run test:openhop  # free-via-gateway vs paid-direct routing and SOCKS5 tunnel
npm run test:e2e      # CLI conversation + Bash tool call against a local mock upstream
```

The tests do not need network access or real credentials. The E2E test starts a
mock OpenAI-compatible upstream and verifies that the CLI returns a successful
JSON result after running `echo hello-from-tool`.

> ℹ️ Live free-model inference can return HTTP 429 (`FreeUsageLimitError`) or 402
> depending on the OpenCode account and environment; the mock upstream exists so
> the agent loop can still be exercised deterministically.

## 🗂️ Where the integration lives

```text
src/
├── services/
│   ├── opencode/
│   │   ├── catalog.ts     # generated catalog of models, APIs, limits, prices
│   │   ├── config.ts      # config discovery, provider/model resolution, wire API
│   │   ├── auth.ts        # env/config/db credential lookup + OAuth refresh
│   │   ├── connect.ts     # /connect device OAuth, persistence, revoke
│   │   └── bridge.ts      # Anthropic-compatible fetch, translation, routing
│   └── openhop/
│       └── egress.ts      # embedded gateway, SOCKS5 client, WARP, fallback
├── commands/
│   ├── connect/           # /connect
│   ├── disconnect/        # /disconnect
│   └── yolo/              # /yolo
├── tools/
│   └── WebSearchTool/     # local keyless web search fallback
└── utils/model/           # model defaults, picker entries, catalog costs
```

## ⚠️ Status

The source is reconstructed from source-map output, so some modules are stubs and
the build is not production-ready. The current milestone is a bootable CLI/TUI
with a working conversation and tool loop against OpenCode or a compatible
upstream.

The reference source trees used during reconstruction live in `references/` for
local research only. They are not part of the runtime, and this is not a
redistributable build.

---

<div align="center">

**Built with ❤️ on top of Claude Code's architecture — powered by OpenCode.**

</div>
