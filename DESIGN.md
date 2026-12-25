# DESIGN.md — Vapecode UI / UX System

Vapecode's terminal UI is built with Ink (React for terminals). This document captures the house
style so every slash command, screen, and dialog feels like part of the same application.

## Principles

- **Keyboard-first.** Every screen is fully usable without a mouse. Destructive/exit actions use
  double-press confirmation (`Esc`, `Ctrl-C`, `Ctrl-D`); navigation is single-key.
- **Frames belong to the Pane.** A slash-command screen renders inside one `<Pane>`; it must not
  draw a second top rule or outer border.
- **Top-to-bottom scanning.** Title/status first, then grouped sections separated by `marginTop={1}`
  and bold section headings, then a footer hint line.
- **Semantic color, never raw colors.** All colors are `keyof Theme` from `src/utils/theme.ts`.
  Never pass hex/ANSI strings or `as any` casts to `color`.
- **Dim for secondary, bold for focus/value.** Labels and metadata use `dimColor`; values, titles,
  and the currently selected item are `bold` (and colored when they carry status).
- **Responsive width.** Read `useTerminalSize()` and clamp content width; never hardcode a screen
  width that can overflow narrow terminals.
- **Whimsical Microcopy.** Small status copy (spinners, wait/stall hints, empty states) keeps a
  light, human, slightly silly voice instead of flat system text: escalate reassurance with wait
  time (`thinking...` → `still thinking...` → `brewing something good...` → `kettle is on...` →
  `taking the scenic route...` → `worth the wait...` → `this one is a long think...`) rather than
  stacking timers, and keep verbs playful (`src/constants/spinnerVerbs.ts`). Widen the beat past
  ~1 min so a long think does not sit on one line for minutes, and stay honest past ~3 min.
  Never whimsical about errors, permissions, or destructive actions: those stay plain and exact.
  See `THINKING_QUOTES` in `src/components/Spinner/SpinnerAnimationRow.tsx`.

## Command types & rendering

Commands are declared in `src/commands/<name>/index.ts` and registered in `src/commands.ts`.
`load` is always a lazy `() => import('./<name>.js')`.

| `type` | Behavior | Examples |
| --- | --- | --- |
| `local` | Returns `{ type: 'text', value }` printed to the transcript (supports `--non-interactive` via `supportsNonInteractive`). | `/cost`, `/clear` |
| `local-jsx` (static) | Renders React to an ANSI string via `renderToAnsiString()` and prints it. | `/context` |
| `local-jsx` (live overlay) | Returns a React component mounted in the REPL below the prompt (usually wrapping `<Pane>`). | `/stats`, `/theme`, `/config`, `/permissions` |
| `local-jsx` + `immediate: true` | Same as a live overlay, but **dispatched immediately even while the model is streaming** (`queryGuard.isActive`), bypassing the input queue. The REPL must call `setToolJSX({ jsx, shouldHidePromptInput: false, isLocalJSXCommand: true, isImmediate: true })`. | `/btw`, `/openhop-stats` |

Notes for `immediate` overlays:

- In `src/screens/REPL.tsx` the immediate dispatch path while streaming must set
  `isImmediate: true` on `setToolJSX`; this routes non-fullscreen overlays to the `bottom` slot
  and keeps them out of the transcript. Omitting it strands the overlay in the wrong slot.
- `onDone` must be idempotent: guard with a `useRef` flag so overlapping close handlers
  (keybinding, exit hook, `q`) cannot fire twice.
- The overlay must not interrupt or cancel the in-flight turn; closing it simply clears the
  local JSX overlay.

## Layout patterns

- **Pane** (`src/components/design-system/Pane.tsx`) — the standard frame for a slash-command
  screen. Renders a top `Divider` in the given `color`, `paddingTop={1}`, and horizontal padding
  (`paddingX={2}`, or `paddingX={1}` inside a modal). Children stack vertically.
  Use `<Pane color="claude">` for read-only screens/stats and `<Pane color="permission">` for
  permission/approval surfaces.
