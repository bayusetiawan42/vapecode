<div align="center">

<img src="assets/Vaping_Claude.png" alt="Vapecode mascot" width="160" />

# Vapecode

**Unlimited Claude Code** — the Claude Code agent experience, re-plugged onto
OpenCode. Free models out of the box, for free.

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?color=6E56CF&label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-6E56CF)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#install)

[Install](#install) · [Features](#features) · [Usage](#usage) · [Models](#models) · [Development](#development) · [Status](#status)

<img src="assets/preview.png" alt="Vapecode preview" width="100%" />

<img src="assets/fucked%20agents.png" alt="10 subagents spawned at once in Vapecode" width="100%" />

<p><em>10 subagents spawned at once in Vapecode</em></p>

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
`VAPECODE_SKIP_WARP=1`) so free-model egress rotation works out of the box. On
Windows, close and reopen your terminal after installing so the new `vapecode`
command is picked up.

## Features

| Feature | What you get |
|---|---|
| **Free models** | Chat instantly with `opencode/deepseek-v4.1-flash-free` — no key, no sign-up, no bill. |
| **Your own providers** | OpenRouter, Ollama, LM Studio, Gemini, Mistral, or any OpenAI-compatible endpoint. |
| **Built-in WebSearch** | Keyless local web search on every model. |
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
the model layer is translated to OpenCode's catalog on the fly. Nothing
Anthropic-specific is required.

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
| `/connect` | Sign in to OpenCode and unlock paid models |
| `/disconnect` | Sign out and return to free-only mode |
| `/yolo` | Toggle YOLO mode (auto-approve tools, edits, commands) |
| `/openhop-stats` | Live gateway stats — requests, rotations, traffic |
| `Shift+Tab` | Cycle permission modes |

## Models

Free models work immediately — no sign-in needed. Run `/connect` to unlock paid
OpenCode models (credentials are stored locally and refreshed automatically).
Free requests route through a built-in local gateway with optional WARP/Tor
SOCKS5 egress rotation.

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
