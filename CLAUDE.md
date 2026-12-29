# CLAUDE.md

Guidance for Claude Code in this repo.

## Overview

Vapecode is a standalone CLI coding agent: a partially reconstructed Claude Code codebase (leaked source maps — many stubs, some huge single-line sourcemap blobs) re-plugged onto an OpenCode model backend. Free models (`opencode/*-free`) work anonymously via embedded OpenHop with the `public` key (no `/connect`); `/connect` (device OAuth, prompted from onboarding — never during installation) is optional, required only for paid/`$0` non-free models. No Anthropic account required. Product name/version `0.5.25` lives in `MACRO` (`src/macro.ts`, single source; dev preload `scripts/dev/bun-preload.mjs`, bundles import it) and is printed with a ` (Vapecode)` suffix by `--version`. Requires Bun 1.5+.

## Commands

```sh
bun install                      # deps (bun.lock)
bun run dev                      # CLI under Bun (bunfig.toml preloads scripts/dev/bun-preload.mjs)
bun run typecheck                # tsc --noEmit (fails on TS5090; not a reliable gate)
bun run test:bridge              # protocol translation + streaming + tools
bun run test:catalog             # dynamic catalog sync, cache
bun run test:connect             # device OAuth, refresh, revoke
bun run test:openhop             # gateway routing + SOCKS5
bun run test:openhop-sandbox     # stateful sandbox (scripts/tests/harness/openHopSandbox.mts)
bun run test:providers           # registry, catalog selection, bridge routing
bun run test:e2e                 # full CLI loop vs local mock upstream (scripts/tests/test-cli-mock.mjs)
bun run catalog:parity           # fixture catalog vs upstream OpenCode catalogs
bun run build:standalone         # dist/vapecode.mjs single-file bundle
bun run build:native             # dist/vapecode(.exe) native binary (bun build --compile)
bun run build:exe                # standalone + native
bun run scan                     # unresolved-import report over src
```

Each test is a standalone script: `bun scripts/tests/<name>.mts` (e2e: `bun scripts/tests/test-cli-mock.mjs`). Local mocks only, no network/credentials. Common env overrides: `OPENCODE_BASE_URL`, `OPENCODE_API_KEY`, `OPENCODE_MODEL`, `VAPECODE_OPENHOP_DISABLE=1`, `VAPECODE_MODELS_PATH=scripts/fixtures/models-catalog.json`, `VAPECODE_OPENCODE_PLAN=paid|free`, `VAPECODE_OPENCODE_PLAN_TTL_MS`, `OPENCODE_CONSOLE_URL`, `VAPECODE_SKIP_AUTH=1`, `VAPECODE_OPENCODE_FREE_AUTH=public|oauth`. Per-subsystem env knobs are documented in the owning source file's header/comments — read there first.

Other scripts: `scripts/dev/check-missing.mjs`, `check-packages.mjs`, `gen-stubs.mjs`.

## Releasing

1. Bump `MACRO.VERSION = "<x.y.z>-opencode"` in `src/macro.ts` and update the version mention above. `package.json` stays `0.0.0`.
2. In root `CHANGELOG.md`, rename top `## Unreleased` to `## <x.y.z>` and open a fresh empty `## Unreleased` above it. Only edit at bump time — entries were already written under `## Unreleased` by the commits that introduced each change; never add retroactive entries. (Anthropic-style: `## <x.y.z>` then `- ` lines, newest first; in-app "What's new" fetches/parses this file, ignores `## Unreleased`.)
3. Commit the bump, push `main`.
4. Push tag `git tag v<x.y.z>` + `git push origin v<x.y.z>` — `.github/workflows/release.yml` triggers on `v*` (or manual dispatch), publishes gzip `vapecode-<os>-<arch>[.exe].gz` / `vapecode.mjs.gz` + `SHA256SUMS`. Release notes extracted from `CHANGELOG.md` by `scripts/release/extract-release-notes.mjs`.

## Changelog & git