- **Dialog** — confirm/cancel modals with their own keybindings (Esc to dismiss, Enter to confirm).
  Submenus inside a `<Pane>` pass `hideBorder` so the Pane remains the single frame.
- **Panel** — a full rounded-border card for standalone content (not inside a Pane).
- **Section headings** — `<Text bold>Section</Text>` preceded by a `Box` with `marginTop={1}`.
- **Label/value rows** — `Box flexDirection="row" justifyContent="space-between"` with a
  `<Text dimColor>{label}</Text>` on the left and the value on the right.
- **Fixed columns / tables** — use `width={28}` + `gap={4}` (or explicit column widths) so values
  line up across rows.
- **Tree rows** — prefix with `└` for nested items (see `/context`).
- **ProgressBar** — `<ProgressBar ratio={0..1} width={n} fillColor="success" emptyColor="rate_limit_empty" />`.
- **Footer hint line** — `Box paddingLeft={2}` containing
  `<Text dimColor>Esc to cancel · r to refresh · other key to do X</Text>`. Key names are
  capitalized as they appear on the keyboard (`Esc`, `Enter`, `Tab`), actions are lowercase.
  Use ` · ` as the separator.

## Design-system components

Located in `src/components/design-system/` unless noted:

| Component | Purpose / key props |
| --- | --- |
| `Pane` | Top-rule frame; `color?: keyof Theme` (`claude`, `permission`). |
| `Dialog` | Confirm/cancel modal; `hideBorder` when nested in a Pane. |
| `Divider` | Horizontal rule; `color?: keyof Theme`, `width?`. |
| `ProgressBar` | Block progress bar; `ratio`, `width`, `fillColor`, `emptyColor`. |
| `Tabs` | Tab strip; `title`, `color`, `defaultTab`, `Tab` children. |
| `StatusIcon` | Semantic status glyph; `status: 'success' \| 'error' \| 'warning' \| 'info' \| 'pending' \| 'loading'`. |
| `ListItem` | Selectable list row (highlight + description). |
| `Byline` | Secondary attribution/metadata line. |
| `KeyboardShortcutHint` | Renders a styled key cap + action label. |
| `LoadingState` / `Spinner` | Inline loading indicators. |
| `FuzzyPicker` | Searchable option picker (models, providers, themes). |
| `ThemeProvider`, `ThemedBox`, `ThemedText`, `color()` | Theme-scoped primitives; resolve colors via theme keys. |

Ink primitives (`src/ink.tsx`): `Box`, `Text`, `useInput`, `useApp`. Use `useTerminalSize()` for
dimensions and `useIsInsideModal()` (`src/context/modalContext.js`) when layout differs inside a
modal.

## Theme & color tokens

Defined in `src/utils/theme.ts` (`type Theme`). Reference colors by key; components accept
`color?: keyof Theme` (e.g. `Text`, `Pane`, `Divider`, `ProgressBar`).

| Token | Meaning / use |
| --- | --- |
| `claude` | Primary brand/accent color — screen titles, Pane top rule on read-only screens, selected tabs. |
| `permission` | Permission/approval surfaces, permission prompts. |
| `suggestion` | Informational/neutral accent, links, info icons, gateway hints. |
| `success` | Healthy/positive state, success values, completed progress. |
| `warning` | Caution/pressure state, limit warnings, fallback notices. |
| `error` | Failures, errors, disabled/error state. |
| `subtle` | Low-contrast secondary text; prefer `dimColor` on Ink `Text` for plain dimming. |
| `inactive` | Disabled/inactive UI elements. |
| `planMode` | Plan-mode indicator/accents. |
| `rate_limit_fill` / `rate_limit_empty` | ProgressBar fill/empty colors for rate/usage meters. |
| `text` / `inverseText` | Default foreground / inverted text. |
| `promptBorder`, `autoAccept`, `remember`, `ide`, `fastMode`, `merged` | Feature-specific accents. |

