# CCNVFA Analysis — <Feature Name>

> Working doc. Default location `tmp/ccnvfa/<yyyy-mm-dd>-<feature-slug>.md`.
> Move to `docs/ccnvfa/` only if the user asks to keep it in the repo.

## 1. Metadata

- Feature:
- Fork baseline: Claude Code 2.1.88 (`reference/fork-baseline.md`)
- Claude Code version / date:
- Version delta (post-baseline):
- Analysis date:
- Analyst:
- Scope: analysis only | analysis + port plan
- Status: draft | reviewed | approved | rejected

## 2. Sources and evidence log

| # | Source (URL / observed behavior) | What it establishes | Confidence |
|---|----------------------------------|---------------------|------------|
| 1 | | | high / medium / low |

Reproduction steps for any black-box observations:

```
1.
2.
```

## 3. Official behavior

### UX
- Commands / flags / slash commands / keybindings:
- Visible UI and messages:

### Triggers and preconditions
- Config keys / env vars:
- Auth / plan / model requirements:
- Feature flags / platform constraints:

### Inputs, outputs, state
- Files read:
- Files written:
- Persisted state and format:
- Schemas / data models:

### Control flow
- Ordering:
- Retries / timeouts / cancellation:
- Concurrency:

### Errors and edge cases
- Error messages / codes:
- Fallbacks:

### Security and permissions
- Permission prompts:
- Sandbox / trust boundaries:

### Protocol details (if model-facing)
- Request/response shape:
- Headers / SSE events:
- Tool schemas:
- Model parameters / usage accounting:

## 4. Vapecode gap analysis

| Concern | Current state (present / stub / absent / incompatible) | Location (file:line) |
|---------|--------------------------------------------------------|----------------------|
| | | |

### Provider / backend impact
- Model capabilities:
- Request translation:
- Free/paid gating, `/connect`, OpenHop:
- Catalog/config fields:
- TUI/state:
- Tools/commands/hooks/permissions:

## 5. Legal and provenance assessment

- Public sources sufficient? yes / no
- Any item blocked on proprietary/leaked-only knowledge?
- Clean-room notes:

## 6. Risk matrix

| Risk | Level | Mitigation |
|------|-------|------------|
| Legal/provenance | | |
| Provider incompatibility | | |
| Free vs paid gating | | |
| Offline / no catalog | | |
| Cross-platform | | |
| Backward compatibility | | |
| Test coverage | | |

## 7. Recommendation

**Decision: PORT | ADAPT | SKIP | DEFER**

Rationale:

### Implementation outline (PORT/ADAPT)
1.
2.

### Test plan
- Unit:
- Mock e2e:
- Manual / cross-platform:

### Conditions that would change this decision

## 8. Open questions

-
