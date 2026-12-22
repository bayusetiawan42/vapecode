/**
 * `Tool(param:value)` permission rules (official 2.1.178).
 *
 * A rule content of the form `param:value` matches a tool call whose
 * named input parameter equals `value` (exact string match on the
 * stringified value), with `*` as a wildcard matching any value
 * (including an absent parameter). Examples:
 *
 *   Agent(model:opus)  — deny/ask/allow Agent calls requesting the opus alias
 *   Agent(fork)        — bare-word shorthand: Agent tool with no
 *                        `subagent_type` (an implicit fork, docs "Turn
 *                        fork mode off": add "Agent(fork)" to deny to
 *                        stop forks only)
 *
 * Parsing rules:
 * - Content must match ^([A-Za-z_][\w-]*):(.+)$ to be a param rule.
 *   Content with no colon is not a param rule (existing content-specific
 *   handling in each tool's checkPermissions owns it) — EXCEPT the bare
 *   word `fork` on the Agent tool, handled as a special case below.
 * - A tool's own checkPermissions may also interpret param-shaped
 *   content; this module is the generic layer evaluated in
 *   hasPermissionsToUseToolInner before tool-specific checks, so deny
 *   rules like Agent(model:opus) work even though Agent's
 *   checkPermissions returns allow.
 */

export type ToolParamRule = {
  param: string
  value: string
}

const PARAM_RULE_RE = /^([A-Za-z_][\w-]*):([\s\S]+)$/

/** Parse `param:value` content; returns undefined when not param-shaped. */
export function parseToolParamRule(
  ruleContent: string | undefined,
): ToolParamRule | undefined {
  if (ruleContent === undefined) return undefined
  const m = PARAM_RULE_RE.exec(ruleContent)
  if (!m) return undefined
  return { param: m[1]!, value: m[2]! }
}

/**
 * Bare `fork` content on the Agent tool matches implicit-fork calls
 * (no subagent_type). Returns true only for the Agent tool name.
 */
export function isForkParamRule(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  return toolName === 'Agent' && ruleContent === 'fork'
}

/** Whether a tool input matches a param rule (value `*` matches anything). */
export function toolInputMatchesParamRule(
  input: Record<string, unknown>,
  rule: ToolParamRule,
): boolean {
  if (rule.value === '*') return true
  const actual = input[rule.param]
  if (actual === undefined || actual === null) return false
  return String(actual) === rule.value
}

/**
 * Whether a tool input matches a rule's content under param semantics:
 * - bare `fork` on Agent ↔ input has no `subagent_type`
 * - `param:value` ↔ input[param] equals value (or value is `*`)
 * Returns false for non-param content (caller handles it as before).
 */
export function toolInputMatchesRuleContent(
  toolName: string,
  ruleContent: string | undefined,
  input: Record<string, unknown>,
): boolean {
  if (ruleContent === undefined) return false
  if (isForkParamRule(toolName, ruleContent)) {
    return input['subagent_type'] === undefined
  }
  const param = parseToolParamRule(ruleContent)
  if (!param) return false
  return toolInputMatchesParamRule(input, param)
}
