<div align="center">

<img src="assets/Mascot.png" alt="Vapecode mascot" width="96" />

# Vapecode

**A terminal AI coding agent for your codebase.**

<sub>An independent project — not affiliated with or endorsed by Anthropic.</sub>

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?color=6E56CF&label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/bayusetiawan42/vapecode/total?color=6E56CF&label=downloads)](https://github.com/bayusetiawan42/vapecode/releases)
[![License](https://img.shields.io/badge/license-MIT-6E56CF)](LICENSE)

[Get started](#quickstart) · [Features](#features) · [Usage](#usage) · [Providers](#providers--auth) · [Development](#development)

<img src="assets/preview.png" alt="Vapecode TUI with parallel subagents" width="880" />

</div>

## Quickstart

Install the native binary into `~/.vapecode` (no runtime required; falls back to a single-file Bun bundle, Bun 1.5+, when no native build exists), then run it:

**macOS / Linux / Git Bash**

```sh
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

**Windows (PowerShell)** — then reopen your terminal so `vapecode` is picked up:

```powershell
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

```sh
vapecode
```

Upgrade any time with `vapecode update`. Releases ship gzip-only artifacts, so very old installs (pre-0.4.1) should re-run the one-liner installer. Windows users: if `vapecode` is not found after installing, reopen the terminal so the updated `PATH` takes effect. The installer can optionally set up Cloudflare WARP for the built-in egress gateway; skip with `VAPECODE_SKIP_WARP=1`.

## Features

- **Interactive TUI** — chat, tool calls, diffs, and permissions in the terminal, with keyboard-driven panels for models, settings, and connection state.
- **Tools and subagents** — file editing, shell commands, search, and parallel subagents for larger tasks.
- **Multi-provider** — Anthropic, OpenAI, Google, OpenRouter, DeepSeek, OpenCode, or any OpenAI-/Anthropic-compatible endpoint from your config.
- **Model picker and catalog** — browsable provider/model list kept in sync with upstream catalogs; inspect it with `vapecode models list`.
- **Permission modes** — approve every action, or cycle modes with `Shift+Tab` (including an accept-everything mode via `/yolo`).
- **Built-in WebSearch** — web search available on every model, no extra tooling.

## Usage

**CLI**

```sh
vapecode                                     # start the interactive TUI
vapecode -p "fix the tests"                  # one-shot prompt
vapecode -p "review" --model openrouter/anthropic/claude-sonnet-4
vapecode models refresh                      # sync the models/providers catalog
vapecode models list [provider]              # list synced providers and models
vapecode install                             # install or repair the runtime
vapecode update                              # upgrade to the latest release
vapecode --help
```

**Inside the TUI**

| Command | What it does |
|---|---|
| `/model` | Pick a model/provider |
| `/config` | Settings panel |
| `/connect` | Sign in to a provider (device OAuth or API key) |
| `/disconnect` | Sign out of connected providers |
| `/openhop` | Egress gateway panel — stats, proxy toggles, cache reset, live logs |
| `/yolo` | Toggle accept-everything mode (`/dangerously-bypass-permission`) |
| `Shift+Tab` | Cycle permission modes |

## Providers & auth

Bring your own provider key (via environment variable or your `opencode.json` config), or sign in with `/connect`. OpenCode's device OAuth connections refresh automatically; `/disconnect` removes them.

**Model resolution order**

1. `--model provider/model` flag
2. `OPENCODE_MODEL` or `VAPECODE_MODEL` env var
3. `"model"` in your OpenCode config
4. Default model

Any `provider/model` works, including custom providers in `opencode.json`. All six language APIs are supported: `chat-completions`, `messages`, `responses`, `generate-content`, `interactions`, and `mistral-chat`.

## FAQ

**Where does my code go?**
Prompts and tool calls are sent to the backend of the model you selected — your chosen provider directly. Nothing else phones home beyond update checks and catalog sync.

**How do I update or uninstall?**
Update with `vapecode update` (very old releases: re-run the one-liner installer). To uninstall, delete the binary from `~/.vapecode`, its launcher from your bin dir, and remove `~/.vapecode` from your `PATH`.

**Is this affiliated with Anthropic?**
No. Vapecode is an independent project, not affiliated with or endorsed by Anthropic.

## Development

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
bun install
bun run dev
```

**Build** (Bun 1.5+)

```sh
bun run build:standalone   # dist/vapecode.mjs — portable Bun bundle
bun run build:native       # dist/vapecode(.exe) — native binary via bun build --compile
```

**Tests** (local mocks, no network or credentials required)

| Script | Covers |
|---|---|
| `bun run test:bridge` | Protocol translation, streaming, tools |
| `bun run test:catalog` | Models/providers catalog sync and cache |
| `bun run test:connect` | Device OAuth, refresh, revoke |
| `bun run test:providers` | Multi-provider registry and bridge routing |
| `bun run test:e2e` | Full CLI loop against a mock upstream |

<div align="center">

Released under the [MIT license](LICENSE)

</div>
