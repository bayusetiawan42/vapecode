import type { PermissionMode } from '../permissions/PermissionMode.js'
import { capitalize } from '../ui/stringUtils.js'
import { MODEL_ALIASES, type ModelAlias } from './aliases.js'
import { applyBedrockRegionPrefix, getBedrockRegionPrefix } from './bedrock.js'
import {
  getCanonicalName,
  getRuntimeMainLoopModel,
  parseUserSpecifiedModel,
} from './model.js'
import { getAPIProvider } from './providers.js'

export const AGENT_MODEL_OPTIONS = [...MODEL_ALIASES, 'inherit'] as const
export type AgentModelAlias = (typeof AGENT_MODEL_OPTIONS)[number]

export type AgentModelOption = {
  value: AgentModelAlias
  label: string
  description: string
}

/**
 * Get the default subagent model. Returns 'inherit' so subagents inherit
 * the model from the parent thread.
 */
export function getDefaultSubagentModel(): string {
  return 'inherit'
}

/**
 * Whether CLAUDE_CODE_SUBAGENT_MODEL_FORCE is on (official 2.1.257): the env
 * model — or the parent model when only FORCE is set — applies to every
 * subagent, ignoring definition and per-spawn models. Forks are exempt
 * (handled by callers, which never pass a tool model on the fork path and
 * resolve via inherit).
 */
export function isSubagentModelForced(): boolean {
  const v = process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE
  return v !== undefined && v.toLowerCase() !== '0' && v.toLowerCase() !== 'false'
}

/**
 * Get the effective model string for an agent.
 *
 * Precedence (official docs "Choose a model", 2.1.251+):
 *   1. CLAUDE_CODE_SUBAGENT_MODEL_FORCE (2.1.257) — env model or parent
 *   2. Per-invocation `model` parameter (toolSpecifiedModel, alias only)
 *   3. Agent definition `model` field, including 'inherit'
 *   4. CLAUDE_CODE_SUBAGENT_MODEL (default-only since 2.1.251)
 *   5. Parent model — for nested subagents this is the *spawning* agent's
 *      model (callers pass toolUseContext.options.mainLoopModel, which
 *      runAgent sets to the spawner's resolved model).
 *
 * For Bedrock, if the parent model uses a cross-region inference prefix (e.g., "eu.", "us."),
 * that prefix is inherited by subagents using alias models (e.g., "sonnet", "haiku", "opus").
 * This ensures subagents use the same region as the parent, which is necessary when
 * IAM permissions are scoped to specific cross-region inference profiles.
 */
export function getAgentModel(
  agentModel: string | undefined,
  parentModel: string,
  // Widened from ModelAlias: vapecode providers accept full model IDs
  // (e.g. 'opencode/deepseek-v4.1-flash-free') here, not just tier aliases.
  toolSpecifiedModel?: string,
  permissionMode?: PermissionMode,
): string {
  // FORCE (2.1.257): one model for every subagent. With no env model set,
  // subagents run on the parent model (built-in Explore keeps its listed
  // model upstream; here Explore is 'inherit', so parent is equivalent).
  if (isSubagentModelForced()) {
    if (agentModel === 'inherit' && !process.env.CLAUDE_CODE_SUBAGENT_MODEL) {
      // fall through to inherit resolution below
    } else if (process.env.CLAUDE_CODE_SUBAGENT_MODEL) {
      return parseUserSpecifiedModel(process.env.CLAUDE_CODE_SUBAGENT_MODEL)
    } else {
      return parentModel
    }
  }

  // Extract Bedrock region prefix from parent model to inherit for subagents.
  // This ensures subagents use the same cross-region inference profile (e.g., "eu.", "us.")
  // as the parent, which is required when IAM permissions only allow specific regions.
  const parentRegionPrefix = getBedrockRegionPrefix(parentModel)

  // Helper to apply parent region prefix for Bedrock models.
  // `originalSpec` is the raw model string before resolution (alias or full ID).
  // If the user explicitly specified a full model ID that already carries its own
  // region prefix (e.g., "eu.anthropic.…"), we preserve it instead of overwriting
  // with the parent's prefix. This prevents silent data-residency violations when
  // an agent config intentionally pins to a different region than the parent.
  const applyParentRegionPrefix = (
    resolvedModel: string,
    originalSpec: string,
  ): string => {
    if (parentRegionPrefix && getAPIProvider() === 'bedrock') {
      if (getBedrockRegionPrefix(originalSpec)) return resolvedModel
      return applyBedrockRegionPrefix(resolvedModel, parentRegionPrefix)
    }
    return resolvedModel
  }

  // Prioritize tool-specified model if provided
  if (toolSpecifiedModel) {
    // Vapecode providers (OpenCode etc.): a bare Anthropic family alias has
    // no model in the parent's namespace, so inherit the parent instead of
    // parseUserSpecifiedModel jumping to an Anthropic-provider default.
    if (
      isAnthropicFamilyAlias(toolSpecifiedModel) &&
      !isAnthropicModelName(parentModel)
    ) {
      return parentModel
    }
    if (aliasMatchesParentTier(toolSpecifiedModel, parentModel)) {
      return parentModel
    }
    const model = parseUserSpecifiedModel(toolSpecifiedModel)
    return applyParentRegionPrefix(model, toolSpecifiedModel)
  }

  // CLAUDE_CODE_SUBAGENT_MODEL is default-only since 2.1.251: it applies
  // only when neither the invocation nor the definition names a model.
  // Setting it alone does not change the built-in Explore/Plan models
  // (both define 'inherit'), matching official behavior.
  const agentModelWithExp =
    agentModel ??
    (process.env.CLAUDE_CODE_SUBAGENT_MODEL || getDefaultSubagentModel())

  if (agentModelWithExp === 'inherit') {
    // Apply runtime model resolution for inherit to get the effective model
    // This ensures agents using 'inherit' get opusplan→Opus resolution in plan mode
    return getRuntimeMainLoopModel({
      permissionMode: permissionMode ?? 'default',
      mainLoopModel: parentModel,
      exceeds200kTokens: false,
    })
  }

  if (aliasMatchesParentTier(agentModelWithExp, parentModel)) {
    return parentModel
  }
  // Agent-definition frontmatter can also pin a bare Anthropic alias; against
  // a non-Anthropic parent that must inherit, not resolve cross-provider.
  if (
    agentModelWithExp !== 'inherit' &&
    isAnthropicFamilyAlias(agentModelWithExp) &&
    !isAnthropicModelName(parentModel)
  ) {
    return parentModel
  }
  const model = parseUserSpecifiedModel(agentModelWithExp)
  return applyParentRegionPrefix(model, agentModelWithExp)
}

