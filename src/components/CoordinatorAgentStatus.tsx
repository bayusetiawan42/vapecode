import { c as _c } from "react/compiler-runtime";
/**
 * CoordinatorTaskPanel — Steerable list of background agents.
 *
 * Renders below the prompt input footer whenever local_agent tasks exist.
 * Visibility is driven by evictAfter: undefined (running/retained) shows
 * always; a timestamp shows until passed. Enter to view/steer, x to dismiss.
 */

import figures from 'figures';
import * as React from 'react';
import { FILLED_CIRCLE, PAUSE_ICON, PLAY_ICON, WHITE_CIRCLE } from '../constants/figures.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { stringWidth } from '../ink/stringWidth.js';
import { Box, Text, wrapText } from '../ink.js';
import { type AppState, useAppState, useSetAppState } from '../state/AppState.js';
import { enterTeammateView, exitTeammateView } from '../state/teammateViewHelpers.js';
import { isPanelAgentTask, type LocalAgentTaskState } from '../tasks/LocalAgentTask/LocalAgentTask.js';
import { formatDuration, formatNumber } from '../utils/ui/format.js';
import { evictTerminalTask } from '../utils/task/framework.js';
import { useShortcutDisplay } from '../keybindings/useShortcutDisplay.js';
import { isTerminalStatus } from './tasks/taskStatusUtils.js';

/**
 * Which panel-managed tasks currently have a visible row.
 * Presence in AppState.tasks IS visibility — the 1s tick in
 * CoordinatorTaskPanel evicts tasks past their evictAfter deadline. The
 * evictAfter !== 0 check handles immediate dismiss (x key) without making
 * the filter time-dependent. Shared by panel render, useCoordinatorTaskCount,
 * and index resolvers so the math can't drift.
 *
 * Official 2.1.232: completed subagents hide immediately (they stay in
 * /tasks until cleanup). Failed/killed keep the 30s grace so the user
 * sees what happened; a retained/viewed task always stays visible.
 */
export function getVisibleAgentTasks(tasks: AppState['tasks']): LocalAgentTaskState[] {
  return Object.values(tasks)
    .filter((t): t is LocalAgentTaskState => isPanelAgentTask(t) && t.evictAfter !== 0)
    .filter(t => !(t.status === 'completed' && !t.retain))
    .sort((a, b) => a.startTime - b.startTime);
}

/** Max agent rows shown at once (official 2.1.181); +1 for the `main` row. */
export const PANEL_MAX_ROWS = 5;

/**
 * Collapse panel rows for display, official 2.1.199: idle surplus agents
 * fold into one summary row instead of vanishing while others still work.
 * Running agents always get their own row; terminal idle agents beyond
 * the cap collapse to `… N idle` (expandable via Enter on the summary).
 * Returns rows to render + count folded into the summary.
 */
export function collapsePanelRows(
  tasks: LocalAgentTaskState[],
  expanded: boolean,
): { rows: LocalAgentTaskState[]; idleFolded: number } {
  if (expanded || tasks.length <= PANEL_MAX_ROWS) return { rows: tasks, idleFolded: 0 };
  const running = tasks.filter(t => !isTerminalStatus(t.status));
  const idle = tasks.filter(t => isTerminalStatus(t.status));
  const slots = Math.max(0, PANEL_MAX_ROWS - running.length);
  const shownIdle = idle.slice(0, slots);
  return { rows: [...running, ...shownIdle].sort((a, b) => a.startTime - b.startTime), idleFolded: idle.length - shownIdle.length };
}

/**
 * Window of rows to render around the selected index (official 2.1.181:
 * 5-row cap with scroll hints; 2.1.232: `↓ N more` indicator). Pure —
 * unit-testable. `selected` is 0-based over `rows` (agent rows only;
 * the `main` row is always rendered above).
 */
export function panelWindow(
  rows: LocalAgentTaskState[],
  selected: number,
  max = PANEL_MAX_ROWS,
): { slice: LocalAgentTaskState[]; start: number; above: number; below: number } {
  if (rows.length <= max) return { slice: rows, start: 0, above: 0, below: 0 };
  const sel = Math.min(Math.max(selected, 0), rows.length - 1);
  let start = Math.min(Math.max(sel - Math.floor(max / 2), 0), rows.length - max);
  const slice = rows.slice(start, start + max);
  return { slice, start, above: start, below: rows.length - (start + max) };
}

/** Flatten agent-controlled row text to one line (official 2.1.268). */
export function sanitizePanelText(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
}

/**
 * Selection count over RENDERED rows: 1 (main) + collapsed agent rows
 * + 1 summary slot iff agents are folded. This is the ONLY count nav
 * bounds and index resolvers may use — indexing raw visible tasks
 * would map the summary slot (and every row after folding) to the
 * wrong (invisible) agent. Pure — unit-testable.
 */
export function getPanelSelectionCount(
  tasks: LocalAgentTaskState[],
  expanded: boolean,
): number {
  const { rows, idleFolded } = collapsePanelRows(tasks, expanded);
  return rows.length + 1 + (idleFolded > 0 ? 1 : 0);
}

/**
 * Resolve a coordinatorTaskIndex to the agent it selects, over collapsed
 * rows: -1 (pill) / 0 (main) / summary slot => undefined. Fresh-state
 * resolvers in PromptInput must use this so Enter/x can never open or
 * dismiss a folded, invisible agent. Pure — unit-testable.
 */
export function resolvePanelTaskAtIndex(
  tasks: LocalAgentTaskState[],
  expanded: boolean,
  index: number,
): LocalAgentTaskState | undefined {
  if (index <= 0) return undefined;
  const { rows } = collapsePanelRows(tasks, expanded);
  return rows[index - 1];
}

/**
 * Truncate one-line text to a display width, keeping the trailing
 * separator when present (`name: ` keeps its colon, `type ` keeps its
 * space) so clipped labels never look broken-confusable. Pure —
 * unit-testable. Used as the AgentLine narrow-terminal fallback: facts
 * never shrink (D3), type/name give up room first, description last.
 */
export function truncatePanelPart(text: string, maxWidth: number): string {
  if (maxWidth <= 0 || text.length === 0) return '';
  if (stringWidth(text) <= maxWidth) return text;
  const suffix = text.endsWith(': ') ? ': ' : text.endsWith(' ') ? ' ' : '';
  const budget = Math.max(0, maxWidth - stringWidth(suffix));
  if (budget === 0) return suffix === ': ' ? ':' : '';
  let out = '';
  for (const ch of text.slice(0, text.length - suffix.length)) {
    if (stringWidth(out + ch) > budget) break;
    out += ch;
  }
  return out + suffix;
}

