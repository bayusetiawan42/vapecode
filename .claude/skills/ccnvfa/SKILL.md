---
name: ccnvfa
description: Use when analyzing a new or changed official Claude Code feature (from Anthropic docs, changelog, release notes, blog, or Agent SDK) to decide whether and how to port it into vapecode. Triggers include "CCNVFA", "analyze Claude Code feature", "new Claude Code version", "port feature from Claude Code", or comparing official Claude Code behavior with vapecode.
---

# CCNVFA — Claude Code Newest Version Feature Analysis

Structured, evidence-based analysis of an official Claude Code feature before any code
lands in vapecode. Vapecode is a reconstruction of leaked Claude Code source maps
re-plugged onto an OpenCode model backend; Claude Code itself is proprietary and
closed-source. A feature can only be ported after its official behavior is understood
and a clean implementation path is agreed.

This skill produces an **analysis document and a go/no-go recommendation**. It does
**not** implement the feature — use the `ccnvfa-port` skill for that after approval.

## Hard constraints

- **Clean-room only.** Derive behavior from public Anthropic documentation, changelogs,
  release notes, SDK type definitions, and observable black-box behavior. Do not copy
  proprietary Claude Code source, minified bundles, or leaked code verbatim into
  vapecode. Document every source used.
- **No guesses presented as facts.** Mark each claim with a confidence level and an
  evidence reference. Unknowns go in Open Questions, not in the recommendation as
  assumptions.
- **Respect the backend split.** Vapecode talks to OpenCode/other providers, not the
  Anthropic API by default. A feature that assumes Anthropic-only endpoints, auth, or
  model capabilities must be flagged as "adapt" or "skip", not ported blindly.
- **Keep it reversible.** Analysis and experiments stay in `tmp/ccnvfa/` until approved.

## Fork baseline

Vapecode forks leaked Claude Code **2.1.88** (see `reference/fork-baseline.md`).
Always read that file first. Only changes documented for versions **after 2.1.88**
(2.1.89+) count as new official behavior; behavior at or before 2.1.88 is already part of
the fork (a missing piece is a gap/fix, not a new feature).

## Inputs to confirm first

If any of these are missing, ask before researching:

1. **Feature name / behavior** the user wants analyzed.
2. **Official version or date** where it appeared (e.g. Claude Code `2.x.y`, a changelog
   date, a docs page).
3. **Scope**: analysis only, or analysis plus a port plan?
4. **Constraints**: must it work offline? with free OpenCode models? cross-platform?

If the user only names a feature, default to: analyze against the latest documented
official behavior and produce a full analysis doc.

## Workflow

### 0. Set up the working doc

Create `tmp/ccnvfa/<yyyy-mm-dd>-<feature-slug>.md` from
`reference/analysis-template.md`. Read `reference/fork-baseline.md` and record the fork
baseline (`2.1.88`) plus the target Claude Code version under analysis. Do not commit this
file unless the user explicitly asks to keep it in `docs/`.

### 1. Pin the official feature

- Fetch the official changelog (`https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`)
  and locate the feature's `## <version>` sections. Filter to versions strictly after the
  fork baseline (`2.1.88`); note the delta range (e.g. `2.1.90–2.1.353`) and whether the
  behavior is new post-2.1.88 or a later change to a baseline behavior.
- Identify the exact Claude Code version and the canonical source(s): changelog entry,
  docs page, blog post, Agent SDK reference, release notes.
- Primary sources to check (verify each is current; do not invent URLs):
  - `https://docs.claude.com/en/docs/claude-code/` — feature docs
  - `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md` — version history
  - `https://docs.claude.com/en/api/agent-sdk/` — SDK surface
  - Official Anthropic blog / release announcements
- If the feature is only visible in the product (no docs), capture black-box behavior:
  commands, prompts, config keys, env vars, file formats, telemetry names, error text.

### 2. Describe official behavior precisely

Fill the behavior section of the template:

- **UX**: what the user types/sees; commands, flags, slash commands, keybindings, UI.
- **Triggers and preconditions**: config, auth/plan, model, feature flags, OS.
- **Inputs/outputs**: files read/written, state persisted, data formats, schemas.
- **Control flow**: ordering, retries, timeouts, cancellation, concurrency.
- **Errors and edge cases**: exact messages, exit codes, fallbacks.
- **Security/permissions**: permission prompts, sandboxing, trust boundaries.
- **Protocol details** (if model-facing): request/response shape, headers, SSE events,
  tool schemas, model parameters, token/usage accounting.

Quote docs directly and link them. For observed behavior, record the reproduction steps.

### 3. Map against vapecode

Read `reference/vapecode-map.md`, then locate the relevant code with Grep/Glob. For each
feature concern, classify the current state:

- **Present and working** — cite file:line.
- **Stub or partial** — reconstructed file with no logic; cite it.
- **Absent** — no matching module.
- **Incompatible** — Anthropic-specific assumption that conflicts with the provider
  abstraction.

Check the provider/backend implications explicitly:

- Does it need a new model capability? (`src/services/provider/`, `src/utils/effort.ts`)
- Does it change request translation? (`src/services/provider/protocols/`, `bridge.ts`)
- Does it interact with free/paid gating, OpenHop, or `/connect`?
- Does it need new config/catalog fields? (`src/services/provider/config.ts`, `catalogSync.ts`)
- Does it affect the TUI? (`src/components/`, `src/state/`)
- Does it add a tool, command, hook, or permission mode? (see map)

### 4. Legal and provenance check

For every planned code artifact, state where the behavior knowledge came from. If the
only source is leaked or proprietary code, the item is **blocked** until it can be
re-derived from public docs or black-box behavior.

### 5. Risk matrix

Rate each risk as Low/Medium/High with a mitigation:

- Legal/provenance
- Provider incompatibility (non-Anthropic models)
- Free vs paid gating
- Offline / no-catalog behavior
- Cross-platform (Windows/macOS/Linux)
- Backward compatibility with existing vapecode config
- Test coverage gaps

### 6. Recommendation

Choose exactly one and justify it:

- **PORT** — behavior is public, compatible, low risk.
- **ADAPT** — valuable, but must be reworked for the OpenCode backend or another constraint.
- **SKIP** — incompatible or not worth the cost; explain why.
- **DEFER** — blocked on missing docs, upstream stability, or a dependency.

Include a short implementation outline and test plan even for ADAPT. For SKIP/DEFER,
state what evidence would change the decision.

### 7. Review gate

Present the analysis doc to the user and stop. Do not write feature code. Hand off to
`ccnvfa-port` only after the user approves the recommendation.

## Output

A single analysis document containing: metadata, evidence log, official behavior,
vapecode gap analysis, provider impact, provenance assessment, risk matrix,
recommendation, and open questions. Keep claims traceable and concise; link sources
instead of paraphrasing large passages.

## Reference files

- `reference/analysis-template.md` — copy this to start a new analysis.
- `reference/fork-baseline.md` — the Claude Code 2.1.88 fork baseline and delta sources.
- `reference/vapecode-map.md` — where features live in this repo.
