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
  type Announcement,
} from '../../services/release/announcements.js';
import { color } from '../design-system/color.js';
import { resolveThemeSetting } from 'src/utils/ui/systemTheme.js';
import { getGlobalConfig } from 'src/utils/settings/config.js';
import { UP_ARROW } from '../../constants/figures.js';

type Segment = { text: string; color?: string; dim?: boolean; bold?: boolean };

const ANSI_TAG_TO_THEME: Record<string, string> = {
  red: 'error',
  green: 'success',
  yellow: 'warning',
  blue: 'claude',
  magenta: 'claude',
  cyan: 'claude',
};

function parseStyledLine(line: string): Segment[] {
  const segments: Segment[] = [];
  let current: Segment = { text: '' };
  const flush = () => {
    if (current.text) segments.push(current);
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
      flush();
      current = { text: '' };
    } else if (tag === 'dim') {
      flush();
      current = { text: '', dim: true };
    } else if (tag === 'bold') {
      flush();
      current = { text: '', bold: true };
    } else if (tag) {
      flush();
      current = { text: '', color: ANSI_TAG_TO_THEME[tag] ?? tag };
    }
    i += full.length;
  }
  flush();
  return segments.length > 0 ? segments : [{ text: line }];
}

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
 * Global announcements (fetches/announce.fetches) + new-version notice,
 * rendered under the welcome/logo in the same slot as Opus1mMergeNotice.
 * Reads only the in-memory cache (populated by setup.ts), so it never
 * blocks or re-renders on network completion this session.
 */
export function Announcements() {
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

  useEffect(() => {
    if (announcements.length > 0) {
      markAnnouncementsShown(announcements.map(a => a.id));
    }
  }, [announcements]);

  const all = [...announcements, ...(newVersion ? [newVersion] : [])];
  if (all.length === 0) return null;

  return (
    <>
      {all.map(ann => (
        <Box key={ann.id} paddingLeft={2} flexDirection="column">
          {ann.title ? (
            <Box>
              <Text color={ann.color as never}>{'>'} </Text>
              <Text bold={true} color={ann.color as never}>
                {ann.title}
              </Text>
              <Text dimColor={true}> {UP_ARROW}</Text>
            </Box>
          ) : null}
          {ann.body.map((line, idx) => (
            <StyledLine key={idx} line={line} theme={theme} />
          ))}
        </Box>
      ))}
    </>
  );
}
