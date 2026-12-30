# Changelog

<!--
Vapecode changelog. Newest version first. Feature/fix commits append their
entry under `## Unreleased` (the top section); the bump commit renames
`## Unreleased` to `## <x.y.z>` and opens a fresh empty `## Unreleased`
above it. Never add or edit entries under an already-released `## <x.y.z>`
section (one that has a matching `v<x.y.z>` tag). This file is fetched at
runtime by src/services/release/releaseNotes.ts and parsed by
scripts/release/extract-release-notes.mjs for GitHub release notes.
-->

## Unreleased

- fix(openhop): port the reference guard's limit-avoidance gaps — a one-token test-IP probe verifies each fresh egress before the real request is spent on it (config `openhopTestIpFirst`, env `VAPECODE_OPENHOP_TEST_IP`, spent blocks burn silently without the user seeing a 429); the turbo circuit breaker now tolerates 15 surviving epochs like the reference's 15 failed hops instead of surfacing the limit after 3; Tor fallback defaults on (config opt-out, env `VAPECODE_OPENHOP_TOR_FALLBACK`); the shared burn list syncs every 15 min instead of 90 (matching the reference feed cadence and minimum ask gap), and the pre-request check probes identity once on cold start so a first fetch after restart cannot spend its request discovering a block burned before the sync landed; address pacing ports reference `pacing.py` (≥20 working shared addresses/day → 300s gap before taking another, ≥30 → 900s, ≥50 → 2400s, persisted in `openhop-pacing.json`); the local burn ledger now expires at the real 01:05 UTC daily reset instead of 00:05, and upstream's fabricated 60–75 min `Retry-After` is discarded everywhere instead of un-burning spent blocks early. Tests: `bun run test:openhop`, `test:unburn`, `test:shared-burn`, `test:pacing`.
- feat(freebuff): rewrite browser sign-in as human-in-the-loop without Playwright — the system Chrome/Edge is spawned directly and driven passively over CDP (cookie reads, navigation, focus; consent clicks only on the authenticated Codebuff page, never the login/Turnstile page), with a terminal guide that auto-copies the temp.tf email and then the OTP to the clipboard (`c` re-copy, `o` focus browser, `r` restart cycle, `Enter` re-check, `Esc` cancel), polls the inbox for the whole cycle, detects the session cookie, and on any failure rotates the WARP IP and respawns; non-TTY/REPL-owned stdin fails fast, `--headless` is a deprecated no-op, and `playwright-core` is removed. Test: `bun run test:freebuff`.
- fix(freebuff): automatically click "Use another account" when the persistent browser profile lands on the "Welcome back" account chooser, so each sign-in enters the fresh temp.tf address instead of waiting on the remembered account's form. Test: `bun run test:freebuff`.
- fix(freebuff): resolve sign-in form inputs directly from the live DOM instead of gating on the page URL — the code-page readiness check no longer requires a `/login/email` URL (SPA navigation can change the URL and re-render the form before the page settles, detaching the node that was found), and the email/code locators are re-resolved and re-waited immediately before `fill()`. Test: `bun run test:freebuff`.
- fix(freebuff): detect a Cloudflare human-verification page during browser sign-in, bring Chrome to the front, and wait for the user to complete it instead of timing out and retrying with a fresh temp.tf address; the check is also run before the email field appears, never clicks the challenge automatically, and stops the login entirely on timeout (headless runs fail fast with a headed-browser remedy). Test: `bun run test:freebuff`.
- fix(release): compiled binaries and standalone bundles no longer adopt the working directory's build constants — Bun auto-loads `$cwd/bunfig.toml` (and its preload) even in `bun build --compile` executables, so running an installed binary inside a repo with a `bunfig.toml` preload that imports `src/macro.ts` overrode `globalThis.MACRO` and made the old binary report the repo's version (plus `PACKAGE_URL`/`BUILD_TIME`/`VERSION_CHANGELOG`); `src/macro.ts` now only honors a preloaded MACRO when the module itself is loaded from dev source, so baked values always win in bundles. Installers (`vapecode install`/`update` and `scripts/dev/install-local.mjs`) now probe `--version` from the home directory so the staged-artifact version check can't be lied to by a project bunfig. Dev (`bun run dev`) is unchanged.
## 0.5.25

- fix(ui): classic (main-screen) mode now renders exactly one blank line before the welcome header (REPL logo and onboarding banner), so the banner no longer collides with shell text printed before launch; fullscreen alt-screen is unchanged. No test: the leading gap is gated on `isFullscreenEnvEnabled()` in `Messages.tsx`/`Onboarding.tsx` and covered by `bun run scan`.
- fix(ui): the welcome header's provider suffix now follows the active model instead of the default selection — `getProviderLabelForModel` resolves the shown model (session/viewed agent) to its provider display name (`OpenHop`, `OpenCode`, `Anthropic`, …), so `/model` switches and other providers no longer keep a stale `· OpenHop` (or a raw provider id) on the right. Falls back to the configured default provider for empty/unknown models. Test: `bun scripts/tests/test-welcome-header.mts`.
- docs(repo): present Vapecode as a normal terminal AI coding agent — README rewritten without free/unlimited or Claude Code rebrand framing (install, features, usage, providers, and development only, non-affiliation disclaimer kept), package renamed `claude-code-opencode` → `vapecode` with a neutral description, stale root assets removed, the 2026-12-27 audit archived under `docs/audits/`, and the local agent prompt filed at `docs/ollie.md`. Gitignored `dist/`/`tmp/` research trees cleaned locally. A follow-up simplification (plain-language intro, emoji feature cards, FAQ accordions) was reverted the same day for template bloat; the README now stays minimal at 84 lines (install, commands, providers, development, no features or FAQ section).
- fix(openhop): shared burn report failures now back off instead of repeating on every 429 — a 404 from the write route (live service paused) counts as server trouble and enters the same exponential backoff, concurrent reports for one block share a single POST, a failed block is suppressed for 60s, and the logged reason keeps the numeric status when the server sends no error code. Test: `bun run test:shared-burn`.

## 0.5.24

