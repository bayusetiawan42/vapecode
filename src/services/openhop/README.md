# OpenHop: a memorial

*Why Vapecode is putting its egress rotation mechanism into hibernation, what replaced it, and how to bring it back.*

OpenHop started from one assumption: the anonymous free quota follows the egress IP, so a fresh address means a fresh quota. That assumption no longer holds. OpenHop is not deleted. It is asleep, with a sensor wired to it, and the code stays in the tree until the sensor says otherwise.

## What OpenHop was

OpenHop is Vapecode's local egress gateway (`src/services/openhop/`, about 8,200 lines of source plus about 3,400 lines of tests):

- **WARP rotation**: `warp-cli` hops that move the egress off the current /64 block, backed by a mined pool (`pool.ts`), connection repair, clean Cloudflare endpoint fallback (`cleanEndpoint.ts`), and a cross-process rotation lease in the broker (`broker.ts`).
- **IPv6 edge pin (opt-in)**: `edgePin.ts` pins OpenCode host connections to a Cloudflare edge IPv6 from a local IPv6 source (reference Zen Lane/`zen_proxy`).
- **VPN / custom / WireGuard egress**: `vpn.ts` binds sockets to a detected VPN adapter address, `custom` uses a configured SOCKS proxy list, and `wireguard.ts` runs `wireproxy` on `.conf` profiles (ports of the reference VPN detection and WireGuard manager; `wireproxy` is not auto-downloaded).
- **Tor rotation**: `SIGNAL NEWNYM` to a local Tor, a managed restart chain, and since 0.5.21 an automatic download of the pinned, SHA256-verified Tor Expert Bundle (`torManager.ts`), mirroring the reference OpenHop.
- **Turbo Mode**: unbounded rotation, bounded only by the phase 0 circuit breaker (below), a GoActive refusal, a non-replayable body, or user abort. Budgets grow per rotation. This was the mechanism behind the "unlimited coding" promise.
- **Shared burn list** (`sharedBurn.ts`, the reference OpenHop "Turbo" protocol): a confirmed free-limit hit is reported to `openhop.cfd` through the exit that hit it before rotating, and every fetch refreshes that list incrementally so WARP/Tor/pooled selection skips addresses other users already used up today. Only a day-salted hash leaves the machine; entries expire at 01:05 UTC. Toggle in `/openhop` Config (or config `openhopSharedBurn`, default on; env `VAPECODE_OPENHOP_SHARED_BURN=0`), service URL `VAPECODE_OPENHOP_SHARED_BURN_URL`/`OPENHOP_TURBO_URL`. For Tor mode, the managed Tor's consensus relays are matched against the shared list and excluded with session `ExcludeExitNodes` (foreign Tor untouched). The reference's notices-feed piggyback is not ported.
- **Diagnostics**: `vapecode openhop doctor` (health checks) and `vapecode openhop report` (redacted diagnostic bundle, reference `report_bundle`).
- **Supporting machinery**: predictive standby pre-rotation, a WARP keeper (auto-reconnect while traffic runs, proxy mode only), per-block telemetry, token-bucket pacing (on by default via config `openhopPacing`/env `VAPECODE_OPENHOP_PACING=0`), a Tor safety net with a background miner, and the `/openhop` panel with its ClawdPressure mascot.

All of it sits behind one gate: `src/services/provider/route/transport.ts:14`. Only requests with `free && freeEligible` enter `openHopFetch` — including free models sent with the `/connect` account token (phase 5), which still route through the gateway even though their quota follows the account, not the address. Everything else uses plain `fetch`.

**On-demand only (the background loops are gated).** Pool refill, predictive standby prep, and the Tor safety miner used to hop the host-global WARP tunnel on their own timers while a session sat idle — observed as connect/disconnect churn breaking unrelated browsing, and as a zombie test process hopping for a day. They now run only while a fetch is in flight or within a short post-fetch grace window (`hasRecentFetchActivity` in `egress.ts`, default grace 2 s, `VAPECODE_OPENHOP_IDLE_GRACE_MS`, `0` = strict in-flight only) and are re-armed by the next live fetch; `VAPECODE_OPENHOP_BACKGROUND=1` restores always-on background behavior. Foreground rotation caused by a live request (including Turbo) is never gated. OpenHop timers are also cleared on process exit and `closeOpenHopGateway()` runs from graceful shutdown, so an exiting session never leaves hops armed behind it.

## Why it is being retired

OpenHop is not ending because the code broke. It is ending because the business assumption underneath it was pulled from above.

