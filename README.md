<div align="center">

<img src="assets/Vaping_Claude.png" alt="Vapecode mascot" width="160" />

# Vapecode

**Unlimited Claude Code** — the Claude Code agent experience, re-plugged onto
OpenCode. Sign in once with `/connect` to unlock unlimited free models.

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?color=6E56CF&label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-6E56CF)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#install)

[Install](#install) · [Features](#features) · [Usage](#usage) · [Models](#models) · [Development](#development) · [Status](#status)

<img src="assets/vapecode.png" alt="Vapecode terminal in action" width="100%" />

</div>

## Install

**macOS / Linux** (and Windows in Git Bash):

```sh
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

**Windows** (PowerShell):

```powershell
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

Then start the agent:

```sh
vapecode
```

The installer downloads the native `vapecode` binary for your OS/arch into
`~/.vapecode`, adds `vapecode` to your `PATH`, and falls back to a single-file
Node bundle (Node.js 22.5+) if no native build exists for your platform. It also
installs and configures Cloudflare WARP in proxy mode when available (skip with
`VAPECODE_SKIP_WARP=1`) so free-model egress rotation works after you sign in
with `/connect`. On Windows, close and reopen your terminal after installing so
the new `vapecode` command is picked up.

Sign-in happens at first launch, not during installation. The first time you
start `vapecode`, it walks you through `/connect` (OpenCode device OAuth in
your browser) before starting the agent.

To upgrade later, run `vapecode update`. Upgrades work from any earlier
release (including `0.4.0`); if your version is too old to update itself,
re-run the one-liner installer above — it replaces the binary in place.

## Features

| Feature | What you get |
|---|---|
| **Free models** | Sign in once with `/connect` for unlimited free models — no Anthropic account or API key to manage. |
| **Your own providers** | OpenRouter, Ollama, LM Studio, Gemini, Mistral, or any OpenAI-compatible endpoint. |
| **Built-in WebSearch** | Local web search on every model. |
| **YOLO mode** | Auto-approve tools, edits, and commands with `/yolo` or `Shift+Tab`. |
| **Standalone** | Agent loop, TUI, skills, tools, and prompts bundled into one binary. |
| **Gateway stats** | `/openhop-stats` shows live requests, rotations, and traffic. |

## How it works

```text
┌──────────┐   Anthropic Messages API   ┌───────────────┐   OpenAI chat   ┌──────────────┐
│vapecode  │ ─────────────────────────▶ │ protocol      │ ──────────────▶ │   OpenCode   │
│  TUI     │ ◀───────────────────────── │ bridge        │ ◀────────────── │   backend    │
└──────────┘    streaming + tool calls  └───────────────┘                 └──────────────┘
```

The agent loop, prompts, tools, and permissions are Claude Code's architecture;
the model layer is translated to OpenCode's catalog on the fly. No Anthropic
account is required — sign in with your OpenCode account via `/connect`.

## Usage

```sh
vapecode                                     # start the interactive TUI
vapecode -p "list files in this directory"   # one-shot prompt
vapecode -p "fix the tests" --model openrouter/anthropic/claude-sonnet-4
vapecode install                             # install or repair the runtime
vapecode update                              # upgrade to the latest release
vapecode models refresh                      # sync models/providers from models.dev
vapecode models list [provider]              # list synced providers and models
vapecode --help
```

Inside the TUI:

| Command | What it does |
|---|---|
| `/connect` | Sign in to OpenCode with device OAuth; unlocks unlimited free models and paid-plan models |
| `/disconnect` | Sign out of OpenCode; run `/connect` again before continuing |
| `/yolo` | Toggle YOLO mode (auto-approve tools, edits, commands) |
| `/openhop-stats` | Live gateway stats — requests, rotations, traffic |
| `Shift+Tab` | Cycle permission modes |

## Models

Interactive startup requires signing in to OpenCode with `/connect` (the
first-launch prompt handles this; credentials are stored locally and refreshed
automatically, and `/disconnect` signs out and requires `/connect` again).
After signing in, free models are unlimited and route through a built-in local
gateway with optional WARP/Tor SOCKS5 egress rotation. Paid and `$0` OpenCode
models appear only when your signed-in OpenCode account has an active paid
plan.

Models resolve in this order:

1. `--model provider/model` flag
2. `OPENCODE_MODEL` or `VAPECODE_MODEL` env var
3. `"model"` in your OpenCode config
4. Default: `opencode/deepseek-v4.1-flash-free`

Any `provider/model` works — including custom providers in `opencode.json`.

All six OpenCode language APIs are supported: `chat-completions`,
`messages`, `responses`, `generate-content`, `interactions`, and
`mistral-chat`. The model/provider catalog syncs online from models.dev
(with a disk cache); run `vapecode models refresh [--force]` to update it
manually or `vapecode models list [provider]` to inspect it.

## Development

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
npm install --legacy-peer-deps
npm run dev
```

Build standalone artifacts:

```sh
npm run build:standalone   # dist/vapecode.mjs — Node 22.5+
npm run build:sea          # dist/vapecode(.exe) — native binary (Node 26+)
```

Run the tests (no network or credentials required):

```sh
npm run test:bridge    # protocol translation + streaming + tools
npm run test:catalog   # models/providers dynamic catalog sync, cache
npm run test:connect   # device OAuth, refresh, revoke
npm run test:openhop   # gateway routing + SOCKS5
npm run test:e2e       # full CLI loop against a mock upstream
```

## Status

Experimental build reconstructed from source maps — some modules are stubs and
it is not production-ready. Not affiliated with or endorsed by Anthropic.
Released under the [MIT license](LICENSE).

---