Prefer `<Text dimColor>` over `color="subtle"` for ordinary secondary labels; use semantic tokens
(`success`, `error`, `warning`) for status that changes meaning.

## Typography & spacing

- Titles: `bold`, usually colored `claude`.
- Section headings: `bold` default color.
- Labels: `dimColor`.
- Values: `bold`; add a semantic color only when the value conveys status.
- Status dots: `●` colored with a semantic token (`success`/`warning`/`error`/`suggestion`).
- Spacing: one blank row between sections via `Box marginTop={1}`; footer rows use
  `paddingLeft={2}`; inline groups use `gap={1}`; column layouts use `gap={4}`.

## Formatting helpers

Pure, leaf-safe formatters in `src/utils/format.ts` — reuse these instead of re-implementing:

| Helper | Use |
| --- | --- |
| `formatNumber(n)` | Compact numbers (`1321` → `1.3k`). |
| `formatTokens(n)` | Token counts (`formatNumber` minus trailing `.0`). |
| `formatDuration(ms, { hideTrailingZeros?, mostSignificantOnly? })` | Elapsed durations (`1h 2m 3s`). |
| `formatSecondsShort(ms)` | Sub-minute timings with one decimal (`1.2s`). |
| `formatFileSize(bytes)` | Byte sizes (`1.5KB`, `2MB`). |
| `formatRelativeTime(date, opts)` / `formatRelativeTimeAgo(date, opts)` | Relative timestamps (`3m ago`). |
| `formatResetTime` / `formatResetText` | Rate-limit reset times. |
| `formatLogMetadata(...)` | Combined `time · branch · size` metadata strings. |
| `formatCost` / `formatTotalCost` (`src/cost-tracker.ts`) | Cost display. |

## Keyboard & interactivity

- Standard screen wiring (see `src/components/Stats.tsx`):
  - `useExitOnCtrlCDWithKeybindings(close)` for `Ctrl-C`/`Ctrl-D` double-press exit.
  - `useKeybinding('confirm:no', close, { context: 'Confirmation' })` for `Esc`.
  - `useInput((input, key) => { ... })` for screen-local keys (`r`, `tab`, arrows, etc.).
  - Keep `onDone` idempotent with a ref guard when multiple handlers can call `close`.
- Pending exit state (`Press Ctrl-C again to exit`) renders inside the Pane, not as a bare
  top-level `<Text>` outside the frame.
- Non-destructive reads (`r` to refresh) are single-press; closing/exiting uses the confirmed
  double-press semantics above.
- Show all available keys in the footer hint line, separated by ` · `.

## When to use what

- **Simple one-shot text output** → `local` command returning `{ type: 'text', value }`.
- **One-shot static visualization** → `local-jsx` rendered via `renderToAnsiString()`.
- **Live-updating screen or interactive browser** → `local-jsx` returning a Pane-wrapped React
  component.
- **Must remain usable while the model is streaming** → add `immediate: true`, ensure the REPL
  immediate dispatch sets `isImmediate: true`, and make `close` idempotent.

### Checklist for a new slash-command screen

1. `src/commands/<name>/index.ts` with `type`, `name`, `description`, lazy `load`; add
   `immediate: true` only if it must run mid-turn.
2. Register the module in `src/commands.ts`.
3. Wrap the view in `<Pane color="claude">` (or `permission` for approvals); do not add another top rule.
4. Title row: bold `claude` title + right-aligned status using semantic tokens.
5. Group content in sections with `marginTop={1}` + bold heading; label/value rows with dim labels.
6. Reuse `src/utils/format.ts` formatters and `ProgressBar` for meters.
7. Footer: `Box paddingLeft={2}` with a dim `Esc to cancel · <key> to <action>` hint line.
8. Wire exit with `useExitOnCtrlCDWithKeybindings` + `confirm:no`; render pending exit inside the Pane.
9. Type all colors as `keyof Theme`; no `as any`.
10. Verify with `npm run scan` and the relevant test scripts; check the layout against `/stats`,
    `/context`, and `/cost`.