1. **Upstream tightened the gate instead of loosening it.** An OpenCode maintainer states it plainly: "Free models only work inside OpenCode. Other clients, proxies and direct API calls can't use them. Use a paid model or Go instead." (anomalyco/opencode#59387). The rejections are real and layered: `403 FreeTierError`, `426` minimum client version, and a client fingerprint check that weighs the TLS stack, session header pairs, trace headers, harness system text, and the official tool manifest. Third-party proxy projects already back off in their own docs: "Don't rotate/abuse IPs."
2. **Users hated the per-IP design itself.** Every complaint about shared addresses, quotas burned by strangers on the same CGNAT or office IP before your first request (#60991, #59257), the per-account proposal (#59781), and the accounting documentation request (#57540) was closed as a duplicate of one tracking thread, with no commitment to move to per-account buckets. Official Go billing, meanwhile, is account based: one shared allowance across 5-hour, weekly, and monthly windows.
3. **Rotation stops paying when the quota stops following the IP.** If the bucket is per account or per device, a new address buys nothing. The fetch just wastes time, hammers the upstream, and hangs the caller. The reference OpenHop is more exposed than Vapecode here: its per-/64 premise is written in `zen_guard.py:1`, with a daily burned-block ledger and shared Turbo block lists, and it has no OAuth or account path at all.

## How the hibernation unfolded

It was staged on purpose. The sensor went in before any sleep decision.

| Phase | Change | Status |
|---|---|---|
| 0 | Circuit breaker: a free limit that survives 3 egress rotations (counted by rotation epoch, turbo only) stops the fetch and surfaces the 429 once with an honest hint (env `VAPECODE_OPENHOP_CIRCUIT_BREAKER`, `0` disables) | Installed |
| 1 | Provider layer aligned with OpenCode: bundled catalog snapshot plus a sync script (`catalog/snapshot.json`, `scripts/release/sync-catalog.mjs`) so offline first run still lists models | Installed |
| 2 | Registry widened: OpenCode Go, Kilo, ZenMux, OrcaRouter, and TokenRouter registered declaratively; other catalog providers resolve generically | Installed |
| 3 | Protocol dispatch is now a map; the error translator recognizes the Zen v2 gates (`403 FreeTierError`, `426`) and explains them | Installed |
| 4 | Header fingerprint parity: `traceparent`/`b3` sent, and the minimum client version is learned from the gateway's own 426 wording | Installed |
| 5 | OAuth promotion: a `/connect` credential makes free models use the account token (quota follows the account); picker and onboarding copy describe both lanes plus BYOK | Installed |
| 6 | Full hibernation: Turbo off by default, installer stops installing WARP/Tor by default, pool/predictive/broker default off, `openHopFetch` shrinks to passthrough | Prepared, waiting for trigger |

Phase 6 does not run on a guess. Its trigger is explicit: the phase 0 breaker trips repeatedly in real sessions, `403 FreeTierError` persists, or rotations themselves keep failing outright (the failed-rotation milestone logs, which the breaker cannot see because the epoch never advances). Until then, rotation remains the primary free path, now with the breaker and the phase 5 OAuth token promotion as its guardrails; it is no longer quite "exactly as before." The long-standing kill switch also stays as an instant override: `VAPECODE_OPENHOP_DISABLE=1` turns `openHopFetch` into plain `fetch` (`src/services/openhop/egress.ts:441`, `:3203`).

## What replaced it

Vapecode no longer depends on anonymous rotation to be useful. The provider layer now stands on its own, modeled on OpenCode's mechanism:

- **`/connect` OAuth**: full device flow with refresh. Free models via the account, paid and $0 models via a verified plan. By default free models still travel through the gateway (with the account token), so the breaker can surface an account-bound quota honestly instead of spinning; `VAPECODE_OPENCODE_FREE_AUTH=public` restores the anonymous lane. This path never depends on the anonymous gate being open for paid/Zen models, but it is not rotation-free while the promotion is on.
- **BYOK across providers**: Anthropic, OpenAI, Google, DeepSeek, OpenRouter, the compatible variants, plus anything in the catalog. Credentials resolve through the existing chain: env var, then `opencode.json`, then the OpenCode store the user may already have.
- **A catalog that stays in sync**: bundled snapshot as the offline seed, runtime feeds refreshing every 5 minutes with ETags. Same shape as OpenCode: bundled in the binary, fresh from the feed.
- **Mechanism parity, not harness identity**: the declarative provider contract, the `bundled()`/`selectModelApi` bucket semantics, the error classifier, and the session/UA/trace headers match OpenCode. The prompt and tool set stay Vapecode's.

## How to wake it

Hibernation is not deletion. If upstream loosens the gate again (for example, restoring the anonymous per-IP lane for recognized clients):

1. Restore trust in the anonymous lane. Set `VAPECODE_OPENCODE_FREE_AUTH=public` if needed. The phase 5 promotion is only a default; the env var still decides.
2. Turbo Mode is still a config toggle (`openhopTurboMode`, `VAPECODE_OPENHOP_TURBO=1`). The phase 0 breaker stays as its guardrail.
3. Anything hibernated in phase 6 comes back by restoring its default env values. The rotation code is asleep, not removed.

The thing to re-check on waking is not the code. It is the upstream policy. Rotation works only while the quota follows the address, and the phase 0 sensor is how Vapecode finds out whether that premise is alive again.

## Epitaph

It carried Vapecode through the era of effectively unlimited anonymous free models, then handed the job to a provider layer that stands on its own. When rotation finally stops turning, Vapecode remains a complete coding agent: free through your account, or fully bring-your-own-key. Thanks for the hops.

*Written while `## Unreleased` still carried the circuit breaker, the bundled catalog, and the OAuth promotion. OpenHop sleeps on `main`, not in git history.*