- feat(freebuff): mark the provider `Freebuff (experimental)` everywhere its name is shown (model picker provider rows and headers, `/connect`, `vapecode models list`), since the upstream chat gate and temp.tf sign-in are still evolving.
- feat(freebuff): auto-login on the request path — a missing stored token or a 401/403 admission rejection now runs the temp.tf browser sign-in once (single-flight shared by concurrent attempts, 60s failure cooldown, env opt-out `VAPECODE_FREEBUFF_AUTO_LOGIN=0`, off under `NODE_ENV=test` unless opted in) and retries admission+run with the fresh token instead of telling the user to run `vapecode freebuff login` mid-request; `vapecode freebuff models` auto-logs in the same way when no token is stored. Test: `bun run test:freebuff`.
- fix(freebuff): route the sign-in browser through the local WARP SOCKS proxy (`127.0.0.1:40000`, or `VAPECODE_FREEBUFF_PROXY` / `loginFreebuff({ proxy })`; `direct`/`0`/`off`/`none` disables it) so WARP rotation changes the browser egress IP, and translate upstream `403 free_mode_cli_required` into a terminal explained refusal (`x-should-retry: false`) pointing at the official Freebuff CLI / OpenHop models. Test: `bun run test:freebuff`.
- feat(freebuff): add `vapecode freebuff login` with temp.tf address sign-in (browser via `playwright-core` + system Chrome), automatic retry on `account_deleted`, rate-limit detection ("We've sent several emails to this address already…") with WARP rotation, and exchange of the NextAuth session for a Codebuff CLI bearer token (login → Continue as → Approve); saved to `~/.vapecode/freebuff-auth.json`. Temp.tf client lives in `src/utils/temptf/`. Test: `bun run test:freebuff`.
- feat(freebuff): add the `freebuff` provider (`www.codebuff.com/api/v1`, OpenAI-compatible chat) with `vapecode freebuff models [--refresh]`, server model catalog caching, catalog-handle mapping, device-key request signing (Ed25519), and `/api/v1/freebuff/session/admission` preflight. Note: Freebuff's chat endpoint currently refuses direct API calls with `free_mode_cli_required` (free mode is limited to the official Freebuff CLI), so vapecode surfaces that server message instead of a completion.
- feat(release): optional Ed25519 signing of `SHA256SUMS` — release workflow signs the manifest into `SHA256SUMS.sig` when the `RELEASE_SIGNING_KEY` secret is set (`scripts/release/sign-release.mjs sign|verify`, `src/services/release/signing.ts`); the TS installer verifies the signature when `VAPECODE_RELEASE_PUBLIC_KEY_PEM`/`VAPECODE_RELEASE_PUBLIC_KEY_FILE` is configured and fails closed on a bad signature while keeping the old best-effort behavior when no `.sig` is published. `check-release-assets` accepts the optional `.sig`. Test: `bun run test:signing`.
- feat(openhop): add `vapecode openhop report [--json]` — a diagnostic bundle (doctor checks, redacted stats, shared burn/VPN/WireGuard/edge-pin state, state file list, redacted log tail) that strips home paths, usernames, tokens/passwords, IPv4 last octets and IPv6 suffixes before output; reference `report_bundle` idea. Test: `bun run test:report`.
- feat(openhop): add opt-in IPv6 edge pinning (reference Zen Lane / `zen_proxy`) — OpenCode host connections resolve the Cloudflare edge IPv6 pool (`opencode.ai`/`opencode.com`, AAAAs cached 5 minutes) and connect straight to a pinned edge address from the chosen local IPv6 source (WARP-range IPv6 first, or `VAPECODE_OPENHOP_PIN_LOCAL`). Toggle "IPv6 Edge Pin" in `/openhop` Config (config `openhopEdgePin`, default off) or env `VAPECODE_OPENHOP_EDGE_PIN=1`; overrides `VAPECODE_OPENHOP_EDGE_IPS`, `VAPECODE_OPENHOP_EDGE_HOSTS`; Stats shows edge/local/pinned connection count. Test: `bun run test:edge-pin`.
- feat(openhop): add `vpn`, `custom` and `wireguard` egress modes — `vpn` detects the VPN network adapter (or uses `openhopVpnAddress` / `VAPECODE_OPENHOP_VPN_ADDRESS`) and binds outbound sockets to its local address, rotating waits for the user to switch server in the VPN app; `custom` uses a SOCKS proxy list (`openhopCustomProxy` / `VAPECODE_OPENHOP_CUSTOM_PROXY`) and rotates through it; `wireguard` runs `wireproxy` on `*.conf` profiles in `~/.vapecode/wireguard/profiles` with a generated `[Socks5] BindAddress`, rotates by profile switch, and reports as `vpn` to the shared burn list. Select via `/openhop` Config (Egress mode cycles auto/warp/tor/vpn/custom/wireguard, WireGuard profile cycles profiles) or config `openhopEgressMode`/env `VAPECODE_OPENHOP_EGRESS_MODE` or `VAPECODE_OPENHOP_ROTATION`; Stats shows the active mode. `wireproxy` is taken from `VAPECODE_WIREPROXY_BIN` or PATH (not downloaded automatically). Tests: `bun run test:vpn-custom`, `bun run test:wireguard`.
- feat(openhop): add `vapecode openhop doctor [--live] [--json]` — checks OpenHop enable/rotation mode, egress proxy reachability, WARP/Tor state (foreign Tor reported, never touched), shared burn list sync/state, pacing/keeper/clean-endpoint switches, the local state directory, and with `--live` compares the direct and proxy egress IP for leaks; exits non-zero when a check fails. Test: `bun run test:doctor`.
- feat(openhop): Tor exits on the shared burn list are now skipped before Tor picks a circuit — the managed Tor's consensus relays (`GETINFO ns/all`, owned control port only, cached 1 hour) are matched against the day-salted shared list and applied as session `ExcludeExitNodes` (empty list clears it); foreign Tor is never touched. Stats shows "Tor exit filter: N excluded of M relays"; Logs records changes. Test: `bun run test:tor-prefilter`.
- feat(openhop): add clean Cloudflare WARP endpoints (reference `clean_endpoint`) — when normal WARP repair fails, benchmark the known clean endpoints and connect through the fastest reachable one (`warp-cli tunnel endpoint set`, key rotation, connect). Config `openhopCleanEndpoint` (default on), toggle "Clean WARP Endpoint" in `/openhop`, env `VAPECODE_OPENHOP_CLEAN_ENDPOINT=0|1`; Stats shows the active endpoint/latency/switch count, Logs records switches. Test: `bun run test:clean-endpoint`.
- feat(openhop): add the WARP keeper (reference `warp_keeper` auto-repair duty) — while OpenHop traffic is flowing, a throttled detached check verifies WARP reports connected and its local proxy port answers, and runs the existing repair chain (reconnect, then endpoint reset + key rotation) when either is down; WARP stays in isolated proxy mode (TUN is not forced, so the host connection is untouched). Config `openhopWarpKeeper` (default on), toggle "WARP Keeper" in `/openhop`, env `VAPECODE_OPENHOP_WARP_KEEPER=0|1`, interval `VAPECODE_OPENHOP_WARP_KEEPER_INTERVAL_MS` (default 60s); Stats shows state/last check/repair count and Logs records repairs. Test: `bun run test:warp-keeper`.
- feat(openhop): token-bucket pacing is now on by default (config `openhopPacing`, toggle "Pacing" in the `/openhop` Config tab, env override `VAPECODE_OPENHOP_PACING=0|1`) so a fresh shared egress is not spent in one burst; the Stats tab shows total waits and waited time, and each wait is logged. Tests and unreadable configs stay off unless the env opts in.
- feat(openhop): add the cross-user shared burn list (the reference OpenHop "Turbo" protocol) — a confirmed free-limit hit reports the used-up exit to openhop.cfd through that exit itself before rotating (day-salted 16-char SHA-256 key, 01:05 UTC expiry, random per-install id; no route means nothing is sent, custom proxies are never reported), and every fetch refreshes the cached list incrementally so WARP/Tor/pooled selection and the pre-request check skip addresses other users already used up today; toggle in `/openhop` Config ("Shared Burn List", config `openhopSharedBurn` default on) or env `VAPECODE_OPENHOP_SHARED_BURN`, service URL `VAPECODE_OPENHOP_SHARED_BURN_URL`/`OPENHOP_TURBO_URL`, local test route `VAPECODE_OPENHOP_SHARED_BURN_ROUTE=direct`, Stats shows the live listed count, Reset Cache clears it
- fix(openhop): background work is now on-demand only — pool refill, predictive standby prep, and the Tor safety miner no longer hop WARP while no fetch is recent (they run only in flight / in a short post-fetch grace, `VAPECODE_OPENHOP_IDLE_GRACE_MS`; `VAPECODE_OPENHOP_BACKGROUND=1` restores always-on), OpenHop timers are torn down on graceful exit, and graceful shutdown closes the gateway — an idle session can no longer churn the host WARP tunnel

## 0.5.23

