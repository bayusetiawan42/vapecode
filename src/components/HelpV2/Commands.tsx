import { c as _c } from "react/compiler-runtime";
import * as React from 'react';
import { useMemo, useState } from 'react';
import { type Command, formatDescriptionWithSource } from '../../commands.js';
import { useSearchInput } from '../../hooks/useSearchInput.js';
import { Box, Text } from '../../ink.js';
import { truncate } from '../../utils/ui/format.js';
import { Select } from '../CustomSelect/select.js';
import { useTabHeaderFocus } from '../design-system/Tabs.js';

/**
 * Type-to-filter for /help command lists: word-prefix match on the name or
 * any description word wins; otherwise substring (case-insensitive) on
 * name/description. Empty query matches everything.
 */
export function commandMatchesHelpFilter(cmd: Command, query: string, maxWidth: number): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const stripSeps = (s: string) => s.replace(/[:_-]/g, '');
  const terms = q.split(/\s+/).filter(Boolean);
  const name = cmd.name.toLowerCase();
  const nameFlat = stripSeps(name);
  const aliases = (cmd.aliases ?? []).map(a => a.toLowerCase());
  const desc = formatDescriptionWithSource(cmd).toLowerCase();
  return terms.every(term => {
    const t = stripSeps(term);
    if (t && (nameFlat.startsWith(t) || nameFlat.includes(t))) return true;
    if (name.startsWith(term) || name.includes(term)) return true;
    if (name.split(/[:_-]/).some(w => w.startsWith(term))) return true;
    if (aliases.some(a => stripSeps(a).startsWith(t) || a.startsWith(term))) return true;
    if (desc.includes(term)) return true;
    return desc.split(/\s+/).some(w => w.replace(/[^a-z0-9]/g, '').startsWith(t || term));
  });
}
type Props = {
  commands: Command[];
  maxHeight: number;
  columns: number;
  title: string;
  onCancel: () => void;
  emptyMessage?: string;
};
export function Commands(t0) {
  const $ = _c(14);
  const {
    commands,
    maxHeight,
    columns,
    title,
    onCancel,
    emptyMessage
  } = t0;
  const {
    headerFocused,
    focusHeader
  } = useTabHeaderFocus();
  const maxWidth = Math.max(1, columns - 10);
  const visibleCount = Math.max(1, Math.floor((maxHeight - 10) / 2));
  // Type-to-filter (CCNVFA commands-UI port, item 7). The search input owns
  // printable keys while the header is not focused; Esc clears the query
  // first (onCancel = close only on empty query via useSearchInput);
  // Ctrl+C still closes via HelpV2's exit bindings. When the tab header is
  // focused (Tab key), the input is suspended so tab-switching keeps working.
  const [filterQuery, setFilterQuery] = useState("");
  const {
    query: searchQuery,
    cursorOffset
  } = useSearchInput({
    isActive: !headerFocused,
    onExit: () => {},
    onCancel: () => {
      if (filterQuery) {
        setFilterQuery("");
      } else {
        onCancel();
      }
    },
    initialQuery: "",
    backspaceExitsOnEmpty: false
  });
  // Keep the query state in sync with the hook (no-op on mount).
  if (searchQuery !== filterQuery) {
    setFilterQuery(searchQuery);
  }
  const effectiveQuery = filterQuery;
  let t1;
  if ($[0] !== commands || $[1] !== maxWidth) {
    const seen = new Set();
    let t2;
    if ($[3] !== maxWidth) {
      t2 = cmd_0 => ({
        label: `/${cmd_0.name}`,
        value: cmd_0.name,
        description: truncate(formatDescriptionWithSource(cmd_0), maxWidth, true)
      });
      $[3] = maxWidth;
      $[4] = t2;
    } else {
      t2 = $[4];
    }
    t1 = commands.filter(cmd => {
      if (seen.has(cmd.name)) {
        return false;
      }
      seen.add(cmd.name);
      return commandMatchesHelpFilter(cmd, effectiveQuery, maxWidth);
    }).sort(_temp).map(t2);
    $[0] = commands;
    $[1] = maxWidth;
    $[2] = t1;
  } else {
    t1 = $[2];
  }
  const options = t1;
  let t2;
  if ($[5] !== commands.length || $[6] !== emptyMessage || $[7] !== focusHeader || $[8] !== headerFocused || $[9] !== onCancel || $[10] !== options || $[11] !== title || $[12] !== visibleCount) {
    const filterLine = <Text dimColor={true}>Filter: {effectiveQuery || ""}{"\u2588"}</Text>;
    const noMatchesLine = commands.length > 0 && options.length === 0 ? <Text dimColor={true}>No commands match &quot;{effectiveQuery}&quot;</Text> : null;
    t2 = <Box flexDirection="column" paddingY={1}>{commands.length === 0 && emptyMessage ? <Text dimColor={true}>{emptyMessage}</Text> : <><Text>{title}</Text>{filterLine}{noMatchesLine ?? <Box marginTop={1}><Select options={options} visibleOptionCount={visibleCount} onCancel={onCancel} disableSelection={true} hideIndexes={true} layout="compact-vertical" onUpFromFirstItem={focusHeader} isDisabled={headerFocused} /></Box>}</>}</Box>;
    $[5] = commands.length;
    $[6] = emptyMessage;
    $[7] = focusHeader;
    $[8] = headerFocused;
    $[9] = onCancel;
    $[10] = options;
    $[11] = title;
    $[12] = visibleCount;
    $[13] = t2;
  } else {
    t2 = $[13];
  }
  return t2;
}
function _temp(a, b) {
  return a.name.localeCompare(b.name);
}
