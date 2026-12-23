import * as React from 'react';
import { useCallback, useMemo, useState } from 'react';
import {
  type Command,
  type CommandBase,
  type CommandResultDisplay,
  getCommandName,
  type PromptCommand,
} from '../../commands.js';
import { Box, Text, useInput } from '../../ink.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { estimateSkillFrontmatterTokens, getSkillsPath } from '../../skills/loadSkillsDir.js';
import { getDisplayPath } from '../../utils/filePersistence/file.js';
import { formatTokens } from '../../utils/ui/format.js';
import { getSettingSourceName, type SettingSource } from '../../utils/settings/constants.js';
import { getSettingsForSource, updateSettingsForSource } from '../../utils/settings/settings.js';
import { plural } from '../../utils/ui/stringUtils.js';
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js';
import { Dialog } from '../design-system/Dialog.js';
import TextInput from '../TextInput.js';

// Skills are always PromptCommands with CommandBase properties
type SkillCommand = CommandBase & PromptCommand;
type SkillSource = SettingSource | 'plugin' | 'mcp';
type Props = {
  onExit: (result?: string, options?: {
    display?: CommandResultDisplay;
  }) => void;
  commands: Command[];
};

// CCNVFA commands UI: the /skills menu gained type-to-filter (name/description/
// source), a `t` token-count sort toggle, Space/Enter visibility cycling saved
// to .claude/settings.local.json (`disabledSkills`) on Esc — matching official
// Claude Code behavior (commands.md v2.1.121+). Plugin, MCP,
// disable-model-invocation, and policy (managed) skills are not cyclable.

const SOURCE_ORDER: SkillSource[] = [
  'projectSettings',
  'userSettings',
  'policySettings',
  'plugin',
  'mcp',
];

function getSourceTitle(source: SkillSource): string {
  if (source === 'plugin') {
    return 'Plugin skills';
  }
  if (source === 'mcp') {
    return 'MCP skills';
  }
  return `${getSettingSourceName(source) === 'user' ? 'User' : getSettingSourceName(source) === 'project' ? 'Project' : getSettingSourceName(source) === 'project, gitignored' ? 'Local' : getSettingSourceName(source) === 'cli flag' ? 'CLI flag' : 'Managed'} skills`;
}

function getSourceSubtitle(source: SkillSource, skills: SkillCommand[]): string | undefined {
  // MCP skills show server names; file-based skills show filesystem paths.
  // Skill names are `<server>:<skill>`, not `mcp__<server>__…`.
  if (source === 'mcp') {
    const servers = [...new Set(skills.map(s => {
      const idx = s.name.indexOf(':');
      return idx > 0 ? s.name.slice(0, idx) : null;
    }).filter((n): n is string => n != null))];
    return servers.length > 0 ? servers.join(', ') : undefined;
  }
  const skillsPath = getDisplayPath(getSkillsPath(source, 'skills'));
  const hasCommandsSkills = skills.some(s => s.loadedFrom === 'commands_DEPRECATED');
  return hasCommandsSkills ? `${skillsPath}, ${getDisplayPath(getSkillsPath(source, 'commands'))}` : skillsPath;
}

function isCyclable(skill: SkillCommand): boolean {
  return (
    skill.source !== 'plugin' &&
    skill.source !== 'mcp' &&
    skill.loadedFrom !== 'plugin' &&
    skill.loadedFrom !== 'mcp' &&
    skill.source !== 'policySettings' &&
    !skill.disableModelInvocation
  );
}

function skillSearchText(skill: SkillCommand): string {
  return `${getCommandName(skill)} ${skill.description ?? ''} ${skill.whenToUse ?? ''} ${skill.source}`.toLowerCase();
}