- feat(ui): the `?` shortcut palette now lists `ctrl+l` to redraw the screen and `ctrl+shift+z` to toggle zen mode (both resolved live from keybindings, so rebinding shows through)
- fix(provider): a third OpenCode sign-in now becomes a bucket instead of getting stranded in the connect store — sign-in mirrors the new OAuth account into `vapecode-buckets.json`, the `/connect` bucket list and request resolution heal any already-stranded accounts once, so every signed-in account joins rotation
- fix(ui): `/connect` footer no longer renders `← to backEsc to back` — the two back hints were grouped in one fragment, so `Byline`'s separator missed them; they are now a single `←/Esc to back` hint
- fix(ui): dark diff backgrounds now match Claude Code (`rgb(2,40,0)` green / `rgb(61,1,0)` red instead of the brighter 256-color cube values) — syntax diffs detect truecolor terminals without `COLORTERM` (Windows Terminal `WT_SESSION`, VS Code xterm.js, chalk level 3) instead of falling back to `rgb(0,95,0)`/`rgb(95,0,0)`, while `NO_COLOR`/`FORCE_COLOR=0` and the tmux clamp still force 256-color output
- fix(openhop): panel polish — `--json` works again (the command wrapper forwards args to the panel's `call`), the starting status uses a readable color, footers match the real keys (`q`/`Esc` close, Enter toggles only in Config), focused Config rows are bold, messages use semantic colors, missing Tor control shows "not configured" instead of "(undefined)", the panel fits narrow terminals, Stats/Logs skip unchanged re-renders, and Logs shows a color legend
- fix(ui): `/model` uses `dimColor` instead of low-contrast `subtle` text, aligns its title color with other pickers, replaces Claude-specific header copy, colors provider statuses semantically, shows `and N more…` on the provider list, adds `/` search (FuzzyPicker) for providers and models, and explains unavailable provider rows instead of ignoring Enter
- fix(ui): `/connect` provider list now sits inside the shared Pane frame and shows the double-press exit hint, live search results can be navigated and selected with Enter (Esc clears the query), provider titles use display names instead of raw IDs, and footer hints use consistent keycaps with Enter-to-save in the key prompt
- feat(ui): new `/tui [fullscreen|classic]` command switches the terminal renderer in place and saves the choice as `tui` in `settings.json` — running `/tui` with no argument toggles, `/tui status` prints the active renderer, and env vars `CLAUDE_CODE_NO_FLICKER` / `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` still override a session (the command says which one keeps the renderer); classic is now the default, so fullscreen alt-screen with virtual scrolling only turns on after `/tui fullscreen`
- perf(ui): inline base64 sourcemaps are removed from 548 source files (−11.8 MB of source to parse at dev startup), rare command modules (migrations, teleport, direct connect, LSP, worktree, synthetic output, sandbox adapter) now load lazily instead of on every startup, and fullscreen virtual scrolling is available through `/tui fullscreen` (classic stays the default) so long transcripts mount only the visible rows
- perf(ui): lighter startup and smoother runtime — streaming previews now update React only when a new line becomes visible (full raw text stays in a ref so interrupts keep partial replies), the bundled catalog no longer re-stringifies and hashes its whole 2.9 MB provider map on startup and its network refresh waits until after the first REPL frame, changelog parsing and logo header data are cached across renders, and the PR status `gh` poll waits 8 seconds after mount instead of spawning during startup
- feat(provider): `/model` now detects when a running 9Router requires an API key even though `/v1/models` answers without one — a lightweight inference auth probe (`{}` body, no model run) marks 9Router as "Auth required", dims its row and hides its models until the key is set, and Enter on that row opens `/connect 9router`
- fix(provider): 9Router no longer fails with `401 Missing API key` without a way to enter the key — `/connect 9router` now opens the API-key panel and saves `providers.9router.options.apiKey`, the Connect list shows 9Router as "API key setup" until a real key is set (local base URL alone no longer counts as connected), and a 401 from 9Router now tells you to copy the key from Settings → API Keys and run `/connect 9router` or set `NINEROUTER_API_KEY`
- feat(display): thinking blocks are now hidden by default (`hideThinkingBlocks` defaults to true) to keep the transcript clean; add a spinner tip pointing users to `meta+h` (or the `/config` toggle) to show the model's thinking process
- fix(provider): bucket rotation errors are now short and user-friendly — when every bucket fails the plain translated upstream error is shown (e.g. the 429 rate-limit message) with no bucket streak, cooldown, or `/connect` details appended; rotation itself stays silent
- fix(provider): 9Router models now use the context window and limits that 9Router publishes at runtime instead of falling back to the 200k default — nested model ids (e.g. `9router/z-zai/glm-5.3-free`) resolve through the discovered metadata, the parser reads both top-level (`context_length`, `max_completion_tokens`) and `capabilities` (`contextWindow`, `maxOutput`) fields plus `thinking_levels`, vision, tools, and temperature flags, and ignores `max_context_length` (the trained cap that overstates the loaded window)
- feat(permissions): the Shift+Tab permission-mode cycle now runs in a fixed order — no mode → auto mode → accept edits → plan mode → accept everything → back to no mode — with unavailable modes (auto gate off, YOLO killswitch) skipped in place instead of rerouting the cycle
- feat(provider): multiple credentials per provider ("provider buckets") in a unified `vapecode-buckets.json` store (atomic, `0o600`, lock-guarded) with lazy migration from `vapecode-auth.json` and `opencode.json` keys — manage buckets from `/connect` (add/rename/enable/disable/set-active/remove with per-bucket cooldown and auth-error status) and rotate automatically to the next ready bucket of the same provider on rate-limit, quota, auth, or provider-internal failures up to 10 consecutive rotations per request (error streak resets on any success and at each new request, winner sticks as active); toggle in `/config` ("Auto-rotate to available bucket provider", default on, env `VAPECODE_BUCKET_AUTOROTATE`/`VAPECODE_BUCKET_MAX_ROTATIONS`); `openhop` stays strictly anonymous and env credentials stay single-source
- feat(provider): split `openhop` and `opencode` into separate providers so their gateways never collide — `openhop` serves only `*-free` models anonymously with OpenHop egress rotation (no `/connect`), while `opencode` always requires `/connect` (or `OPENCODE_API_KEY`), lists free models on free plans and paid/`$0` models on paid plans, and calls OpenCode directly without OpenHop rotation even on `*-free` models; default selection without `/connect` is now `openhop/deepseek-v4.1-flash-free`
- feat(provider): add `9router` local provider support (default `http://localhost:20128/v1`, override via `NINEROUTER_BASE_URL` or `providers.9router.options.baseURL`) — requires a running 9router service with no `/connect` sign-in, probes `/v1/models` live when `/model` opens, lists `9Router` with running/offline status (Enter retries when offline), sends `NINEROUTER_API_KEY` or config `apiKey` only when configured, and supports `vapecode models list 9router`
- fix(openhop): rotation no longer wastes hops or leaks its own errors — gateway 502s and socket resets during a hop are self-inflicted and now retry invisibly on the same egress without spending the rotation budget (turbo or not), transient resets earn a same-egress retry before any rotation, predictive standby prep only rotates after a real burn, and a dead/flapping WARP proxy fails over to Tor (now always in the candidate chain via managed Tor) instead of a direct connection; the give-up 502 also survives error translation as non-retryable so the outer attempt budget is not burned on our own dead egress path
- fix(openhop): a tunnel refused while the egress relay is mid-hop no longer fails the request as a terminal `502` — the local gateway's own 502 is now retried inside the fetch (and Bun's "Proxy refused to open a tunnel" wording counts as a transient network error), so rotation keeps its full attempt budget instead of burning it on relay hiccups; a genuine upstream 502 still passes through untouched
- fix(openhop): burned egress blocks now unburn from the provider's own reset time instead of only a locally assumed daily boundary — a burn stores the response's `Retry-After` or absolute `resetsAt` when the provider sends one (legacy entries keep the local fallback), and each OpenHop request schedules a background sweep (never blocking the request) that removes entries past that instant from the shared ledger and re-verifies pooled endpoints before readmitting them, instead of leaving yesterday's entries in the file until a new burn happens to rewrite it
- feat(model): `/model` is now two steps, provider first, then its models, and only connected providers contribute models (OpenCode's free lane stays open without sign-in); providers you have not connected yet still show dimmed, and Enter on one opens `/connect` at that provider instead of an empty list. Esc or the left arrow goes back from a provider's models to the provider list
- fix(connect): `/connect` navigation now matches what the keys say: Esc goes back one step in sub-steps and only dismisses at the root list, the left arrow goes back too (except while typing, where it keeps moving the cursor), and leaving the OAuth step aborts the attempt instead of closing the panel; `/connect <provider>` also opens the panel directly at that provider

## 0.5.22

- feat(provider): free-gateway requests now look like the official client — session/project headers plus W3C/B3 trace headers that rotate with egress, a User-Agent version the gateway's own 426 minimum teaches (learned at request time, never downgraded), and honest `403`/`426` explanations with the `/connect` remedy instead of terse gateway wording
- feat(provider): after `/connect`, free models use your account token by default instead of the anonymous lane (quota then follows the account; `VAPECODE_OPENCODE_FREE_AUTH=public|oauth` overrides, and explicit env/config keys still win)
- feat(connect): the credential store now holds multiple OpenCode accounts in one v2 file (lazy migration from the old single-account format on first write) — sign in again to add an account instead of replacing the first, switch/rename/remove accounts from the `/connect` manage step, and refresh or invalid-token cleanup only ever touches the account it belongs to; `/disconnect` still clears everything
- feat(provider): request bodies to Zen hosts (`opencode.ai`, OpenCode and OpenCode Go) are now gzipped like the reference client — async compression at the transport layer for both translated protocols and Anthropic passthrough, with the `content-encoding` header aligned per attempt, a plain fallback on any failure, and kill switches `OPENCODE_DISABLE_GZIP` / `VAPECODE_DISABLE_GZIP`; compressed bodies stay Buffers so OpenHop rotation replay is unchanged
- feat(provider): per-API routing now mirrors OpenCode's `api.with()` — providers declare `apiRoutes` (path, auth header, metadata key per language API) and resolution follows the final API, so Zen's Google APIs hit `/google/v1beta` with `x-goog-api-key` and Messages hit `/anthropic/v1` with `x-api-key`; the old `apiPaths` field is gone
- feat(provider): upstream errors now classify like OpenCode's — a shared classifier (`route/classify.ts`) distinguishes media limits, byte-size payloads, context overflow, quota, auth, content-filter, and invalid-reasoning failures with the reference priority order (payload before overflow, quota before auth), wired additively into the bridge translator, the SDK error tags, and the retry gate; throttle and quota shapes no longer misroute into compaction or credential hints
- feat(connect): `/connect` is now a panel modeled on OpenCode's — pick a provider from a searchable list (with connection status), then sign in with device OAuth or paste an API key for BYOK providers (masked, saved to your config the resolver already reads), all without leaving the terminal; a new generic sequential Form component powers the panel's steps
- fix(openhop): Turbo mode now has a circuit breaker — when the free limit survives several verified egress rotations (the upstream quota no longer follows the IP), it stops rotating, surfaces the 429 once with an honest hint, and points you to `/connect`, the daily reset, or your own API key instead of hanging and hammering upstream (override with `VAPECODE_OPENHOP_CIRCUIT_BREAKER`, `0` disables)
- feat(provider): the model catalog now ships bundled with Vapecode like OpenCode's own — a synced snapshot (generated by `scripts/release/sync-catalog.mjs` from OpenCode's bundled catalogs + models.dev) seeds the picker offline and on first run, while the runtime feeds still refresh it when online
- feat(provider): registered OpenCode Go, Kilo, ZenMux, OrcaRouter, and TokenRouter as first-class providers (declared base URLs + env auth); any other catalog provider now resolves generically with its catalog credentials instead of being invisible

