import capitalize from 'lodash-es/capitalize.js'
import * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useExitOnCtrlCDWithKeybindings } from 'src/hooks/useExitOnCtrlCDWithKeybindings.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  FAST_MODE_MODEL_DISPLAY,
  isFastModeAvailable,
  isFastModeCooldown,
  isFastModeEnabled,
} from 'src/utils/model/fastMode.js'
import { Box, Text, useInput } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import { useAppState, useSetAppState } from '../state/AppState.js'
import {
  convertEffortValueToLevel,
  type EffortLevel,
  getDefaultEffortForModel,
  getSupportedEffortLevels,
  modelSupportsEffort,
  resolvePickerEffortPersistence,
  toPersistableEffort,
} from '../utils/model/effort.js'
import {
  getDefaultMainLoopModel,
  type ModelSetting,
  modelDisplayString,
  parseUserSpecifiedModel,
} from '../utils/model/model.js'
import {
  getModelOptions,
  getModelProviderOptions,
  type ModelOption,
  type ModelProviderOption,
} from '../utils/model/modelOptions.js'
import {
  NINEROUTER_PROVIDER_ID,
  probeNineRouterModels,
} from '../services/provider/ninerouter.js'
import { loadOpenCodeConfig } from '../services/provider/config.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import { ConfigurableShortcutHint } from './ConfigurableShortcutHint.js'
import { Select } from './CustomSelect/index.js'
import { Byline } from './design-system/Byline.js'
import { FuzzyPicker } from './design-system/FuzzyPicker.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { Pane } from './design-system/Pane.js'
import { effortLevelToSymbol } from './EffortIndicator.js'

export type Props = {
  initial: string | null
  sessionModel?: ModelSetting
  onSelect: (model: string | null, effort: EffortLevel | undefined) => void
  onCancel?: () => void
  isStandaloneCommand?: boolean
  showFastModeNotice?: boolean
  /** Overrides the dim header line below "Select model". */
  headerText?: string
  /**
   * When true, skip writing effortLevel to userSettings on selection.
   * Used by the assistant installer wizard where the model choice is
   * project-scoped (written to the assistant's .claude/settings.json via
   * install.ts) and should not leak to the user's global ~/.claude/settings.
   */
  skipSettingsWrite?: boolean
  /**
   * Called when the user confirms a provider that is not connected yet.
   * Callers that can open the connect flow (the `/model` command wrapper)
   * swap to it at that provider; other callers leave this unset and the
   * provider row simply has no models to open.
   */
  onConnectRequest?: (providerID: string) => void
  /**
   * Provider whose model list opens immediately (used when returning to
   * the picker after a connect round-trip, so the user lands where they
   * left off instead of back at the provider list).
   */
  initialProviderID?: string
}

