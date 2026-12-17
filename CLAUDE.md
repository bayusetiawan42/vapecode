# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Vapecode is a standalone CLI coding agent: a partially reconstructed Claude Code codebase (from leaked source maps — many modules are stubs, some files carry inline base64 sourcemaps and are huge single-line blobs) re-plugged onto an OpenCode model backend. No Anthropic account or API key required; free models work out of the box. Product name/version `0.3.0-opencode` lives in `MACRO` (`scripts/text-hooks.mjs` for dev, `scripts/build-standalone.mjs` banner for bundles) and is printed with a ` (Vapecode)` suffix by `--version`.

## Commands

```sh
npm run dev                      # run CLI via tsx + text-hooks: node --import tsx --import ./scripts/text-hooks.mjs src/entrypoints/cli.tsx
npm run typecheck                # tsc --noEmit (currently fails on tsconfig TS5090; not a reliable gate)
npm run test:bridge              # protocol translation + streaming + tools
npm run test:catalog             # models/providers dynamic catalog sync, cache
npm run test:connect             # device OAuth, refresh, revoke
npm run test:openhop             # gateway routing + SOCKS5
npm run test:providers           # multi-provider registry, catalog selection, bridge routing
npm run test:e2e                 # full CLI loop against a local mock upstream (scripts/test-cli-mock.mjs)
npm run catalog:parity           # compare normalized fixture catalog against references/opencode catalogs
npm run build:standalone         # dist/vapecode.mjs single-file bundle (Node 22.5+)
npm run build:sea                # dist/vapecode(.exe) native SEA binary (requires Node 26+)
npm run build:exe                # standalone + SEA
npm run scan                     # scripts/scan-imports.mjs src (unresolved import report)
```

Each test is a standalone script; run one directly with `node --import tsx scripts/<name>.mts` (or `node scripts/test-cli-mock.mjs` for e2e). Tests use local mock servers, no network/credentials. Test env overrides: `OPENCODE_BASE_URL`, `OPENCODE_API_KEY`, `OPENCODE_MODEL`, `VAPECODE_OPENHOP_DISABLE=1`, `VAPECODE_MODELS_PATH=scripts/fixtures/models-catalog.json`.

Other scripts: `scripts/check-missing.mjs`, `scripts/check-packages.mjs` (stub/package auditing), `scripts/gen-stubs.mjs`.

## Architecture

**Bootstrap / runtime shims**
- `src/entrypoints/cli.tsx` — bootstrap entrypoint with zero-import fast paths for `--version` and other special flags, then dynamic-imports `src/main.tsx` (the Commander CLI, a very large reconstructed file).
- `scripts/text-hooks.mjs` — Node module hooks needed to run the reconstructed source under tsx: defines `globalThis.MACRO`, loads `.md`/`.txt` as default-export string modules, aliases `unicorn-magic` and `@alcalzone/ansi-tokenize`, injects `createRequire` when `require()` is undeclared.
- `tsconfig.json` `paths` maps native/optional deps (`bun:bundle`, `color-diff-napi`, `@ant/*`, etc.) to `src/vendor-stubs/*` and `src/native-ts/*`. `src/bun-bundle.ts` implements the `feature()` gate (returns false in external builds).
- `scripts/build-standalone.mjs` bundles via esbuild into one ESM file; patches esbuild's throwing `__require` helper into a tolerant `createRequire` wrapper. `scripts/build-sea.mjs` wraps that bundle with Node 26 `--build-sea`.

