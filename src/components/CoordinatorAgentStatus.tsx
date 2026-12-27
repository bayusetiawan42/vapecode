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
import { FILLED_CIRCLE, PAUSE_ICON, WHITE_CIRCLE } from '../constants/figures.js';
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
  const sep = isRunning ? "" : PAUSE_ICON;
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
