<div align="center">

<img src="assets/Mascot.png" alt="Vapecode mascot" width="96" />

# Vapecode

**Claude Code, re-plugged onto OpenCode.** Free models work out of the box — no sign-in, no API key, no Anthropic account. `/connect` is optional, only for paid/`$0` models.

<sub>Experimental build reconstructed from source maps — some modules are stubs, not production-ready. Not affiliated with or endorsed by Anthropic.</sub>

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?color=6E56CF&label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/bayusetiawan42/vapecode/total?color=6E56CF&label=downloads)](https://github.com/bayusetiawan42/vapecode/releases)
[![License](https://img.shields.io/badge/license-MIT-6E56CF)](LICENSE)

[Get started](#quickstart) · [Features](#features) · [How it works](#how-it-works) · [Models & auth](#models--auth) · [Commands](#commands) · [FAQ](#faq)

<img src="assets/preview.png" alt="Vapecode in action: parallel subagents and accept-everything mode" width="880" />

<sub>Parallel subagents in accept-everything (YOLO) mode.</sub>

</div>

## Quickstart

Install into `~/.vapecode` — native binary, no runtime required (falls back to a single-file Bun bundle, Bun 1.5+, when no native build exists). Then just run it.

**macOS / Linux / Git Bash**

```sh
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

**Windows (PowerShell)** — then close and reopen your terminal so `vapecode` is picked up.

```powershell
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

```sh
vapecode   # free models are ready immediately — no sign-in prompt
```

Want paid-plan or `$0` non-free models? Run `/connect` once (OpenCode device OAuth in your browser) — see [Models & auth](#models--auth).

<details>
<summary>Upgrading, WARP setup, and Windows notes</summary>

- **Upgrade:** `vapecode update`. Works from `0.4.1` and newer. Releases are gzip-only, so `0.4.0` and older (including `0.1.x`–`0.3.x`) cannot self-update — re-run the one-liner installer above; it replaces the binary in place.
- **Upgrading from a 0.4.x portable bundle:** older installs ran under Node.js. Install Bun 1.5+ and re-run the installer — native binaries need no runtime, and stale Node launchers are migrated to Bun.
- **WARP:** the installer best-effort installs and configures Cloudflare WARP in proxy mode so free-model egress rotation works without sign-in. Skip it with `VAPECODE_SKIP_WARP=1`.
- **Windows:** if `vapecode` is not found after installing, close and reopen the terminal so the updated `PATH` takes effect.

</details>

## Features

- **Free models, instantly** — `opencode/*-free` runs anonymously through the embedded OpenHop gateway. No account, no key, no setup besides the binary.
- **Rate-limit resilient** — when a free egress hits its limit, OpenHop rotates via WARP/Tor SOCKS5 (watch it live in `/openhop`); Tor can act as a safety net while WARP keeps searching in the background.
- **Your own providers** — Anthropic, OpenAI, Google, OpenRouter, DeepSeek, Ollama, LM Studio, or any OpenAI-/Anthropic-compatible endpoint from your `opencode.json`.
- **Built-in WebSearch** — local web search on every model, no extra tooling.
- **Accept-everything mode** — auto-approve tools, edits, and commands with `/yolo` or `Shift+Tab`.

## How it works

```mermaid
flowchart LR
    TUI["Vapecode TUI<br/>Claude Code architecture"] -->|Anthropic Messages API| BRIDGE["Protocol Bridge<br/>6 wire APIs"]
    BRIDGE -->|OpenCode / free models| GATEWAY["OpenHop Egress Gateway<br/>WARP / Tor rotation"]
    GATEWAY --> OC["OpenCode Backend"]
    BRIDGE -->|Your own provider| P["Anthropic · OpenAI · Google<br/>OpenRouter · DeepSeek · compatible"]
```

- The agent loop, prompts, tools, and permissions are Claude Code's architecture.
- The model layer is translated on the fly to whatever wire API the selected provider speaks.
- Free OpenCode models route through the local OpenHop gateway; other providers are called directly.

## Models & auth

| You want | What you need |
|---|---|
| Free models (`opencode/*-free`) | Nothing — anonymous `public` key via OpenHop |
| Paid / `$0` non-free OpenCode models | `/connect` + an OpenCode account with a verified paid plan |
| Your own provider | Its API key (env or `opencode.json`) |

Credentials are stored locally and refreshed automatically. `/disconnect` signs out and removes paid-plan access.

**Model resolution order**

1. `--model provider/model` flag
2. `OPENCODE_MODEL` or `VAPECODE_MODEL` env var
3. `"model"` in your OpenCode config
4. Default: `opencode/deepseek-v4.1-flash-free`

Any `provider/model` works, including custom providers in `opencode.json`.

<details>
<summary>Supported wire APIs and catalog sync</summary>

All six OpenCode language APIs are supported: `chat-completions`, `messages`, `responses`, `generate-content`, `interactions`, and `mistral-chat`.

The model/provider catalog syncs online from OpenCode's bundled provider catalogs (models.dev feeds layered in, disk-cached). Run `vapecode models refresh [--force]` to update it manually, `vapecode models list [provider]` to inspect it.

</details>

## Commands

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
| `/connect` | Optional OpenCode sign-in; unlocks paid-plan and `$0` non-free models |
| `/disconnect` | Sign out; run `/connect` again to restore paid access |
| `/model` | Pick a model/provider |
| `/config` | Settings panel |
| `/openhop` | Egress panel — stats, Turbo/Tor toggles, cache reset, live logs |
| `/yolo` | Toggle accept-everything mode (`/dangerously-bypass-permission`) |
| `Shift+Tab` | Cycle permission modes |

## FAQ

<details>
<summary>Do I need an Anthropic account or API key?</summary>

No. Vapecode uses OpenCode's backend and model catalog. Free models need no account at all; `/connect` is optional for paid-plan models, or bring your own provider key.
</details>

<details>
<summary>Is this affiliated with Anthropic?</summary>

No. Vapecode is an independent, experimental reconstruction — not affiliated with or endorsed by Anthropic. Some modules are stubs; treat it as a work in progress.
</details>

<details>
<summary>Where does my code go?</summary>

Prompts and tool calls are sent to the backend of the model you selected — OpenCode for `opencode/*` models, or your chosen provider directly. Nothing else phones home beyond update checks and catalog sync.
</details>

<details>
<summary>What happens if a free model gets rate-limited?</summary>

The embedded OpenHop gateway rotates the egress (WARP, optionally Tor) so the session keeps working; `/openhop` shows live stats, connections, and logs (`~/.vapecode/openhop.log`).
</details>

<details>
<summary>How do I update or uninstall?</summary>

Update with `vapecode update` (very old releases: re-run the one-liner installer). To uninstall, delete the binary from `~/.vapecode`, its launcher from your bin dir, and remove `~/.vapecode` from your `PATH`.
</details>

## Development

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
bun install
bun run dev
```

**Build standalone artifacts** (Bun 1.5+)

```sh
bun run build:standalone   # dist/vapecode.mjs — portable Bun bundle
bun run build:native       # dist/vapecode(.exe) — native binary via bun build --compile
```

**Tests** (no network or credentials required)

| Script | Covers |
|---|---|
| `bun run test:bridge` | Protocol translation, streaming, tools |
| `bun run test:catalog` | Models/providers catalog sync and cache |
| `bun run test:connect` | Device OAuth, refresh, revoke |
| `bun run test:openhop` | Gateway routing and SOCKS5 |
| `bun run test:openhop-sandbox` | Stateful multi-session OpenHop scenarios |
| `bun run test:quota` | Free quota source and rotation behavior |
| `bun run test:providers` | Multi-provider registry and bridge routing |
| `bun run test:e2e` | Full CLI loop against a mock upstream |

<div align="center">

Released under the [MIT license](LICENSE) · **Found Vapecode useful?** [Star it on GitHub](https://github.com/bayusetiawan42/vapecode) to support development.

</div>