- `CHANGELOG.md` is the single source for release notes, fetched at runtime by `src/services/release/releaseNotes.ts`. **Timing rule:** every user-facing change gets its entry in the *same commit*, appended under top `## Unreleased` — never under a numbered section, never at bump time, never guessed against a future version. **Hard rule:** never edit entries under an already-released `## <x.y.z>` (one with a `v<x.y.z>` tag); file it under `## Unreleased` instead. One `- ` line per change, newest first. (0.5.16 entries appended post-ship had to move into 0.5.17 — this rule prevents that.)
- Conventional Commits: `feat(scope): …`, `fix(scope): …`, `chore(release): bump version to <x.y.z>`, `docs(…): …`.
- Always push `main` after committing (no need to ask); push the `v<x.y.z>` tag after a bump.
- Never commit `package.json` version changes (stays `0.0.0`) or artifacts (`dist/`, `tmp/`).

## Architecture

Detail lives in source headers — this section is an index, not a spec. Read the named files before changing behavior.

**Bootstrap**

- `src/entrypoints/cli.tsx` — zero-import fast paths (`--version`, special flags), then dynamic-imports `src/main.tsx` (Commander CLI, very large reconstructed file). `src/macro.ts` imported first so bundles work.
- `bunfig.toml` preloads `scripts/dev/bun-preload.mjs`: sets `globalThis.MACRO`, registers `Bun.plugin` aliases (`bun:bundle`→`src/bun-bundle.ts`, `unicorn-magic`→`src/vendor-stubs/unicorn-magic.ts`, `color-diff-napi`→`src/native-ts/color-diff/index.ts`, `vscode-jsonrpc/node.js`), loads `.md`/`.txt` as string modules.
- `tsconfig.json` paths map native/optional deps (`bun:bundle`, `color-diff-napi`, `@ant/*`, …) to `src/vendor-stubs/*` / `src/native-ts/*`. `src/bun-bundle.ts` implements `feature()` (false externally).
- Builds: `scripts/build/build-standalone.mjs` (`Bun.build` → `dist/vapecode.mjs`), `build-native.mjs` (`bun build --compile` → `dist/vapecode(.exe)`; Node SEA gone).

**Provider backend** (`src/services/provider/`, modeled on OpenCode `packages/ai/src`)

