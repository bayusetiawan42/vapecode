# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Vapecode is a standalone CLI coding agent: a partially reconstructed Claude Code codebase (from leaked source maps — many modules are stubs, some files carry inline base64 sourcemaps and are huge single-line blobs) re-plugged onto an OpenCode model backend. Interactive startup requires an OpenCode `/connect` sign-in (device OAuth, prompted at first launch — never during installation) to use unlimited free models via the embedded OpenHop gateway; no Anthropic account is required. Product name/version `0.4.4-opencode` lives in `MACRO` (`scripts/text-hooks.mjs` for dev, `scripts/build-standalone.mjs` banner for bundles) and is printed with a ` (Vapecode)` suffix by `--version`.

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

Each test is a standalone script; run one directly with `node --import tsx scripts/<name>.mts` (or `node scripts/test-cli-mock.mjs` for e2e). Tests use local mock servers, no network/credentials. Test env overrides: `OPENCODE_BASE_URL`, `OPENCODE_API_KEY`, `OPENCODE_MODEL`, `VAPECODE_OPENHOP_DISABLE=1`, `VAPECODE_MODELS_PATH=scripts/fixtures/models-catalog.json`, `VAPECODE_OPENCODE_PLAN=paid|free`, `VAPECODE_OPENCODE_PLAN_TTL_MS`, `VAPECODE_OPENCODE_PLAN_TIMEOUT_MS`, `OPENCODE_CONSOLE_URL`, `VAPECODE_SKIP_AUTH=1`.

Other scripts: `scripts/check-missing.mjs`, `scripts/check-packages.mjs` (stub/package auditing), `scripts/gen-stubs.mjs`.

## Releasing

1. Bump the product version in `scripts/text-hooks.mjs` and `scripts/build-standalone.mjs` (`MACRO.VERSION = "<x.y.z>-opencode"`) and update the version mention in this file. `package.json` stays `0.0.0`.
2. Add the release entry to the root `CHANGELOG` (plain-text format: `version <x.y.z> <YYYY-MM-DD>` followed by `- ` lines, newest first — the in-app "What's new" screen fetches and parses this file).
3. Commit the bump and push `main`.
4. Push the matching tag (`git tag v<x.y.z>` + `git push origin v<x.y.z>`) — `.github/workflows/release.yml` triggers on `v*` tag pushes (or manual `workflow_dispatch`) and publishes gzip-compressed `vapecode-<os>-<arch>[.exe].gz` / `vapecode.mjs.gz` assets plus `SHA256SUMS` to the GitHub release.

## Changelog & git management

- `CHANGELOG` is the single source of truth for release notes and is fetched at runtime by `src/utils/releaseNotes.ts`. Every user-facing change lands an entry under the version being released; add the `version <x.y.z> <YYYY-MM-DD>` header when bumping. Keep one `- ` line per change, newest version at the top.
- Commit messages follow Conventional Commits: `feat(scope): ...`, `fix(scope): ...`, `chore(release): bump version to <x.y.z>`, `docs(...): ...`.
- Always push `main` after committing (no need to ask), and push the matching `v<x.y.z>` tag after a version bump to trigger the release workflow.
- Never commit `package.json` version changes (stays `0.0.0`) or build artifacts (`dist/`, `tmp/`).

## Architecture

**Bootstrap / runtime shims**
- `src/entrypoints/cli.tsx` — bootstrap entrypoint with zero-import fast paths for `--version` and other special flags, then dynamic-imports `src/main.tsx` (the Commander CLI, a very large reconstructed file).
- `scripts/text-hooks.mjs` — Node module hooks needed to run the reconstructed source under tsx: defines `globalThis.MACRO`, loads `.md`/`.txt` as default-export string modules, aliases `unicorn-magic` and `@alcalzone/ansi-tokenize`, injects `createRequire` when `require()` is undeclared.
- `tsconfig.json` `paths` maps native/optional deps (`bun:bundle`, `color-diff-napi`, `@ant/*`, etc.) to `src/vendor-stubs/*` and `src/native-ts/*`. `src/bun-bundle.ts` implements the `feature()` gate (returns false in external builds).
- `scripts/build-standalone.mjs` bundles via esbuild into one ESM file; patches esbuild's throwing `__require` helper into a tolerant `createRequire` wrapper. `scripts/build-sea.mjs` wraps that bundle with Node 26 `--build-sea`.

