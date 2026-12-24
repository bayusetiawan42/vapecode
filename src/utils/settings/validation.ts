import type { ConfigScope } from 'src/services/mcp/types.js'
import { HOOK_EVENTS } from 'src/entrypoints/agentSdkTypes.js'
import type { ZodError, ZodIssue } from 'zod/v4'
import { jsonParse } from '../telemetry/slowOperations.js'
import { plural } from '../ui/stringUtils.js'
import { validatePermissionRule } from './permissionValidation.js'
import { generateSettingsJSONSchema } from './schemaOutput.js'
import type { SettingsJson } from './types.js'
import { SettingsSchema } from './types.js'
import { getValidationTip } from './validationTips.js'

/**
 * Helper type guards for specific Zod v4 issue types
 * In v4, issue types have different structures than v3
 */
function isInvalidTypeIssue(issue: ZodIssue): issue is ZodIssue & {
  code: 'invalid_type'
  expected: string
  input: unknown
} {
  return issue.code === 'invalid_type'
}

function isInvalidValueIssue(issue: ZodIssue): issue is ZodIssue & {
  code: 'invalid_value'
  values: unknown[]
  input: unknown
} {
  return issue.code === 'invalid_value'
}

function isUnrecognizedKeysIssue(
  issue: ZodIssue,
): issue is ZodIssue & { code: 'unrecognized_keys'; keys: string[] } {
  return issue.code === 'unrecognized_keys'
}

function isTooSmallIssue(issue: ZodIssue): issue is ZodIssue & {
  code: 'too_small'
  minimum: number | bigint
  origin: string
} {
  return issue.code === 'too_small'
}

/** Field path in dot notation (e.g., "permissions.defaultMode", "env.DEBUG") */
export type FieldPath = string

export type ValidationError = {
  /** Relative file path */
  file?: string
  /** Field path in dot notation */
  path: FieldPath
  /** Human-readable error message */
  message: string
  /** Expected value or type */
  expected?: string
  /** The actual invalid value that was provided */
  invalidValue?: unknown
  /** Suggestion for fixing the error */
  suggestion?: string
  /** Link to relevant documentation */
  docLink?: string
  /** MCP-specific metadata - only present for MCP configuration errors */
  mcpErrorMetadata?: {
    /** Which configuration scope this error came from */
    scope: ConfigScope
    /** The server name if error is specific to a server */
    serverName?: string
    /** Severity of the error */
    severity?: 'fatal' | 'warning'
  }
}

export type SettingsWithErrors = {
  settings: SettingsJson
  errors: ValidationError[]
}

/**
 * Format a Zod validation error into human-readable validation errors
 */
/**
 * Get the type string for an unknown value (for error messages)
 */