- `providers/<id>.ts` — one declarative `ProviderDefinition` per provider (`opencode`, `anthropic`, `openai`, `google`, `openrouter`, `deepseek`, `freebuff`, `openai-compatible`, `anthropic-compatible`): `baseURL`, auth env/header, served `apis`, compat defaults, `supportsStreamOptions`, `freeEligible`, `catalogProviderId`, per-API `apiRoutes`. `providers/index.ts` aggregates; `registry.ts` synthesizes generic defs for unknown ids.
- `config.ts` — user's `opencode.json`, provider/model catalog, `resolveOpenCodeModel` (provider, API kind, base URL, auth style, free/freeEligible, compat). Bare IDs resolve across providers (OpenCode first); default `opencode/deepseek-v4.1-flash-free`. `hasOpenCodePaidPlanAccess()` = connect sync && paid-plan sync; non-free selection without verified paid plan falls back to free default.
- `plan.ts` — paid-plan verification via OpenCode Console (`OPENCODE_CONSOLE_URL` override): `GET /api/v2/config` (paid iff `providers["opencode-go"]` present), fallbacks `/api/policies/current-budgets`, `<origin>/zen/go/v1/usage`. Cache `<dataDir>/cache/opencode-plan.json`, 5-min TTL, credential-bound, fail-closed unpaid; cleared on connect/refresh/revoke/disconnect. Env: `VAPECODE_OPENCODE_PLAN=paid|free`, `…_TTL_MS`, `…_TIMEOUT_MS`.
- `catalogSync.ts` — primary source: OpenCode bundled catalogs (`anomalyco/opencode` `packages/ai/src/providers/catalog/{opencode,anthropic,openai}.json`, converted by `convertRepoCatalog`/`selectModelApi` incl. reasoning-effort metadata); models.dev v2/v1 are layered fallbacks. Disk cache `<dataDir>/cache/vapecode-models.json` (5-min TTL, per-source ETags). Bundled snapshot `catalog/snapshot.json` (regen: `scripts/release/sync-catalog.mjs`) seeds offline/first-run; precedence: local path > disk cache > snapshot. Model flags: `zeroCost` ($0) distinct from `free` (zero cost **and** `-free` id). `*-free` always listed after sign-in; `$0` non-free + paid shown only with verified paid plan. `vapecode models list` dumps full catalog regardless of auth. Availability: `mergeCatalog` enriches + `filterAvailableModels` drops `status==='deprecated'` (and, when live list reachable, unserved opencode/free-eligible models). Env: `VAPECODE_MODELS_URL`/`OPENCODE_MODELS_URL`, `…_PATH`, `VAPECODE_MODELS_OFFLINE=1`, `VAPECODE_OPENCODE_MODELS_URL`. CLI: `vapecode models refresh [--force]` / `list [provider]` (`src/cli/handlers/vapecodeModels.ts`).
- `route/` — shared HTTP layer: `endpoint.ts` (API↔wire, `buildEndpoint`, Gemini `nonStreamEndpoint`), `auth.ts`, `headers.ts`, `transport.ts` (`postProtocolRequest`, `readSSEPayloads`, OpenHop selection, abort), `errors.ts` (`translateUpstreamError` with `/connect` + `vapecode models refresh` hints), `classify.ts` (pure failure classifier, priority: media/byte-size > context-overflow, quota > auth; consumed by bridge, `src/services/api/errors.ts`, `withRetry`; burn thresholds stay separate), `encoding.ts` (Zen gzip: canonical `opencode`/`opencode-go` on https `*.opencode.ai`, kill switches `OPENCODE_DISABLE_GZIP`/`VAPECODE_DISABLE_GZIP`, level 1 >2 MiB, replayable Buffer), `usage.ts`, `requestHandler.ts` (`createOpenCodeFetch`/`handleMessagesRequest`: free → always allowed, token `'public'` unless oauth/env/config; non-free, no credential → 401 hint; cached free plan → 403 paid hint; unknown plan passes through).
- `protocols/` — one module per wire API (`shared.ts` sinks/SSE/tools, `openai-chat.ts`, `openai-responses.ts`, `gemini.ts`, `google-interactions.ts`, `mistral-chat.ts`). Anthropic Messages = direct passthrough in `requestHandler.ts`. `bridge.ts` re-exports `createOpenCodeFetch`; injected as `fetch` in `src/services/api/client.ts:116`.
- `auth.ts`/`connect.ts`/`constants.ts` — env credential lookup; `/connect` device OAuth; credential file `vapecode-auth.json` (`OPENCODE_CONNECT_FILE`) is a multi-account v2 store (`{version:2, activeId, credentials:[…]}`; v1 read-only + lazy migrate; one lock per writer; plan cache binds `credentialID`; pre-v2 binary reads v2 as not-connected). `/disconnect` clears all accounts. Free models need no sign-in.
- Free + freeEligible models route via `src/services/openhop/egress.ts` with `opencode:public` (quota follows egress /64) unless `VAPECODE_OPENCODE_FREE_AUTH=oauth` or explicit env/config key; other providers direct.
- Reasoning effort: `src/utils/model/effort.ts` resolves levels/defaults from catalog (legacy Claude fallback), passes `output_config.effort`; bridge maps per protocol (Responses `reasoning.effort`, chat `reasoning_effort`/DeepSeek `thinking`, OpenRouter `reasoning`, Gemini `thinkingConfig.thinkingLevel`, Interactions `thinking_level`, Mistral `reasoning_effort`).
- Picker (`src/utils/model/modelOptions.ts`, `src/components/ModelPicker.tsx`): two-step — provider list (Default pinned), then models under non-selectable header (`OptionMap` skips `disabled`; unconnected rows use focusable `dimmed`). Only connected providers surface models (`getProviderConnectionSync` in `config.ts`: env, config apiKey, `vapecode:connect`, `opencode.db`, `auth.json`, local endpoint). OpenCode exception: `*-free` always visible (`Free` until `/connect`, then `Connected`); `$0`/paid only with verified paid plan. Enter on dim row → connect panel at that provider (`onConnectRequest`); Esc/left returns to provider list. Flat `getModelOptions` feeds hotkey picker + Settings (connected only). `models list` CLI unchanged (full dump).

**OpenHop egress gateway** (`src/services/openhop/`)