/**
 * Check if a bare family alias (opus/sonnet/haiku) matches the parent model's
 * tier. When it does, the subagent inherits the parent's exact model string
 * instead of resolving the alias to a provider default.
 *
 * Prevents surprising downgrades: a Vertex user on Opus 4.6 (via /model) who
 * spawns a subagent with `model: opus` should get Opus 4.6, not whatever
 * getDefaultOpusModel() returns for 3P.
 * See https://github.com/anthropics/claude-code/issues/30815.
 *
 * Only bare family aliases match. `opus[1m]`, `best`, `opusplan` fall through
 * since they carry semantics beyond "same tier as parent".
 */
function aliasMatchesParentTier(alias: string, parentModel: string): boolean {
  const canonical = getCanonicalName(parentModel)
  switch (alias.toLowerCase()) {
    case 'opus':
      return canonical.includes('opus')
    case 'sonnet':
      return canonical.includes('sonnet')
    case 'haiku':
      return canonical.includes('haiku')
    default:
      return false
  }
}

/**
 * Whether the parent model is an Anthropic-family (Claude) model, i.e. the
 * channel `parseUserSpecifiedModel` can resolve `sonnet`/`opus`/`haiku` into.
 * For any other parent (OpenCode/OpenAI/Google/local, …), those aliases have
 * no meaning in that provider's namespace, so a subagent asking for one must
 * inherit the parent model instead of silently switching provider default.
 * See isAnthropicFamilyAlias below.
 */
export function isAnthropicModelName(model: string): boolean {
  return getCanonicalName(model).includes('claude')
}

/**
 * Bare Anthropic family aliases (`sonnet`/`opus`/`haiku`, optionally with
 * `[1m]`) requested against a non-Anthropic parent model. Vapecode runs on
 * OpenCode/other providers by default, where these strings do not name a
 * model in the parent's namespace — resolving them via
 * parseUserSpecifiedModel would jump the subagent to an Anthropic default
 * on a different provider. Treat them as "same tier as parent" requests.
 */
function isAnthropicFamilyAlias(model: string): boolean {
  const bare = model.trim().toLowerCase().replace(/\[1m\]$/i, '')
  return bare === 'sonnet' || bare === 'opus' || bare === 'haiku'
}

export function getAgentModelDisplay(model: string | undefined): string {
  // When model is omitted, getDefaultSubagentModel() returns 'inherit' at runtime
  if (!model) return 'Inherit from parent (default)'
  if (model === 'inherit') return 'Inherit from parent'
  return capitalize(model)
}

/**
 * Get available model options for agents
 */
export function getAgentModelOptions(): AgentModelOption[] {
  return [
    {
      value: 'sonnet',
      label: 'Sonnet',
      description: 'Balanced performance - best for most agents',
    },
    {
      value: 'opus',
      label: 'Opus',
      description: 'Most capable for complex reasoning tasks',
    },
    {
      value: 'haiku',
      label: 'Haiku',
      description: 'Fast and efficient for simple tasks',
    },
    {
      value: 'inherit',
      label: 'Inherit from parent',
      description: 'Use the same model as the main conversation',
    },
  ]
}

/**
 * Model options offered in the agent-definition UI. Unlike
 * getAgentModelOptions (the Claude-family tier ladder kept for SDK/agent
 * files), this leads with `inherit` — vapecode's default — and keeps the
 * tier aliases labelled as aliases so they are not mistaken for concrete
 * models on OpenCode/other providers.
 */
export function getAgentModelOptionsForUI(): AgentModelOption[] {
  return [
    {
      value: 'inherit',
      label: 'Inherit from parent',
      description: 'Use the same model as the main conversation (default)',
    },
    {
      value: 'sonnet',
      label: 'Sonnet (alias)',
      description: 'Balanced tier alias; inherits a non-Anthropic parent model',
    },
    {
      value: 'opus',
      label: 'Opus (alias)',
      description: 'Capable tier alias; inherits a non-Anthropic parent model',
    },
    {
      value: 'haiku',
      label: 'Haiku (alias)',
      description: 'Fast tier alias; inherits a non-Anthropic parent model',
    },
  ]
}
