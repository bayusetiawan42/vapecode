// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { isUltrathinkEnabled } from './thinking.js'
import { getInitialSettings } from '../settings/settings.js'
import { isProSubscriber, isMaxSubscriber, isTeamSubscriber } from '../settings/auth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { getAPIProvider } from './providers.js'
import { get3PModelCapabilityOverride } from './modelSupportOverrides.js'
import { isEnvTruthy } from '../settings/envUtils.js'
import { resolveOpenCodeModel } from '../../services/provider/config.js'
import type { OpenCodeCatalogModel } from '../../services/provider/catalogSync.js'
import { getAntModelOverrideConfig, resolveAntModel } from './antModels.js'
import type { EffortLevel } from 'src/entrypoints/sdk/runtimeTypes.js'

export type { EffortLevel }

/**
 * Canonical ordering of reasoning effort levels, shared with OpenCode's
 * provider catalogs (`none` < `minimal` < `low` < ... < `max`). Per-model
 * support comes from the synced catalog (see `getSupportedEffortLevels`).
 */
export const EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortLevel[]

export type EffortValue = EffortLevel | number

// Legacy Claude-only defaults used when the synced provider catalog has no
// entry for the requested model (offline, custom models, aliases).
const LEGACY_CLAUDE_EFFORT_LEVELS: EffortLevel[] = ['low', 'medium', 'high']

function canonicalEffortLevels(levels: readonly string[]): EffortLevel[] {
  const supported = new Set(levels.filter((level): level is EffortLevel => isEffortLevel(level)))
  return EFFORT_LEVELS.filter((level) => supported.has(level))
}

function catalogModelForEffort(model: string): OpenCodeCatalogModel | undefined {
  if (!model || !model.trim()) return undefined
  try {
    return resolveOpenCodeModel(model).catalog
  } catch {
    return undefined
  }
}

/**
 * Effort levels a model accepts according to the synced provider catalog.
 * Returns undefined when the catalog has no data for the model (callers fall
 * back to the legacy Claude heuristics).
 */
export function getCatalogEffortLevels(model: string): EffortLevel[] | undefined {
  const catalog = catalogModelForEffort(model)
  if (!catalog) return undefined
  if (!catalog.reasoning) return []
  if (catalog.reasoningEfforts && catalog.reasoningEfforts.length > 0) {
    const levels = canonicalEffortLevels(catalog.reasoningEfforts)
    if (levels.length > 0) return levels
  }
  return [...LEGACY_CLAUDE_EFFORT_LEVELS]
}

function modelSupportsMaxEffortLegacy(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'max_effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  if (model.toLowerCase().includes('opus-4-6')) {
    return true
  }
  if (process.env.USER_TYPE === 'ant' && resolveAntModel(model)) {
    return true
  }
  return false
}

/**
 * Ordered list of effort levels selectable for a model. Catalog metadata wins;
 * otherwise legacy Claude heuristics decide between low/medium/high and (for
 * Opus 4.6) max.
 */
export function getSupportedEffortLevels(model: string): EffortLevel[] {
  const catalogLevels = getCatalogEffortLevels(model)
  if (catalogLevels !== undefined) {
    if (catalogLevels.length === 0) return []
    // Legacy max support stays available for Opus 4.6 / ant models even if a
    // catalog entry omits it.
    if (modelSupportsMaxEffortLegacy(model) && !catalogLevels.includes('max')) {
      return canonicalEffortLevels([...catalogLevels, 'max'])
    }
    return catalogLevels
  }
  if (!modelSupportsEffortLegacy(model)) return []
  const levels: EffortLevel[] = [...LEGACY_CLAUDE_EFFORT_LEVELS]
  if (modelSupportsMaxEffortLegacy(model)) levels.push('max')
  return levels
}

export function modelSupportsEffortLevel(model: string, level: EffortLevel): boolean {
  return getSupportedEffortLevels(model).includes(level)
}

