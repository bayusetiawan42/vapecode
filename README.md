<div align="center">

<img src="assets/Mascot.png" alt="Vapecode mascot" width="140" />

# Vapecode

**Unlimited Claude Code** — the Claude Code agent experience, re-plugged onto OpenCode.  
Free models work out of the box — no sign-in, no API key, no Anthropic account required. `/connect` is optional and only needed for paid/`$0` models.

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?color=6E56CF&label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/bayusetiawan42/vapecode/total?color=6E56CF&label=downloads)](https://github.com/bayusetiawan42/vapecode/releases)
[![License](https://img.shields.io/badge/license-MIT-6E56CF)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-1.5%2B-fbf0df?logo=bun&logoColor=black)](https://bun.sh)
[![Platform](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#quickstart)

[**Quickstart**](#quickstart) · [Features](#features) · [How it works](#how-it-works) · [Commands](#commands) · [Models](#models) · [Development](#development) · [FAQ](#faq)

<img src="assets/preview.png" alt="Vapecode in action: parallel subagents and accept-everything mode" width="100%" />

</div>

> [!NOTE]
> No account is required: OpenCode free models (`opencode/*-free`) run anonymously through the embedded OpenHop gateway. `/connect` is optional and unlocks paid-plan and `$0` non-free models.

> [!WARNING]
> Legacy installs (`0.1.x`–`0.3.x` and `0.4.0`) cannot self-update with `vapecode update`, because those versions only request uncompressed release assets and current releases publish `.gz` assets only. Re-run the one-liner installer from [Quickstart](#quickstart) to upgrade in place; `0.4.1` and newer can keep using `vapecode update`.

## Quickstart

<table>
<tr>
<th align="left">macOS / Linux / Git Bash</th>
<th align="left">Windows (PowerShell)</th>
</tr>
<tr>
<td>

```sh
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

</td>
<td>

```powershell
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

</td>
</tr>
</table>

**1. Install** — downloads the native `vapecode` binary for your OS/arch into `~/.vapecode` (no runtime required), adds it to your `PATH`, and falls back to a single-file Bun bundle (Bun 1.5+) when no native build exists.

**2. Start the agent**

```sh
vapecode
```

**3. Start using free models** — interactive startup no longer blocks on sign-in; free models are available immediately. Optionally run `/connect` (OpenCode device OAuth in your browser) to unlock paid-plan and `$0` non-free models.

<details>
<summary>Upgrading, WARP setup, and Windows notes</summary>

- **Upgrade:** run `vapecode update`. Works from `0.4.1` and newer; if you are on `0.4.0` or older (including `0.1.x`–`0.3.x`, too old to self-update), re-run the one-liner installer above — it replaces the binary in place.
- **Upgrading from 0.4.x portable bundle:** earlier portable installs run under Node.js. Install Bun 1.5+ and re-run the one-liner installer — native binaries need no runtime, and the installer migrates stale Node launchers to Bun.
- **WARP:** the installer best-effort installs and configures Cloudflare WARP in proxy mode so free-model egress rotation works without sign-in. Skip it with `VAPECODE_SKIP_WARP=1`.
- **Windows:** close and reopen your terminal after installing so the new `vapecode` command is picked up.

</details>

## Features

<table>
<tr>
<td width="50%" valign="top">

### Unlimited free models
Free OpenCode models work right away without `/connect`. No Anthropic account or API key to manage.

</td>
<td width="50%" valign="top">

### Your own providers
OpenRouter, Ollama, LM Studio, Gemini, Mistral, or any OpenAI-compatible endpoint.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Built-in WebSearch
Local web search on every model — no extra tooling required.

</td>
<td width="50%" valign="top">

### Accept-everything mode
Auto-approve tools, edits, and commands with `/dangerously-bypass-permission` or `Shift+Tab`.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Single binary
Agent loop, TUI, skills, tools, and prompts bundled into one standalone binary.

</td>
<td width="50%" valign="top">

### Gateway stats
`/openhop-stats` shows live requests, rotations, and traffic in real time.

</td>
</tr>
</table>

## How it works

```mermaid
flowchart LR
    TUI["Vapecode TUI<br/>Claude Code architecture"] -->|Anthropic Messages API| BRIDGE["Protocol Bridge<br/>6 wire APIs"]
    BRIDGE -->|OpenCode / free models| GATEWAY["OpenHop Egress Gateway<br/>WARP / Tor rotation"]
    GATEWAY --> OC["OpenCode Backend"]
    BRIDGE -->|Your own provider| P["OpenRouter · Ollama · Gemini<br/>Mistral · OpenAI-compatible"]
```

The agent loop, prompts, tools, and permissions are Claude Code's architecture;
the model layer is translated to OpenCode's catalog on the fly. Free OpenCode
models route through the embedded local OpenHop gateway with optional
WARP/Tor SOCKS5 egress rotation; other providers are called directly.

<details>
<summary>ASCII diagram</summary>

```text
┌──────────┐   Anthropic Messages API   ┌───────────────┐   OpenAI chat   ┌──────────────┐
│vapecode  │ ─────────────────────────▶ │ protocol      │ ──────────────▶ │   OpenCode   │
│  TUI     │ ◀───────────────────────── │ bridge        │ ◀────────────── │   backend    │
└──────────┘    streaming + tool calls  └───────────────┘                 └──────────────┘
```

</details>

## Commands

**CLI**

```sh
vapecode                                     # start the interactive TUI
vapecode -p "list files in this directory"   # one-shot prompt
vapecode -p "fix the tests" --model openrouter/anthropic/claude-sonnet-4
vapecode install                             # install or repair the runtime
vapecode update                              # upgrade to the latest release
vapecode models refresh                      # sync the models/providers catalog
vapecode models list [provider]              # list synced providers and models
vapecode --help
```

**Inside the TUI**

| Command | What it does |
|---|---|
| `/connect` | Optional OpenCode device OAuth sign-in; unlocks paid-plan and `$0` non-free models |
| `/disconnect` | Sign out of OpenCode; run `/connect` again to restore paid-plan access |
| `/dangerously-bypass-permission` | Toggle accept-everything mode (auto-approve tools, edits, commands) |
| `/openhop-stats` | Live gateway stats — requests, rotations, traffic |
| `Shift+Tab` | Cycle permission modes |

## Models

Free OpenCode models (`opencode/*-free`) work without signing in: requests use
the anonymous `public` key through the embedded OpenHop gateway. `/connect` is
optional — signing in is only needed for paid-plan and `$0` non-free models.
Credentials are stored locally and refreshed automatically; `/disconnect`
signs out and removes paid-plan access.

Paid and `$0` OpenCode models appear only when your signed-in OpenCode account
has an active paid plan.

**Model resolution order**

1. `--model provider/model` flag
2. `OPENCODE_MODEL` or `VAPECODE_MODEL` env var
3. `"model"` in your OpenCode config
4. Default: `opencode/deepseek-v4.1-flash-free`

Any `provider/model` works — including custom providers in `opencode.json`.

<details>
<summary>Supported wire APIs and catalog sync</summary>

All six OpenCode language APIs are supported: `chat-completions`, `messages`,
`responses`, `generate-content`, `interactions`, and `mistral-chat`.

The model/provider catalog syncs online from OpenCode's bundled provider
catalogs (with models.dev feeds layered in and a disk cache);
run `vapecode models refresh [--force]` to update it manually or
`vapecode models list [provider]` to inspect it.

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
| `bun run test:quota` | Free quota source and rotation behavior |
| `bun run test:providers` | Multi-provider registry and bridge routing |
| `bun run test:e2e` | Full CLI loop against a mock upstream |

## FAQ

<details>
<summary>Do I need an Anthropic account or API key?</summary>

No. Vapecode uses OpenCode's backend and model catalog. Free models work
without any account; optionally sign in with `/connect` for paid-plan models,
or bring your own provider.
</details>

<details>
<summary>What happens if a free model gets rate-limited?</summary>

Free models route through the embedded OpenHop gateway, which can rotate egress
via Cloudflare WARP or Tor SOCKS5 when available.
</details>

<details>
<summary>Do I have to sign in to use Vapecode?</summary>

No. Interactive startup no longer requires an OpenCode credential — free
models run anonymously through OpenHop. `/connect` is optional, offered from
onboarding, and only needed for paid-plan and `$0` non-free models. Sign-in
never happens during installation. Use `VAPECODE_SKIP_AUTH=1` for
tests/automation, or headless `-p` for one-shot prompts.
</details>

<details>
<summary>How do I update?</summary>

Run `vapecode update`. If you are on a very old release that cannot
self-update, re-run the one-liner installer from [Quickstart](#quickstart).
</details>

## Status

Experimental build reconstructed from source maps — some modules are stubs and
it is not production-ready. Not affiliated with or endorsed by Anthropic.
Released under the [MIT license](LICENSE).

<div align="center">

**Found Vapecode useful?** Give it a star to support development.

[![Star on GitHub](https://img.shields.io/badge/Star%20on%20GitHub-6E56CF?logo=github&logoColor=white)](https://github.com/bayusetiawan42/vapecode)

</div>
