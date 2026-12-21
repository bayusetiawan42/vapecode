# CCNVFA Port Checklist

## Pre-flight

- [ ] Approved analysis doc located; recommendation is PORT or ADAPT.
- [ ] Cited `file:line` locations still exist.
- [ ] Implementation outline and test plan understood.
- [ ] Working tree clean enough to isolate this change.

## Implementation

- [ ] Changes limited to the approved behavior.
- [ ] Model-facing logic goes through `src/services/provider/` layers.
- [ ] Anthropic-specific assumptions gated and documented.
- [ ] Config/catalog changes use existing sync and resolution paths.
- [ ] `.js` extensions on relative TS imports.
- [ ] No legacy installer wiring touched; `package.json` untouched.
- [ ] Existing conventions and stubs respected (no unrequested refactors).

## Tests

- [ ] New/updated tests use local mocks and documented env overrides.
- [ ] Relevant `bun run test:*` scripts pass.
- [ ] `bun run scan` clean if files/imports were added.
- [ ] Manual smoke check via `bun run dev` for interactive features.
- [ ] Cross-platform notes addressed if the analysis flagged them.

## Docs and release

- [ ] `CHANGELOG` entry under the current version for user-facing changes.
- [ ] `CLAUDE.md` updated only if architecture/commands materially changed.
- [ ] Analysis doc updated if the port diverged.

## Handoff

- [ ] Summary of changed files and tests presented.
- [ ] Deviations from the analysis explained.
- [ ] Commit only after user approval; push `main` per repo convention.
