# Vapecode fork baseline — Claude Code 2.1.88

Vapecode is a fork/reconstruction of the leaked Claude Code source (source maps)
re-plugged onto an OpenCode model backend. The baseline is the Claude Code version
whose official behavior is already expected to be present in the reconstructed tree
(`src/`).

- **Fork baseline Claude Code version:** `2.1.88`
- **Baseline date:** 2026-03-30 (npm `@anthropic-ai/claude-code@2.1.88` publish)
- **Leaked source archive:** `references/claude-code-leaked` (Serbyte source-map
  reverse engineering; archive commit `3fa80a4`)
- **Vapecode product version at baseline:** `0.5.3-opencode` (`src/macro.ts`)

## Evidence and caveats

- The leaked archive contains no embedded version constant. Pinning to `2.1.88`:
  - Last identifiable feature markers in the archive correspond to `2.1.88`/earlier
    releases (e.g. `X-Claude-Code-Session-Id` in `services/api/client.ts`,
    `x-client-request-id`, `CLAUDE_STREAM_IDLE_TIMEOUT_MS`,
    `CLAUDE_CODE_MCP_SERVER_NAME`, `WorktreeCreate`, `allowedChannelPlugins`).
  - Markers introduced in `2.1.89+` are absent (`MCP_CONNECTION_NONBLOCKING`, the
    `"defer"` PreToolUse permission decision, etc.). Confirm periodically if needed.
- Treat the baseline as authoritative for "what already exists in the fork".

## What this means for CCNVFA

- Behavior that existed at or before `2.1.88` is **already part of the fork**: a missing
  or broken piece in vapecode is a **gap/fix**, not a new feature.
- For a new-feature analysis, diff the official changelog/docs from `2.1.89` upward and
  record the delta range (`> 2.1.88` ... target version).
- Official changelog sections should include versions above `2.1.88`; entries at
  `2.1.88` and below are baseline background only.

## Official sources for post-baseline changes

- Changelog (authoritative): `https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`
- Docs: `https://docs.claude.com/en/docs/claude-code/`
- Agent SDK: `https://docs.claude.com/en/api/agent-sdk/`
- npm release dates/tags: `https://registry.npmjs.org/@anthropic-ai/claude-code`
