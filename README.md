# Claude Code A- OpenCode

Experimental local build of Claude Code whose model backend is OpenCode instead of
Anthropic. The agent loop, TUI, skills, tools, prompts, and internal query flow are
kept; only the provider, credentials, and model catalog are replaced.

The reference source trees used during reconstruction live in `references/` for
local research only. They are not part of the runtime, and this is not a
redistributable build.

## Requirements

- Node.js 22.5 or newer (the credential reader uses `node:sqlite`; this project is
  currently developed on Node 26).
- npm.
- An OpenCode installation with at least one provider configured, either through
  environment variables, an OpenCode config file, or `opencode auth login`.

## Install and run

```sh
npm install --legacy-peer-deps
npm run dev
```

`npm start` is the same entry point. For a one-shot prompt:

```sh
npm run dev -- -p "list the files in this directory" --model opencode/deepseek-v4.1-flash-free
```

The CLI supports the usual Claude Code options (`--help`), with `--model` taking a
`provider/model` reference. The interactive TUI needs a real terminal.

## Model selection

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

## OpenCode configuration discovery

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

## Wire protocol routing

The wire API is chosen from the OpenCode model catalog or provider hints:

- `messages`: Anthropic Messages endpoint at `<root>/anthropic/v1/messages`,
  authenticated with `x-api-key`.
- `chat-completions`: OpenAI Chat Completions endpoint at
  `<root>/openai/v1/chat/completions`, authenticated with a bearer token. The
  Anthropic client is kept internally and requests/responses (including SSE
  streaming and tool calls) are translated by `src/services/opencode/bridge.ts`.
- `responses`: recognized but rejected with a clear error for now.
- Any other API group is rejected with the catalog group name.

Custom providers use their configured base URL; provider/package/model hints and
the URL decide between Messages and Chat Completions. Anthropic server-side web
search is disabled for models that use the Chat Completions bridge.

## Credential resolution

Claude Code's Anthropic API-key, OAuth, organization, and billing paths are not
used. For each request the OpenCode provider credential is resolved in this
order:

1. Environment variables listed in the provider's `env` array, then known
   provider variables (`OPENCODE_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
   and so on), then `<PROVIDER_ID>_API_KEY`.
2. `apiKey`/`api_key` under the provider's `options` or `settings`.
3. The active credential in OpenCode's `opencode.db` (keys and OAuth tokens).
   Expiring OpenCode OAuth tokens are refreshed and written back when possible.
4. Legacy `auth.json` in the OpenCode data directory.
5. For the built-in `opencode` provider only, the public fallback token.
6. For local URLs, no credential is required.

The OpenCode data directory is `$OPENCODE_DATA_DIR`, or
`$XDG_DATA_HOME/opencode`, or `~/.local/share/opencode`.

Credentials are never printed by the test scripts. Do not paste real keys into
chat or commit them.

## Tests

```sh
npm run test:bridge   # Anthropic <-> Chat Completions conversion, SSE, tools, errors
npm run test:e2e      # CLI conversation + Bash tool call against a local mock upstream
```

The bridge tests do not need network access. The E2E test starts a mock
OpenAI-compatible upstream and verifies that the CLI returns a successful JSON
result after running `echo hello-from-tool`.

Live free-model inference can return HTTP 429 (`FreeUsageLimitError`) or 402
depending on the OpenCode account and environment; the mock upstream exists so
the agent loop can still be exercised deterministically.

## Where the integration lives

- `src/services/opencode/catalog.ts`: generated catalog of OpenCode models,
  APIs, limits, and prices.
- `src/services/opencode/config.ts`: config discovery, provider/model resolution,
  endpoints, and wire-API selection.
- `src/services/opencode/auth.ts`: environment/config/database credential lookup
  and OpenCode OAuth refresh.
- `src/services/opencode/bridge.ts`: Anthropic-compatible `fetch` used by the
  Anthropic SDK, request/response conversion, local token counting, and errors.
- `src/services/api/client.ts`: connects the Anthropic SDK client to the bridge.
- `src/utils/model/model.ts`: OpenCode-backed default and small/fast models.
- `src/utils/model/modelOptions.ts`: model picker entries and free-model ordering.
- `src/utils/modelCost.ts`: usage costs from the OpenCode catalog.

## Status

The source is reconstructed from source-map output, so some modules are stubs and
the build is not production-ready. The current milestone is a bootable CLI/TUI
with a working conversation and tool loop against OpenCode or a compatible
upstream.
