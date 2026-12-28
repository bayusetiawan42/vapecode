import { feature } from 'bun:bundle';
import * as React from 'react';
import { Box, Text } from 'src/ink.js';
import { getPlatform } from 'src/utils/platform.js';
import { isKeybindingCustomizationEnabled } from '../../keybindings/loadUserBindings.js';
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js';
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js';
import { isFastModeAvailable, isFastModeEnabled } from '../../utils/model/fastMode.js';
import { getNewlineInstructions } from './utils.js';

/** Format a shortcut for display in the help menu (e.g., "ctrl+o" → "ctrl + o") */
function formatShortcut(shortcut: string): string {
  return shortcut.replace(/\+/g, ' + ');
}

type Props = {
  dimColor?: boolean;
  fixedWidth?: boolean;
  gap?: number;
  paddingX?: number;
};

function HelpRow({
  dimColor,
  children,
}: {
  dimColor?: boolean;
  children: React.ReactNode;
}): React.ReactNode {
  return (
    <Box>
      <Text dimColor={dimColor}>{children}</Text>
    </Box>
  );
}

export function PromptInputHelpMenu(props: Props): React.ReactNode {
  const { dimColor, fixedWidth, gap, paddingX } = props;

  const transcriptShortcut = formatShortcut(
    useShortcutDisplay("app:toggleTranscript", "Global", "ctrl+o"),
  );
  const todosShortcut = formatShortcut(
    useShortcutDisplay("app:toggleTodos", "Global", "ctrl+t"),
  );
  const redrawShortcut = formatShortcut(
    useShortcutDisplay("app:redraw", "Global", "ctrl+l"),
  );
  const zenModeShortcut = formatShortcut(
    useShortcutDisplay("app:toggleZenMode", "Global", "ctrl+shift+z"),
  );
  const terminalShortcut = formatShortcut(
    useShortcutDisplay("app:toggleTerminal", "Global", "meta+j"),
  );
  const undoShortcut = formatShortcut(useShortcutDisplay("chat:undo", "Chat", "ctrl+_"));
  const stashShortcut = formatShortcut(useShortcutDisplay("chat:stash", "Chat", "ctrl+s"));
  const cycleModeShortcut = formatShortcut(
    useShortcutDisplay("chat:cycleMode", "Chat", "shift+tab"),
  );
  const modelPickerShortcut = formatShortcut(
    useShortcutDisplay("chat:modelPicker", "Chat", "alt+p"),
  );
  const fastModeShortcut = formatShortcut(
    useShortcutDisplay("chat:fastMode", "Chat", "alt+o"),
  );
  const externalEditorShortcut = formatShortcut(
    useShortcutDisplay("chat:externalEditor", "Chat", "ctrl+g"),
  );
  const imagePasteShortcut = formatShortcut(
    useShortcutDisplay("chat:imagePaste", "Chat", "ctrl+v"),
  );

  // feature() is a compile-time gate: keep it in a direct ternary.
  const showTerminal = feature("TERMINAL_PANEL")
    ? getFeatureValue_CACHED_MAY_BE_STALE("tengu_terminal_panel", false)
    : false;
  const showFastMode = isFastModeEnabled() && isFastModeAvailable();

  const column1Width = fixedWidth ? 24 : undefined;
  const column2Width = fixedWidth ? 35 : undefined;

  return (
    <Box paddingX={paddingX} flexDirection="row" gap={gap}>
      <Box flexDirection="column" width={column1Width}>
        <HelpRow dimColor={dimColor}>! for bash mode</HelpRow>
        <HelpRow dimColor={dimColor}>/ for commands</HelpRow>
        <HelpRow dimColor={dimColor}>@ for file paths</HelpRow>
        <HelpRow dimColor={dimColor}>{"& for background"}</HelpRow>
        <HelpRow dimColor={dimColor}>/btw for side question</HelpRow>
      </Box>
      <Box flexDirection="column" width={column2Width}>
        <HelpRow dimColor={dimColor}>double tap esc to clear input</HelpRow>
        <HelpRow dimColor={dimColor}>
          {cycleModeShortcut} to auto-accept edits
        </HelpRow>
        <HelpRow dimColor={dimColor}>{transcriptShortcut} for verbose output</HelpRow>
        <HelpRow dimColor={dimColor}>{todosShortcut} to toggle tasks</HelpRow>
        <HelpRow dimColor={dimColor}>{redrawShortcut} to redraw screen</HelpRow>
        <HelpRow dimColor={dimColor}>{zenModeShortcut} to toggle zen mode</HelpRow>
        {showTerminal ? (
          <HelpRow dimColor={dimColor}>{terminalShortcut} for terminal</HelpRow>
        ) : null}
        <HelpRow dimColor={dimColor}>{getNewlineInstructions()}</HelpRow>
      </Box>
      <Box flexDirection="column">
        <HelpRow dimColor={dimColor}>{undoShortcut} to undo</HelpRow>
        {getPlatform() !== "windows" ? (
          <HelpRow dimColor={dimColor}>ctrl + z to suspend</HelpRow>
        ) : null}
        <HelpRow dimColor={dimColor}>{imagePasteShortcut} to paste images</HelpRow>
        <HelpRow dimColor={dimColor}>{modelPickerShortcut} to switch model</HelpRow>
        {showFastMode ? (
          <HelpRow dimColor={dimColor}>{fastModeShortcut} to toggle fast mode</HelpRow>
        ) : null}
        <HelpRow dimColor={dimColor}>{stashShortcut} to stash prompt</HelpRow>
        <HelpRow dimColor={dimColor}>{externalEditorShortcut} to edit in $EDITOR</HelpRow>
        {isKeybindingCustomizationEnabled() ? (
          <HelpRow dimColor={dimColor}>/keybindings to customize</HelpRow>
        ) : null}
      </Box>
    </Box>
  );
}