**Provider backend** (`src/services/provider/`)
Modeled on OpenCode's `packages/ai/src`: declarative per-provider modules, a route layer, and one module per wire protocol.
- `providers/<id>.ts` — one module per registered provider (`opencode`, `anthropic`, `openai`, `google`, `openrouter`, `deepseek`, `openai-compatible`, `anthropic-compatible`) exporting a `ProviderDefinition` (`id`, `name`, `baseURL`, `auth` env/header, served `apis`, compatibility defaults, `supportsStreamOptions`, `freeEligible`, `catalogProviderId`, per-API `apiPaths`); `providers/index.ts` aggregates them. `registry.ts` resolves any provider id, synthesizing a generic definition for unknown ones.
- `config.ts` — reads user's `opencode.json` / config+data dirs, provider/model catalog, model resolution (`resolveOpenCodeModel` returns provider, API kind, base URL, auth style, free/freeEligible, compatibility). Bare model IDs resolve across providers (OpenCode first); default model `opencode/deepseek-v4.1-flash-free`. Adds `hasOpenCodePaidPlanAccess()` (`hasOpenCodeConnectAccessSync() && hasOpenCodePaidPlanSync()`); non-free catalog selection in `getDefaultOpenCodeSelection` requires a verified paid plan and otherwise falls back to the free default.
- `plan.ts` — paid-plan verification for the signed-in OpenCode account. Probes OpenCode Console (`OPENCODE_CONSOLE_URL` override) `GET /api/v2/config` with the credential (paid when response JSON includes `providers["opencode-go"]`), falling back to `/api/policies/current-budgets` and `<origin>/zen/go/v1/usage` (403 → free, 200 with budgets/usage → paid). Cache at `<dataDir>/cache/opencode-plan.json` with 5-minute TTL (credential-bound; missing/corrupt/expired/mismatched = fail-closed unpaid), cleared on connect/refresh/revoke/disconnect. Env: `VAPECODE_OPENCODE_PLAN=paid|free` override, `VAPECODE_OPENCODE_PLAN_TTL_MS`, `VAPECODE_OPENCODE_PLAN_TIMEOUT_MS`, `OPENCODE_CONSOLE_URL`. Exposes sync `hasOpenCodePaidPlanSync()` and `needsOpenCodeSignIn()`.
- `catalogSync.ts` — online catalog sync: primary source is OpenCode's own bundled provider catalogs (`anomalyco/opencode` `packages/ai/src/providers/catalog/{opencode,anthropic,openai}.json`, API-bucketed format converted by `convertRepoCatalog` using `selectModelApi` — OpenCode's `bundled()` semantics: `recommended_api` when served and bucketed, else first served bucket — carrying reasoning effort metadata: `efforts`, default, toggle, budget, updates); models.dev v2/v1 feeds are layered fallbacks/merge sources for other providers. Disk cache `<dataDir>/cache/vapecode-models.json` with 5-minute TTL and per-source ETags/digests (all-304 refreshes from cache; any changed source forces a fresh merge). Keeps all providers; generic getters `getProviderCatalogModel/Models/FreeModels`, `getCatalogModel`, `listCatalogProviders`; `getOpenCode*` are thin wrappers. Each model exposes `zeroCost` (input and output prices both 0, displayed as `$0`) separately from `free` (zero cost **and** a `-free` model ID; OpenCode `*-free` models are always listed after sign-in, while `$0` non-free and paid catalog models are shown/selectable only when the signed-in account has a verified paid plan). `vapecode models list` shows every model in every provider regardless of authorization. No bundled fallback: offline/unsynced means an empty catalog (tests use `VAPECODE_MODELS_PATH=scripts/fixtures/models-catalog.json`). Env: `VAPECODE_MODELS_URL`/`OPENCODE_MODELS_URL`, `VAPECODE_MODELS_PATH`/`OPENCODE_MODELS_PATH`, `VAPECODE_MODELS_OFFLINE=1` / `VAPECODE_SKIP_MODELS_SYNC=1`, `VAPECODE_OPENCODE_MODELS_URL` (live `/models` override). Manual CLI: `vapecode models refresh [--force]` / `vapecode models list [provider]` (`src/cli/handlers/vapecodeModels.ts`).
- **Model availability**: `mergeCatalog` enriches earlier (bundled) entries with later feed metadata (`status`, `family`, `releaseDate`; later `deprecated` always wins); `filterAvailableModels` then drops `status === 'deprecated'` for every provider and, when the live `GET <inference>/openai/v1/models` list is reachable, also drops `opencode`/free-eligible models the gateway does not serve (best-effort: offline/local-path/fetch failure falls back to status-only filtering). The picker's deprecated guard (`modelOptions.ts`) is defense in depth; `translateUpstreamError` appends a `vapecode models refresh` hint on `model_not_found`.
- `route/` — shared HTTP layer: `endpoint.ts` (API↔wire mapping, `buildEndpoint`, `nonStreamEndpoint` for Gemini `:generateContent`), `auth.ts` (auth style per API), `headers.ts` (protocol headers, session headers, auth headers), `transport.ts` (`postProtocolRequest`, `readSSEPayloads`, OpenHop fetch selection, abort propagation), `errors.ts` (error type mapping, `translateUpstreamError` with `/connect` hints on `model_not_found` and 429 free-usage-limit errors, `isUpstreamModelNotFound`), `usage.ts` (`mergeUsage` non-destructive usage merge, `makeAnthropicUsage`), `requestHandler.ts` (`createOpenCodeFetch`, `handleMessagesRequest` dispatching by `resolved.api` and request-time gating: `opencode` with no credential → 401 `/connect` hint for all models; opencode non-free model with cached free plan → 403 paid-plan hint; unknown plan passes through to upstream).
- `protocols/` — one module per wire API mirroring OpenCode's `packages/ai/src/protocols/*`: `shared.ts` (sinks, SSE writer, tool compat/renaming helpers, message conversion, `protocolSSEResponse`), `openai-chat.ts`, `openai-responses.ts`, `gemini.ts`, `google-interactions.ts`, `mistral-chat.ts`. Anthropic Messages is a direct passthrough in `requestHandler.ts`. `bridge.ts` is a thin re-export of `createOpenCodeFetch`; auth header, `max_tokens` field, `stream_options`, and reasoning-field translation come from the resolved provider/catalog compatibility. Injected as the HTTP `fetch` in `src/services/api/client.ts:116`.
- `auth.ts`, `connect.ts`, `constants.ts` — registry-based env credential lookup; `/connect` device OAuth with local credential file `vapecode-auth.json` (`OPENCODE_CONNECT_FILE`), refresh/revoke and paid-plan cache invalidation; `/disconnect` clears credentials and instructs running `/connect` again. Interactive use requires a signed-in OpenCode account; `/connect` unlocks unlimited free models and paid-plan-gated `$0`/paid models.
- Free OpenCode models (`free && freeEligible`) route through `src/services/openhop/egress.ts` after `/connect` sign-in; other providers call upstream directly.
- Reasoning effort: `src/utils/effort.ts` resolves per-model supported levels and defaults from the synced catalog (falling back to legacy Claude heuristics), passes `output_config.effort` through, and `bridge.ts` maps it per protocol (OpenAI Responses `reasoning.effort`, chat `reasoning_effort` / DeepSeek `thinking`, OpenRouter `reasoning`, Gemini `thinkingConfig.thinkingLevel`, Interactions `thinking_level`, Mistral `reasoning_effort`).
- Picker (`src/utils/model/modelOptions.ts`) lists providers in groups with non-selectable header rows (`OptionMap` skips disabled options during keyboard navigation). OpenCode `*-free` models are visible after sign-in; OpenCode `$0` non-free and paid catalog models (and configured OpenCode non-local non-free models) appear only when `hasOpenCodeConnectAccessSync() && hasOpenCodePaidPlanSync()` verifies an active paid plan on the signed-in account. Local/custom provider visibility is unchanged.