- Turbo Mode (config `openhopTurboMode`, default on; `/config` + `/openhop` Config toggles; env `VAPECODE_OPENHOP_TURBO`): no rotation cap, 50 hop tries/rotation, 600s per-fetch budget (`VAPECODE_OPENHOP_MAX_ELAPSED_MS`), growing rotation budget, never returns free-limit 429s while rotation progresses (bails `x-should-retry:false` if disabled/unavailable or 60 straight failures). Circuit breaker (`VAPECODE_OPENHOP_CIRCUIT_BREAKER`, default 3 surviving epochs, 0 disables; turbo + 429-only, Retry-After hits not counted) surfaces 429 once with `x-openhop-giveup: rotation-ineffective` + `/connect` hint — all traffic incl. subagents/classifier (`agent:builtin:*` 529s retry like foreground). `FreeLimitGoActiveError` and Retry-After 429s pass through non-retryable. OFF: 3 rotations / 90s / 8 tries. Env overrides `…_MAX_ROTATIONS`, `…_HOP_TRIES`, `…_ROTATION_BUDGET_MS` win.
- `openHopFetch` — in-process gateway via SOCKS5 (WARP `127.0.0.1:40000`, Tor `127.0.0.1:9050`) rotating on free-limit. `FreeUsageLimitError` rotates/burns; `FreeLimitGoActiveError` returns non-retryable without rotating/burning. Env: `VAPECODE_OPENHOP_DISABLE`, `…_SOCKS`, `…_ROTATION`.
- On-demand only: background work (pool refill, standby prep, Tor miner) hops only while a fetch is in flight or within idle grace (`hasRecentFetchActivity()`, `VAPECODE_OPENHOP_IDLE_GRACE_MS` default 2000, `0`=strict, `VAPECODE_OPENHOP_BACKGROUND=1`=always-on). Idle process never rotates on timers. Timers cleared on exit; `closeOpenHopGateway()` on graceful shutdown. Regression: `bun scripts/tests/test-openhop-idle.mts`.
- Shared burn list (`sharedBurn.ts`): confirmed free-limit hit reports block to openhop.cfd (`POST /api/turbo/hit` through that exit, day-salted 16-char SHA-256 `expect`) before switching; every fetch schedules detached `GET /api/turbo/list?since=` sync (90-min cadence, backoff, 01:05 UTC expiry). Listed blocks skipped by hop candidates/pool/standby/pre-request check. Config `openhopSharedBurn` (default on; `/openhop` toggle; env `VAPECODE_OPENHOP_SHARED_BURN`; off if config unreadable/`NODE_ENV=test`). State `openhop-shared-burn.json`. Test: `test:shared-burn`.
- Edge pin (`edgePin.ts`): opt-in `openhopEdgePin` (default off; env `VAPECODE_OPENHOP_EDGE_PIN=1`) — for `openhopEdgeHosts` (default `opencode.ai`, `opencode.com`) resolves AAAA pool (5-min cache, `VAPECODE_OPENHOP_EDGE_IPS` override) and connects direct from local IPv6 (WARP preferred), bypassing proxy. Test: `test:edge-pin`.
- Egress modes (`rotationMode`: `warp|tor|vpn|custom|wireguard|none`; env `VAPECODE_OPENHOP_ROTATION`/`…_EGRESS_MODE`, config `openhopEgressMode` default `auto`): `vpn` (`vpn.ts`) binds to detected VPN adapter local address, fails closed when none; `custom` cycles SOCKS list (`openhopCustomProxy`/`VAPECODE_OPENHOP_CUSTOM_PROXY`); `wireguard` (`wireguard.ts`) manages `wireproxy` from `~/.vapecode/wireguard/profiles` (port `VAPECODE_OPENHOP_WIREGUARD_PORT` default 40110), no auto-download. Tests: `test:vpn-custom`, `test:wireguard`.
- Tor: shared-burn pre-filter (`tor.ts`, `torManager.ts`: `ExcludeExitNodes` from listed relays, managed-Tor only via PID+control port). Managed Tor auto-download: pinned Tor Expert Bundle (16.0.4 / tor 0.4.9.18, SHA256 in `TOR_PIN`), checksum-verified, system-tar extracted, spawned on 9050/9051; dir `~/.vapecode/tor` (Windows `%LOCALAPPDATA%\vapecode\tor`). Rotation chain in `tor.ts hopTorOnce`. Disable: `VAPECODE_SKIP_TOR=1|true|yes|on`. Tests: `test:tor-auto`, `test:tor-prefilter`.
- WARP keeper (`warpKeeper.ts`, config `openhopWarpKeeper` default on, env `VAPECODE_OPENHOP_WARP_KEEPER`; off if config unreadable/test) + clean-endpoint heal (`cleanEndpoint.ts`, `openhopCleanEndpoint`, env `VAPECODE_OPENHOP_CLEAN_ENDPOINT`): detached throttled checks on fetch entry, repair = reconnect → endpoint reset/key rotation → fastest clean endpoint. Tests: `test:warp-keeper`, `test:clean-endpoint`.
- Pacing (`telemetry.ts: paceForBlock`, config `openhopPacing` default on, env `VAPECODE_OPENHOP_PACING`): token-bucket waits, logged, stats `pacingWaits`/`pacingWaitedMs`; off if config unreadable/test. Test: `test:pacing`.
- Daily unburn sweep: detached single-flight on fetch entry; reset instant from provider response (`identity.ts providerResetAtFromResponse`: Retry-After, `resetsAt`/`resetAt`), fallback local `00:05 UTC`. Expired ledger entries removed, pool endpoints re-probed. Test: `test:unburn`.
- Release signing (`src/services/release/signing.ts`, `scripts/release/sign-release.mjs`): optional Ed25519 `.sig` over `SHA256SUMS` when `RELEASE_SIGNING_KEY` secret set; installer verifies when `VAPECODE_RELEASE_PUBLIC_KEY_*` configured, fails closed. Test: `test:signing`.
- Diagnostics: `vapecode openhop report [--json]` (`reportBundle.ts`, redacts secrets/IPs/log tail) and `vapecode openhop doctor [--live] [--json]` (`doctor.ts`, exits 1 on fail; probe `VAPECODE_OPENHOP_DOCTOR_PROBE_MS` default 1200). Handlers in `src/cli/handlers/vapecodeOpenHop.ts`, registered under `openhop` in `src/main.tsx`. Tests: `test:report`, `test:doctor`.
- `/openhop` panel (`src/components/openhop/`, replaces `/openhop-stats`+`/openhop-turbo`): Pane+Tabs (Stats/Config/Logs) like `/config`. Events append to `<vapecodeRoot>/openhop.log` (1 MB, tail-keep). Reset Cache via broker `POST /cache/reset` then deletes local `openhop_*.json` except `openhop-broker.json`.