/**
 * AgentLine left-segment budget (fix #3): reserve the never-shrinking
 * facts first, then give the description a floor, then shrink type,
 * then name, then the description itself. Returns the strings to
 * actually render. Pure — unit-testable.
 */
export function fitPanelRowParts(args: {
  columns: number;
  prefix: string;
  bullet: string;
  typePart: string;
  namePart: string;
  suffixPart: string;
}): { typePart: string; namePart: string; descWidth: number } {
  const { columns, prefix, bullet, suffixPart } = args;
  let { typePart, namePart } = args;
  const fixed = stringWidth(prefix) + stringWidth(`${bullet} `) + stringWidth(suffixPart) + 2;
  const DESC_FLOOR = 10;
  let descWidth = columns - fixed - stringWidth(typePart) - stringWidth(namePart);
  if (descWidth < DESC_FLOOR) {
    const typeBudget = Math.max(0, stringWidth(typePart) - (DESC_FLOOR - descWidth));
    typePart = truncatePanelPart(typePart, typeBudget);
    descWidth = columns - fixed - stringWidth(typePart) - stringWidth(namePart);
  }
  if (descWidth < DESC_FLOOR) {
    const nameBudget = Math.max(0, stringWidth(namePart) - (DESC_FLOOR - descWidth));
    namePart = truncatePanelPart(namePart, nameBudget);
    descWidth = columns - fixed - stringWidth(typePart) - stringWidth(namePart);
  }
  return { typePart, namePart, descWidth: Math.max(0, descWidth) };
}
export function CoordinatorTaskPanel(): React.ReactNode {
  const tasks = useAppState(s => s.tasks);
  const viewingAgentTaskId = useAppState(s_0 => s_0.viewingAgentTaskId);
  const agentNameRegistry = useAppState(s_1 => s_1.agentNameRegistry);
  const coordinatorTaskIndex = useAppState(s_2 => s_2.coordinatorTaskIndex);
  const tasksSelected = useAppState(s_3 => s_3.footerSelection === 'tasks');
  const selectedIndex = tasksSelected ? coordinatorTaskIndex : undefined;
  const setAppState = useSetAppState();
  const visibleTasks = getVisibleAgentTasks(tasks);
  const hasTasks = Object.values(tasks).some(isPanelAgentTask);

  // 1s tick: re-render for elapsed time + evict tasks past their deadline.
  // The eviction deletes from prev.tasks, which makes useCoordinatorTaskCount
  // (and other consumers) see the updated count without their own tick.
  const tasksRef = React.useRef(tasks);
  tasksRef.current = tasks;
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!hasTasks) return;
    const interval = setInterval((tasksRef_0, setAppState_0, setTick_0) => {
      const now = Date.now();
      for (const t of Object.values(tasksRef_0.current)) {
        if (isPanelAgentTask(t) && (t.evictAfter ?? Infinity) <= now) {
          evictTerminalTask(t.id, setAppState_0);
        }
      }
      setTick_0((prev: number) => prev + 1);
    }, 1000, tasksRef, setAppState, setTick);
    return () => clearInterval(interval);
  }, [hasTasks, setAppState]);
  const nameByAgentId = React.useMemo(() => {
    const inv = new Map<string, string>();
    for (const [n, id] of agentNameRegistry) inv.set(id, n);
    return inv;
  }, [agentNameRegistry]);
  // Official 2.1.199/2.1.181: surplus idle agents collapse to a summary
  // row; the rendered window caps at PANEL_MAX_ROWS with scroll hints.
  // Expanded state lives in AppState so useCoordinatorTaskCount and
  // PromptInput's fresh-state resolvers map indices over the same
  // collapsed rows (fix #1).
  const idleExpanded = useAppState(s_4 => s_4.coordinatorIdleExpanded ?? false);
  const toggleIdleExpanded = () => setAppState(prev => ({ ...prev, coordinatorIdleExpanded: !(prev.coordinatorIdleExpanded ?? false) }));
  const { rows, idleFolded } = collapsePanelRows(visibleTasks, idleExpanded);
  const selectedAgentIdx = selectedIndex === undefined ? -1 : selectedIndex - 1;
  const win = panelWindow(rows, selectedAgentIdx);
  if (visibleTasks.length === 0) {
    return null;
  }
  const summarySelected = idleFolded > 0 && selectedIndex === rows.length + 1;
  return <Box flexDirection="column" marginTop={1}>
      <MainLine isSelected={selectedIndex === 0} isViewed={viewingAgentTaskId === undefined} onClick={() => exitTeammateView(setAppState)} />
      {win.above > 0 && <Text dimColor={true}>{"  "}{figures.arrowUp} {win.above} more</Text>}
      {win.slice.map((task, i) => <AgentLine key={task.id} task={task} name={nameByAgentId.get(task.id)} isSelected={selectedIndex === win.start + i + 1} isViewed={viewingAgentTaskId === task.id} onClick={() => enterTeammateView(task.id, setAppState)} />)}
      {win.below > 0 && <Text dimColor={true}>{"  "}{figures.arrowDown} {win.below} more</Text>}
      {idleFolded > 0 && <Box onClick={toggleIdleExpanded}><Text dimColor={true} bold={summarySelected}>{summarySelected ? figures.pointer + " " : "  "}{WHITE_CIRCLE} {idleFolded} idle · enter to expand</Text></Box>}
    </Box>;
}

/**
 * Returns the number of visible coordinator tasks (for selection bounds).
 * The panel's 1s tick evicts expired tasks from prev.tasks, so this count
 * stays accurate without needing its own tick.
 */
