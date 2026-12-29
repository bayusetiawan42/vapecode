# Vapecode

<img src="assets/Mascot.png" alt="Vapecode mascot" width="96" height="96" />

Terminal AI coding agent. MIT licensed. Independent project, not affiliated with Anthropic.

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)

<img src="assets/preview.png" alt="Vapecode TUI with parallel subagents" width="880" height="486" />

## Install

macOS, Linux, Git Bash:

```sh
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

Windows PowerShell (reopen the terminal afterwards):

```powershell
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

Then run `vapecode`. Upgrade with `vapecode update`. Installs older than 0.4.1 cannot self-update; rerun the installer. The installer can set up Cloudflare WARP for the egress gateway (skip with `VAPECODE_SKIP_WARP=1`). The native binary needs no runtime; without one, the bundle needs Bun 1.5+.

## Commands

```sh
vapecode                                     # interactive TUI
vapecode -p "fix the tests"                  # one-shot prompt
vapecode -p "review" --model openrouter/anthropic/claude-sonnet-4
vapecode models refresh                      # sync the provider/model catalog
vapecode models list [provider]              # list synced providers and models
vapecode install                             # install or repair the runtime
vapecode update                              # upgrade to the latest release
```

Inside the TUI:

| Command | Action |
|---|---|
| `/model` | Pick a model or provider |
| `/config` | Settings |
| `/connect` | Sign in to a provider |
| `/disconnect` | Sign out |
| `/openhop` | Egress gateway panel |
| `/yolo` | Accept-everything permission mode |
| `Shift+Tab` | Cycle permission modes |

## Providers

Supported: Anthropic, OpenAI, Google, OpenRouter, DeepSeek, OpenCode, and OpenAI-compatible or Anthropic-compatible endpoints configured in `opencode.json`. Authentication is an API key from the environment or config, or `/connect` (device OAuth).

Model resolution order:

1. `--model provider/model`
2. `OPENCODE_MODEL` or `VAPECODE_MODEL`
3. `model` in your OpenCode config
4. Built-in default

Wire APIs: `chat-completions`, `messages`, `responses`, `generate-content`, `interactions`, `mistral-chat`.

## Development

Requires Bun 1.5+.

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
bun install
bun run dev
bun run build:standalone   # dist/vapecode.mjs
bun run build:native       # dist/vapecode(.exe)
```

Tests use local mocks and need no network or credentials:

```sh
bun run test:bridge
bun run test:catalog
bun run test:connect
bun run test:providers
bun run test:e2e
```