## 0.5.21

- feat(openhop): Tor now installs itself on first use, like the reference OpenHop — when a Tor hop is needed and no Tor is running, Vapecode downloads the pinned Tor Expert Bundle (SHA256-verified, multi-mirror), extracts it under the install root, and spawns it detached on 127.0.0.1:9050; rotation falls back NEWNYM → automatic managed Tor → Tor Browser → owned restart, and a Tor you already run is never killed or reconfigured (disable with `VAPECODE_SKIP_TOR=1`)
- fix(render): streaming thinking block no longer lingers after end_turn — it duplicated the final message's thinking block at the bottom of the transcript and its visibility was memoized on a state object that never changes again once the model goes idle

- fix(render): meta+h hide now takes effect on finished thinking rows too (MessageRow memo comparator ignored the toggle, so a thinking block rendered before the flip — e.g. at end_turn — stayed visible)

- fix(spinner): thinking label now switches to "still thinking" after 8s of the thinking phase itself (it compared against the global animation clock, so every phase after the app's first 8s read "still thinking" immediately)

- fix(diff): restore syntax highlighting in diffs (color-diff read hljs 10's `emitter` instead of hljs 11's `_emitter`, crashing into the plain fallback)
- feat(input): meta+h hides/shows thinking blocks (display only) with a "meta+h to hide thinking" hint on the Thinking label and a persisted Hide thinking blocks toggle in /config

## 0.5.20

- fix(compact): /compact no longer dead-ends on an over-limit history — context-length rejections from OpenAI-compatible gateways ("more tokens than this model's maximum context length", previously forwarded verbatim and missed by every "prompt is too long" check) are now normalized to the canonical prompt-too-long form (with token counts preserved when present), and compact's prompt-too-long retry truncates the oldest groups to fit the model's effective window instead of a fixed 20%, so a single /compact recovers instead of reporting the upstream 400 and asking for compaction
- fix(compact): a detailed summary that exceeds the 20K compact output cap no longer fails /compact with the output-token error verbatim — compact now retries once at the model's escalated output budget, then once on a head-truncated summarize set, and finally salvages the partial summary (unclosed `</summary>` tolerated) instead of discarding it
- feat(subagents): removed the PLAY_ICON play indicator from subagent rows

## 0.5.19

- feat(spinner): thinking status is now just two labels (`thinking` → `still thinking` after 8s), replacing the escalating quote ladder; the THINKING_QUOTES table is gone
- fix(ui-copy): antislop sweep of user-visible UI copy (installed `antislop` skill, v4.1.7; audit 2026-12-25) — rendered em dashes removed everywhere they appeared as a house style (OpenHop panel status/quotes, legacy dialogs, help, REPL hints; commas/colons/periods/parentheses instead, wording and meaning unchanged including the legally-reviewed AutoMode/Grove consent copy), exclamatory copy suffixes dropped (`(Copied!)` → `(Copied)`, "Got it, thanks!" → "Got it"), Esc dismiss verbs standardized on the codebase's existing patterns (`Esc to cancel` for confirm prompts, `Esc to go back` for navigation), and Onboarding's hardcoded `width={70}` now clamps to the terminal width instead of overflowing narrow terminals; Claude/Claude Code branding strings intentionally left as-is
- fix(errors): an upstream 503 ("Endpoint is unavailable") is now shown as a provider-side outage — "The model provider is temporarily unavailable — its servers may be restarting or under maintenance right now. This is on the provider side, not a Vapecode problem: wait a moment and retry, or switch to another model" (with the upstream detail kept in parentheses) — instead of forwarding the gateway's terse wording verbatim, which read like a Vapecode failure
- fix(webfetch): WebFetch no longer preflights every new domain against Anthropic's `api.anthropic.com/api/web/domain_info` blocklist (removed, along with the `skipWebFetchPreflight` setting and its init telemetry field) — that check only ever reflected Anthropic's own scraping policy, leaked every fetched hostname to Anthropic, and fail-closed killed the fetch whenever the endpoint was unreachable; per-domain permission prompts remain the gate
- fix(api-errors): generic 401/403s no longer say "Please run /login" (a command vapecode does not have) — the provider's own message is shown as-is, so bridge hints like "No credentials found … Configure it in OpenCode or set …" read correctly
- fix(subagent-view): subagent panel bullets now use a width-matched pair — filled `●` (agent being viewed) / unfilled `○` (background agents) — replacing the previous `⏺`/`◯` mix whose unicode widths disagreed across states and platforms, shifting row alignment between viewed and unviewed rows

## 0.5.18

- feat(dev): local install scripts replace the online installer for development — `bun run install:native` installs the locally built native binary (`dist/vapecode[.exe]`) and `bun run install:sea` installs the standalone bundle, into the same global locations and launchers as `vapecode install` (plus `:Pbuild` variants that build first); accepts `--src`, respects `VAPECODE_INSTALL_DIR`/`VAPECODE_BIN_DIR`/`VAPECODE_BUN_BIN`, and probes `--version` before swapping in
- fix(resume): the end-of-turn line (`✻ Crunched for 2m 35s · done 7:03 PM`) no longer disappears after /exit + rejoin — turn_duration checkpoints are persisted to the session file but sometimes end up as dead-end leaves off the parentUuid chain when the next turn's first write chains past them, so resume dropped them; the chain builder now reattaches orphaned checkpoints by timestamp (display-only entries, never sent to the model)
- feat(subagent-view): inspecting a subagent/teammate now renders like the main screen — verbose tool UIs (Update diffs and full tool results instead of condensed one-liners), live streaming text/tool-use spinners, and the full prompt chrome (sticky prompt + new-messages pill); TeammateViewHeader remains as the panel title bar
- feat(turn): the end-of-turn line now shows the wall-clock finish time — `✻ Churned for 2m 41s · done 6:42 PM` — derived from the turn-duration message's own timestamp (locale-aware 12h/24h clock, no date), so resumed sessions keep the real done time
- fix(transcript): Ctrl+O transcript no longer freezes silently — it now has an explicit live-stream toggle (Ctrl+B inside the transcript, default OFF): entering Ctrl+O freezes at the entry-time message list so long tool output streaming in can't yank your reading position around, Ctrl+B switches to the live stream (tool calls, results, and text flow in; sticky-bottom follow keeps you pinned only while at the bottom), and Ctrl+B again re-freezes at the current point; the footer shows the current mode and shortcut. (Ctrl+E show-all is unchanged: it lifts the 30-message cap in the legacy non-virtualized path and is inert under fullscreen virtual scroll, which already shows everything.)

## 0.5.17

- feat(spinner): the "thinking" status now uses Whimsical Microcopy that escalates with wait time (`thinking...` → `still thinking...` → `brewing something good...` → `almost there...` → `worth the wait...`) instead of one static label; documented as a design principle in `DESIGN.md`
- feat(clear): /clear now starts a genuinely fresh session like /new — it returns no transcript messages and is not recorded in prompt history, so neither the command nor its echo lands in the new session (the old session stays untouched and resumable via /resume); description updated to "Start a new session with empty context; loops carry over, and the old one stays in /resume"
- chore(logo): removed the Opus 1M merge notice from under the welcome logo (and its seen-count config field); the voice-mode notice no longer waits for it
- feat(prompt): slash-command palette now shows a scroll hint under the visible window (`↑ N more  ↓ N more`, each side only when items are hidden on that side) so it is obvious the list continues above/below; applies to inline suggestions and the fullscreen overlay alike
- feat(branding): new Vapecode logo — the welcome/condensed Clawd mascot, the onboarding WelcomeV2 scene, and the `/openhop` ClawdPressure meter now render the tighter V-block silhouette (`▐▛███▛█` / `▝▜█████▀` / separated `▝▝   ▝▝` feet) across all poses and the Apple Terminal bg-fill variant, replacing the wider rounded box; composed row widths are 8/9/9 cells so existing layouts do not shift, the right arm renders in full, and the body row carries the full six-block layer after an earlier pass dropped one block in the middle

## 0.5.16

- feat(startup): pre-Ink startup spinner replaces the blank-terminal freeze before first render — a zero-import ANSI spinner (same glyph frames, 120ms cadence, and `claude` color as the REPL `Spinner`, labeled "Starting Vapecode…") starts in `cli.tsx` before `main.js` imports and stops at `createRoot()`; REPL-path only (subcommands and `-p` keep stdout clean), TTY-only, opt out with `VAPECODE_NO_STARTUP_SPINNER=1` or `NO_COLOR`, honors reduced-motion via `CLAUDE_CODE_PREFER_REDUCED_MOTION`

## 0.5.15

- fix(openhop): concurrent Vapecode sessions no longer rotate each other's egress away — the broker rotation lease is now fencing-token based (mandatory on renew/unlock, heartbeat clamped to the broker-max TTL) and owned by one shared helper; a rotator whose attempt snapshot is provably stale (epoch moved or block burned by a peer) adopts the peer-rotated address from its pre-hop probe instead of hopping again; pool refill, tunnel repair, and the background miner all run under the same lease (the scheduled refill previously double-acquired and silently never ran); standby identities are re-probed before adoption, and the burned ledger refreshes from disk on a throttled mtime recheck with pid-lock-serialized merge-on-write shared with the broker writer
- feat(openhop): Tor safety net (`openhopTorFallback`, default off; env `VAPECODE_OPENHOP_TOR_FALLBACK`) — when WARP rotation gives up completely, traffic flips to Tor (NEWNYM) instead of surfacing the free limit, while a leased background miner keeps hunting for a usable WARP block (trace-verified: block changed, not burnt today, warp on, stable across a re-probe) and flips traffic back automatically; an explicit rotation mode still wins over the state machine
- feat(openhop): new `/openhop` panel replaces `/openhop-stats` and `/openhop-turbo` — Pane+Tabs UI with a human status line first (Connected via WARP/Tor, all routes at limit, gateway starting), a ClawdPressure mascot that fills with the real claude color bottom-up by user-visible completion rate (retries included) with friendly quote bands, pruned actionable stats, Config toggles for Turbo Mode and Tor Fallback (Tor shows unavailable with reason when not configured), a coordinated two-step Reset Cache through the broker, and a scrollable Logs tab in recent-activity style (Enter/Esc both close); OpenHop events are also appended to `~/.vapecode/openhop.log` (1 MB cap)

## 0.5.14

- fix(prompt): the slash-command palette / autocomplete intermittently never appears after browsing history — the history index state could stay positive after a mode-filter change reset only its ref, which permanently suppressed suggestions (fixed by keeping state and ref in sync); a cleared/accepted suggestion also no longer blocks re-fetching for the same input token, and suggestions recompute when history navigation ends

## 0.5.13

- CCNVFA welcome header (upstream 2.1.x): the header now names the model of the subagent/teammate being viewed instead of always the session model (both fullscreen and condensed paths); agent names and working folders are sanitized before display so ANSI/control characters or newlines cannot inject terminal sequences or split header lines (width-aware CJK truncation preserved); the under-logo notice slot renders at most one announcement per launch with an "N more notices hidden" overflow line, and hidden overflow no longer consumes a seen-impression

## 0.5.12

- fix(openhop): Turbo Mode hard contract — a free-limit (or transient) error is never returned to the caller while turbo is ON; the old terminal budgets (600s wall-clock cap, 60 failed rotations, warp-off stop, and an explicit `VAPECODE_OPENHOP_MAX_ROTATIONS` cap) no longer surface `Free usage limit reached` after long unlucky rotation streaks — rotation now continues with backoff until a fresh egress succeeds or the caller aborts (Esc). Elapsed checkpoints and failed-rotation milestones only log progress. Non-turbo mode keeps its bounded behavior (3 rotations / 90s), and `FreeLimitGoActiveError` still passes through non-retryable
- fix(openhop): "already used up" now means an address that actually answered with the per-egress free limit — an address with hundreds of successful requests but no free-limit hit stays in use. Confirmed burns are classified from the structured upstream error code (`FreeUsageLimitError`, mirroring OpenCode's own `provider-error.ts`) with a narrow wording fallback for rewritten generic bodies; generic throttles (`rate_limit_error`, `too_many_requests`, 402 billing refusals) no longer burn healthy addresses. Burns are attributed to the block each attempt actually used (snapshot + epoch, never the current global), pooled/standby switches re-probe before adopting, the burned ledger merges on write across processes and via the broker instead of last-writer-wins, predictive pre-rotation no longer treats request volume as exhaustion, quota pacing is opt-in, and the daily reset assumption moves to ~00:00 UTC

## 0.5.11

- CCNVFA security hardening (upstream 2.1.x permission/security cluster): PreToolUse hook `ask` no longer bypasses `permissions.deny` rules; sandboxed bash auto-allow (`sandbox.autoAllowBashIfSandboxed`) is now opt-in instead of defaulting on; secret redaction in feedback transcripts and bridge debug logs no longer leaks token tails (wider value charset, URL-password pattern, full redaction in place of prefix/suffix peeking); fixed a crash in the shared fs wrapper (`options.encoding` dereferenced when callers read raw bytes without options — this broke the Edit tool on some paths)
- CCNVFA data-loss/crash guards: `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=0/false/no/off` now actually disables auto-resume of interrupted turns (plain truthiness treated them as enabled); Stop hooks that block every turn are capped at 8 consecutive blocks instead of looping forever; `git status` probes fail closed on timeout/error instead of reporting a clean tree; progress bar and markdown table widths are clamped non-negative
- CCNVFA gateway/bridge robustness: the non-streaming fallback shares the streaming primary's retry budget instead of getting a fresh one (the ≤21-retry multiplication bug); SSE `ping` frames reset the stream-idle watchdog; a post-compact prompt-too-long now gets a bounded second re-compact (max 2, reset on clean turns) instead of surfacing immediately; gateway 400/422 field rejections strip-and-resend with a bounded budget and a kill-switch
- CCNVFA MCP reliability: tools/resources/prompts listing follows `nextCursor` pagination with a repeat-cursor guard and a page cap; one malformed entry no longer discards the whole page (loose page schemas + per-entry filtering, so valid tools on a page with a broken sibling still load); transient list failures retry once

## 0.5.10

- fix(openhop): transient socket errors during a fetch (ECONNRESET and friends, incl. codes nested in the error `cause` chain) are now classified, rotated and retried within the existing rotation budgets instead of escaping as a raw `502 OpenCode request failed: ECONNRESET`; when retries are exhausted a 502 Response with `x-should-retry: false` is returned instead of throwing
- fix(openhop): a successful rotation no longer destroys upstream sockets that are carrying in-flight requests (claimed sockets drain naturally, only idle/probe sockets are dropped), background predictive/pool-refill rotations are deferred while any fetch is in flight, and a clean upstream close in the gateway CONNECT tunnel now ends the client socket gracefully instead of RST-ing buffered bytes
- fix(openhop): shared rotation is waiter-refcounted — a lone fetch timing out no longer leaves a zombie rotation that applies fresh egress under unrelated fetches, joiners merge their confirmed-burn/deadline requirements instead of inheriting the creator's remaining budget, and the broker rotation lease is heartbeat-refreshed so turbo rotations outlasting one TTL grant cannot expire into parallel hops
- fix(openhop): cooldown/lease-deferred rotations are reported as outcome `deferred` and no longer burn the turbo failed-rotation budget (no more phantom exhaustion where no hop ever happened); limit/success attribution uses the egress block captured when each attempt was sent, so a late 429 cannot burn a fresh block a concurrent fetch rotated into; gateway tunnels no longer idle-destroy silent SSE streams after 120s (activity-aware timeout + TCP keepalive), and closing the gateway clears the predictive/pool-refill timers

## 0.5.9

- Commands UI parity with current Claude Code (upstream 2.1.89–2.1.357): the `/` menu now highlights a suggestion only when the typed text matches a name/alias from its start or a word boundary (ignoring `:`, `_`, `-`), shows matched-character bolding and a `❯` row pointer, scales with terminal height, and shows `No commands match "/name"` instead of disappearing on zero results; Enter after a typo submits the text as typed (`Unknown command.`) instead of running the closest fuzzy match (Tab/arrows still pick); mid-prompt `/partial` opens the list in fullscreen; `/help` gains type-to-filter search; `/skills` gains type-to-filter, token-count sort (`t`), and Enter visibility cycling persisted as `disabledSkills` in `.claude/settings.local.json`; dialog commands (`/help`, `/theme`, `/config`, …) open mid-turn in fullscreen; broader command-token matching (accented/CJK/Cyrillic), tab/newline-terminated commands, `/--` treated as plain text, 1536-char listing-description cap, and a `yolo` alias for `dangerously-bypass-permission` (mouse hover/click intentionally not ported)
- fix(agents): subagent Anthropic family aliases (sonnet/opus/haiku) now inherit the parent model on non-Anthropic providers instead of resolving to an Anthropic default; Agent tool model field also accepts full provider model IDs (e.g. opencode/deepseek-v4.1-flash-free)
- fix(agents): subagent panel polish — the collapsed idle-summary row is now selectable (Enter expands it, x is consumed instead of dismissing), the misleading "↓ to resume subagent" hint is gone, agent rows fit facts/type/name without shrinking token counts, and the footer running count matches the background pill
- fix(messages): deleted a `UserForkBoilerplateMessage` stub that shadowed the real component and crashed forked subagent transcripts ("Element type is invalid")
- fix(automode): plain auto-mode classifier passes again stamp "Allowed by auto mode classifier" on tool results (reverts the 0.5.6 removal; "Allowed by user" still shows only on classifier-deny overrides)
- Welcome announcements under the logo now hide as soon as the conversation contains your first message instead of staying above the transcript all session (resumed sessions start hidden)

## 0.5.8

- Subagents panel/footer parity with current Claude Code: panel rows now lead with the agent type (`general-purpose`, `Explore`, …) followed by a live headline (the agent's latest activity, e.g. "Writing …" / "Running …", instead of the static spawn description) with elapsed + tokens right-aligned; after the main turn ends, a `Waiting for N background agents to finish` line counts up while background agents still run (upstream 2.1.152); the footer pill is one unified background count including panel agents (`N background tasks`), the agents hint reads `← N agents`, the manage hint shows `↓ to manage` (ctrl+n still works as input), and the `(shift+tab to cycle)` hint hides while panel agents are listed; LLM progress summaries stay opt-in (never ungated on free models)

## 0.5.7

- OpenHop upgrade: added cross-session broker IPC (loopback HTTP broker + discovery file, shared burned-block ledger, rotation lease so only one session hops WARP at a time), an egress IP pool mined from WARP (max 5 entries, persisted, refilled in the background, burned entries dropped), shared per-block telemetry with daily cooldown, predictive pre-rotation with a pre-warmed standby identity, coalesced single-flight rotation with failure cooldown, quota-aware token-bucket pacing, and a lighter-weight fast WARP hop (`VAPECODE_OPENHOP_FAST_HOP=keys|reconnect|both|0`); all new mechanisms fail open and can be disabled with `VAPECODE_OPENHOP_BROKER`, `VAPECODE_OPENHOP_POOL`, `VAPECODE_OPENHOP_PREDICTIVE`, `VAPECODE_OPENHOP_PACING` (set to 0)
- OpenHop free-limit handling: confirmed quota burns now propagate locally, to the broker ledger and to the pool cooldown, and a prepared standby or mined pool entry is switched in before paying a WARP hop; give-up reasons are now exposed via `x-openhop-giveup` (`budget-exhausted`, `max-rotations`, `turbo-off`, `failed-rotations`, `cannot-rotate`, `warp-off`) and shown as "Last give-up" in `/openhop-stats`
- Tests: pinned the new OpenHop mechanisms off in the legacy SOCKS hop-count harnesses and added regression coverage for the classifier/subagent Turbo paths

## 0.5.6

- Tool results no longer stamp "Allowed by auto mode classifier" on every auto-mode pass; that line now appears only as "Allowed by user" when you override a classifier denial (or classifier-unavailable fail-closed) in the permission dialog

## 0.5.5

- Subagents panel ported (post-2.1.88): background subagents now list under the prompt (`● main` + one row per agent with activity, elapsed, tokens) instead of only a footer count; ↓ enters the panel, Enter views an agent, x stops/clears it; list caps at 5 rows with `N more` scroll hints and surplus idle agents collapse into an expandable summary; completed agents hide immediately (still in /tasks); terminal rows read done/failed/stopped; footer shows one unified background count plus `← N agents · ↓ to manage`; viewing a subagent shows `Message @name…` and an `esc to stop` hint
- Reorganized src/ into taxonomy subdirectories with no behavior or logic changes: 228 files moved with git mv plus an import-specifier codemod (batch 1, 52 files into model, permissions, git, and new session; batch 2, 60 files into shell, task, swarm, and new ui; batch 3, 107 files into ui/images, mcp, messages, settings, filePersistence, task, teleport, editor, services/release, telemetry, memory, and shell; batch 4, 9 root files into query, tools, tasks, bootstrap, and state), with build anchors macro.ts, bun-bundle.ts, and ink.ts staying at the root
- Reorganized scripts/ into build, release, dev, and tests subdirectories: 27 files moved with git mv (build-standalone and build-native to build; compress-release, check-release-assets, extract-release-notes, update.sh, and update.ps1 to release with asset names unchanged; bun-preload, scan-imports, check-missing, check-packages, gen-stubs, and check-catalog-parity to dev; all 14 test scripts to tests, with scripts/fixtures staying in place), plus atomic path updates in package.json, bunfig.toml, and the release workflow; bun run test:* commands unchanged
- Fixed stale test paths and drift from the moves: updated stale import paths in test scripts (including test-subagents, test-markdown, test-auto-mode, test-announcements, test-free-quota, and test-image-paste) and corrected the test-auto-mode cc_version assertion from 0.5.3 to 0.5.4
- Added a global announcement system: targeted announcements in fetches/announce.fetches (date window, min/max version, priority, colors/styles, max-shows/@once) are fetched at startup in the background (local cache render, never blocks the UI; 6h TTL, honors essential-traffic opt-out) and shown under the welcome/logo next to the Opus 1M notice, plus a new-version upgrade notice when a newer GitHub release exists; added scripts/tests/test-announcements.mts (bun run test:announcements)
- Auto-mode classifier denials now explain themselves and ask: when the classifier blocks an action (or is unavailable and fails closed) in an interactive session, the permission dialog shows the classifier/model reason (auto-mode classifier: ...) and you choose whether to allow it anyway, instead of a silent deny; headless/dontAsk/denyInsteadOfPrompting sessions keep the fail-closed deny, opt out with VAPECODE_AUTO_MODE_DENY_PROMPT=0; added scripts/tests/test-automode-deny.mts (bun run test:automode-deny)
- Fixed interrupted prompts not rewinding: pressing Esc before any reply now restores the prompt (auto-restore) instead of leaving an "API Error: 499 OpenCode request was aborted" + "Interrupted" behind; provider-bridge aborts now propagate as AbortError (APIUserAbortError) instead of HTTP 499 responses, synthetic API-error messages no longer block the rewind guard, and getAssistantMessageFromError/withRetry never convert user aborts into visible errors or retries; added scripts/tests/test-interrupt-rewind.mts (bun run test:interrupt-rewind)

## 0.5.4

- Fixed Ctrl+V image paste on Windows: pasting a screenshot/clipboard image with Ctrl+V now attaches the image like drag-and-drop (empty bracketed paste reads the clipboard via PowerShell; ctrl+v is also bound to chat:imagePaste alongside alt+v, with a text fallback so Ctrl+V never eats a text paste); the Image in clipboard hint now appears on Windows/Linux too; added scripts/test-image-paste.mts (bun run test:image-paste)
- Zen mode now defaults to OFF (tool calls shown individually; flip mid-run with /zen-mode or ctrl+shift+z); grouping recomputes live and already-rendered rows regroup on toggle
- Subagent updates ported from upstream Claude Code (post-2.1.88): Explore and Plan built-in agents are now enabled (Explore runs on the parent/spawning model; opt out with CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS=1); fork mode is on by default — omitting subagent_type forks the conversation into a background worker inheriting your context, all spawns run in the background, and new /subtask <directive> starts a fork yourself (turn fork mode off with CLAUDE_CODE_FORK_SUBAGENT=0 so Claude can wait for foreground results; claude mcp serve never offers forks); background subagent permission prompts now surface in the main session naming the asking agent instead of auto-denying (non-interactive sessions still auto-deny after hooks/classifier); subagent reports are scanned for instruction-shaped imitations (<system-reminder> tags, Human:/Assistant: lines, permission-setting mentions) and arrive under a subagent-output header so report text cannot pass as your instructions; model resolution now follows tool > definition > CLAUDE_CODE_SUBAGENT_MODEL (default-only) > parent, with CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1 forcing one model onto every subagent; nested subagents inherit the spawning agent's model; Agent tool gains an effort parameter and CLAUDE_CODE_SUBAGENT_EFFORT sets the default subagent effort (different-model subagents no longer inherit the session effort); concurrent subagents are capped (default 64, or 32 on machines with 4 GB RAM or less; CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) with excess spawns starting as others finish, and nesting is capped at 3 layers (CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH); agent frontmatter/--agents now parse omitClaudeMd, autoCompactWindow (lowers only, >=100000), and experimental.cacheTtl plus promptCacheTtl/subagentPromptCacheTtl settings (Anthropic cache only); skill preloads are capped at 32; /tasks rows name the model and effort each subagent ran on and keep finished subagents under "Earlier in this session" (Enter resumes one in the background); permission rules match tool parameters (Agent(model:opus) blocks Opus subagents, Agent(fork) stops forks only) and new permissions.denyInsteadOfPrompting denies would-prompt calls and continues the turn; --append-subagent-system-prompt-file appends file text to subagent system prompts; --forward-subagent-text/CLAUDE_CODE_FORWARD_SUBAGENT_TEXT includes subagent text/thinking in stream-json output; CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1 turns off progress summaries (new scripts/test-subagents.mts, run via bun run test:subagents)
- Markdown rendering fixes ported from upstream Claude Code: the fast-path markdown detection no longer samples only the first 500 chars (markdown later in a message, +/N) list markers, and setext headings render correctly); language-less code blocks are colored like inline code; GFM task lists render checkboxes (including items starting with a heading/quote/list/code); wrapped list items get a hanging indent; literal &nbsp; renders as a space; tables over 200 rows show the first 200 plus a "… N more rows" notice; links on non-OSC 8 terminals show label (url) instead of dropping the label; unsafe link targets render as plain text; code blocks with very long single lines skip syntax highlighting instead of freezing the UI; loose lists (blank line between items) keep their bullets/numbers/checkboxes and wrap at terminal width (two new checks in scripts/test-markdown.mts)
- More upstream markdown adaptations: your prompts now render as markdown like replies (code blocks, lists, inline code; plain prompts keep rainbow ultrathink highlighting and the pointer); link color adapts to the theme (new link theme key: bright blue on dark, blue on light) instead of fixed navy; FORCE_HYPERLINK env override forces OSC 8 hyperlinks on (1/any non-disable value) or off (false/no/off/0) regardless of terminal detection; tables keep their grid layout while streaming instead of flipping to the vertical fallback mid-stream; new maxProseWidth setting caps markdown prose width in wide terminals (tables/code keep full width); and opt-in screen-reader mode (axScreenReader: true, CLAUDE_AX_SCREEN_READER=1, or --ax-screen-reader) renders plain text with no decorative glyphs and tables as "Header: value." lines
- Auto mode updates: interactive terminal/VS Code sessions now start in auto mode by default (matching official Claude Code 2.1.283+; headless -p/Agent SDK/remote sessions keep default, and sessions fall back to default when auto mode is unavailable); the auto mode consent dialog is removed (tengu_auto_mode_config defaults to enabled, the classifier gateway is adapted to the OpenCode backend with clean-room prompts, non-Claude models are allowed in modelSupportsAutoMode, and permissions.disableAutoMode/disableBypassPermissionsMode plus explicit --dangerously-skip-permissions/--permission-mode/trusted permissions.defaultMode settings take precedence); the classifier gateway now always uses the current session model (CLAUDE_CODE_AUTO_MODE_MODEL remains the explicit override) at low reasoning effort (output_config.effort: low mapped through the provider bridge) instead of a stale GrowthBook tengu_auto_mode_config.model; quota-shaped classifier failures (429/FreeUsageLimitError) deny with quota-accurate guidance (free quota is per network egress, resets daily around 01:05 UTC, OpenHop rotates automatically; /connect only for paid plans) while transient throttles keep the generic unavailable guidance
- Translated upstream free-usage-limit errors no longer tell anonymous free-model users to /connect; the suffix now explains the per-egress daily reset and suggests switching models or /connect for a paid plan
- Free OpenCode models now work on every wire protocol: free-model request adaptations (<env> working-directory block, lowercase read tool with path, Edit rename) apply on the Anthropic Messages passthrough too (previously classifier-shaped requests were rejected as FreeUsageLimitError); free models force the streaming wire across all protocols because the gateway rejects non-streaming requests (kill-switch VAPECODE_FREE_FORCE_STREAM=0); DeepSeek thinking stays disabled for classifier-shaped calls (explicit thinking:{disabled} wins over the forwarded effort field)
- Added OpenHop Turbo Mode (default ON): free-limit 429s rotate and retry transparently instead of surfacing — including in subagents and the auto-mode classifier — with no rotation-count cap, 50 hop tries per rotation, and a rotation time budget that grows with each rotation so long tasks can run 24/7; toggle via /config or /openhop-turbo [on|off], env override VAPECODE_OPENHOP_TURBO (OFF restores the 3-rotation/90s/8-hop caps); capped fetches (VAPECODE_OPENHOP_MAX_ELAPSED_MS, default 120s) return the last 429 with x-openhop-exhausted, and turbo no longer silently falls back to bounded mode when the global config is unreadable; WARP proxy repair can now run from inside rotation when the local SOCKS port stays down
- Hardened auto-compact: the failure circuit breaker now persists per session, user aborts no longer count as failures, the error threshold is distinct from the warning threshold (10k vs 20k), runtime/fallback models are used for thresholds, microcompact token savings are accounted for in auto-compact and blocking-limit checks, and session-memory compaction hooks use the caller's model
- Commands incompatible with the OpenCode backend (/fast, /advisor, /install-github-app, /mobile, /chrome, /desktop, /remote-env, /stickers, /install-slack-app, /privacy-settings) are now hidden from the interactive command list; pass --show-deprecated-commands to reveal them
- /feedback now points at the Vapecode GitHub repository (bayusetiawan42/vapecode) and opens a pre-filled issue instead of posting to the unavailable Anthropic feedback API
- /doctor now checks the Vapecode install root/launcher and updater and fetches the latest version from Vapecode GitHub releases instead of Claude Code npm/GCS checks
- CCNVFA skills added for analyzing and porting new official Claude Code features into Vapecode (clean-room behavior template, gap mapping, risk assessment, PORT/ADAPT/SKIP/DEFER gate), pinned to the 2.1.88 fork baseline with post-baseline changelog delta analysis (.claude/skills/ccnvfa-*)
- Vodka badge stays visible beside a renamed session-name banner (previously hidden in the swarm banner branch)

## 0.5.3

- OpenCode free models (opencode/*-free) now work without /connect: requests use the anonymous public key through the OpenHop gateway (override with VAPECODE_OPENCODE_FREE_AUTH=oauth, explicit env/config keys are still honored); /connect is only needed for paid/$0 non-free models
- Interactive startup and onboarding no longer block on OpenCode sign-in; the connect step is optional and the model picker shows free models without sign-in
- FreeLimitGoActiveError (workspace has OpenCode Go) is now returned as a non-retryable 429 without rotating egress or burning the block; anonymous FreeUsageLimitError still rotates
- Added scripts/test-free-quota.mts (bun run test:quota) covering the quota source and rotation behavior
- Updated the README preview image to 0.5.2

## 0.5.2

- Dropped legacy Claude Code install warnings from the statusline and Status pane
- Renamed /yolo to /dangerously-bypass-permission (YOLO permission mode is now "accept-everything")
- Renamed /vodka-mode to /vodka: session-only toggle (OFF by default, never persisted) with a red badge on the prompt border; statusline placement dropped
- Fixed a React 19 incompatibility that left the UI stuck on stale content (e.g. blank /config until resize): the view-transition host methods (startSuspendingCommit/suspendOnActiveViewTransition) are now defined
- Harden OpenHop WARP rotation (changes in the 0.5.2 bump commit itself, previously mis-filed under 0.5.1): WARP hops wait 1.5s after connect before trusting status so a stale Connected cannot cut the rotation short; same-block probes are rechecked after 300ms and retries use bounded exponential backoff (VAPECODE_OPENHOP_ROTATION_BACKOFF_MS); when the local WARP proxy port is refused or its SOCKS5 greeting fails, OpenHop now reconnects WARP on demand (settings repair -> disconnect/connect -> key reset as last resort, registration untouched) before failing closed, with single-flight cooldown and SOCKS-aware proxy readiness polling; rotation budget raised to 90s (VAPECODE_OPENHOP_ROTATION_BUDGET_MS) to cover the settle and backoff; added post-connect settle and dead-proxy recovery coverage to scripts/test-openhop.mts (bun run test:openhop)

## 0.5.1

- OpenHop now probes the real egress address through Cloudflare trace on the same SOCKS/TLS path as requests and rejects unchanged or already-burned blocks before retrying
- Added a persisted burnt-block ledger (<stateDir>/openhop-burned.json) so blocks that hit the daily free limit are skipped until OpenCode's 01:00 UTC reset
- Plain 429 throttles now rotate without blacklisting the egress block; rotation stops immediately when WARP reports connected but traffic leaks
- Rotation is bounded by a deadline (VAPECODE_OPENHOP_ROTATION_BUDGET_MS, default 30s at release; raised to 90s in 0.5.2); OpenCode session IDs stay stable per CLI session (refreshed on egress rotation) with VAPECODE_OPENHOP_FRESH_SESSION=1 as the per-request opt-in
- Added the x-opencode-project header derived from the canonical working directory via realpath
- Added /vodka-mode: replaces the system prompt with the Vodka_Man operator persona (instead of appending), skips the cyber-risk FileRead reminder while on, and applies per-request few-shot anchors and a trigger-vocabulary rewrite so flagged nouns reach the wire as neutral technical equivalents
- Collapsed tool groups now use terse labels while running ("3 bash, 1 websearch"; completed groups keep past-tense labels)
- Added identity/ledger unit tests and probe-backed rotation coverage to scripts/test-openhop.mts

## 0.5.0

- Migrated Vapecode from Node.js to Bun 1.5+: dev/tests/builds run under Bun and the native executable is compiled with bun build --compile (replaces Node SEA); portable vapecode.mjs fallback now runs with bun
- Replaced Node --import hooks (scripts/text-hooks.mjs, tsx) with bunfig.toml + scripts/bun-preload.mjs (Bun.plugin aliases and .md/.txt text loader); centralized product macro/version in src/macro.ts
- Replaced node:sqlite credential storage with bun:sqlite wrapper
- Installers/updaters (install.sh, install.ps1, update.sh, update.ps1, built-in vapecode install/update) now detect Bun 1.5+ for the portable fallback, write bun-based launchers, and migrate stale Node launchers; native binaries still require no runtime
- Release workflow builds with Bun and bun.lock replaces package-lock.json; tsx removed
- Migration note: 0.4.x portable-bundle-only installs must install Bun 1.5+ and re-run the one-liner installer to upgrade; native-binary installs update normally via vapecode update

## 0.4.9

- Fenced markdown code blocks now render inside a full-width, theme-aware background box (`codeBlockBackground`) so they are visually distinct from plain text, with or without syntax highlighting
- Added `/zen-mode` (and a `Zen mode` toggle in `/config`, default ON) where tool calls are grouped into summaries (`Ran N bash commands`, `Searched the web N times`, etc.); turning it OFF shows tool calls normally (non-verbose), and `verbose` remains a separate setting — subagent tool calls are never grouped
- Redesigned `/openhop-stats` as a headerless, `/cost`-style aligned label/value overlay that scrolls with arrow keys (plus PgUp/PgDn/Home/End), refreshes with `r`, and closes with `Esc`

## 0.4.8

- Fixed subagent progress showing `0 tokens`: streaming usage is now mutated in place so normalized progress messages and task trackers see the final token counts

## 0.4.7

- Added `scripts/check-release-assets.mjs` and run it in the release workflow before publishing to enforce the asset contract (required `.gz` assets, install/update scripts, complete matching `SHA256SUMS`, no legacy raw assets)
- Fixed shell download progress printing errors before the destination file exists (`install.sh`, `scripts/update.sh`)
- Hardened native binary swap in `install.sh` / `install.ps1` with retries, unique `.old` aside names, and stale `vapecode.exe.old-*` cleanup
- Documented that legacy 0.1.x–0.3.x (and 0.4.0) installs must re-run the one-liner installer to upgrade

## 0.4.6

- Releases now publish only gzip-compressed `.gz` assets plus `SHA256SUMS` and the install/update scripts; legacy uncompressed `.exe`/binary assets are no longer uploaded
- Installers and updaters (`install.sh`, `install.ps1`, `update.sh`, `update.ps1`, built-in `vapecode install`/`update`) now require `.gz` release assets and no longer fall back to legacy raw asset names
- Installs older than 0.4.1 (such as 0.4.0) must re-run the one-liner installer to upgrade

## 0.4.5

- Hardened `update.ps1` / `update.sh` native self-update when a stale or locked `vapecode.exe.old` exists during swap, retrying briefly and using a unique aside name instead of falling back to the Node.js bundle

## 0.4.4

- Fixed fetched `update.ps1` failing when Vapecode is already up to date

## 0.4.3

- Release workflow now publishes legacy raw asset names alongside gzip assets on every release, so 0.4.0 installs can always update via `vapecode update`

## 0.4.2

- `vapecode update` now fetches `update.sh` / `update.ps1` from the latest release and runs them, falling back to the built-in updater
- Added `scripts/update.sh` / `scripts/update.ps1`, published with every release, backward compatible with gzip+SHA256SUMS and legacy raw asset names
- Published legacy raw asset names in v0.4.1 so existing 0.4.0 installs update seamlessly with `vapecode update`

## 0.4.1

- Minified the standalone bundle and stripped legal comments (32 MB → 15 MB)
- Shipped gzip-compressed release assets with a SHA256SUMS manifest, verified by all installers
- Added optional macOS Developer ID and Windows PFX signing to the release workflow
- Tuned SEA build options and added ad-hoc codesign on macOS
- Narrowed the native executable (132 MB → 115 MB)

## 0.4.0

- Required OpenCode sign-in via /connect at first interactive launch using the existing device OAuth UI (first-launch prompt, never during installation)
- Verified the signed-in account's paid plan before showing or using OpenCode $0 non-free and paid models; hide them otherwise
- Added clearer 401/403/429 guidance pointing to /connect for signed-out or unpaid requests
- Updated /disconnect to instruct running /connect again before continuing
- Updated docs and stats copy to reflect required sign-in and unlimited free models after signing in

## 0.3.2

- Hardened protocol streaming, continuation, and credential routing
- Preserved image blocks in tool_result across all wire protocols
- Resolved model context window from the synced provider catalog
- Gated OpenCode models strictly on /connect credentials in the model picker

## 0.3.1

- Added catalog-driven reasoning effort levels and per-protocol translation
- Synced model catalog from OpenCode bundled provider catalogs with effort metadata
- Split provider definitions, route layer, and per-protocol bridge modules
- Labeled zero-cost models as $0 and hid non-free models before /connect
- Hid deprecated and non-served OpenCode models from the model picker
- Hardened provider config trust, gateway auth, and OpenCode auth refresh
- Avoided freezing /model on large catalogs
- Removed legacy services/opencode shims; import services/provider directly
- Refactored catalog helpers to API-bucketed lookups with per-source ETag revalidation
- Added 10-subagent spawn preview screenshot to README
- Documented release bump and tag-push workflow

## 0.3.0

- Registry-driven multi-provider backend (OpenCode, Anthropic, OpenAI, Google, OpenRouter, DeepSeek, compatible providers)

## 0.2.1

- Faster OpenHop rotation, limit detection, session refresh, and fewer 429s
- Removed "Powered by" welcome text

## 0.2.0

- Full provider API parity and dynamic models catalog sync
- Unified Windows install paths and rejected truncated downloads

## 0.1.2

- Added download progress bar and automatic Cloudflare WARP setup
- Hardened installer self-update, launchers, and path handling
- Added MIT license; refreshed README layout, mascot hero, and preview image

## 0.1.1

- Added cross-OS release workflow
- Added /openhop-stats command
- Rewrote install and update for Vapecode releases
- Added CLAUDE.md repository guidance; simplified README with preview image

## 0.1.0

- Added standalone bundle, native SEA binaries, and cross-OS installers
- Rebranded CLI and welcome screen for Vapecode
- Enabled local WebSearch fallback
- Added /yolo command and YOLO permission mode in the Shift+Tab cycle
- Added embedded OpenHop gateway with WARP/Tor rotation for free models
- Added standalone /connect OAuth and free-model gating
- Routed Anthropic client and model defaults through OpenCode
- Added OpenCode provider catalog, config, auth, and bridge; removed Anthropic auth surfaces
- Added mock CLI E2E test harness and runtime ESM hooks