const NO_PREFERENCE = '__NO_PREFERENCE__'
const PROVIDER_VALUE_PREFIX = '__provider__:'
const EFFORT_ORDER: EffortLevel[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export function ModelPicker({
  initial,
  sessionModel,
  onSelect,
  onCancel,
  isStandaloneCommand,
  showFastModeNotice,
  headerText,
  skipSettingsWrite,
  onConnectRequest,
  initialProviderID,
}: Props): React.ReactNode {
  const setAppState = useSetAppState()
  const exitState = useExitOnCtrlCDWithKeybindings()
  const maxVisible = 10

  const initialValue = initial === null ? NO_PREFERENCE : initial
  const [focusedValue, setFocusedValue] = useState<string | undefined>(
    initialValue,
  )

  const isFastMode = useAppState(s =>
    isFastModeEnabled() ? s.fastMode : false,
  )

  const [hasToggledEffort, setHasToggledEffort] = useState(false)
  const effortValue = useAppState(s => s.effortValue)
  const [effort, setEffort] = useState<EffortLevel | undefined>(
    effortValue !== undefined
      ? convertEffortValueToLevel(effortValue)
      : undefined,
  )

  // Probe the local 9router service asynchronously on mount so /model never
  // blocks rendering while discovering live models.
  const [discoveryVersion, setDiscoveryVersion] = useState(0)
  useEffect(() => {
    let cancelled = false
    const provider = loadOpenCodeConfig().providers[NINEROUTER_PROVIDER_ID]
    void probeNineRouterModels({ provider }).then(() => {
      if (!cancelled) setDiscoveryVersion(version => version + 1)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Memoize all derived values to prevent re-renders
  const modelOptions = useMemo(
    () => getModelOptions(isFastMode ?? false),
    [isFastMode, discoveryVersion],
  )

  // Ensure the initial value is in the options list
  // This handles edge cases where the user's current model (e.g., 'haiku' for 3P users)
  // is not in the base options but should still be selectable and shown as selected
  const optionsWithInitial = useMemo(() => {
    if (initial !== null && !modelOptions.some(opt => opt.value === initial)) {
      return [
        ...modelOptions,
        {
          value: initial,
          label: modelDisplayString(initial),
          description: 'Current model',
        },
      ]
    }
    return modelOptions
  }, [modelOptions, initial])

  const providerOptions = useMemo(
    () => getModelProviderOptions(),
    [discoveryVersion],
  )
  const initialProvider = useMemo(() => {
    if (initialProviderID) {
      return providerOptions.find(row => row.providerID === initialProviderID)
    }
    const currentProviderID = providerIDOfModelValue(initial)
    if (currentProviderID) {
      return providerOptions.find(row => row.providerID === currentProviderID)
    }
    return undefined
  }, [initial, initialProviderID, providerOptions])

  // Two steps: pick a provider first, then one of its models. The provider
  // step is only a launcher; selection effort and persistence stay in the
  // model step exactly as before. The picker always opens on the provider
  // list, except right after a connect round-trip, when it lands back on
  // the provider just connected; the current provider only seeds the
  // focused row there.
  const [selectedProviderID, setSelectedProviderID] = useState<string | undefined>(
    () => (initialProviderID ? initialProvider?.providerID : undefined),
  )
  const [lastFocusedProviderID, setLastFocusedProviderID] = useState<
    string | undefined
  >(() => initialProvider?.providerID)
  const [searching, setSearching] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [providerNotice, setProviderNotice] = useState<string | undefined>(
    undefined,
  )

  const modelsForProvider = useCallback(
    (providerID: string): ModelOption[] => {
      const own = optionsWithInitial.filter(
        opt => providerIDOfModelValue(opt.value) === providerID,
      )
      const header =
        own.find(opt => opt.header) ??
        optionsWithInitial.find(
          opt => opt.value === `${PROVIDER_VALUE_PREFIX}${providerID}`,
        )
      const models = own.filter(opt => !opt.header)
      if (models.length === 0) return []
      return header ? [header, ...models] : models
    },
    [optionsWithInitial],
  )

  const currentProviderModels = useMemo(() => {
    if (!selectedProviderID) return []
    return modelsForProvider(selectedProviderID)
  }, [modelsForProvider, selectedProviderID])

  const onModelStep = selectedProviderID !== undefined

  const goBackToProviders = useCallback(() => {
    if (selectedProviderID) setLastFocusedProviderID(selectedProviderID)
    setSelectedProviderID(undefined)
  }, [selectedProviderID])

  const handleProviderFocus = useCallback((value: string) => {
    setLastFocusedProviderID(value)
    setProviderNotice(undefined)
  }, [])

  const handleProviderSelect = useCallback(
    (value: string) => {
      if (value === NO_PREFERENCE) {
        // The Default row finishes immediately, like the old flat list.
        handleSelect(value)
        return
      }
      const providerID = value.startsWith(PROVIDER_VALUE_PREFIX)
        ? value.slice(PROVIDER_VALUE_PREFIX.length)
        : value
      const row = providerOptions.find(r => r.providerID === providerID)
      if (!row) return
      if (!row.connected) {
        if (row.providerID === NINEROUTER_PROVIDER_ID && row.connectable === false) {
          const provider = loadOpenCodeConfig().providers[NINEROUTER_PROVIDER_ID]
          setProviderNotice(`Retrying ${row.name}…`)
          void probeNineRouterModels({ force: true, provider }).then(() => {
            setDiscoveryVersion(version => version + 1)
          })
          return
        }
        if (row.connectable === false) {
          setProviderNotice(
            row.unavailableHint
              ? `${row.name}: ${row.unavailableHint}`
              : `${row.name} cannot be connected from here.`,
          )
          return
        }
        // Not connected yet: hand off to the caller's connect flow when it
        // has one. Without one, say what to run instead of doing nothing.
        if (onConnectRequest) {
          onConnectRequest(providerID)
        } else {
          setProviderNotice(
            `Run /connect ${row.providerID} to connect ${row.name}.`,
          )
        }
        return
      }
      setProviderNotice(undefined)
      setSelectedProviderID(providerID)
    },
    [onConnectRequest, providerOptions],
  )

  // Left arrow goes back from the model step to the provider list. It must
  // not steal the arrow from effort cycling when the focused model supports
  // effort, so only models without effort support use it as back.
  const focusedModel = resolveOptionModel(focusedValue)
  const focusedSupportsEffort = focusedModel
    ? modelSupportsEffort(focusedModel)
    : false
  const modelStepWantsBack = onModelStep && !focusedSupportsEffort

  useInput(
    (_input, key, event) => {
      if (!key.leftArrow) return
      event.stopImmediatePropagation()
      goBackToProviders()
    },
    { isActive: modelStepWantsBack },
  )

  const selectOptions = useMemo(
    () =>
      optionsWithInitial.map(opt => ({
        ...opt,
        value: opt.value === null ? NO_PREFERENCE : opt.value,
      })),
    [optionsWithInitial],
  )
  const initialFocusValue = useMemo(
    () =>
      selectOptions.some(_ => _.value === initialValue)
        ? initialValue
        : (selectOptions[0]?.value ?? undefined),
    [selectOptions, initialValue],
  )
  const visibleCount = Math.min(maxVisible, selectOptions.length)
  const hiddenCount = Math.max(0, selectOptions.length - visibleCount)

  const focusedModelName = selectOptions.find(
    opt => opt.value === focusedValue,
  )?.label
  const focusedSupportedLevels = focusedModel
    ? getSupportedEffortLevels(focusedModel)
    : []
  const focusedSupportsMax = focusedSupportedLevels.includes('max')
  const focusedDefaultEffort = getDefaultEffortLevelForOption(focusedValue)
  // Clamp display when 'max' is selected but the focused model doesn't support it.
  // resolveAppliedEffort() does the same downgrade at API-send time.
  const displayEffort =
    effort && focusedSupportsEffort && !focusedSupportedLevels.includes(effort)
      ? clampEffortToSupported(effort, focusedSupportedLevels)
      : effort

  const handleFocus = useCallback(
    (value: string) => {
      setFocusedValue(value)
      if (!hasToggledEffort && effortValue === undefined) {
        setEffort(getDefaultEffortLevelForOption(value))
      }
    },
    [hasToggledEffort, effortValue],
  )

  // Effort level cycling keybindings
  const handleCycleEffort = useCallback(
    (direction: 'left' | 'right') => {
      if (!focusedSupportsEffort) return
      setEffort(prev =>
        cycleEffortLevel(
          prev ?? focusedDefaultEffort,
          direction,
          focusedSupportedLevels,
        ),
      )
      setHasToggledEffort(true)
    },
    [focusedSupportsEffort, focusedSupportsMax, focusedSupportedLevels, focusedDefaultEffort],
  )

  useKeybindings(
    {
      'modelPicker:decreaseEffort': () => handleCycleEffort('left'),
      'modelPicker:increaseEffort': () => handleCycleEffort('right'),
    },
    { context: 'ModelPicker', isActive: onModelStep && !searching },
  )

  // `/` opens a search box for the current step's list (providers at the
  // first step, models at the second). FuzzyPicker handles arrows, Enter
  // and Esc; choosing an item closes search and continues the normal flow.
  useInput(
    (input, key, event) => {
      if (input === '/' && !key.ctrl && !key.meta) {
        event.stopImmediatePropagation()
        setSearching(true)
        setSearchQuery('')
      }
    },
    { isActive: !searching },
  )

  function handleSelect(value: string): void {
    logEvent('tengu_model_command_menu_effort', {
      effort:
        effort as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (!skipSettingsWrite) {
      // Prior comes from userSettings on disk — NOT merged settings (which
      // includes project/policy layers that must not leak into the user's
      // global ~/.claude/settings.json), and NOT AppState.effortValue (which
      // includes session-ephemeral sources like --effort CLI flag).
      // See resolvePickerEffortPersistence JSDoc.
      const effortLevel = resolvePickerEffortPersistence(
        effort,
        getDefaultEffortLevelForOption(value),
        getSettingsForSource('userSettings')?.effortLevel,
        hasToggledEffort,
      )
      const persistable = toPersistableEffort(effortLevel)
      if (persistable !== undefined) {
        updateSettingsForSource('userSettings', { effortLevel: persistable })
      }
      setAppState(prev => ({ ...prev, effortValue: effortLevel }))
    }

    const selectedModel = resolveOptionModel(value)
    const selectedEffort =
      hasToggledEffort && selectedModel && modelSupportsEffort(selectedModel)
        ? effort
        : undefined
    if (value === NO_PREFERENCE) {
      onSelect(null, selectedEffort)
      return
    }
    onSelect(value, selectedEffort)
  }

  const defaultOption = optionsWithInitial.find(opt => opt.value === null)
  const providerRows = providerOptions.map(row => {
    const statusColor = providerStatusColor(row)
    const baseDetail = row.connected
      ? `${row.selectableModelCount} models`
      : (row.unavailableHint ?? `${row.statusLabel} · Enter to connect`)
    // unavailableHint often repeats the status prefix; drop it so the row
    // does not read "Auth required · Auth required · ...".
    const detail =
      !row.connected && baseDetail.startsWith(row.statusLabel)
        ? baseDetail.slice(row.statusLabel.length).replace(/^ · /, '')
        : baseDetail
    return {
      value: `${PROVIDER_VALUE_PREFIX}${row.providerID}`,
      label: (
        <Text>
          <Text bold>{row.name}</Text>
          {'  '}
          <Text color={statusColor} dimColor={statusColor === undefined}>
            {row.statusLabel}
          </Text>
          {detail ? <Text dimColor> · {detail}</Text> : null}
        </Text>
      ),
      plainText: `${row.name} ${row.statusLabel} ${detail}`,
      dimmed: !row.connected,
    }
  })
  const providerSelectOptions = [
    ...(defaultOption
      ? [
          {
            value: NO_PREFERENCE,
            label: defaultOption.label,
            description: defaultOption.description,
            plainText: `${defaultOption.label} ${defaultOption.description}`,
          },
        ]
      : []),
    ...providerRows,
  ]
  const providerVisibleCount = Math.min(
    maxVisible,
    providerSelectOptions.length,
  )
  const providerHiddenCount = Math.max(
    0,
    providerSelectOptions.length - providerVisibleCount,
  )

  const initialProviderFocus = useMemo(() => {
    if (lastFocusedProviderID) {
      const value = `${PROVIDER_VALUE_PREFIX}${lastFocusedProviderID}`
      if (providerSelectOptions.some(opt => opt.value === value)) return value
    }
    if (initial !== null) {
      const currentProviderID = providerIDOfModelValue(initial)
      if (currentProviderID) {
        const value = `${PROVIDER_VALUE_PREFIX}${currentProviderID}`
        if (providerSelectOptions.some(opt => opt.value === value)) return value
      }
    }
    return NO_PREFERENCE
  }, [initial, lastFocusedProviderID, providerSelectOptions])

  const modelSelectOptions = useMemo(
    () =>
      currentProviderModels.map(opt => ({
        ...opt,
        value: opt.value === null ? NO_PREFERENCE : opt.value,
        ...(opt.header ? { disabled: true } : {}),
      })),
    [currentProviderModels],
  )
  const modelVisibleCount = Math.min(maxVisible, modelSelectOptions.length)
  const modelHiddenCount = Math.max(0, modelSelectOptions.length - modelVisibleCount)
  const modelInitialFocus = useMemo(() => {
    if (initial !== null && modelSelectOptions.some(opt => opt.value === initial)) {
      return initial
    }
    return modelSelectOptions.find(opt => !opt.disabled)?.value
  }, [initial, modelSelectOptions])

  const searchableItems = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase()
    if (onModelStep) {
      return modelSelectOptions
        .filter(opt => !opt.disabled)
        .map(opt => ({
          value: opt.value,
          label: opt.label as React.ReactNode,
          description: opt.description,
          plainText: `${opt.label} ${opt.description ?? ''}`,
        }))
        .filter(
          opt => !needle || opt.plainText.toLowerCase().includes(needle),
        )
    }
    return providerSelectOptions
      .filter(opt => !needle || opt.plainText.toLowerCase().includes(needle))
      .map(opt => ({
        value: opt.value,
        label: opt.label as React.ReactNode,
        description: 'description' in opt ? opt.description : undefined,
        plainText: opt.plainText,
      }))
  }, [onModelStep, modelSelectOptions, providerSelectOptions, searchQuery])

  if (searching) {
    return (
      <FuzzyPicker
        title={onModelStep ? 'Select model' : 'Select provider'}
        placeholder={onModelStep ? 'Search models…' : 'Search providers…'}
        items={searchableItems}
        getKey={item => String(item.value)}
        renderItem={item => (
          <Text>
            {item.label}
            {item.description ? (
              <Text dimColor>  {item.description}</Text>
            ) : null}
          </Text>
        )}
        visibleCount={maxVisible}
        onQueryChange={setSearchQuery}
        onSelect={item => {
          setSearching(false)
          setSearchQuery('')
          if (onModelStep) {
            handleSelect(item.value)
          } else {
            handleProviderSelect(item.value)
          }
        }}
        onCancel={() => {
          setSearching(false)
          setSearchQuery('')
        }}
        emptyMessage={query =>
          `No ${onModelStep ? 'models' : 'providers'} match "${query}"`
        }
      />
    )
  }

  const content = (
    <Box flexDirection="column">
      <Box flexDirection="column">
        <Box marginBottom={1} flexDirection="column">
          <Text color="permission" bold>
            Select model
          </Text>
          <Text dimColor>
            {headerText ??
              'Choose a model for this session and future sessions. For other/previous model names, specify with --model.'}
          </Text>
          {sessionModel && (
            <Text dimColor>
              Currently using {modelDisplayString(sessionModel)} for this
              session (set by plan mode). Selecting a model will undo this.
            </Text>
          )}
        </Box>

        {onModelStep ? (
          <>
            <Box flexDirection="column" marginBottom={1}>
              <Box flexDirection="column">
                <Select
                  key={selectedProviderID}
                  defaultValue={initialValue}
                  defaultFocusValue={modelInitialFocus}
                  options={modelSelectOptions}
                  onChange={handleSelect}
                  onFocus={handleFocus}
                  onCancel={goBackToProviders}
                  visibleOptionCount={modelVisibleCount}
                />
              </Box>
              {modelHiddenCount > 0 && (
                <Box paddingLeft={3}>
                  <Text dimColor>and {modelHiddenCount} more…</Text>
                </Box>
              )}
            </Box>

            <Box marginBottom={1} flexDirection="column">
              {focusedSupportsEffort ? (
                <Text dimColor>
                  <EffortLevelIndicator effort={displayEffort} />{' '}
                  {capitalize(displayEffort)} effort
                  {displayEffort === focusedDefaultEffort ? ` (default)` : ``}{' '}
                  <Text dimColor>← → to adjust</Text>
                </Text>
              ) : (
                <Text dimColor>
                  <EffortLevelIndicator effort={undefined} /> Effort not supported
                  {focusedModelName ? ` for ${focusedModelName}` : ''}
                </Text>
              )}
            </Box>

            {isFastModeEnabled() ? (
              showFastModeNotice ? (
                <Box marginBottom={1}>
                  <Text dimColor>
                    Fast mode is <Text bold>ON</Text> and available with{' '}
                    {FAST_MODE_MODEL_DISPLAY} only (/fast). Switching to other
                    models turn off fast mode.
                  </Text>
                </Box>
              ) : isFastModeAvailable() && !isFastModeCooldown() ? (
                <Box marginBottom={1}>
                  <Text dimColor>
                    Use <Text bold>/fast</Text> to turn on Fast mode (
                    {FAST_MODE_MODEL_DISPLAY} only).
                  </Text>
                </Box>
              ) : null
            ) : null}
          </>
        ) : (
          <Box flexDirection="column" marginBottom={1}>
            <Box flexDirection="column">
              <Select
                defaultValue={initialValue}
                defaultFocusValue={initialProviderFocus}
                options={providerSelectOptions}
                onChange={handleProviderSelect}
                onFocus={handleProviderFocus}
                onCancel={onCancel ?? (() => {})}
                visibleOptionCount={providerVisibleCount}
              />
            </Box>
            {providerHiddenCount > 0 && (
              <Box paddingLeft={3}>
                <Text dimColor>and {providerHiddenCount} more…</Text>
              </Box>
            )}
            {providerNotice ? (
              <Box paddingLeft={2} marginTop={1}>
                <Text dimColor>{providerNotice}</Text>
              </Box>
            ) : null}
          </Box>
        )}
      </Box>

      {isStandaloneCommand && (
        <Text dimColor italic>
          {exitState.pending ? (
            <>Press {exitState.keyName} again to exit</>
          ) : (
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <KeyboardShortcutHint shortcut="/" action="search" />
              <ConfigurableShortcutHint
                action="select:cancel"
                context="Select"
                fallback="Esc"
                description={onModelStep ? 'back' : 'exit'}
              />
              {onModelStep && !focusedSupportsEffort && (
                <KeyboardShortcutHint shortcut="←" action="back" />
              )}
            </Byline>
          )}
        </Text>
      )}
    </Box>
  )

  if (!isStandaloneCommand) {
    return content
  }

  return <Pane color="permission">{content}</Pane>
}

function providerIDOfModelValue(value: ModelSetting): string | undefined {
  if (typeof value !== 'string') return undefined
  const slash = value.indexOf('/')
  if (slash <= 0) return undefined
  return value.slice(0, slash)
}

function resolveOptionModel(value?: string): string | undefined {
  if (!value) return undefined
  if (value.startsWith(PROVIDER_VALUE_PREFIX)) return undefined
  return value === NO_PREFERENCE
    ? getDefaultMainLoopModel()
    : parseUserSpecifiedModel(value)
}

function providerStatusColor(
  row: ModelProviderOption,
): 'success' | 'warning' | 'error' | undefined {
  if (row.connected) return 'success'
  if (row.statusLabel === 'Error' || row.statusLabel === 'Not running') {
    return 'error'
  }
  if (
    row.statusLabel === 'Auth required' ||
    row.statusLabel === 'Checking'
  ) {
    return 'warning'
  }
  return undefined
}

function EffortLevelIndicator({
  effort,
}: {
  effort?: EffortLevel
}): React.ReactNode {
  return (
    <Text color={effort ? 'claude' : undefined} dimColor={!effort}>
      {effortLevelToSymbol(effort ?? 'low')}
    </Text>
  )
}

function clampEffortToSupported(
  level: EffortLevel,
  supported: EffortLevel[],
): EffortLevel {
  if (supported.length === 0) return level
  if (supported.includes(level)) return level
  const targetIndex = EFFORT_ORDER.indexOf(level)
  for (let index = targetIndex; index >= 0; index -= 1) {
    if (supported.includes(EFFORT_ORDER[index]!)) return EFFORT_ORDER[index]!
  }
  return supported[0]!
}

function cycleEffortLevel(
  current: EffortLevel,
  direction: 'left' | 'right',
  supported: EffortLevel[],
): EffortLevel {
  const levels = supported.length > 0 ? supported : ['low', 'medium', 'high']
  // If the current level isn't in the cycle (e.g. 'max' after switching to a
  // model without max support), clamp to the nearest supported level.
  const idx = levels.indexOf(current)
  const clamped = idx !== -1 ? current : clampEffortToSupported(current, levels)
  const currentIndex = levels.indexOf(clamped) !== -1 ? levels.indexOf(clamped) : levels.indexOf('high')
  const safeIndex = currentIndex !== -1 ? currentIndex : 0
  if (direction === 'right') {
    return levels[(safeIndex + 1) % levels.length]!
  } else {
    return levels[(safeIndex - 1 + levels.length) % levels.length]!
  }
}

function getDefaultEffortLevelForOption(value?: string): EffortLevel {
  const resolved = resolveOptionModel(value) ?? getDefaultMainLoopModel()
  const defaultValue = getDefaultEffortForModel(resolved)
  return defaultValue !== undefined
    ? convertEffortValueToLevel(defaultValue)
    : 'high'
}