**Provider backend** (`src/services/provider/`)
Modeled on OpenCode's `packages/ai/src/providers/`: any provider (not just OpenCode) can be routed.
- `registry.ts` — declarative provider definitions (`providerID` → baseURL, auth env/header, served language APIs, compatibility defaults, `supportsStreamOptions`, `freeEligible`, `apiPaths`). Registered: `opencode`, `anthropic`, `openai`, `google`, `openrouter`, `deepseek`, `openai-compatible`, `anthropic-compatible`; unknown providers get a synthesized generic definition.
- `config.ts` — reads user's `opencode.json` / config+data dirs, provider/model catalog, model resolution (`resolveOpenCodeModel` returns provider, API kind, base URL, auth style, free/freeEligible, compatibility). Bare model IDs resolve across providers (OpenCode first); default model `opencode/deepseek-v4.1-flash-free`.
- `catalogSync.ts` — online catalog sync: primary source is OpenCode's own bundled provider catalogs (`anomalyco/opencode` `packages/ai/src/providers/catalog/{opencode,anthropic,openai}.json`, API-bucketed format converted by `convertRepoCatalog`, carrying reasoning effort metadata: `efforts`, default, toggle, budget, updates); models.dev v2/v1 feeds are layered fallbacks/merge sources for other providers. Disk cache `<dataDir>/cache/vapecode-models.json` with 5-minute TTL and ETag. Keeps all providers; api selection honors `recommended_api` when served by the provider, else the first served protocol (same `route()` semantics as OpenCode). Generic getters `getProviderCatalogModel/Models/FreeModels`, `getCatalogModel`, `listCatalogProviders`; `getOpenCode*` are thin wrappers. Each model exposes `zeroCost` (input and output prices both 0, displayed as `$0`) separately from `free` (zero cost **and** a `-free` model ID; only genuinely free models are listed before `/connect`, non-free models are hidden until paid credentials exist). No bundled fallback: offline/unsynced means an empty catalog (tests use `VAPECODE_MODELS_PATH=scripts/fixtures/models-catalog.json`). Env: `VAPECODE_MODELS_URL`/`OPENCODE_MODELS_URL`, `VAPECODE_MODELS_PATH`/`OPENCODE_MODELS_PATH`, `VAPECODE_MODELS_OFFLINE=1` / `VAPECODE_SKIP_MODELS_SYNC=1`. Manual CLI: `vapecode models refresh [--force]` / `vapecode models list [provider]` (`src/cli/handlers/vapecodeModels.ts`).
- `bridge.ts` — `createOpenCodeFetch()`: Anthropic Messages API ↔ all six language APIs (`chat-completions`, `messages`, `responses`, `generate-content`, `interactions`, `mistral-chat`) translation, streaming, tool-call mapping, OpenCode-shaped session IDs and headers. Auth header, `max_tokens` field, `stream_options`, and reasoning-field translation come from the resolved provider/catalog compatibility. Injected as the HTTP `fetch` in `src/services/api/client.ts:116`.
- `auth.ts`, `connect.ts`, `constants.ts` — registry-based env credential lookup; `/connect` device OAuth with local credential file `vapecode-auth.json` (`OPENCODE_CONNECT_FILE`), refresh/revoke; paid models gated on resolved credential (OpenCode-only public fallback).
- Free OpenCode models (`free && freeEligible`) route through `src/services/openhop/egress.ts`; other providers call upstream directly.
- Reasoning effort: `src/utils/effort.ts` resolves per-model supported levels and defaults from the synced catalog (falling back to legacy Claude heuristics), passes `output_config.effort` through, and `bridge.ts` maps it per protocol (OpenAI Responses `reasoning.effort`, chat `reasoning_effort` / DeepSeek `thinking`, OpenRouter `reasoning`, Gemini `thinkingConfig.thinkingLevel`, Interactions `thinking_level`, Mistral `reasoning_effort`).
- Picker (`src/utils/model/modelOptions.ts`) lists providers in groups with non-selectable header rows (`OptionMap` skips disabled options during keyboard navigation). For users without `/connect`/provider credentials only genuinely free `*-free` models (plus configured zero-cost/local models) are listed; zero-cost non-free models are labeled `($0)` and paid catalog models are hidden until access is available.

**Embedded egress gateway** (`src/services/openhop/`)
- `openHopFetch` spins up an in-process local HTTP gateway forwarding via optional SOCKS5 proxies and rotating egress (WARP `127.0.0.1:40000`, Tor `127.0.0.1:9050`) when the free gateway rate-limits. Env: `VAPECODE_OPENHOP_DISABLE`, `VAPECODE_OPENHOP_SOCKS`, `VAPECODE_OPENHOP_ROTATION`.

**Model selection** resolves in order: `--model provider/model` → `OPENCODE_MODEL`/`VAPECODE_MODEL` → `"model"` in OpenCode config → `opencode/deepseek-v4.1-flash-free` (`src/utils/model/model.ts`, `modelOptions.ts`).

**Vapecode-specific features**
- Branding: `src/components/LogoV2/WelcomeV2.tsx` ("Welcome to Vapecode").
- `/yolo` command (`src/commands/yolo/`) + YOLO entry in the permission-mode Shift+Tab cycle (`getNextPermissionMode.ts`).
- Local keyless WebSearch fallback (`src/tools/WebSearchTool/`).
- Standalone installer/updater: `src/services/release/install.ts` downloads release assets from `https://github.com/bayusetiawan42/vapecode/releases/latest/download` (`vapecode-<os>-<arch>[.exe]`, fallback `vapecode.mjs` requiring Node 22.5+) into `~/.vapecode` with launcher in `~/.local/bin`; optional PATH update. Wired via `vapecode install` → `src/cli/handlers/vapecodeInstall.ts` and `vapecode update|upgrade` → `src/cli/update.ts`. Env overrides for testing: `VAPECODE_INSTALL_DIR`, `VAPECODE_BIN_DIR` (setting it disables PATH modification), `VAPECODE_RELEASE_URL`, `VAPECODE_NATIVE_BIN`, `VAPECODE_BUNDLE`. `install.sh` / `install.ps1` mirror the same behavior for one-liner installs; `.github/workflows/release.yml` builds the cross-OS release matrix.
- Install progress + optional deps: `src/services/release/progress.ts` renders a 40-wide ASCII bar (`[###...] NN%  vapecode`) for the TS installer (live on TTY, 25% milestones when piped); `install.sh`/`install.ps1` implement the same bar inline for downloads. `src/services/release/warpSetup.ts` (`ensureWarp`) best-effort installs Cloudflare WARP via apt/dnf/pacman/zypper/brew/winget, then runs `registration new`, `mode proxy`, `proxy port 40000`, `connect`, and polls status; failures never fail the install. Skip with `VAPECODE_SKIP_WARP=1`; CLI override `VAPECODE_WARP_CLI`/`WARP_CLI`.

## Notes

- Legacy Claude Code installer code (`src/commands/install.tsx`, `src/utils/nativeInstaller/*`, `src/cli/handlers/util.tsx`'s `installHandler`) still exists and is referenced by other handlers/doctor; do not wire `vapecode install`/`update` back to it.
- `references/` is local research material, not part of the runtime; `src/README.md` is the leaked-source archive README.
- Many source files are reconstructed from source maps: keep edits narrowly scoped, verify imports resolve with `npm run scan` if adding files, and prefer `.js` extension in relative imports of TS modules (matches existing convention).
- Release publishing of the workflow requires gh CLI with `workflow` scope (`gh auth refresh -s workflow`).