export function useCoordinatorTaskCount() {
  const tasks = useAppState(_temp);
  const expanded = useAppState(_tempExpanded);
  // Selection space is over RENDERED rows: main (0) + collapsed agent
  // rows (1..N) + summary slot (N+1) iff folded (fix #1). The panel's
  // 1s tick evicts expired tasks, keeping this count accurate.
  return getPanelSelectionCount(getVisibleAgentTasks(tasks), expanded);
}
function _temp(s) {
  return s.tasks;
}
function _tempExpanded(s) {
  return s.coordinatorIdleExpanded ?? false;
}
function MainLine(t0) {
  const $ = _c(10);
  const {
    isSelected,
    isViewed,
    onClick
  } = t0;
  const [hover, setHover] = React.useState(false);
  const prefix = isSelected || hover ? figures.pointer + " " : "  ";
  const bullet = isViewed ? FILLED_CIRCLE : WHITE_CIRCLE;
  let t1;
  let t2;
  if ($[0] === Symbol.for("react.memo_cache_sentinel")) {
    t1 = () => setHover(true);
    t2 = () => setHover(false);
    $[0] = t1;
    $[1] = t2;
  } else {
    t1 = $[0];
    t2 = $[1];
  }
  const t3 = !isSelected && !isViewed && !hover;
  let t4;
  if ($[2] !== bullet || $[3] !== isViewed || $[4] !== prefix || $[5] !== t3) {
    t4 = <Text dimColor={t3} bold={isViewed}>{prefix}{bullet} main</Text>;
    $[2] = bullet;
    $[3] = isViewed;
    $[4] = prefix;
    $[5] = t3;
    $[6] = t4;
  } else {
    t4 = $[6];
  }
  let t5;
  if ($[7] !== onClick || $[8] !== t4) {
    t5 = <Box onClick={onClick} onMouseEnter={t1} onMouseLeave={t2}>{t4}</Box>;
    $[7] = onClick;
    $[8] = t4;
    $[9] = t5;
  } else {
    t5 = $[9];
  }
  return t5;
}
type AgentLineProps = {
  task: LocalAgentTaskState;
  name?: string;
  isSelected?: boolean;
  isViewed?: boolean;
  onClick?: () => void;
};
function AgentLine(t0) {
  const $ = _c(32);
  const {
    task,
    name,
    isSelected,
    isViewed,
    onClick
  } = t0;
  const {
    columns
  } = useTerminalSize();
  const [hover, setHover] = React.useState(false);
  const isRunning = !isTerminalStatus(task.status);
  const pausedMs = task.totalPausedMs ?? 0;
  const elapsedMs = Math.max(0, isRunning ? Date.now() - task.startTime - pausedMs : (task.endTime ?? task.startTime) - task.startTime - pausedMs);
  let t1;
  if ($[0] !== elapsedMs) {
    t1 = formatDuration(elapsedMs);
    $[0] = elapsedMs;
    $[1] = t1;
  } else {
    t1 = $[1];
  }
  const elapsed = t1;
  const tokenCount = task.progress?.tokenCount;
  const lastActivity = task.progress?.lastActivity;
  const arrow = lastActivity ? figures.arrowDown : figures.arrowUp;
  let t2;
  if ($[2] !== arrow || $[3] !== tokenCount) {
    t2 = tokenCount !== undefined && tokenCount > 0 ? ` · ${arrow} ${formatNumber(tokenCount)} tokens` : "";
    $[2] = arrow;
    $[3] = tokenCount;
    $[4] = t2;
  } else {
    t2 = $[4];
  }
  const tokenText = t2;
  const queuedCount = task.pendingMessages.length;
  const queuedText = queuedCount > 0 ? ` · ${queuedCount} queued` : "";
  // Official 2.1.326: a finished-turn agent's row says what it waits on
  // instead of looking busy. Vapecode tasks have no explicit waiting-on
  // field, so derive from status: terminal = done/stopped/failed label.
  const waitingText = !isRunning
    ? task.status === 'completed'
      ? 'done'
      : task.status === 'failed'
        ? 'failed'
        : 'stopped'
    : undefined;
  // Official 2.1.355 panel shape (CCNVFA 2026-12-23 parity delta):
  // `<bullet> <agentType> <name>: <headline>  <sep> <elapsed> · ↓ N tokens`.
  // Headline precedence (ADAPT): semantic summary when the summarizer ran,
  // else the deterministic per-tool activityDescription (zero model calls —
  // never ungate LLM summaries by default here), else the spawn description.
  const displayDescription = sanitizePanelText(task.progress?.summary || lastActivity?.activityDescription || task.description) || task.agentType;
  const highlighted = isSelected || hover;
  const prefix = highlighted ? figures.pointer + " " : "  ";
  const bullet = isViewed ? FILLED_CIRCLE : WHITE_CIRCLE;
  const dim = !highlighted && !isViewed;
  const sep = isRunning ? PLAY_ICON : PAUSE_ICON;
  const rawTypePart = task.agentType ? `${sanitizePanelText(task.agentType)} ` : "";
  const rawNamePart = name ? `${name}: ` : "";
  // Official 2.1.281: show the user's rebound footer:close key, not "x".
  const closeShortcut = useShortcutDisplay('footer:close', 'Footer', 'x');
  const hintPart = isSelected && !isViewed ? ` · ${closeShortcut} to ${isRunning ? "stop" : "clear"}` : "";
  const statePart = waitingText ? ` ${sep} ${waitingText}` : ` ${sep} ${elapsed}`;
  const suffixPart = `${statePart}${tokenText}${queuedText}${hintPart}`;
  // Fix #3: facts never shrink (D3); type/name give up room first, then
  // the description, so narrow terminals can't push the row wide.
  const { typePart, namePart, descWidth } = fitPanelRowParts({ columns, prefix, bullet, typePart: rawTypePart, namePart: rawNamePart, suffixPart });
  const fittedName = namePart ? namePart.slice(0, -2) : undefined;
  const t3 = descWidth;
  let t4;
  if ($[5] !== displayDescription || $[6] !== t3) {
    t4 = wrapText(displayDescription, t3, "truncate-end");
    $[5] = displayDescription;
    $[6] = t3;
    $[7] = t4;
  } else {
    t4 = $[7];
  }
  const truncated = t4;
  let t5;
  if ($[8] !== fittedName) {
    t5 = fittedName && <><Text dimColor={false} bold={true}>{fittedName}</Text>{": "}</>;
    $[8] = fittedName;
    $[9] = t5;
  } else {
    t5 = $[9];
  }
  let t6;
  if ($[10] !== queuedCount || $[11] !== queuedText) {
    t6 = queuedCount > 0 && <Text color="warning">{queuedText}</Text>;
    $[10] = queuedCount;
    $[11] = queuedText;
    $[12] = t6;
  } else {
    t6 = $[12];
  }
  let t7;
  if ($[13] !== hintPart) {
    t7 = hintPart && <Text dimColor={true}>{hintPart}</Text>;
    $[13] = hintPart;
    $[14] = t7;
  } else {
    t7 = $[14];
  }
  let t8;
  if ($[15] !== bullet || $[16] !== dim || $[17] !== elapsed || $[18] !== isViewed || $[19] !== prefix || $[20] !== sep || $[21] !== t5 || $[22] !== t6 || $[23] !== t7 || $[24] !== tokenText || $[25] !== truncated || $[26] !== typePart) {
    // D3: facts right-aligned in their own column (official panel shape);
    // left segment truncates via `availableForDesc`, facts never shrink.
    t8 = <Box>{prefix && <Text dimColor={dim}>{prefix}</Text>}<Text dimColor={dim} bold={isViewed}>{bullet}{" "}{typePart}{t5}{truncated}</Text><Box flexGrow={1} /><Text dimColor={dim} bold={isViewed}>{statePart}{tokenText}</Text>{t6}{t7}</Box>;
    $[15] = bullet;
    $[16] = dim;
    $[17] = elapsed;
    $[18] = isViewed;
    $[19] = prefix;
    $[20] = sep;
    $[21] = t5;
    $[22] = t6;
    $[23] = t7;
    $[24] = tokenText;
    $[25] = truncated;
    $[26] = typePart;
    $[27] = t8;
  } else {
    t8 = $[27];
  }
  const line = t8;
  if (!onClick) {
    return line;
  }
  let t10;
  let t9;
  if ($[27] === Symbol.for("react.memo_cache_sentinel")) {
    t9 = () => setHover(true);
    t10 = () => setHover(false);
    $[27] = t10;
    $[28] = t9;
  } else {
    t10 = $[27];
    t9 = $[28];
  }
  let t11;
  if ($[29] !== line || $[30] !== onClick) {
    t11 = <Box onClick={onClick} onMouseEnter={t9} onMouseLeave={t10}>{line}</Box>;
    $[29] = line;
    $[30] = onClick;
    $[31] = t11;
  } else {
    t11 = $[31];
  }
  return t11;
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJmaWd1cmVzIiwiUmVhY3QiLCJCTEFDS19DSVJDTEUiLCJQQVVTRV9JQ09OIiwiUExBWV9JQ09OIiwidXNlVGVybWluYWxTaXplIiwic3RyaW5nV2lkdGgiLCJCb3giLCJUZXh0Iiwid3JhcFRleHQiLCJBcHBTdGF0ZSIsInVzZUFwcFN0YXRlIiwidXNlU2V0QXBwU3RhdGUiLCJlbnRlclRlYW1tYXRlVmlldyIsImV4aXRUZWFtbWF0ZVZpZXciLCJpc1BhbmVsQWdlbnRUYXNrIiwiTG9jYWxBZ2VudFRhc2tTdGF0ZSIsImZvcm1hdER1cmF0aW9uIiwiZm9ybWF0TnVtYmVyIiwiZXZpY3RUZXJtaW5hbFRhc2siLCJpc1Rlcm1pbmFsU3RhdHVzIiwiZ2V0VmlzaWJsZUFnZW50VGFza3MiLCJ0YXNrcyIsIk9iamVjdCIsInZhbHVlcyIsImZpbHRlciIsInQiLCJldmljdEFmdGVyIiwic29ydCIsImEiLCJiIiwic3RhcnRUaW1lIiwiQ29vcmRpbmF0b3JUYXNrUGFuZWwiLCJSZWFjdE5vZGUiLCJzIiwidmlld2luZ0FnZW50VGFza0lkIiwiYWdlbnROYW1lUmVnaXN0cnkiLCJjb29yZGluYXRvclRhc2tJbmRleCIsInRhc2tzU2VsZWN0ZWQiLCJmb290ZXJTZWxlY3Rpb24iLCJzZWxlY3RlZEluZGV4IiwidW5kZWZpbmVkIiwic2V0QXBwU3RhdGUiLCJ2aXNpYmxlVGFza3MiLCJoYXNUYXNrcyIsInNvbWUiLCJ0YXNrc1JlZiIsInVzZVJlZiIsImN1cnJlbnQiLCJzZXRUaWNrIiwidXNlU3RhdGUiLCJ1c2VFZmZlY3QiLCJpbnRlcnZhbCIsInNldEludGVydmFsIiwibm93IiwiRGF0ZSIsIkluZmluaXR5IiwiaWQiLCJwcmV2IiwiY2xlYXJJbnRlcnZhbCIsIm5hbWVCeUFnZW50SWQiLCJ1c2VNZW1vIiwiaW52IiwiTWFwIiwibiIsInNldCIsImxlbmd0aCIsIm1hcCIsInRhc2siLCJpIiwiZ2V0IiwidXNlQ29vcmRpbmF0b3JUYXNrQ291bnQiLCJfdGVtcCIsInQwIiwiTWFpbkxpbmUiLCIkIiwiX2MiLCJpc1NlbGVjdGVkIiwiaXNWaWV3ZWQiLCJvbkNsaWNrIiwiaG92ZXIiLCJzZXRIb3ZlciIsInByZWZpeCIsInBvaW50ZXIiLCJidWxsZXQiLCJjaXJjbGUiLCJ0MSIsInQyIiwiU3ltYm9sIiwiZm9yIiwidDMiLCJ0NCIsInQ1IiwiQWdlbnRMaW5lUHJvcHMiLCJuYW1lIiwiQWdlbnRMaW5lIiwiY29sdW1ucyIsImlzUnVubmluZyIsInN0YXR1cyIsInBhdXNlZE1zIiwidG90YWxQYXVzZWRNcyIsImVsYXBzZWRNcyIsIk1hdGgiLCJtYXgiLCJlbmRUaW1lIiwiZWxhcHNlZCIsInRva2VuQ291bnQiLCJwcm9ncmVzcyIsImxhc3RBY3Rpdml0eSIsImFycm93IiwiYXJyb3dEb3duIiwiYXJyb3dVcCIsInRva2VuVGV4dCIsInF1ZXVlZENvdW50IiwicGVuZGluZ01lc3NhZ2VzIiwicXVldWVkVGV4dCIsImRpc3BsYXlEZXNjcmlwdGlvbiIsInN1bW1hcnkiLCJkZXNjcmlwdGlvbiIsImhpZ2hsaWdodGVkIiwiZGltIiwic2VwIiwibmFtZVBhcnQiLCJoaW50UGFydCIsInN1ZmZpeFBhcnQiLCJhdmFpbGFibGVGb3JEZXNjIiwidHJ1bmNhdGVkIiwidDYiLCJ0NyIsInQ4IiwibGluZSIsInQxMCIsInQ5IiwidDExIl0sInNvdXJjZXMiOlsiQ29vcmRpbmF0b3JBZ2VudFN0YXR1cy50c3giXSwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBDb29yZGluYXRvclRhc2tQYW5lbCDigJQgU3RlZXJhYmxlIGxpc3Qgb2YgYmFja2dyb3VuZCBhZ2VudHMuXG4gKlxuICogUmVuZGVycyBiZWxvdyB0aGUgcHJvbXB0IGlucHV0IGZvb3RlciB3aGVuZXZlciBsb2NhbF9hZ2VudCB0YXNrcyBleGlzdC5cbiAqIFZpc2liaWxpdHkgaXMgZHJpdmVuIGJ5IGV2aWN0QWZ0ZXI6IHVuZGVmaW5lZCAocnVubmluZy9yZXRhaW5lZCkgc2hvd3NcbiAqIGFsd2F5czsgYSB0aW1lc3RhbXAgc2hvd3MgdW50aWwgcGFzc2VkLiBFbnRlciB0byB2aWV3L3N0ZWVyLCB4IHRvIGRpc21pc3MuXG4gKi9cblxuaW1wb3J0IGZpZ3VyZXMgZnJvbSAnZmlndXJlcydcbmltcG9ydCAqIGFzIFJlYWN0IGZyb20gJ3JlYWN0J1xuaW1wb3J0IHsgQkxBQ0tfQ0lSQ0xFLCBQQVVTRV9JQ09OLCBQTEFZX0lDT04gfSBmcm9tICcuLi9jb25zdGFudHMvZmlndXJlcy5qcydcbmltcG9ydCB7IHVzZVRlcm1pbmFsU2l6ZSB9IGZyb20gJy4uL2hvb2tzL3VzZVRlcm1pbmFsU2l6ZS5qcydcbmltcG9ydCB7IHN0cmluZ1dpZHRoIH0gZnJvbSAnLi4vaW5rL3N0cmluZ1dpZHRoLmpzJ1xuaW1wb3J0IHsgQm94LCBUZXh0LCB3cmFwVGV4dCB9IGZyb20gJy4uL2luay5qcydcbmltcG9ydCB7XG4gIHR5cGUgQXBwU3RhdGUsXG4gIHVzZUFwcFN0YXRlLFxuICB1c2VTZXRBcHBTdGF0ZSxcbn0gZnJvbSAnLi4vc3RhdGUvQXBwU3RhdGUuanMnXG5pbXBvcnQge1xuICBlbnRlclRlYW1tYXRlVmlldyxcbiAgZXhpdFRlYW1tYXRlVmlldyxcbn0gZnJvbSAnLi4vc3RhdGUvdGVhbW1hdGVWaWV3SGVscGVycy5qcydcbmltcG9ydCB7XG4gIGlzUGFuZWxBZ2VudFRhc2ssXG4gIHR5cGUgTG9jYWxBZ2VudFRhc2tTdGF0ZSxcbn0gZnJvbSAnLi4vdGFza3MvTG9jYWxBZ2VudFRhc2svTG9jYWxBZ2VudFRhc2suanMnXG5pbXBvcnQgeyBmb3JtYXREdXJhdGlvbiwgZm9ybWF0TnVtYmVyIH0gZnJvbSAnLi4vdXRpbHMvZm9ybWF0LmpzJ1xuaW1wb3J0IHsgZXZpY3RUZXJtaW5hbFRhc2sgfSBmcm9tICcuLi91dGlscy90YXNrL2ZyYW1ld29yay5qcydcbmltcG9ydCB7IGlzVGVybWluYWxTdGF0dXMgfSBmcm9tICcuL3Rhc2tzL3Rhc2tTdGF0dXNVdGlscy5qcydcblxuLyoqXG4gKiBXaGljaCBwYW5lbC1tYW5hZ2VkIHRhc2tzIGN1cnJlbnRseSBoYXZlIGEgdmlzaWJsZSByb3cuXG4gKiBQcmVzZW5jZSBpbiBBcHBTdGF0ZS50YXNrcyBJUyB2aXNpYmlsaXR5IOKAlCB0aGUgMXMgdGljayBpblxuICogQ29vcmRpbmF0b3JUYXNrUGFuZWwgZXZpY3RzIHRhc2tzIHBhc3QgdGhlaXIgZXZpY3RBZnRlciBkZWFkbGluZS4gVGhlXG4gKiBldmljdEFmdGVyICE9PSAwIGNoZWNrIGhhbmRsZXMgaW1tZWRpYXRlIGRpc21pc3MgKHgga2V5KSB3aXRob3V0IG1ha2luZ1xuICogdGhlIGZpbHRlciB0aW1lLWRlcGVuZGVudC4gU2hhcmVkIGJ5IHBhbmVsIHJlbmRlciwgdXNlQ29vcmRpbmF0b3JUYXNrQ291bnQsXG4gKiBhbmQgaW5kZXggcmVzb2x2ZXJzIHNvIHRoZSBtYXRoIGNhbid0IGRyaWZ0LlxuICovXG5leHBvcnQgZnVuY3Rpb24gZ2V0VmlzaWJsZUFnZW50VGFza3MoXG4gIHRhc2tzOiBBcHBTdGF0ZVsndGFza3MnXSxcbik6IExvY2FsQWdlbnRUYXNrU3RhdGVbXSB7XG4gIHJldHVybiBPYmplY3QudmFsdWVzKHRhc2tzKVxuICAgIC5maWx0ZXIoXG4gICAgICAodCk6IHQgaXMgTG9jYWxBZ2VudFRhc2tTdGF0ZSA9PlxuICAgICAgICBpc1BhbmVsQWdlbnRUYXNrKHQpICYmIHQuZXZpY3RBZnRlciAhPT0gMCxcbiAgICApXG4gICAgLnNvcnQoKGEsIGIpID0+IGEuc3RhcnRUaW1lIC0gYi5zdGFydFRpbWUpXG59XG5cbmV4cG9ydCBmdW5jdGlvbiBDb29yZGluYXRvclRhc2tQYW5lbCgpOiBSZWFjdC5SZWFjdE5vZGUge1xuICBjb25zdCB0YXNrcyA9IHVzZUFwcFN0YXRlKHMgPT4gcy50YXNrcylcbiAgY29uc3Qgdmlld2luZ0FnZW50VGFza0lkID0gdXNlQXBwU3RhdGUocyA9PiBzLnZpZXdpbmdBZ2VudFRhc2tJZClcbiAgY29uc3QgYWdlbnROYW1lUmVnaXN0cnkgPSB1c2VBcHBTdGF0ZShzID0+IHMuYWdlbnROYW1lUmVnaXN0cnkpXG4gIGNvbnN0IGNvb3JkaW5hdG9yVGFza0luZGV4ID0gdXNlQXBwU3RhdGUocyA9PiBzLmNvb3JkaW5hdG9yVGFza0luZGV4KVxuICBjb25zdCB0YXNrc1NlbGVjdGVkID0gdXNlQXBwU3RhdGUocyA9PiBzLmZvb3RlclNlbGVjdGlvbiA9PT0gJ3Rhc2tzJylcbiAgY29uc3Qgc2VsZWN0ZWRJbmRleCA9IHRhc2tzU2VsZWN0ZWQgPyBjb29yZGluYXRvclRhc2tJbmRleCA6IHVuZGVmaW5lZFxuICBjb25zdCBzZXRBcHBTdGF0ZSA9IHVzZVNldEFwcFN0YXRlKClcblxuICBjb25zdCB2aXNpYmxlVGFza3MgPSBnZXRWaXNpYmxlQWdlbnRUYXNrcyh0YXNrcylcbiAgY29uc3QgaGFzVGFza3MgPSBPYmplY3QudmFsdWVzKHRhc2tzKS5zb21lKGlzUGFuZWxBZ2VudFRhc2spXG5cbiAgLy8gMXMgdGljazogcmUtcmVuZGVyIGZvciBlbGFwc2VkIHRpbWUgKyBldmljdCB0YXNrcyBwYXN0IHRoZWlyIGRlYWRsaW5lLlxuICAvLyBUaGUgZXZpY3Rpb24gZGVsZXRlcyBmcm9tIHByZXYudGFza3MsIHdoaWNoIG1ha2VzIHVzZUNvb3JkaW5hdG9yVGFza0NvdW50XG4gIC8vIChhbmQgb3RoZXIgY29uc3VtZXJzKSBzZWUgdGhlIHVwZGF0ZWQgY291bnQgd2l0aG91dCB0aGVpciBvd24gdGljay5cbiAgY29uc3QgdGFza3NSZWYgPSBSZWFjdC51c2VSZWYodGFza3MpXG4gIHRhc2tzUmVmLmN1cnJlbnQgPSB0YXNrc1xuICBjb25zdCBbLCBzZXRUaWNrXSA9IFJlYWN0LnVzZVN0YXRlKDApXG4gIFJlYWN0LnVzZUVmZmVjdCgoKSA9PiB7XG4gICAgaWYgKCFoYXNUYXNrcykgcmV0dXJuXG4gICAgY29uc3QgaW50ZXJ2YWwgPSBzZXRJbnRlcnZhbChcbiAgICAgICh0YXNrc1JlZiwgc2V0QXBwU3RhdGUsIHNldFRpY2spID0+IHtcbiAgICAgICAgY29uc3Qgbm93ID0gRGF0ZS5ub3coKVxuICAgICAgICBmb3IgKGNvbnN0IHQgb2YgT2JqZWN0LnZhbHVlcyh0YXNrc1JlZi5jdXJyZW50KSkge1xuICAgICAgICAgIGlmIChpc1BhbmVsQWdlbnRUYXNrKHQpICYmICh0LmV2aWN0QWZ0ZXIgPz8gSW5maW5pdHkpIDw9IG5vdykge1xuICAgICAgICAgICAgZXZpY3RUZXJtaW5hbFRhc2sodC5pZCwgc2V0QXBwU3RhdGUpXG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHNldFRpY2soKHByZXY6IG51bWJlcikgPT4gcHJldiArIDEpXG4gICAgICB9LFxuICAgICAgMTAwMCxcbiAgICAgIHRhc2tzUmVmLFxuICAgICAgc2V0QXBwU3RhdGUsXG4gICAgICBzZXRUaWNrLFxuICAgIClcbiAgICByZXR1cm4gKCkgPT4gY2xlYXJJbnRlcnZhbChpbnRlcnZhbClcbiAgfSwgW2hhc1Rhc2tzLCBzZXRBcHBTdGF0ZV0pXG4gIGNvbnN0IG5hbWVCeUFnZW50SWQgPSBSZWFjdC51c2VNZW1vKCgpID0+IHtcbiAgICBjb25zdCBpbnYgPSBuZXcgTWFwPHN0cmluZywgc3RyaW5nPigpXG4gICAgZm9yIChjb25zdCBbbiwgaWRdIG9mIGFnZW50TmFtZVJlZ2lzdHJ5KSBpbnYuc2V0KGlkLCBuKVxuICAgIHJldHVybiBpbnZcbiAgfSwgW2FnZW50TmFtZVJlZ2lzdHJ5XSlcblxuICBpZiAodmlzaWJsZVRhc2tzLmxlbmd0aCA9PT0gMCkge1xuICAgIHJldHVybiBudWxsXG4gIH1cblxuICByZXR1cm4gKFxuICAgIDxCb3ggZmxleERpcmVjdGlvbj1cImNvbHVtblwiIG1hcmdpblRvcD17MX0+XG4gICAgICA8TWFpbkxpbmVcbiAgICAgICAgaXNTZWxlY3RlZD17c2VsZWN0ZWRJbmRleCA9PT0gMH1cbiAgICAgICAgaXNWaWV3ZWQ9e3ZpZXdpbmdBZ2VudFRhc2tJZCA9PT0gdW5kZWZpbmVkfVxuICAgICAgICBvbkNsaWNrPXsoKSA9PiBleGl0VGVhbW1hdGVWaWV3KHNldEFwcFN0YXRlKX1cbiAgICAgIC8+XG4gICAgICB7dmlzaWJsZVRhc2tzLm1hcCgodGFzaywgaSkgPT4gKFxuICAgICAgICA8QWdlbnRMaW5lXG4gICAgICAgICAga2V5PXt0YXNrLmlkfVxuICAgICAgICAgIHRhc2s9e3Rhc2t9XG4gICAgICAgICAgbmFtZT17bmFtZUJ5QWdlbnRJZC5nZXQodGFzay5pZCl9XG4gICAgICAgICAgaXNTZWxlY3RlZD17c2VsZWN0ZWRJbmRleCA9PT0gaSArIDF9XG4gICAgICAgICAgaXNWaWV3ZWQ9e3ZpZXdpbmdBZ2VudFRhc2tJZCA9PT0gdGFzay5pZH1cbiAgICAgICAgICBvbkNsaWNrPXsoKSA9PiBlbnRlclRlYW1tYXRlVmlldyh0YXNrLmlkLCBzZXRBcHBTdGF0ZSl9XG4gICAgICAgIC8+XG4gICAgICApKX1cbiAgICA8L0JveD5cbiAgKVxufVxuXG4vKipcbiAqIFJldHVybnMgdGhlIG51bWJlciBvZiB2aXNpYmxlIGNvb3JkaW5hdG9yIHRhc2tzIChmb3Igc2VsZWN0aW9uIGJvdW5kcykuXG4gKiBUaGUgcGFuZWwncyAxcyB0aWNrIGV2aWN0cyBleHBpcmVkIHRhc2tzIGZyb20gcHJldi50YXNrcywgc28gdGhpcyBjb3VudFxuICogc3RheXMgYWNjdXJhdGUgd2l0aG91dCBuZWVkaW5nIGl0cyBvd24gdGljay5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHVzZUNvb3JkaW5hdG9yVGFza0NvdW50KCk6IG51bWJlciB7XG4gIGNvbnN0IHRhc2tzID0gdXNlQXBwU3RhdGUocyA9PiBzLnRhc2tzKVxuICByZXR1cm4gUmVhY3QudXNlTWVtbygoKSA9PiB7XG4gICAgaWYgKFwiZXh0ZXJuYWxcIiAhPT0gJ2FudCcpIHJldHVybiAwXG4gICAgY29uc3QgY291bnQgPSBnZXRWaXNpYmxlQWdlbnRUYXNrcyh0YXNrcykubGVuZ3RoXG4gICAgcmV0dXJuIGNvdW50ID4gMCA/IGNvdW50ICsgMSA6IDBcbiAgfSwgW3Rhc2tzXSlcbn1cblxuZnVuY3Rpb24gTWFpbkxpbmUoe1xuICBpc1NlbGVjdGVkLFxuICBpc1ZpZXdlZCxcbiAgb25DbGljayxcbn06IHtcbiAgaXNTZWxlY3RlZD86IGJvb2xlYW5cbiAgaXNWaWV3ZWQ/OiBib29sZWFuXG4gIG9uQ2xpY2s6ICgpID0+IHZvaWRcbn0pOiBSZWFjdC5SZWFjdE5vZGUge1xuICBjb25zdCBbaG92ZXIsIHNldEhvdmVyXSA9IFJlYWN0LnVzZVN0YXRlKGZhbHNlKVxuICBjb25zdCBwcmVmaXggPSBpc1NlbGVjdGVkIHx8IGhvdmVyID8gZmlndXJlcy5wb2ludGVyICsgJyAnIDogJyAgJ1xuICBjb25zdCBidWxsZXQgPSBpc1ZpZXdlZCA/IEJMQUNLX0NJUkNMRSA6IGZpZ3VyZXMuY2lyY2xlXG4gIHJldHVybiAoXG4gICAgPEJveFxuICAgICAgb25DbGljaz17b25DbGlja31cbiAgICAgIG9uTW91c2VFbnRlcj17KCkgPT4gc2V0SG92ZXIodHJ1ZSl9XG4gICAgICBvbk1vdXNlTGVhdmU9eygpID0+IHNldEhvdmVyKGZhbHNlKX1cbiAgICA+XG4gICAgICA8VGV4dCBkaW1Db2xvcj17IWlzU2VsZWN0ZWQgJiYgIWlzVmlld2VkICYmICFob3Zlcn0gYm9sZD17aXNWaWV3ZWR9PlxuICAgICAgICB7cHJlZml4fVxuICAgICAgICB7YnVsbGV0fSBtYWluXG4gICAgICA8L1RleHQ+XG4gICAgPC9Cb3g+XG4gIClcbn1cblxudHlwZSBBZ2VudExpbmVQcm9wcyA9IHtcbiAgdGFzazogTG9jYWxBZ2VudFRhc2tTdGF0ZVxuICBuYW1lPzogc3RyaW5nXG4gIGlzU2VsZWN0ZWQ/OiBib29sZWFuXG4gIGlzVmlld2VkPzogYm9vbGVhblxuICBvbkNsaWNrPzogKCkgPT4gdm9pZFxufVxuXG5mdW5jdGlvbiBBZ2VudExpbmUoe1xuICB0YXNrLFxuICBuYW1lLFxuICBpc1NlbGVjdGVkLFxuICBpc1ZpZXdlZCxcbiAgb25DbGljayxcbn06IEFnZW50TGluZVByb3BzKTogUmVhY3QuUmVhY3ROb2RlIHtcbiAgY29uc3QgeyBjb2x1bW5zIH0gPSB1c2VUZXJtaW5hbFNpemUoKVxuICBjb25zdCBbaG92ZXIsIHNldEhvdmVyXSA9IFJlYWN0LnVzZVN0YXRlKGZhbHNlKVxuICBjb25zdCBpc1J1bm5pbmcgPSAhaXNUZXJtaW5hbFN0YXR1cyh0YXNrLnN0YXR1cylcbiAgY29uc3QgcGF1c2VkTXMgPSB0YXNrLnRvdGFsUGF1c2VkTXMgPz8gMFxuICBjb25zdCBlbGFwc2VkTXMgPSBNYXRoLm1heChcbiAgICAwLFxuICAgIGlzUnVubmluZ1xuICAgICAgPyBEYXRlLm5vdygpIC0gdGFzay5zdGFydFRpbWUgLSBwYXVzZWRNc1xuICAgICAgOiAodGFzay5lbmRUaW1lID8/IHRhc2suc3RhcnRUaW1lKSAtIHRhc2suc3RhcnRUaW1lIC0gcGF1c2VkTXMsXG4gIClcblxuICBjb25zdCBlbGFwc2VkID0gZm9ybWF0RHVyYXRpb24oZWxhcHNlZE1zKVxuICBjb25zdCB0b2tlbkNvdW50ID0gdGFzay5wcm9ncmVzcz8udG9rZW5Db3VudFxuXG4gIC8vIERlcml2ZSBkaXJlY3Rpb24gYXJyb3cgZnJvbSBhY3Rpdml0eSBzdGF0ZSwgc2FtZSBsb2dpYyBhcyBTcGlubmVyXG4gIGNvbnN0IGxhc3RBY3Rpdml0eSA9IHRhc2sucHJvZ3Jlc3M/Lmxhc3RBY3Rpdml0eVxuICBjb25zdCBhcnJvdyA9IGxhc3RBY3Rpdml0eSA/IGZpZ3VyZXMuYXJyb3dEb3duIDogZmlndXJlcy5hcnJvd1VwXG5cbiAgY29uc3QgdG9rZW5UZXh0ID1cbiAgICB0b2tlbkNvdW50ICE9PSB1bmRlZmluZWQgJiYgdG9rZW5Db3VudCA+IDBcbiAgICAgID8gYCDCtyAke2Fycm93fSAke2Zvcm1hdE51bWJlcih0b2tlbkNvdW50KX0gdG9rZW5zYFxuICAgICAgOiAnJ1xuXG4gIGNvbnN0IHF1ZXVlZENvdW50ID0gdGFzay5wZW5kaW5nTWVzc2FnZXMubGVuZ3RoXG4gIGNvbnN0IHF1ZXVlZFRleHQgPSBxdWV1ZWRDb3VudCA+IDAgPyBgIMK3ICR7cXVldWVkQ291bnR9IHF1ZXVlZGAgOiAnJ1xuXG4gIC8vIFByZWNlZGVuY2U6IEFJIHN1bW1hcnkgPiBzdGF0aWMgZGVzY3JpcHRpb24gKG5vIHRvb2wtY2FsbCBhY3Rpdml0eSBub2lzZSlcbiAgY29uc3QgZGlzcGxheURlc2NyaXB0aW9uID0gdGFzay5wcm9ncmVzcz8uc3VtbWFyeSB8fCB0YXNrLmRlc2NyaXB0aW9uXG5cbiAgY29uc3QgaGlnaGxpZ2h0ZWQgPSBpc1NlbGVjdGVkIHx8IGhvdmVyXG4gIGNvbnN0IHByZWZpeCA9IGhpZ2hsaWdodGVkID8gZmlndXJlcy5wb2ludGVyICsgJyAnIDogJyAgJ1xuICBjb25zdCBidWxsZXQgPSBpc1ZpZXdlZCA/IEJMQUNLX0NJUkNMRSA6IGZpZ3VyZXMuY2lyY2xlXG4gIGNvbnN0IGRpbSA9ICFoaWdobGlnaHRlZCAmJiAhaXNWaWV3ZWRcblxuICBjb25zdCBzZXAgPSBpc1J1bm5pbmcgPyBQTEFZX0lDT04gOiBQQVVTRV9JQ09OXG4gIC8vIE5hbWUgaXMgdGhlIHN0ZWVyaW5nIGhhbmRsZSDigJQga2VwdCBvdXQgb2YgdHJ1bmNhdGlvbiBhbmQgdW5kaW1tZWQgc28gaXRcbiAgLy8gc3RheXMgcmVhZGFibGUgZXZlbiB3aGVuIHRoZSByb3cgaXMgaW5hY3RpdmUuIFNob3J0IGJ5IGNvbnZlbnRpb24gKHRoZVxuICAvLyBBZ2VudCB0b29sIHByb21wdCBhc2tzIGZvciBcIm9uZSBvciB0d28gd29yZHMsIGxvd2VyY2FzZVwiKS5cbiAgY29uc3QgbmFtZVBhcnQgPSBuYW1lID8gYCR7bmFtZX06IGAgOiAnJ1xuICBjb25zdCBoaW50UGFydCA9XG4gICAgaXNTZWxlY3RlZCAmJiAhaXNWaWV3ZWQgPyBgIMK3IHggdG8gJHtpc1J1bm5pbmcgPyAnc3RvcCcgOiAnY2xlYXInfWAgOiAnJ1xuICBjb25zdCBzdWZmaXhQYXJ0ID0gYCAke3NlcH0gJHtlbGFwc2VkfSR7dG9rZW5UZXh0fSR7cXVldWVkVGV4dH0ke2hpbnRQYXJ0fWBcbiAgY29uc3QgYXZhaWxhYmxlRm9yRGVzYyA9XG4gICAgY29sdW1ucyAtXG4gICAgc3RyaW5nV2lkdGgocHJlZml4KSAtXG4gICAgc3RyaW5nV2lkdGgoYCR7YnVsbGV0fSBgKSAtXG4gICAgc3RyaW5nV2lkdGgobmFtZVBhcnQpIC1cbiAgICBzdHJpbmdXaWR0aChzdWZmaXhQYXJ0KVxuICBjb25zdCB0cnVuY2F0ZWQgPSB3cmFwVGV4dChcbiAgICBkaXNwbGF5RGVzY3JpcHRpb24sXG4gICAgTWF0aC5tYXgoMCwgYXZhaWxhYmxlRm9yRGVzYyksXG4gICAgJ3RydW5jYXRlLWVuZCcsXG4gIClcblxuICBjb25zdCBsaW5lID0gKFxuICAgIDxUZXh0IGRpbUNvbG9yPXtkaW19IGJvbGQ9e2lzVmlld2VkfT5cbiAgICAgIHtwcmVmaXh9XG4gICAgICB7YnVsbGV0fXsnICd9XG4gICAgICB7bmFtZSAmJiAoXG4gICAgICAgIDw+XG4gICAgICAgICAgPFRleHQgZGltQ29sb3I9e2ZhbHNlfSBib2xkPlxuICAgICAgICAgICAge25hbWV9XG4gICAgICAgICAgPC9UZXh0PlxuICAgICAgICAgIHsnOiAnfVxuICAgICAgICA8Lz5cbiAgICAgICl9XG4gICAgICB7dHJ1bmNhdGVkfSB7c2VwfSB7ZWxhcHNlZH1cbiAgICAgIHt0b2tlblRleHR9XG4gICAgICB7cXVldWVkQ291bnQgPiAwICYmIDxUZXh0IGNvbG9yPVwid2FybmluZ1wiPntxdWV1ZWRUZXh0fTwvVGV4dD59XG4gICAgICB7aGludFBhcnQgJiYgPFRleHQgZGltQ29sb3I+e2hpbnRQYXJ0fTwvVGV4dD59XG4gICAgPC9UZXh0PlxuICApXG5cbiAgaWYgKCFvbkNsaWNrKSByZXR1cm4gbGluZVxuICByZXR1cm4gKFxuICAgIDxCb3hcbiAgICAgIG9uQ2xpY2s9e29uQ2xpY2t9XG4gICAgICBvbk1vdXNlRW50ZXI9eygpID0+IHNldEhvdmVyKHRydWUpfVxuICAgICAgb25Nb3VzZUxlYXZlPXsoKSA9PiBzZXRIb3ZlcihmYWxzZSl9XG4gICAgPlxuICAgICAge2xpbmV9XG4gICAgPC9Cb3g+XG4gIClcbn1cbiJdLCJtYXBwaW5ncyI6IjtBQUFBO0FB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