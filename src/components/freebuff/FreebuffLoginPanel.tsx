// Freebuff browser sign-in panel, following DESIGN.md: one <Pane> frame,
// top-to-bottom scanning (bold title, grouped sections, footer hint line),
// and the standard screen wiring — keyboard navigation with up/down
// (wrapping), Enter/Space to activate, Esc left to the REPL to interrupt.
//
// Shown in the REPL bottom slot while a human-in-the-loop browser sign-in is
// running (auto-login on the request path). While visible it owns the
// keyboard: navigation and activation stop propagation so keystrokes never
// reach the prompt underneath. The actions themselves (clipboard copy,
// browser focus, cycle restart) stay in src/services/freebuff/login.ts —
// this panel only routes keys into that command queue.

import React, { useState } from 'react';
import { Box, Text, useInput } from '../../ink.js';
import { Pane } from '../design-system/Pane.js';
import { ListItem } from '../design-system/ListItem.js';
import { Byline } from '../design-system/Byline.js';
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js';
import {
  emitFreebuffLoginPanelCommand,
  type FreebuffLoginPanelCommand,
  type FreebuffLoginUiStatus,
} from '../../services/freebuff/login.js';

export type FreebuffLoginPanelProps = {
  status: FreebuffLoginUiStatus;
};

type PanelAction = {
  id: FreebuffLoginPanelCommand;
  label: string;
  description: string;
};

function panelActions(status: FreebuffLoginUiStatus): PanelAction[] {
  return [
    status.code
      ? {
          id: 'copy',
          label: 'Copy code',
          description: status.code,
        }
      : {
          id: 'copy',
          label: 'Copy email',
          description: status.email ?? '',
        },
    {
      id: 'open',
      label: 'Open browser',
      description: 'Bring the sign-in window to the front',
    },
    {
      id: 'refresh',
      label: 'Retry',
      description: 'Restart with a new address and IP',
    },
  ];
}

function StatusRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text dimColor>{label}</Text>
      <Box flexGrow={1}>{children}</Box>
    </Box>
  );
}

export function FreebuffLoginPanel({ status }: FreebuffLoginPanelProps): React.ReactNode {
  const actions = panelActions(status);
  const [focusedIndex, setFocusedIndex] = useState(0);

  useInput((input, key, event) => {
    if (key.downArrow || input === 'j') {
      event.stopImmediatePropagation();
      setFocusedIndex((index) => (index + 1) % actions.length);
      return;
    }
    if (key.upArrow || input === 'k') {
      event.stopImmediatePropagation();
      setFocusedIndex((index) => (index - 1 + actions.length) % actions.length);
      return;
    }
    if (key.return || input === ' ') {
      event.stopImmediatePropagation();
      const action = actions[focusedIndex % actions.length];
      if (action) emitFreebuffLoginPanelCommand(action.id);
    }
  });

  return (
    <Pane color="claude">
      <Box flexDirection="column">
        <Text bold color="claude">
          Freebuff sign-in
        </Text>
        <Box flexDirection="column" marginTop={1}>
          <StatusRow label="Status">
            <Text>{status.verb}</Text>
          </StatusRow>
          <StatusRow label="Next">
            <Text dimColor>{status.hint}</Text>
          </StatusRow>
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Actions</Text>
          <Box flexDirection="column" marginTop={1}>
            {actions.map((action, index) => (
              <ListItem
                key={action.id}
                isFocused={focusedIndex % actions.length === index}
                description={action.description || undefined}
              >
                {action.label}
              </ListItem>
            ))}
          </Box>
        </Box>
      </Box>
      <Box paddingLeft={2} paddingTop={1}>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="↑/↓" action="navigate" />
            <KeyboardShortcutHint shortcut="Enter" action="select" />
            <KeyboardShortcutHint shortcut="Esc" action="interrupt the request" />
          </Byline>
        </Text>
      </Box>
    </Pane>
  );
}
