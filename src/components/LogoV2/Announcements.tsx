import * as React from 'react';
import { useEffect } from 'react';
import { Box, Text } from '../../ink.js';
import {
  getNewVersionAnnouncement,
  getStoredAnnouncementsFromMemory,
  getAnnouncementsSeenSync,
  markAnnouncementsShown,
  parseAnnouncements,
  selectAnnouncements,
  MAX_ANNOUNCEMENTS_RENDERED,
  hiddenAnnouncementsCount,
  announcementsOverflowLine,
  type Announcement,
} from '../../services/release/announcements.js';
import { color } from '../design-system/color.js';
import { resolveThemeSetting } from 'src/utils/ui/systemTheme.js';
import { getGlobalConfig } from 'src/utils/settings/config.js';
import { UP_ARROW } from '../../constants/figures.js';

type Segment = { text: string; color?: string; dim?: boolean; bold?: boolean };

/**
 * Set by Messages while the conversation contains a human turn. The
 * announcements under the logo hide once the user has started talking.
 */
export const HideAnnouncementsContext = React.createContext(false);

const ANSI_TAG_TO_THEME: Record<string, string> = {
  red: 'error',
  green: 'success',
  yellow: 'warning',
  blue: 'claude',
  magenta: 'claude',
  cyan: 'claude',
};

/**
 * Parse [tag]...[/] styling into segments. Tags nest via a stack: opening
 * a tag pushes its style; [/] pops back to the enclosing style (so
 * `[dim]` inside a bold title stays dim+bold instead of resetting).
 * Unknown `[word]` tags are literal text, never swallowed. Exported for tests.
 */
export function parseStyledLine(line: string): Segment[] {
  const known = (tag: string) =>
    tag === 'dim' || tag === 'bold' || tag in ANSI_TAG_TO_THEME || THEME_TAGS.has(tag);
  const segments: Segment[] = [];
  type Style = { color?: string; dim?: boolean; bold?: boolean };
  const stack: Style[] = [{}];
  let current: Style & { text: string } = { text: '' };
  const flush = () => {
    if (current.text) segments.push({ ...current });
  };
  const open = (style: Style) => {
    flush();
    const parent = stack[stack.length - 1]!;
    const next: Style = { ...parent, ...style };
    stack.push(next);
    current = { ...next, text: '' };
  };
  const close = () => {
    flush();
    if (stack.length > 1) stack.pop();
    current = { ...stack[stack.length - 1]!, text: '' };
  };
  let i = 0;
  const tagRe = /\[([a-z]+)\]|\[\/\]/i;
  while (i < line.length) {
    const rest = line.slice(i);
    const m = rest.match(tagRe);
    if (!m || m.index === undefined || m.index > 0) {
      const end = m && m.index > 0 ? i + m.index : line.length;
      current.text += line.slice(i, end);
      i = end;
      continue;
    }
    const tag = m[1]?.toLowerCase();
    const full = m[0]!;
    if (full === '[/]') {
      close();
    } else if (tag === 'dim') {
      open({ dim: true });
    } else if (tag === 'bold') {
      open({ bold: true });
    } else if (tag && known(tag)) {
      open({ color: ANSI_TAG_TO_THEME[tag] ?? tag });
    } else {
      // Unknown [word] — literal text.
      current.text += full;
    }
    i += full.length;
  }
  flush();
  return segments.length > 0 ? segments : [{ text: line }];
}

const THEME_TAGS = new Set(['claude', 'success', 'error', 'warning', 'inactive']);

function StyledLine({ line, theme }: { line: string; theme: string }) {
  const segments = parseStyledLine(line);
  return (
    <Text>
      {segments.map((seg, idx) => {
        const themed = seg.color ? color(seg.color as never, theme as never) : null;
        const text = themed ? themed(seg.text) : seg.text;
        return (
          <Text key={idx} dimColor={seg.dim} bold={seg.bold}>
            {text}
          </Text>
        );
      })}
    </Text>
  );
}

/**
 * Title line with the same [tag] parsing as body lines. The title keeps
 * its bold + theme color as the base style; explicit tags in the title
 * (e.g. [dim]announcement[/]) override their own aspect only.
 */
function StyledTitle({ title, colorName, theme }: { title: string; colorName: string; theme: string }) {
  const segments = parseStyledLine(title);
  return (
    <Text>
      {segments.map((seg, idx) => {
        const themed = seg.color ? color(seg.color as never, theme as never) : color(colorName as never, theme as never);
        return (
          <Text key={idx} dimColor={seg.dim} bold={seg.bold ?? true}>
            {themed(seg.text)}
          </Text>
        );
      })}
    </Text>
  );
}

/**
 * Global announcements (fetches/announce.fetches) + new-version notice,
 * rendered under the welcome/logo in the same slot as Opus1mMergeNotice.
 * Reads only the in-memory cache (populated by setup.ts), so it never
 * blocks or re-renders on network completion this session.
 */
export function Announcements() {
  const hideAnnouncements = React.useContext(HideAnnouncementsContext);
  const theme = resolveThemeSetting(getGlobalConfig().theme);
  const [announcements] = React.useState<Announcement[]>(() => {
    try {
      const parsed = parseAnnouncements(getStoredAnnouncementsFromMemory());
      return selectAnnouncements(parsed, { seen: getAnnouncementsSeenSync() });
    } catch {
      return [];
    }
  });
  const [newVersion, setNewVersion] = React.useState<Announcement | null>(null);

  // Probe for a newer release in the background. The welcome logo is
  // static scrollback once rendered, so a late result simply doesn't
  // repaint this session — the notice shows on the next startup.
  useEffect(() => {
    let cancelled = false;
    void getNewVersionAnnouncement().then(a => {
      if (!cancelled && a) setNewVersion(a);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Only count an impression when the announcement is actually visible:
  // skip while hidden (human turn exists) and re-check when it appears.
  // Overflow past the render cap never wastes an impression (upstream
  // 2.1.326: never record as seen what was never in view).
  const all = [...announcements, ...(newVersion ? [newVersion] : [])];
  const visible = all.slice(0, MAX_ANNOUNCEMENTS_RENDERED);
  const hiddenCount = hiddenAnnouncementsCount(all);
  useEffect(() => {
    if (!hideAnnouncements && visible.length > 0) {
      markAnnouncementsShown(visible.map(a => a.id));
    }
  }, [visible, hideAnnouncements]);

  if (hideAnnouncements || all.length === 0) return null;

  return (
    <>
      {visible.map(ann => (
        <Box key={ann.id} paddingLeft={2} flexDirection="column">
          {ann.title ? (
            <Box>
              <Text color={ann.color as never}>{'>'} </Text>
              <StyledTitle title={ann.title} colorName={ann.color ?? 'claude'} theme={theme} />
              <Text dimColor={true}> {UP_ARROW}</Text>
            </Box>
          ) : null}
          {ann.body.map((line, idx) => (
            <StyledLine key={idx} line={line} theme={theme} />
          ))}
        </Box>
      ))}
      {hiddenCount > 0 ? (
        <Box paddingLeft={2}>
          <Text dimColor={true}>{announcementsOverflowLine(hiddenCount)}</Text>
        </Box>
      ) : null}
    </>
  );
}