function modelSupportsEffortLegacy(model: string): boolean {
  const m = model.toLowerCase()
  if (isEnvTruthy(process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT)) {
    return true
  }
  const supported3P = get3PModelCapabilityOverride(model, 'effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  // Supported by a subset of Claude 4 models
  if (m.includes('opus-4-6') || m.includes('sonnet-4-6')) {
    return true
  }
  // Exclude any other known legacy models (haiku, older opus/sonnet variants)
  if (m.includes('haiku') || m.includes('sonnet') || m.includes('opus')) {
    return false
  }

  // IMPORTANT: Do not change the default effort support without notifying
  // the model launch DRI and research. This is a sensitive setting that can
  // greatly affect model quality and bashing.

  // Default to true for unknown model strings on 1P.
  // Do not default to true for 3P as they have different formats for their
  // model strings (ex. anthropics/claude-code#30795)
  return getAPIProvider() === 'firstParty'
}

// @[MODEL LAUNCH]: Add the new model to the allowlist if it supports the effort parameter.
export function modelSupportsEffort(model: string): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT)) {
    return true
  }
  const supported3P = get3PModelCapabilityOverride(model, 'effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  // Synced catalog metadata (OpenCode bundles + models.dev fallback) is
  // authoritative when it knows the model.
  const catalog = catalogModelForEffort(model)
  if (catalog) return catalog.reasoning
  return modelSupportsEffortLegacy(model)
}

// @[MODEL LAUNCH]: Add the new model to the allowlist if it supports 'max' effort.
// Per API docs, 'max' is Opus 4.6 only for public models — other models return an error.
export function modelSupportsMaxEffort(model: string): boolean {
  const catalog = catalogModelForEffort(model)
  if (catalog) {
    return getSupportedEffortLevels(model).includes('max')
  }
  return modelSupportsMaxEffortLegacy(model)
}

export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(value)
}

export function parseEffortValue(value: unknown): EffortValue | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  if (typeof value === 'number' && isValidNumericEffort(value)) {
    return value
  }
  const str = String(value).toLowerCase()
  if (isEffortLevel(str)) {
    return str
  }
  const numericValue = parseInt(str, 10)
  if (!isNaN(numericValue) && isValidNumericEffort(numericValue)) {
    return numericValue
  }
  return undefined
}

/**
 * Numeric values are model-default only and not persisted. String levels are
 * persisted so catalog-provided levels (none/minimal/xhigh/max) survive across
 * sessions. Write sites call this before saving to settings so the Zod schema
 * (which only accepts string levels) never rejects a write.
 */
export function toPersistableEffort(
  value: EffortValue | undefined,
): EffortLevel | undefined {
  if (typeof value === 'string' && isEffortLevel(value)) {
    return value
  }
  return undefined
}

export function getInitialEffortSetting(): EffortLevel | undefined {
  // toPersistableEffort filters 'max' for non-ants on read, so a manually
  // edited settings.json doesn't leak session-scoped max into a fresh session.
  return toPersistableEffort(getInitialSettings().effortLevel)
}

/**
 * Decide what effort level (if any) to persist when the user selects a model
 * in ModelPicker. Keeps an explicit prior /effort choice sticky even when it
 * matches the picked model's default, while letting purely-default and
 * session-ephemeral effort (CLI --effort, EffortCallout default) fall through
 * to undefined so it follows future model-default changes.
 *
 * priorPersisted must come from userSettings on disk
 * (getSettingsForSource('userSettings')?.effortLevel), NOT merged settings
 * (project/policy layers would leak into the user's global settings.json)
 * and NOT AppState.effortValue (includes session-scoped sources that
 * deliberately do not write to settings.json).
 */
export function resolvePickerEffortPersistence(
  picked: EffortLevel | undefined,
  modelDefault: EffortLevel,
  priorPersisted: EffortLevel | undefined,
  toggledInPicker: boolean,
): EffortLevel | undefined {
  const hadExplicit = priorPersisted !== undefined || toggledInPicker
  return hadExplicit || picked !== modelDefault ? picked : undefined
}

/**
 * CLAUDE_CODE_SUBAGENT_EFFORT (official 2.1.316): effort level subagents
 * run at when nothing else names one, instead of inheriting the session's.
 * Parsed with the same rules as CLAUDE_CODE_EFFORT_LEVEL ('unset'/'auto'
 * disable). Returns undefined when unset/unparseable.
 */
export function getSubagentEffortEnv(): EffortValue | undefined {
  const raw = process.env.CLAUDE_CODE_SUBAGENT_EFFORT
  if (raw === undefined) return undefined
  const lower = raw.toLowerCase()
  if (lower === 'unset' || lower === 'auto') return undefined
  return parseEffortValue(raw)
}

/**
 * Resolve a subagent's effortValue for its AppState copy (official docs
 * "Choose an effort level" + 2.1.317):
 *
 *   1. Per-invocation Agent `effort` param (2.1.292)
 *   2. Definition `effort` frontmatter
 *   3. CLAUDE_CODE_SUBAGENT_EFFORT (2.1.316)
 *   4. Session effort — only when the subagent runs on the session model;
 *      on a different model the subagent uses that model's own default
 *      (2.1.317), represented here by undefined (resolveAppliedEffort
 *      falls back to the model default).
 *
 * CLAUDE_CODE_EFFORT_LEVEL still wins over all of these downstream in
 * resolveAppliedEffort.
 */