**Embedded egress gateway** (`src/services/openhop/`)
- `openHopFetch` spins up an in-process local HTTP gateway forwarding via optional SOCKS5 proxies and rotating egress (WARP `127.0.0.1:40000`, Tor `127.0.0.1:9050`) when the free gateway rate-limits. Env: `VAPECODE_OPENHOP_DISABLE`, `VAPECODE_OPENHOP_SOCKS`, `VAPECODE_OPENHOP_ROTATION`.

**Model selection** resolves in order: `--model provider/model` → `OPENCODE_MODEL`/`VAPECODE_MODEL` → `"model"` in OpenCode config → `opencode/deepseek-v4.1-flash-free` (`src/utils/model/model.ts`, `modelOptions.ts`).

**Startup sign-in gate**: interactive startup requires an OpenCode credential. `src/components/OpenCodeSignIn.tsx` renders the device OAuth flow (verification URL + user code, copy-URL shortcut, success/error states), added as the first step of `src/components/Onboarding.tsx`; `src/interactiveHelpers.tsx` checks `needsOpenCodeSignIn()` for returning users and exits with a `/connect` message if sign-in is cancelled/fails. Bypassed by `VAPECODE_SKIP_AUTH=1` (tests/automation), existing credentials, and headless `-p`; never runs during installation.