function getReceivedType(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function extractReceivedFromMessage(msg: string): string | undefined {
  const match = msg.match(/received (\w+)/)
  return match ? match[1] : undefined
}

export function formatZodError(
  error: ZodError,
  filePath: string,
): ValidationError[] {
  return error.issues.map((issue): ValidationError => {
    const path = issue.path.map(String).join('.')
    let message = issue.message
    let expected: string | undefined

    let enumValues: string[] | undefined
    let expectedValue: string | undefined
    let receivedValue: unknown
    let invalidValue: unknown

    if (isInvalidValueIssue(issue)) {
      enumValues = issue.values.map(v => String(v))
      expectedValue = enumValues.join(' | ')
      receivedValue = undefined
      invalidValue = undefined
    } else if (isInvalidTypeIssue(issue)) {
      expectedValue = issue.expected
      const receivedType = extractReceivedFromMessage(issue.message)
      receivedValue = receivedType ?? getReceivedType(issue.input)
      invalidValue = receivedType ?? getReceivedType(issue.input)
    } else if (isTooSmallIssue(issue)) {
      expectedValue = String(issue.minimum)
    } else if (issue.code === 'custom' && 'params' in issue) {
      const params = issue.params as { received?: unknown }
      receivedValue = params.received
      invalidValue = receivedValue
    }

    const tip = getValidationTip({
      path,
      code: issue.code,
      expected: expectedValue,
      received: receivedValue,
      enumValues,
      message: issue.message,
      value: receivedValue,
    })

    if (isInvalidValueIssue(issue)) {
      expected = enumValues?.map(v => `"${v}"`).join(', ')
      message = `Invalid value. Expected one of: ${expected}`
    } else if (isInvalidTypeIssue(issue)) {
      const receivedType =
        extractReceivedFromMessage(issue.message) ??
        getReceivedType(issue.input)
      if (
        issue.expected === 'object' &&
        receivedType === 'null' &&
        path === ''
      ) {
        message = 'Invalid or malformed JSON'
      } else {
        message = `Expected ${issue.expected}, but received ${receivedType}`
      }
    } else if (isUnrecognizedKeysIssue(issue)) {
      const keys = issue.keys.join(', ')
      message = `Unrecognized ${plural(issue.keys.length, 'field')}: ${keys}`
    } else if (isTooSmallIssue(issue)) {
      message = `Number must be greater than or equal to ${issue.minimum}`
      expected = String(issue.minimum)
    }

    return {
      file: filePath,
      path,
      message,
      expected,
      invalidValue,
      suggestion: tip?.suggestion,
      docLink: tip?.docLink,
    }
  })
}

/**
 * Validates that settings file content conforms to the SettingsSchema.
 * This is used during file edits to ensure the resulting file is valid.
 */
export function validateSettingsFileContent(content: string):
  | {
      isValid: true
    }
  | {
      isValid: false
      error: string
      fullSchema: string
    } {
  try {
    // Parse the JSON first
    const jsonData = jsonParse(content)

    // Validate against SettingsSchema in strict mode
    const result = SettingsSchema().strict().safeParse(jsonData)

    if (result.success) {
      return { isValid: true }
    }

    // Format the validation error in a helpful way
    const errors = formatZodError(result.error, 'settings')
    const errorMessage =
      'Settings validation failed:\n' +
      errors.map(err => `- ${err.path}: ${err.message}`).join('\n')

    return {
      isValid: false,
      error: errorMessage,
      fullSchema: generateSettingsJSONSchema(),
    }
  } catch (parseError) {
    return {
      isValid: false,
      error: `Invalid JSON: ${parseError instanceof Error ? parseError.message : 'Unknown parsing error'}`,
      fullSchema: generateSettingsJSONSchema(),
    }
  }
}

/**
 * Filters invalid permission rules from raw parsed JSON data before schema validation.
 * This prevents one bad rule from poisoning the entire settings file.
 * Returns warnings for each filtered rule.
 */
export function filterInvalidPermissionRules(
  data: unknown,
  filePath: string,
): ValidationError[] {
  if (!data || typeof data !== 'object') return []
  const obj = data as Record<string, unknown>
  if (!obj.permissions || typeof obj.permissions !== 'object') return []
  const perms = obj.permissions as Record<string, unknown>

  const warnings: ValidationError[] = []
  for (const key of ['allow', 'deny', 'ask']) {
    const rules = perms[key]
    if (!Array.isArray(rules)) continue

    perms[key] = rules.filter(rule => {
      if (typeof rule !== 'string') {
        warnings.push({
          file: filePath,
          path: `permissions.${key}`,
          message: `Non-string value in ${key} array was removed`,
          invalidValue: rule,
        })
        return false
      }
      const result = validatePermissionRule(rule)
      if (!result.valid) {
        let message = `Invalid permission rule "${rule}" was skipped`
        if (result.error) message += `: ${result.error}`
        if (result.suggestion) message += `. ${result.suggestion}`
        warnings.push({
          file: filePath,
          path: `permissions.${key}`,
          message,
          invalidValue: rule,
        })
        return false
      }
      return true
    })
  }
  return warnings
}

/**
 * Settings depth cap (upstream 2.1.326): values nested deeper than 64 levels
 * crash Zod/recursive mergers or apply partially. Walk the parsed JSON and
 * drop any subtree past the cap, warning per dropped path. Mutates `data`
 * in place (same contract as filterInvalidPermissionRules). Iterative
 * (explicit stack) so a 10,000-deep value can't overflow the call stack.
 */
export const MAX_SETTINGS_DEPTH = 64

export function capSettingsDepth(
  data: unknown,
  filePath: string,
): ValidationError[] {
  const warnings: ValidationError[] = []
  if (!data || typeof data !== 'object') return warnings

  type Frame = { obj: unknown; path: string; depth: number }
  const stack: Frame[] = [{ obj: data, path: '', depth: 0 }]
  while (stack.length > 0) {
    const { obj, path, depth } = stack.pop()!
    if (!obj || typeof obj !== 'object') continue
    const isArray = Array.isArray(obj)
    const entries: [string | number, unknown][] = isArray
      ? (obj as unknown[]).map((v, i) => [i, v] as [number, unknown])
      : Object.entries(obj as Record<string, unknown>)
    for (const [key, value] of entries) {
      const childPath = isArray
        ? `${path}[${key}]`
        : path === ''
          ? String(key)
          : `${path}.${key}`
      if (depth + 1 > MAX_SETTINGS_DEPTH) {
        warnings.push({
          file: filePath,
          path: childPath,
          message: `Value nested deeper than ${MAX_SETTINGS_DEPTH} levels was dropped`,
          invalidValue: value,
        })
        if (isArray) {
          ;(obj as unknown[])[key as number] = null
        } else {
          delete (obj as Record<string, unknown>)[key as string]
        }
        continue
      }
      if (value && typeof value === 'object') {
        stack.push({ obj: value, path: childPath, depth: depth + 1 })
      }
    }
  }
  return warnings
}

/**
 * Settings resilience (upstream 2.1.122): one bad hook event key (unknown
 * enum) or malformed matcher entry must not invalidate the whole settings
 * file. `HooksSchema` is a partialRecord over the event enum, so an unknown
 * event key fails the entire safeParse and settings.ts drops everything.
 * Drop unknown events and malformed matcher entries here (same in-place
 * contract as filterInvalidPermissionRules), warning per drop. Deeper
 * per-hook schema failures still fail the file — those are structural.
 */
export function filterInvalidHookEvents(
  data: unknown,
  filePath: string,
): ValidationError[] {
  const warnings: ValidationError[] = []
  if (!data || typeof data !== 'object') return warnings
  const obj = data as Record<string, unknown>
  const hooks = obj.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    if (hooks !== undefined) {
      warnings.push({
        file: filePath,
        path: 'hooks',
        message: 'Invalid "hooks" value was removed (expected an object keyed by hook event)',
        invalidValue: hooks,
      })
      delete obj.hooks
    }
    return warnings
  }
  const validEvents = new Set<string>(HOOK_EVENTS as readonly string[])
  const hooksObj = hooks as Record<string, unknown>
  for (const event of Object.keys(hooksObj)) {
    if (!validEvents.has(event)) {
      warnings.push({
        file: filePath,
        path: `hooks.${event}`,
        message: `Unknown hook event "${event}" was removed`,
        invalidValue: hooksObj[event],
      })
      delete hooksObj[event]
      continue
    }
    const matchers = hooksObj[event]
    if (!Array.isArray(matchers)) {
      warnings.push({
        file: filePath,
        path: `hooks.${event}`,
        message: `Invalid hooks for event "${event}" were removed (expected an array of matcher objects)`,
        invalidValue: matchers,
      })
      delete hooksObj[event]
      continue
    }
    hooksObj[event] = matchers.filter((m, i) => {
      const ok =
        m !== null &&
        typeof m === 'object' &&
        !Array.isArray(m) &&
        Array.isArray((m as Record<string, unknown>).hooks)
      if (!ok) {
        warnings.push({
          file: filePath,
          path: `hooks.${event}[${i}]`,
          message: `Malformed hook matcher for event "${event}" was removed`,
          invalidValue: m,
        })
      }
      return ok
    })
  }
  return warnings
}