**Freebuff provider** (`src/services/freebuff/`)

- `src/utils/temptf/index.ts` — temp.tf client (`getNewAddress`, `getAddressInbox`, `getLatestCode`; POST `/api/check` needs temp.tf Origin/Referer).
- `warp.ts` (`rotateFreebuffIp` via OpenHop `hopWarpOnce`; `VAPECODE_FREEBUFF_WARP=0` skips), `login.ts` (Playwright + system Chrome, persistent profile `freebuff-profile`, auth file `freebuff-auth.json`; temp.tf signup → freebuff.com login → code exchange on `www.codebuff.com` → CLI token; email-throttle detection + WARP rotate), `api.ts` (catalog `GET /api/v1/freebuff/models` cached `<root>/cache/freebuff-models.json`; Ed25519 device signing; `ensureFreebuffSession`, `ensureFreebuffRun`, `freebuffCompletionMetadata`).
- Provider `src/services/provider/providers/freebuff.ts` (id `freebuff`, `https://www.codebuff.com/api/v1`, chat-completions; env `FREEBUFF_API_KEY`/`FREEBUFF_AUTH_TOKEN` else auth-file token via `freebuff:auth`). Picker special-cases it (`getFreebuffCatalogModelsForOptions`). CLI: `vapecode freebuff login [--attempts n] [--headless] [--no-rotate]`, `models [--refresh]` (`src/cli/handlers/vapecodeFreebuff.ts`).
- Request path: `requestHandler.ts` runs session+run before protocols; `headers.ts` adds catalog/client/version headers; `transport.ts` signs body; `openai-chat.ts` attaches `codebuff_metadata`. Known blocker: upstream 403 `free_mode_cli_required` for non-official-CLI callers — surfaced as-is. Auto-login (`ensureFreebuffToken`): single in-flight login, 60s cooldown, `VAPECODE_FREEBUFF_AUTO_LOGIN=0` disables (off under test unless `=1`).