**Vapecode-specific features**
- Branding: `src/components/LogoV2/WelcomeV2.tsx` ("Welcome to Vapecode").
- `/yolo` command (`src/commands/yolo/`) + YOLO entry in the permission-mode Shift+Tab cycle (`getNextPermissionMode.ts`).
- Built-in local WebSearch fallback (`src/tools/WebSearchTool/`, backed by a hosted search endpoint).
- Standalone installer/updater: `src/services/release/install.ts` downloads release assets from `https://github.com/bayusetiawan42/vapecode/releases/latest/download` (`vapecode-<os>-<arch>[.exe].gz`, fallback `vapecode.mjs.gz` requiring Node 22.5+) into `~/.vapecode` with launcher in `~/.local/bin`; optional PATH update. Assets ship gzip-compressed (minified bundle via `scripts/build-standalone.mjs`) with a `SHA256SUMS` manifest; all three installers verify the checksum when present (best-effort for old releases) and fall back to legacy raw asset names. Wired via `vapecode install` → `src/cli/handlers/vapecodeInstall.ts` and `vapecode update|upgrade` → `src/cli/update.ts` (which first fetches `update.sh`/`update.ps1` from the latest release and runs them so updater fixes ship without a new binary, falling back to the built-in `installVapecode` updater when the script is unavailable). `scripts/update.sh` / `scripts/update.ps1` are published with each release and are backward compatible with gzip+SHA256SUMS and legacy raw asset names; v0.4.1 also carries legacy raw asset names so existing 0.4.0 installs update seamlessly. Env overrides for testing: `VAPECODE_INSTALL_DIR`, `VAPECODE_BIN_DIR` (setting it disables PATH modification), `VAPECODE_RELEASE_URL`, `VAPECODE_NATIVE_BIN`, `VAPECODE_BUNDLE`, `VAPECODE_MACOS_SIGN_IDENTITY`. `install.sh` / `install.ps1` mirror the same behavior for one-liner installs; `.github/workflows/release.yml` builds the cross-OS release matrix, optionally signs macOS (Developer ID secrets) / Windows (PFX secrets) binaries, compresses with `scripts/compress-release.mjs gzip`, and publishes `SHA256SUMS` via `scripts/compress-release.mjs sums`. `scripts/build-sea.mjs` sets `useSnapshot: false`, `useCodeCache: false`, `execArgvExtension: "none"` and ad-hoc codesigns on macOS.
- Install progress + optional deps: `src/services/release/progress.ts` renders a 40-wide ASCII bar (`[###...] NN%  vapecode`) for the TS installer (live on TTY, 25% milestones when piped); `install.sh`/`install.ps1` implement the same bar inline for downloads. `src/services/release/warpSetup.ts` (`ensureWarp`) best-effort installs Cloudflare WARP via apt/dnf/pacman/zypper/brew/winget, then runs `registration new`, `mode proxy`, `proxy port 40000`, `connect`, and polls status; failures never fail the install. Skip with `VAPECODE_SKIP_WARP=1`; CLI override `VAPECODE_WARP_CLI`/`WARP_CLI`.

## Notes

- Legacy Claude Code installer code (`src/commands/install.tsx`, `src/utils/nativeInstaller/*`, `src/cli/handlers/util.tsx`'s `installHandler`) still exists and is referenced by other handlers/doctor; do not wire `vapecode install`/`update` back to it.
- `references/` is local research material, not part of the runtime; `src/README.md` is the leaked-source archive README.
- Many source files are reconstructed from source maps: keep edits narrowly scoped, verify imports resolve with `npm run scan` if adding files, and prefer `.js` extension in relative imports of TS modules (matches existing convention).
- Release publishing of the workflow requires gh CLI with `workflow` scope (`gh auth refresh -s workflow`).
