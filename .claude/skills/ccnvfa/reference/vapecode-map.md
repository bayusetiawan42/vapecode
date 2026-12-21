# Vapecode architecture map (for CCNVFA)

Where Claude Code concepts land in this repo. Verify paths still exist before relying
on them; the tree is a reconstructed source-map codebase with stubs.

## Bootstrap and CLI

| Concern | Location |
|---------|----------|
| Version / product name (single source of truth) | `src/macro.ts` |
| Fast-path entrypoint | `src/entrypoints/cli.tsx` |
| Commander CLI (large reconstructed file) | `src/main.tsx` |
| Dev preload (MACRO, resolve aliases, .md loader) | `scripts/bun-preload.mjs`, `bunfig.toml` |
| Feature gate | `src/bun-bundle.ts` |
| Commands / slash commands | `src/commands/` |
| CLI subcommand handlers | `src/cli/handlers/`, `src/cli/` |

## TUI and state

| Concern | Location |
|---------|----------|
| React/Ink components | `src/components/` |
| Onboarding / sign-in | `src/components/Onboarding.tsx`, `src/components/OpenCodeSignIn.tsx` |
| Welcome / branding | `src/components/LogoV2/WelcomeV2.tsx` |
| App state | `src/state/` |
| Permission mode cycle / YOLO | `src/utils/permissions/`, `src/commands/yolo/`, `getNextPermissionMode.ts` |

## Tools, hooks, permissions

| Concern | Location |
|---------|----------|
| Built-in tools | `src/tools/` |
| WebSearch fallback | `src/tools/WebSearchTool/` |
| Bash / PowerShell | `src/tools/BashTool/`, `src/tools/PowerShellTool/` |
| Hooks | `src/hooks/` |
| Permission setup / prompts | `src/utils/permissions/` |
| Settings | `src/utils/settings/`, `.claude/settings*.json` |

## Provider backend (`src/services/provider/`)

| Concern | Location |
|---------|----------|
| Per-provider definitions | `providers/<id>.ts`, `providers/index.ts`, `registry.ts` |
| Config, model resolution, free/paid gating | `config.ts` |
| Paid-plan verification | `plan.ts` |
| Online catalog sync | `catalogSync.ts` |
| HTTP route layer (endpoint/auth/headers/transport/errors/usage) | `route/` |
| Request handler / free-model gating | `route/requestHandler.ts` |
| Wire protocols | `protocols/` (`openai-chat`, `openai-responses`, `gemini`, `google-interactions`, `mistral-chat`, `shared`) |
| Bridge injected as HTTP fetch | `protocols/bridge.ts` → `src/services/api/client.ts:116` |
| Credentials / device OAuth | `auth.ts`, `connect.ts`, `constants.ts` |

## Model, effort, and picker

| Concern | Location |
|---------|----------|
| Model resolution order | `src/utils/model/model.ts`, `modelOptions.ts` |
| Reasoning effort | `src/utils/effort.ts` |
| Picker grouping / availability | `src/utils/model/modelOptions.ts` |
| Models CLI | `src/cli/handlers/vapecodeModels.ts` |

## Embedded egress gateway

| Concern | Location |
|---------|----------|
| OpenHop gateway / SOCKS / rotation | `src/services/openhop/` |
| Free-model egress | `src/services/openhop/egress.ts` |

## Release and tests

| Concern | Location |
|---------|----------|
| Release notes parsed at runtime | `src/utils/releaseNotes.ts`, `CHANGELOG` |
| Standalone / native builds | `scripts/build-standalone.mjs`, `scripts/build-native.mjs` |
| Release workflow | `.github/workflows/release.yml`, `scripts/compress-release.mjs`, `scripts/check-release-assets.mjs` |
| Installer / updater | `src/services/release/install.ts`, `src/cli/update.ts`, `install.sh`, `install.ps1` |
| Tests | `scripts/test-*.mts`, `scripts/test-cli-mock.mjs`, `scripts/fixtures/` |
| Import audit | `bun run scan` |

## Notes for analysis

- Many files are reconstructed stubs or huge single-line sourcemap blobs. Grep for
  symbols rather than assuming a module is implemented.
- Never wire `vapecode install`/`update` back to the legacy Claude Code installer
  (`src/commands/install.tsx`, `src/utils/nativeInstaller/*`).
- Keep edits narrowly scoped; prefer `.js` extensions in relative imports of TS modules.
- `references/` is local research material, not runtime. Vapecode forks leaked Claude Code **2.1.88**; see `reference/fork-baseline.md` for delta scope.