export function resolveSubagentEffort(params: {
  invocationEffort?: EffortValue
  definitionEffort?: EffortValue
  sessionEffort?: EffortValue
  subagentModel: string
  sessionModel: string
}): EffortValue | undefined {
  if (params.invocationEffort !== undefined) return params.invocationEffort
  if (params.definitionEffort !== undefined) return params.definitionEffort
  const env = getSubagentEffortEnv()
  if (env !== undefined) return env
  if (params.subagentModel === params.sessionModel) {
    return params.sessionEffort
  }
  return undefined
}

export function getEffortEnvOverride(): EffortValue | null | undefined {
  const envOverride = process.env.CLAUDE_CODE_EFFORT_LEVEL
  return envOverride?.toLowerCase() === 'unset' ||
    envOverride?.toLowerCase() === 'auto'
    ? null
    : parseEffortValue(envOverride)
}

/**
 * Resolve the effort value that will actually be sent to the API for a given
 * model, following the full precedence chain:
 *   env CLAUDE_CODE_EFFORT_LEVEL → appState.effortValue → model default
 *
 * Returns undefined when no effort parameter should be sent (env set to
 * 'unset', or no default exists for the model).
 */
export function resolveAppliedEffort(
  model: string,
  appStateEffortValue: EffortValue | undefined,
): EffortValue | undefined {
  const envOverride = getEffortEnvOverride()
  if (envOverride === null) {
    return undefined
  }
  const resolved =
    envOverride ?? appStateEffortValue ?? getDefaultEffortForModel(model)
  if (typeof resolved === 'string') {
    // Clamp to the closest supported level for this model. Catalog models get
    // their exact supported set; otherwise legacy max → high adjustment.
    return clampEffortLevelToModel(model, resolved)
  }
  if (resolved === 'max' && !modelSupportsMaxEffort(model)) {
    return 'high'
  }
  return resolved
}

/**
 * Clamp a requested level to one the model supports. When the model supports
 * effort but the exact level is missing, pick the nearest lower level by
 * canonical order (falling back to the lowest supported).
 */
export function clampEffortLevelToModel(model: string, level: EffortLevel): EffortLevel {
  const supported = getSupportedEffortLevels(model)
  if (supported.length === 0) return level
  if (supported.includes(level)) return level
  const order = EFFORT_LEVELS
  const targetIndex = order.indexOf(level)
  if (targetIndex < 0) return level
  for (let index = targetIndex; index >= 0; index -= 1) {
    const candidate = order[index]
    if (supported.includes(candidate)) return candidate
  }
  return supported[0]!
}

/**
 * Resolve the effort level to show the user. Wraps resolveAppliedEffort
 * with the 'high' fallback (what the API uses when no effort param is sent).
 * Single source of truth for the status bar and /effort output (CC-1088).
 */
export function getDisplayedEffortLevel(
  model: string,
  appStateEffort: EffortValue | undefined,
): EffortLevel {
  const resolved = resolveAppliedEffort(model, appStateEffort) ?? 'high'
  return convertEffortValueToLevel(resolved)
}

/**
 * Build the ` with {level} effort` suffix shown in Logo/Spinner.
 * Returns empty string if the user hasn't explicitly set an effort value.
 * Delegates to resolveAppliedEffort() so the displayed level matches what
 * the API actually receives (including max→high clamp for non-Opus models).
 */
export function getEffortSuffix(
  model: string,
  effortValue: EffortValue | undefined,
): string {
  if (effortValue === undefined) return ''
  const resolved = resolveAppliedEffort(model, effortValue)
  if (resolved === undefined) return ''
  return ` with ${convertEffortValueToLevel(resolved)} effort`
}

export function isValidNumericEffort(value: number): boolean {
  return Number.isInteger(value)
}

export function convertEffortValueToLevel(value: EffortValue): EffortLevel {
  if (typeof value === 'string') {
    // Runtime guard: value may come from remote config (GrowthBook) where
    // TypeScript types can't help us. Coerce unknown strings to 'high'
    // rather than passing them through unchecked.
    return isEffortLevel(value) ? value : 'high'
  }
  if (process.env.USER_TYPE === 'ant' && typeof value === 'number') {
    if (value <= 50) return 'low'
    if (value <= 85) return 'medium'
    if (value <= 100) return 'high'
    return 'max'
  }
  return 'high'
}