export function SkillsMenu({ onExit, commands }: Props): React.ReactNode {
  const skills = useMemo(
    () =>
      commands.filter(
        (cmd): cmd is SkillCommand =>
          cmd.type === 'prompt' &&
          (cmd.loadedFrom === 'skills' ||
            cmd.loadedFrom === 'commands_DEPRECATED' ||
            cmd.loadedFrom === 'plugin' ||
            cmd.loadedFrom === 'mcp' ||
            cmd.loadedFrom === 'bundled' ||
            cmd.loadedFrom === 'managed'),
      ),
    [commands],
  );

  const [filter, setFilter] = useState<string>('');
  const [cursorOffset, setCursorOffset] = useState<number>(0);
  const [sortByTokens, setSortByTokens] = useState<boolean>(false);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  // Working set of disabled skill names. Initialized from the persisted
  // `disabledSkills` list in local settings; only written back on Esc.
  const [disabledSkills, setDisabledSkills] = useState<Set<string>>(() => {
    const persisted = getSettingsForSource('localSettings')?.disabledSkills;
    return new Set(Array.isArray(persisted) ? persisted : []);
  });

  const { columns } = useTerminalSize();

  const filteredSkills = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const list = query
      ? skills.filter(s => skillSearchText(s).includes(query))
      : skills;
    if (!sortByTokens) return list;
    return [...list].sort(
      (a, b) =>
        estimateSkillFrontmatterTokens(b) - estimateSkillFrontmatterTokens(a),
    );
  }, [skills, filter, sortByTokens]);

  const groups = useMemo(() => {
    const grouped: Record<SkillSource, SkillCommand[]> = {
      policySettings: [],
      userSettings: [],
      projectSettings: [],
      localSettings: [],
      flagSettings: [],
      plugin: [],
      mcp: [],
    };
    for (const skill of filteredSkills) {
      const source = skill.source as SkillSource;
      if (source in grouped) {
        grouped[source].push(skill);
      }
    }
    if (!sortByTokens) {
      for (const group of Object.values(grouped)) {
        group.sort((a, b) => getCommandName(a).localeCompare(getCommandName(b)));
      }
    }
    return grouped;
  }, [filteredSkills, sortByTokens]);

  const flatVisible = useMemo(
    () => SOURCE_ORDER.flatMap(source => groups[source] ?? []),
    [groups],
  );
  const clampedIndex = flatVisible.length === 0 ? 0 : Math.min(selectedIndex, flatVisible.length - 1);
  const selectedSkill = flatVisible[clampedIndex];

  const saveAndExit = useCallback(() => {
    const { error } = updateSettingsForSource('localSettings', {
      disabledSkills: [...disabledSkills].sort(),
    });
    void error;
    onExit('Skills dialog dismissed', { display: 'system' });
  }, [disabledSkills, onExit]);

  const cycleSelected = useCallback(() => {
    if (!selectedSkill || !isCyclable(selectedSkill)) return;
    setDisabledSkills(prev => {
      const next = new Set(prev);
      if (next.has(selectedSkill.name)) {
        next.delete(selectedSkill.name);
      } else {
        next.add(selectedSkill.name);
      }
      return next;
    });
  }, [selectedSkill]);

  // Typing goes to the filter input; navigation/cycling keys are handled here.
  // Esc saves via Dialog's onCancel (confirm:no). The filter TextInput gets
  // disableEscapeDoublePress so its text-level double-Esc clear doesn't
  // swallow the keybinding, and Dialog keeps its cancel binding active
  // (default) so one Esc press saves + closes.
  useInput(
    (input, key) => {
      if (key.downArrow) {
        setSelectedIndex(prev => (flatVisible.length === 0 ? 0 : Math.min(prev + 1, flatVisible.length - 1)));
        return;
      }
      if (key.upArrow) {
        setSelectedIndex(prev => Math.max(prev - 1, 0));
        return;
      }
      if (key.pageDown) {
        setSelectedIndex(prev => (flatVisible.length === 0 ? 0 : Math.min(prev + 10, flatVisible.length - 1)));
        return;
      }
      if (key.pageUp) {
        setSelectedIndex(prev => Math.max(prev - 10, 0));
        return;
      }
      if (key.return) {
        cycleSelected();
        return;
      }
      if (input === 't' && cursorOffset === 0 && filter.length === 0) {
        setSortByTokens(prev => !prev);
      }
    },
    { isActive: true },
  );

  // Reset selection when the filter narrows the list.
  const handleFilterChange = useCallback((value: string) => {
    setFilter(value);
    setSelectedIndex(0);
  }, []);

  const renderSkill = useCallback(
    (skill: SkillCommand, isSelected: boolean) => {
      const estimatedTokens = estimateSkillFrontmatterTokens(skill);
      const tokenDisplay = `~${formatTokens(estimatedTokens)}`;
      const pluginName =
        skill.source === 'plugin' ? skill.pluginInfo?.pluginManifest.name : undefined;
      const disabled = disabledSkills.has(skill.name);
      const cyclable = isCyclable(skill);
      const marker = disabled ? '✗' : '✓';
      const visibility = !cyclable
        ? ''
        : disabled
          ? ' (hidden)'
          : ' (visible)';
      return (
        <Box key={`${skill.name}-${skill.source}`}>
          <Text bold={isSelected} dimColor={disabled}>
            {isSelected ? '❯ ' : '  '}
            {getCommandName(skill)}
          </Text>
          <Text dimColor={true}>
            {pluginName ? ` · ${pluginName}` : ''} · {tokenDisplay} description tokens
            {cyclable ? ` ${marker}${visibility}` : ''}
          </Text>
        </Box>
      );
    },
    [disabledSkills],
  );

  const renderSkillGroup = useCallback(
    (source: SkillSource) => {
      const groupSkills = groups[source] ?? [];
      if (groupSkills.length === 0) {
        return null;
      }
      const title = getSourceTitle(source);
      const subtitle = getSourceSubtitle(source, groupSkills);
      const startIndex = SOURCE_ORDER.slice(0, SOURCE_ORDER.indexOf(source)).reduce(
        (sum, s) => sum + (groups[s]?.length ?? 0),
        0,
      );
      return (
        <Box flexDirection="column" key={source}>
          <Box>
            <Text bold={true} dimColor={true}>{title}</Text>
            {subtitle && <Text dimColor={true}> ({subtitle})</Text>}
          </Box>
          {groupSkills.map((skill, i) => renderSkill(skill, startIndex + i === clampedIndex))}
        </Box>
      );
    },
    [groups, clampedIndex, renderSkill],
  );

  const subtitleText = `${skills.length} ${plural(skills.length, 'skill')}`;

  return (
    <Dialog title="Skills" subtitle={subtitleText} onCancel={saveAndExit} hideInputGuide={true}>
      <Box flexDirection="column" gap={1}>
        <Box>
          <Text>Filter: </Text>
          <TextInput
            value={filter}
            onChange={handleFilterChange}
            placeholder="name, description, or source"
            columns={Math.max(columns - 12, 20)}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            showCursor={true}
            disableEscapeDoublePress={true}
          />
        </Box>
        {flatVisible.length === 0 ? (
          <Text dimColor={true}>No skills match "{filter}".</Text>
        ) : (
          SOURCE_ORDER.map(source => renderSkillGroup(source))
        )}
      </Box>
      <Text dimColor={true} italic={true}>
        <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="close (saves)" />
        {' · ↑/↓ navigate · Enter toggle visibility · t sort by tokens'}
      </Text>
    </Dialog>
  );
}
