---
name: ccnvfa-port
description: Use after a CCNVFA analysis is approved (PORT or ADAPT) to implement the official Claude Code feature in vapecode cleanly. Triggers include "port the analyzed feature", "implement CCNVFA recommendation", or "build the approved port plan". Requires an approved analysis doc from the ccnvfa skill.
---

# CCNVFA Port — Implement an Approved Analysis

Turn an approved CCNVFA analysis into vapecode code. Only run when the analysis doc
exists and its recommendation is **PORT** or **ADAPT**. If the recommendation is
**SKIP** or **DEFER**, stop and confirm with the user first.

## Preconditions

1. Locate the analysis doc (`tmp/ccnvfa/` or `docs/ccnvfa/`). If none exists, run the
   `ccnvfa` skill first.
2. Confirm the recommendation and read the implementation outline and test plan.
3. Re-check that cited `file:line` locations still exist; the tree changes.

## Guardrails

- **Clean-room.** Write original code from the documented behavior. Do not paste
  proprietary or leaked source.
- **Minimal scope.** Implement exactly the approved behavior. No extra refactors,
  options, or abstractions beyond what the feature needs.
- **Follow repo conventions.** `.js` extensions in relative TS imports, narrow edits,
  Conventional Commit messages, `CHANGELOG` entry for user-facing changes.
- **Provider-agnostic first.** Route model-facing behavior through the existing
  `src/services/provider/` layers so non-Anthropic models still work. If the feature is
  Anthropic-specific, gate it and document the limitation.
- **Never** touch the legacy installer wiring or bump `package.json`.

## Workflow

1. **Plan tasks.** Break the implementation outline into discrete tasks and track them.
2. **Read before editing.** Read every file you will modify; do not propose changes to
   unread code.
3. **Implement in layers**, matching the analysis order:
   - config / catalog / types
   - provider / protocol / bridge translation
   - tool / command / hook / permission
   - TUI / state / messaging
   - release notes / docs
4. **Add or extend tests.** Prefer the existing standalone test scripts
   (`scripts/test-*.mts`, `scripts/test-cli-mock.mjs`) with local mocks. Use the
   documented env overrides; no network or credentials in tests.
5. **Verify.**
   - `bun run scan` if you added files or imports.
   - The relevant `bun run test:*` scripts.
   - `bun run dev` for a manual smoke check when the feature is interactive.
   - Cross-platform behavior if the analysis flagged it.
6. **Document.** Add a `CHANGELOG` line under the current version for user-facing
   changes. Update `CLAUDE.md` only if architecture or commands materially change.
7. **Review gate.** Summarize changed files, tests run, and any deviation from the
   analysis. Do not commit until the user approves.

## Commit and push (after approval)

- Conventional Commit scoped to the feature, e.g. `feat(scope): port <feature> from
  Claude Code`.
- Push `main` (this repo's convention).
- Bump the version and push a tag only if the user asks to release.

## If the port diverges from the analysis

Update the analysis doc's recommendation/notes so the record stays accurate, and tell
the user why. Never silently broaden scope.

## Reference files

- `reference/port-checklist.md` — pre-flight and completion checks.