/**
 * Get user-facing description for effort levels
 *
 * @param level The effort level to describe
 * @returns Human-readable description
 */
export function getEffortLevelDescription(level: EffortLevel): string {
  switch (level) {
    case 'none':
      return 'Disable reasoning effort'
    case 'minimal':
      return 'Minimal reasoning for fast, simple tasks'
    case 'low':
      return 'Quick, straightforward implementation with minimal overhead'
    case 'medium':
      return 'Balanced approach with standard implementation and testing'
    case 'high':
      return 'Comprehensive implementation with extensive testing and documentation'
    case 'xhigh':
      return 'Extra-deep reasoning for complex problems'
    case 'max':
      return 'Maximum capability with deepest reasoning (catalog-supported models)'
  }
}

/**
 * Get user-facing description for effort values (both string and numeric)
 *
 * @param value The effort value to describe
 * @returns Human-readable description
 */
export function getEffortValueDescription(value: EffortValue): string {
  if (process.env.USER_TYPE === 'ant' && typeof value === 'number') {
    return `[ANT-ONLY] Numeric effort value of ${value}`
  }

  if (typeof value === 'string') {
    return getEffortLevelDescription(value)
  }
  return 'Balanced approach with standard implementation and testing'
}

export type OpusDefaultEffortConfig = {
  enabled: boolean
  dialogTitle: string
  dialogDescription: string
}

const OPUS_DEFAULT_EFFORT_CONFIG_DEFAULT: OpusDefaultEffortConfig = {
  enabled: true,
  dialogTitle: 'We recommend medium effort for Opus',
  dialogDescription:
    'Effort determines how long Claude thinks for when completing your task. We recommend medium effort for most tasks to balance speed and intelligence and maximize rate limits. Use ultrathink to trigger high effort when needed.',
}

export function getOpusDefaultEffortConfig(): OpusDefaultEffortConfig {
  const config = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_grey_step2',
    OPUS_DEFAULT_EFFORT_CONFIG_DEFAULT,
  )
  return {
    ...OPUS_DEFAULT_EFFORT_CONFIG_DEFAULT,
    ...config,
  }
}

// @[MODEL LAUNCH]: Update the default effort levels for new models
export function getDefaultEffortForModel(
  model: string,
): EffortValue | undefined {
  // Catalog-provided default (OpenCode bundles/models.dev). Explicit effort
  // defaults win (e.g. {"type":"effort","value":"medium"}); toggle/budget
  // defaults don't map to a level and fall through to heuristics.
  const catalog = catalogModelForEffort(model)
  if (catalog?.reasoningDefault?.type === 'effort') {
    const level = String(catalog.reasoningDefault.value).toLowerCase()
    if (isEffortLevel(level)) return level
  }
  if (process.env.USER_TYPE === 'ant') {
    const config = getAntModelOverrideConfig()
    const isDefaultModel =
      config?.defaultModel !== undefined &&
      model.toLowerCase() === config.defaultModel.toLowerCase()
    if (isDefaultModel && config?.defaultModelEffortLevel) {
      return config.defaultModelEffortLevel
    }
    const antModel = resolveAntModel(model)
    if (antModel) {
      if (antModel.defaultEffortLevel) {
        return antModel.defaultEffortLevel
      }
      if (antModel.defaultEffortValue !== undefined) {
        return antModel.defaultEffortValue
      }
    }
    // Always default ants to undefined/high
    return undefined
  }

  // IMPORTANT: Do not change the default effort level without notifying
  // the model launch DRI and research. Default effort is a sensitive setting
  // that can greatly affect model quality and bashing.

  // Default effort on Opus 4.6 to medium for Pro.
  // Max/Team also get medium when the tengu_grey_step2 config is enabled.
  if (model.toLowerCase().includes('opus-4-6')) {
    if (isProSubscriber()) {
      return 'medium'
    }
    if (
      getOpusDefaultEffortConfig().enabled &&
      (isMaxSubscriber() || isTeamSubscriber())
    ) {
      return 'medium'
    }
  }

  // When ultrathink feature is on, default effort to medium (ultrathink bumps to high)
  if (isUltrathinkEnabled() && modelSupportsEffort(model)) {
    return 'medium'
  }

  // Fallback to undefined, which means we don't set an effort level. This
  // should resolve to high effort level in the API.
  return undefined
}
