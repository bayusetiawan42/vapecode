<div align="center">

<img src="assets/Vaping_Claude.png" alt="Vapecode mascot" width="160" />

<img src="assets/preview.png" alt="Vapecode preview" width="100%" />

# Vapecode

**Unlimited Claude Code.**

The Claude Code agent experience — re-plugged onto OpenCode.
Free models out of the box. No Anthropic account, no API key, no sign-in, no bill.

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?color=6E56CF&label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#quick-install)
[![Price](https://img.shields.io/badge/price-%240%20to%20start-6E56CF)](#free-vs-paid-models)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Install](#quick-install) · [Why Vapecode](#why-vapecode) · [Usage](#usage) · [Models](#free-vs-paid-models) · [FAQ](#faq) · [Build](#build-from-source)

</div>

---

> **The workflow you already love, minus the invoice.**
> Vapecode keeps the terminal agent you know — the TUI, the tools, the skills, the
> prompts, the permission modes — and points it at OpenCode's model backend. You
> get the full Claude Code *experience* from the first keystroke, on models that
> don't ask for a credit card.

## Quick install

One command. No clone, no OpenCode install, no OpenHop install.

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

> The installer grabs a native `vapecode` binary for your OS/arch, puts it in
> `~/.vapecode`, and adds `vapecode` to your `PATH`. If no native build exists for
> your platform, it falls back to a single-file Node bundle (needs Node.js 22.5+).

## Why Vapecode

| | Feature | What you get |
|---|---|---|
| 🆓 | **Free to start, free to stay** | Chat instantly with `opencode/deepseek-v4.1-flash-free`. No key, no trial clock, no "upgrade to continue". |
| ♾️ | **Unlimited by design** | Swap models on a whim, add providers, run as many sessions as your machine can hold. No usage dashboard to watch. |
| 🔌 | **Bring your own provider** | OpenRouter, Ollama, LM Studio, or any OpenAI-compatible endpoint. Your keys, your rules. |
| 🧠 | **Built-in WebSearch** | Keyless local web search on every model — no extra service to wire up. |
| 🛡️ | **YOLO mode** | Auto-approve tools, edits, and commands with `/yolo` or `Shift+Tab`. |
| 📦 | **Truly standalone** | Agent loop, TUI, skills, tools, and prompts bundled into one `vapecode` binary. |
| 📊 | **Live gateway stats** | `/openhop-stats` shows requests, rotations, and traffic in real time. |

## How it works

```text
┌──────────────┐   Anthropic Messages API   ┌────────────────┐   OpenAI chat   ┌─────────────────┐
│   vapecode   │ ─────────────────────────▶ │ protocol bridge│ ──────────────▶ │ OpenCode backend│
│     TUI      │ ◀───────────────────────── │  streaming +   │ ◀────────────── │  (free models)  │
└──────────────┘         tool calls         │     tools      │                 └─────────────────┘
                                            └────────────────┘
```

The agent loop, prompts, tools, and permission system are the Claude Code
architecture you already know. The model layer is swapped for OpenCode's
catalog, translated on the fly. Nothing Anthropic-specific is required.

## Usage

```sh
vapecode                 # start the interactive TUI
vapecode --help          # see all options
vapecode --version       # check the version
vapecode -p "list files in this directory"
vapecode -p "fix the tests" --model opencode/deepseek-v4.1-flash-free
vapecode install         # install or repair the standalone runtime
vapecode update          # upgrade to the latest release
```

Inside the TUI:

| Command | What it does |
|---|---|
| `/connect` | Sign in to OpenCode to unlock paid models |
| `/disconnect` | Sign out and return to free-only mode |
| `/yolo` | Toggle YOLO mode (auto-approve tools/edits/commands) |
| `/openhop-stats` | Live OpenHop gateway stats — requests, rotations, traffic |
| `Shift+Tab` | Cycle permission modes (includes YOLO) |

## Free vs Paid Models

Free models work immediately — no sign-in needed. Run `/connect` to unlock paid
OpenCode models; credentials are saved locally and refreshed automatically.

| State | Models available |
|---|---|
| Before `/connect` | Free models only |
| After `/connect` | Free + paid models |

Free models always route through a built-in local gateway with optional
WARP/Tor SOCKS5 egress rotation — nothing extra to install.

## Choosing a model

Models resolve in this order:

1. `--model provider/model` flag
2. `OPENCODE_MODEL` or `VAPECODE_MODEL` env var
3. `"model"` in your OpenCode config
4. Default: `opencode/deepseek-v4.1-flash-free`

Any `provider/model` works, e.g. `openrouter/...`, `ollama/...`, or a custom
provider defined in `opencode.json`.

## FAQ

<details>
<summary><strong>Do I need an Anthropic account?</strong></summary>

No. Vapecode runs on OpenCode's model backend — free models work instantly, and
you can bring your own provider for more.
</details>

<details>
<summary><strong>Is it really unlimited?</strong></summary>

The default models are free and unlimited to use. Paid providers are optional —
`/connect` adds them when you want them, never before.
</details>

<details>
<summary><strong>Does it work offline?</strong></summary>

Point it at a local provider like Ollama or LM Studio and it's yours, on-device.
</details>

<details>
<summary><strong>Windows without Git Bash?</strong></summary>

Use the PowerShell one-liner above. It sets up the native binary and `PATH` for you.
</details>

## Build from source

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
npm install --legacy-peer-deps
npm run dev
```

Build standalone artifacts locally:

```sh
npm run build:standalone   # dist/vapecode.mjs — works on any Node 22.5+
npm run build:sea          # dist/vapecode(.exe) — native binary (Node 26+)
```

## Tests

```sh
npm run test:bridge    # protocol translation + streaming + tools
npm run test:connect   # device OAuth, refresh, revoke
npm run test:openhop   # gateway routing + SOCKS5
npm run test:e2e       # full CLI loop against a mock upstream
```

No network or real credentials required.

## Project layout

```text
src/
├── services/
│   ├── opencode/    # config, catalog, auth, connect, protocol bridge
│   └── openhop/     # embedded egress gateway
├── commands/        # /connect, /disconnect, /yolo, /openhop-stats
├── tools/           # WebSearch and friends
└── utils/model/     # model defaults and picker
scripts/
├── build-standalone.mjs   # single-file bundle
├── build-sea.mjs          # native executable
├── install.sh / install.ps1
```

## Status

Experimental build reconstructed from source maps — some modules are stubs and
it is not production-ready. This is not an official Anthropic build and is not
redistributable. The `references/` directory is local research only and not part
of the runtime.

---

<div align="center">

**Powered by OpenCode · Built under Claude Code's architecture · Happy vaping 🚀**

</div>