**Model selection & startup**

- Resolves: `--model provider/model` → `OPENCODE_MODEL`/`VAPECODE_MODEL` → `"model"` in OpenCode config → `opencode/deepseek-v4.1-flash-free` (`src/utils/model/model.ts`, `modelOptions.ts`).
- Startup gate is optional/skippable: `src/components/OpenCodeSignIn.tsx` (device OAuth) inside `src/components/Onboarding.tsx`; `/connect` panel (`src/components/connect/ConnectPanel.tsx`: provider list → manage/method → Form fields → OAuth; `console|zen|go --no-browser` prefill; `/connect <providerID>` deep-links). Panel nav: Esc dismisses only at root; Esc/left go back elsewhere (OAuth back aborts); text fields keep both keys. `useOpenCodeDeviceAuth` has `enabled` gate. Bypassed by `VAPECODE_SKIP_AUTH=1`, existing credentials, headless `-p`; never during install.

**Vapecode features**

- Branding: `src/components/LogoV2/WelcomeV2.tsx`.
- `/yolo` (`src/commands/yolo/`) + Shift+Tab cycle entry (`src/utils/permissions/getNextPermissionMode.ts`).
- Local WebSearch fallback (`src/tools/WebSearchTool/`).
- Installer/updater: `src/services/release/install.ts` downloads from `https://github.com/bayusetiawan42/vapecode/releases/latest/download` (`.gz` native, fallback `vapecode.mjs.gz` needs Bun) into `~/.vapecode`, launcher `~/.local/bin`, optional PATH. Releases ship only `.gz` + 4 scripts + `SHA256SUMS`; installers require `.gz`, verify checksum if present, no raw-name fallback (pre-0.4.0 must re-run one-liner). `vapecode install` → `src/cli/handlers/vapecodeInstall.ts`; `update|upgrade` → `src/cli/update.ts` (fetches latest `update.sh`/`update.ps1` first, falls back to built-in). Test env: `VAPECODE_INSTALL_DIR`, `VAPECODE_BIN_DIR`, `VAPECODE_RELEASE_URL`, `VAPECODE_NATIVE_BIN`, `VAPECODE_BUNDLE`, `VAPECODE_BUN_BIN`. Progress bar: `src/services/release/progress.ts` (40-wide ASCII, `install.sh`/`install.ps1` mirror it). `warpSetup.ts ensureWarp` best-effort installs WARP (`VAPECODE_SKIP_WARP=1` skips; `VAPECODE_WARP_CLI` override), never fails install. Workflow `.github/workflows/release.yml` builds matrix under Bun 1.5.0, optional macOS/Windows signing, `compress-release.mjs` gzip+sums, `check-release-assets.mjs` enforces contract.

## Notes

- Legacy Claude installer (`src/commands/install.tsx`, `src/utils/nativeInstaller/*`, `installHandler` in `src/cli/handlers/util.tsx`) exists but dead — do not wire `vapecode install`/`update` back to it.
- Do NOT reorganize: `src/components/` (404 files, feature folders only), `src/hooks/` (83 flat), `src/ink/`+`src/ink.ts`, `src/bridge|remote|server|daemon|ssh|upstreamproxy/`, `src/vendor-stubs/`+`src/native-ts/` (alias-bound in preload/tsconfig/build), `fetches/announce.fetches` (public GitHub raw URL). `src/` stays package root.
- Reconstructed files: keep edits narrow, verify imports with `bun run scan` when adding files, prefer `.js` extension in relative TS imports.
- Release workflow needs `gh workflow` scope (`gh auth refresh -s workflow`).
- **OpenHop live verification needs isolation.** Real-rotation tests/probes conflict with host WARP (`127.0.0.1:40000`) — use Docker/WSL, never the host running vapecode. Prefer mock suites (`test:openhop`, `test:quota`), then upstream source review (`anomalyco/opencode` `provider-error.ts`, `to-session-error.ts`), live probe only in Docker/WSL.
